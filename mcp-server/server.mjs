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

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { withAccessProtocol } from '../lib/access-protocol.js';
import {
  DSH_HOME_PATH,
  formatRunReport as formatSharedRunReport,
  isConnectionRefusedError,
  readBridgeToken,
  readRuntimeBridgeUrl,
  resolveBridgeBaseUrl,
} from './shared.mjs';

const SERVER_NAME = 'dsh-executor';
const SERVER_VERSION = '1.0.10';
const WAIT_SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'wait.mjs');

/** 桥接端热生效配置的本地回退路径（与 dsh-live-bridge 的 CONFIG_FILE_PATH 对齐） */
const LIVE_BRIDGE_CONFIG_PATH =
  process.env.DSH_LIVE_BRIDGE_CONFIG_FILE || path.join(DSH_HOME_PATH, 'live-bridge-config.json');

/** 同步等待上限的出厂回退值（秒）：/health 与本地配置都读不到时使用 */
const FALLBACK_SYNC_TIMEOUT_SEC = 600;

/** 宿主 timeoutMs 天花板未通过环境变量声明时，仅用于触发提示的参考基线（不截断请求） */
const DEFAULT_HOST_TIMEOUT_MS = 620_000;

/** 客户端 HTTP 超时硬上限：与设置页 defaultTimeoutSec 上限 3600s 对齐后再留 30s 余量 */
const MAX_HTTP_TIMEOUT_MS = 3_630_000;

