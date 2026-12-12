/**
 * dsh-live-bridge
 *
 * 作用：在 DSH 桌面端进程内启动一个仅监听 127.0.0.1 的轻量 HTTP 桥接服务，
 * 让外部编排客户端（如 Antigravity 的 dsh-executor MCP）能够直接调用 DSH 桌面端
 * 原生内存服务完成：
 * 1. 按工作区路径（cwd）自动匹配并挂载到对应 DSH 工作区（如 my-project），彻底告别「未分组」；
 * 2. 走官方 `sessionController.create` / `prompt` 通道，会话在 DSH 桌面端侧边栏实时可见、
 *    支持实时观看执行与随时人工接管续写，无需重启 DSH；
 * 3. 统一将来源宿主派发会话的标题规范化为 `<任务标题> <来源标识>:<会话ID>`，便于双向溯源；
 * 4. 外包会话的 `agentPreset` 默认固定为 `standard`，推理强度与模型仅在新建会话时按配置覆写；
 * 5. 支持 `wait: false` 非阻塞异步派发 + `GET /status`（含长轮询）+ 待审批/提问弹窗快速唤醒（默认 10s）与非破坏性卡死检测（默认 180s 整棵子代理树与活跃 Job 均无新进展时提前返回 `STALLED`）；
 * 6. 支持超长输出自动落盘（<=8000 字符直接返回原文；超限写入 `~/.dsh/live-bridge-reports/` 并回传首尾预览与路径）；
 * 7. 支持同目录并发硬写锁（`write` 独占防互踩，`read-only` 共享只读并发 + 结项文件变更硬审计）；
 * 8. 内置 DSH 最低版本检测（不设版本上限，按宿主能力自适应接口），并在事件提取异常或摘要为空时记录 warn 与显式诊断，杜绝静默降级；
 * 9. 提供 DSH 桌面端原生设置页（同源 `/api/dsh-live-bridge/*` 接口）与
 *    `~/.dsh/live-bridge-config.json` 热生效配置：保存后下一次 /run、/resume、/health 立即生效，无需重启 DSH。
 *
 * 配置优先级（高 -> 低）：单次 MCP 显式传参 > UI 持久化配置 > cordis.patch.yml 初始配置 > 代码内置默认值。
 * 监听端口 `port` 仅由 cordis.patch.yml / 默认 24810 控制，设置页只读展示。
 *
 * 版本规范：每次改动插件代码均同步提升 package.json 与 BRIDGE_VERSION。
 *
 * 安全设计：
 * - 强制仅绑定 127.0.0.1（拒绝非 loopback 监听）；
 * - 启动时在 ~/.dsh/.live-bridge-token 生成并复用随机 32 字节本机鉴权令牌，
 *   除 /health 外所有接口均校验 Authorization: Bearer <token>；
 * - 设置页接口复用 DSH webServer 同源与宿主鉴权，不额外开放端口；
 * - 全程零第三方 npm 依赖。
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { withAccessProtocol } from './access-protocol.js';
import {
  CONFIG_FILE_PATH,
  DEFAULT_CONFIG,
  clearStoredConfig,
  resolveEffectiveConfig,
  saveStoredConfig,
} from './config-store.js';
import { registerUiRoutes } from './ui-routes.js';
import { DSH_HOME_PATH } from './dsh-home.js';
import { openDirectory } from './open-dir.js';
import {
  buildReportPath,
  getDefaultReportDir,
  normalizeReportDir,
  resolveReportDir,
} from './report-naming.js';
import {
  getHostStatuses,
  getServerEntryPath,
  installHost,
  uninstallHost,
} from './host-installer.js';

/** 插件在 Cordis 中的稳定名称 */
export const name = 'dsh-live-orchestrator';

/** 声明依赖的 DSH 桌面端核心原生服务（仅保留实际调用的必需服务，降低宿主升级破坏面） */
export const inject = ['sessionController', 'workspaceRegistry', 'agents', 'llm'];

/** 插件当前版本号（与 package.json 保持一致，每次代码变更同步递增） */
const BRIDGE_VERSION = '1.0.7';

/** 实机基线仅供诊断，保留旧版客户端读取的 testedMaxVersion 字段。 */
const TESTED_DSH_BASELINE = '0.2.2-rc.5';
const MIN_DSH_VERSION = '0.2.2-rc.2';

/** 默认监听地址与端口（固定 loopback，避免与 DSH 动态 Web GUI 端口冲突） */
const DEFAULT_HOST = '127.0.0.1';
const DEFAULT_PORT = 24810;

/** GET /status 长轮询单次最大阻塞等待上限（毫秒） */
const MAX_STATUS_WAIT_MS = 60_000;

/** 运行中会话的活跃度心跳检测间隔（毫秒） */
const STALL_POLL_INTERVAL_MS = 5_000;

/** 开启待审批快速唤醒时的细粒度心跳间隔上限（毫秒），兼顾响应速度与低开销 */
const PENDING_INPUT_POLL_INTERVAL_MS = 2_000;

/** 设置页中止任务后等待会话真正空闲（写锁释放）的最长毫秒数 */
const CANCEL_LOCK_WAIT_MS = 5_000;

/** 兜底重试续写时固定投递的提示语（保持原访问模式约束，绝不新建会话） */
const FALLBACK_RETRY_PROMPT =
  '上一轮因模型限流/额度/服务异常中断，请基于已有上下文继续完成原任务，保持原访问模式约束。';

/**
 * DSH 内置 Agent 预设的中文展示名（与 DSH 客户端 i18n 的 presetStandardName / presetPtcName /
 * presetMinimalName / presetCordisName 一致）。预设声明本身不含 name，因此需要用此表补齐标签；
 * 读取失败时也用它兜底，保证设置页下拉框始终有完整的四项可选。
 */
const BUILTIN_AGENT_PRESETS = Object.freeze({
  standard: {
    name: '标准模式',
    description: '处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。',
    order: 1,
  },
  ptc: {
    name: 'PTC 模式',
    description: '包含标准模式的所有能力，更适合批量调用工具，并对结果进行筛选、整理、去重、统计或汇总的任务。',
    order: 2,
  },
  minimal: {
    name: '极简模式',
    description: 'Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。',
    order: 3,
  },
  cordis: {
    name: '创造模式',
    description: '在标准模式能力之上增加运行时检查，用于创建插件与为新任务组合专属预设。',
    order: 4,
  },
});

/**
 * 安全读取 DSH 服务：`ctx.get()` 本身不要求 inject，但上下文代理对未声明的属性会抛异常，
 * 这里统一兜住，保证纯 headless 或服务未就绪时插件仍能正常出状态。
 */
function safeServiceGet(scope, name) {
  try {
    return scope?.get?.(name) ?? null;
  } catch {
    return null;
  }
}

/** 超长报告默认落盘目录（设置页可通过 reportDir 覆盖，不影响项目工作区） */
const DEFAULT_REPORT_DIR = getDefaultReportDir();

/** 内存中最多保留的已完成任务追踪记录数，防止常驻进程内存增长 */
const MAX_TRACKER_ENTRIES = 100;

/** 本机鉴权令牌文件路径 */
const TOKEN_FILE_PATH = path.join(DSH_HOME_PATH, '.live-bridge-token');

/** 本机运行时端口发现文件路径（用于跨端与端口冲突漂移时自动发现实际监听地址） */
const RUNTIME_FILE_PATH =
  process.env.DSH_LIVE_BRIDGE_RUNTIME_FILE || path.join(DSH_HOME_PATH, '.live-bridge-runtime.json');

/** 来源会话 ID -> DSH sessionId 轻量持久化映射文件（跨 DSH 重启仍可续写原会话） */
const CONV_SESSION_MAP_PATH = path.join(DSH_HOME_PATH, '.live-bridge-conv-map.json');

