/**
 * 会话管理模块
 *
 * 作用：负责目录键归一化、访问模式与超时参数校验、双向溯源标题解析与格式化、
 * 来源会话 -> DSH sessionId 持久化复用映射、候选会话挑选及同目录写锁检测。
 */

import fs from 'node:fs';
import path from 'node:path';
import { DSH_HOME_PATH } from './dsh-home.js';
import { DEFAULT_CONFIG } from './config-store.js';
import { listLiveAgents, readSessionTitle } from './dsh-adapter.js';

/** 来源会话 ID -> DSH sessionId 轻量持久化映射文件（跨 DSH 重启仍可续写原会话） */
export const CONV_SESSION_MAP_PATH = path.join(DSH_HOME_PATH, '.live-bridge-conv-map.json');

/**
 * 单个 `<来源>:<会话ID>` 标签的形状。
 * 会话 ID 限定为 id-ish 字符，避免把「Antigravity: 某个中文标题」误判成标签。
 */
const SOURCE_TAG_PATTERN = /^([^\s:：]{1,64})\s*[:：]\s*([^\s]+)$/;
const CONV_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const HOST_NAME_PATTERN = /^[A-Za-z0-9._\u4e00-\u9fa5-]+$/;

function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 统一目录键格式，供同目录并发写锁与复用作用域比对使用。
 * Windows 大小写不敏感统一小写；macOS/Linux 保持 POSIX 语义。
 */
export function normalizeCwdKey(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim()) return null;
  const resolved = path.resolve(cwd.trim());
  if (process.platform === 'win32') {
    return resolved.toLowerCase().replace(/[\\/]+$/u, '');
  }
  if (resolved.length <= 1) return resolved;
  return resolved.replace(/\/+$/u, '');
}

/** 解析访问模式：默认 write（独占写锁），仅显式传 read-only 时允许共享只读并发 */
export function normalizeAccessMode(mode) {
  return mode === 'read-only' ? 'read-only' : 'write';
}

/**
 * 解析单次请求的访问模式：未传时采用配置默认值；显式传非法值时回退默认值并给出告警。
 * @returns {{mode: 'write'|'read-only', warning: string|null}}
 */
export function resolveAccessMode(rawValue, fallback) {
  const fallbackMode = fallback === 'read-only' ? 'read-only' : 'write';
  if (rawValue === undefined || rawValue === null || rawValue === '') return { mode: fallbackMode, warning: null };
  if (rawValue === 'write' || rawValue === 'read-only') return { mode: rawValue, warning: null };
  return {
    mode: fallbackMode,
    warning: `请求传入的 accessMode「${String(rawValue)}」非法（只能是 write / read-only），已改用 ${fallbackMode}`,
  };
}

export function normalizeReasoningEffort(value) {
  return typeof value === 'string' ? value.trim() || null : null;
}

/** 解析卡死判定秒数：0 表示关闭；正数按 5~3600 秒范围裁剪；未传沿用默认值 */
export function parseStallTimeoutSec(value, fallback = DEFAULT_CONFIG.defaultStallTimeoutSec) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0) return 0;
  return Math.max(5, Math.min(3600, Math.round(n)));
}

/** 解析待审批/提问弹窗快速唤醒秒数：0 表示关闭（沿用卡死阈值）；正数按 1~3600 秒范围裁剪 */
export function parsePendingInputNotifySec(value, fallback = DEFAULT_CONFIG.pendingInputNotifySec) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0) return 0;
  return Math.max(1, Math.min(3600, Math.round(n)));
}

/**
 * 解析单个 token 是否为 `<来源>:<会话ID>`，排除 URL（`http://`）与 Windows 盘符（`C:\`）。
 * @returns {{host: string, convId: string}|null}
 */
