/**
 * Loopback HTTP 桥接路由、鉴权与运行时端口发现模块
 *
 * 作用：处理 127.0.0.1 HTTP 桥接服务的令牌生成/校验、端口发现文件维护、
 * JSON 编解码及 /health、/capabilities、/models、/status、/run、/resume、/answer、/cancel 路由分发；
 * 任务派发/查询/取消核心逻辑委托 lib/task-service.js。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { answerQuestion } from './question-bridge.js';
import { DSH_HOME_PATH } from './dsh-home.js';
import { resolveReportDir } from './report-naming.js';
import { resolveEffectiveStreamHeartbeatSec } from './config-store.js';
import {
  findConvSessions,
  isValidConversationId,
  normalizeCwdKey,
} from './session-manager.js';
import { collectReportStats } from './report-store.js';
import {
  isStreamActivityMonitorAvailable,
  refreshTrackerActivity,
} from './turn-executor.js';
import { createTaskService, MAX_STATUS_WAIT_MS } from './task-service.js';

/** 默认监听地址与端口（固定 loopback，避免与 DSH 动态 Web GUI 端口冲突） */
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 24810;

export { MAX_STATUS_WAIT_MS };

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
    includeSessionHistoryDefault: cfg.includeSessionHistoryDefault !== false,
    defaultAccessMode: cfg.defaultAccessMode,
    fallbackEnabled: cfg.fallbackEnabled,
    fallbackProvider: cfg.fallbackProvider,
    fallbackModel: cfg.fallbackModel,
    fallbackReasoningEffort: cfg.fallbackReasoningEffort,
    headlessMode: cfg.headlessMode ?? 'off',
    headlessIdleMinutes: cfg.headlessIdleMinutes ?? 10,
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

/** 按 cwd 过滤工作区（兼容单目录与多目录）：优先精确匹配任一目录，未命中再匹配父子目录归属 */
function filterWorkspacesByCwd(workspaces, cwdKey) {
  const all = Array.isArray(workspaces) ? workspaces : [];
  if (!cwdKey) return { workspaces: all, filtered: false, total: all.length };
  const getWsPaths = (ws) =>
    Array.isArray(ws?.paths) && ws.paths.length > 0 ? ws.paths : ws?.path ? [ws.path] : [];
  const exact = all.filter((ws) => getWsPaths(ws).some((p) => normalizeCwdKey(p) === cwdKey));
  const matched =
    exact.length > 0
      ? exact
      : all.filter((ws) => getWsPaths(ws).some((p) => isSameOrNestedPath(normalizeCwdKey(p), cwdKey)));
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
  const taskService = createTaskService({
    ctx,
    dshAdapter,
    getCfg,
    sessionTrackers,
    pendingWriteCwds,
    applyModelOverride,
    questionListenerRegistered,
    logger,
  });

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

      // 2. 查询指定会话或任务的实时运行状态/最终结果（支持 waitMs 长轮询与 WAITING_INPUT / STALLED 立即唤醒）
      if (req.method === 'GET' && url.pathname === '/status') {
        const result = await taskService.status({
          sessionId: url.searchParams.get('sessionId') || '',
          taskId: url.searchParams.get('taskId') || '',
          waitMs: url.searchParams.get('waitMs') || '0',
          afterInputId: url.searchParams.get('afterInputId'),
          includeHistory: url.searchParams.has('includeHistory')
            ? url.searchParams.get('includeHistory')
            : undefined,
        });
        sendJson(res, result.statusCode, result.payload);
        return;
      }

      // 3. 派发任务并实时归属到匹配工作区
      if (req.method === 'POST' && url.pathname === '/run') {
        const body = await readJsonBody(req);
        const result = await taskService.run(body);
        sendJson(res, result.statusCode, result.payload);
        return;
      }

      // 4. 在同一会话中原地续聊
      if (req.method === 'POST' && url.pathname === '/resume') {
        const body = await readJsonBody(req);
        const result = await taskService.resume(body);
        sendJson(res, result.statusCode, result.payload);
        return;
      }


      if (req.method === 'POST' && url.pathname === '/answer') {
        const body = await readJsonBody(req);
        const result = answerQuestion(sessionTrackers.get(body.sessionId), body);
        sendJson(res, result.ok ? 200 : 409, result);
        return;
      }

      // 5. 取消运行中的指定会话轮次或指定任务
      if (req.method === 'POST' && url.pathname === '/cancel') {
        const body = await readJsonBody(req);
        const result = await taskService.cancel(body);
        sendJson(res, result.statusCode, result.payload);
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