/** 原子写入本机运行时端口发现文件，供 MCP Server 与 wait.mjs 动态发现 */
function writeRuntimeFile(payload) {
  try {
    fs.mkdirSync(path.dirname(RUNTIME_FILE_PATH), { recursive: true });
    const tmpPath = `${RUNTIME_FILE_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    try {
      fs.renameSync(tmpPath, RUNTIME_FILE_PATH);
    } catch {
      fs.copyFileSync(tmpPath, RUNTIME_FILE_PATH);
      try { fs.unlinkSync(tmpPath); } catch {}
    }
  } catch {
    // 发现文件写入失败不阻断桥接服务主流程
  }
}

/** 仅当发现文件仍属于当前进程与端口时才清理，防止误删新实例的发现文件 */
function clearRuntimeFile(expectedPid, expectedPort) {
  try {
    if (!fs.existsSync(RUNTIME_FILE_PATH)) return;
    const raw = fs.readFileSync(RUNTIME_FILE_PATH, 'utf8').replace(/^\uFEFF/u, '').trim();
    if (!raw) return;
    const data = JSON.parse(raw);
    if (Number(data?.pid) === expectedPid && Number(data?.port) === expectedPort) {
      fs.unlinkSync(RUNTIME_FILE_PATH);
    }
  } catch {
    // 忽略清理异常
  }
}

/** 缓存本进程探测到的 DSH 版本信息（同一进程生命周期内不会变化） */
let cachedVersionInfo = null;

/**
 * 解析 SemVer（支持 pre-release，如 0.2.2-rc.5），用于比较版本先后。
 */
function parseSemver(ver) {
  if (typeof ver !== 'string') return null;
  const m = ver.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : null,
  };
}

/**
 * 比较两个 SemVer 字符串：返回 1（a > b）、0（相等）、-1（a < b），无法解析返回 null。
 * 遵循 SemVer 约定：同主次修订号下，正式版（无 pre-release）大于预发布版（rc/beta/alpha）。
 */
function compareSemver(aStr, bStr) {
  const a = parseSemver(aStr);
  const b = parseSemver(bStr);
  if (!a || !b) return null;
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }
  if (!a.pre && !b.pre) return 0;
  if (!a.pre && b.pre) return 1;
  if (a.pre && !b.pre) return -1;
  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= a.pre.length) return -1;
    if (i >= b.pre.length) return 1;
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x > y ? 1 : -1;
    if (typeof x === 'number') return -1;
    if (typeof y === 'number') return 1;
    return String(x) > String(y) ? 1 : -1;
  }
  return 0;
}

/** 直接挂载插件时也提示低于最低要求的宿主。 */
function getDshVersionStatus() {
  if (cachedVersionInfo) return cachedVersionInfo;

  let detected = null;
  const candidates = [];
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    // Electron 通用布局：Windows/Linux 为 resources/app.asar，macOS 为 DSH.app/Contents/Resources/app.asar
    candidates.push(path.join(process.resourcesPath, 'app.asar', 'package.json'));
    candidates.push(path.join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'));
    // 未打包成 asar 的开发构建
    candidates.push(path.join(process.resourcesPath, 'app', 'package.json'));
    candidates.push(path.join(process.resourcesPath, 'app', 'dsh', 'package.json'));
  }
  // 由可执行文件反推：macOS 为 <DSH.app>/Contents/MacOS/<bin>，Windows 为 <安装目录>/<exe>
  if (typeof process.execPath === 'string' && process.execPath) {
    const execDir = path.dirname(process.execPath);
    if (process.platform === 'darwin') {
      const resourcesDir = path.join(execDir, '..', 'Resources');
      candidates.push(path.join(resourcesDir, 'app.asar', 'package.json'));
      candidates.push(path.join(resourcesDir, 'app.asar', 'dsh', 'package.json'));
    } else {
      candidates.push(path.join(execDir, 'resources', 'app.asar', 'package.json'));
      candidates.push(path.join(execDir, 'resources', 'app.asar', 'dsh', 'package.json'));
    }
  }
  for (const pkgPath of candidates) {
    try {
      if (fs.existsSync(pkgPath)) {
        const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (typeof raw?.version === 'string' && raw.version.trim()) {
          detected = raw.version.trim();
          break;
        }
      }
    } catch {
      // 忽略单路径读取失败，继续尝试下一候选
    }
  }

  // 兜底：通过 Node 模块解析读取 @deepseek-ai/dsh-base/package.json
  if (!detected) {
    try {
      const req = createRequire(import.meta.url);
      const basePkg = req('@deepseek-ai/dsh-base/package.json');
      if (typeof basePkg?.version === 'string' && basePkg.version.trim()) {
        detected = basePkg.version.trim();
      }
    } catch {
      // 忽略解析失败
    }
  }

  const versionNotice = compareSemver(detected, MIN_DSH_VERSION) === -1
    ? `当前 DSH ${detected} 低于插件要求的最低版本 ${MIN_DSH_VERSION}，请升级 DSH。`
    : null;

  cachedVersionInfo = {
    dshVersion: detected,
    minVersion: MIN_DSH_VERSION,
    testedMaxVersion: TESTED_DSH_BASELINE,
    versionNotice,
  };
  return cachedVersionInfo;
}

/**
 * 读取或生成本机 32 字节随机鉴权令牌（仅存本机 ~/.dsh/.live-bridge-token）。
 */
function ensureLocalToken() {
  try {
    if (fs.existsSync(TOKEN_FILE_PATH)) {
      const existing = fs.readFileSync(TOKEN_FILE_PATH, 'utf8').trim();
      if (existing.length >= 32) return existing;
    }
  } catch {
    // 读取失败时重新生成
  }
  const token = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(TOKEN_FILE_PATH), { recursive: true });
  fs.writeFileSync(TOKEN_FILE_PATH, token + '\n', { encoding: 'utf8', mode: 0o600 });
  return token;
}

/**
 * 定时安全比较 Bearer Token，避免简单字符串比对泄露时序信息。
 */
function verifyToken(authHeader, expectedToken) {
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice('Bearer '.length).trim();
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * 读取 HTTP JSON 请求体（限制最大 2MB，防止异常大包占用内存）。
 */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > 2 * 1024 * 1024) {
        reject(new Error('请求体超过 2MB 上限'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`JSON 解析失败: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

/** 统一输出 JSON 响应（UTF-8） */
function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/**
 * 单个 `<来源>:<会话ID>` 标签的形状。
 * 会话 ID 限定为 id-ish 字符，避免把「Antigravity: 某个中文标题」误判成标签。
 */
const SOURCE_TAG_PATTERN = /^([^\s:：]{1,64})\s*[:：]\s*([^\s]+)$/;
const CONV_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HOST_NAME_PATTERN = /^[A-Za-z0-9._\u4e00-\u9fa5-]+$/;

/** 转义正则字面量（用于按宿主名拼前缀清理正则） */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 解析单个 token 是否为 `<来源>:<会话ID>`。
 * 明确排除 URL（`http://`）与 Windows 盘符（`C:\`）：冒号后不得以 `/` 或 `\` 开头，
 * 且来源名不能是单字母盘符。
 * @returns {{host: string, convId: string}|null}
 */
function parseSourceTagToken(token) {
  if (typeof token !== 'string') return null;
  const trimmed = token.trim();
  if (!trimmed) return null;
  const match = trimmed.match(SOURCE_TAG_PATTERN);
  if (!match) return null;
  const host = match[1];
  const convId = match[2];
  if (/^[/\\]/.test(convId)) return null;
  if (!HOST_NAME_PATTERN.test(host)) return null;
  if (host.length === 1 && /^[A-Za-z]$/.test(host)) return null;
  if (!CONV_ID_PATTERN.test(convId)) return null;
  return { host, convId };
}

/**
 * 解析会话标题里的来源标签，新旧两种格式都兼容：
 * 1. 纯标签：`<来源>:<会话ID>`；
 * 2. 新格式（标题在前）：`<标题> <来源>:<会话ID>`，取末尾空白后的 token；
 * 3. 旧格式（标签在前）：`<来源>:<会话ID> <标题>`，取开头的 token。
 * @returns {{host: string, convId: string, rest: string, format: 'tag'|'suffix'|'prefix'}|null}
 */
function parseTitleSourceTag(title) {
  const text = typeof title === 'string' ? title.trim() : '';
  if (!text) return null;

  const pure = parseSourceTagToken(text);
  if (pure) return { ...pure, rest: '', format: 'tag' };

  const parts = text.split(/\s+/);
  if (parts.length >= 2) {
    // 优先按新格式解析末尾标签；标题中的 URL / 盘符不会被识别为标签
    const tail = parseSourceTagToken(parts[parts.length - 1]);
    if (tail) return { ...tail, rest: parts.slice(0, -1).join(' ').trim(), format: 'suffix' };
  }

  const firstSpace = text.search(/\s/);
  if (firstSpace > 0) {
    const head = parseSourceTagToken(text.slice(0, firstSpace));
    if (head) return { ...head, rest: text.slice(firstSpace).trim(), format: 'prefix' };
  }
  return null;
}

/**
 * 读取会话当前标题与最近事件时间。
 * DSH 0.2.2-rc.5 的会话标题存放在事件日志的 `session/title` 事件里，`session.header` 不含 title 字段，
 * 因此必须折叠事件日志（与官方 sessionTitle 服务同一事实来源）才能拿到标题。
 * @returns {{title: string|null, lastActiveAt: number|null}} 读不到时返回全 null
 */
function readSessionTitle(session) {
  const result = { title: null, lastActiveAt: null };
  try {
    const events =
      typeof session?.snapshotEvents === 'function'
        ? session.snapshotEvents()
        : Array.isArray(session?.events)
          ? session.events
          : [];
    const last = events[events.length - 1];
    if (typeof last?.time === 'number' && Number.isFinite(last.time)) result.lastActiveAt = last.time;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev?.type === 'session/title' && typeof ev.data?.title === 'string' && ev.data.title.trim()) {
        result.title = ev.data.title.trim();
        break;
      }
    }
  } catch {
    // 事件读取失败时按「无标题、无活跃时间」处理，由调用方降级
  }
  return result;
}

/**
 * 规范化 DSH 会话标题为 **`<标题> <来源>:<会话ID>`**（无标题时只有 `<来源>:<会话ID>`）。
 * 把来源标签放到末尾，避免 DSH 侧边栏开头的 UUID 挤占任务名可见空间。
 * 兼容并清理三类既有写法：新格式后缀、旧格式前缀、历史裸 `Antigravity:` 前缀，绝不叠字。
 * 老会话未传 sourceConversationId 时自动降级为 `unknown`，保证跨版本兼容不中断。
 */
function formatSourceTitle(rawTitle, sourceConversationId, host) {
  const convId = typeof sourceConversationId === 'string' ? sourceConversationId.trim() : '';
  const effectiveConvId = convId || 'unknown';
  const tag = `${host}:${effectiveConvId}`;
  const baseTitle = typeof rawTitle === 'string' ? rawTitle.trim() : '';
  if (!baseTitle) return tag;

  let cleaned = baseTitle;

  // 1) 剥掉已存在的来源标签（同会话 ID 或历史 Antigravity 标签），无论它在前还是在后
  const parsed = parseTitleSourceTag(cleaned);
  if (parsed) {
    const sameConversation = parsed.convId === effectiveConvId;
    const legacyHost = /^antigravity$/i.test(parsed.host);
    if (sameConversation || legacyHost) cleaned = parsed.rest;
  }

  // 2) 清掉可能残留的 `<当前宿主>:` 前缀（例如调用方自己拼了 "Codex: 标题"）
  cleaned = cleaned.replace(new RegExp(`^${escapeRegExp(host)}\\s*[:：]\\s*`, 'i'), '').trim();
  // 3) 清掉历史裸 `Antigravity:` 前缀（形如 "Antigravity: 标题" 且冒号后不是会话 ID）
  cleaned = cleaned.replace(/^Antigravity\s*[:：]\s*/i, '').trim();

  if (!cleaned) return tag;
  if (cleaned === tag) return tag;
  return `${cleaned} ${tag}`;
}

/** 直接调用实时桥时可能没有宿主信息，避免误标为某一编排端。 */
function resolveSourceHost(rawValue) {
  const fallbackHost = 'MCP';
  if (typeof rawValue !== 'string') return { host: fallbackHost, warning: null };
  const trimmed = rawValue.trim();
  if (!trimmed) return { host: fallbackHost, warning: null };
  if (/[:：\s]/.test(trimmed) || trimmed.length > 64) {
    return { host: fallbackHost, warning: `请求传入的 sourceHost「${trimmed}」非法（不能含冒号/空白且不超过 64 字符），已改用 ${fallbackHost}` };
  }
  return { host: trimmed, warning: null };
}

/**
 * 解析单份 DSH cordis.patch.yml 中挂载的 @deepseek-ai/dsh-mcp-client 服务名与传输方式。
 * 仅提取非敏感元信息（serverName / transport / disabled），绝不读取或暴露 token / headers / env。
 */
function parseMcpServersFromPatchYaml(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return [];
  const entries = [];
  const lines = rawText.split(/\r?\n/);

  // 1. 兼容单行 JSON 写法（initConfig / 手工配置常见）：- {"id": "...", "name": "@deepseek-ai/dsh-mcp-client", ...}
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const jsonCandidate = trimmed.replace(/^-\s*/, '');
    if (jsonCandidate.startsWith('{') && jsonCandidate.endsWith('}') && jsonCandidate.includes('dsh-mcp-client')) {
      try {
        const obj = JSON.parse(jsonCandidate);
        if (obj?.name === '@deepseek-ai/dsh-mcp-client' && obj?.disabled !== true) {
          const serverName = typeof obj?.config?.serverName === 'string' ? obj.config.serverName.trim() : '';
          const transport = typeof obj?.config?.transport === 'string' ? obj.config.transport.trim() : '';
          if (serverName) {
            entries.push({ id: obj.id || null, name: serverName, transport: transport || 'unknown', disabled: false });
          }
        }
      } catch {
        // 忽略非标准 JSON 行，交由多行扫描兜底
      }
    }
  }

  // 2. 兼容标准多行 YAML 块（以及通过同 id 覆盖 disabled: true 的补丁项）
  let current = null;
  const flushCurrent = () => {
    if (!current) return;
    if (current.isMcpClient && current.serverName) {
      entries.push({
        id: current.id,
        name: current.serverName,
        transport: current.transport || 'unknown',
        disabled: current.disabled === true,
      });
    } else if (current.id && current.disabled === true) {
      entries.push({ id: current.id, name: null, transport: null, disabled: true });
    }
    current = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+#.*$/, '');
    if (!line.trim()) continue;
    if (/^\s*-\s+(?:id|name)\s*:/i.test(line)) {
      flushCurrent();
      current = { id: null, isMcpClient: false, serverName: null, transport: null, disabled: false };
    }
    if (!current) continue;
    const idMatch = line.match(/^\s*(?:-\s*)?id\s*:\s*["']?([^"'\s]+)["']?/i);
    if (idMatch) current.id = idMatch[1].trim();
    if (/^\s*(?:-\s*)?name\s*:\s*["']?@deepseek-ai\/dsh-mcp-client["']?/i.test(line)) {
      current.isMcpClient = true;
    }
    const serverMatch = line.match(/^\s*serverName\s*:\s*["']?([^"'\s]+)["']?/i);
    if (serverMatch) current.serverName = serverMatch[1].trim();
    const transportMatch = line.match(/^\s*transport\s*:\s*["']?([^"'\s]+)["']?/i);
    if (transportMatch) current.transport = transportMatch[1].trim();
    if (/^\s*disabled\s*:\s*true\b/i.test(line)) {
      current.disabled = true;
    }
  }
  flushCurrent();
  return entries;
}

/**
 * 发现本机 DSH 桌面端已配置/已挂载的 MCP 服务清单（仅返回名称、传输方式与来源，不含任何凭据）。
 * 供 dsh_status 透传给 Antigravity 主模型，消除“不确定 DSH 是否有 netcatty/dbx/apipost 等 MCP”导致的误判。
 */
function discoverConfiguredMcpServers(ctx) {
  const byName = new Map();
  const disabledIds = new Set();
  const dshHome = (process.env.DSH_HOME || '').trim() || path.join(os.homedir(), '.dsh');
  const patchPaths = [
    path.join(dshHome, 'cordis.patch.yml'),
    path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'),
  ];

  const allEntries = [];
  for (const p of patchPaths) {
    try {
      if (fs.existsSync(p)) {
        const raw = fs.readFileSync(p, 'utf8');
        allEntries.push(...parseMcpServersFromPatchYaml(raw));
      }
    } catch {
      // 忽略单份配置文件读取异常，不影响主流程
    }
  }

  for (const item of allEntries) {
    if (item.disabled && item.id) disabledIds.add(item.id);
  }
  for (const item of allEntries) {
    if (item.disabled || !item.name) continue;
    if (item.id && disabledIds.has(item.id)) continue;
    byName.set(item.name, {
      name: item.name,
      transport: item.transport || 'unknown',
      source: 'config',
    });
  }

  // 运行时补充探测：若 DSH 已注册 mcp__<serverName>__<tool> 工具，标记为 runtime 已活跃
  try {
    const toolService = ctx?.get?.('tools') ?? ctx?.tools;
    const rawList =
      typeof toolService?.list === 'function'
        ? toolService.list()
        : Array.isArray(toolService?.entries)
          ? toolService.entries
          : [];
    if (Array.isArray(rawList)) {
      for (const tool of rawList) {
        const tName = typeof tool === 'string' ? tool : tool?.name || tool?.id || '';
        const m = String(tName).match(/^mcp__([^_]+(?:-[^_]+)*)__/);
        if (m && m[1]) {
          const existing = byName.get(m[1]);
          byName.set(m[1], {
            name: m[1],
            transport: existing?.transport || 'runtime',
            source: existing ? 'config+runtime' : 'runtime',
          });
        }
      }
    }
  } catch {
    // 运行时结构探测失败静默回退配置清单
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** 判断 Antigravity sourceConversationId 是否有效（排除缺省降级值 unknown，防止不同老会话串台） */
function isValidConversationId(convId) {
  if (typeof convId !== 'string') return false;
  const trimmed = convId.trim();
  return Boolean(trimmed) && trimmed.toLowerCase() !== 'unknown';
}

/** 读取本机持久化 Antigravity -> DSH 会话映射列表（失败静默返回空数组） */
function loadConvSessionMap() {
  try {
    if (!fs.existsSync(CONV_SESSION_MAP_PATH)) return [];
    const raw = JSON.parse(fs.readFileSync(CONV_SESSION_MAP_PATH, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

/** 记录或刷新来源会话与 DSH sessionId 的映射（仅保留最近 maxEntries 条，条数来自热配置） */
function recordConvSessionMapping({ sourceConversationId, sessionId, cwd, title, workspaceTitle, sourceHost, maxEntries }) {
  if (!isValidConversationId(sourceConversationId) || !sessionId) return;
  try {
    const convId = sourceConversationId.trim();
    const cwdKey = normalizeCwdKey(cwd);
    const list = loadConvSessionMap().filter((item) => item && item.sessionId !== sessionId);
    list.unshift({
      sourceConversationId: convId,
      sessionId,
      cwd: cwd || null,
      cwdKey,
      title: title || null,
      workspaceTitle: workspaceTitle || null,
      sourceHost: sourceHost || null,
      updatedAt: Date.now(),
    });
    const cap = Number.isInteger(maxEntries) && maxEntries > 0 ? maxEntries : DEFAULT_CONFIG.maxConvMapEntries;
    const trimmed = list.slice(0, cap);
    fs.mkdirSync(path.dirname(CONV_SESSION_MAP_PATH), { recursive: true });
    fs.writeFileSync(CONV_SESSION_MAP_PATH, JSON.stringify(trimmed, null, 2) + '\n', { encoding: 'utf8' });
  } catch {
    // 映射写入失败不影响主执行链路
  }
}

/**
 * 按 sourceConversationId（可选过滤同目录 cwdKey）查找已关联的 DSH 会话列表（按最近活跃降序）。
 * 综合内存 tracker、本机持久化映射与运行中 Agent 标题前缀三重来源，跨 DSH 重启依然可续写原会话；
 * 标题前缀兼容自定义宿主与历史 `Antigravity:`，只按会话 ID 匹配。
 */
function findConvSessions(ctx, trackers, sourceConversationId, cwdKey = null) {
  if (!isValidConversationId(sourceConversationId)) return [];
  const convId = sourceConversationId.trim();
  const bySid = new Map();

  const upsert = (entry) => {
    if (!entry?.sessionId) return;
    if (cwdKey && entry.cwdKey && entry.cwdKey !== cwdKey) return;
    const prev = bySid.get(entry.sessionId);
    if (!prev || (entry.updatedAt || 0) > (prev.updatedAt || 0)) {
      bySid.set(entry.sessionId, {
        sessionId: entry.sessionId,
        cwd: entry.cwd || prev?.cwd || null,
        cwdKey: entry.cwdKey || prev?.cwdKey || null,
        title: entry.title || prev?.title || null,
        state: entry.state || prev?.state || 'IDLE',
        updatedAt: entry.updatedAt || prev?.updatedAt || 0,
      });
    }
  };

  // 1. 本机持久化映射
  for (const item of loadConvSessionMap()) {
    if (item?.sourceConversationId !== convId) continue;
    upsert({
      sessionId: item.sessionId,
      cwd: item.cwd,
      cwdKey: item.cwdKey || normalizeCwdKey(item.cwd),
      title: item.title,
      state: 'IDLE',
      updatedAt: item.updatedAt || 0,
    });
  }

  // 2. 当前进程内存 tracker（含实时运行状态）
  for (const tr of trackers.values()) {
    if (tr.sourceConversationId !== convId) continue;
    upsert({
      sessionId: tr.sessionId,
      cwd: tr.cwd,
      cwdKey: tr.cwdKey,
      title: tr.title,
      state: tr.state,
      updatedAt: tr.finishedAt || tr.lastActivityAt || tr.startedAt || 0,
    });
  }

  // 3. 兜底扫描内存中活跃 Agent 的标题前缀（覆盖映射缓存被清空或升级前已有会话）
  try {
    for (const agent of listLiveAgents(ctx)) {
      const header = agent?.session?.header;
      const sid = header?.id || agent?.session?.id || agent?.id;
      if (!sid) continue;
      const { title, lastActiveAt } = readSessionTitle(agent?.session);
      const parsed = parseTitleSourceTag(title);
      if (!parsed || parsed.convId !== convId) continue;
      const aCwd = header?.cwd || null;
      upsert({
        sessionId: sid,
        cwd: aCwd,
        cwdKey: normalizeCwdKey(aCwd),
        title,
        state: agent.status === 'running' ? 'RUNNING' : 'IDLE',
        // 无事件时间戳时保持 0：复用有效期策略下按「无法证明新鲜」处理，避免误续写过旧会话
        updatedAt: lastActiveAt || 0,
      });
    }
  } catch {
    // 忽略扫描异常
  }

  // 同步最新内存运行态（若某会话此刻正在运行，确保 state 准确反映 RUNNING）
  for (const item of bySid.values()) {
    const tr = trackers.get(item.sessionId);
    if (tr) {
      item.state = tr.state;
    } else {
      try {
        const live = ctx?.agents?.get?.(item.sessionId);
        if (live?.status === 'running') item.state = 'RUNNING';
      } catch {}
    }
  }

  return [...bySid.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

/**
 * 按会话复用策略挑选可续写的空闲会话。
 * @param {Array} candidates findConvSessions 的结果（已按最近活跃降序）
 * @param {{autoReuseSession: boolean, reuseMaxIdleMinutes: number}} cfg 当前生效配置
 * @returns {{candidate: object|null, reason: string|null}} 不可复用时给出原因（供告警透传）
 */
function pickReusableCandidate(candidates, cfg) {
  if (!cfg.autoReuseSession) return { candidate: null, reason: 'autoReuseSession=false' };
  const idle = candidates.find((c) => c.state !== 'RUNNING');
  if (!idle) return { candidate: null, reason: candidates.length > 0 ? '关联会话均在运行中' : null };
  const maxIdleMs = Number(cfg.reuseMaxIdleMinutes) > 0 ? Number(cfg.reuseMaxIdleMinutes) * 60_000 : 0;
  if (maxIdleMs > 0) {
    const updatedAt = Number(idle.updatedAt) || 0;
    if (!updatedAt) {
      return { candidate: null, reason: `无法确认会话 ${idle.sessionId} 的最近活跃时间，已按复用有效期 ${cfg.reuseMaxIdleMinutes} 分钟新建会话` };
    }
    if (Date.now() - updatedAt > maxIdleMs) {
      return { candidate: null, reason: `会话 ${idle.sessionId} 空闲已超过复用有效期 ${cfg.reuseMaxIdleMinutes} 分钟，已新建会话` };
    }
  }
  return { candidate: idle, reason: null };
}

/**
 * 统一目录键格式，供同目录并发写锁比对使用。
 * Windows 文件系统大小写不敏感，统一小写并归一斜杠；macOS/Linux 保持 POSIX 语义，
 * 仅去掉末尾多余分隔符（根目录 `/` 保留），避免把 /Users/A 与 /Users/a 误判为同一目录。
 */
function normalizeCwdKey(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  const resolved = path.resolve(cwd.trim());
  if (process.platform === 'win32') {
    return resolved.toLowerCase().replace(/[\\/]+$/u, '');
  }
  if (resolved.length <= 1) return resolved;
  return resolved.replace(/\/+$/u, '');
}

/** 解析访问模式：默认 write（独占写锁），仅显式传 read-only 时允许共享只读并发 */
function normalizeAccessMode(mode) {
  return mode === 'read-only' ? 'read-only' : 'write';
}

/**
 * 解析单次请求的访问模式：未传时采用配置默认值；显式传了非法值时回退默认值并给出告警。
 * @returns {{mode: 'write'|'read-only', warning: string|null}}
 */
function resolveAccessMode(rawValue, fallback) {
  const fallbackMode = fallback === 'read-only' ? 'read-only' : 'write';
  if (rawValue === undefined || rawValue === null || rawValue === '') return { mode: fallbackMode, warning: null };
  if (rawValue === 'write' || rawValue === 'read-only') return { mode: rawValue, warning: null };
  return {
    mode: fallbackMode,
    warning: `请求传入的 accessMode「${String(rawValue)}」非法（只能是 write / read-only），已改用 ${fallbackMode}`,
  };
}

/** 解析卡死判定秒数：0 表示关闭；正数按 5~3600 秒范围裁剪；未传沿用默认值 */
function parseStallTimeoutSec(value, fallback = DEFAULT_CONFIG.defaultStallTimeoutSec) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0) return 0;
  return Math.max(5, Math.min(3600, Math.round(n)));
}

/** 解析待审批/提问弹窗快速唤醒秒数：0 表示关闭（沿用卡死阈值）；正数按 1~3600 秒范围裁剪 */
function parsePendingInputNotifySec(value, fallback = DEFAULT_CONFIG.pendingInputNotifySec) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0) return 0;
  return Math.max(1, Math.min(3600, Math.round(n)));
}

/** 生成适合文件名的本地时间戳（YYYYMMDD-HHmmss-mmm） */
function formatReportTimestamp(date = new Date()) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-` +
    `${pad(date.getMilliseconds(), 3)}`
  );
}

/**
 * 递归收集目录下所有 `.md` 报告（含工作区子目录），返回按 mtime 降序的列表。
 * 只下探一层工作区子目录，避免误扫无关深层结构。
 */
