/**
 * dsh-executor MCP Server（零外部依赖，纯 Node.js ESM，stdio JSON-RPC 2.0）
 *
 * 作用：作为 Antigravity、Codex 等宿主与本机 DSH 桌面端实时桥
 * （dsh-live-bridge，127.0.0.1:24810）之间的薄 MCP 桥接层。
 *
 * 核心能力：
 * 1. 标准本地 stdio MCP，不介入宿主登录态或远程代理端点；
 * 2. 同会话自动续写 & 双向溯源标题：支持传入来源会话 ID（sourceConversationId）与 sourceHost，
 *    默认在同目录复用空闲 DSH 会话续写以保留上下文；
 * 3. 已配置 MCP 透传：dsh_status 返回 DSH 本机已配置的 MCP 清单及关联历史会话；
 * 4. 外包会话预设与模型策略：新建会话套用 DSH 设置页配置，续聊沿用该会话当前模型，单次显式传参优先；
 * 5. 非阻塞长任务 + 非破坏性卡死检测：支持 wait:false 非阻塞派发与 WAIT_SCRIPT 后台静默等待；
 * 6. 超长输出自动落盘至 ~/.dsh/live-bridge-reports/ 并回传首尾预览与路径；
 * 7. 同目录并发写锁：write 模式同目录独占互斥，read-only 模式允许共享只读并发；
 * 8. 透传 DSH 最低版本提示、同步超时提示与事件提取告警。
 *
 * 注意：MCP stdio 协议下 stdout 严格专用于 JSON-RPC 帧，所有诊断日志只能写到 stderr。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { withAccessProtocol } from '../lib/access-protocol.js';
import { createBridgeRouter, resolveHeadlessMode } from './bridge-router.mjs';
import { createSdkHeadlessRunner, launchDesktopSilent } from './sdk-runner.mjs';
import {
  DSH_HOME_PATH,
  formatRunReport as formatSharedRunReport,
  isConnectionRefusedError,
  readBridgeToken,
  readRuntimeBridgeUrl,
  resolveBridgeBaseUrl,
} from './shared.mjs';

const SERVER_NAME = 'dsh-executor';
const SERVER_VERSION = '1.1.0';
const WAIT_SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'wait.mjs');

/** 桥接端热生效配置的本地回退路径（与 dsh-live-bridge 的 CONFIG_FILE_PATH 对齐） */
const LIVE_BRIDGE_CONFIG_PATH =
  process.env.DSH_LIVE_BRIDGE_CONFIG_FILE || path.join(DSH_HOME_PATH, 'live-bridge-config.json');

/** 同步等待上限的出厂回退值（秒）：/capabilities、/health 与本地配置都读不到时使用 */
const FALLBACK_SYNC_TIMEOUT_SEC = 600;

/** 宿主 timeoutMs 天花板未通过环境变量声明时，仅用于触发提示的参考基线（不截断请求） */
const DEFAULT_HOST_TIMEOUT_MS = 620_000;

/** 客户端 HTTP 超时硬上限：与设置页 defaultTimeoutSec 上限 3600s 对齐后再留 30s 余量 */
const MAX_HTTP_TIMEOUT_MS = 3_630_000;

/** 能力查询轻读超时（毫秒）：读不到立即回退本地配置，不拖慢任务派发 */
const HEALTH_PROBE_TIMEOUT_MS = 3_000;

let clientHost = '';

function identifyClientHost(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  const parts = name.toLowerCase().split(/[^a-z0-9]+/);
  if (parts.includes('codex')) return 'Codex';
  if (parts.includes('antigravity') || parts.includes('agy')) return 'Antigravity';
  return /^[A-Za-z0-9._\u4e00-\u9fa5-]{2,64}$/.test(name) ? name : '';
}

function resolveOrchestratorHost(override) {
  for (const value of [override, process.env.DSH_ORCHESTRATOR_HOST, clientHost]) {
    const host = typeof value === 'string' ? value.trim() : '';
    if (host && host.length <= 64 && !/[:：\s]/u.test(host)) return host;
  }
  return 'MCP';
}

function resolveSourceConversationId(value, host) {
  const explicit = typeof value === 'string' ? value.trim() : '';
  if (explicit) return { id: explicit, source: 'explicit' };
  if (host.toLowerCase() === 'codex') {
    const envId = (process.env.CODEX_THREAD_ID || '').trim();
    if (envId) return { id: envId, source: 'codex-env' };
  }
  return { id: '', source: 'none' };
}

/** 解析幂等键：显式传入优先，否则为单次工具调用生成，端口发现重发复用同一 key */
function resolveIdempotencyKey(value) {
  const explicit = typeof value === 'string' ? value.trim() : '';
  return explicit || `mcp_${crypto.randomUUID()}`;
}

/** Codex 未显式传 sourceConversationId 时从进程环境推断，给出显式提示避免多线程共享 MCP 串台 */
function describeCodexEnvConvWarning(convResolved) {
  if (convResolved?.source !== 'codex-env') return null;
  return (
    `来源会话 ID（${convResolved.id}）来自 MCP 进程环境变量 CODEX_THREAD_ID；` +
    `若 Codex 多线程共享同一 MCP 进程，请显式传入当前线程的 sourceConversationId 以防串台。`
  );
}

/** 附加在任务单末尾的防返工纪律提示（引导执行器遇关键歧义时停手回问，而非静默瞎猜） */
const ANTI_GUESS_PROTOCOL = [
  '',
  '---',
  '【协同执行纪律】',
  '1. 严格按上述任务范围与约束完成修改，不要顺手改动无关文件；',
  '2. 如遇到规格中未明确的关键业务规则、接口契约冲突或需要架构级变更的情况，**禁止静默假设或强行修改**，请暂停编辑，优先用原生 ask_user 提问；不支持原生提问时，在回复首行输出 `STATUS: NEED_INPUT`，随后列出需确认的问题；',
  '3. 正常完成后，用简洁中文汇报：① 改动的文件清单与核心变更点、② 执行过的检查/验证结果、③ 遗留风险或待确认事项。',
].join('\n');