/** /health 轻读超时（毫秒）：读不到立即回退本地配置，不拖慢任务派发 */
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
      throw httpErr;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** 封装对本机 DSH 桌面端实时桥的 HTTP 请求（含动态端口发现与容错重试） */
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
            throw new Error(
              `无法连接到本机 DSH 实时桥（已尝试 ${primaryUrl} 与 ${discoveredUrl}）。请确认：\n` +
                `1. DSH 桌面端已经启动；\n` +
                `2. 若刚刚安装或更新 dsh-live-orchestrator 插件，请先重启一次 DSH 使其生效。`,
            );
          }
          throw retryErr;
        }
      }
      throw new Error(
        `无法连接到本机 DSH 实时桥（${primaryUrl}）。请确认：\n` +
          `1. DSH 桌面端已经启动；\n` +
          `2. 若刚刚安装或更新 dsh-live-orchestrator 插件，请先重启一次 DSH 使其生效。`,
      );
    }
    if (err?.name === 'AbortError') {
      throw new Error(
        `调用 DSH 桌面端实时桥超时（>${Math.round(timeoutMs / 1000)}s），会话仍在 DSH 桌面端继续运行，可传 wait:false 或用 dsh_status(sessionId) 查询进度。`,
      );
    }
    throw err;
  }
}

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
 * 优先级：调用方显式 timeoutMs > 桥接端 /health 热生效配置 > 本地配置文件 > 出厂 600s。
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
    // /health 免 token 且体量很小；轻探活跳过技能扫描，失败不阻断派发，直接走下一优先级
    health = await callBridge('GET', '/health?includeSkills=0', undefined, HEALTH_PROBE_TIMEOUT_MS);
  } catch {
    health = null;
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
  description: '可选推理强度。常见值为 off / minimal / low / medium / high / xhigh / max，实际可选值以目标模型公布的档位为准。优先使用本参数，其次使用桥接配置 defaultReasoningEffort。均未设置时，新会话沿用桌面端默认，续聊保留当前设置，切换模型路由则使用目标模型默认。',
};
/** 工具定义清单（普通原生提问使用 dsh_answer，文本续聊使用 dsh_resume） */
const TOOLS = [
  {
    name: 'dsh_status',
    description:
      '两种用法：① 不传 sessionId 时，检查本机 DSH 桌面端实时桥健康状态，返回 DSH 版本、DSH 设置页当前生效的外包配置（默认模型/推理强度/会话复用与有效期/同步超时/默认访问模式）、当前编排端来源、已配置 MCP 服务清单（如 netcatty/dbx/apipost）、已安装 Skill 清单（名称与一句话简介，传 cwd 时含项目级技能）、可用模型列表、已注册工作区及（传 sourceConversationId 时）当前来源会话已关联的历史 DSH 会话；② 传入 sessionId 时，查询该异步/长任务的实时进度或最终完成报告（支持可选 waitMs 长轮询）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: '可选：要查询进度或结果的 DSH 会话 ID；省略则返回整个实时桥的健康状态、已配置 MCP、已安装 Skill 与模型/工作区列表。',
        },
        sourceConversationId: {
          type: 'string',
          description: '省略 sessionId 时按来源会话 ID 查找关联会话。Codex 缺省取 MCP 进程的 CODEX_THREAD_ID。',
        },
        cwd: {
          type: 'string',
          description: '可选（省略 sessionId 时生效）：项目工作区绝对路径，传入后同时探测该项目目录下挂载的项目级 Skill。',
        },
        includeSkills: {
          type: 'boolean',
          description: '可选（省略 sessionId 时生效）：是否在返回中透传 DSH 已安装 Skill 清单（默认 true；传 false 可省略以精简输出）。',
        },
        waitMs: {
          type: 'number',
          description: '可选（仅传 sessionId 时生效）：若任务仍在运行，最多等待多少毫秒再返回（0~60000，默认 0 立即返回当前进度）。',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_run',
    description:
      '向 DSH 桌面端派发开发、修改或重型只读排查任务（支持 DSH 已配置的 netcatty/dbx/apipost 等 MCP），自动归入与 cwd 匹配的 DSH 工作区，显式指定 agentPreset（默认 standard），并以 `<任务标题> <来源标识>:<sourceConversationId>` 命名标题（标题在前，便于侧边栏直接看到任务名；来源随编排端自动识别，可传 sourceHost 覆盖）。默认情况下，同一来源会话在同目录再次调用会自动原地续写上一次空闲 DSH 会话以保留完整上下文（如需强开新会话请传 forceNewSession:true）；复用与否及有效期受 DSH 设置页配置约束。新建会话会套用 DSH 设置页的默认模型/推理强度，续聊沿用该会话当前模型。支持同目录并发硬写锁（write 独占 / read-only 并发）、180s 非破坏性卡死检测（联合追踪子代理树与活跃 Job 进展，并透出待审批/提问阻塞原因）与超长输出自动落盘（>8000 字符）。额度/限流/鉴权/过载/网络等当前模型无法继续的错误出现时，桥接端会在同一会话自动切到设置页配置的兜底模型重试一次（未配置则不降级），返回带 `FALLBACK:` 行；并行请只用一个 DSH 会话并在其内部拉子代理。',
    inputSchema: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: '结构化任务单（建议写清：背景目标、涉及文件路径或 MCP 排查线索、约束边界、验收检查方式）。',
        },
        cwd: {
          type: 'string',
          description: '目标项目工作区的绝对路径（例如 /path/to/your-project 或 D:\\projects\\my-app），用于精准归入 DSH 对应工作区并作为写锁与同会话复用作用域。',
        },
        sourceConversationId: {
          type: 'string',
          description: '用于同目录自动续写。优先传当前会话 ID，Codex 缺省取 MCP 进程的 CODEX_THREAD_ID。无法获取时标记 unknown 并关闭复用。',
        },
        sourceHost: {
          type: 'string',
          description: '可选：单次覆盖标题来源。通常省略，由接入配置或 MCP 客户端名称自动识别。',
        },
        title: {
          type: 'string',
          description: '可选简短中文任务标题；最终标题为 `<任务标题> <来源标识>:<sourceConversationId>`（标题在前）。',
        },
        forceNewSession: {
          type: 'boolean',
          description: '可选：是否强制在 DSH 新建一条全新会话（默认 false，同一来源会话在同目录会优先原地续写原空闲会话以保留上下文）。',
        },
        accessMode: {
          type: 'string',
          enum: ['write', 'read-only'],
          description: '可选：访问模式（默认取 DSH 设置页的默认访问模式，出厂为 write，同目录强制独占写锁防互踩；仅做代码检索/日志排查/数据库查询不改文件时传 read-only 可同目录并发）。',
        },
        agentPreset: {
          type: 'string',
          description: '可选：显式指定本次外包会话使用的 DSH agentPreset（默认取 DSH 设置页配置，出厂为 standard，也可指定 ptc 或自定义外包 preset）。',
        },
        provider: {
          type: 'string',
          description: '可选：仅本次请求覆写的模型渠道（如 deepseek、openai、anthropic 等 DSH 已配置的渠道 ID）；不填时新建会话采用 DSH 设置页默认，续聊沿用该会话当前模型。',
        },
        model: {
          type: 'string',
          description: '可选：仅本次请求覆写的模型 ID（以目标渠道下实际可用模型为准，如 deepseek-chat）；不填时新建会话采用 DSH 设置页默认，续聊沿用该会话当前模型。',
        },
        reasoningEffort: reasoningEffortSchema,
        wait: {
          type: 'boolean',
          description: '是否同步阻塞等待本轮完成（默认 true）；预计超过 1 分钟的任务请设 false 立即返回 sessionId，再用 wait.mjs 后台静默等待避免 3 分钟超时丢失 sessionId。',
        },
        stallTimeoutSec: {
          type: 'number',
          description: '可选：非破坏性卡死判定秒数（默认沿用 DSH 设置页配置，出厂 180；整棵子代理树与活跃 Job 连续该时长均无新进展且仍运行则返回 STATUS: STALLED，传 0 关闭）。',
        },
        inlineSummaryLimit: {
          type: 'number',
          description: '可选：直接内联返回的正文字符上限（默认沿用 DSH 设置页配置，出厂 8000；超出自动落盘至 ~/.dsh/live-bridge-reports/ 并回传首尾预览与路径）。',
        },
        autoCreateWorkspace: {
          type: 'boolean',
          description: '若 cwd 在 DSH 中尚未建工作区，是否自动创建对应工作区（不传则取 DSH 设置页配置，出厂 false）。',
        },
        enforceProtocol: {
          type: 'boolean',
          description: '是否在任务单末尾自动附加“遇关键歧义暂停并提问，兼容 STATUS: NEED_INPUT”纪律（默认 true）。',
        },
        timeoutMs: {
          type: 'number',
          description: '仅 wait:true 时生效的单轮等待超时毫秒数（不传则取 DSH 设置页的同步等待上限，出厂 600000，即 10 分钟）；超时不会中止 DSH 会话。',
        },
      },
      required: ['task', 'cwd'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_resume',
    description:
      '沿用已有 sessionId 在 DSH 桌面端原地续聊：适用于同一任务的后续轮次继续处理（跟进排查、补充修改、提交代码）、回答执行器回报的 NEED_INPUT 疑问或按 git diff 审阅意见定点微调，完整保留前序上下文记忆。支持 wait:false 非阻塞派发、同目录写锁校验与卡死检测。额度/限流/鉴权/过载/网络等当前模型无法继续的错误出现时，桥接端会在同一会话自动切到设置页配置的兜底模型重试一次（未配置则不降级），返回带 `FALLBACK:` 行；并行请只用一个 DSH 会话并在其内部拉子代理。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: '上一轮 dsh_run 返回的 DSH 会话 ID。',
        },
        message: {
          type: 'string',
          description: '补充说明、问题回答或定点修改指令。',
        },
        cwd: {
          type: 'string',
          description: '可选项目绝对路径（用于写锁校验与采集最新 git diff --stat）。',
        },
        accessMode: {
          type: 'string',
          enum: ['write', 'read-only'],
          description: '省略时继承仍在跟踪的上一轮模式，否则使用设置页默认值。只读追问建议显式传 read-only。',
        },
        provider: {
          type: 'string',
          description: '可选：临时切换本轮模型渠道。',
        },
        model: {
          type: 'string',
          description: '可选：临时切换本轮模型 ID。',
        },
        reasoningEffort: reasoningEffortSchema,
        wait: {
          type: 'boolean',
          description: '是否同步等待本轮完成（默认 true）；长任务设 false 立即返回，再用 wait.mjs 或 dsh_status 收结果。',
        },
        stallTimeoutSec: {
          type: 'number',
          description: '可选：非破坏性卡死判定秒数（默认沿用会话设置或 DSH 设置页配置；传 0 关闭）。',
        },
        inlineSummaryLimit: {
          type: 'number',
          description: '可选：超长输出自动落盘阈值（默认沿用会话设置或 DSH 设置页配置）。',
        },
        timeoutMs: {
          type: 'number',
          description: '仅 wait:true 时生效的单轮等待超时毫秒数（不传则取 DSH 设置页的同步等待上限，出厂 600000）。',
        },
      },
      required: ['sessionId', 'message'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_answer',
    description: '回答 WAITING_INPUT 中 CAN_ANSWER: true 的普通原生问题，或单独传 delegateToDesktop:true 转交桌面。不用于审批或文本 NEED_INPUT。沿用当前来源会话 ID。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: { type: 'string' },
        sourceConversationId: { type: 'string', description: '当前编排线程的真实 ID，必须与派单来源一致。' },
        requestId: { type: 'string', description: '本次提问的 REQUEST_ID。' },
        answers: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              selected: { type: 'array', items: { type: 'string' }, description: '选项标签原文，非序号。' },
              custom: { type: 'string', description: '自定义回答。' },
            },
            required: ['id'],
            additionalProperties: false,
          },
        },
        delegateToDesktop: { type: 'boolean' },
      },
      required: ['sessionId', 'sourceConversationId', 'requestId'],
      additionalProperties: false,
    },
  },
  {
    name: 'dsh_cancel',
    description: '取消 DSH 桌面端中正在运行的指定会话轮次（配合 wait:false 异步模式使用效果最佳）。',
    inputSchema: {
      type: 'object',
      properties: {
        sessionId: {
          type: 'string',
          description: '要取消的 DSH 会话 ID。',
        },
      },
      required: ['sessionId'],
      additionalProperties: false,
    },
  },
];