function listReportFiles(reportDir) {
  const files = [];
  let entries = [];
  try {
    entries = fs.readdirSync(reportDir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    const full = path.join(reportDir, entry.name);
    if (entry.isDirectory()) {
      let children = [];
      try {
        children = fs.readdirSync(full, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of children) {
        if (!child.isFile() || !child.name.endsWith('.md')) continue;
        const childPath = path.join(full, child.name);
        try {
          files.push({ full: childPath, mtimeMs: fs.statSync(childPath).mtimeMs });
        } catch {
          // 单个文件读取失败忽略
        }
      }
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    try {
      files.push({ full, mtimeMs: fs.statSync(full).mtimeMs });
    } catch {
      // 单个文件读取失败忽略
    }
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** 清理超量旧报告文件（含工作区子目录，仅保留最近 maxFiles 份，失败静默忽略） */
function pruneOldReports(dir, maxFiles = DEFAULT_CONFIG.maxReportFiles) {
  const reportDir = dir || DEFAULT_REPORT_DIR;
  const limit = Number.isInteger(maxFiles) && maxFiles > 0 ? maxFiles : DEFAULT_CONFIG.maxReportFiles;
  try {
    if (!fs.existsSync(reportDir)) return;
    const entries = listReportFiles(reportDir);
    for (const stale of entries.slice(limit)) {
      try {
        fs.unlinkSync(stale.full);
      } catch {
        // 忽略单个文件清理失败
      }
    }
  } catch {
    // 忽略目录清理异常
  }
}

/**
 * 按当前落盘阈值等比例计算首尾预览字符数（头约 37.5%、尾约 42.5%，合约 80%）。
 * 典型档位：4000 -> 1500+1700、8000 -> 3000+3500、12000 -> 4500+5000、16000 -> 6000+7000。
 */
function computeScaledOffloadPreview(limit) {
  const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_CONFIG.inlineSummaryLimit;
  const step = safeLimit >= 8000 ? 500 : 100;
  const snap = (v) => Math.max(200, Math.round(v / step) * step);
  const headChars = Math.min(snap(safeLimit * 0.375), Math.floor(safeLimit * 0.45));
  const tailChars = Math.min(snap(safeLimit * 0.425), Math.floor(safeLimit * 0.5));
  return { headChars, tailChars };
}

/**
 * 超长输出自动落盘（改良版）：
 * <= inlineLimit 字符直接原样内联返回；超出时将完整原文写入热生效的报告目录，
 * 同时构造“开头 + 省略与路径提示 + 结尾关键结论”预览返回给主模型，避免截丢末尾结论。
 * 首尾预览默认随 inlineLimit 等比例缩放；若用户在配置文件中手工改过非默认 offloadHeadChars/TailChars，则尊重自定义值。
 */
function offloadLongSummary({
  rawSummary,
  sessionId,
  cwd,
  title,
  workspaceTitle = null,
  inlineLimit = DEFAULT_CONFIG.inlineSummaryLimit,
  reportDir = DEFAULT_REPORT_DIR,
  fileNameTemplate = DEFAULT_CONFIG.reportFileNameTemplate,
  groupByWorkspace = DEFAULT_CONFIG.reportGroupByWorkspace,
  headLimit = DEFAULT_CONFIG.offloadHeadChars,
  tailLimit = DEFAULT_CONFIG.offloadTailChars,
  maxReportFiles = DEFAULT_CONFIG.maxReportFiles,
  logger,
}) {
  const text = typeof rawSummary === 'string' ? rawSummary : '';
  const limit = Number.isInteger(inlineLimit) && inlineLimit > 0 ? inlineLimit : DEFAULT_CONFIG.inlineSummaryLimit;
  if (text.length <= limit) {
    return {
      summary: text,
      reportPath: null,
      summaryOffloaded: false,
      rawSummaryChars: text.length,
      offloadWarning: null,
    };
  }

  const timestamp = formatReportTimestamp();
  const reportPath = buildReportPath(reportDir, fileNameTemplate, {
    sessionId: String(sessionId || 'session'),
    timestamp,
    date: timestamp.slice(0, 8),
    title: title || null,
    groupByWorkspace: groupByWorkspace !== false,
    workspaceTitle: workspaceTitle || null,
    cwd: cwd || null,
  });
  // 首尾预览默认随所选上限等比例放大/缩小；仅当配置文件中手工改成了非出厂默认值时沿用手工值
  const scaled = computeScaledOffloadPreview(limit);
  const hasCustomHead =
    Number.isInteger(headLimit) && headLimit > 0 && headLimit !== DEFAULT_CONFIG.offloadHeadChars;
  const hasCustomTail =
    Number.isInteger(tailLimit) && tailLimit > 0 && tailLimit !== DEFAULT_CONFIG.offloadTailChars;
  const headChars = hasCustomHead ? Math.min(headLimit, Math.floor(limit * 0.45)) : scaled.headChars;
  const tailChars = hasCustomTail ? Math.min(tailLimit, Math.floor(limit * 0.5)) : scaled.tailChars;
  const omittedChars = Math.max(0, text.length - headChars - tailChars);

  let savedPath = null;
  let offloadWarning = null;
  try {
    // 分组开启时实际目录含工作区子目录，需按文件真实父目录创建
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    const header = [
      `# DSH 执行器完整汇报`,
      `- Session ID: \`${sessionId || 'unknown'}\``,
      ...(title ? [`- Title: ${title}`] : []),
      ...(cwd ? [`- CWD: \`${cwd}\``] : []),
      `- Generated At: ${new Date().toISOString()}`,
      `- Total Chars: ${text.length}`,
      '',
      '---',
      '',
    ].join('\n');
    fs.writeFileSync(reportPath, header + text + '\n', { encoding: 'utf8' });
    savedPath = reportPath;
    pruneOldReports(reportDir || DEFAULT_REPORT_DIR, maxReportFiles);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    offloadWarning = `超长输出落盘失败（${msg}），已退回首尾截断预览，完整内容请在 DSH 桌面端查看。`;
    logger?.warn?.(`[dsh-live-bridge] ${offloadWarning}`);
  }

  const middleNote = savedPath
    ? `\n\n... [中间省略 ${omittedChars} 字符；完整 ${text.length} 字符原文已落盘至 ${savedPath}，可按需 read_file 查阅] ...\n\n`
    : `\n\n... [中间省略 ${omittedChars} 字符；落盘失败，请直接在 DSH 桌面端查看完整原文] ...\n\n`;
  const preview = `${text.slice(0, headChars)}${middleNote}${text.slice(-tailChars)}`;

  return {
    summary: preview,
    reportPath: savedPath,
    summaryOffloaded: Boolean(savedPath),
    rawSummaryChars: text.length,
    offloadWarning,
  };
}

/**
 * 从会话事件流中提取指定序号之后的最终助手文本、工具调用概览与结束原因。
 * 不静默吞掉内部 API 异常：若读取失败或完成后无文本，明确返回 extractWarning 并记录 logger.warn。
 */
function extractTurnResult(session, sinceSeq, logger, isFinished = true) {
  let events = [];
  let extractWarning = null;

  try {
    if (!session) {
      throw new Error('session 对象缺失');
    }
    if (typeof session.snapshotEvents === 'function') {
      events = session.snapshotEvents(sinceSeq);
    } else if (Array.isArray(session.events)) {
      events = session.events.filter((e) => (e?.seq ?? 0) >= sinceSeq);
    } else {
      throw new Error('session 既无 snapshotEvents() 也无 events 数组（DSH 内部会话接口可能已变更）');
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    extractWarning = `读取 DSH 会话事件失败: ${msg}`;
    logger?.warn?.(`[dsh-live-bridge] ${extractWarning}`);
    events = [];
  }

  const assistantTexts = [];
  const toolNames = [];
  let endReason = null;

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'tool/call') {
      const toolName = ev.data?.name || ev.data?.toolName || ev.name || 'tool';
      toolNames.push(String(toolName));
    } else if (ev.type === 'assistant/message') {
      const content = ev.data?.message?.content ?? ev.data?.content ?? ev.content;
      const texts = [];
      if (typeof content === 'string') {
        texts.push(content);
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (!part) continue;
          // 跳过思维链 reasoning/thinking，仅保留面向调用方的正文回复
          if (part.type === 'text' || part.type === 'output_text') {
            if (typeof part.text === 'string' && part.text.trim()) {
              texts.push(part.text);
            }
          }
        }
      }
      if (texts.length > 0) {
        assistantTexts.push(texts.join('\n'));
      }
    } else if (ev.type === 'turn/end') {
      endReason = ev.data?.reason ?? null;
    }
  }

  let summary = assistantTexts.length > 0 ? assistantTexts[assistantTexts.length - 1].trim() : '';
  if (!summary && assistantTexts.length > 0) {
    summary = assistantTexts.join('\n\n').trim();
  }

  // 若轮次已结束（非错误/取消）但提取不到任何正文，明确记录告警提示排查（可能是内部结构变化或模型空回复）
  if (isFinished && !summary && !extractWarning && endReason?.kind !== 'error' && endReason?.kind !== 'cancelled') {
    extractWarning =
      `本轮执行已结束（共扫描 ${events.length} 条事件、${toolNames.length} 次工具调用），` +
      `但未能提取到助手正文摘要。请直接在 DSH 桌面端打开对应会话查看完整输出，并检查 DSH 版本是否已升级。`;
    logger?.warn?.(`[dsh-live-bridge] ${extractWarning}`);
  }

  const toolCounts = {};
  for (const t of toolNames) {
    toolCounts[t] = (toolCounts[t] || 0) + 1;
  }

  return { summary, toolCounts, toolCallTotal: toolNames.length, endReason, extractWarning };
}

/**
 * 采集目标目录的精简 git diff --stat（非 Git 仓库或失败时静默返回 null，不影响主流程）。
 */
function collectGitDiffStat(cwd) {
  return new Promise((resolve) => {
    if (!cwd || !fs.existsSync(cwd)) {
      resolve(null);
      return;
    }
    execFile(
      'git',
      ['status', '--short'],
      { cwd, timeout: 4000, windowsHide: true },
      (err1, statusOut) => {
        if (err1) {
          resolve(null);
          return;
        }
        execFile(
          'git',
          ['diff', '--stat'],
          { cwd, timeout: 4000, windowsHide: true },
          (err2, diffOut) => {
            const statusText = (statusOut || '').trim();
            const diffText = err2 ? '' : (diffOut || '').trim();
            if (!statusText && !diffText) {
              resolve('（工作区无未提交变更）');
              return;
            }
            const combined = [
              statusText ? `git status --short:\n${statusText}` : '',
              diffText ? `git diff --stat:\n${diffText}` : '',
            ]
              .filter(Boolean)
              .join('\n\n');
            resolve(combined.slice(0, 3000));
          },
        );
      },
    );
  });
}

/**
 * 采集目标 Git 工作区的轻量文件状态快照（用于 read-only 结项硬审计）。
 * 使用 `-z -uall` 避免中文路径转义并覆盖新建未跟踪文件；记录每个脏条目的状态码与大小/mtime，
 * 以便同时捕获“原本干净文件被修改”与“原本已修改文件被二次编辑”。非 Git 仓库返回 null。
 */
function captureReadOnlyBaseline(cwd) {
  return new Promise((resolve) => {
    if (!cwd || !fs.existsSync(cwd)) {
      resolve(null);
      return;
    }
    execFile(
      'git',
      ['status', '--porcelain=v1', '-uall', '-z'],
      { cwd, timeout: 4000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const entries = new Map();
        const tokens = String(stdout || '').split('\0');
        for (let i = 0; i < tokens.length; i++) {
          const item = tokens[i];
          if (!item || item.length < 4) continue;
          const xy = item.slice(0, 2);
          const relPath = item.slice(3);
          // 重命名/复制记录在 -z 格式下紧跟一条原路径，跳过以防误解析
          if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
            i += 1;
          }
          if (!relPath) continue;
          const fullPath = path.join(cwd, relPath);
          let sig = `${xy}|missing`;
          try {
            const st = fs.lstatSync(fullPath);
            sig = `${xy}|${st.size}|${Math.trunc(st.mtimeMs)}`;
          } catch {
            // 文件可能已被删除，保留 missing 签名
          }
          entries.set(relPath, sig);
        }
        resolve({ cwd, entries });
      },
    );
  });
}

/**
 * 对比只读任务结束后的工作区快照与启动前基线，返回本轮新增/修改/删除的文件清单。
 */
async function auditReadOnlyBaseline(cwd, baseline) {
  if (!baseline || !cwd) return null;
  const after = await captureReadOnlyBaseline(cwd);
  if (!after) return null;
  const changed = [];
  for (const [relPath, sig] of after.entries.entries()) {
    const prev = baseline.entries.get(relPath);
    if (prev === undefined || prev !== sig) {
      changed.push(relPath);
    }
  }
  for (const relPath of baseline.entries.keys()) {
    if (!after.entries.has(relPath)) {
      changed.push(relPath);
    }
  }
  changed.sort((a, b) => a.localeCompare(b));
  return { files: changed };
}

/**
 * 按目录路径解析已注册的 DSH 工作区（如 /path/to/my-project -> my-project）。
 */
async function resolveWorkspaceForCwd(ctx, cwd, autoCreateWorkspace = false) {
  if (!cwd) return undefined;
  const resolvedCwd = path.resolve(cwd);
  try {
    const matched = await ctx.workspaceRegistry.resolveByPath(resolvedCwd);
    if (matched) return matched;
  } catch {
    // 遇到未注册目录时继续大小写不敏感兜底扫描
  }
  const norm = resolvedCwd.toLowerCase().replace(/[\\/]+$/u, '');
  try {
    const all = ctx.workspaceRegistry.list();
    for (const ws of all) {
      const wsPath = path.resolve(ws.path).toLowerCase().replace(/[\\/]+$/u, '');
      if (wsPath === norm) return ws;
    }
  } catch {
    // 忽略扫描异常
  }
  if (autoCreateWorkspace && fs.existsSync(resolvedCwd)) {
    try {
      const controller = safeServiceGet(ctx, 'workspaceController');
      const created = await controller?.create({ path: resolvedCwd });
      const wsId = created?.workspace?.workspaceId;
      if (wsId) return ctx.workspaceRegistry.get(wsId);
    } catch {
      // 创建失败时退回按 cwd 创建会话
    }
  }
  return undefined;
}

function normalizeReasoningEffort(value) {
  return typeof value === 'string' ? value.trim() || null : null;
}

/**
 * 解析并安全应用“仅限本次会话”的模型覆写，不修改用户 DSH 桌面端的全局默认模型。
 */
async function applySessionModelOverride(ctx, agent, { provider, model, reasoningEffort }) {
  if (!provider && !model && !reasoningEffort) return;
  const current = agent.model.current() ?? {};
  const target = {
    provider: provider || current.provider,
    model: model || current.model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
  if (!target.provider || !target.model) return;
  if (!reasoningEffort && target.provider === current.provider && target.model === current.model) return;

  // 切换路由时由目标适配器决定默认档位，不把解析出的默认值写成会话显式选择。
  await ctx.llm.resolveCallConfig(target);
  agent.model.select(target);
}

/**
 * 判断执行器回复是否命中“遇歧义停手回问”协议标记。
 */
function detectResultStatus(waitOutcome, endReason, summary) {
  if (waitOutcome === 'running') return 'RUNNING';
  if (waitOutcome === 'timeout') return 'TIMEOUT';
  if (endReason && endReason.kind === 'error') return 'ERROR';
  if (endReason && endReason.kind === 'cancelled') return 'CANCELLED';
  if (/^\s*STATUS\s*:\s*NEED_INPUT\b/im.test(summary || '')) return 'NEED_INPUT';
  return 'DONE';
}

/** 控制内存追踪表体积，淘汰最旧的已完成记录 */
function pruneTrackers(trackers) {
  if (trackers.size <= MAX_TRACKER_ENTRIES) return;
  for (const [sid, tr] of trackers.entries()) {
    if (tr.state !== 'RUNNING') {
      if (tr.heartbeatTimer) {
        clearInterval(tr.heartbeatTimer);
        tr.heartbeatTimer = null;
      }
      trackers.delete(sid);
      if (trackers.size <= MAX_TRACKER_ENTRIES) break;
    }
  }
}

/** 列出 DSH 内存中所有在世 Agent（兼容新版 list() 与旧版 values()） */
function listLiveAgents(ctx) {
  const agents = ctx?.agents;
  if (!agents) return [];
  try {
    if (typeof agents.list === 'function') {
      const rows = agents.list();
      return Array.isArray(rows) ? rows : [...rows];
    }
    if (typeof agents.values === 'function') return [...agents.values()];
  } catch {
    // 忽略服务读取异常
  }
  return [];
}

/** 沿 session.header.parentSession 向上追溯，判断某个 Agent 是否属于指定根会话的子代理后代 */
function hasSubagentAncestor(ctx, agent, rootSessionId) {
  let header = agent?.session?.header;
  if (!header || header.origin !== 'subagent') return false;
  const selfId = agent.id || header.id || agent.session?.id;
  const visited = new Set(selfId ? [selfId] : []);
  while (header?.origin === 'subagent' && typeof header.parentSession === 'string' && header.parentSession) {
    const parentId = header.parentSession;
    if (parentId === rootSessionId) return true;
    if (visited.has(parentId)) break;
    visited.add(parentId);
    header = ctx?.agents?.get?.(parentId)?.session?.header;
  }
  return false;
}

/** 收集根会话下所有在世子代理（轻量 O(n)，供 5s 心跳高频调用，不扫描完整事件日志） */
function collectSubagentDescendants(ctx, rootSessionId) {
  if (!ctx || !rootSessionId) return [];
  const results = [];
  for (const agent of listLiveAgents(ctx)) {
    const sid = agent?.id || agent?.session?.header?.id || agent?.session?.id;
    if (!sid || sid === rootSessionId) continue;
    if (!hasSubagentAncestor(ctx, agent, rootSessionId)) continue;
    results.push({
      sessionId: sid,
      status: agent.status === 'running' ? 'running' : 'idle',
      seq: Number(agent.session?.seq ?? 0),
      agent,
    });
  }
  return results;
}

/** 从父会话与子会话事件中按需解析子代理的展示名与任务标签（仅构造快照时调用） */
function readSubagentMetaMap(parentSession, descendants) {
  const map = new Map();
  try {
    const events =
      typeof parentSession?.snapshotEvents === 'function'
        ? parentSession.snapshotEvents()
        : Array.isArray(parentSession?.events)
          ? parentSession.events
          : [];
    for (const ev of events) {
      if (ev?.type !== 'subagent/catalog') continue;
      const cid = typeof ev.data?.childId === 'string' ? ev.data.childId : '';
      if (!cid) continue;
      const prev = map.get(cid) || {};
      map.set(cid, {
        name: typeof ev.data?.name === 'string' && ev.data.name.trim() ? ev.data.name.trim() : prev.name || null,
        label: typeof ev.data?.label === 'string' && ev.data.label.trim() ? ev.data.label.trim() : prev.label || null,
      });
    }
  } catch {
    // 忽略父事件解析异常
  }

  for (const child of descendants || []) {
    const existing = map.get(child.sessionId);
    if (existing?.label) continue;
    try {
      const childSession = child.agent?.session;
      const events =
        typeof childSession?.snapshotEvents === 'function'
          ? childSession.snapshotEvents()
          : Array.isArray(childSession?.events)
            ? childSession.events
            : [];
      for (const ev of events) {
        if (ev?.type === 'subagent/descriptor' && typeof ev.data?.label === 'string' && ev.data.label.trim()) {
          map.set(child.sessionId, {
            name: existing?.name || null,
            label: ev.data.label.trim(),
          });
          break;
        }
      }
    } catch {
      // 忽略子事件解析异常
    }
  }
  return map;
}

/** 收集根会话及全部子代理下运行中的 Job（pwsh/bash 等命令），含输出总字节数用于心跳活跃判定 */
function collectActiveJobs(ctx, sessionIds) {
  const jobsService = safeServiceGet(ctx, 'jobs');
  if (!jobsService || typeof jobsService.list !== 'function') return [];
  const seen = new Set();
  const active = [];
  for (const sid of sessionIds) {
    if (!sid) continue;
    let list = [];
    try {
      const raw = jobsService.list(sid);
      list = Array.isArray(raw) ? raw : [];
    } catch {
      continue;
    }
    for (const job of list) {
      if (!job || !job.id || seen.has(job.id)) continue;
      if (job.owner !== sid) continue;
      if (job.status !== 'running' && job.status !== 'stopping') continue;
      seen.add(job.id);
      active.push({
        id: String(job.id),
        owner: sid,
        kind: typeof job.kind === 'string' && job.kind ? job.kind : 'job',
        label: typeof job.label === 'string' ? job.label.replace(/\s+/g, ' ').trim().slice(0, 140) : '',
        status: job.status,
        startedAt: Number.isFinite(job.startedAt) ? job.startedAt : null,
        outputTotal: Number.isFinite(job.output?.total) ? job.output.total : 0,
      });
    }
  }
  return active;
}

/** 探测桌面端当前挂起的权限审批弹窗 / ask_user 提问（覆盖父会话与全部子代理） */
function collectPendingInputs(ctx, rootSessionId, sessionIds, subagentMetaMap = null) {
  const gateway = safeServiceGet(ctx, 'typertGateway');
  if (!gateway || typeof gateway.getPendingRemoteEvents !== 'function') return [];
  let rawEvents = [];
  try {
    const list = gateway.getPendingRemoteEvents();
    rawEvents = Array.isArray(list) ? list : [...(list || [])];
  } catch {
    return [];
  }
  const idSet = new Set(sessionIds.filter(Boolean));
  const seen = new Set();
  const pending = [];
  for (const item of rawEvents) {
    const sid = item?.agentId != null ? String(item.agentId) : '';
    if (!sid || !idSet.has(sid)) continue;
    const evName = typeof item.event === 'string' ? item.event : '';
    const kind =
      evName === 'approval/request'
        ? 'approval'
        : evName === 'user-questions/request'
          ? 'question'
          : 'other';
    const dedupeKey = `${sid}:${kind}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const meta = subagentMetaMap?.get(sid);
    pending.push({
      sessionId: sid,
      kind,
      event: evName || null,
      isSubagent: sid !== rootSessionId,
      ...(meta?.name ? { name: meta.name } : {}),
      ...(meta?.label ? { label: meta.label } : {}),
    });
  }
  return pending;
}

/** 将待审批/提问、子代理与活跃 Job 状态归纳为简洁中文原因，便于 STALLED / RUNNING 精准提示 */
function describeBlockReason(pendingInputs, activeSubagents, activeJobs) {
  if (Array.isArray(pendingInputs) && pendingInputs.length > 0) {
    const parts = pendingInputs.map((item) => {
      const kindText =
        item.kind === 'approval'
          ? '权限审批弹窗'
          : item.kind === 'question'
            ? '用户提问确认（ask_user）'
            : `桌面端交互确认（${item.event || 'other'}）`;
      const targetText = item.isSubagent
        ? `子代理「${item.name || item.label || item.sessionId}」`
        : '主会话';
      return `${targetText}正在等待${kindText}`;
    });
    return parts.join('；');
  }
  const hints = [];
  if (Array.isArray(activeSubagents) && activeSubagents.length > 0) {
    const names = activeSubagents
      .slice(0, 4)
      .map((s) => s.name || s.label || s.sessionId)
      .join('、');
    hints.push(`存在 ${activeSubagents.length} 个运行中子代理（${names}）但长时间无新事件推进`);
  }
  if (Array.isArray(activeJobs) && activeJobs.length > 0) {
    const labels = activeJobs
      .slice(0, 3)
      .map((j) => `${j.kind}${j.label ? `(${j.label.slice(0, 48)})` : ''}`)
      .join('、');
    hints.push(`存在 ${activeJobs.length} 个运行中后台/命令任务（${labels}）暂无新输出`);
  }
  return hints.length > 0 ? hints.join('；') : null;
}

/** 刷新运行中会话（含子代理树与活跃 Job）的活动时间戳，并判定是否触发待审批快速唤醒或非破坏性卡死（STALLED） */
function refreshTrackerActivity(tracker) {
  if (!tracker) {
    return {
      idleMs: 0,
      stalled: false,
      waitingInput: false,
      pendingInputMs: 0,
      activeSubagents: [],
      activeJobs: [],
      pendingInputs: [],
    };
  }
  const now = Date.now();
  let progressed = false;

  // 1. 父会话事件序号推进
  const curSeq = Number(tracker.agent?.session?.seq ?? tracker.lastSeq ?? 0);
  if (Number.isFinite(curSeq) && curSeq !== tracker.lastSeq) {
    tracker.lastSeq = curSeq;
    progressed = true;
  }

  // 2. 子代理树推进（任意子代理启动、seq 增长、状态变更或结束均视为活跃进展）
  const descendants = collectSubagentDescendants(tracker.ctx, tracker.sessionId);
  const nextSubagentStates = new Map();
  for (const child of descendants) {
    const prev = tracker.subagentStates?.get(child.sessionId);
    if (!prev || prev.seq !== child.seq || prev.status !== child.status) {
      progressed = true;
    }
    nextSubagentStates.set(child.sessionId, { seq: child.seq, status: child.status });
  }
  if (tracker.subagentStates) {
    for (const [prevSid, prevState] of tracker.subagentStates.entries()) {
      if (!nextSubagentStates.has(prevSid) && prevState.status === 'running') {
        progressed = true;
      }
    }
  }
  tracker.subagentStates = nextSubagentStates;

  // 3. 运行中 Job 推进（新启动、输出字节增长或结束均视为活跃进展）
  const treeSessionIds = [tracker.sessionId, ...descendants.map((d) => d.sessionId)];
  const activeJobs = collectActiveJobs(tracker.ctx, treeSessionIds);
  const nextJobStates = new Map();
  for (const job of activeJobs) {
    const prev = tracker.jobStates?.get(job.id);
    if (!prev || prev.outputTotal !== job.outputTotal || prev.status !== job.status) {
      progressed = true;
    }
    nextJobStates.set(job.id, { outputTotal: job.outputTotal, status: job.status });
  }
  if (tracker.jobStates) {
    for (const prevJobId of tracker.jobStates.keys()) {
      if (!nextJobStates.has(prevJobId)) {
        progressed = true;
      }
    }
  }
  tracker.jobStates = nextJobStates;

  // 4. 探测桌面端挂起的审批/提问弹窗：独立计时，超过待审批快速唤醒阈值时提前通知编排端（不依赖 180s 卡死阈值）
  const pendingInputs = collectPendingInputs(tracker.ctx, tracker.sessionId, treeSessionIds);
  const activeSubagents = descendants.filter((d) => d.status === 'running');
  tracker.latestDescendants = descendants;
  tracker.latestSubagents = activeSubagents;
  tracker.latestJobs = activeJobs;
  tracker.latestPendingInputs = pendingInputs;

  if (progressed) {
    tracker.lastActivityAt = now;
    tracker.stalled = false;
  }

  let pendingInputMs = 0;
  if (pendingInputs.length > 0) {
    if (tracker.pendingInputSince == null) {
      tracker.pendingInputSince = now;
    }
    pendingInputMs = Math.max(0, now - tracker.pendingInputSince);
    if (
      tracker.state === 'RUNNING' &&
      tracker.pendingInputNotifyMs > 0 &&
      pendingInputMs >= tracker.pendingInputNotifyMs
    ) {
      if (!tracker.waitingInput) {
        tracker.waitingInput = true;
        for (const notify of tracker.stallWaiters) {
          try {
            notify('waiting_input');
          } catch {
            // 忽略单个监听回调异常
          }
        }
        tracker.stallWaiters.clear();
      }
    }
  } else {
    tracker.pendingInputSince = null;
    tracker.waitingInput = false;
  }

  const idleMs = Math.max(0, now - tracker.lastActivityAt);
  if (tracker.state === 'RUNNING' && tracker.stallTimeoutMs > 0 && idleMs >= tracker.stallTimeoutMs) {
    if (!tracker.stalled) {
      tracker.stalled = true;
      for (const notify of tracker.stallWaiters) {
        try {
          notify('stalled');
        } catch {
          // 忽略单个监听回调异常
        }
      }
      tracker.stallWaiters.clear();
    }
  }
  return {
    idleMs,
    stalled: tracker.stalled,
    waitingInput: tracker.waitingInput,
    pendingInputMs,
    activeSubagents,
    activeJobs,
    pendingInputs,
  };
}

/** 构造等待待审批唤醒或卡死信号的 Promise（返回 promise 与 cleanup，避免内存泄漏） */
function createStallWaiter(tracker) {
  const { waitingInput, stalled } = refreshTrackerActivity(tracker);
  if (waitingInput) {
    return { promise: Promise.resolve('waiting_input'), cleanup: () => {} };
  }
  if (stalled) {
    return { promise: Promise.resolve('stalled'), cleanup: () => {} };
  }
  if (
    (!tracker.stallTimeoutMs || tracker.stallTimeoutMs <= 0) &&
    (!tracker.pendingInputNotifyMs || tracker.pendingInputNotifyMs <= 0)
  ) {
    return { promise: new Promise(() => {}), cleanup: () => {} };
  }
  let resolver = null;
  const promise = new Promise((resolve) => {
    resolver = resolve;
    tracker.stallWaiters.add(resolve);
  });
  const cleanup = () => {
    if (resolver) tracker.stallWaiters.delete(resolver);
  };
  return { promise, cleanup };
}

/** 查找同目录下当前持有独占写锁的运行中任务（含短时创建竞态占位） */
function findActiveWriteLock(trackers, pendingWriteCwds, cwdKey, excludeSessionId = null) {
  if (!cwdKey) return null;
  for (const tr of trackers.values()) {
    if (tr.state === 'RUNNING' && tr.accessMode === 'write' && tr.cwdKey === cwdKey && tr.sessionId !== excludeSessionId) {
      const { idleMs, stalled } = refreshTrackerActivity(tr);
      return {
        sessionId: tr.sessionId,
        title: tr.title || null,
        cwd: tr.cwd,
        elapsedMs: Date.now() - tr.startedAt,
        stalled,
        idleSec: Math.round(idleMs / 1000),
      };
    }
  }
  const pending = pendingWriteCwds?.get(cwdKey);
  if (pending && pending.excludeSessionId !== excludeSessionId) {
    return {
      sessionId: pending.sessionId || 'initializing',
      title: pending.title || null,
      cwd: pending.cwd,
      elapsedMs: Date.now() - pending.startedAt,
      stalled: false,
      idleSec: 0,
    };
  }
  return null;
}

/** 构造同目录写锁冲突的 HTTP 409 响应 */
function sendWriteLockConflict(res, cwd, holder, versionInfo) {
  const elapsedSec = ((holder.elapsedMs || 0) / 1000).toFixed(1);
  const holderState = holder.stalled ? `已卡顿约 ${holder.idleSec}s（STALLED）` : `运行中（已耗时 ${elapsedSec}s）`;
  const titlePart = holder.title ? `「${holder.title}」` : '';
  const error =
    `同目录写锁冲突：工作区 ${cwd} 当前已被会话 ${holder.sessionId}${titlePart} 占用写锁（${holderState}），已拒绝并行写入以防代码互踩。\n` +
    `可选处理：\n` +
    `1. 等待占用会话结束（dsh_status / wait.mjs）后再派发写任务；\n` +
    `2. 若本任务仅需查代码/审计不改文件，改传 accessMode: "read-only" 并发执行；\n` +
    `3. 若旧任务已不再需要或卡死，先调用 dsh_cancel("${holder.sessionId}") 释放写锁。`;
  sendJson(res, 409, {
    ok: false,
    status: 'LOCKED',
    code: 'CWD_WRITE_LOCKED',
    cwd,
    lockHolder: holder,
    error,
    ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
  });
}

/**
 * 启动对某次轮次的后台监控：无论调用方选择 wait:true 还是 wait:false，
 * 均由同一条后台跟踪链路在 agent.whenIdle() 与子代理树收尾后统一结算并缓存最终结果，
 * 同时通过轻量心跳联合追踪父会话、子代理树与运行中 Job 的活跃度，实现非破坏性卡死检测。
 */
function startTurnTracker(
  trackers,
  {
    ctx,
    readModelCatalog,
    sessionId,
    agent,
    workspace,
    cwd,
    title,
    sourceConversationId,
    reusedSession = false,
    agentPreset,
    accessMode,
    stallTimeoutSec,
    pendingInputNotifySec,
    readOnlyBaseline = null,
    hadConcurrentWrite = false,
    inlineSummaryLimit,
    reportDir,
    fileNameTemplate,
    groupByWorkspace,
    headLimit,
    tailLimit,
    maxReportFiles,
    extraWarnings = [],
    // 额度/限流应急兜底配置（取自当前生效 getCfg()），由 /run、/resume 注入
    fallback = null,
    clientTimeZone = null,
    startSeq,
    startedAt,
    logger,
  },
) {
  // 同会话续聊前先清理旧轮次心跳定时器，避免定时器残留
  const prev = trackers.get(sessionId);
  if (prev?.heartbeatTimer) {
    clearInterval(prev.heartbeatTimer);
    prev.heartbeatTimer = null;
  }

  const versionInfo = getDshVersionStatus();
  const effectiveCwd = workspace?.path ?? cwd ?? agent.session?.header?.cwd ?? null;
  const normalizedMode = normalizeAccessMode(accessMode);
  const effectiveStallSec = parseStallTimeoutSec(stallTimeoutSec, DEFAULT_CONFIG.defaultStallTimeoutSec);
  const effectivePendingInputSec = parsePendingInputNotifySec(
    pendingInputNotifySec,
    DEFAULT_CONFIG.pendingInputNotifySec,
  );
  const normalizedWarnings = Array.isArray(extraWarnings) ? extraWarnings.filter(Boolean) : [];
  // 续聊复用时以当前子代理树与运行中 Job 作为初始基线，避免旧态在首跳被误判为新进展
  const initialDescendants = collectSubagentDescendants(ctx, sessionId);
  const initialSubagentStates = new Map(
    initialDescendants.map((child) => [child.sessionId, { seq: child.seq, status: child.status }]),
  );
  const initialTreeIds = [sessionId, ...initialDescendants.map((d) => d.sessionId)];
  const initialJobs = collectActiveJobs(ctx, initialTreeIds);
  const initialJobStates = new Map(
    initialJobs.map((job) => [job.id, { outputTotal: job.outputTotal, status: job.status }]),
  );

  const tracker = {
    ctx: ctx || null,
    sessionId,
    agent,
    workspace: workspace ? { id: workspace.id, title: workspace.title, path: workspace.path } : null,
    cwd: effectiveCwd,
    cwdKey: normalizeCwdKey(effectiveCwd),
    title: title || null,
    sourceConversationId: sourceConversationId || null,
    reusedSession: Boolean(reusedSession),
    agentPreset: agentPreset ?? agent.session?.header?.agentPreset ?? null,
    accessMode: normalizedMode,
    stallTimeoutSec: effectiveStallSec,
    stallTimeoutMs: effectiveStallSec > 0 ? effectiveStallSec * 1000 : 0,
    pendingInputNotifySec: effectivePendingInputSec,
    pendingInputNotifyMs: effectivePendingInputSec > 0 ? effectivePendingInputSec * 1000 : 0,
    readOnlyBaseline: normalizedMode === 'read-only' ? readOnlyBaseline : null,
    hadConcurrentWrite: Boolean(hadConcurrentWrite),
    inlineSummaryLimit: inlineSummaryLimit || DEFAULT_CONFIG.inlineSummaryLimit,
    reportDir: reportDir || DEFAULT_REPORT_DIR,
    reportFileNameTemplate: fileNameTemplate || DEFAULT_CONFIG.reportFileNameTemplate,
    reportGroupByWorkspace: groupByWorkspace !== false,
    offloadHeadChars: headLimit || DEFAULT_CONFIG.offloadHeadChars,
    offloadTailChars: tailLimit || DEFAULT_CONFIG.offloadTailChars,
    maxReportFiles: maxReportFiles || DEFAULT_CONFIG.maxReportFiles,
    extraWarnings: normalizedWarnings,
    // 本次轮次快照的应急兜底配置与客户端时区（兜底重试续写时复用）
    fallback: normalizeFallbackConfig(fallback),
    clientTimeZone: clientTimeZone || DEFAULT_CONFIG.clientTimeZone,
    startSeq,
    lastSeq: Number(agent.session?.seq ?? startSeq ?? 0),
    subagentStates: initialSubagentStates,
    jobStates: initialJobStates,
    latestDescendants: initialDescendants,
    latestSubagents: initialDescendants.filter((d) => d.status === 'running'),
    latestJobs: initialJobs,
    latestPendingInputs: [],
    cancelRequested: false,
    startedAt,
    lastActivityAt: startedAt,
    pendingInputSince: null,
    waitingInput: false,
    stalled: false,
    stallWaiters: new Set(),
    heartbeatTimer: null,
    state: 'RUNNING',
    finishedAt: null,
    finalPayload: null,
    donePromise: null,
  };

  if (tracker.stallTimeoutMs > 0 || tracker.pendingInputNotifyMs > 0) {
    const pollIntervalMs =
      tracker.pendingInputNotifyMs > 0 && tracker.pendingInputNotifyMs <= 30_000
        ? Math.min(PENDING_INPUT_POLL_INTERVAL_MS, Math.max(1_000, Math.floor(tracker.pendingInputNotifyMs / 2)))
        : STALL_POLL_INTERVAL_MS;
    tracker.heartbeatTimer = setInterval(() => {
      refreshTrackerActivity(tracker);
    }, pollIntervalMs);
    tracker.heartbeatTimer.unref?.();
  }

  /** 等待当前 turn 结束并汇合子代理树后复检空闲；兜底重试时以同一逻辑再完整执行一遍 */
  async function waitForTurnSettled() {
    const subagents = safeServiceGet(ctx, 'subagents');
    for (let round = 0; round < 200; round++) {
      await agent.whenIdle();
      if (tracker.cancelRequested) break;
      const idleSeq = agent.session?.seq;
      // 若父会话结束当前 turn 时仍有后台子代理运行，沿用 DSH 官方宿主惯例汇合子代理树后再复检空闲
      if (typeof subagents?.waitForTreeWork !== 'function') break;
      const { endReason: currentEnd } = extractTurnResult(agent.session, tracker.startSeq, null, false);
      if (currentEnd?.kind === 'cancelled' || currentEnd?.kind === 'error') break;
      let joinedTreeWork = false;
      try {
        joinedTreeWork = Boolean(await subagents.waitForTreeWork(agent));
      } catch (subErr) {
        const subMsg = subErr instanceof Error ? subErr.message : String(subErr);
        logger?.warn?.(`[dsh-live-bridge] 等待会话 ${sessionId} 子代理树收尾时异常: ${subMsg}`);
        break;
      }
      if (!joinedTreeWork && agent.status === 'idle' && agent.session?.seq === idleSeq) break;
    }
  }

  /**
   * 判定是否执行应急兜底重试：先看是否已配置、是否启用，再确认目标模型仍在实时目录中、且当前会话不是该兜底模型。
   * 目录读取失败一律按「不可用」处理，只跳过并给出原因，绝不抛错打断结算。
   * @param {{category: string, label: string}} [classification] classifyModelFailure 的分类结果，用于生成告警文案
   */
  async function evaluateFallbackDecision(classification) {
    const fb = tracker.fallback;
    const current = agent.model?.current?.() ?? null;
    const to = { provider: fb.provider, model: fb.model, reasoningEffort: fb.reasoningEffort };
    // 未配置优先于未启用：默认留空时必须引导用户去设置页，而不是笼统报「未启用」
    if (!fb.provider || !fb.model) return { retry: false, reason: '未配置应急兜底模型，请到设置页配置' };
    if (!fb.enabled) return { retry: false, reason: '应急兜底未启用' };
    if (current?.provider === fb.provider && current?.model === fb.model) {
      return { retry: false, reason: '当前已是兜底模型' };
    }
    try {
      const catalog = await readModelCatalog();
      const group = Array.isArray(catalog?.groups)
        ? catalog.groups.find((item) => item?.id === fb.provider)
        : null;
      const exists = Boolean(group && Array.isArray(group.models) && group.models.some((e) => e?.id === fb.model));
      if (!exists) {
        return {
          retry: false,
          reason: `兜底模型 ${fb.provider}/${fb.model} 不在当前 DSH 模型目录中，无法降级`,
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { retry: false, reason: `读取 DSH 模型目录失败，无法确认兜底模型可用（${msg}）` };
    }
    return {
      retry: true,
      from: { provider: current?.provider ?? null, model: current?.model ?? null },
      to,
      override: { provider: fb.provider, model: fb.model, reasoningEffort: fb.reasoningEffort || undefined },
      warning: `FALLBACK: 因 ${classification?.category ?? 'unknown'}(${classification?.label ?? '未分类错误'}) 从 ${current?.provider ?? '未知'}/${current?.model ?? '未知'} 降级到 ${fb.provider}/${fb.model} 重试。`,
      category: classification?.category ?? 'unknown',
      label: classification?.label ?? '未分类错误',
    };
  }

  tracker.donePromise = (async () => {
    // 留出极短窗口让 followup 触发 running 状态，避免竞态瞬间误判 idle
    await new Promise((r) => setTimeout(r, 80));
    try {
      await waitForTurnSettled();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger?.warn?.(`[dsh-live-bridge] 等待会话 ${sessionId} 空闲时异常: ${msg}`);
    }

    let {
      summary: rawSummary,
      toolCounts,
      toolCallTotal,
      endReason,
      extractWarning,
    } = extractTurnResult(agent.session, tracker.startSeq, logger, true);
    let status = detectResultStatus('idle', endReason, rawSummary);
    const fallbackWarnings = [];
    const fallbacks = [];

    // 仅当失败被分类为可降级（限流/额度/鉴权/过载/网络/模型不可用）时，在同一会话切到应急兜底模型重试一次；
    // 不可降级（取消/上下文超长/内容拒绝/工具失败/未分类）与其余错误一律保持原样返回
    for (let round = 1; round <= 2; round++) {
      if (status !== 'ERROR') break;
      // 兜底最多 1 次：已尝试过就不再进入判定，避免重试后重复告警
      if (fallbacks.length > 0) break;
      // 结构化 LlmFailure 优先；缺失时退回汇总文案，交给分类器做文案兜底
      const classification = classifyModelFailure(readEndReasonFailure(endReason) ?? rawSummary);
      if (classification.fallbackable !== true) break;
      if (tracker.cancelRequested) break;
      const decision = await evaluateFallbackDecision(classification);
      if (!decision.retry) {
        fallbackWarnings.push(`FALLBACK: 跳过兜底重试（${decision.reason}）`);
        break;
      }
      const record = {
        round,
        triggered: true,
        ok: false,
        category: decision.category,
        label: decision.label,
        from: decision.from,
        to: decision.to,
        ...(decision.warning ? { warning: decision.warning } : {}),
      };
      fallbacks.push(record);
      if (decision.warning) fallbackWarnings.push(decision.warning);
      logger?.warn?.(
        `[dsh-live-bridge] 会话 ${sessionId} 首轮失败(${decision.category}/${decision.label})：${decision.from.provider ?? '未知'}/${decision.from.model ?? '未知'} -> ${decision.to.provider}/${decision.to.model}`,
      );

      try {
        await applySessionModelOverride(ctx, agent, decision.override);
        // 以切换后的基线重新开始一轮，避免把失败轮的结束原因算进重试结果
        tracker.startSeq = Number(agent.session?.seq ?? tracker.startSeq ?? 0);
        tracker.lastSeq = tracker.startSeq;
        tracker.lastActivityAt = Date.now();
        tracker.pendingInputSince = null;
        tracker.waitingInput = false;
        tracker.stalled = false;
        const ac = new AbortController();
        await ctx.sessionController.prompt(
          {
            sessionId,
            requestId: crypto.randomUUID(),
            mode: 'queue',
            clientTimeZone: tracker.clientTimeZone,
            content: [{ type: 'text', text: withAccessProtocol(FALLBACK_RETRY_PROMPT, tracker.accessMode) }],
          },
          ac.signal,
        );
        await waitForTurnSettled();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        fallbackWarnings.push(`FALLBACK: 兜底模型 ${decision.to.provider}/${decision.to.model} 启动重试失败（${msg}）`);
        record.ok = false;
        record.error = msg;
        break;
      }

      ({
        summary: rawSummary,
        toolCounts,
        toolCallTotal,
        endReason,
        extractWarning,
      } = extractTurnResult(agent.session, tracker.startSeq, logger, true));
      status = detectResultStatus('idle', endReason, rawSummary);
      record.ok = status !== 'ERROR';
      record.status = status;
      if (!record.ok) {
        // 兜底也失败：保留最终错误，并在文案末尾标注兜底模型同样失败
        const finalMsg = readEndReasonFailure(endReason)?.message || rawSummary || '未知错误';
        endReason = {
          ...(endReason || {}),
          kind: 'error',
          error: new Error(`${finalMsg}（兜底 ${decision.to.provider}/${decision.to.model} 也失败）`),
        };
      }
    }

    if (tracker.heartbeatTimer) {
      clearInterval(tracker.heartbeatTimer);
      tracker.heartbeatTimer = null;
    }
    tracker.stallWaiters.clear();

    const offload = offloadLongSummary({
      rawSummary,
      sessionId,
      cwd: tracker.cwd,
      title: tracker.title,
      workspaceTitle: tracker.workspace?.title ?? null,
      inlineLimit: tracker.inlineSummaryLimit,
      reportDir: tracker.reportDir,
      fileNameTemplate: tracker.reportFileNameTemplate,
      groupByWorkspace: tracker.reportGroupByWorkspace,
      headLimit: tracker.offloadHeadChars,
      tailLimit: tracker.offloadTailChars,
      maxReportFiles: tracker.maxReportFiles,
      logger,
    });
    const diffStat = await collectGitDiffStat(tracker.cwd);
    // 只读模式结项硬审计：对比任务前后的工作区文件快照，捕获越界写入并透出告警
    let readOnlyViolation = null;
    let readOnlyViolationWarning = null;
    if (tracker.accessMode === 'read-only' && tracker.readOnlyBaseline) {
      const audit = await auditReadOnlyBaseline(tracker.cwd, tracker.readOnlyBaseline);
      if (audit && audit.files.length > 0) {
        const activeWriteNow = Boolean(findActiveWriteLock(trackers, null, tracker.cwdKey, sessionId));
        const concurrentWrite = tracker.hadConcurrentWrite || activeWriteNow;
        readOnlyViolation = { files: audit.files, concurrentWrite };
        const previewFiles = audit.files.slice(0, 6).join(', ') + (audit.files.length > 6 ? ` 等 ${audit.files.length} 个文件` : '');
        readOnlyViolationWarning = concurrentWrite
          ? `READ_ONLY_VIOLATION: 只读任务期间工作区发生文件变更（${previewFiles}），但同目录存在并发写任务，请核对归属。`
          : `READ_ONLY_VIOLATION: 只读任务结束时检测到工作区文件发生越界变更（${previewFiles}），请立即核查 git diff。`;
        logger?.warn?.(`[dsh-live-bridge] ${readOnlyViolationWarning}`);
      }
    }
    // 兜底重试后必须重新读取，保证 payload.model 反映真实生效模型
    const currentModel = agent.model?.current?.() ?? null;
    const warnings = [
      ...tracker.extraWarnings,
      ...fallbackWarnings,
      readOnlyViolationWarning,
      extractWarning,
      offload.offloadWarning,
    ].filter(Boolean);

    tracker.state = status;
    tracker.pendingInputSince = null;
    tracker.waitingInput = false;
    tracker.stalled = false;
    tracker.finishedAt = Date.now();
    tracker.finalPayload = {
      ok: status !== 'ERROR',
      status,
      sessionId,
      title: tracker.title,
      sourceConversationId: tracker.sourceConversationId,
      ...(tracker.reusedSession ? { reusedSession: true } : {}),
      accessMode: tracker.accessMode,
      workspace: tracker.workspace,
      cwd: tracker.cwd,
      agentPreset: tracker.agentPreset,
      model: currentModel,
      elapsedMs: tracker.finishedAt - startedAt,
      toolCallTotal,
      toolCounts,
      summary: offload.summary,
      summaryOffloaded: offload.summaryOffloaded,
      rawSummaryChars: offload.rawSummaryChars,
      ...(offload.reportPath ? { reportPath: offload.reportPath } : {}),
      ...(readOnlyViolation ? { readOnlyViolation } : {}),
      diffStat,
      ...(warnings.length > 0 ? { warning: warnings.join(' | ') } : {}),
      ...(fallbacks.length > 0
        ? {
            fallback: {
              triggered: true,
              category: fallbacks[0].category,
              label: fallbacks[0].label,
              from: fallbacks[0].from,
              to: fallbacks[0].to,
              ...(fallbacks.length > 1 ? { attempts: fallbacks } : {}),
            },
          }
        : {}),
      ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
      ...(endReason?.kind === 'error' ? { error: endReason.error?.message || String(endReason.error) } : {}),
    };
    pruneTrackers(trackers);
    return tracker.finalPayload;
  })();

  trackers.set(sessionId, tracker);
  return tracker;
}

/** 构造正在运行中、等待桌面确认或已卡顿的实时进度快照（供 wait:false 立即返回或 GET /status 轮询返回） */
function buildRunningSnapshot(tracker, logger, overrideStatus = 'RUNNING') {
  const versionInfo = getDshVersionStatus();
  const { idleMs, stalled, waitingInput, pendingInputMs, activeSubagents, activeJobs } = refreshTrackerActivity(tracker);
  const { summary, toolCounts, toolCallTotal, extractWarning } = extractTurnResult(
    tracker.agent?.session,
    tracker.startSeq,
    logger,
    false,
  );
  const descendants = tracker.latestDescendants || activeSubagents || [];
  const subagentMetaMap =
    descendants.length > 0 ? readSubagentMetaMap(tracker.agent?.session, descendants) : new Map();
  const subagentSummaries = activeSubagents.map((child) => {
    const meta = subagentMetaMap.get(child.sessionId);
    return {
      sessionId: child.sessionId,
      ...(meta?.name ? { name: meta.name } : {}),
      ...(meta?.label ? { label: meta.label } : {}),
      status: child.status,
    };
  });
  const treeSessionIds = [tracker.sessionId, ...descendants.map((d) => d.sessionId)];
  const pendingInputs = collectPendingInputs(tracker.ctx, tracker.sessionId, treeSessionIds, subagentMetaMap);
  const jobSummaries = activeJobs.map((job) => ({
    id: job.id,
    owner: job.owner,
    kind: job.kind,
    label: job.label,
    status: job.status,
    ...(job.startedAt ? { startedAt: job.startedAt } : {}),
  }));
  const isWaitingInput = overrideStatus === 'WAITING_INPUT' || waitingInput;
  const isStalled = overrideStatus === 'STALLED' || (stalled && !isWaitingInput);
  const blockReason =
    isStalled || isWaitingInput || pendingInputs.length > 0
      ? describeBlockReason(pendingInputs, subagentSummaries, jobSummaries)
      : null;

  const currentModel = tracker.agent?.model?.current?.() ?? null;
  const preview = summary ? summary.slice(-800) : '';
  const warnings = [...(tracker.extraWarnings || []), extractWarning].filter(Boolean);
  return {
    ok: true,
    status: overrideStatus,
    sessionId: tracker.sessionId,
    title: tracker.title,
    sourceConversationId: tracker.sourceConversationId,
    ...(tracker.reusedSession ? { reusedSession: true } : {}),
    accessMode: tracker.accessMode,
    workspace: tracker.workspace,
    cwd: tracker.cwd,
    agentPreset: tracker.agentPreset,
    model: currentModel,
    elapsedMs: Date.now() - tracker.startedAt,
    idleSec: Math.round(idleMs / 1000),
    stallTimeoutSec: tracker.stallTimeoutSec,
    stalled: isStalled,
    waitingInput: isWaitingInput,
    pendingInputSec: pendingInputMs > 0 ? Math.round(pendingInputMs / 1000) : 0,
    pendingInputNotifySec: tracker.pendingInputNotifySec,
    toolCallTotal,
    toolCounts,
    ...(subagentSummaries.length > 0 ? { activeSubagents: subagentSummaries } : {}),
    ...(jobSummaries.length > 0 ? { activeJobs: jobSummaries } : {}),
    ...(pendingInputs.length > 0 ? { pendingInputs } : {}),
    ...(blockReason ? { blockReason } : {}),
    latestTextPreview: preview,
    ...(warnings.length > 0 ? { warning: warnings.join(' | ') } : {}),
    ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
  };
}

/**
 * Cordis 插件主入口：在 DSH 桌面端进程内启动 loopback HTTP 桥并绑定生命周期自动清理。
 */
export function apply(ctx, config = {}) {
  const host = DEFAULT_HOST;
  const preferredPort = Number.isInteger(config.port) && config.port > 0 ? config.port : DEFAULT_PORT;
  let activePort = preferredPort;
  const token = ensureLocalToken();
  const logger = ctx.logger;
  const sessionTrackers = new Map();
  const pendingWriteCwds = new Map();

  // 0.2.3-alpha.4 起模型目录迁到 modelController。仅按需注入 modelController，不连带绑定其他服务。
  let catalogScope;
  if (typeof ctx.sessionController.modelCatalog !== 'function') {
    ctx.inject?.(['modelController'], (scope) => {
      catalogScope = scope;
      return () => {
        if (catalogScope === scope) catalogScope = undefined;
      };
    });
  }
  function readModelCatalog() {
    const controller = catalogScope?.modelController ?? safeServiceGet(ctx, 'modelController');
    if (typeof controller?.catalog === 'function') return controller.catalog();
    if (typeof ctx.sessionController.modelCatalog === 'function') return ctx.sessionController.modelCatalog();
    throw new Error('DSH 模型目录服务尚未就绪，请稍后刷新');
  }

  /**
   * 当前生效配置（热生效）：设置页保存 / 重置后立即重新解析，
   * 下一次 /run、/resume、/health 与设置页接口立刻读到新值，无需重启 DSH。
   */
  let runtime = resolveEffectiveConfig(config);
  const getCfg = () => runtime.config;
  const reloadRuntimeConfig = () => {
    runtime = resolveEffectiveConfig(config);
    for (const issue of runtime.issues) logger?.warn?.(`[dsh-live-bridge] 配置回退：${issue}`);
    return runtime;
  };
  for (const issue of runtime.issues) logger?.warn?.(`[dsh-live-bridge] 配置回退：${issue}`);

  /**
   * 应用「仅限本次会话」的模型/推理强度覆写。
   * 铁律：UI 配置的 defaultProvider / defaultModel / defaultReasoningEffort 只在新建会话时生效；
   * 续聊（/resume 与 /run 自动复用）默认沿用会话当前模型，仅单次显式传参才覆写。
   * @returns {Promise<string|null>} 覆写失败时的告警文案（成功返回 null）
   */
  async function applyModelOverride(agent, body, { applyDefaults }) {
    const cfg = getCfg();
    const explicit = {
      provider: typeof body.provider === 'string' && body.provider.trim() ? body.provider.trim() : null,
      model: typeof body.model === 'string' && body.model.trim() ? body.model.trim() : null,
      reasoningEffort: normalizeReasoningEffort(body.reasoningEffort),
    };
    const target = applyDefaults
      ? {
          provider: explicit.provider ?? cfg.defaultProvider,
          model: explicit.model ?? cfg.defaultModel,
          reasoningEffort: explicit.reasoningEffort ?? cfg.defaultReasoningEffort,
        }
      : explicit;
    try {
      await applySessionModelOverride(ctx, agent, target);
      return null;
    } catch (error) {
      const msg = `模型/推理强度覆写失败，已沿用会话当前设置: ${error instanceof Error ? error.message : String(error)}`;
      logger?.warn?.(`dsh-live-bridge ${msg}`);
      return msg;
    }
  }

  /**
   * 统计落盘报告（文件数与占用字节），递归覆盖工作区子目录。
   * 同时给出示例路径，便于设置页直观展示「按工作区分组」后的真实落点。
   */
  function collectReportStats() {
    const cfg = getCfg();
    const reportDir = resolveReportDir(cfg.reportDir);
    const stats = {
      dir: reportDir,
      fileCount: 0,
      totalBytes: 0,
      groupByWorkspace: cfg.reportGroupByWorkspace !== false,
      sep: path.sep,
      subdirCount: 0,
      examplePath: buildReportPath(reportDir, cfg.reportFileNameTemplate, {
        sessionId: 'session-xxxx',
        timestamp: formatReportTimestamp(),
        date: formatReportTimestamp().slice(0, 8),
        title: null,
        groupByWorkspace: cfg.reportGroupByWorkspace,
        // 分组开启时用工作区占位名示意，关闭时平铺
        workspaceTitle: cfg.reportGroupByWorkspace !== false ? 'my-project' : null,
        cwd: null,
      }),
    };
    try {
      if (!fs.existsSync(reportDir)) return stats;
      for (const entry of fs.readdirSync(reportDir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          stats.subdirCount += 1;
          let children = [];
          try {
            children = fs.readdirSync(path.join(reportDir, entry.name), { withFileTypes: true });
          } catch {
            continue;
          }
          for (const child of children) {
            if (!child.isFile() || !child.name.endsWith('.md')) continue;
            try {
              stats.totalBytes += fs.statSync(path.join(reportDir, entry.name, child.name)).size;
              stats.fileCount += 1;
            } catch {
              // 单个文件读取失败不影响统计
            }
          }
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
        try {
          stats.totalBytes += fs.statSync(path.join(reportDir, entry.name)).size;
          stats.fileCount += 1;
        } catch {
          // 单个文件读取失败不影响统计
        }
      }
    } catch {
      // 目录不可读时返回零值
    }
    return stats;
  }

  /**
   * 在系统文件管理器中打开报告目录（跨平台）。
   * 目标目录优先取请求携带的未保存路径（经 normalizeReportDir 安全校验），否则用当前热生效配置；
   * 目录不存在会先创建，启动失败时抛出带真实错误码的异常，由路由回传给设置页展示。
   * @param {{dir?: string}} [body] 设置页传入的可选目录
   */
  async function openReportsDir(body = {}) {
    const requested = typeof body?.dir === 'string' ? body.dir.trim() : '';
    let targetDir;
    if (requested) {
      // 与保存配置同一套校验：拒绝控制字符、展开 ~、归一为绝对路径
      targetDir = normalizeReportDir(requested) || resolveReportDir(getCfg().reportDir);
    } else {
      targetDir = resolveReportDir(getCfg().reportDir);
    }
    try {
      fs.mkdirSync(targetDir, { recursive: true });
    } catch (err) {
      throw new Error(`创建报告目录失败：${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      const launched = await openDirectory(targetDir);
      return {
        ok: true,
        dir: targetDir,
        platform: process.platform,
        command: launched.command,
        usedFallback: launched.usedFallback,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = err && typeof err === 'object' && 'code' in err ? ` (${String(err.code)})` : '';
      throw new Error(`打开报告目录失败${code}：${message}（目标：${targetDir}）`);
    }
  }

  /** 清理落盘报告：递归删除全部 .md 并移除变空的子目录（保留根目录），返回删除数与释放字节 */
  function clearReportFiles() {
    const reportDir = resolveReportDir(getCfg().reportDir);
    const result = { dir: reportDir, deletedFiles: 0, freedBytes: 0 };
    let entries = [];
    try {
      if (!fs.existsSync(reportDir)) return result;
      entries = fs.readdirSync(reportDir, { withFileTypes: true });
    } catch (err) {
      throw new Error(`读取报告目录失败：${err instanceof Error ? err.message : String(err)}`);
    }
    for (const entry of entries) {
      const full = path.join(reportDir, entry.name);
      if (entry.isDirectory()) {
        let children = [];
        try {
          children = fs.readdirSync(full, { withFileTypes: true });
        } catch {
          continue;
        }
        for (const child of children) {
          if (!child.isFile() || !child.name.endsWith('.md')) continue;
          const childPath = path.join(full, child.name);
          try {
            const size = fs.statSync(childPath).size;
            fs.unlinkSync(childPath);
            result.deletedFiles += 1;
            result.freedBytes += size;
          } catch {
            // 单个文件删除失败继续处理其余文件
          }
        }
        // 子目录清空后一并移除，避免残留空壳（根目录本身始终保留）
        try {
          if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
        } catch {
          // 目录非空或占用中则保留
        }
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      try {
        const size = fs.statSync(full).size;
        fs.unlinkSync(full);
        result.deletedFiles += 1;
        result.freedBytes += size;
      } catch {
        // 单个文件删除失败继续处理其余文件
      }
    }
    return result;
  }

  /** 清空会话复用映射缓存（删除映射文件，内存 tracker 不受影响） */
  function clearConvMapFile() {
    const before = loadConvSessionMap().length;
    try {
      if (fs.existsSync(CONV_SESSION_MAP_PATH)) fs.unlinkSync(CONV_SESSION_MAP_PATH);
    } catch (err) {
      throw new Error(`清空会话复用映射失败：${err instanceof Error ? err.message : String(err)}`);
    }
    return { path: CONV_SESSION_MAP_PATH, removedEntries: before };
  }

  /** 中止运行中任务，并在返回前尽量等待会话空闲以释放同目录写锁 */
  async function cancelTask(sessionId) {
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    if (!sid) throw new Error('缺少必填字段 sessionId');
    let result;
    try {
      result = ctx.sessionController.cancel({ sessionId: sid });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const error = new Error(`取消会话 ${sid} 失败：${msg}`);
      error.name = 'NotFoundError';
      throw error;
    }
    const tracker = sessionTrackers.get(sid);
    if (tracker) tracker.cancelRequested = true;
    let lockReleased = !tracker || tracker.state !== 'RUNNING';
    if (!lockReleased) {
      // 取消只是请求：等会话真正 idle（tracker 结算）后才算释放写锁，避免新任务与收尾中的旧任务并发写
      const settled = await Promise.race([
        tracker.donePromise.then(() => true),
        new Promise((resolve) => setTimeout(() => resolve(false), CANCEL_LOCK_WAIT_MS)),
      ]);
      lockReleased = settled === true || tracker.state !== 'RUNNING';
    }
    return { ok: true, sessionId: sid, result, lockReleased };
  }

  /**
   * 读取当前挂载的全部 Agent 预设。
   * 主来源是 Loader 中 `@deepseek-ai/dsh-agent-preset` 的声明行：同步读取、无 await，
   * 覆盖 DSH 内置四预设与 profile 里新增的自定义预设；声明为空时才退回 agentPresets 服务，
   * 仍为空则兜底返回 DSH 内置四预设，保证设置页下拉框永远不是一个空壳。
   * @returns {Promise<{presets: Array<object>, source: string, error: string|null, defaultPresetId: string|null}>}
   */
  async function readAgentPresets() {
    const rows = new Map();
    const addRow = (row) => {
      const id = typeof row?.id === 'string' ? row.id.trim() : '';
      if (!id) return;
      const prev = rows.get(id);
      if (!prev) {
        rows.set(id, { ...row, id });
        return;
      }
      // 同 id 多行（profile 覆盖内置声明）时保留信息更全的一条
      rows.set(id, {
        ...prev,
        ...row,
        id,
        name: row.name || prev.name || null,
        description: row.description || prev.description || null,
        order: row.order ?? prev.order ?? null,
      });
    };

    try {
      const loader = safeServiceGet(ctx, 'loader');
      const entries = typeof loader?.entries === 'function' ? [...loader.entries()] : [];
      for (const entry of entries) {
        if (entry?.options?.name !== '@deepseek-ai/dsh-agent-preset') continue;
        if (entry.disabled) continue;
        const raw = entry.options.config;
        addRow({
          id: raw?.id,
          name: typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : null,
          description: typeof raw?.description === 'string' && raw.description.trim() ? raw.description.trim() : null,
          order: Number.isFinite(raw?.order) ? raw.order : null,
        });
      }
    } catch {
      // Loader 结构不可读时继续走服务读取
    }

    let source = rows.size > 0 ? 'loader' : 'builtin-fallback';
    let error = null;
    if (rows.size === 0) {
      try {
        const registry = safeServiceGet(ctx, 'agentPresets');
        const list = registry && typeof registry.list === 'function' ? await registry.list() : [];
        for (const item of Array.isArray(list) ? list : []) addRow(item);
        if (rows.size > 0) source = 'registry';
      } catch (err) {
        error = `预设服务读取失败：${err instanceof Error ? err.message : String(err)}，已回退内置预设清单`;
      }
    }

    if (rows.size === 0) {
      for (const [id, meta] of Object.entries(BUILTIN_AGENT_PRESETS)) {
        addRow({ id, name: meta.name, description: meta.description, order: meta.order });
      }
      source = 'builtin-fallback';
    }

    let defaultPresetId = null;
    try {
      const registry = safeServiceGet(ctx, 'agentPresets');
      if (registry && typeof registry.defaultId === 'string') defaultPresetId = registry.defaultId;
    } catch {
      // 默认预设读取失败不影响列表展示
    }

    const presets = [...rows.values()]
      .map((row) => {
        const builtin = BUILTIN_AGENT_PRESETS[row.id];
        return {
          id: row.id,
          // 预设声明通常不带 name，用 DSH 客户端同款中文名补齐
          name: row.name || builtin?.name || row.id,
          description: row.description || builtin?.description || null,
          order: row.order ?? builtin?.order ?? null,
          builtin: Boolean(builtin),
          ...(row.broken ? { broken: row.broken } : {}),
        };
      })
      .sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id));

    return { presets, source, error, defaultPresetId };
  }

  /**
   * 读取模型目录条目公布的思考等级列表。
   * 目录结构随 DSH 版本演进，这里同时兼容 reasoning.efforts 与 reasoning.levels 两种命名；
   * 结构缺失一律返回空数组，由调用方按「该模型无思考等级」处理，避免目录字段变化导致误报。
   * @param {Record<string, any>|null|undefined} entry modelCatalog() 中的单个模型条目
   * @returns {string[]} 可用的推理强度档位；无思考等级时为空数组
   */
  function readModelEfforts(entry) {
    const reasoning = entry && typeof entry.reasoning === 'object' && entry.reasoning !== null ? entry.reasoning : null;
    const list = Array.isArray(reasoning?.efforts) ? reasoning.efforts : Array.isArray(reasoning?.levels) ? reasoning.levels : null;
    if (!Array.isArray(list)) return [];
    return list
      .map((item) => (typeof item === 'string' ? item.trim() : typeof item?.id === 'string' ? item.id.trim() : ''))
      .filter(Boolean);
  }

  /**
   * 校验配置的推理强度是否被目标模型支持：未配置（null/空串）即「跟随模型默认」，不产生告警。
   * 只做防呆提示，不阻断保存：DSH 侧遇到不支持的档位会回退模型默认，用户需知情。
   * @param {unknown} effort 配置的推理强度
   * @param {Record<string, any>} entry modelCatalog() 中的单个模型条目
   * @returns {string|null} 中文告警片段（不含模型名），正常时返回 null
   */
  function auditReasoningEffortForModel(effort, entry) {
    const value = typeof effort === 'string' ? effort.trim() : '';
    if (!value) return null;
    const efforts = readModelEfforts(entry);
    if (efforts.length === 0) {
      return `所配置的推理强度「${value}」不被该模型支持（该模型无思考等级），请改为跟随模型默认`;
    }
    if (efforts.includes(value)) return null;
    return `所配置的推理强度「${value}」不在该模型支持的档位（${efforts.join('/')}）内，请重新选择`;
  }

  /**
   * 校验 UI 配置的默认渠道/模型是否仍存在于实时模型目录，并在模型存在时校验推理强度档位。
   * 只做防呆提示，不阻断保存：失效时新建会话会自动回退桌面端默认模型，用户必须知情。
   * @param {Record<string, unknown>} cfg 当前生效配置
   * @param {{groups?: Array<{id: string, models?: Array<{id: string}>}>}|null} models modelCatalog() 结果
   * @returns {string|null} 中文告警，正常时返回 null
   */
  function auditDefaultModelSelection(cfg, models) {
    if (!models || !Array.isArray(models.groups)) return null;
    const provider = typeof cfg.defaultProvider === 'string' && cfg.defaultProvider ? cfg.defaultProvider : null;
    const model = typeof cfg.defaultModel === 'string' && cfg.defaultModel ? cfg.defaultModel : null;
    // defaultProvider 为空即「跟随 DSH 桌面端默认」，无需校验
    if (!provider) return null;
    const group = models.groups.find((item) => item?.id === provider);
    if (!group) {
      return model
        ? `外包默认模型「${provider}/${model}」所在的模型渠道已不在当前 DSH 模型目录中，新建外包会话将回退桌面端默认模型，请重新选择或改回「跟随 DSH 默认」`
        : `外包默认模型渠道「${provider}」已不在当前 DSH 模型目录中，新建外包会话将回退桌面端默认模型，请重新选择或改回「跟随 DSH 默认」`;
    }
    if (!model) return null;
    const entry = Array.isArray(group.models) ? group.models.find((item) => item?.id === model) : null;
    if (!entry) {
      return `外包默认模型「${provider}/${model}」已不在当前 DSH 模型目录中，新建外包会话将回退桌面端默认模型，请重新选择或改回「跟随 DSH 默认」`;
    }
    const effortIssue = auditReasoningEffortForModel(cfg.defaultReasoningEffort, entry);
    return effortIssue
      ? `外包默认模型「${provider}/${model}」${effortIssue}`
      : null;
  }

  /**
   * 校验应急兜底模型是否仍存在于实时模型目录，并在模型存在时校验推理强度档位。
   * 兜底失效不会阻断保存，但可降级失败时将无从降级，必须让用户知情；
   * 未配置（provider 或 model 为空）属于正常初始状态，不产生告警。
   * @param {Record<string, unknown>} cfg 当前生效配置
   * @param {{groups?: Array<{id: string, models?: Array<{id: string}>}>}|null} models modelCatalog() 结果
   * @returns {string|null} 中文告警，正常或未配置时返回 null
   */
  function auditFallbackModelSelection(cfg, models) {
    if (!models || !Array.isArray(models.groups)) return null;
    const provider = typeof cfg.fallbackProvider === 'string' && cfg.fallbackProvider ? cfg.fallbackProvider : null;
    const model = typeof cfg.fallbackModel === 'string' && cfg.fallbackModel ? cfg.fallbackModel : null;
    // 未配置不算异常：不降级是显式默认行为，避免设置页一开就红
    if (!provider || !model) return null;
    // 兜底未启用时无需校验
    if (cfg.fallbackEnabled !== true) return null;
    const tip = '出现可降级的模型错误时将不会自动降级，请重新选择';
    const group = models.groups.find((item) => item?.id === provider);
    if (!group) {
      return `应急兜底模型「${provider}/${model}」已不在当前 DSH 模型目录中，${tip}`;
    }
    const entry = Array.isArray(group.models) ? group.models.find((item) => item?.id === model) : null;
    if (!entry) {
      return `应急兜底模型「${provider}/${model}」已不在当前 DSH 模型目录中，${tip}`;
    }
    // fallbackReasoningEffort 为 null 表示跟随目标模型默认档位，无档位可校验
    const effortIssue = auditReasoningEffortForModel(cfg.fallbackReasoningEffort, entry);
    return effortIssue
      ? `应急兜底模型「${provider}/${model}」${effortIssue}`
      : null;
  }

  /** 结合实时模型目录生成配置问题清单（供保存/重置等不重建整份状态的接口使用） */
  async function collectConfigIssues(cfg) {
    const issues = [...runtime.issues];
    try {
      const models = await readModelCatalog();
      const modelIssue = auditDefaultModelSelection(cfg, models);
      if (modelIssue) issues.push(modelIssue);
      const fallbackIssue = auditFallbackModelSelection(cfg, models);
      if (fallbackIssue) issues.push(fallbackIssue);
    } catch {
      // 模型目录读取失败时只保留配置层问题，不误报失效模型
    }
    return issues;
  }

  /** 聚合设置页实时状态（模型目录、预设、MCP、活跃任务、写锁、报告与映射统计） */
  async function buildUiState() {
    const cfg = getCfg();
    const versionInfo = getDshVersionStatus();
    const activeTrackers = [...sessionTrackers.values()].filter((t) => t.state === 'RUNNING');
    const activeTasks = activeTrackers.map((t) => {
      const { idleMs, stalled, waitingInput, pendingInputMs, activeSubagents, activeJobs, pendingInputs } =
        refreshTrackerActivity(t);
      return {
        sessionId: t.sessionId,
        title: t.title,
        cwd: t.cwd,
        accessMode: t.accessMode,
        agentPreset: t.agentPreset,
        sourceConversationId: t.sourceConversationId,
        elapsedMs: Date.now() - t.startedAt,
        idleSec: Math.round(idleMs / 1000),
        stalled,
        waitingInput,
        pendingInputSec: pendingInputMs > 0 ? Math.round(pendingInputMs / 1000) : 0,
        activeSubagentCount: activeSubagents.length,
        activeJobCount: activeJobs.length,
        pendingInputCount: pendingInputs.length,
      };
    });
    const cwdLocks = activeTasks
      .filter((t) => t.accessMode === 'write' && t.cwd)
      .map((t) => ({
        cwd: t.cwd,
        sessionId: t.sessionId,
        title: t.title,
        elapsedMs: t.elapsedMs,
        idleSec: t.idleSec,
        stalled: t.stalled,
      }));

    let models = null;
    let modelsError = null;
    try {
      models = await readModelCatalog();
    } catch (err) {
      modelsError = err instanceof Error ? err.message : String(err);
    }

    const presetInfo = await readAgentPresets();
    const presets = presetInfo.presets;
    const presetsError = presetInfo.error;

    let desktopDefaultModel = null;
    try {
      desktopDefaultModel = ctx.get('agentDefaultModel')?.currentSelection?.() ?? null;
    } catch {}

    // 失效默认模型防呆：目录读取成功才校验，避免因目录故障误报
    const modelIssue = auditDefaultModelSelection(cfg, models);
    const fallbackIssue = auditFallbackModelSelection(cfg, models);
    const extraIssues = [modelIssue, fallbackIssue].filter(Boolean);
    const configIssues = extraIssues.length > 0 ? [...runtime.issues, ...extraIssues] : runtime.issues;

    return {
      ok: true,
      bridge: {
        name: 'dsh-live-orchestrator',
        version: BRIDGE_VERSION,
        host,
        port: activePort,
        listenUrl: `http://${host}:${activePort}`,
      },
      serverPath: getServerEntryPath(),
      hosts: getHostStatuses(),
      dsh: {
        version: versionInfo.dshVersion,
        minVersion: versionInfo.minVersion,
        testedMaxVersion: versionInfo.testedMaxVersion,
        versionNotice: versionInfo.versionNotice,
      },
      config: cfg,
      configSources: runtime.sources,
      configFile: { path: CONFIG_FILE_PATH, exists: runtime.storedExists },
      configIssues,
      models,
      modelsError,
      desktopDefaultModel,
      presets,
      presetsError,
      presetsSource: presetInfo.source,
      presetsDefaultId: presetInfo.defaultPresetId,
      mcpServers: discoverConfiguredMcpServers(ctx),
      activeTasks,
      cwdLocks,
      reports: collectReportStats(),
      convMap: { path: CONV_SESSION_MAP_PATH, count: loadConvSessionMap().length },
      workspaces: (ctx.workspaceRegistry.list?.() ?? []).map((ws) => ({ id: ws.id, title: ws.title, path: ws.path })),
    };
  }

  /** 设置页接口实现集合（统一由 ui-routes.js 做同源鉴权与响应封装） */
  const uiApi = {
    getState: () => buildUiState(),
    readConfig: () => {
      const snapshot = reloadRuntimeConfig();
      return {
        ok: true,
        config: snapshot.config,
        sources: snapshot.sources,
        file: { path: CONFIG_FILE_PATH, exists: snapshot.storedExists },
        issues: snapshot.issues,
      };
    },
    saveConfig: async (body) => {
      const saved = saveStoredConfig(body);
      const snapshot = reloadRuntimeConfig();
      return {
        ok: true,
        config: snapshot.config,
        sources: snapshot.sources,
        file: { path: CONFIG_FILE_PATH, exists: snapshot.storedExists },
        issues: await collectConfigIssues(snapshot.config),
        saved,
      };
    },
    resetConfig: async () => {
      const removed = clearStoredConfig();
      const snapshot = reloadRuntimeConfig();
      return {
        ok: true,
        removed,
        config: snapshot.config,
        sources: snapshot.sources,
        file: { path: CONFIG_FILE_PATH, exists: snapshot.storedExists },
        issues: await collectConfigIssues(snapshot.config),
      };
    },
    cancelTask: (body) => cancelTask(body?.sessionId),
    clearConvMap: () => clearConvMapFile(),
    clearReports: () => clearReportFiles(),
    openReportsDir: (body) => openReportsDir(body),
    getHosts: () => ({ ok: true, serverPath: getServerEntryPath(), hosts: getHostStatuses() }),
    installHost: (body) => installHost(body?.host, { timeoutSec: getCfg().defaultTimeoutSec }),
    uninstallHost: (body) => uninstallHost(body?.host),
  };

  // 设置页接口按需注入：0.2.3+ 不再强依赖 connection，仅依赖 webServer；0.2.2 回退分支按需读取 connection
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], (uiCtx) => {
      uiCtx.effect(() => registerUiRoutes(uiCtx, uiApi), 'dsh-live-bridge: 设置页同源接口');
    });
  } else {
    // 老版本没有 ctx.inject 时退化为直接注册
    if (ctx.get('webServer')) {
      ctx.effect(() => registerUiRoutes(ctx, uiApi), 'dsh-live-bridge: 设置页同源接口');
    } else {
      logger?.warn?.('dsh-live-bridge 未检测到 webServer，设置页接口未挂载（桥接服务不受影响）');
    }
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${host}:${activePort}`);
    const versionInfo = getDshVersionStatus();

    // /health 允许无 token 探活，只返回非敏感状态元信息
    if (req.method === 'GET' && url.pathname === '/health') {
      let defaultModel = null;
      try {
        defaultModel = ctx.get('agentDefaultModel')?.currentSelection?.() ?? null;
      } catch {}
      const workspaces = (ctx.workspaceRegistry.list?.() ?? []).map((ws) => ({
        id: ws.id,
        title: ws.title,
        path: ws.path,
      }));
      const activeTrackers = [...sessionTrackers.values()].filter((t) => t.state === 'RUNNING');
      const cwdLocks = activeTrackers
        .filter((t) => t.accessMode === 'write' && t.cwd)
        .map((t) => {
          const { idleMs, stalled } = refreshTrackerActivity(t);
          return {
            cwd: t.cwd,
            sessionId: t.sessionId,
            title: t.title,
            elapsedMs: Date.now() - t.startedAt,
            stalled,
            idleSec: Math.round(idleMs / 1000),
          };
        });
      const mcpServers = discoverConfiguredMcpServers(ctx);
      const queryConvId = (url.searchParams.get('sourceConversationId') || '').trim();
      const conversationSessions = isValidConversationId(queryConvId)
        ? findConvSessions(ctx, sessionTrackers, queryConvId)
        : [];
      const cfg = getCfg();
      sendJson(res, 200, {
        ok: true,
        bridge: 'dsh-live-bridge',
        version: BRIDGE_VERSION,
        pid: process.pid,
        port: activePort,
        dshVersion: versionInfo.dshVersion,
        minVersion: versionInfo.minVersion,
        testedMaxVersion: versionInfo.testedMaxVersion,
        ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
        // 顶层字段保留精简兼容；完整配置统一收敛在 config 里
        defaultAgentPreset: cfg.defaultAgentPreset,
        defaultReasoningEffort: cfg.defaultReasoningEffort,
        defaultStallTimeoutSec: cfg.defaultStallTimeoutSec,
        pendingInputNotifySec: cfg.pendingInputNotifySec,
        inlineSummaryLimit: cfg.inlineSummaryLimit,
        config: {
          defaultProvider: cfg.defaultProvider,
          defaultModel: cfg.defaultModel,
          defaultReasoningEffort: cfg.defaultReasoningEffort,
          defaultAgentPreset: cfg.defaultAgentPreset,
          autoReuseSession: cfg.autoReuseSession,
          reuseMaxIdleMinutes: cfg.reuseMaxIdleMinutes,
          autoCreateWorkspace: cfg.autoCreateWorkspace,
          defaultTimeoutSec: cfg.defaultTimeoutSec,
          defaultStallTimeoutSec: cfg.defaultStallTimeoutSec,
          pendingInputNotifySec: cfg.pendingInputNotifySec,
          inlineSummaryLimit: cfg.inlineSummaryLimit,
          defaultAccessMode: cfg.defaultAccessMode,
          reportDir: cfg.reportDir,
          reportFileNameTemplate: cfg.reportFileNameTemplate,
          reportGroupByWorkspace: cfg.reportGroupByWorkspace,
          offloadHeadChars: cfg.offloadHeadChars,
          offloadTailChars: cfg.offloadTailChars,
          maxReportFiles: cfg.maxReportFiles,
          maxConvMapEntries: cfg.maxConvMapEntries,
          clientTimeZone: cfg.clientTimeZone,
          fallbackEnabled: cfg.fallbackEnabled,
          fallbackProvider: cfg.fallbackProvider,
          fallbackModel: cfg.fallbackModel,
          fallbackReasoningEffort: cfg.fallbackReasoningEffort,
          // 解析后的实际落盘目录，便于外部端直接展示真实路径
          reportDirResolved: resolveReportDir(cfg.reportDir),
        },
        // 应急兜底（可降级失败时同会话自动降级）的只读摘要，与 config 同层便于 MCP 端直读
        fallback: {
          enabled: Boolean(cfg.fallbackEnabled),
          // configured 表示 provider 与 model 均已配置；未配置时 enabled 语义上不生效
          configured: Boolean(cfg.fallbackProvider) && Boolean(cfg.fallbackModel),
          provider: cfg.fallbackProvider ?? null,
          model: cfg.fallbackModel ?? null,
          reasoningEffort: cfg.fallbackReasoningEffort ?? null,
        },
        defaultModel,
        activeTasks: activeTrackers.length,
        cwdLocks,
        mcpServers,
        ...(conversationSessions.length > 0 ? { conversationSessions } : {}),
        workspaces,
      });
      return;
    }

    // 其余所有接口强制校验本机 Bearer Token
    if (!verifyToken(req.headers.authorization, token)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid bridge token' });
      return;
    }

    try {
      // 1. 列出桌面端所有实时可用模型与默认模型
      if (req.method === 'GET' && url.pathname === '/models') {
        const catalog = await readModelCatalog();
        const workspaces = (ctx.workspaceRegistry.list?.() ?? []).map((ws) => ({
          id: ws.id,
          title: ws.title,
          path: ws.path,
        }));
        sendJson(res, 200, {
          ok: true,
          dshVersion: versionInfo.dshVersion,
          ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
          defaultAgentPreset: getCfg().defaultAgentPreset,
          catalog,
          workspaces,
        });
        return;
      }

      // 2. 查询指定会话的实时运行状态或最终结果（支持 waitMs 长轮询与 STALLED 立即唤醒）
      if (req.method === 'GET' && url.pathname === '/status') {
        const sessionId = (url.searchParams.get('sessionId') || '').trim();
        if (!sessionId) {
          sendJson(res, 400, { ok: false, error: '缺少必填查询参数 sessionId' });
          return;
        }
        const rawWaitMs = Number(url.searchParams.get('waitMs') || '0');
        const waitMs = Number.isFinite(rawWaitMs) && rawWaitMs > 0 ? Math.min(rawWaitMs, MAX_STATUS_WAIT_MS) : 0;

        const tracker = sessionTrackers.get(sessionId);
        if (tracker) {
          if (tracker.state === 'RUNNING') {
            const before = refreshTrackerActivity(tracker);
            if (before.waitingInput) {
              sendJson(res, 200, buildRunningSnapshot(tracker, logger, 'WAITING_INPUT'));
              return;
            }
            if (before.stalled) {
              sendJson(res, 200, buildRunningSnapshot(tracker, logger, 'STALLED'));
              return;
            }
            if (waitMs > 0) {
              let timer;
              const stallWaiter = createStallWaiter(tracker);
              try {
                await Promise.race([
                  tracker.donePromise,
                  stallWaiter.promise,
                  new Promise((resolve) => {
                    timer = setTimeout(resolve, waitMs);
                  }),
                ]);
              } finally {
                if (timer) clearTimeout(timer);
                stallWaiter.cleanup();
              }
            }
          }
          if (tracker.state !== 'RUNNING' && tracker.finalPayload) {
            sendJson(res, 200, tracker.finalPayload);
            return;
          }
          const after = refreshTrackerActivity(tracker);
          const nextStatus = after.waitingInput ? 'WAITING_INPUT' : after.stalled ? 'STALLED' : 'RUNNING';
          sendJson(res, 200, buildRunningSnapshot(tracker, logger, nextStatus));
          return;
        }

        // 若不在当前进程 tracker 中（例如 DSH 重启后查询历史会话），尝试从实时 Agent 读取状态
        const liveAgent = ctx.agents.get(sessionId);
        if (liveAgent) {
          const isRunning = liveAgent.status === 'running';
          const effectiveCwd = liveAgent.session?.header?.cwd ?? null;
          const workspace = await resolveWorkspaceForCwd(ctx, effectiveCwd, false);
          const { summary: rawSummary, toolCounts, toolCallTotal, endReason, extractWarning } = extractTurnResult(
            liveAgent.session,
            0,
            logger,
            !isRunning,
          );
          const status = detectResultStatus(isRunning ? 'running' : 'idle', endReason, rawSummary);
          const liveTitle = readSessionTitle(liveAgent.session).title;
          const offload = isRunning
            ? { summary: rawSummary, reportPath: null, summaryOffloaded: false, rawSummaryChars: rawSummary.length, offloadWarning: null }
            : offloadLongSummary({
                rawSummary,
                sessionId,
                cwd: effectiveCwd,
                title: liveTitle,
                workspaceTitle: workspace?.title ?? null,
                inlineLimit: getCfg().inlineSummaryLimit,
                reportDir: resolveReportDir(getCfg().reportDir),
                fileNameTemplate: getCfg().reportFileNameTemplate,
                groupByWorkspace: getCfg().reportGroupByWorkspace,
                headLimit: getCfg().offloadHeadChars,
                tailLimit: getCfg().offloadTailChars,
                maxReportFiles: getCfg().maxReportFiles,
                logger,
              });
          const diffStat = isRunning ? null : await collectGitDiffStat(effectiveCwd);
          const warnings = [extractWarning, offload.offloadWarning].filter(Boolean);
          sendJson(res, 200, {
            ok: status !== 'ERROR',
            status,
            sessionId,
            title: liveTitle,
            workspace: workspace ? { id: workspace.id, title: workspace.title, path: workspace.path } : null,
            cwd: effectiveCwd,
            agentPreset: liveAgent.session?.header?.agentPreset ?? null,
            model: liveAgent.model?.current?.() ?? null,
            elapsedMs: 0,
            toolCallTotal,
            toolCounts,
            summary: offload.summary,
            summaryOffloaded: offload.summaryOffloaded,
            rawSummaryChars: offload.rawSummaryChars,
            ...(offload.reportPath ? { reportPath: offload.reportPath } : {}),
            diffStat,
            ...(warnings.length > 0 ? { warning: warnings.join(' | ') } : {}),
            ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
          });
          return;
        }

        sendJson(res, 404, {
          ok: false,
          error: `未找到会话 ${sessionId} 的活跃执行记录（可能尚未创建或 DSH 已重启）`,
        });
        return;
      }

      // 3. 派发任务并实时归属到匹配工作区：支持同会话默认续写、标题规范化、同目录写锁、卡死检测与超长落盘
      if (req.method === 'POST' && url.pathname === '/run') {
        const body = await readJsonBody(req);
        const task = typeof body.task === 'string' ? body.task.trim() : '';
        if (!task) {
          sendJson(res, 400, { ok: false, error: '缺少必填字段 task' });
          return;
        }
        const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? path.resolve(body.cwd.trim()) : undefined;
        const wait = body.wait !== false; // 默认同步等待；长任务可传 wait:false 立即拿 sessionId
        const cfg = getCfg();
        const timeoutMs =
          Number.isInteger(body.timeoutMs) && body.timeoutMs > 0 ? body.timeoutMs : cfg.defaultTimeoutSec * 1000;
        const stallTimeoutSec = parseStallTimeoutSec(body.stallTimeoutSec, cfg.defaultStallTimeoutSec);
        const pendingInputNotifySec = parsePendingInputNotifySec(
          body.pendingInputNotifySec,
          cfg.pendingInputNotifySec,
        );
        const inlineSummaryLimit =
          Number.isInteger(body.inlineSummaryLimit) && body.inlineSummaryLimit > 0
            ? body.inlineSummaryLimit
            : cfg.inlineSummaryLimit;
        const accessModeResolved = resolveAccessMode(body.accessMode, cfg.defaultAccessMode);
        const accessMode = accessModeResolved.mode;
        // 单次请求未显式传 autoCreateWorkspace 时采用 UI 配置默认值
        const autoCreateWorkspace =
          typeof body.autoCreateWorkspace === 'boolean' ? body.autoCreateWorkspace : cfg.autoCreateWorkspace;
        const forceNewSession = body.forceNewSession === true;
        const rawConvId = typeof body.sourceConversationId === 'string' ? body.sourceConversationId.trim() : '';
        const sourceConversationId = isValidConversationId(rawConvId) ? rawConvId : '';
        const sourceHostResolved = resolveSourceHost(body.sourceHost);
        const extraWarnings = [];
        if (accessModeResolved.warning) extraWarnings.push(accessModeResolved.warning);
        if (sourceHostResolved.warning) extraWarnings.push(sourceHostResolved.warning);
        if (!sourceConversationId) {
          extraWarnings.push(
            `未传入有效 sourceConversationId（老会话兼容降级）：本次标题已降级为「<标题> ${sourceHostResolved.host}:unknown」（无标题时仅「${sourceHostResolved.host}:unknown」），且不启用同会话自动续写；下次调用请传入当前来源会话 ID（Conversation ID）。`,
          );
        }
        const finalTitle = formatSourceTitle(body.title, sourceConversationId, sourceHostResolved.host);
        // 显式固定外包会话的 agentPreset，杜绝随桌面端日常切换 preset 漂移
        const requestedPreset =
          typeof body.agentPreset === 'string' && body.agentPreset.trim()
            ? body.agentPreset.trim()
            : cfg.defaultAgentPreset;

        const t0 = Date.now();
        const workspace = await resolveWorkspaceForCwd(ctx, cwd, autoCreateWorkspace);
        const effectiveCwd = workspace?.path ?? cwd;
        const cwdKey = normalizeCwdKey(effectiveCwd);

        // 同目录并发硬写锁：write 严格互斥，read-only 允许共享并发并提示活跃写任务
        const holder = findActiveWriteLock(sessionTrackers, pendingWriteCwds, cwdKey);
        if (holder) {
          if (accessMode === 'write') {
            sendWriteLockConflict(res, effectiveCwd || cwd || 'unknown', holder, versionInfo);
            return;
          }
          extraWarnings.push(
            `同目录当前存在活跃写任务 ${holder.sessionId}${holder.title ? `「${holder.title}」` : ''}，` +
              `本次 read-only 只读排查读取到的文件内容可能正处于变更中。`,
          );
        }

        // 在异步创建/复用会话前同步占位写锁，消除同毫秒双请求竞态窗口
        if (accessMode === 'write' && cwdKey) {
          pendingWriteCwds.set(cwdKey, { startedAt: t0, cwd: effectiveCwd, title: finalTitle });
        }

        let tracker;
        try {
          let sessionId = null;
          let effectivePreset = requestedPreset;
          let agent = null;
          let reusedSession = false;
          let sessionTitle = finalTitle;

          // 默认优先原地续写同一来源会话在同目录下最近的空闲 DSH 会话，避免反复开新会话丢失上下文
          if (sourceConversationId && !forceNewSession) {
            const candidates = findConvSessions(ctx, sessionTrackers, sourceConversationId, cwdKey);
            const { candidate: idleCandidate, reason: skipReason } = pickReusableCandidate(candidates, cfg);
            if (skipReason && skipReason !== 'autoReuseSession=false') extraWarnings.push(`会话复用策略：${skipReason}`);
            if (idleCandidate) {
              try {
                let candidateAgent = ctx.agents.get(idleCandidate.sessionId);
                if (!candidateAgent) {
                  const resolved = await ctx.sessionController.resolveAgent(idleCandidate.sessionId);
                  if (!resolved || !('error' in resolved)) {
                    candidateAgent = resolved?.agent ?? resolved;
                  }
                }
                if (candidateAgent && candidateAgent.status !== 'running') {
                  sessionId = idleCandidate.sessionId;
                  agent = candidateAgent;
                  reusedSession = true;
                  effectivePreset = candidateAgent.session?.header?.agentPreset ?? requestedPreset;
                  sessionTitle = readSessionTitle(candidateAgent.session).title || idleCandidate.title || finalTitle;
                }
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                extraWarnings.push(`尝试续写原关联会话 ${idleCandidate.sessionId} 失败（${msg}），已自动新建会话。`);
              }
            }
          }

          if (!reusedSession) {
            const created = await ctx.sessionController.create({
              ...(workspace ? { workspaceId: workspace.id } : cwd ? { cwd } : {}),
              agentPreset: requestedPreset,
            });
            sessionId = created.sessionId;
            effectivePreset = created.agentPreset ?? requestedPreset;

            agent = ctx.agents.get(sessionId);
            if (!agent) {
              const resolved = await ctx.sessionController.resolveAgent(sessionId);
              agent = resolved?.agent ?? resolved;
            }
            if (!agent) {
              throw new Error(`无法解析已创建会话的 Agent 实例: ${sessionId}`);
            }

            if (finalTitle) {
              try {
                await ctx.sessionController.rename({ sessionId, title: finalTitle });
              } catch {
                // 标题设置失败不影响执行
              }
            }
            sessionTitle = finalTitle;
          }

          // 复用会话时只应用单次显式传参；新建会话才套用 UI 配置的默认模型/推理强度
          const modelWarning = await applyModelOverride(agent, body, { applyDefaults: !reusedSession });
          if (modelWarning) extraWarnings.push(modelWarning);

          const readOnlyBaseline = accessMode === 'read-only' ? await captureReadOnlyBaseline(effectiveCwd) : null;
          const startSeq = agent.session?.seq ?? 0;
          const ac = new AbortController();
          await ctx.sessionController.prompt(
            {
              sessionId,
              requestId: crypto.randomUUID(),
              mode: 'queue',
              clientTimeZone: cfg.clientTimeZone,
              content: [{ type: 'text', text: withAccessProtocol(task, accessMode) }],
            },
            ac.signal,
          );

          if (sourceConversationId) {
            recordConvSessionMapping({
              sourceConversationId,
              sessionId,
              cwd: effectiveCwd,
              title: sessionTitle,
              workspaceTitle: workspace?.title || null,
              sourceHost: sourceHostResolved.host,
              maxEntries: cfg.maxConvMapEntries,
            });
          }

          tracker = startTurnTracker(sessionTrackers, {
            ctx,
            readModelCatalog,
            sessionId,
            agent,
            workspace,
            cwd: effectiveCwd,
            title: sessionTitle,
            sourceConversationId: sourceConversationId || null,
            reusedSession,
            agentPreset: effectivePreset,
            accessMode,
            stallTimeoutSec,
            pendingInputNotifySec,
            readOnlyBaseline,
            hadConcurrentWrite: Boolean(holder),
            inlineSummaryLimit,
            reportDir: resolveReportDir(cfg.reportDir),
            fileNameTemplate: cfg.reportFileNameTemplate,
            groupByWorkspace: cfg.reportGroupByWorkspace,
            headLimit: cfg.offloadHeadChars,
            tailLimit: cfg.offloadTailChars,
            maxReportFiles: cfg.maxReportFiles,
            extraWarnings,
            fallback: cfg,
            clientTimeZone: cfg.clientTimeZone,
            startSeq,
            startedAt: t0,
            logger,
          });
        } finally {
          if (accessMode === 'write' && cwdKey) {
            pendingWriteCwds.delete(cwdKey);
          }
        }

        // 异步非阻塞模式：立即返回 RUNNING + sessionId，调用方后续用 GET /status 轮询收结果
        if (!wait) {
          sendJson(res, 200, buildRunningSnapshot(tracker, logger, 'RUNNING'));
          return;
        }

        // 同步模式：等待本轮完成、卡死熔断或总超时（均不强杀 DSH 会话，保留后台跟踪）
        let timer;
        let outcome = 'done';
        const stallWaiter = createStallWaiter(tracker);
        try {
          outcome = await Promise.race([
            tracker.donePromise.then(() => 'done'),
            stallWaiter.promise,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve('timeout'), timeoutMs);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
          stallWaiter.cleanup();
        }

        if (outcome === 'waiting_input' && tracker.state === 'RUNNING') {
          sendJson(res, 200, buildRunningSnapshot(tracker, logger, 'WAITING_INPUT'));
          return;
        }
        if (outcome === 'stalled' && tracker.state === 'RUNNING') {
          sendJson(res, 200, buildRunningSnapshot(tracker, logger, 'STALLED'));
          return;
        }
        if (outcome === 'timeout' && tracker.state === 'RUNNING') {
          sendJson(res, 200, buildRunningSnapshot(tracker, logger, 'TIMEOUT'));
          return;
        }
        sendJson(res, 200, tracker.finalPayload);
        return;
      }

      // 4. 在同一会话中原地续聊（支持 wait:false 非阻塞、冷恢复、同目录写锁与卡死检测）
      if (req.method === 'POST' && url.pathname === '/resume') {
        const body = await readJsonBody(req);
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        const message = typeof body.message === 'string' ? body.message.trim() : '';
        if (!sessionId || !message) {
          sendJson(res, 400, { ok: false, error: '缺少必填字段 sessionId 或 message' });
          return;
        }
        const wait = body.wait !== false;
        const cfg = getCfg();
        const timeoutMs =
          Number.isInteger(body.timeoutMs) && body.timeoutMs > 0 ? body.timeoutMs : cfg.defaultTimeoutSec * 1000;
        const prevTracker = sessionTrackers.get(sessionId);
        const stallTimeoutSec = parseStallTimeoutSec(
          body.stallTimeoutSec,
          prevTracker?.stallTimeoutSec ?? cfg.defaultStallTimeoutSec,
        );
        const pendingInputNotifySec = parsePendingInputNotifySec(
          body.pendingInputNotifySec,
          prevTracker?.pendingInputNotifySec ?? cfg.pendingInputNotifySec,
        );
        const inlineSummaryLimit =
          Number.isInteger(body.inlineSummaryLimit) && body.inlineSummaryLimit > 0
            ? body.inlineSummaryLimit
            : prevTracker?.inlineSummaryLimit ?? cfg.inlineSummaryLimit;
        // 续聊访问模式优先级：单次显式传参 > 该会话上一轮模式 > UI 配置默认值
        const accessModeResolved = resolveAccessMode(
          body.accessMode,
          prevTracker?.accessMode ?? cfg.defaultAccessMode,
        );
        const accessMode = accessModeResolved.mode;
        const t0 = Date.now();

        let agent = ctx.agents.get(sessionId);
        if (!agent) {
          const resolved = await ctx.sessionController.resolveAgent(sessionId);
          if (resolved && 'error' in resolved) {
            throw new Error(resolved.error?.message || `无法恢复会话 ${sessionId}`);
          }
          agent = resolved?.agent ?? resolved;
        }
        if (!agent) {
          throw new Error(`未找到或无法恢复会话: ${sessionId}`);
        }

        const effectiveCwd = body.cwd ? path.resolve(body.cwd) : agent.session?.header?.cwd;
        const workspace = await resolveWorkspaceForCwd(ctx, effectiveCwd, false);
        const resolvedCwd = workspace?.path ?? effectiveCwd;
        const cwdKey = normalizeCwdKey(resolvedCwd);

        // 校验是否与其他会话发生同目录写锁冲突（排除当前会话自身）
        let concurrencyWarning = null;
        const holder = findActiveWriteLock(sessionTrackers, pendingWriteCwds, cwdKey, sessionId);
        if (holder) {
          if (accessMode === 'write') {
            sendWriteLockConflict(res, resolvedCwd || 'unknown', holder, versionInfo);
            return;
          }
          concurrencyWarning =
            `同目录当前存在活跃写任务 ${holder.sessionId}${holder.title ? `「${holder.title}」` : ''}，` +
            `本次 read-only 续聊读取到的文件内容可能正处于变更中。`;
        }

        const existingTitle = prevTracker?.title || readSessionTitle(agent.session).title || null;
        const parsedTitle = parseTitleSourceTag(existingTitle);
        // 标题可能来自新格式（标签在末尾）或旧格式（标签在开头），两种都能反推出会话 ID 与来源标识
        const inferredHost = parsedTitle?.host ?? null;
        const inferredConvId =
          prevTracker?.sourceConversationId ||
          (isValidConversationId(body.sourceConversationId) ? body.sourceConversationId.trim() : null) ||
          (parsedTitle && isValidConversationId(parsedTitle.convId) ? parsedTitle.convId : null);
        if (accessMode === 'write' && cwdKey) {
          pendingWriteCwds.set(cwdKey, {
            startedAt: t0,
            cwd: resolvedCwd,
            title: existingTitle,
            sessionId,
            excludeSessionId: sessionId,
          });
        }

        let tracker;
        try {
          // 续聊默认沿用该会话当前模型，仅单次显式传参才覆写
          const modelWarning = await applyModelOverride(agent, body, { applyDefaults: false });
          const resumeWarnings = [concurrencyWarning, accessModeResolved.warning, modelWarning].filter(Boolean);

          const readOnlyBaseline = accessMode === 'read-only' ? await captureReadOnlyBaseline(resolvedCwd) : null;
          const startSeq = agent.session?.seq ?? 0;
          const ac = new AbortController();
          await ctx.sessionController.prompt(
            {
              sessionId,
              requestId: crypto.randomUUID(),
              mode: 'queue',
              clientTimeZone: cfg.clientTimeZone,
              content: [{ type: 'text', text: withAccessProtocol(message, accessMode) }],
            },
            ac.signal,
          );

          if (inferredConvId) {
            recordConvSessionMapping({
              sourceConversationId: inferredConvId,
              sessionId,
              cwd: resolvedCwd,
              title: existingTitle,
              workspaceTitle: workspace?.title || null,
              sourceHost: inferredHost,
              maxEntries: cfg.maxConvMapEntries,
            });
          }

          tracker = startTurnTracker(sessionTrackers, {
            ctx,
            readModelCatalog,
            sessionId,
            agent,
            workspace,
            cwd: resolvedCwd,
            title: existingTitle,
            sourceConversationId: inferredConvId,
            reusedSession: true,
            agentPreset: agent.session?.header?.agentPreset ?? null,
            accessMode,
            stallTimeoutSec,
            pendingInputNotifySec,
            readOnlyBaseline,
            hadConcurrentWrite: Boolean(holder),
            inlineSummaryLimit,
            reportDir: resolveReportDir(cfg.reportDir),
            fileNameTemplate: cfg.reportFileNameTemplate,
            groupByWorkspace: cfg.reportGroupByWorkspace,
            headLimit: cfg.offloadHeadChars,
            tailLimit: cfg.offloadTailChars,
            maxReportFiles: cfg.maxReportFiles,
            extraWarnings: resumeWarnings,
            fallback: cfg,
            clientTimeZone: cfg.clientTimeZone,
            startSeq,
            startedAt: t0,
            logger,
          });
        } finally {
          if (accessMode === 'write' && cwdKey) {
            pendingWriteCwds.delete(cwdKey);
          }
        }

        if (!wait) {
          sendJson(res, 200, buildRunningSnapshot(tracker, logger, 'RUNNING'));
          return;
        }

        let timer;
        let outcome = 'done';
        const stallWaiter = createStallWaiter(tracker);
        try {
          outcome = await Promise.race([
            tracker.donePromise.then(() => 'done'),
            stallWaiter.promise,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve('timeout'), timeoutMs);
            }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
          stallWaiter.cleanup();
        }

        if (outcome === 'waiting_input' && tracker.state === 'RUNNING') {
          sendJson(res, 200, buildRunningSnapshot(tracker, logger, 'WAITING_INPUT'));
          return;
        }
        if (outcome === 'stalled' && tracker.state === 'RUNNING') {
          sendJson(res, 200, buildRunningSnapshot(tracker, logger, 'STALLED'));
          return;
        }
        if (outcome === 'timeout' && tracker.state === 'RUNNING') {
          sendJson(res, 200, buildRunningSnapshot(tracker, logger, 'TIMEOUT'));
          return;
        }
        sendJson(res, 200, tracker.finalPayload);
        return;
      }

      // 5. 取消运行中的指定会话轮次
      if (req.method === 'POST' && url.pathname === '/cancel') {
        const body = await readJsonBody(req);
        const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
        if (!sessionId) {
          sendJson(res, 400, { ok: false, error: '缺少必填字段 sessionId' });
          return;
        }
        const tracker = sessionTrackers.get(sessionId);
        if (tracker) tracker.cancelRequested = true;
        const result = ctx.sessionController.cancel({ sessionId });
        sendJson(res, 200, {
          ok: true,
          sessionId,
          result,
          ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
        });
        return;
      }

      sendJson(res, 404, { ok: false, error: `未知路由: ${req.method} ${url.pathname}` });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger?.warn?.(`dsh-live-bridge 请求失败 [${url.pathname}]: ${msg}`);
      sendJson(res, 500, {
        ok: false,
        error: msg,
        ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
      });
    }
  });

  let closed = false;
  let retryTimer = null;
  let listenAttempts = 0;
  let usedEphemeralFallback = false;

  server.on('listening', () => {
    const addr = server.address();
    if (addr && typeof addr === 'object' && Number.isInteger(addr.port) && addr.port > 0) {
      activePort = addr.port;
    }
    writeRuntimeFile({
      host,
      port: activePort,
      preferredPort,
      url: `http://${host}:${activePort}`,
      pid: process.pid,
      version: BRIDGE_VERSION,
      startedAt: new Date().toISOString(),
    });
    const cfg = getCfg();
    logger?.info?.(
      `dsh-live-bridge v${BRIDGE_VERSION} 已就绪: http://${host}:${activePort} (仅限本机, defaultPreset=${cfg.defaultAgentPreset}, defaultReasoningEffort=${cfg.defaultReasoningEffort ?? 'inherit'}, pendingInputNotify=${cfg.pendingInputNotifySec}s, stallTimeout=${cfg.defaultStallTimeoutSec}s, inlineLimit=${cfg.inlineSummaryLimit}, dsh=${getDshVersionStatus().dshVersion || 'unknown'})`,
    );
  });

  // 支持 HMR 热重载短暂占用重试，若首选端口仍被其他进程占用则自动漂移至系统分配的空闲端口
  const tryListen = (targetPort = preferredPort) => {
    if (closed) return;
    if (targetPort !== 0) listenAttempts += 1;
    server.listen(targetPort, host);
  };

  server.on('error', (err) => {
    if (!closed && err?.code === 'EADDRINUSE') {
      if (listenAttempts < 5) {
        logger?.warn?.(`dsh-live-bridge 端口 ${host}:${preferredPort} 暂被占用（HMR 重载常见），250ms 后重试 (${listenAttempts}/5)...`);
        retryTimer = setTimeout(() => tryListen(preferredPort), 250);
        return;
      }
      if (!usedEphemeralFallback) {
        usedEphemeralFallback = true;
        logger?.warn?.(`dsh-live-bridge 首选端口 ${host}:${preferredPort} 持续被占用，自动回退至系统分配的空闲端口`);
        tryListen(0);
        return;
      }
    }
    logger?.warn?.(`dsh-live-bridge HTTP 服务监听失败 (${host}:${activePort}): ${err.message}`);
  });

  tryListen(preferredPort);

  // 随 Cordis 插件卸载/HMR 异步等待端口完全释放，防止热重载 EADDRINUSE 竞态
  ctx.effect(
    () => async () => {
      closed = true;
      if (retryTimer) clearTimeout(retryTimer);
      for (const tr of sessionTrackers.values()) {
        if (tr.heartbeatTimer) {
          clearInterval(tr.heartbeatTimer);
          tr.heartbeatTimer = null;
        }
        tr.stallWaiters?.clear?.();
      }
      sessionTrackers.clear();
      pendingWriteCwds.clear();
      clearRuntimeFile(process.pid, activePort);
      await new Promise((resolve) => {
        try {
          if (server.listening) {
            // 主动关闭残留 keep-alive 连接，防止 HMR 重载时端口释放阻塞导致新实例 EADDRINUSE
            server.close(() => resolve());
            server.closeAllConnections?.();
          } else {
            resolve();
          }
        } catch {
          resolve();
        }
      });
    },
    'dsh-live-bridge.http-server',
  );
}