async function fetchBridgeOnce(baseUrl, method, endpoint, body, timeoutMs) {
  const token = readBridgeToken();
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json; charset=utf-8';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(`${baseUrl}${endpoint}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    const text = await resp.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { ok: false, error: text || `HTTP ${resp.status}` };
    }
    if (!resp.ok) {
      const errMsg = data?.error || `HTTP ${resp.status}`;
      const notice = data?.versionNotice ? `\n[版本提示] ${data.versionNotice}` : '';
      const httpErr = new Error(`${errMsg}${notice}`);
      httpErr.isHttpError = true;
      httpErr.status = resp.status;
      throw httpErr;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** 封装对本机 DSH 桌面端实时桥的 HTTP 请求（含动态端口发现与容错重试，重发复用同一请求体及幂等键） */
async function callBridge(method, endpoint, body = undefined, timeoutMs = 620_000) {
  const primaryUrl = resolveBridgeBaseUrl();
  try {
    return await fetchBridgeOnce(primaryUrl, method, endpoint, body, timeoutMs);
  } catch (err) {
    if (!err?.isHttpError && isConnectionRefusedError(err)) {
      const discoveredUrl = readRuntimeBridgeUrl();
      if (discoveredUrl && discoveredUrl !== primaryUrl) {
        try {
          return await fetchBridgeOnce(discoveredUrl, method, endpoint, body, timeoutMs);
        } catch (retryErr) {
          if (!retryErr?.isHttpError && isConnectionRefusedError(retryErr)) {
            const offlineErr = new Error(
              `无法连接到本机 DSH 实时桥（已尝试 ${primaryUrl} 与 ${discoveredUrl}）。请确认：\n` +
                `1. DSH 桌面端已经启动；\n` +
                `2. 若刚刚安装或更新 dsh-live-orchestrator 插件，请先重启一次 DSH 使其生效。`,
            );
            offlineErr.isBridgeOffline = true;
            throw offlineErr;
          }
          throw retryErr;
        }
      }
      const offlineErr = new Error(
        `无法连接到本机 DSH 实时桥（${primaryUrl}）。请确认：\n` +
          `1. DSH 桌面端已经启动；\n` +
          `2. 若刚刚安装或更新 dsh-live-orchestrator 插件，请先重启一次 DSH 使其生效。`,
      );
      offlineErr.isBridgeOffline = true;
      throw offlineErr;
    }
    if (err?.name === 'AbortError') {
      const timeoutErr = new Error(
        `调用 DSH 桌面端实时桥超时（>${Math.round(timeoutMs / 1000)}s），会话仍在 DSH 桌面端继续运行，可传 wait:false 或用 dsh_status(sessionId) 查询进度。`,
      );
      timeoutErr.name = 'AbortError';
      throw timeoutErr;
    }
    throw err;
  }
}

const sdkRunner = createSdkHeadlessRunner({
  logger: { warn: (m) => process.stderr.write(`${m}\n`) },
});

const bridgeRouter = createBridgeRouter({
  callDesktopBridge: callBridge,
  probeDesktopHealth: async () => {
    try {
      const res = await callBridge('GET', '/health', undefined, 2000);
      return Boolean(res?.ok);
    } catch {
      return false;
    }
  },
  getHeadlessMode: () => resolveHeadlessMode({ configFilePath: LIVE_BRIDGE_CONFIG_PATH }),
  sdkRunner,
  launchDesktopSilent,
});

/**
 * 读取宿主 mcp_config.json 声明的外层 timeoutMs 天花板。
 * 未设置或非法时返回 null：此时仅以 DEFAULT_HOST_TIMEOUT_MS 作参考基线触发提示，不截断请求。
 */
function resolveHostTimeoutMs() {
  const raw = (process.env.DSH_EXECUTOR_HOST_TIMEOUT_MS || '').trim();
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n);
}

/** 读取本地持久化配置里的 defaultTimeoutSec（与桥接端同一文件，仅在 /health 读取失败时回退） */
function readLocalDefaultTimeoutSec() {
  try {
    if (!fs.existsSync(LIVE_BRIDGE_CONFIG_PATH)) return null;
    const parsed = JSON.parse(fs.readFileSync(LIVE_BRIDGE_CONFIG_PATH, 'utf8'));
    const n = Number(parsed?.defaultTimeoutSec);
    return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
  } catch {
    return null;
  }
}

/**
 * 解析同步调用的等待上限。
 * 优先级：调用方显式 timeoutMs > 桥接端 /capabilities 热生效配置 > 本地配置文件 > 出厂 600s。
 * @param {number|undefined} explicitTimeoutMs 调用方显式传入的毫秒数
 * @returns {Promise<{effectiveTimeoutMs: number, effectiveTimeoutSec: number, source: string}>}
 */
async function resolveSyncTimeout(explicitTimeoutMs) {
  if (Number.isInteger(explicitTimeoutMs) && explicitTimeoutMs > 0) {
    return {
      effectiveTimeoutMs: explicitTimeoutMs,
      effectiveTimeoutSec: Math.round(explicitTimeoutMs / 1000),
      source: 'explicit',
    };
  }
  let health = null;
  try {
    // compact + config 只读同步超时摘要；旧版 Bridge 无 /capabilities 时回退 /health
    health = await callBridge('GET', '/capabilities?detail=compact&fields=config', undefined, HEALTH_PROBE_TIMEOUT_MS);
  } catch (err) {
    if (err?.isHttpError && err.status === 404) {
      try {
        health = await callBridge('GET', '/health?includeSkills=0', undefined, HEALTH_PROBE_TIMEOUT_MS);
      } catch {
        health = null;
      }
    } else {
      health = null;
    }
  }
  const healthSec = Number(health?.config?.defaultTimeoutSec);
  if (Number.isFinite(healthSec) && healthSec > 0) {
    const sec = Math.round(healthSec);
    return { effectiveTimeoutMs: sec * 1000, effectiveTimeoutSec: sec, source: 'health' };
  }
  const localSec = readLocalDefaultTimeoutSec();
  if (localSec !== null) {
    return { effectiveTimeoutMs: localSec * 1000, effectiveTimeoutSec: localSec, source: 'config-file' };
  }
  return {
    effectiveTimeoutMs: FALLBACK_SYNC_TIMEOUT_SEC * 1000,
    effectiveTimeoutSec: FALLBACK_SYNC_TIMEOUT_SEC,
    source: 'fallback',
  };
}

/**
 * 计算本次同步调用的 HTTP 超时。
 * 只用协议硬上限 MAX_HTTP_TIMEOUT_MS 兜底，绝不按宿主基线截断，
 * 避免用户调大了 mcp_config.json 却忘记配 DSH_EXECUTOR_HOST_TIMEOUT_MS 时被客户端先判超时。
 * @param {{effectiveTimeoutMs: number, effectiveTimeoutSec: number, source: string}} plan resolveSyncTimeout 的结果
 */
function planSyncHttpTimeout(plan) {
  const desired = plan.effectiveTimeoutMs + 20_000;
  const httpTimeout = Math.min(desired, MAX_HTTP_TIMEOUT_MS);
  const hostCeiling = resolveHostTimeoutMs();
  const baseline = hostCeiling ?? DEFAULT_HOST_TIMEOUT_MS;
  return { ...plan, desired, httpTimeout, hostCeiling, baseline, exceeds: desired > baseline };
}

/** 宿主外层超时可能先触发时的提醒文案（按编排端区分配置路径）；未超限返回 null */
function describeHostCeilingWarning(plan, sourceHost = '') {
  if (!plan || !plan.exceeds) return null;
  const needSec = Math.round(plan.desired / 1000);
  const ceilSec = Math.round(plan.baseline / 1000);
  const ceilSource = plan.hostCeiling === null ? '默认参考基线' : 'DSH_EXECUTOR_HOST_TIMEOUT_MS';
  const hostKey = String(sourceHost || '').trim().toLowerCase();
  const configHint =
    hostKey === 'codex'
      ? '~/.codex/config.toml 中 [mcp_servers.dsh-executor] 的 tool_timeout_sec 并同步环境变量 DSH_EXECUTOR_HOST_TIMEOUT_MS'
      : hostKey === 'antigravity'
        ? '~/.gemini/config/mcp_config.json 中 dsh-executor 的 timeoutMs 并设置 DSH_EXECUTOR_HOST_TIMEOUT_MS 保持一致'
        : '当前 MCP 宿主配置中 dsh-executor 的调用超时上限并同步设置 DSH_EXECUTOR_HOST_TIMEOUT_MS';
  return (
    `本次同步等待需要约 ${needSec}s，超过宿主 MCP 外层超时上限 ${ceilSec}s（来源：${ceilSource}）。` +
    `若宿主先超时，MCP 会判定工具调用失败（DSH 会话其实仍在运行）：请同步调大 ${configHint}，` +
    `或长任务改用 wait:false + wait.mjs 后台等待。`
  );
}

