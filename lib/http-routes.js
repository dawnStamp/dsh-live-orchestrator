/**
 * Loopback HTTP 桥接路由、鉴权与运行时端口发现模块
 *
 * 作用：处理 127.0.0.1 HTTP 桥接服务的令牌生成/校验、端口发现文件维护、
 * JSON 编解码及 /health、/capabilities、/models、/status、/run、/resume、/answer、/cancel 路由分发。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { answerQuestion } from './question-bridge.js';
import { withAccessProtocol } from './access-protocol.js';
import { DSH_HOME_PATH } from './dsh-home.js';
import { resolveReportDir } from './report-naming.js';
import { resolveEffectiveStreamHeartbeatSec } from './config-store.js';
import {
  findActiveWriteLock,
  findConvSessions,
  formatSourceTitle,
  isValidConversationId,
  normalizeCwdKey,
  parsePendingInputNotifySec,
  parseStallTimeoutSec,
  parseTitleSourceTag,
  pickReusableCandidate,
  recordConvSessionMapping,
  resolveAccessMode,
  resolveSourceHost,
} from './session-manager.js';
import {
  captureReadOnlyBaseline,
  collectGitDiffStat,
  collectReportStats,
  offloadLongSummary,
} from './report-store.js';
import {
  buildRunningSnapshot,
  createStallWaiter,
  detectResultStatus,
  isStreamActivityMonitorAvailable,
  refreshTrackerActivity,
  startTurnTracker,
  waitForTurnOutcome,
} from './turn-executor.js';

/** 默认监听地址与端口（固定 loopback，避免与 DSH 动态 Web GUI 端口冲突） */
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 24810;

/** GET /status 长轮询单次最大阻塞等待上限（毫秒） */
export const MAX_STATUS_WAIT_MS = 60_000;

/** 能力查询可请求的字段段（顺序即响应 fields 数组顺序） */
const CAPABILITY_FIELDS = Object.freeze([
  'config',
  'workspaces',
  'sessions',
  'mcp',
  'skills',
  'models',
  'locks',
  'reports',
]);

/** 各 detail 档位的默认字段段集合 */
const CAPABILITY_DETAIL_FIELDS = Object.freeze({
  compact: ['sessions'],
  standard: ['config', 'workspaces', 'sessions', 'locks', 'mcp'],
  full: ['config', 'workspaces', 'sessions', 'locks', 'mcp', 'skills', 'models', 'reports'],
});

/** 解析 /capabilities 查询参数：非法 detail 回退 standard，非空合法 fields 覆盖默认集合 */
function resolveCapabilityQuery(url) {
  const rawDetail = (url.searchParams.get('detail') || '').trim().toLowerCase();
  const detail = Object.prototype.hasOwnProperty.call(CAPABILITY_DETAIL_FIELDS, rawDetail)
    ? rawDetail
    : 'standard';
  const fieldsParam = url.searchParams.get('fields');
  const explicitFields = [];
  if (fieldsParam !== null) {
    for (const item of fieldsParam.split(',')) {
      const name = item.trim().toLowerCase();
      if (CAPABILITY_FIELDS.includes(name) && !explicitFields.includes(name)) explicitFields.push(name);
    }
  }
  const selected = new Set(explicitFields.length > 0 ? explicitFields : CAPABILITY_DETAIL_FIELDS[detail]);
  const includeSkillsParam = (url.searchParams.get('includeSkills') || '').trim().toLowerCase();
  if (includeSkillsParam === '1' || includeSkillsParam === 'true') selected.add('skills');
  else if (includeSkillsParam === '0' || includeSkillsParam === 'false') selected.delete('skills');
  return { detail, fields: CAPABILITY_FIELDS.filter((name) => selected.has(name)) };
}

/** 核心运行配置摘要（不含报告目录与落盘参数） */
function buildCoreConfig(cfg) {
  return {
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
    streamHeartbeatSec: cfg.streamHeartbeatSec,
    inlineSummaryLimit: cfg.inlineSummaryLimit,
    defaultAccessMode: cfg.defaultAccessMode,
    fallbackEnabled: cfg.fallbackEnabled,
    fallbackProvider: cfg.fallbackProvider,
    fallbackModel: cfg.fallbackModel,
    fallbackReasoningEffort: cfg.fallbackReasoningEffort,
  };
}