/** 从 turn/end 的结束原因里取出完整失败对象（DSH 的 error 恒为结构化 LlmFailure），供分类器使用 */
function readEndReasonFailure(endReason) {
  if (!endReason || endReason.kind !== 'error') return null;
  return endReason.error ?? null;
}

/** 把生效配置裁剪成本轮次的兜底快照；null/缺字段一律归一为空串，未配置时安全降级为「未启用」而不抛错 */
function normalizeFallbackConfig(cfg) {
  const provider = typeof cfg?.fallbackProvider === 'string' ? cfg.fallbackProvider.trim() : '';
  const model = typeof cfg?.fallbackModel === 'string' ? cfg.fallbackModel.trim() : '';
  const effort = typeof cfg?.fallbackReasoningEffort === 'string' ? cfg.fallbackReasoningEffort.trim() : '';
  return {
    enabled: cfg?.fallbackEnabled === true && Boolean(provider) && Boolean(model),
    provider,
    model,
    reasoningEffort: effort || null,
  };
}

/**
 * 应急兜底错误分类器：把 DSH 的失败对象归到「可降级 / 不可降级」两类。
 *
 * 判定顺序与依据：
 * 1) 优先读结构化字段 error.code 与 error.status（DSH 的 LlmFailure 恒为结构化对象，
 *    非 LLM 错误也会被压平成 { message, code }），这样不受供应商错误文案措辞影响；
 * 2) 正则只对 error.message 做文案兜底，用于 code 缺失或新供应商未归类的情况；
 * 3) 先判「不可降级」再判「可降级」，避免两套正则互相误命中（例如取消文案里夹带上游错误）；
 * 4) 不降级分类必须明确命中才返回，其余一律视为未分类、不降级——宁可少降也不误降。
 *
 * @param {unknown} failure LlmFailure 对象、Error 实例或纯字符串文案
 * @returns {{fallbackable: boolean, category: string, label: string}} 分类结果（label 为中文标签）
 */