/** 把额外告警拼到报告结尾（无提醒时原样返回） */
function appendExtraNotices(text, { timeoutWarning = null, sourceConvWarning = null } = {}) {
  const suffix = [];
  if (sourceConvWarning) suffix.push(`SOURCE_CONV_WARNING: ${sourceConvWarning}`);
  if (timeoutWarning) suffix.push(`TIMEOUT_WARNING: ${timeoutWarning}`);
  return suffix.length > 0 ? `${text}\n\n${suffix.join('\n')}` : text;
}

const reasoningEffortSchema = {
  type: 'string',
  examples: ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
  description: '可选推理强度（off/minimal/low/medium/high/xhigh/max）；实际以模型档位为准，缺省取设置页或会话当前值。',
};
/** 工具定义清单（普通原生提问使用 dsh_answer，文本续聊使用 dsh_resume） */
const TOOLS = [
  {
    name: 'dsh_status',
    description: '查询桥状态/能力；或按 sessionId / taskId 查询任务进度与最终结果（支持 waitMs 长轮询）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: '要查询进度或结果的 DSH 会话 ID；省略则查询桥状态/能力。',
        },
        taskId: {
          type: 'string',
          description: '可选任务 ID；与 sessionId 同传时须一致。',
        },
        sourceConversationId: {
          type: 'string',
          description: '按来源会话查找关联会话；Codex 缺省取 CODEX_THREAD_ID。',
        },
        cwd: {
          type: 'string',
          description: '项目绝对路径，用于项目级 Skill 与 cwd 过滤。',
        },
        includeSkills: {
          type: 'boolean',
          description: '是否查询已安装 Skill；未传按 detail/fields 决定。',
        },
        detail: {
          type: 'string',
          enum: ['compact', 'standard', 'full'],
          description: '省略 sessionId 时的返回档位：compact 仅状态与关联会话，standard（默认）含配置/工作区/锁/MCP，full 另含 Skill/模型/报告。',
        },
        fields: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['config', 'workspaces', 'sessions', 'mcp', 'skills', 'models', 'locks', 'reports'],
          },
          description: '按需返回的字段段；非空时覆盖 detail 默认集合。',
        },
        waitMs: {
          type: 'number',
          description: '查询任务时：最长等待毫秒数（0–60000）。',
        },
        includeHistory: {
          type: 'boolean',
          description: '是否只读附带该会话全量对话上下文，过滤思维链与工具日志，超长自动落盘；缺省按设置页开关。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_run',
    description: '派发开发/修改/只读排查任务；归入 cwd 工作区，支持复用、写锁、卡死检测、落盘与兜底。',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: '任务单：目标、范围、约束与验收方式。',
        },
        idempotencyKey: {
          type: 'string',
          description: '可选幂等键；缺省自动生成，重试同一派单不重复执行。',
        },
        cwd: {
          type: 'string',
          description: '目标工作区绝对路径（写锁与复用作用域）。',
        },
        sourceConversationId: {
          type: 'string',
          description: '用于同目录自动续写；Codex 缺省取 CODEX_THREAD_ID。',
        },
        sourceHost: {
          type: 'string',
          description: '单次覆盖来源标识；通常省略。',
        },
        title: {
          type: 'string',
          description: '可选中文任务标题。',
        },
        forceNewSession: {
          type: 'boolean',
          description: '强制新建会话（默认 false）。',
        },
        accessMode: {
          type: 'string',
          enum: ['write', 'read-only'],
          description: 'write 或 read-only（默认取设置页）。',
        },
        agentPreset: {
          type: 'string',
          description: 'DSH Agent 预设（默认取设置页）。',
        },
        provider: {
          type: 'string',
          description: '仅本次覆写模型渠道。',
        },
        model: {
          type: 'string',
          description: '仅本次覆写模型 ID。',
        },
        reasoningEffort: reasoningEffortSchema,
        wait: {
          type: 'boolean',
          description: '同步等待完成（默认 true）；长任务设 false 以便后台等待。',
        },
        stallTimeoutSec: {
          type: 'number',
          description: '卡死判定秒数（默认取设置页，0 关闭）。',
        },
        inlineSummaryLimit: {
          type: 'number',
          description: '内联正文字符上限（默认取设置页，超出落盘）。',
        },
        autoCreateWorkspace: {
          type: 'boolean',
          description: 'cwd 未建工作区时是否自动创建。',
        },
        enforceProtocol: {
          type: 'boolean',
          description: '是否附加遇关键歧义暂停提问纪律。',
        },
        timeoutMs: {
          type: 'number',
          description: '仅 wait:true 的单轮等待超时毫秒数。',
        },
      },
      required: ['task', 'cwd'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_resume',
    description: '沿用已有 sessionId 原地续聊，用于继续任务、回答 NEED_INPUT 或按 diff 修改；支持模型兜底与卡死检测。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: 'DSH 会话 ID。',
        },
        message: {
          type: 'string',
          description: '补充说明、问题回答或修改指令。',
        },
        idempotencyKey: {
          type: 'string',
          description: '可选幂等键；缺省自动生成，重试同一续聊不重复执行。',
        },
        cwd: {
          type: 'string',
          description: '可选项目路径（写锁校验与 diff 统计）。',
        },
        accessMode: {
          type: 'string',
          enum: ['write', 'read-only'],
          description: 'write 或 read-only（缺省继承上轮或设置页）。',
        },
        provider: {
          type: 'string',
          description: '临时覆写模型渠道。',
        },
        model: {
          type: 'string',
          description: '临时覆写模型 ID。',
        },
        reasoningEffort: reasoningEffortSchema,
        wait: {
          type: 'boolean',
          description: '同步等待完成（默认 true）。',
        },
        stallTimeoutSec: {
          type: 'number',
          description: '卡死判定秒数（默认沿用会话或设置页，0 关闭）。',
        },
        inlineSummaryLimit: {
          type: 'number',
          description: '超长输出自动落盘阈值。',
        },
        timeoutMs: {
          type: 'number',
          description: '仅 wait:true 的单轮等待超时毫秒数。',
        },
      },
      required: ['sessionId', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_answer',
    description: '回答 WAITING_INPUT 中 CAN_ANSWER: true 的普通原生问题，或传 delegateToDesktop:true 转交桌面。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        sourceConversationId: { type: 'string', description: '当前编排线程真实 ID，需与派单来源一致。' },
        requestId: { type: 'string', description: '本次提问的 REQUEST_ID。' },
        answers: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              selected: { type: 'array', items: { type: 'string' }, description: '选项标签原文。' },
              custom: { type: 'string', description: '自定义回答。' },
            },
            required: ['id'],
            additionalProperties: false,
          },
        },
        delegateToDesktop: { type: 'boolean', description: 'true 时转交桌面处理并省略 answers。' },
      },
      required: ['sessionId', 'sourceConversationId', 'requestId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_cancel',
    description: '取消运行中的 DSH 会话轮次或指定任务并释放同目录写锁。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: '要取消的 DSH 会话 ID。',
        },
        taskId: {
          type: 'string',
          description: '可选任务 ID；仅取消该任务，不误取消新一轮。',
        },
      },
      additionalProperties: false,
    },
  },
];

/** 封装共享格式化函数，透传当前 MCP 端的 wait.mjs 路径 */
function formatRunReport(res) {
  return formatSharedRunReport(res, { waitScriptPath: WAIT_SCRIPT_PATH, mode: 'mcp' });
}

