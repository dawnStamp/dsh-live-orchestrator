/**
 * DSH 无界面 SDK 执行引擎（基于官方 `dsh --profile sdk-preset` JSON-RPC 2.0 stdio，零第三方依赖）
 *
 * 作用：当本机 DSH 桌面端确认离线且用户启用无界面模式时，按需启动单个 `sdk-preset` 子进程执行任务，
 * 完整对齐桌面 Bridge 的核心契约（写锁、工作区基线审计、超长报告落盘、原生提问 dsh_answer、
 * 同会话应急兜底重试 1 次、单写者租约保护与桌面端待交接登记）。
 *
 * 安全红线：
 * - 通过 lib/sdk-patch-projector.js 仅投影非 UI / 非密钥配置声明，绝不复制密钥或修改全局/桌面配置；
 * - 收到 approval/request 时无用户交互窗口绝不自动放行（显式拒绝并记录警告）；
 * - 严格单写者租约管理，进程空闲超时或 MCP 退出时优雅 shutdown 释放会话锁。
 */

import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { withAccessProtocol } from '../lib/access-protocol.js';
import {
  DEFAULT_CONFIG,
  resolveEffectiveConfig,
  resolveEffectiveStreamHeartbeatSec,
} from '../lib/config-store.js';
import {
  compareSemver,
  describeTurnEndReason,
  extractTurnResult,
  MIN_DSH_VERSION,
  parseMcpServersFromPatchYaml,
  scanFilesystemSkills,
} from '../lib/dsh-adapter.js';
import { sendJson, verifyToken } from '../lib/http-routes.js';
import { STREAM_HEARTBEAT_PREFIX } from '../lib/sdk-stream-heartbeat-plugin.js';
import {
  acquireSdkLease,
  enqueueHeadlessHandoff,
  findActiveSdkLease,
  releaseSdkLease,
} from '../lib/headless-handoff.js';
import {
  canonicalizeCwdForWorkspace,
  filterStoredWorkspacesByCwd,
  matchStoredWorkspaceForCwd,
  readOfflineSessionFromDisk,
  readStoredWorkspaces,
} from '../lib/headless-storage.js';
import { offloadLongSummary } from '../lib/report-store.js';
import { resolveReportDir } from '../lib/report-naming.js';
import {
  buildSdkLaunchPatch,
  discoverProjectableBackendPlugins,
  readDesktopDefaultModelFromPatch,
  readDesktopPatchText,
  writeTempLaunchPatch,
} from '../lib/sdk-patch-projector.js';
import {
  findConvSessions,
  formatSourceTitle,
  isValidConversationId,
  normalizeCwdKey,
  parseStallTimeoutSec,
  pickReusableCandidate,
  recordConvSessionMapping,
  resolveAccessMode,
} from '../lib/session-manager.js';
import { generateTaskId, normalizeIdempotencyKey, TASK_IDEMPOTENCY_TTL_MS } from '../lib/task-service.js';
import {
  classifyModelFailure,
  detectResultStatus,
  FALLBACK_RETRY_PROMPT,
  normalizeFallbackConfig,
  readEndReasonFailure,
} from '../lib/turn-executor.js';
import {
  captureWorkspaceBaseline,
  classifyWorkspaceChanges,
  collectTurnDiffStat,
  markDiffStatUnclassified,
} from '../lib/workspace-baseline.js';
import { DSH_HOME_PATH, HEADLESS_RUNTIME_FILE_PATH } from './shared.mjs';

/** 官方 sdk-preset 最低支持版本（与插件全局 MIN_DSH_VERSION 统一） */
export const MIN_SDK_PRESET_DSH_VERSION = MIN_DSH_VERSION;

/**
 * 查找本机可用的 `dsh` CLI 路径。
 * 优先级：环境变量 DSH_CLI_PATH > 系统 PATH > 常见桌面端内置 CLI 安装路径。
 */