function classifyModelFailure(failure) {
  const message =
    failure && typeof failure === 'object' && 'message' in failure
      ? String(failure.message ?? '')
      : typeof failure === 'string'
        ? failure
        : failure === null || failure === undefined
          ? ''
          : String(failure);
  const rawCode = failure && typeof failure === 'object' ? failure.code : undefined;
  const code = typeof rawCode === 'string' ? rawCode.trim().toUpperCase() : '';
  const rawStatus = failure && typeof failure === 'object' ? failure.status : undefined;
  const status = Number.isInteger(rawStatus) ? rawStatus : null;
  const has = (re) => re.test(message);
  const nonFallback = (category, label) => ({ fallbackable: false, category, label });
  const fallbackTo = (category, label) => ({ fallbackable: true, category, label });

  // ---- 第一段：明确不降级（重试也不会成功，或语义上必须原样返回） ----
  if (code === 'ABORTED' || has(/abort|cancel|取消|中止/i)) {
    return nonFallback('cancelled', '用户取消');
  }
  if (
    code === 'CONTEXT_WINDOW_EXCEEDED' ||
    has(/context\s*(length|window)|上下文(超长|长度)|too long for (this|the) model|maximum context/i)
  ) {
    return nonFallback('context_overflow', '上下文超长');
  }
  if (code === 'CONTENT_REFUSED' || has(/content[\s_-]*(policy|filter)|safety|安全策略|拒绝生成/i)) {
    return nonFallback('content_refused', '内容安全拒绝');
  }
  if (code === 'TOOL_ACTIVATION_FAILED' || has(/tool (not found|failed)|工具(执行)?失败|工具未注册/i)) {
    return nonFallback('tool_failure', '工具执行失败');
  }
  // 响应为空/畸形/流被关闭：换模型多半无济于事，且容易被误判为网络问题
  if (code === 'EMPTY_RESPONSE' || code === 'MALFORMED_RESPONSE' || code === 'STREAM_CLOSED') {
    return nonFallback('unknown', '未分类错误');
  }

  // ---- 第二段：可降级（结构化 code 优先于 HTTP 状态：供应商常用 429 携带 QUOTA 语义） ----
  if (code === 'QUOTA' || code === 'ACCOUNT_QUOTA') return fallbackTo('quota', '额度不足');
  if (code === 'RATE_LIMIT') return fallbackTo('rate_limit', '限流');
  if (status === 429 || has(/\b429\b|rate[\s_-]?limit|too many requests|request rate|限流|请求过多/i)) {
    return fallbackTo('rate_limit', '限流');
  }
  if (
    status === 402 ||
    has(/insufficient[\s_-]?(quota|balance|credits?)|quota|billing|credits?[\s_-]exhausted|out of credits|额度|用量上限|余额不足|欠费|token plan/i)
  ) {
    return fallbackTo('quota', '额度不足');
  }
  if (
    code === 'AUTH' ||
    code === 'INVALID_CREDENTIAL' ||
    code === 'MISSING_CREDENTIAL' ||
    code === 'ACCOUNT_SIGN_IN_REQUIRED' ||
    code === 'ACCOUNT_TOKEN_INVALID' ||
    status === 401 ||
    status === 403 ||
    has(/invalid api key|unauthorized|api key|鉴权|密钥(失效|过期)|凭证(失效|无效)|permission denied/i)
  ) {
    // 本地文件/目录权限问题不是模型鉴权失效，绝不视为可降级
    if (has(/文件|路径|\bfile\b|\bfolder\b|目录权限/i)) return nonFallback('unknown', '未分类错误');
    return fallbackTo('auth', '凭证或鉴权失效');
  }
  if (
    code === 'SERVER' ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504 ||
    status === 529 ||
    has(/overloaded|service unavailable|server error|内部错误|模型繁忙|过载/i)
  ) {
    return fallbackTo('overloaded', '服务过载');
  }
  if (
    code === 'TRANSPORT' ||
    code === 'TIMEOUT' ||
    has(/ECONNRESET|ETIMEDOUT|ENOTFOUND|ECONNREFUSED|socket hang up|fetch failed|network|连接超时|上游无响应|网络/i)
  ) {
    return fallbackTo('network', '网络或上游异常');
  }
  if (
    code === 'MODEL_UNSUPPORTED' ||
    code === 'UNKNOWN_MODEL' ||
    code === 'NO_ADAPTER' ||
    has(/model[\s_-]*(not[\s_-]found|unavailable|unsupported)|模型(不存在|已下线|不可用|不支持)|渠道不可用/i)
  ) {
    return fallbackTo('model_unavailable', '模型不可用');
  }

  return nonFallback('unknown', '未分类错误');
}

export default { name, inject, apply };