/** 从 /capabilities 或 /health 读取应急兜底配置并格式化成一行状态；未配置时明确引导，字段缺省安全降级，绝不抛错 */
function describeFallbackConfig(health) {
  const cfg = health?.config && typeof health.config === 'object' ? health.config : {};
  const src = health?.fallback && typeof health.fallback === 'object' ? health.fallback : cfg;
  const enabled = src.fallbackEnabled === true || src.enabled === true;
  const provider = typeof src.fallbackProvider === 'string' ? src.fallbackProvider.trim() : typeof src.provider === 'string' ? src.provider.trim() : '';
  const model = typeof src.fallbackModel === 'string' ? src.fallbackModel.trim() : typeof src.model === 'string' ? src.model.trim() : '';
  // 兜底推理强度允许为 null（跟随目标模型默认档位），此时只展示渠道，不得出现「（null）」
  const effortRaw = src.fallbackReasoningEffort ?? src.reasoningEffort;
  const effortValue = typeof effortRaw === 'string' ? effortRaw.trim() : '';
  const effort = effortValue ? `（${effortValue}）` : '（推理强度跟随模型默认）';
  // provider 与 model 必须同时配置才算可用；任一为空一律按「未配置」展示，避免出现半截渠道名
  if (!provider || !model) {
    return '未配置（请在设置页配置后方可自动降级）';
  }
  return enabled
    ? `${provider}/${model}${effort} | 启用（仅在可降级的模型错误时自动降级，重试 1 次）`
    : `${provider}/${model}${effort} | 未启用`;
}