/** 完整配置（含报告目录与落盘参数），仅在 full 或显式请求 reports 时返回 */
function buildFullConfig(cfg) {
  return {
    ...buildCoreConfig(cfg),
    reportDir: cfg.reportDir,
    reportFileNameTemplate: cfg.reportFileNameTemplate,
    reportGroupByWorkspace: cfg.reportGroupByWorkspace,
    offloadHeadChars: cfg.offloadHeadChars,
    offloadTailChars: cfg.offloadTailChars,
    maxReportFiles: cfg.maxReportFiles,
    maxConvMapEntries: cfg.maxConvMapEntries,
    clientTimeZone: cfg.clientTimeZone,
    reportDirResolved: resolveReportDir(cfg.reportDir),
  };
}

/** 判断两个已归一化路径是否相同或存在父子目录归属 */
function isSameOrNestedPath(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const aPrefix = a.endsWith(sep) ? a : `${a}${sep}`;
  const bPrefix = b.endsWith(sep) ? b : `${b}${sep}`;
  return a.startsWith(bPrefix) || b.startsWith(aPrefix);
}

/** 按 cwd 过滤工作区：优先精确匹配，未命中再匹配父子目录归属 */
function filterWorkspacesByCwd(workspaces, cwdKey) {
  const all = Array.isArray(workspaces) ? workspaces : [];
  if (!cwdKey) return { workspaces: all, filtered: false, total: all.length };
  const exact = all.filter((ws) => normalizeCwdKey(ws.path) === cwdKey);
  const matched =
    exact.length > 0
      ? exact
      : all.filter((ws) => isSameOrNestedPath(normalizeCwdKey(ws.path), cwdKey));
  return { workspaces: matched, filtered: true, total: all.length };
}

/** reports 段：报告统计与报告/落盘配置 */
function buildReportCapabilities(cfg) {
  return {
    ...collectReportStats(cfg),
    reportDir: cfg.reportDir,
    reportDirResolved: resolveReportDir(cfg.reportDir),
    reportFileNameTemplate: cfg.reportFileNameTemplate,
    reportGroupByWorkspace: cfg.reportGroupByWorkspace,
    offloadHeadChars: cfg.offloadHeadChars,
    offloadTailChars: cfg.offloadTailChars,
    maxReportFiles: cfg.maxReportFiles,
    maxConvMapEntries: cfg.maxConvMapEntries,
    clientTimeZone: cfg.clientTimeZone,
  };
}

/** 本机鉴权令牌文件路径 */
export const TOKEN_FILE_PATH = path.join(DSH_HOME_PATH, '.live-bridge-token');

/** 本机运行时端口发现文件路径（用于跨端与端口冲突漂移时自动发现实际监听地址） */
export const RUNTIME_FILE_PATH =
  process.env.DSH_LIVE_BRIDGE_RUNTIME_FILE || path.join(DSH_HOME_PATH, '.live-bridge-runtime.json');