export function findDshCliPath() {
  const explicit = (process.env.DSH_CLI_PATH || '').trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const whichCmd = process.platform === 'win32' ? 'where.exe' : 'which';
  try {
    const res = spawnSync(whichCmd, ['dsh'], { encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (res.status === 0 && res.stdout) {
      const lines = res.stdout
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      // Windows 优先选 .cmd 包装脚本，避免直接 spawn 无扩展名 sh 脚本失败
      const preferred =
        process.platform === 'win32'
          ? lines.find((l) => /\.(cmd|bat|exe)$/i.test(l)) || lines[0]
          : lines[0];
      if (preferred && fs.existsSync(preferred)) return preferred;
    }
  } catch {
    // 忽略 PATH 探测异常，继续检查默认安装目录
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
    );
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh',
      path.join(os.homedir(), 'Applications', 'DeepSeek Harness.app', 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh'),
    );
  } else {
    candidates.push('/usr/local/bin/dsh', path.join(os.homedir(), '.local', 'bin', 'dsh'));
  }

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** 查找本机 DSH 桌面端可执行文件（供备选 `desktop-silent` 模式使用） */
export function findDesktopExecutablePath() {
  const explicit = (process.env.DSH_DESKTOP_PATH || '').trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  const candidates = [];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(path.join(localAppData, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe'));
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness');
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

/** 备选方案：按需静默拉起本机 DSH 桌面端（脱离当前进程组，不阻塞 stdio） */
export function launchDesktopSilent() {
  const exePath = findDesktopExecutablePath();
  if (!exePath) {
    return { ok: false, error: '未在本机找到 DeepSeek Harness 桌面端可执行文件（可通过 DSH_DESKTOP_PATH 指定）' };
  }
  try {
    const child = spawn(exePath, ['--hidden'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref();
    return { ok: true, exePath, pid: child.pid ?? null };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 探测本机 `dsh` CLI 版本号 */
export function detectDshCliVersion(cliPath) {
  if (!cliPath) return null;
  try {
    const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cliPath);
    const res = isWinBatch
      ? spawnSync('cmd.exe', ['/c', cliPath, '--version'], { encoding: 'utf8', timeout: 8000, windowsHide: true })
      : spawnSync(cliPath, ['--version'], { encoding: 'utf8', timeout: 8000, windowsHide: true });
    if (res.status !== 0) return null;
    const text = String(res.stdout || '').trim();
    const match = text.match(/v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

/**
 * 零依赖按换行分帧的 JSON-RPC 2.0 客户端（与 @deepseek-ai/dsh-sdk-protocol 对齐）。
 * 支持双向请求（client->server 与 server->client 审批/提问回调）和通知订阅。
 */
export class SdkJsonRpcClient {
  constructor({ input, output, onNotification = null, onServerRequest = null, onClose = null }) {
    this._input = input;
    this._output = output;
    this._onNotification = onNotification;
    this._onServerRequest = onServerRequest;
    this._onClose = onClose;
    this._nextId = 1;
    this._pending = new Map();
    this._closed = false;
    this._rl = readline.createInterface({ input: this._input, crlfDelay: Infinity });
    this._rl.on('line', (line) => this._handleLine(line));
    this._rl.on('close', () => this.close('transport closed'));
  }

  _writeFrame(frame) {
    if (this._closed || !this._output || this._output.destroyed) {
      throw new Error('SDK JSON-RPC 传输已关闭');
    }
    this._output.write(`${JSON.stringify(frame)}\n`);
  }

  _handleLine(rawLine) {
    const trimmed = rawLine.trim();
    if (!trimmed) return;
    let msg;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    const hasId = msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === 'string' && msg.method.length > 0;

    // 1. 仅 id：对客户端请求的响应
    if (hasId && !hasMethod) {
      const entry = this._pending.get(msg.id);
      if (!entry) return;
      this._pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error) {
        const err = new Error(msg.error.message || `JSON-RPC error ${msg.error.code}`);
        err.code = msg.error.code;
        err.data = msg.error.data;
        entry.reject(err);
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // 2. 同时有 id 与 method：服务端发向客户端的反向请求（approval/request、user-question/ask）
    if (hasId && hasMethod) {
      Promise.resolve()
        .then(() => {
          if (typeof this._onServerRequest !== 'function') {
            const err = new Error(`Method not found: ${msg.method}`);
            err.rpcCode = -32601;
            throw err;
          }
          return this._onServerRequest(msg.method, msg.params || {});
        })
        .then((result) => {
          if (!this._closed) {
            this._writeFrame({ jsonrpc: '2.0', id: msg.id, result: result ?? {} });
          }
        })
        .catch((err) => {
          if (!this._closed) {
            this._writeFrame({
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: Number.isInteger(err?.rpcCode) ? err.rpcCode : -32603,
                message: err instanceof Error ? err.message : String(err),
              },
            });
          }
        });
      return;
    }

    // 3. 仅 method：服务端推送通知（session.event / session.status / subagent.* 等）
    if (hasMethod && typeof this._onNotification === 'function') {
      try {
        this._onNotification(msg.method, msg.params || {});
      } catch {
        // 通知回调异常不破坏传输主循环
      }
    }
  }

  sendRequest(method, params = {}, timeoutMs = 30_000) {
    if (this._closed) return Promise.reject(new Error('SDK JSON-RPC 传输已关闭'));
    const id = this._nextId++;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this._pending.delete(id);
              const err = new Error(`SDK RPC ${method} 超时（>${Math.round(timeoutMs / 1000)}s）`);
              err.name = 'AbortError';
              reject(err);
            }, timeoutMs)
          : null;
      this._pending.set(id, { resolve, reject, timer });
      try {
        this._writeFrame({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this._pending.delete(id);
        if (timer) clearTimeout(timer);
        reject(err);
      }
    });
  }

  close(reason = 'closed') {
    if (this._closed) return;
    this._closed = true;
    try {
      this._rl.close();
    } catch {}
    for (const entry of this._pending.values()) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(new Error(`SDK 传输中断: ${reason}`));
    }
    this._pending.clear();
    if (typeof this._onClose === 'function') {
      try {
        this._onClose(reason);
      } catch {}
    }
  }
}

/** 根据配置与桌面默认模型解析无界面模式实际使用的 provider / model / reasoningEffort */
export function resolveHeadlessModelSelection({
  explicitProvider,
  explicitModel,
  explicitEffort,
  cfg,
  desktopPatchText,
}) {
  const desktopDefault = readDesktopDefaultModelFromPatch(desktopPatchText);
  const provider =
    (typeof explicitProvider === 'string' && explicitProvider.trim()) ||
    (typeof cfg?.defaultProvider === 'string' && cfg.defaultProvider.trim()) ||
    desktopDefault?.provider ||
    'deepseek-official';
  const model =
    (typeof explicitModel === 'string' && explicitModel.trim()) ||
    (typeof cfg?.defaultModel === 'string' && cfg.defaultModel.trim()) ||
    desktopDefault?.model ||
    'deepseek-flash';
  const reasoningEffort =
    (typeof explicitEffort === 'string' && explicitEffort.trim()) ||
    (typeof cfg?.defaultReasoningEffort === 'string' && cfg.defaultReasoningEffort.trim()) ||
    desktopDefault?.reasoningEffort ||
    null;
  return { provider, model, reasoningEffort };
}

/**
 * 离线只读发现本机 DSH 已配置的 MCP 服务清单（仅提取非敏感元信息 name / transport，不触碰凭据与环境变量）。
 */
export function discoverOfflineMcpServers(dshHome = DSH_HOME_PATH) {
  const byName = new Map();
  const disabledIds = new Set();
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
      // 忽略单份配置读取异常，继续处理其余来源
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
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** 构造默认子进程启动器（供生产运行，单测可注入 mock spawner） */
function defaultSpawnSdkProcess({ cliPath, patchPath, dshHome, permissionMode }) {
  const env = {
    ...process.env,
    DSH_HOME: dshHome,
    ...(permissionMode ? { DSH_PERMISSION_MODE: permissionMode } : {}),
  };
  const args = ['--profile', 'sdk-preset'];
  if (patchPath) args.push('--patch', patchPath);
  const isWinBatch = process.platform === 'win32' && /\.(cmd|bat)$/i.test(cliPath);
  const child = isWinBatch
    ? spawn('cmd.exe', ['/c', cliPath, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    : spawn(cliPath, args, { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  return child;
}

/**
 * 创建无界面 SDK 执行器实例（归属于 MCP 进程，全局至多维护 1 个常驻 sdk-preset 子进程）。
 */
export function createSdkHeadlessRunner({
  dshHome = DSH_HOME_PATH,
  findCli = findDshCliPath,
  detectVersion = detectDshCliVersion,
  spawnProcess = defaultSpawnSdkProcess,
  readDesktopPatch = () => readDesktopPatchText(dshHome),
  discoverBackendPlugins = () => discoverProjectableBackendPlugins(dshHome),
  readConfig = () => resolveEffectiveConfig({}).config,
  now = () => Date.now(),
  heartbeatCheckIntervalMs = null,
  logger = null,
} = {}) {
  let runtime = null; // { key, child, client, patchPath, pid, preset, provider, model, reasoningEffort, initialized, stderrTail, idleTimer }
  let statusServer = null; // { server, port, url, token, runtimeFile }
  const trackers = new Map(); // sessionId -> tracker
  const tasksById = new Map(); // taskId -> record
  const idempotencyMap = new Map(); // key -> { taskId, sessionId, fingerprint, createdAt }
  const pendingQuestions = new Map(); // sessionId -> { requestId, questions, expiresAt, resolve, reject, timer }

  function resolveHeadlessRuntimeFile() {
    if (dshHome !== DSH_HOME_PATH) {
      return path.join(dshHome, '.live-bridge-headless-runtime.json');
    }
    return HEADLESS_RUNTIME_FILE_PATH;
  }

  function ensureHeadlessBridgeToken() {
    const tokenPath =
      dshHome === DSH_HOME_PATH && process.env.DSH_LIVE_BRIDGE_TOKEN_FILE
        ? process.env.DSH_LIVE_BRIDGE_TOKEN_FILE
        : path.join(dshHome, '.live-bridge-token');
    try {
      if (fs.existsSync(tokenPath)) {
        const existing = fs.readFileSync(tokenPath, 'utf8').trim();
        if (existing.length >= 32) return existing;
      }
    } catch {}
    const token = crypto.randomBytes(32).toString('hex');
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true });
    fs.writeFileSync(tokenPath, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    return token;
  }

  function writeHeadlessRuntimeFile(filePath, payload) {
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const tmp = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
      try {
        fs.renameSync(tmp, filePath);
      } catch {
        fs.copyFileSync(tmp, filePath);
        try {
          fs.unlinkSync(tmp);
        } catch {}
      }
    } catch {}
  }

  function clearHeadlessRuntimeFile(filePath, expectedPid, expectedPort) {
    try {
      if (!filePath || !fs.existsSync(filePath)) return;
      const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '').trim();
      if (!raw) return;
      const data = JSON.parse(raw);
      if (Number(data?.pid) === expectedPid && Number(data?.port) === expectedPort) {
        fs.unlinkSync(filePath);
      }
    } catch {}
  }

  /** 按需启动仅监听 127.0.0.1:0 的只读 /status 微端点，供 wait.mjs 零 Token 后台长轮询 */
  async function ensureStatusServer() {
    if (statusServer) return statusServer;
    const token = ensureHeadlessBridgeToken();
    const runtimeFile = resolveHeadlessRuntimeFile();

    const server = http.createServer(async (req, res) => {
      if (!verifyToken(req.headers.authorization, token)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid bridge token' });
        return;
      }
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/status') {
        const sid = url.searchParams.get('sessionId') || '';
        const tid = url.searchParams.get('taskId') || '';
        const waitMsRaw = Number(url.searchParams.get('waitMs') || '0');
        const waitMs = Number.isFinite(waitMsRaw) && waitMsRaw > 0 ? Math.min(Math.round(waitMsRaw), 60_000) : 0;
        const afterInputId = url.searchParams.get('afterInputId') || null;
        try {
          const result = await queryStatus({ sessionId: sid, taskId: tid, waitMs, afterInputId });
          sendJson(res, result.notFound ? 404 : 200, result);
        } catch (err) {
          sendJson(res, 500, { ok: false, error: err instanceof Error ? err.message : String(err) });
        }
        return;
      }
      sendJson(res, 404, { ok: false, error: `未知路由: ${req.method} ${url.pathname}` });
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    server.unref?.();
    const addr = server.address();
    const port = addr && typeof addr === 'object' ? addr.port : 0;
    const url = `http://127.0.0.1:${port}`;
    writeHeadlessRuntimeFile(runtimeFile, {
      host: '127.0.0.1',
      port,
      url,
      pid: process.pid,
      backend: 'sdk-preset',
      startedAt: new Date().toISOString(),
    });
    statusServer = { server, port, url, token, runtimeFile };
    return statusServer;
  }

  async function stopStatusServer() {
    const current = statusServer;
    if (!current) return;
    statusServer = null;
    clearHeadlessRuntimeFile(current.runtimeFile, process.pid, current.port);
    await new Promise((resolve) => {
      try {
        if (current.server.listening) {
          current.server.close(() => resolve());
          current.server.closeAllConnections?.();
        } else {
          resolve();
        }
      } catch {
        resolve();
      }
    });
  }

  function clearIdleTimer() {
    if (runtime?.idleTimer) {
      clearTimeout(runtime.idleTimer);
      runtime.idleTimer = null;
    }
  }

  function hasRunningTask() {
    for (const tr of trackers.values()) {
      if (tr.state === 'RUNNING') return true;
    }
    return false;
  }

  function scheduleIdleShutdown() {
    clearIdleTimer();
    if (!runtime || hasRunningTask()) return;
    const cfg = readConfig();
    const idleMin = Number.isInteger(cfg?.headlessIdleMinutes) && cfg.headlessIdleMinutes > 0
      ? cfg.headlessIdleMinutes
      : DEFAULT_CONFIG.headlessIdleMinutes;
    runtime.idleTimer = setTimeout(() => {
      if (!hasRunningTask()) {
        void shutdownRuntime('idle-timeout');
      }
    }, idleMin * 60_000);
    runtime.idleTimer.unref?.();
  }

  function cleanupTempPatch(patchPath) {
    if (!patchPath) return;
    try {
      if (fs.existsSync(patchPath)) fs.unlinkSync(patchPath);
    } catch {}
  }

  /** 优雅关闭当前 SDK 子进程、释放只读状态端点与全部单写者租约 */
  async function shutdownRuntime(reason = 'shutdown') {
    const current = runtime;
    runtime = null;
    clearIdleTimer();

    if (reason !== 'fallback-switch' && reason !== 'switch-config') {
      await stopStatusServer();
    }

    if (!current) return;

    for (const [sid, q] of pendingQuestions.entries()) {
      if (q.timer) clearTimeout(q.timer);
      try {
        q.resolve(q.kind === 'approval' ? { outcome: 'cancelled' } : { cancelled: true });
      } catch {}
      pendingQuestions.delete(sid);
    }

    try {
      await current.client.sendRequest('shutdown', {}, 8_000);
    } catch {
      // shutdown 请求超时或传输已断时继续兜底结束进程
    }
    current.client.close(reason);

    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          current.child.kill?.();
        } catch {}
        done();
      }, 3_000);
      if (current.child.exitCode !== null || current.child.killed) {
        clearTimeout(timer);
        done();
        return;
      }
      current.child.once?.('exit', () => {
        clearTimeout(timer);
        done();
      });
    });

    cleanupTempPatch(current.patchPath);
    releaseSdkLease({ pid: process.pid, dshHome });
  }

  /** 将服务端推送通知归入对应会话 tracker */
  function handleNotification(method, params) {
    const sid = params?.sessionId;
    if (!sid) return;
    const tracker = trackers.get(sid);
    if (!tracker) return;

    const now = Date.now();
    tracker.lastActivityAt = now;
    tracker.stalled = false;

    if (method === 'session.event' && params.event) {
      tracker.events.push(params.event);
      if (Number.isFinite(params.event.seq)) {
        tracker.lastSeq = Math.max(tracker.lastSeq, params.event.seq);
      }
    } else if (method === 'session.status') {
      tracker.agentStatus = params.status || tracker.agentStatus;
    } else if (method === 'subagent.started') {
      if (params.sessionId) tracker.activeSubagents.set(params.subagentId || params.childSessionId || 'sub', {
        sessionId: params.subagentId || params.childSessionId || 'sub',
        status: 'running',
      });
    } else if (method === 'subagent.finished') {
      tracker.activeSubagents.delete(params.subagentId || params.childSessionId || 'sub');
    } else if (method === 'user-question.cancelled') {
      const q = pendingQuestions.get(sid);
      if (q && (!params.requestId || q.requestId === params.requestId)) {
        if (q.timer) clearTimeout(q.timer);
        pendingQuestions.delete(sid);
        tracker.questionRequest = null;
        tracker.waitingInput = false;
      }
    }
  }

  /** 解析 dsh_answer 回传的审批选择为官方 SDK outcome（未知或未明确允许一律按 rejected 处理） */
  function resolveApprovalOutcomeFromAnswers(answers) {
    const list = Array.isArray(answers) ? answers : [];
    const tokens = [];
    for (const item of list) {
      if (Array.isArray(item?.selected)) tokens.push(...item.selected);
      if (typeof item?.custom === 'string' && item.custom.trim()) tokens.push(item.custom.trim());
    }
    const joined = tokens.join(' ').toLowerCase();
    if (/allowed-once|允许本次|允许|approve|allow/i.test(joined) && !/拒绝|reject|deny|cancel|取消/i.test(joined)) {
      return 'allowed-once';
    }
    if (/cancelled|cancel|取消/i.test(joined)) return 'cancelled';
    return 'rejected';
  }

  /** 处理 SDK 服务端反向请求：审批与原生提问均挂起并回传编排端，绝不未经用户授权自动放行 */
  async function handleServerRequest(method, params) {
    const sid = params?.sessionId || '';
    const tracker = sid ? trackers.get(sid) : null;

    if (method === 'approval/request') {
      const toolName = typeof params?.toolName === 'string' && params.toolName.trim() ? params.toolName.trim() : 'unknown';
      const reason = typeof params?.reason === 'string' && params.reason.trim() ? params.reason.trim() : '';
      const callId = typeof params?.callId === 'string' && params.callId.trim() ? params.callId.trim() : '';
      const requestId = `sdk_appr_${callId || crypto.randomUUID().slice(0, 8)}`;
      const expiresAt = Date.now() + 10 * 60 * 1000;
      const questions = [
        {
          id: 'approval',
          header: '权限审批（严禁主模型代批，须由用户确认）',
          prompt:
            `DSH 无界面模式请求执行需要审批的工具「${toolName}」` +
            (reason ? `：${reason}` : '') +
            `。请向用户原样说明并征得确认后选择处理结果：`,
          options: [
            '允许本次（allowed-once）',
            '拒绝（rejected）',
            '取消（cancelled）',
          ],
          toolName,
          ...(reason ? { reason } : {}),
          ...(callId ? { callId } : {}),
        },
      ];

      return await new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingQuestions.delete(sid);
          if (tracker) {
            tracker.questionRequest = null;
            tracker.waitingInput = false;
            tracker.approvalRejections.push(`权限审批超时未获确认，已自动取消（工具: ${toolName}）`);
          }
          resolve({ outcome: 'cancelled' });
        }, 10 * 60 * 1000);
        timer.unref?.();

        const entry = { kind: 'approval', toolName, reason, requestId, questions, expiresAt, resolve, timer };
        pendingQuestions.set(sid, entry);
        if (tracker) {
          tracker.questionRequest = { kind: 'approval', toolName, reason, requestId, questions, expiresAt };
          tracker.waitingInput = true;
          tracker.pendingInputSince = Date.now();
          tracker.inputId = requestId;
          for (const notify of tracker.waiters) {
            try {
              notify('waiting_input');
            } catch {}
          }
          tracker.waiters.clear();
        }
      });
    }

    if (method === 'user-question/ask') {
      const requestId = params?.requestId || `sdk_q_${crypto.randomUUID().slice(0, 8)}`;
      const questions = Array.isArray(params?.questions) ? params.questions : [];
      const expiresAt = Date.now() + 10 * 60 * 1000;

      return await new Promise((resolve) => {
        const timer = setTimeout(() => {
          pendingQuestions.delete(sid);
          if (tracker) {
            tracker.questionRequest = null;
            tracker.waitingInput = false;
          }
          resolve({ cancelled: true });
        }, 10 * 60 * 1000);
        timer.unref?.();

        const entry = { kind: 'question', requestId, questions, expiresAt, resolve, timer };
        pendingQuestions.set(sid, entry);
        if (tracker) {
          tracker.questionRequest = { kind: 'question', requestId, questions, expiresAt };
          tracker.waitingInput = true;
          tracker.pendingInputSince = Date.now();
          tracker.inputId = requestId;
          for (const notify of tracker.waiters) {
            try {
              notify('waiting_input');
            } catch {}
          }
          tracker.waiters.clear();
        }
      });
    }

    const err = new Error(`Unsupported server request: ${method}`);
    err.rpcCode = -32601;
    throw err;
  }

  /** 解析子进程 stderr 上报的轻量流式保活心跳，仅刷新活跃时间与流式状态，绝不触碰正文 */
  function handleStreamHeartbeat(rt, record) {
    if (!record || typeof record !== 'object') return;
    if (record.type === 'ready') {
      rt.streamListenerAvailable = record.available === true;
      return;
    }
    const frameType = record.type;
    if (frameType !== 'start' && frameType !== 'chunk' && frameType !== 'end') return;
    const sid = typeof record.sessionId === 'string' ? record.sessionId.trim() : '';
    const parentSid = typeof record.parentSessionId === 'string' ? record.parentSessionId.trim() : '';
    if (!sid) return;

    let tracker = trackers.get(sid) || (parentSid ? trackers.get(parentSid) : null) || null;
    if (!tracker) {
      for (const tr of trackers.values()) {
        if (tr.state === 'RUNNING' && tr.activeSubagents?.has(sid)) {
          tracker = tr;
          break;
        }
      }
    }
    if (!tracker) {
      const running = [...trackers.values()].filter((tr) => tr.state === 'RUNNING');
      if (running.length === 1) tracker = running[0];
    }
    if (!tracker || tracker.state !== 'RUNNING' || !(tracker.streamHeartbeatMs > 0)) return;

    const ts = now();
    if (frameType === 'start') {
      tracker.streamActive = true;
      tracker.lastStreamAt = ts;
      tracker.lastActivityAt = Math.max(tracker.lastActivityAt, ts);
      tracker.stalled = false;
      return;
    }
    if (frameType === 'chunk') {
      tracker.streamActive = true;
      const last = Number.isFinite(tracker.lastStreamAt) ? tracker.lastStreamAt : null;
      if (last === null || ts - last >= tracker.streamHeartbeatMs || tracker.stalled) {
        tracker.lastStreamAt = ts;
        tracker.lastActivityAt = Math.max(tracker.lastActivityAt, ts);
        tracker.stalled = false;
      }
      return;
    }
    if (sid === tracker.sessionId) tracker.streamActive = false;
    tracker.lastStreamAt = ts;
    tracker.lastActivityAt = Math.max(tracker.lastActivityAt, ts);
    tracker.stalled = false;
  }

  /** 确保已启动匹配目标 (cwd, preset, provider, model, reasoningEffort) 的 SDK 进程 */
  async function ensureRuntime({
    agentPreset,
    provider,
    model,
    reasoningEffort,
    cwd,
    permissionMode,
    streamHeartbeatSec = 0,
  }) {
    const canonicalCwd = cwd ? canonicalizeCwdForWorkspace(cwd, dshHome) : os.homedir();
    const cwdKey = normalizeCwdKey(canonicalCwd);
    const emitHeartbeatSec =
      Number.isFinite(Number(streamHeartbeatSec)) && Number(streamHeartbeatSec) > 0
        ? Math.max(1, Math.min(Math.round(Number(streamHeartbeatSec)), 15))
        : 0;
    // 将 cwdKey 纳入复用键：不同项目切换时重建 SDK 进程，确保 SessionHeader.cwd 严格对齐目标工作区
    const desiredKey = JSON.stringify([
      cwdKey,
      agentPreset,
      provider,
      model,
      reasoningEffort || null,
      permissionMode || null,
      emitHeartbeatSec,
    ]);
    if (runtime && runtime.initialized && runtime.key === desiredKey) {
      clearIdleTimer();
      return runtime;
    }
    if (runtime) {
      if (hasRunningTask()) {
        throw new Error(
          `当前无界面 SDK 进程正在以 ${runtime.agentPreset} (${runtime.provider}/${runtime.model}, cwd=${runtime.cwd}) 执行其他任务，` +
            `暂不支持并发切换到 ${agentPreset} (${provider}/${model}, cwd=${canonicalCwd})，请等待当前任务收尾后再派发。`,
        );
      }
      await shutdownRuntime('switch-config');
    }

    const cliPath = findCli();
    if (!cliPath) {
      throw new Error(
        '无界面模式启动失败：未在本机找到 dsh CLI。请确认已安装 DeepSeek Harness（>= 0.3.0-rc.1）或通过环境变量 DSH_CLI_PATH 指定路径。',
      );
    }
    const cliVersion = detectVersion(cliPath);
    if (cliVersion && compareSemver(cliVersion, MIN_SDK_PRESET_DSH_VERSION) === -1) {
      throw new Error(
        `当前本机 DSH CLI 版本为 ${cliVersion}，低于无界面 sdk-preset 最低要求 ${MIN_SDK_PRESET_DSH_VERSION}，请升级 DSH 或启动桌面端执行。`,
      );
    }

    const desktopPatchText = readDesktopPatch();
    const backendPlugins = discoverBackendPlugins();
    const launchPatch = buildSdkLaunchPatch({
      desktopPatchText,
      backendPlugins,
      agentPreset,
      disableHmr: true,
      startupWaitMs: 5000,
      streamHeartbeatSec: emitHeartbeatSec,
    });
    const patchPath = writeTempLaunchPatch(launchPatch.yaml);

    const child = spawnProcess({ cliPath, patchPath, dshHome, permissionMode });
    const stderrChunks = [];
    let stderrLineBuf = '';

    const rt = {
      key: desiredKey,
      cwd: canonicalCwd,
      child,
      client: null,
      patchPath,
      pid: child.pid ?? null,
      cliVersion,
      agentPreset,
      provider,
      model,
      reasoningEffort: reasoningEffort || null,
      projectedIds: launchPatch.projectedIds,
      projectedPlugins: launchPatch.projectedPlugins,
      streamHeartbeatInjected: launchPatch.streamHeartbeatInjected,
      streamListenerAvailable: launchPatch.streamHeartbeatInjected ? null : false,
      initialized: false,
      stderrChunks,
      idleTimer: null,
    };

    const consumeStderrLine = (rawLine) => {
      const line = rawLine.replace(/\r$/u, '');
      if (line.startsWith(STREAM_HEARTBEAT_PREFIX)) {
        const jsonPart = line.slice(STREAM_HEARTBEAT_PREFIX.length).trim();
        if (jsonPart) {
          try {
            handleStreamHeartbeat(rt, JSON.parse(jsonPart));
          } catch {
            // 忽略非法保活标记行，避免影响主循环
          }
        }
        return;
      }
      if (line.trim()) {
        stderrChunks.push(line);
        if (stderrChunks.length > 50) stderrChunks.shift();
      }
    };

    child.stderr?.on?.('data', (d) => {
      stderrLineBuf += d.toString('utf8');
      let nlIdx = stderrLineBuf.indexOf('\n');
      while (nlIdx !== -1) {
        consumeStderrLine(stderrLineBuf.slice(0, nlIdx));
        stderrLineBuf = stderrLineBuf.slice(nlIdx + 1);
        nlIdx = stderrLineBuf.indexOf('\n');
      }
      if (stderrLineBuf.length > 64 * 1024) {
        consumeStderrLine(stderrLineBuf);
        stderrLineBuf = '';
      }
    });
    child.stderr?.on?.('end', () => {
      if (stderrLineBuf) {
        consumeStderrLine(stderrLineBuf);
        stderrLineBuf = '';
      }
    });

    rt.client = new SdkJsonRpcClient({
      input: child.stdout,
      output: child.stdin,
      onNotification: handleNotification,
      onServerRequest: handleServerRequest,
      onClose: () => {
        if (runtime === rt) {
          runtime = null;
          clearIdleTimer();
          cleanupTempPatch(rt.patchPath);
          releaseSdkLease({ pid: process.pid, dshHome });
        }
      },
    });

    runtime = rt;
    try {
      await rt.client.sendRequest(
        'initialize',
        {
          protocolVersion: 1,
          provider,
          model,
          ...(reasoningEffort ? { reasoningEffort } : {}),
          cwd: canonicalCwd,
          approvalRequests: true,
          capabilities: { userQuestions: true },
        },
        30_000,
      );
      rt.initialized = true;
      await ensureStatusServer();
      return rt;
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      await shutdownRuntime('init-failed');
      throw new Error(
        `无界面 SDK 初始化失败（preset=${agentPreset}, model=${provider}/${model}）：${detail}`,
      );
    }
  }

  function buildRunningSnapshot(tracker, overrideStatus = 'RUNNING') {
    const currentNow = now();
    // 异常断流可能缺少 end 帧，超时后清理流式活跃标记，交回常规卡死检测
    if (
      tracker.streamActive &&
      (tracker.lastStreamAt == null ||
        currentNow - tracker.lastStreamAt > Math.max((tracker.streamHeartbeatMs || 0) * 3, 60_000))
    ) {
      tracker.streamActive = false;
    }
    const idleSec = Math.max(0, Math.round((currentNow - tracker.lastActivityAt) / 1000));
    const isWaiting = overrideStatus === 'WAITING_INPUT' || tracker.waitingInput;
    const isStalled = overrideStatus === 'STALLED' || (tracker.stalled && !isWaiting);
    const streamingActive = Boolean(tracker.streamActive);
    const lastStreamAgoSec = Number.isFinite(tracker.lastStreamAt)
      ? Math.max(0, Math.round((currentNow - tracker.lastStreamAt) / 1000))
      : null;
    const streamListenerAvailable =
      runtime?.streamListenerAvailable !== undefined
        ? runtime.streamListenerAvailable
        : tracker.streamHeartbeatSec > 0
          ? null
          : false;
    const { summary, toolCounts, toolCallTotal } = extractTurnResult(
      { events: tracker.events },
      tracker.startSeq,
      null,
      false,
    );
    const pendingInputs = tracker.questionRequest
      ? [
          {
            kind: tracker.questionRequest.kind === 'approval' ? 'approval' : 'question',
            sessionId: tracker.sessionId,
            isSubagent: false,
          },
        ]
      : [];
    return {
      ok: true,
      status: isWaiting ? 'WAITING_INPUT' : isStalled ? 'STALLED' : overrideStatus,
      executionBackend: 'sdk-preset',
      sessionId: tracker.sessionId,
      taskId: tracker.taskId,
      attempts: tracker.attempts,
      title: tracker.title,
      sourceConversationId: tracker.sourceConversationId,
      ...(tracker.reusedSession ? { reusedSession: true } : {}),
      accessMode: tracker.accessMode,
      workspace: tracker.workspace || null,
      cwd: tracker.cwd,
      agentPreset: tracker.agentPreset,
      model: {
        provider: tracker.provider,
        model: tracker.model,
        ...(tracker.reasoningEffort ? { reasoningEffort: tracker.reasoningEffort } : {}),
      },
      elapsedMs: currentNow - tracker.startedAt,
      idleSec,
      stallTimeoutSec: tracker.stallTimeoutSec,
      streamHeartbeatSec: tracker.streamHeartbeatSec,
      streamingActive,
      lastStreamAgoSec,
      streamListenerAvailable,
      stalled: isStalled,
      waitingInput: isWaiting,
      pendingInputSec: tracker.pendingInputSince ? Math.round((currentNow - tracker.pendingInputSince) / 1000) : 0,
      toolCallTotal,
      toolCounts,
      ...(pendingInputs.length > 0 ? { pendingInputs, inputId: tracker.inputId } : {}),
      ...(tracker.questionRequest ? { questionRequest: tracker.questionRequest } : {}),
      latestTextPreview: summary ? summary.slice(-800) : '',
      ...(tracker.extraWarnings.length > 0 ? { warning: tracker.extraWarnings.join(' | ') } : {}),
    };
  }

  async function waitForTracker(tracker, timeoutMs, { onTimeoutStatus = 'TIMEOUT', afterInputId = null } = {}) {
    if (tracker.state !== 'RUNNING' && tracker.finalPayload) return tracker.finalPayload;
    if (tracker.waitingInput && (!afterInputId || tracker.inputId !== afterInputId)) {
      return buildRunningSnapshot(tracker, 'WAITING_INPUT');
    }

    let signalResolver = null;
    const signalPromise = new Promise((resolve) => {
      signalResolver = resolve;
      tracker.waiters.add(resolve);
    });
    let timer = null;
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve('timeout'), Math.max(20, timeoutMs));
    });

    try {
      const winner = await Promise.race([
        tracker.donePromise.then(() => 'done'),
        signalPromise,
        timeoutPromise,
      ]);
      if (winner === 'done') return tracker.finalPayload;
      if (winner === 'waiting_input') return buildRunningSnapshot(tracker, 'WAITING_INPUT');
      if (winner === 'stalled') return buildRunningSnapshot(tracker, 'STALLED');
      return buildRunningSnapshot(tracker, onTimeoutStatus);
    } finally {
      if (timer) clearTimeout(timer);
      if (signalResolver) tracker.waiters.delete(signalResolver);
    }
  }

  function formatOfflineSessionHistory(history, { sessionId, cwd, title, cfg }) {
    if (!history) return undefined;
    if (!history.text) {
      return { totalTurns: history.totalTurns || 0, text: '', ...(history.warning ? { warning: history.warning } : {}) };
    }
    const offload = offloadLongSummary({
      rawSummary: history.text,
      sessionId: `${sessionId}-history`,
      cwd,
      title: title ? `${title}（历史上下文）` : null,
      inlineLimit: cfg.inlineSummaryLimit,
      reportDir: resolveReportDir(cfg.reportDir),
      fileNameTemplate: cfg.reportFileNameTemplate,
      groupByWorkspace: cfg.reportGroupByWorkspace,
      headLimit: cfg.offloadHeadChars,
      tailLimit: cfg.offloadTailChars,
      maxReportFiles: cfg.maxReportFiles,
      logger,
    });
    return {
      totalTurns: history.totalTurns,
      text: offload.summary,
      offloaded: offload.summaryOffloaded,
      ...(offload.reportPath ? { reportPath: offload.reportPath, rawChars: offload.rawSummaryChars } : {}),
      ...(offload.offloadWarning ? { warning: offload.offloadWarning } : {}),
    };
  }

  async function queryStatus({ sessionId = '', taskId = '', waitMs = 0, afterInputId = null, includeHistory = undefined } = {}) {
    const cfg = readConfig();
    const sid = String(sessionId || '').trim();
    const tid = String(taskId || '').trim();
    let tracker = null;
    if (tid) {
      const rec = tasksById.get(tid);
      if (!rec) return { ok: false, notFound: true, status: 'ERROR', error: `未找到无界面任务 ${tid}` };
      if (sid && rec.sessionId !== sid) {
        return { ok: false, status: 'ERROR', error: `taskId(${tid}) 与 sessionId(${sid}) 不匹配` };
      }
      tracker = rec.tracker;
    } else if (sid) {
      tracker = trackers.get(sid) || null;
    }

    // 内存未命中时，直接从磁盘只读恢复离线历史会话（支持 includeHistory 全量上下文）
    if (!tracker) {
      if (!sid || tid) {
        return { ok: false, notFound: true, status: 'ERROR', error: `无界面执行器未追踪会话 ${sid || tid}` };
      }
      const wantHistory =
        typeof includeHistory === 'boolean' ? includeHistory : cfg.includeSessionHistoryDefault !== false;
      const offline = readOfflineSessionFromDisk(sid, { dshHome, includeHistory: wantHistory });
      if (!offline) {
        return { ok: false, notFound: true, status: 'ERROR', error: `未在本地找到会话 ${sid}` };
      }
      const offlineCwd = offline.header?.cwd || null;
      const matchedWs = offlineCwd ? matchStoredWorkspaceForCwd(offlineCwd, dshHome) : null;
      const workspaceSummary = matchedWs
        ? { id: matchedWs.id, title: matchedWs.title, path: matchedWs.path, ...(matchedWs.paths ? { paths: matchedWs.paths } : {}) }
        : null;
      const status = detectResultStatus('idle', offline.turn.endReason, offline.turn.summary);
      const offload = offloadLongSummary({
        rawSummary: offline.turn.summary,
        sessionId: sid,
        cwd: offlineCwd,
        title: offline.title,
        workspaceTitle: workspaceSummary?.title || null,
        inlineLimit: cfg.inlineSummaryLimit,
        reportDir: resolveReportDir(cfg.reportDir),
        fileNameTemplate: cfg.reportFileNameTemplate,
        groupByWorkspace: cfg.reportGroupByWorkspace,
        headLimit: cfg.offloadHeadChars,
        tailLimit: cfg.offloadTailChars,
        maxReportFiles: cfg.maxReportFiles,
        logger,
      });
      const sessionHistory = wantHistory
        ? formatOfflineSessionHistory(offline.history, { sessionId: sid, cwd: offlineCwd, title: offline.title, cfg })
        : undefined;
      return {
        ok: status !== 'ERROR',
        status,
        executionBackend: 'sdk-preset',
        sessionSource: 'restored-offline',
        sessionId: sid,
        title: offline.title,
        cwd: offlineCwd,
        workspace: workspaceSummary,
        agentPreset: offline.header?.agentPreset || null,
        toolCallTotal: offline.turn.toolCallTotal,
        toolCounts: offline.turn.toolCounts,
        summary: offload.summary,
        ...(offload.reportPath ? { reportPath: offload.reportPath, rawSummaryChars: offload.rawSummaryChars } : {}),
        ...(sessionHistory ? { sessionHistory } : {}),
        ...(offline.turn.extractWarning ? { warning: offline.turn.extractWarning } : {}),
      };
    }

    if (tracker.state !== 'RUNNING' && tracker.finalPayload) {
      if (includeHistory === true) {
        const offline = readOfflineSessionFromDisk(tracker.sessionId, { dshHome, includeHistory: true });
        const sessionHistory = offline?.history
          ? formatOfflineSessionHistory(offline.history, {
              sessionId: tracker.sessionId,
              cwd: tracker.cwd,
              title: tracker.title,
              cfg,
            })
          : undefined;
        return sessionHistory ? { ...tracker.finalPayload, sessionHistory } : tracker.finalPayload;
      }
      return tracker.finalPayload;
    }
    if (waitMs > 0) {
      return await waitForTracker(tracker, waitMs, { onTimeoutStatus: 'RUNNING', afterInputId });
    }
    const skipCurrentInput = Boolean(afterInputId && tracker.inputId === afterInputId);
    const liveStatus =
      tracker.waitingInput && !skipCurrentInput
        ? 'WAITING_INPUT'
        : tracker.stalled
          ? 'STALLED'
          : 'RUNNING';
    return buildRunningSnapshot(tracker, liveStatus);
  }

  /** 启动一轮无界面 SDK 任务并在后台追踪收尾、基线审计、落盘与应急兜底 */
  function startSdkTurn({
    rt,
    sessionId,
    taskId,
    cwd,
    workspace = null,
    title,
    sourceConversationId,
    sourceHost,
    reusedSession,
    accessMode,
    agentPreset,
    provider,
    model,
    reasoningEffort,
    promptText,
    stallTimeoutSec,
    streamHeartbeatSec,
    inlineSummaryLimit,
    cfg,
    baseline,
    isResume,
  }) {
    const startTs = now();
    const effectiveStreamHeartbeatSec = Number.isFinite(Number(streamHeartbeatSec))
      ? Math.max(0, Math.round(Number(streamHeartbeatSec)))
      : resolveEffectiveStreamHeartbeatSec(cfg?.streamHeartbeatSec, stallTimeoutSec);
    const tracker = {
      sessionId,
      taskId,
      cwd,
      cwdKey: normalizeCwdKey(cwd),
      workspace,
      title,
      sourceConversationId,
      sourceHost,
      reusedSession,
      accessMode,
      agentPreset,
      provider,
      model,
      reasoningEffort,
      attempts: 1,
      events: [],
      startSeq: 0,
      lastSeq: 0,
      agentStatus: 'running',
      activeSubagents: new Map(),
      startedAt: startTs,
      lastActivityAt: startTs,
      stallTimeoutSec,
      stallTimeoutMs: stallTimeoutSec > 0 ? stallTimeoutSec * 1000 : 0,
      streamHeartbeatSec: effectiveStreamHeartbeatSec,
      streamHeartbeatMs: effectiveStreamHeartbeatSec > 0 ? effectiveStreamHeartbeatSec * 1000 : 0,
      streamActive: false,
      lastStreamAt: null,
      stalled: false,
      waitingInput: false,
      pendingInputSince: null,
      inputId: null,
      questionRequest: null,
      approvalRejections: [],
      extraWarnings: [],
      waiters: new Set(),
      heartbeatTimer: null,
      state: 'RUNNING',
      finishedAt: null,
      finalPayload: null,
      donePromise: null,
    };

    if (tracker.stallTimeoutMs > 0) {
      const checkIntervalMs =
        Number.isInteger(heartbeatCheckIntervalMs) && heartbeatCheckIntervalMs > 0 ? heartbeatCheckIntervalMs : 5_000;
      tracker.heartbeatTimer = setInterval(() => {
        if (tracker.state !== 'RUNNING' || tracker.waitingInput) return;
        const checkNow = now();
        if (
          tracker.streamActive &&
          (tracker.lastStreamAt == null ||
            checkNow - tracker.lastStreamAt > Math.max((tracker.streamHeartbeatMs || 0) * 3, 60_000))
        ) {
          tracker.streamActive = false;
        }
        const idleMs = checkNow - tracker.lastActivityAt;
        if (idleMs >= tracker.stallTimeoutMs && !tracker.stalled) {
          tracker.stalled = true;
          for (const notify of tracker.waiters) {
            try {
              notify('stalled');
            } catch {}
          }
          tracker.waiters.clear();
        }
      }, checkIntervalMs);
      tracker.heartbeatTimer.unref?.();
    }

    trackers.set(sessionId, tracker);
    tasksById.set(taskId, { taskId, sessionId, tracker, createdAt: startTs });

    const runSingleAttempt = async (activeRt, text, resumeExisting) => {
      if (resumeExisting) {
        await activeRt.client.sendRequest('session/resume', { sessionId }, 30_000);
      } else if (cwd) {
        await activeRt.client.sendRequest('session/working-directory/set', { sessionId, path: cwd }, 15_000);
      }
      const queryParams = {
        sessionId,
        contentBlocks: [{ type: 'text', text }],
        ...(cfg?.clientTimeZone ? { timeZone: cfg.clientTimeZone } : {}),
      };
      await activeRt.client.sendRequest('session/query', queryParams, 30_000);
      await activeRt.client.sendRequest('session/wait', { sessionId }, 0);
    };

    tracker.donePromise = (async () => {
      let attemptError = null;
      try {
        await runSingleAttempt(rt, promptText, isResume);
      } catch (err) {
        attemptError = err;
      }

      let extracted = extractTurnResult({ events: tracker.events }, tracker.startSeq, logger, true);
      let status = attemptError
        ? 'ERROR'
        : detectResultStatus('idle', extracted.endReason, extracted.summary);

      // 同会话应急兜底（最多重试 1 次，绝不新建会话）
      let fallbackRecord = null;
      const fb = normalizeFallbackConfig(cfg);
      const endReasonKind =
        extracted.endReason && typeof extracted.endReason.kind === 'string'
          ? extracted.endReason.kind.trim().toLowerCase().replace(/_/gu, '-')
          : '';
      // 仅真实 error 或无 endReason 的传输失败允许降级；取消/阻塞/中断/分叉/达到上限绝不重试
      const fallbackEligible = extracted.endReason ? endReasonKind === 'error' : Boolean(attemptError);
      if (status === 'ERROR' && fb.enabled && fallbackEligible) {
        const failure = readEndReasonFailure(extracted.endReason) ?? attemptError ?? extracted.summary;
        const classification = classifyModelFailure(failure);
        if (classification.fallbackable && !(fb.provider === provider && fb.model === model)) {
          fallbackRecord = {
            round: 1,
            triggered: true,
            ok: false,
            category: classification.category,
            label: classification.label,
            from: { provider, model },
            to: { provider: fb.provider, model: fb.model, reasoningEffort: fb.reasoningEffort },
          };
          tracker.attempts = 2;
          try {
            // 释放旧进程会话锁，再以兜底模型启动并通过 session/resume 原地续写
            await shutdownRuntime('fallback-switch');
            const fbRt = await ensureRuntime({
              agentPreset,
              provider: fb.provider,
              model: fb.model,
              reasoningEffort: fb.reasoningEffort,
              cwd,
              permissionMode: accessMode === 'read-only' ? 'read-only' : undefined,
              streamHeartbeatSec: effectiveStreamHeartbeatSec,
            });
            tracker.provider = fb.provider;
            tracker.model = fb.model;
            tracker.reasoningEffort = fb.reasoningEffort;
            tracker.startSeq = tracker.lastSeq + 1;
            tracker.lastActivityAt = now();
            tracker.stalled = false;
            tracker.streamActive = false;
            tracker.lastStreamAt = null;
            attemptError = null;
            await runSingleAttempt(fbRt, withAccessProtocol(FALLBACK_RETRY_PROMPT, accessMode), true);
            extracted = extractTurnResult({ events: tracker.events }, tracker.startSeq, logger, true);
            status = detectResultStatus('idle', extracted.endReason, extracted.summary);
            fallbackRecord.ok = status !== 'ERROR';
          } catch (fbErr) {
            attemptError = fbErr;
            status = 'ERROR';
            fallbackRecord.ok = false;
            fallbackRecord.error = fbErr instanceof Error ? fbErr.message : String(fbErr);
          }
        }
      }

      if (tracker.heartbeatTimer) {
        clearInterval(tracker.heartbeatTimer);
        tracker.heartbeatTimer = null;
      }

      // 基线归类与只读越界硬审计
      let turnChanges = null;
      let diffStat = null;
      let readOnlyViolation = null;
      if (cwd && baseline?.available) {
        const afterBaseline = await captureWorkspaceBaseline(cwd);
        if (afterBaseline.available) {
          turnChanges = classifyWorkspaceChanges(baseline, afterBaseline, { cwd });
          diffStat = await collectTurnDiffStat(cwd, turnChanges, { afterBaseline });
          if (accessMode === 'read-only' && turnChanges?.files?.length > 0) {
            readOnlyViolation = {
              files: turnChanges.files.map((f) => f.path),
              concurrentWrite: false,
            };
          }
        } else {
          turnChanges = { baselineUnavailable: true, baselineWarning: afterBaseline.warning || null };
          diffStat = markDiffStatUnclassified(null, { reason: afterBaseline.warning });
        }
      }

      const offload = offloadLongSummary({
        rawSummary: extracted.summary,
        sessionId,
        taskId,
        cwd,
        title,
        workspaceTitle: workspace?.title || null,
        inlineLimit: inlineSummaryLimit,
        reportDir: resolveReportDir(cfg.reportDir),
        fileNameTemplate: cfg.reportFileNameTemplate,
        groupByWorkspace: cfg.reportGroupByWorkspace,
        headLimit: cfg.offloadHeadChars,
        tailLimit: cfg.offloadTailChars,
        maxReportFiles: cfg.maxReportFiles,
        logger,
      });

      // 写入来源会话映射与桌面端待交接队列（非空会话）
      if (isValidConversationId(sourceConversationId)) {
        recordConvSessionMapping({
          sourceConversationId,
          sessionId,
          cwd,
          title,
          workspaceTitle: workspace?.title || null,
          sourceHost,
          maxEntries: cfg.maxConvMapEntries,
        });
      }
      if (tracker.events.length > 0 || status === 'DONE') {
        enqueueHeadlessHandoff(
          {
            sessionId,
            cwd,
            title,
            sourceConversationId,
            sourceHost,
            agentPreset,
            provider: tracker.provider,
            model: tracker.model,
          },
          { dshHome },
        );
      }

      const endReasonDescription = describeTurnEndReason(extracted.endReason);

      const warnings = [
        ...tracker.extraWarnings,
        ...tracker.approvalRejections,
        extracted.extractWarning,
        endReasonDescription,
        offload.offloadWarning,
      ].filter(Boolean);

      const errorText =
        status === 'ERROR'
          ? attemptError instanceof Error
            ? attemptError.message
            : readEndReasonFailure(extracted.endReason)?.message || endReasonDescription || '无界面 SDK 执行失败'
          : undefined;

      tracker.finalPayload = {
        ok: status !== 'ERROR',
        status,
        executionBackend: 'sdk-preset',
        sessionId,
        taskId,
        attempts: tracker.attempts,
        title,
        sourceConversationId,
        ...(reusedSession ? { reusedSession: true } : {}),
        accessMode,
        workspace,
        cwd,
        agentPreset,
        model: {
          provider: tracker.provider,
          model: tracker.model,
          ...(tracker.reasoningEffort ? { reasoningEffort: tracker.reasoningEffort } : {}),
        },
        elapsedMs: Date.now() - tracker.startedAt,
        toolCallTotal: extracted.toolCallTotal,
        toolCounts: extracted.toolCounts,
        summary: offload.summary,
        ...(offload.reportPath ? { reportPath: offload.reportPath, rawSummaryChars: offload.rawSummaryChars } : {}),
        ...(turnChanges ? { turnChanges } : {}),
        ...(diffStat ? { diffStat } : {}),
        ...(readOnlyViolation ? { readOnlyViolation } : {}),
        ...(fallbackRecord ? { fallback: fallbackRecord } : {}),
        ...(warnings.length > 0 ? { warning: warnings.join(' | ') } : {}),
        ...(errorText ? { error: errorText } : {}),
      };
      tracker.state = status;
      tracker.finishedAt = Date.now();
      tracker.waitingInput = false;
      tracker.questionRequest = null;

      // 任务结束后释放单写者租约并启动空闲自动退出计时器
      releaseSdkLease({ sessionId, pid: process.pid, dshHome });
      scheduleIdleShutdown();
      return tracker.finalPayload;
    })();

    return tracker;
  }

  return {
    hasSession(sessionId) {
      return typeof sessionId === 'string' && trackers.has(sessionId.trim());
    },
    hasActiveSession(sessionId) {
      const tr = typeof sessionId === 'string' ? trackers.get(sessionId.trim()) : null;
      return Boolean(tr && tr.state === 'RUNNING');
    },
    hasTask(taskId) {
      return typeof taskId === 'string' && tasksById.has(taskId.trim());
    },
    isSessionLeased(sessionId) {
      return Boolean(findActiveSdkLease(sessionId, { dshHome }));
    },
    async getCapabilities({ cwd = null, sourceConversationId = '', sourceHost = 'MCP' } = {}) {
      const cfg = readConfig();
      const cliPath = findCli();
      const cliVersion = cliPath ? detectVersion(cliPath) : null;
      const desktopPatchText = readDesktopPatch();
      const resolvedModel = resolveHeadlessModelSelection({ cfg, desktopPatchText });
      const activeTasks = [...trackers.values()].filter((t) => t.state === 'RUNNING');
      const cwdKey = normalizeCwdKey(cwd);
      const convSessions = isValidConversationId(sourceConversationId)
        ? findConvSessions(null, trackers, sourceConversationId, cwdKey, sourceHost)
        : [];
      const allWorkspaces = readStoredWorkspaces(dshHome).map(({ sessionIds, ...ws }) => ws);
      const wsFiltered = filterStoredWorkspacesByCwd(allWorkspaces, cwd);
      const projectedPlugins = (runtime?.projectedPlugins ?? discoverBackendPlugins().map((p) => p.packageName));
      const mcpServers = discoverOfflineMcpServers(dshHome);
      const skills = cwd ? scanFilesystemSkills(cwd) : [];
      const effectiveStreamHeartbeatSec = resolveEffectiveStreamHeartbeatSec(
        cfg.streamHeartbeatSec,
        cfg.defaultStallTimeoutSec,
      );
      return {
        ok: true,
        executionBackend: 'sdk-preset',
        bridge: 'dsh-headless-sdk',
        version: 'sdk-preset',
        pid: runtime?.pid ?? process.pid,
        dshVersion: cliVersion,
        minVersion: MIN_SDK_PRESET_DSH_VERSION,
        cliPath,
        sdkReady: Boolean(cliPath && (!cliVersion || compareSemver(cliVersion, MIN_SDK_PRESET_DSH_VERSION) !== -1)),
        sdkProcessRunning: Boolean(runtime?.initialized),
        activeTasks: activeTasks.length,
        defaultModel: resolvedModel,
        defaultAgentPreset: cfg.defaultAgentPreset,
        defaultStallTimeoutSec: cfg.defaultStallTimeoutSec,
        inlineSummaryLimit: cfg.inlineSummaryLimit,
        includeSessionHistoryDefault: cfg.includeSessionHistoryDefault !== false,
        streamHeartbeatSec: effectiveStreamHeartbeatSec,
        streamHeartbeatAuto: cfg.streamHeartbeatSec === null || cfg.streamHeartbeatSec === undefined,
        streamListenerAvailable: runtime?.initialized
          ? runtime.streamListenerAvailable
          : effectiveStreamHeartbeatSec > 0
            ? null
            : false,
        fallback: normalizeFallbackConfig(cfg),
        config: cfg,
        workspaces: wsFiltered.workspaces,
        ...(wsFiltered.filtered ? { workspacesFilteredByCwd: true, totalWorkspaces: wsFiltered.total } : {}),
        projectedPlugins,
        mcpServers,
        cwdLocks: activeTasks
          .filter((t) => t.accessMode === 'write' && t.cwd)
          .map((t) => ({
            cwd: t.cwd,
            sessionId: t.sessionId,
            title: t.title,
            elapsedMs: Date.now() - t.startedAt,
            stalled: t.stalled,
            idleSec: Math.round((Date.now() - t.lastActivityAt) / 1000),
          })),
        conversationSessions: convSessions,
        skills,
      };
    },
    getStatusServerUrl() {
      return statusServer?.url || null;
    },
    async status({ sessionId = '', taskId = '', waitMs = 0, afterInputId = null, includeHistory = undefined } = {}) {
      return await queryStatus({ sessionId, taskId, waitMs, afterInputId, includeHistory });
    },
    async run(params) {
      const cfg = readConfig();
      const rawCwd = typeof params.cwd === 'string' ? params.cwd.trim() : '';
      const cwd = rawCwd ? canonicalizeCwdForWorkspace(rawCwd, dshHome) : '';
      const cwdKey = normalizeCwdKey(cwd);
      const matchedWs = cwd ? matchStoredWorkspaceForCwd(cwd, dshHome) : null;
      const workspace = matchedWs
        ? { id: matchedWs.id, title: matchedWs.title, path: matchedWs.path, ...(matchedWs.paths ? { paths: matchedWs.paths } : {}) }
        : null;
      const accessResolved = resolveAccessMode(params.accessMode, cfg.defaultAccessMode);
      const accessMode = accessResolved.mode;
      const agentPreset =
        (typeof params.agentPreset === 'string' && params.agentPreset.trim()) || cfg.defaultAgentPreset || 'standard';
      const desktopPatchText = readDesktopPatch();
      const modelSel = resolveHeadlessModelSelection({
        explicitProvider: params.provider,
        explicitModel: params.model,
        explicitEffort: params.reasoningEffort,
        cfg,
        desktopPatchText,
      });

      // 幂等键防重试重复执行
      const idemKey = normalizeIdempotencyKey(params.idempotencyKey);
      const fingerprint = JSON.stringify(['run', cwdKey, params.task, accessMode, agentPreset]);
      if (idemKey) {
        const existing = idempotencyMap.get(idemKey);
        if (existing && Date.now() - existing.createdAt < TASK_IDEMPOTENCY_TTL_MS) {
          if (existing.fingerprint !== fingerprint) {
            throw new Error(`idempotencyKey「${idemKey}」冲突：请求参数与已登记任务不一致`);
          }
          const existingTr = trackers.get(existing.sessionId);
          if (existingTr) {
            const payload =
              existingTr.state !== 'RUNNING' && existingTr.finalPayload
                ? existingTr.finalPayload
                : buildRunningSnapshot(existingTr);
            return { ...payload, deduplicated: true };
          }
        }
      }

      // 同目录写锁互斥检查
      if (accessMode === 'write' && cwdKey) {
        for (const tr of trackers.values()) {
          if (tr.state === 'RUNNING' && tr.accessMode === 'write' && tr.cwdKey === cwdKey) {
            throw new Error(`同目录写锁冲突：工作区 ${cwd} 正被无界面会话 ${tr.sessionId} 占用`);
          }
        }
      }

      // 会话复用（与桌面 Bridge 策略一致）
      const sourceHost = params.sourceHost || 'MCP';
      const sourceConversationId = typeof params.sourceConversationId === 'string' ? params.sourceConversationId.trim() : '';
      let sessionId = `session-${crypto.randomUUID()}`;
      let reusedSession = false;
      if (!params.forceNewSession && isValidConversationId(sourceConversationId)) {
        const candidates = findConvSessions(null, trackers, sourceConversationId, cwdKey, sourceHost);
        const picked = pickReusableCandidate(candidates, cfg);
        if (picked.candidate?.sessionId) {
          sessionId = picked.candidate.sessionId;
          reusedSession = true;
        }
      }

      // 申请单写者租约（防止与其他活跃 SDK 进程双写）
      const leaseRes = acquireSdkLease(
        {
          sessionId,
          pid: process.pid,
          cwd,
          agentPreset,
          provider: modelSel.provider,
          model: modelSel.model,
        },
        { dshHome },
      );
      if (!leaseRes.ok) throw new Error(leaseRes.error);

      const stallTimeoutSec = parseStallTimeoutSec(params.stallTimeoutSec, cfg.defaultStallTimeoutSec);
      const streamHeartbeatSec = resolveEffectiveStreamHeartbeatSec(cfg.streamHeartbeatSec, stallTimeoutSec);
      const rt = await ensureRuntime({
        agentPreset,
        provider: modelSel.provider,
        model: modelSel.model,
        reasoningEffort: modelSel.reasoningEffort,
        cwd,
        permissionMode: accessMode === 'read-only' ? 'read-only' : undefined,
        streamHeartbeatSec,
      });

      const taskId = generateTaskId();
      const title = formatSourceTitle(params.title || '', sourceConversationId, sourceHost);
      const baseline = cwd ? await captureWorkspaceBaseline(cwd) : null;
      const inlineSummaryLimit =
        Number.isInteger(params.inlineSummaryLimit) && params.inlineSummaryLimit > 0
          ? params.inlineSummaryLimit
          : cfg.inlineSummaryLimit;

      const tracker = startSdkTurn({
        rt,
        sessionId,
        taskId,
        cwd,
        workspace,
        title,
        sourceConversationId,
        sourceHost,
        reusedSession,
        accessMode,
        agentPreset,
        provider: modelSel.provider,
        model: modelSel.model,
        reasoningEffort: modelSel.reasoningEffort,
        promptText: withAccessProtocol(params.task, accessMode),
        stallTimeoutSec,
        streamHeartbeatSec,
        inlineSummaryLimit,
        cfg,
        baseline,
        isResume: reusedSession,
      });

      if (idemKey) {
        idempotencyMap.set(idemKey, { taskId, sessionId, fingerprint, createdAt: Date.now() });
      }

      const wait = params.wait !== false;
      if (!wait) return buildRunningSnapshot(tracker, 'RUNNING');
      const timeoutMs =
        Number.isInteger(params.timeoutMs) && params.timeoutMs > 0 ? params.timeoutMs : cfg.defaultTimeoutSec * 1000;
      return await waitForTracker(tracker, timeoutMs);
    },
    async resume(params) {
      const cfg = readConfig();
      const sessionId = typeof params.sessionId === 'string' ? params.sessionId.trim() : '';
      if (!sessionId) throw new Error('缺少 sessionId');
      const prev = trackers.get(sessionId) || null;
      if (prev && prev.state === 'RUNNING') {
        throw new Error(`无界面会话 ${sessionId} 仍在运行中，请等待完成或先取消后再续聊`);
      }

      const rawCwd = (typeof params.cwd === 'string' && params.cwd.trim()) || prev?.cwd || '';
      const cwd = rawCwd ? canonicalizeCwdForWorkspace(rawCwd, dshHome) : '';
      const matchedWs = cwd ? matchStoredWorkspaceForCwd(cwd, dshHome) : null;
      const workspace = matchedWs
        ? { id: matchedWs.id, title: matchedWs.title, path: matchedWs.path, ...(matchedWs.paths ? { paths: matchedWs.paths } : {}) }
        : prev?.workspace || null;
      const accessResolved = resolveAccessMode(params.accessMode, prev?.accessMode ?? cfg.defaultAccessMode);
      const accessMode = accessResolved.mode;
      const agentPreset = prev?.agentPreset || cfg.defaultAgentPreset || 'standard';
      const desktopPatchText = readDesktopPatch();
      const modelSel = resolveHeadlessModelSelection({
        explicitProvider: params.provider || prev?.provider,
        explicitModel: params.model || prev?.model,
        explicitEffort: params.reasoningEffort || prev?.reasoningEffort,
        cfg,
        desktopPatchText,
      });

      const leaseRes = acquireSdkLease(
        { sessionId, pid: process.pid, cwd, agentPreset, provider: modelSel.provider, model: modelSel.model },
        { dshHome },
      );
      if (!leaseRes.ok) throw new Error(leaseRes.error);

      const stallTimeoutSec = parseStallTimeoutSec(params.stallTimeoutSec, prev?.stallTimeoutSec ?? cfg.defaultStallTimeoutSec);
      const streamHeartbeatSec = resolveEffectiveStreamHeartbeatSec(cfg.streamHeartbeatSec, stallTimeoutSec);
      const rt = await ensureRuntime({
        agentPreset,
        provider: modelSel.provider,
        model: modelSel.model,
        reasoningEffort: modelSel.reasoningEffort,
        cwd,
        permissionMode: accessMode === 'read-only' ? 'read-only' : undefined,
        streamHeartbeatSec,
      });

      const taskId = generateTaskId();
      const baseline = cwd ? await captureWorkspaceBaseline(cwd) : null;
      const inlineSummaryLimit =
        Number.isInteger(params.inlineSummaryLimit) && params.inlineSummaryLimit > 0
          ? params.inlineSummaryLimit
          : prev?.inlineSummaryLimit ?? cfg.inlineSummaryLimit;

      const tracker = startSdkTurn({
        rt,
        sessionId,
        taskId,
        cwd,
        workspace,
        title: prev?.title || formatSourceTitle('', '', params.sourceHost || 'MCP'),
        sourceConversationId: prev?.sourceConversationId || '',
        sourceHost: params.sourceHost || prev?.sourceHost || 'MCP',
        reusedSession: true,
        accessMode,
        agentPreset,
        provider: modelSel.provider,
        model: modelSel.model,
        reasoningEffort: modelSel.reasoningEffort,
        promptText: withAccessProtocol(params.message, accessMode),
        stallTimeoutSec,
        streamHeartbeatSec,
        inlineSummaryLimit,
        cfg,
        baseline,
        isResume: true,
      });

      const wait = params.wait !== false;
      if (!wait) return buildRunningSnapshot(tracker, 'RUNNING');
      const timeoutMs =
        Number.isInteger(params.timeoutMs) && params.timeoutMs > 0 ? params.timeoutMs : cfg.defaultTimeoutSec * 1000;
      return await waitForTracker(tracker, timeoutMs);
    },
    async answer({ sessionId, requestId, answers, delegateToDesktop } = {}) {
      const sid = String(sessionId || '').trim();
      const pending = pendingQuestions.get(sid);
      if (!pending) {
        throw new Error(`无界面会话 ${sid} 当前没有等待回答的原生提问或权限审批`);
      }
      if (requestId && pending.requestId !== requestId) {
        throw new Error(`requestId 不匹配（期望 ${pending.requestId}，收到 ${requestId}）`);
      }
      if (pending.timer) clearTimeout(pending.timer);
      pendingQuestions.delete(sid);
      const tracker = trackers.get(sid);
      if (tracker) {
        tracker.questionRequest = null;
        tracker.waitingInput = false;
        tracker.lastActivityAt = Date.now();
      }
      if (pending.kind === 'approval') {
        if (delegateToDesktop) {
          pending.resolve({ outcome: 'cancelled' });
          return { ok: true, delegated: true, kind: 'approval', outcome: 'cancelled' };
        }
        const outcome = resolveApprovalOutcomeFromAnswers(answers);
        if (outcome !== 'allowed-once' && tracker) {
          tracker.approvalRejections.push(`用户拒绝或取消了权限审批请求（工具: ${pending.toolName}, outcome=${outcome}）`);
        }
        pending.resolve({ outcome });
        return { ok: true, delegated: false, kind: 'approval', outcome };
      }
      if (delegateToDesktop) {
        pending.resolve({ cancelled: true });
        return { ok: true, delegated: true };
      }
      pending.resolve({ answers: Array.isArray(answers) ? answers : [] });
      return { ok: true, delegated: false };
    },
    async cancel({ sessionId = '', taskId = '' } = {}) {
      const sid = String(sessionId || '').trim();
      const tid = String(taskId || '').trim();
      let tracker = sid ? trackers.get(sid) : null;
      if (!tracker && tid) tracker = tasksById.get(tid)?.tracker ?? null;
      if (!tracker) throw new Error(`无界面执行器未找到可取消的会话/任务 ${sid || tid}`);

      // 按 SDK 协议约束：放弃运行中轮次的方式是关闭运行时进程并释放单写者租约
      await shutdownRuntime('cancelled-by-user');
      if (tracker.heartbeatTimer) {
        clearInterval(tracker.heartbeatTimer);
        tracker.heartbeatTimer = null;
      }
      tracker.state = 'CANCELLED';
      tracker.finishedAt = Date.now();
      tracker.finalPayload = {
        ok: true,
        status: 'CANCELLED',
        executionBackend: 'sdk-preset',
        sessionId: tracker.sessionId,
        taskId: tracker.taskId,
        cwd: tracker.cwd,
        agentPreset: tracker.agentPreset,
        summary: '任务已通过关闭无界面 SDK 运行时中止，单写者租约与目录写锁已释放。',
      };
      return { ok: true, sessionId: tracker.sessionId, taskId: tracker.taskId };
    },
    shutdown: shutdownRuntime,
  };
}