/** 路由并执行单个 MCP 工具调用 */
async function handleToolCall(toolName, args = {}) {
  if (toolName === 'dsh_status') {
    // 若传入 sessionId 或 taskId，查单个任务/会话的实时进度或最终结果
    const querySessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
    const queryTaskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
    if (querySessionId || queryTaskId) {
      const waitMs =
        Number.isFinite(args.waitMs) && args.waitMs > 0 ? Math.min(Math.round(args.waitMs), 60_000) : 0;
      const qs = new URLSearchParams();
      if (querySessionId) qs.set('sessionId', querySessionId);
      if (queryTaskId) qs.set('taskId', queryTaskId);
      if (waitMs > 0) qs.set('waitMs', String(waitMs));
      if (typeof args.includeHistory === 'boolean') {
        qs.set('includeHistory', args.includeHistory ? 'true' : 'false');
      }
      const { result: res } = await bridgeRouter.dispatch({
        operation: 'status',
        sessionAffinityId: querySessionId,
        taskAffinityId: queryTaskId,
        desktopCall: () => callBridge('GET', `/status?${qs.toString()}`, undefined, waitMs + 15_000),
        sdkCall: () =>
          sdkRunner.status({
            sessionId: querySessionId,
            taskId: queryTaskId,
            waitMs,
            includeHistory: typeof args.includeHistory === 'boolean' ? args.includeHistory : undefined,
          }),
      });
      return { text: formatRunReport(res), isError: res.status === 'ERROR' };
    }

    // 省略 sessionId 时，按 detail/fields 按需查询桥状态与能力（旧版 Bridge 自动回退 /health；桌面离线且开启无界面时返回 SDK 状态）
    const sourceHost = resolveOrchestratorHost();
    const convResolved = resolveSourceConversationId(args.sourceConversationId, sourceHost);
    const convId = convResolved.id;
    const queryCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '';
    const rawDetail = typeof args.detail === 'string' ? args.detail.trim().toLowerCase() : '';
    const requestedDetail = ['compact', 'standard', 'full'].includes(rawDetail) ? rawDetail : '';
    const effectiveDetail = requestedDetail || 'standard';
    const allowedFields = ['config', 'workspaces', 'sessions', 'mcp', 'skills', 'models', 'locks', 'reports'];
    const requestedFields = Array.isArray(args.fields)
      ? [
          ...new Set(
            args.fields
              .filter((field) => typeof field === 'string' && allowedFields.includes(field.trim().toLowerCase()))
              .map((field) => field.trim().toLowerCase()),
          ),
        ]
      : [];
    const hasExplicitFields = requestedFields.length > 0;
    const requestedIncludeSkills = typeof args.includeSkills === 'boolean' ? args.includeSkills : undefined;
    const wantSkills =
      requestedIncludeSkills !== undefined
        ? requestedIncludeSkills
        : hasExplicitFields
          ? requestedFields.includes('skills')
          : effectiveDetail === 'full';
    const wantModels = hasExplicitFields ? requestedFields.includes('models') : effectiveDetail === 'full';

    const capabilityParams = new URLSearchParams();
    if (convId) capabilityParams.set('sourceConversationId', convId);
    if (queryCwd) capabilityParams.set('cwd', queryCwd);
    if (requestedDetail) capabilityParams.set('detail', requestedDetail);
    if (hasExplicitFields) capabilityParams.set('fields', requestedFields.join(','));
    if (requestedIncludeSkills !== undefined) capabilityParams.set('includeSkills', requestedIncludeSkills ? '1' : '0');
    const capabilityQuery = capabilityParams.toString();
    const capabilityEndpoint = `/capabilities${capabilityQuery ? `?${capabilityQuery}` : ''}`;

    let health;
    let legacyBridge = false;
    const routed = await bridgeRouter.dispatch({
      operation: 'capabilities',
      desktopCall: async () => {
        try {
          const data = await callBridge('GET', capabilityEndpoint, undefined, 5000);
          return { data, legacy: !Array.isArray(data?.fields) };
        } catch (err) {
          if (err?.isHttpError && err.status === 404) {
            const legacyParams = new URLSearchParams();
            if (convId) legacyParams.set('sourceConversationId', convId);
            if (queryCwd) legacyParams.set('cwd', queryCwd);
            legacyParams.set('includeSkills', wantSkills ? '1' : '0');
            const legacyQuery = legacyParams.toString();
            const data = await callBridge('GET', `/health${legacyQuery ? `?${legacyQuery}` : ''}`, undefined, 5000);
            return { data, legacy: true };
          }
          throw err;
        }
      },
      sdkCall: async () => ({
        data: await sdkRunner.getCapabilities({
          cwd: queryCwd || null,
          sourceConversationId: convId,
          sourceHost,
        }),
        legacy: false,
      }),
    });

    if (routed.backend === 'sdk-preset') {
      const cap = routed.result.data;
      const sdkCfg = cap.config && typeof cap.config === 'object' ? cap.config : {};
      const projectedPluginsText =
        Array.isArray(cap.projectedPlugins) && cap.projectedPlugins.length > 0
          ? cap.projectedPlugins.join(', ')
          : '无';
      const fmtModel = (provider, model) => (provider && model ? `${provider}/${model}` : null);
      const outsourceModel =
        fmtModel(sdkCfg.defaultProvider, sdkCfg.defaultModel) ||
        (sdkCfg.defaultProvider ? `${sdkCfg.defaultProvider}/（跟随该渠道默认）` : null) ||
        '跟随 DSH 桌面端默认';
      const reasoningLabel =
        typeof sdkCfg.defaultReasoningEffort === 'string' && sdkCfg.defaultReasoningEffort.trim()
          ? sdkCfg.defaultReasoningEffort.trim()
          : '跟随模型默认（续聊沿用会话当前设置）';
      const resolvedModelText = cap.defaultModel
        ? `${cap.defaultModel.provider}/${cap.defaultModel.model}${cap.defaultModel.reasoningEffort ? ` (${cap.defaultModel.reasoningEffort})` : ''}`
        : '未知';
      const reuseLabel =
        sdkCfg.autoReuseSession === false
          ? '关闭（每次新建会话）'
          : `开启${Number(sdkCfg.reuseMaxIdleMinutes) > 0 ? `（空闲 ≤ ${sdkCfg.reuseMaxIdleMinutes} 分钟才复用）` : '（不限空闲时长）'}`;
      const timeoutSec = Number.isFinite(sdkCfg.defaultTimeoutSec) ? sdkCfg.defaultTimeoutSec : 600;
      const stallSec = Number.isFinite(sdkCfg.defaultStallTimeoutSec)
        ? sdkCfg.defaultStallTimeoutSec
        : cap.defaultStallTimeoutSec ?? 180;
      const inlineLimit = sdkCfg.inlineSummaryLimit ?? cap.inlineSummaryLimit ?? 8000;
      const idleMinutes = Number.isFinite(sdkCfg.headlessIdleMinutes) ? sdkCfg.headlessIdleMinutes : 10;
      const includeHistoryLabel =
        (Object.prototype.hasOwnProperty.call(sdkCfg, 'includeSessionHistoryDefault')
          ? sdkCfg.includeSessionHistoryDefault
          : cap.includeSessionHistoryDefault) !== false
          ? '开启'
          : '关闭';
      const streamHeartbeatSec = Number.isFinite(cap.streamHeartbeatSec) ? cap.streamHeartbeatSec : null;
      const streamHeartbeatLabel =
        streamHeartbeatSec === null
          ? '未知'
          : streamHeartbeatSec <= 0
            ? '关闭'
            : `${streamHeartbeatSec}s${cap.streamHeartbeatAuto === true ? '（跟随卡死阈值对半）' : '（自定义）'}`;
      const streamListenerLabel =
        streamHeartbeatSec !== null && streamHeartbeatSec <= 0
          ? '已关闭'
          : !cap.sdkProcessRunning
            ? '待按需启动时挂载'
            : cap.streamListenerAvailable === true
              ? '可用'
              : cap.streamListenerAvailable === false
                ? '不可用（回退事件判定）'
                : '初始化中';
      const hostCeiling = resolveHostTimeoutMs();
      const hostCeilingMs = hostCeiling ?? DEFAULT_HOST_TIMEOUT_MS;
      const syncPlan = planSyncHttpTimeout({
        effectiveTimeoutMs: Math.round(timeoutSec) * 1000,
        effectiveTimeoutSec: Math.round(timeoutSec),
        source: 'health',
      });
      const hostCeilingLabel =
        hostCeiling === null
          ? `${Math.round(hostCeilingMs / 1000)}s（默认参考基线，未设置 DSH_EXECUTOR_HOST_TIMEOUT_MS）`
          : `${Math.round(hostCeilingMs / 1000)}s（DSH_EXECUTOR_HOST_TIMEOUT_MS）`;
      const clientTimeoutLabel = syncPlan.exceeds
        ? `客户端将按设置页上限请求 ${Math.round(syncPlan.httpTimeout / 1000)}s，但宿主外层可能先超时`
        : `客户端按设置页上限请求 ${Math.round(syncPlan.httpTimeout / 1000)}s，未超过宿主天花板`;
      const convSourceLabel =
        convResolved.source === 'explicit'
          ? `${convId}（显式传参）`
          : convResolved.source === 'codex-env'
            ? `${convId}（MCP 进程环境变量 CODEX_THREAD_ID）`
            : '未提供';

      const sdkLines = [
        `DSH 实时桥状态: 桌面端离线，已切换无界面执行模式（sdk-preset, mcp v${SERVER_VERSION}）`,
        `WAIT_SCRIPT: ${WAIT_SCRIPT_PATH}`,
        `SDK 就绪状态: ${cap.sdkReady ? '可用（按需拉起）' : '不可用'} | SDK 子进程: ${cap.sdkProcessRunning ? `运行中 (PID=${cap.pid})` : '未启动（按需启动）'}`,
        `DSH CLI 版本: ${cap.dshVersion || '未探测到'}（最低要求 ${cap.minVersion}）${cap.cliPath ? ` | 路径: ${cap.cliPath}` : ''}`,
        `外包默认模型: ${outsourceModel}（仅新建会话生效；续聊沿用会话当前模型） | 默认推理强度: ${reasoningLabel}`,
        `实际生效执行模型: ${resolvedModelText}`,
        `应急兜底模型: ${describeFallbackConfig(cap)}`,
        `默认外包 Preset: ${sdkCfg.defaultAgentPreset || cap.defaultAgentPreset || 'standard'} | 默认访问模式: ${sdkCfg.defaultAccessMode || 'write'} | 运行中无界面任务数: ${cap.activeTasks ?? 0} | 已兼容注入纯后端插件: ${projectedPluginsText}`,
        `会话自动复用: ${reuseLabel} | 来源标识: ${sourceHost} | 来源会话: ${convSourceLabel}`,
        `设置页同步等待上限: ${timeoutSec}s | 卡死熔断阈值: ${stallSec}s | 超长落盘阈值: ${inlineLimit} 字符 | 离线空闲自动退出: ${idleMinutes} 分钟`,
        `离线/历史查询附带全量上下文: ${includeHistoryLabel}`,
        `流式保活心跳: ${streamHeartbeatLabel} | 流式监听状态: ${streamListenerLabel}`,
        `客户端/宿主超时: 宿主天花板 ${hostCeilingLabel} | ${clientTimeoutLabel}`,
        `单写者交接说明: 桌面端上线后优先复用桌面实时桥；无界面新建的会话将在释放租约并上线桌面端后自动安全补齐来源标题与工作区归属。`,
      ];
      const sourceConvWarning = describeCodexEnvConvWarning(convResolved);
      if (sourceConvWarning) {
        sdkLines.push(`SOURCE_CONV_WARNING: ${sourceConvWarning}`);
      }
      const hostCeilingWarning = describeHostCeilingWarning(syncPlan, sourceHost);
      if (hostCeilingWarning) {
        sdkLines.push(`TIMEOUT_WARNING: ${hostCeilingWarning}`);
      }
      if (Array.isArray(cap.cwdLocks)) {
        const sdkLocksText = cap.cwdLocks
          .map(
            (l) =>
              `- ${l.cwd} → ${l.sessionId}${l.title ? `「${l.title}」` : ''} (${l.stalled ? `STALLED ${l.idleSec}s` : `${((l.elapsedMs || 0) / 1000).toFixed(1)}s`})`,
          )
          .join('\n');
        sdkLines.push('', '当前活跃目录写锁:', sdkLocksText || '（无）');
      }
      if (Array.isArray(cap.mcpServers)) {
        const sdkMcpText = cap.mcpServers
          .map((m) => `- ${m.name} (${m.transport || 'unknown'})`)
          .join('\n');
        sdkLines.push(
          '',
          'DSH 已配置 MCP 服务（无界面 SDK 自动投影加载，可直接委派 DSH 调用）:',
          sdkMcpText || '（无）',
        );
      }
      if (Array.isArray(cap.conversationSessions) && cap.conversationSessions.length > 0) {
        sdkLines.push(
          '',
          '当前来源会话已关联的 DSH 会话:',
          ...cap.conversationSessions.map(
            (s) => `- ${s.sessionId} [${s.state || 'IDLE'}]${s.title ? `「${s.title}」` : ''}${s.cwd ? ` (${s.cwd})` : ''}`,
          ),
        );
      }
      if (Array.isArray(cap.workspaces)) {
        const wsHeading = cap.workspacesFilteredByCwd
          ? `已注册 DSH 工作区（按 cwd 过滤：匹配 ${cap.workspaces.length} / 共 ${cap.totalWorkspaces ?? '?'} 个）:`
          : '已注册 DSH 工作区:';
        const wsLines = cap.workspaces.map((w) => {
          const extra = Array.isArray(w.paths) && w.paths.length > 1 ? ` (+${w.paths.length - 1} 目录)` : '';
          return `- ${w.title}: ${w.path || '未知目录'}${extra} [${w.id}]`;
        });
        sdkLines.push('', wsHeading, wsLines.length > 0 ? wsLines.join('\n') : '（无）');
      }
      if (wantSkills && Array.isArray(cap.skills)) {
        sdkLines.push(
          '',
          '本地发现的 Skill 清单:',
          cap.skills.length > 0
            ? cap.skills.map((s) => `- ${s.name} [${s.source}]: ${s.description || '（无简介）'}`).join('\n')
            : '（无）',
        );
      }
      return { text: sdkLines.join('\n'), isError: !cap.sdkReady };
    }

    health = routed.result.data;
    legacyBridge = routed.result.legacy;

    let legacyModels = null;
    let modelsError = null;
    if (legacyBridge && wantModels) {
      try {
        const m = await callBridge('GET', '/models', undefined, 10000);
        legacyModels = m?.catalog ?? null;
      } catch (err) {
        modelsError = err instanceof Error ? err.message : String(err);
      }
    }
    const modelsCatalog = health.models ?? legacyModels;
    let modelsText = '';
    if (modelsCatalog) {
      const groups = modelsCatalog.groups || [];
      modelsText = groups
        .map((g) => `- ${g.id} (${g.name}): ${(g.models || []).map((x) => x.id).join(', ')}`)
        .join('\n');
    } else if (health.modelsError || modelsError) {
      modelsText = `（获取模型目录失败: ${health.modelsError || modelsError}）`;
    }

    const wsText = (health.workspaces || [])
      .map((w) => {
        const extraDirs = Array.isArray(w.paths) && w.paths.length > 1 ? ` (+${w.paths.length - 1} 目录)` : '';
        return `- ${w.title}: ${w.path || '未知目录'}${extraDirs} [${w.id}]`;
      })
      .join('\n');
    const locksText = (health.cwdLocks || [])
      .map(
        (l) =>
          `- ${l.cwd} → ${l.sessionId}${l.title ? `「${l.title}」` : ''} (${l.stalled ? `STALLED ${l.idleSec}s` : `${((l.elapsedMs || 0) / 1000).toFixed(1)}s`})`,
      )
      .join('\n');
    const mcpText = (health.mcpServers || [])
      .map((m) => {
        const activated = typeof m.source === 'string' && m.source.includes('runtime') && m.source !== 'runtime';
        return `- ${m.name} (${m.transport || 'unknown'}${activated ? ', 已激活' : ''})`;
      })
      .join('\n');
    const rawSkills = Array.isArray(health.skills) ? health.skills : [];
    const customSkillLines = rawSkills
      .filter((s) => s && s.name && s.source !== 'bundled')
      .map((s) => `- ${s.name}${s.source ? ` [${s.source}]` : ''}: ${s.description || '（无简介）'}`);
    const bundledSkillNames = rawSkills
      .filter((s) => s && s.name && s.source === 'bundled')
      .map((s) => s.name);
    if (bundledSkillNames.length > 0) {
      customSkillLines.push(`- （DSH 内置技能）: ${bundledSkillNames.join(', ')}`);
    }
    const skillsText = customSkillLines.join('\n');
    const convSessionsText = (health.conversationSessions || [])
      .map(
        (s) =>
          `- ${s.sessionId} [${s.state || 'IDLE'}]${s.title ? `「${s.title}」` : ''}${s.cwd ? ` (${s.cwd})` : ''}`,
      )
      .join('\n');
    const def = health.defaultModel
      ? `${health.defaultModel.provider}/${health.defaultModel.model}${health.defaultModel.reasoningEffort ? ` (${health.defaultModel.reasoningEffort})` : ''}`
      : '未知';
    const defaultReasoningEffort = typeof health.defaultReasoningEffort === 'string'
      ? health.defaultReasoningEffort.trim()
      : '';
    // /capabilities 携带热生效配置摘要；无 config 字段时回退到顶层字段，保持兼容
    const cfg = health.config && typeof health.config === 'object' ? health.config : {};
    const fmtModel = (provider, model) => (provider && model ? `${provider}/${model}` : null);
    const outsourceModel =
      fmtModel(cfg.defaultProvider, cfg.defaultModel) ||
      (cfg.defaultProvider ? `${cfg.defaultProvider}/（跟随该渠道默认）` : null) ||
      '跟随 DSH 桌面端默认';
    const reasoningLabel =
      typeof cfg.defaultReasoningEffort === 'string' && cfg.defaultReasoningEffort.trim()
        ? cfg.defaultReasoningEffort.trim()
        : defaultReasoningEffort || '跟随模型默认（续聊沿用会话当前设置）';
    const reuseLabel = cfg.autoReuseSession === false
      ? '关闭（每次新建会话）'
      : `开启${Number(cfg.reuseMaxIdleMinutes) > 0 ? `（空闲 ≤ ${cfg.reuseMaxIdleMinutes} 分钟才复用）` : '（不限空闲时长）'}`;
    const timeoutSec = Number.isFinite(cfg.defaultTimeoutSec) ? cfg.defaultTimeoutSec : 600;
    const stallSec = Number.isFinite(cfg.defaultStallTimeoutSec)
      ? cfg.defaultStallTimeoutSec
      : health.defaultStallTimeoutSec ?? 180;
    const pendingInputSec = Number.isFinite(cfg.pendingInputNotifySec)
      ? cfg.pendingInputNotifySec
      : health.pendingInputNotifySec ?? 10;
    const pendingInputLabel = pendingInputSec > 0 ? `${pendingInputSec}s` : '关闭（沿用卡死阈值）';
    const includeSessionHistoryDefault =
      (Object.prototype.hasOwnProperty.call(cfg, 'includeSessionHistoryDefault')
        ? cfg.includeSessionHistoryDefault
        : health.includeSessionHistoryDefault) !== false;
    const includeSessionHistoryLabel = includeSessionHistoryDefault ? '开启' : '关闭';
    const streamHeartbeatSec = Number.isFinite(health.streamHeartbeatSec) ? health.streamHeartbeatSec : null;
    const streamHeartbeatLabel =
      streamHeartbeatSec === null
        ? '未知（旧版 Bridge）'
        : streamHeartbeatSec <= 0
          ? '关闭'
          : Array.isArray(health.fields)
            ? `${streamHeartbeatSec}s${health.streamHeartbeatAuto === true ? '（跟随卡死阈值对半）' : '（自定义）'}`
            : `${streamHeartbeatSec}s`;
    const streamListenerLabel =
      health.streamListenerAvailable === true
        ? '可用'
        : health.streamListenerAvailable === false
          ? '不可用（回退事件判定）'
          : '未知（旧版 Bridge）';
    const capabilityLabel = Array.isArray(health.fields)
      ? `能力查询: detail=${health.detail || 'standard'} | fields=${health.fields.length > 0 ? health.fields.join(',') : '（无）'}`
      : '能力查询: 旧版 /health 兼容';
    // 客户端一侧的同步超时规划：与 dsh_run / dsh_resume 同一套解析，便于用户自查是否被宿主天花板卡住
    const hostCeiling = resolveHostTimeoutMs();
    const hostCeilingMs = hostCeiling ?? DEFAULT_HOST_TIMEOUT_MS;
    const syncPlan = planSyncHttpTimeout({
      effectiveTimeoutMs: Math.round(timeoutSec) * 1000,
      effectiveTimeoutSec: Math.round(timeoutSec),
      source: 'health',
    });
    const hostCeilingLabel = hostCeiling === null
      ? `${Math.round(hostCeilingMs / 1000)}s（默认参考基线，未设置 DSH_EXECUTOR_HOST_TIMEOUT_MS）`
      : `${Math.round(hostCeilingMs / 1000)}s（DSH_EXECUTOR_HOST_TIMEOUT_MS）`;
    const clientTimeoutLabel = syncPlan.exceeds
      ? `客户端将按设置页上限请求 ${Math.round(syncPlan.httpTimeout / 1000)}s，但宿主外层可能先超时`
      : `客户端按设置页上限请求 ${Math.round(syncPlan.httpTimeout / 1000)}s，未超过宿主天花板`;
    const activeUrl =
      Number.isInteger(health?.port) && health.port > 0 ? `http://127.0.0.1:${health.port}` : resolveBridgeBaseUrl();
    const minimum = health.minVersion ? `最低要求 ${health.minVersion}，` : '';
    const convSourceLabel =
      convResolved.source === 'explicit'
        ? `${convId}（显式传参）`
        : convResolved.source === 'codex-env'
          ? `${convId}（MCP 进程环境变量 CODEX_THREAD_ID）`
          : '未提供';
    const outLines = [
      `DSH 桌面端实时桥状态: 在线 (bridge v${health.version || '?'}, mcp v${SERVER_VERSION}, PID=${health.pid}, ${activeUrl})`,
      `WAIT_SCRIPT: ${WAIT_SCRIPT_PATH}`,
      capabilityLabel,
      `原生提问监听: ${health.questionListenerRegistered ? '已注册（实际作答以 CAN_ANSWER 为准）' : '未注册或桥接端尚未更新，使用桌面交互'}`,
      `DSH 版本: ${health.dshVersion || '未探测到'}（${minimum}实机基线 ${health.testedMaxVersion || '?'}）`,
      `外包默认模型: ${outsourceModel}（仅新建会话生效；续聊沿用会话当前模型） | 默认推理强度: ${reasoningLabel}`,
      `应急兜底模型: ${describeFallbackConfig(health)}`,
      `默认外包 Preset: ${cfg.defaultAgentPreset || health.defaultAgentPreset || 'standard'} | 默认访问模式: ${cfg.defaultAccessMode || 'write'} | 运行中任务数: ${health.activeTasks ?? 0}`,
      `会话自动复用: ${reuseLabel} | 来源标识: ${sourceHost} | 来源会话: ${convSourceLabel} | 自动创建工作区: ${cfg.autoCreateWorkspace === true ? '开启' : '关闭'}`,
      `设置页同步等待上限: ${timeoutSec}s | 待审批快速唤醒: ${pendingInputLabel} | 卡死熔断阈值: ${stallSec}s | 超长落盘阈值: ${cfg.inlineSummaryLimit ?? health.inlineSummaryLimit ?? 8000} 字符`,
      `离线/历史查询附带全量上下文: ${includeSessionHistoryLabel}`,
      `桌面离线无界面策略: ${cfg.headlessMode || resolveHeadlessMode({ configFilePath: LIVE_BRIDGE_CONFIG_PATH })}`,
      `流式保活心跳: ${streamHeartbeatLabel} | 流式监听状态: ${streamListenerLabel}`,
      `客户端/宿主超时: 宿主天花板 ${hostCeilingLabel} | ${clientTimeoutLabel}`,
      `桌面端默认执行模型: ${def}`,
    ];
    const sourceConvWarning = describeCodexEnvConvWarning(convResolved);
    if (sourceConvWarning) {
      outLines.push(`SOURCE_CONV_WARNING: ${sourceConvWarning}`);
    }
    const hostCeilingWarning = describeHostCeilingWarning(syncPlan, sourceHost);
    if (hostCeilingWarning) {
      outLines.push(`TIMEOUT_WARNING: ${hostCeilingWarning}`);
    }
    if (health.versionNotice) {
      outLines.push(`VERSION_NOTICE: ${health.versionNotice}`);
    }
    if (locksText) {
      outLines.push('', '当前活跃目录写锁:', locksText);
    } else if (health.cwdLocks && Array.isArray(health.cwdLocks) && health.cwdLocks.length === 0) {
      outLines.push('', '当前活跃目录写锁:', '（无）');
    }
    if (Array.isArray(health.mcpServers)) {
      outLines.push('', 'DSH 已配置 MCP 服务（可直接委派 DSH 调用，无需主模型代劳）:', mcpText || '（无）');
    }
    if (Array.isArray(health.skills)) {
      outLines.push('', 'DSH 已安装 Skill 清单（可直接指挥 DSH 调用，无需编排端重复安装）:', skillsText || '（无）');
    }
    if (convSessionsText) {
      outLines.push('', '当前来源会话已关联的 DSH 会话（继续处理请优先原地续写）:', convSessionsText);
    }
    if (health.reports && typeof health.reports === 'object') {
      const reportDir = health.reports.reportDirResolved || health.reports.dir || '未知';
      outLines.push(
        '',
        `报告目录: ${reportDir} | 报告文件数: ${health.reports.fileCount ?? 0} | 落盘阈值: ${cfg.inlineSummaryLimit ?? health.inlineSummaryLimit ?? 8000} 字符`,
      );
    }
    if (Array.isArray(health.workspaces)) {
      const workspacesHeading = health.workspacesFilteredByCwd
        ? `已注册 DSH 工作区（按 cwd 过滤：匹配 ${health.workspaces.length} / 共 ${health.totalWorkspaces ?? '?'} 个）:`
        : '已注册 DSH 工作区:';
      outLines.push('', workspacesHeading, wsText || '（无）');
    }
    if (wantModels || modelsCatalog || health.modelsError || modelsError) {
      outLines.push('', '可用执行模型列表:', modelsText || '（无）');
    }
    return { text: outLines.join('\n'), isError: false };
  }

  if (toolName === 'dsh_run') {
    const enforce = args.enforceProtocol !== false;
    const wait = args.wait !== false;
    const idempotencyKey = resolveIdempotencyKey(args.idempotencyKey);
    const accessMode = args.accessMode === 'read-only' ? 'read-only' : args.accessMode === 'write' ? 'write' : undefined;
    const sourceHost = resolveOrchestratorHost(args.sourceHost);
    const convResolved = resolveSourceConversationId(args.sourceConversationId, sourceHost);
    const sourceConversationId = convResolved.id;
    // 兼容旧版 Bridge。新版 Bridge 还会按默认或继承的模式补齐约束。
    let finalTask = withAccessProtocol(args.task, accessMode);
    if (enforce) {
      finalTask = `${finalTask}${ANTI_GUESS_PROTOCOL}`;
    }
    // 同步等待上限动态联动：显式传参 > 桥端 /health 热配置 > 本地配置文件 > 出厂 600s
    const explicitTimeoutMs = Number.isInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : undefined;
    const syncPlan = wait ? planSyncHttpTimeout(await resolveSyncTimeout(explicitTimeoutMs)) : null;
    const httpTimeout = syncPlan ? syncPlan.httpTimeout : 30_000;
    const runPayload = {
      task: finalTask,
      idempotencyKey,
      cwd: args.cwd,
      sourceConversationId,
      sourceHost,
      title: args.title,
      forceNewSession: args.forceNewSession === true,
      ...(accessMode ? { accessMode } : {}),
      agentPreset: args.agentPreset,
      provider: args.provider,
      model: args.model,
      reasoningEffort: args.reasoningEffort,
      wait,
      bridgeQuestions: true,
      stallTimeoutSec: args.stallTimeoutSec,
      inlineSummaryLimit: args.inlineSummaryLimit,
      ...(typeof args.autoCreateWorkspace === 'boolean' ? { autoCreateWorkspace: args.autoCreateWorkspace } : {}),
      ...(explicitTimeoutMs !== undefined ? { timeoutMs: explicitTimeoutMs } : {}),
    };
    const { result: res } = await bridgeRouter.dispatch({
      operation: 'run',
      desktopCall: () => callBridge('POST', '/run', runPayload, httpTimeout),
      sdkCall: () => sdkRunner.run(runPayload),
    });
    return {
      text: appendExtraNotices(formatRunReport(res), {
        timeoutWarning: describeHostCeilingWarning(syncPlan, sourceHost),
        sourceConvWarning: describeCodexEnvConvWarning(convResolved),
      }),
      isError: res.status === 'ERROR',
    };
  }

  if (toolName === 'dsh_resume') {
    const wait = args.wait !== false;
    const sourceHost = resolveOrchestratorHost();
    const idempotencyKey = resolveIdempotencyKey(args.idempotencyKey);
    const accessMode = args.accessMode === 'read-only' ? 'read-only' : args.accessMode === 'write' ? 'write' : undefined;
    const finalMessage = withAccessProtocol(args.message, accessMode);
    // 同步等待上限动态联动：与 dsh_run 同一套解析（显式 > /health > 本地配置 > 600s）
    const explicitTimeoutMs = Number.isInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : undefined;
    const syncPlan = wait ? planSyncHttpTimeout(await resolveSyncTimeout(explicitTimeoutMs)) : null;
    const httpTimeout = syncPlan ? syncPlan.httpTimeout : 30_000;
    const resumePayload = {
      sessionId: args.sessionId,
      message: finalMessage,
      cwd: args.cwd,
      sourceHost,
      idempotencyKey,
      ...(accessMode ? { accessMode } : {}),
      provider: args.provider,
      model: args.model,
      reasoningEffort: args.reasoningEffort,
      wait,
      bridgeQuestions: true,
      stallTimeoutSec: args.stallTimeoutSec,
      inlineSummaryLimit: args.inlineSummaryLimit,
      ...(explicitTimeoutMs !== undefined ? { timeoutMs: explicitTimeoutMs } : {}),
    };
    const { result: res } = await bridgeRouter.dispatch({
      operation: 'resume',
      sessionAffinityId: args.sessionId,
      rejectDesktopIfSdkLeased: true,
      desktopCall: () => callBridge('POST', '/resume', resumePayload, httpTimeout),
      sdkCall: () => sdkRunner.resume(resumePayload),
    });
    return {
      text: appendExtraNotices(formatRunReport(res), {
        timeoutWarning: describeHostCeilingWarning(syncPlan, sourceHost),
      }),
      isError: res.status === 'ERROR',
    };
  }

  if (toolName === 'dsh_answer') {
    const { sessionId, sourceConversationId, requestId, answers, delegateToDesktop } = args;
    const answerPayload = { sessionId, sourceConversationId, requestId, answers, delegateToDesktop };
    const { result: res } = await bridgeRouter.dispatch({
      operation: 'answer',
      sessionAffinityId: sessionId,
      desktopCall: () => callBridge('POST', '/answer', answerPayload, 10_000),
      sdkCall: () => sdkRunner.answer(answerPayload),
    });
    const action =
      res.kind === 'approval'
        ? res.delegated
          ? '权限审批已取消（无界面模式下转交桌面会按取消处理）'
          : `权限审批决定（${res.outcome}）已回传给无界面 DSH`
        : res.delegated
          ? '问题已转交 DSH 桌面，请提醒用户处理'
          : '答案已送回原生提问';
    return { text: `${action}。继续等待原会话 ${sessionId}，不要重复派单或调用 dsh_resume。`, isError: false };
  }

  if (toolName === 'dsh_cancel') {
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId.trim() : '';
    const taskId = typeof args.taskId === 'string' ? args.taskId.trim() : '';
    if (!sessionId && !taskId) throw new Error('缺少 sessionId 或 taskId');
    const cancelPayload = { ...(sessionId ? { sessionId } : {}), ...(taskId ? { taskId } : {}) };
    const { result: res } = await bridgeRouter.dispatch({
      operation: 'cancel',
      sessionAffinityId: sessionId,
      taskAffinityId: taskId,
      desktopCall: () => callBridge('POST', '/cancel', cancelPayload, 10_000),
      sdkCall: () => sdkRunner.cancel(cancelPayload),
    });
    const notice = res.versionNotice ? `\nVERSION_NOTICE: ${res.versionNotice}` : '';
    const taskLabel = res.taskId ? `（TASK_ID: ${res.taskId}）` : '';
    return { text: `已发送取消指令给会话 ${res.sessionId}${taskLabel}。${notice}`, isError: false };
  }

  throw new Error(`未知工具: ${toolName}`);
}