/** 封装共享格式化函数，透传当前 MCP 端的 wait.mjs 路径 */
function formatRunReport(res) {
  return formatSharedRunReport(res, { waitScriptPath: WAIT_SCRIPT_PATH, mode: 'mcp' });
}

/** 从 /health 读取应急兜底配置并格式化成一行状态；未配置时明确引导，字段缺省安全降级，绝不抛错 */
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
    // 若传入 sessionId，查单个任务的实时进度或最终结果
    if (typeof args.sessionId === 'string' && args.sessionId.trim()) {
      const sid = args.sessionId.trim();
      const waitMs =
        Number.isFinite(args.waitMs) && args.waitMs > 0 ? Math.min(Math.round(args.waitMs), 60_000) : 0;
      const qs = new URLSearchParams({ sessionId: sid, ...(waitMs > 0 ? { waitMs: String(waitMs) } : {}) });
      const res = await callBridge('GET', `/status?${qs.toString()}`, undefined, waitMs + 15_000);
      return { text: formatRunReport(res), isError: res.status === 'ERROR' };
    }

    // 省略 sessionId 时，返回整个 DSH 桌面端实时桥的健康状态、版本、默认配置、写锁、已配 MCP、已安装 Skill、关联历史会话、模型与工作区列表
    const sourceHost = resolveOrchestratorHost();
    const convResolved = resolveSourceConversationId(args.sourceConversationId, sourceHost);
    const convId = convResolved.id;
    const queryCwd = typeof args.cwd === 'string' && args.cwd.trim() ? args.cwd.trim() : '';
    const includeSkills = args.includeSkills !== false;
    const healthParams = new URLSearchParams();
    if (convId) healthParams.set('sourceConversationId', convId);
    if (queryCwd) healthParams.set('cwd', queryCwd);
    if (!includeSkills) healthParams.set('includeSkills', '0');
    const healthQuery = healthParams.toString();
    const healthEndpoint = healthQuery ? `/health?${healthQuery}` : '/health';
    const health = await callBridge('GET', healthEndpoint, undefined, 5000);
    let modelsText = '';
    try {
      const m = await callBridge('GET', '/models', undefined, 10000);
      const groups = m?.catalog?.groups || [];
      modelsText = groups
        .map((g) => `- ${g.id} (${g.name}): ${(g.models || []).map((x) => x.id).join(', ')}`)
        .join('\n');
    } catch (err) {
      modelsText = `（获取模型目录失败: ${err.message}）`;
    }
    const wsText = (health.workspaces || []).map((w) => `- ${w.title}: ${w.path} [${w.id}]`).join('\n');
    const locksText = (health.cwdLocks || [])
      .map(
        (l) =>
          `- ${l.cwd} → ${l.sessionId}${l.title ? `「${l.title}」` : ''} (${l.stalled ? `STALLED ${l.idleSec}s` : `${((l.elapsedMs || 0) / 1000).toFixed(1)}s`})`,
      )
      .join('\n');
    const mcpText = (health.mcpServers || [])
      .map((m) => `- ${m.name} (${m.transport || 'unknown'}${m.source === 'config+runtime' ? ', 已激活' : ''})`)
      .join('\n');
    const rawSkills = includeSkills && Array.isArray(health.skills) ? health.skills : [];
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
    // /health 携带 DSH 设置页热生效配置；无 config 字段时回退到顶层字段，保持兼容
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
    const stallSec = Number.isFinite(cfg.defaultStallTimeoutSec) ? cfg.defaultStallTimeoutSec : health.defaultStallTimeoutSec ?? 180;
    const pendingInputSec = Number.isFinite(cfg.pendingInputNotifySec)
      ? cfg.pendingInputNotifySec
      : health.pendingInputNotifySec ?? 10;
    const pendingInputLabel = pendingInputSec > 0 ? `${pendingInputSec}s` : '关闭（沿用卡死阈值）';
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
      `原生提问监听: ${health.questionListenerRegistered ? '已注册（实际作答以 CAN_ANSWER 为准）' : '未注册或桥接端尚未更新，使用桌面交互'}`,
      `DSH 版本: ${health.dshVersion || '未探测到'}（${minimum}实机基线 ${health.testedMaxVersion || '?'}）`,
      `外包默认模型: ${outsourceModel}（仅新建会话生效；续聊沿用会话当前模型） | 默认推理强度: ${reasoningLabel}`,
      `应急兜底模型: ${describeFallbackConfig(health)}`,
      `默认外包 Preset: ${cfg.defaultAgentPreset || health.defaultAgentPreset || 'standard'} | 默认访问模式: ${cfg.defaultAccessMode || 'write'} | 运行中任务数: ${health.activeTasks ?? 0}`,
      `会话自动复用: ${reuseLabel} | 来源标识: ${sourceHost} | 来源会话: ${convSourceLabel} | 自动创建工作区: ${cfg.autoCreateWorkspace === true ? '开启' : '关闭'}`,
      `设置页同步等待上限: ${timeoutSec}s | 待审批快速唤醒: ${pendingInputLabel} | 卡死熔断阈值: ${stallSec}s | 超长落盘阈值: ${cfg.inlineSummaryLimit ?? health.inlineSummaryLimit ?? 8000} 字符`,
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
    }
    if (mcpText) {
      outLines.push('', 'DSH 已配置 MCP 服务（可直接委派 DSH 调用，无需主模型代劳）:', mcpText);
    }
    if (skillsText) {
      outLines.push('', 'DSH 已安装 Skill 清单（可直接指挥 DSH 调用，无需编排端重复安装）:', skillsText);
    }
    if (convSessionsText) {
      outLines.push('', '当前来源会话已关联的 DSH 会话（继续处理请优先原地续写）:', convSessionsText);
    }
    outLines.push('', '已注册 DSH 工作区:', wsText || '（无）', '', '可用执行模型列表:', modelsText || '（无）');
    return { text: outLines.join('\n'), isError: false };
  }

  if (toolName === 'dsh_run') {
    const enforce = args.enforceProtocol !== false;
    const wait = args.wait !== false;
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
    const res = await callBridge(
      'POST',
      '/run',
      {
        task: finalTask,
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
      },
      httpTimeout,
    );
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
    const accessMode = args.accessMode === 'read-only' ? 'read-only' : args.accessMode === 'write' ? 'write' : undefined;
    const finalMessage = withAccessProtocol(args.message, accessMode);
    // 同步等待上限动态联动：与 dsh_run 同一套解析（显式 > /health > 本地配置 > 600s）
    const explicitTimeoutMs = Number.isInteger(args.timeoutMs) && args.timeoutMs > 0 ? args.timeoutMs : undefined;
    const syncPlan = wait ? planSyncHttpTimeout(await resolveSyncTimeout(explicitTimeoutMs)) : null;
    const httpTimeout = syncPlan ? syncPlan.httpTimeout : 30_000;
    const res = await callBridge(
      'POST',
      '/resume',
      {
        sessionId: args.sessionId,
        message: finalMessage,
        cwd: args.cwd,
        ...(accessMode ? { accessMode } : {}),
        provider: args.provider,
        model: args.model,
        reasoningEffort: args.reasoningEffort,
        wait,
        bridgeQuestions: true,
        stallTimeoutSec: args.stallTimeoutSec,
        inlineSummaryLimit: args.inlineSummaryLimit,
        ...(explicitTimeoutMs !== undefined ? { timeoutMs: explicitTimeoutMs } : {}),
      },
      httpTimeout,
    );
    return {
      text: appendExtraNotices(formatRunReport(res), {
        timeoutWarning: describeHostCeilingWarning(syncPlan, sourceHost),
      }),
      isError: res.status === 'ERROR',
    };
  }

  if (toolName === 'dsh_answer') {
    const { sessionId, sourceConversationId, requestId, answers, delegateToDesktop } = args;
    const res = await callBridge('POST', '/answer', {
      sessionId, sourceConversationId, requestId, answers, delegateToDesktop,
    }, 10_000);
    const action = res.delegated ? '问题已转交 DSH 桌面，请提醒用户处理' : '答案已送回原生提问';
    return { text: `${action}。继续等待原会话 ${sessionId}，不要重复派单或调用 dsh_resume。`, isError: false };
  }

  if (toolName === 'dsh_cancel') {
    const res = await callBridge('POST', '/cancel', { sessionId: args.sessionId }, 10_000);
    const notice = res.versionNotice ? `\nVERSION_NOTICE: ${res.versionNotice}` : '';
    return { text: `已发送取消指令给会话 ${res.sessionId}。${notice}`, isError: false };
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

function maybeExit() {
  if (stdinClosed && inflightCount === 0) {
    process.exit(0);
  }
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