export function parseSourceTagToken(token) {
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
 * 解析会话标题里的来源标签，兼容纯标签、新格式后缀与旧格式前缀。
 * @returns {{host: string, convId: string, rest: string, format: 'tag'|'suffix'|'prefix'}|null}
 */
export function parseTitleSourceTag(title) {
  const text = typeof title === 'string' ? title.trim() : '';
  if (!text) return null;

  const pure = parseSourceTagToken(text);
  if (pure) return { ...pure, rest: '', format: 'tag' };

  const parts = text.split(/\s+/);
  if (parts.length >= 2) {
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
 * 规范化 DSH 会话标题为 `<标题> <来源>:<会话ID>`（无标题时仅 `<来源>:<会话ID>`）。
 * 清理重复后缀、旧前缀与历史裸 `Antigravity:`，避免叠字。
 */
export function formatSourceTitle(rawTitle, sourceConversationId, host) {
  const convId = typeof sourceConversationId === 'string' ? sourceConversationId.trim() : '';
  const effectiveConvId = convId || 'unknown';
  const tag = `${host}:${effectiveConvId}`;
  const baseTitle = typeof rawTitle === 'string' ? rawTitle.trim() : '';
  if (!baseTitle) return tag;

  let cleaned = baseTitle;
  const parsed = parseTitleSourceTag(cleaned);
  if (parsed) {
    const sameConversation = parsed.convId === effectiveConvId;
    const legacyHost = /^antigravity$/i.test(parsed.host);
    if (sameConversation || legacyHost) cleaned = parsed.rest;
  }

  cleaned = cleaned.replace(new RegExp(`^${escapeRegExp(host)}\\s*[:：]\\s*`, 'i'), '').trim();
  cleaned = cleaned.replace(/^Antigravity\s*[:：]\s*/i, '').trim();

  if (!cleaned || cleaned === tag) return tag;
  return `${cleaned} ${tag}`;
}

/** 校验并规范化调用来源宿主标识；缺省回退为 MCP */
export function resolveSourceHost(rawValue) {
  const fallbackHost = 'MCP';
  if (typeof rawValue !== 'string') return { host: fallbackHost, warning: null };
  const trimmed = rawValue.trim();
  if (!trimmed) return { host: fallbackHost, warning: null };
  if (/[:：\s]/.test(trimmed) || trimmed.length > 64) {
    return {
      host: fallbackHost,
      warning: `请求传入的 sourceHost「${trimmed}」非法（不能含冒号/空白且不超过 64 字符），已改用 ${fallbackHost}`,
    };
  }
  return { host: trimmed, warning: null };
}

/** 判断来源会话 ID 是否有效（排除缺省降级值 unknown，防止不同老会话串台） */
export function isValidConversationId(convId) {
  if (typeof convId !== 'string') return false;
  const trimmed = convId.trim();
  return Boolean(trimmed) && trimmed.toLowerCase() !== 'unknown';
}

/** 读取本机持久化来源会话 -> DSH sessionId 映射列表 */
export function loadConvSessionMap() {
  try {
    if (!fs.existsSync(CONV_SESSION_MAP_PATH)) return [];
    const raw = JSON.parse(fs.readFileSync(CONV_SESSION_MAP_PATH, 'utf8'));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

/** 记录或刷新来源会话与 DSH sessionId 的映射（仅保留最近 maxEntries 条） */
export function recordConvSessionMapping({
  sourceConversationId,
  sessionId,
  cwd,
  title,
  workspaceTitle,
  sourceHost,
  maxEntries,
}) {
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

/** 清空会话复用映射缓存（删除映射文件，内存 tracker 不受影响） */
export function clearConvMapFile() {
  const before = loadConvSessionMap().length;
  try {
    if (fs.existsSync(CONV_SESSION_MAP_PATH)) fs.unlinkSync(CONV_SESSION_MAP_PATH);
  } catch (err) {
    throw new Error(`清空会话复用映射失败：${err instanceof Error ? err.message : String(err)}`);
  }
  return { path: CONV_SESSION_MAP_PATH, removedEntries: before };
}

/**
 * 按 sourceConversationId（可选过滤同目录 cwdKey）查找已关联的 DSH 会话列表（按最近活跃降序）。
 * 综合本机持久化映射、内存 tracker 与在世 Agent 标题来源标签三重来源；
 * 传入 sourceHost 时跳过已知宿主不一致的候选，避免跨编排端串用会话。
 */
export function findConvSessions(ctx, trackers, sourceConversationId, cwdKey = null, sourceHost = null) {
  if (!isValidConversationId(sourceConversationId)) return [];
  const convId = sourceConversationId.trim();
  const hostFilter =
    typeof sourceHost === 'string' && sourceHost.trim() ? sourceHost.trim().toLowerCase() : null;
  const hostAllowed = (entryHost) => {
    if (!hostFilter) return true;
    if (!entryHost) return true;
    return String(entryHost).trim().toLowerCase() === hostFilter;
  };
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
        sourceHost: entry.sourceHost || prev?.sourceHost || null,
        state: entry.state || prev?.state || 'IDLE',
        updatedAt: entry.updatedAt || prev?.updatedAt || 0,
      });
    }
  };

  for (const item of loadConvSessionMap()) {
    if (item?.sourceConversationId !== convId) continue;
    if (!hostAllowed(item.sourceHost)) continue;
    upsert({
      sessionId: item.sessionId,
      cwd: item.cwd,
      cwdKey: item.cwdKey || normalizeCwdKey(item.cwd),
      title: item.title,
      sourceHost: item.sourceHost,
      state: 'IDLE',
      updatedAt: item.updatedAt || 0,
    });
  }

  for (const tr of trackers.values()) {
    if (tr.sourceConversationId !== convId) continue;
    if (!hostAllowed(tr.sourceHost)) continue;
    upsert({
      sessionId: tr.sessionId,
      cwd: tr.cwd,
      cwdKey: tr.cwdKey,
      title: tr.title,
      sourceHost: tr.sourceHost,
      state: tr.state,
      updatedAt: tr.finishedAt || tr.lastActivityAt || tr.startedAt || 0,
    });
  }

  try {
    for (const agent of listLiveAgents(ctx)) {
      const header = agent?.session?.header;
      const sid = header?.id || agent?.session?.id || agent?.id;
      if (!sid) continue;
      const { title, lastActiveAt } = readSessionTitle(agent?.session);
      const parsed = parseTitleSourceTag(title);
      if (!parsed || parsed.convId !== convId) continue;
      if (!hostAllowed(parsed.host)) continue;
      const aCwd = header?.cwd || null;
      upsert({
        sessionId: sid,
        cwd: aCwd,
        cwdKey: normalizeCwdKey(aCwd),
        title,
        sourceHost: parsed.host,
        state: agent.status === 'running' ? 'RUNNING' : 'IDLE',
        updatedAt: lastActiveAt || 0,
      });
    }
  } catch {
    // 忽略扫描异常
  }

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
 * @returns {{candidate: object|null, reason: string|null}}
 */
export function pickReusableCandidate(candidates, cfg) {
  if (!cfg.autoReuseSession) return { candidate: null, reason: 'autoReuseSession=false' };
  const idle = candidates.find((c) => c.state !== 'RUNNING');
  if (!idle) return { candidate: null, reason: candidates.length > 0 ? '关联会话均在运行中' : null };
  const maxIdleMs = Number(cfg.reuseMaxIdleMinutes) > 0 ? Number(cfg.reuseMaxIdleMinutes) * 60_000 : 0;
  if (maxIdleMs > 0) {
    const updatedAt = Number(idle.updatedAt) || 0;
    if (!updatedAt) {
      return {
        candidate: null,
        reason: `无法确认会话 ${idle.sessionId} 的最近活跃时间，已按复用有效期 ${cfg.reuseMaxIdleMinutes} 分钟新建会话`,
      };
    }
    if (Date.now() - updatedAt > maxIdleMs) {
      return {
        candidate: null,
        reason: `会话 ${idle.sessionId} 空闲已超过复用有效期 ${cfg.reuseMaxIdleMinutes} 分钟，已新建会话`,
      };
    }
  }
  return { candidate: idle, reason: null };
}

/**
 * 查找同目录下当前持有独占写锁的运行中任务（含短时创建竞态占位）。
 * 可传入 refreshActivity 回调以同步刷新目标 tracker 的卡死状态。
 */
export function findActiveWriteLock(trackers, pendingWriteCwds, cwdKey, excludeSessionId = null, refreshActivity = null) {
  if (!cwdKey) return null;
  for (const tr of trackers.values()) {
    if (
      tr.state === 'RUNNING' &&
      tr.accessMode === 'write' &&
      tr.cwdKey === cwdKey &&
      tr.sessionId !== excludeSessionId
    ) {
      const activity =
        typeof refreshActivity === 'function'
          ? refreshActivity(tr)
          : { idleMs: Math.max(0, Date.now() - (tr.lastActivityAt || tr.startedAt)), stalled: Boolean(tr.stalled) };
      return {
        sessionId: tr.sessionId,
        title: tr.title || null,
        cwd: tr.cwd,
        elapsedMs: Date.now() - tr.startedAt,
        stalled: Boolean(activity.stalled),
        idleSec: Math.round((activity.idleMs || 0) / 1000),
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