/** 向 stdout 发送单条 JSON-RPC 2.0 响应帧 */
function writeMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

/** 主 stdio JSON-RPC 2.0 事件循环（带在途请求计数，stdin 关闭时等待未完成请求优雅结束） */
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let inflightCount = 0;
let stdinClosed = false;

let exiting = false;
function maybeExit() {
  if (stdinClosed && inflightCount === 0 && !exiting) {
    exiting = true;
    void sdkRunner.shutdown('mcp-stdin-closed').finally(() => {
      process.exit(0);
    });
  }
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (exiting) return;
    exiting = true;
    void sdkRunner.shutdown(`signal-${sig}`).finally(() => {
      process.exit(0);
    });
  });
}

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch (err) {
    process.stderr.write(`[dsh-executor] 无效 JSON 输入: ${err.message}\n`);
    return;
  }

  const { id, method, params } = req;
  if (id === undefined || id === null) {
    return;
  }

  inflightCount += 1;
  (async () => {
    try {
      if (method === 'initialize') {
        clientHost = identifyClientHost(params?.clientInfo?.name);
        const protocolVersion = params?.protocolVersion || '2024-11-05';
        writeMessage({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          },
        });
        return;
      }

      if (method === 'ping') {
        writeMessage({ jsonrpc: '2.0', id, result: {} });
        return;
      }

      if (method === 'tools/list') {
        writeMessage({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments || {};
        try {
          const { text, isError } = await handleToolCall(toolName, toolArgs);
          writeMessage({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text }],
              ...(isError ? { isError: true } : {}),
            },
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          writeMessage({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `执行失败: ${msg}` }],
              isError: true,
            },
          });
        }
        return;
      }

      writeMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      writeMessage({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: msg },
      });
    }
  })().finally(() => {
    inflightCount -= 1;
    maybeExit();
  });
});

rl.on('close', () => {
  stdinClosed = true;
  maybeExit();
});