/** 原子写入本机运行时端口发现文件，供 MCP Server 与 wait.mjs 动态发现 */
export function writeRuntimeFile(payload) {
  try {
    fs.mkdirSync(path.dirname(RUNTIME_FILE_PATH), { recursive: true });
    const tmpPath = `${RUNTIME_FILE_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    try {
      fs.renameSync(tmpPath, RUNTIME_FILE_PATH);
    } catch {
      fs.copyFileSync(tmpPath, RUNTIME_FILE_PATH);
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
    }
  } catch {
    // 发现文件写入失败不阻断桥接服务主流程
  }
}

/** 仅当发现文件仍属于当前进程与端口时才清理，防止误删新实例的发现文件 */
export function clearRuntimeFile(expectedPid, expectedPort) {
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

/** 读取或生成本机 32 字节随机鉴权令牌（仅存本机 ~/.dsh/.live-bridge-token） */
export function ensureLocalToken() {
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

/** 定时安全比较 Bearer Token，避免简单字符串比对泄露时序信息 */
export function verifyToken(authHeader, expectedToken) {
  if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) return false;
  const provided = authHeader.slice('Bearer '.length).trim();
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/** 读取 HTTP JSON 请求体（限制最大 2MB，防止异常大包占用内存） */
export function readJsonBody(req) {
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
export function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

/** 构造同目录写锁冲突的 HTTP 409 响应 */
export function sendWriteLockConflict(res, cwd, holder, versionInfo) {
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
 * 创建 HTTP 桥接请求处理函数。
 */
export function createBridgeRequestHandler({
  ctx,
  dshAdapter,
  bridgeVersion,
  questionListenerRegistered = false,
  host,
  getActivePort,
  token,
  getCfg,
  sessionTrackers,
  pendingWriteCwds,
  applyModelOverride,
  logger,
}) {
  /** 按 detail/fields 按需构造鉴权能力查询响应；未请求的 Skill 目录与模型目录不会触达 */
  async function buildCapabilitiesPayload(url, activePort, versionInfo) {
    const cfg = getCfg();
    const { detail, fields } = resolveCapabilityQuery(url);
    const fieldSet = new Set(fields);
    const queryCwd = (url.searchParams.get('cwd') || '').trim() || null;
    const cwdKey = normalizeCwdKey(queryCwd);
    const queryConvId = (url.searchParams.get('sourceConversationId') || '').trim();
    const includeReportConfig = detail === 'full' || fieldSet.has('reports');
    const activeTrackers = [...sessionTrackers.values()].filter((t) => t.state === 'RUNNING');

    const payload = {
      ok: true,
      bridge: 'dsh-live-bridge',
      version: bridgeVersion,
      pid: process.pid,
      port: activePort,
      detail,
      fields,
      questionListenerRegistered,
      streamListenerAvailable: isStreamActivityMonitorAvailable(),
      dshVersion: versionInfo.dshVersion,
      minVersion: versionInfo.minVersion,
      testedMaxVersion: versionInfo.testedMaxVersion,
      ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
      activeTasks: activeTrackers.length,
      defaultModel: dshAdapter.getDesktopDefaultModel(),
      defaultAgentPreset: cfg.defaultAgentPreset,
      defaultReasoningEffort: cfg.defaultReasoningEffort,
      defaultStallTimeoutSec: cfg.defaultStallTimeoutSec,
      streamHeartbeatSec: resolveEffectiveStreamHeartbeatSec(
        cfg.streamHeartbeatSec,
        cfg.defaultStallTimeoutSec,
      ),
      streamHeartbeatAuto: cfg.streamHeartbeatSec === null,
      pendingInputNotifySec: cfg.pendingInputNotifySec,
      inlineSummaryLimit: cfg.inlineSummaryLimit,
      fallback: {
        enabled: Boolean(cfg.fallbackEnabled),
        configured: Boolean(cfg.fallbackProvider) && Boolean(cfg.fallbackModel),
        provider: cfg.fallbackProvider ?? null,
        model: cfg.fallbackModel ?? null,
        reasoningEffort: cfg.fallbackReasoningEffort ?? null,
      },
    };

    if (fieldSet.has('config')) {
      payload.config = includeReportConfig ? buildFullConfig(cfg) : buildCoreConfig(cfg);
    }
    if (fieldSet.has('workspaces')) {
      const allWorkspaces = dshAdapter.listWorkspaces();
      const filtered = filterWorkspacesByCwd(allWorkspaces, cwdKey);
      payload.workspaces = filtered.workspaces;
      if (filtered.filtered) {
        payload.workspacesFilteredByCwd = true;
        payload.totalWorkspaces = filtered.total;
      }
    }
    if (fieldSet.has('sessions') && isValidConversationId(queryConvId)) {
      const conversationSessions = findConvSessions(ctx, sessionTrackers, queryConvId, cwdKey);
      if (conversationSessions.length > 0) payload.conversationSessions = conversationSessions;
    }
    if (fieldSet.has('mcp')) payload.mcpServers = dshAdapter.discoverConfiguredMcpServers();
    if (fieldSet.has('skills')) {
      payload.skills = await dshAdapter.discoverInstalledSkills({
        cwd: queryCwd,
        presetId: cfg.defaultAgentPreset,
      });
    }
    if (fieldSet.has('models')) {
      try {
        payload.models = await dshAdapter.readModelCatalog();
      } catch (err) {
        payload.models = null;
        payload.modelsError = err instanceof Error ? err.message : String(err);
      }
    }
    if (fieldSet.has('locks')) {
      payload.cwdLocks = activeTrackers
        .filter((t) => t.accessMode === 'write' && t.cwd)
        .filter((t) => !cwdKey || normalizeCwdKey(t.cwd) === cwdKey)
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
    }
    if (fieldSet.has('reports')) payload.reports = buildReportCapabilities(cfg);
    return payload;
  }

  return async (req, res) => {
    const activePort = getActivePort();
    const url = new URL(req.url || '/', `http://${host}:${activePort}`);
    const versionInfo = dshAdapter.getVersionStatus();

    const isHealthRoute = req.method === 'GET' && url.pathname === '/health';
    const isCapabilitiesRoute = req.method === 'GET' && url.pathname === '/capabilities';
    if (isHealthRoute || isCapabilitiesRoute) {
      const authHeader = req.headers.authorization;
      // 仅无 Authorization 头的 /health 允许匿名极简探活，不做任何 tracker/目录/模型查询
      if (isHealthRoute && authHeader === undefined) {
        sendJson(res, 200, {
          ok: true,
          bridge: 'dsh-live-bridge',
          version: bridgeVersion,
          dshVersion: versionInfo.dshVersion,
          minVersion: versionInfo.minVersion,
          testedMaxVersion: versionInfo.testedMaxVersion,
          authRequired: true,
          ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
        });
        return;
      }
      if (!verifyToken(authHeader, token)) {
        sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        return;
      }
      try {
        const payload = await buildCapabilitiesPayload(url, activePort, versionInfo);
        sendJson(res, 200, payload);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        logger?.warn?.(`dsh-live-bridge 能力查询失败 [${url.pathname}]: ${msg}`);
        sendJson(res, 500, {
          ok: false,
          error: msg,
          ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
        });
      }
      return;
    }

    // 其余所有接口强制校验本机 Bearer Token
    if (!verifyToken(req.headers.authorization, token)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid bridge token' });
      return;
    }

    try {
      // 1. 列出桌面端所有实时可用模型与已注册工作区
      if (req.method === 'GET' && url.pathname === '/models') {
        const catalog = await dshAdapter.readModelCatalog();
        const workspaces = dshAdapter.listWorkspaces();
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

      // 2. 查询指定会话的实时运行状态或最终结果（支持 waitMs 长轮询与 WAITING_INPUT / STALLED 立即唤醒）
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
            const afterInputId = url.searchParams.get('afterInputId');
            if (before.waitingInput && tracker.inputId !== afterInputId) {
              sendJson(res, 200, buildRunningSnapshot(tracker, logger, 'WAITING_INPUT'));
              return;
            }
            if (before.stalled) {
              sendJson(res, 200, buildRunningSnapshot(tracker, logger, 'STALLED'));
              return;
            }
            if (waitMs > 0) {
              let timer;
              const stallWaiter = createStallWaiter(tracker, afterInputId);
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

        const liveAgent = dshAdapter.getLiveAgent(sessionId);
        if (liveAgent) {
          const isRunning = liveAgent.status === 'running';
          const effectiveCwd = liveAgent.session?.header?.cwd ?? null;
          const workspace = await dshAdapter.resolveWorkspaceForCwd(effectiveCwd, false);
          const { summary: rawSummary, toolCounts, toolCallTotal, endReason, extractWarning } =
            dshAdapter.extractTurnResult(liveAgent.session, 0, logger, !isRunning);
          const status = detectResultStatus(isRunning ? 'running' : 'idle', endReason, rawSummary);
          const liveTitle = dshAdapter.readSessionTitle(liveAgent.session).title;
          const cfg = getCfg();
          const offload = isRunning
            ? {
                summary: rawSummary,
                reportPath: null,
                summaryOffloaded: false,
                rawSummaryChars: rawSummary.length,
                offloadWarning: null,
              }
            : offloadLongSummary({
                rawSummary,
                sessionId,
                cwd: effectiveCwd,
                title: liveTitle,
                workspaceTitle: workspace?.title ?? null,
                inlineLimit: cfg.inlineSummaryLimit,
                reportDir: resolveReportDir(cfg.reportDir),
                fileNameTemplate: cfg.reportFileNameTemplate,
                groupByWorkspace: cfg.reportGroupByWorkspace,
                headLimit: cfg.offloadHeadChars,
                tailLimit: cfg.offloadTailChars,
                maxReportFiles: cfg.maxReportFiles,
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

      // 3. 派发任务并实时归属到匹配工作区
      if (req.method === 'POST' && url.pathname === '/run') {
        const body = await readJsonBody(req);
        const task = typeof body.task === 'string' ? body.task.trim() : '';
        if (!task) {
          sendJson(res, 400, { ok: false, error: '缺少必填字段 task' });
          return;
        }
        const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? path.resolve(body.cwd.trim()) : undefined;
        const wait = body.wait !== false;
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
        const requestedPreset =
          typeof body.agentPreset === 'string' && body.agentPreset.trim()
            ? body.agentPreset.trim()
            : cfg.defaultAgentPreset;

        const t0 = Date.now();
        const workspace = await dshAdapter.resolveWorkspaceForCwd(cwd, autoCreateWorkspace);
        const effectiveCwd = workspace?.path ?? cwd;
        const cwdKey = normalizeCwdKey(effectiveCwd);

        const holder = findActiveWriteLock(sessionTrackers, pendingWriteCwds, cwdKey, null, refreshTrackerActivity);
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

          if (sourceConversationId && !forceNewSession) {
            const candidates = findConvSessions(ctx, sessionTrackers, sourceConversationId, cwdKey);
            const { candidate: idleCandidate, reason: skipReason } = pickReusableCandidate(candidates, cfg);
            if (skipReason && skipReason !== 'autoReuseSession=false') extraWarnings.push(`会话复用策略：${skipReason}`);
            if (idleCandidate) {
              try {
                const resolved = await dshAdapter.resolveAgent(idleCandidate.sessionId);
                const candidateAgent = resolved.error ? null : resolved.agent;
                if (candidateAgent && candidateAgent.status !== 'running') {
                  sessionId = idleCandidate.sessionId;
                  agent = candidateAgent;
                  reusedSession = true;
                  effectivePreset = candidateAgent.session?.header?.agentPreset ?? requestedPreset;
                  sessionTitle =
                    dshAdapter.readSessionTitle(candidateAgent.session).title || idleCandidate.title || finalTitle;
                }
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                extraWarnings.push(`尝试续写原关联会话 ${idleCandidate.sessionId} 失败（${msg}），已自动新建会话。`);
              }
            }
          }

          if (!reusedSession) {
            const created = await dshAdapter.createSession({
              ...(workspace ? { workspaceId: workspace.id } : cwd ? { cwd } : {}),
              agentPreset: requestedPreset,
            });
            sessionId = created.sessionId;
            effectivePreset = created.agentPreset ?? requestedPreset;

            const resolved = await dshAdapter.resolveAgent(sessionId);
            agent = resolved.agent;
            if (!agent) {
              throw new Error(`无法解析已创建会话的 Agent 实例: ${sessionId}`);
            }

            if (finalTitle) {
              try {
                await dshAdapter.renameSession(sessionId, finalTitle);
              } catch {
                // 标题设置失败不影响执行
              }
            }
            sessionTitle = finalTitle;
          }

          const modelWarning = await applyModelOverride(agent, body, { applyDefaults: !reusedSession });
          if (modelWarning) extraWarnings.push(modelWarning);

          const readOnlyBaseline = accessMode === 'read-only' ? await captureReadOnlyBaseline(effectiveCwd) : null;
          const startSeq = agent.session?.seq ?? 0;
          const ac = new AbortController();
          await dshAdapter.promptSession(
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
            bridgeQuestions: questionListenerRegistered && body.bridgeQuestions === true,
            ctx,
            readModelCatalog: dshAdapter.readModelCatalog,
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
            streamHeartbeatSec: cfg.streamHeartbeatSec,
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

        if (!wait) {
          sendJson(res, 200, buildRunningSnapshot(tracker, logger, 'RUNNING'));
          return;
        }
        sendJson(res, 200, await waitForTurnOutcome(tracker, timeoutMs, logger));
        return;
      }

      // 4. 在同一会话中原地续聊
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
        if (prevTracker?.question) {
          sendJson(res, 409, { ok: false, error: '原生提问仍在等待，请使用 dsh_answer 作答或转交桌面。' });
          return;
        }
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
        const accessModeResolved = resolveAccessMode(
          body.accessMode,
          prevTracker?.accessMode ?? cfg.defaultAccessMode,
        );
        const accessMode = accessModeResolved.mode;
        const t0 = Date.now();

        const resolved = await dshAdapter.resolveAgent(sessionId);
        if (resolved.error) {
          throw new Error(resolved.error?.message || `无法恢复会话 ${sessionId}`);
        }
        const agent = resolved.agent;
        if (!agent) {
          throw new Error(`未找到或无法恢复会话: ${sessionId}`);
        }

        const effectiveCwd = body.cwd ? path.resolve(body.cwd) : agent.session?.header?.cwd;
        const workspace = await dshAdapter.resolveWorkspaceForCwd(effectiveCwd, false);
        const resolvedCwd = workspace?.path ?? effectiveCwd;
        const cwdKey = normalizeCwdKey(resolvedCwd);

        let concurrencyWarning = null;
        const holder = findActiveWriteLock(
          sessionTrackers,
          pendingWriteCwds,
          cwdKey,
          sessionId,
          refreshTrackerActivity,
        );
        if (holder) {
          if (accessMode === 'write') {
            sendWriteLockConflict(res, resolvedCwd || 'unknown', holder, versionInfo);
            return;
          }
          concurrencyWarning =
            `同目录当前存在活跃写任务 ${holder.sessionId}${holder.title ? `「${holder.title}」` : ''}，` +
            `本次 read-only 续聊读取到的文件内容可能正处于变更中。`;
        }

        const existingTitle = prevTracker?.title || dshAdapter.readSessionTitle(agent.session).title || null;
        const parsedTitle = parseTitleSourceTag(existingTitle);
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
          const modelWarning = await applyModelOverride(agent, body, { applyDefaults: false });
          const resumeWarnings = [concurrencyWarning, accessModeResolved.warning, modelWarning].filter(Boolean);

          const readOnlyBaseline = accessMode === 'read-only' ? await captureReadOnlyBaseline(resolvedCwd) : null;
          const startSeq = agent.session?.seq ?? 0;
          const ac = new AbortController();
          await dshAdapter.promptSession(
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
            bridgeQuestions: questionListenerRegistered && body.bridgeQuestions === true,
            ctx,
            readModelCatalog: dshAdapter.readModelCatalog,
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
            streamHeartbeatSec: cfg.streamHeartbeatSec,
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
        sendJson(res, 200, await waitForTurnOutcome(tracker, timeoutMs, logger));
        return;
      }

      if (req.method === 'POST' && url.pathname === '/answer') {
        const body = await readJsonBody(req);
        const result = answerQuestion(sessionTrackers.get(body.sessionId), body);
        sendJson(res, result.ok ? 200 : 409, result);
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
        const result = dshAdapter.cancelSession(sessionId);
        tracker?.question?.settle(null, true);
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
  };
}
