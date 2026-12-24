/**
 * DSH 本地持久化只读解析模块（零外部依赖，仅用于无界面模式）
 *
 * 作用：
 * 1. 只读解析 `$DSH_HOME/storages/workspace.json`（兼容 v3 `tables.environments` 多目录与旧版 `ws.path`），
 *    供无界面模式列出已注册工作区、按 cwd 过滤与精准匹配归属工作区；
 * 2. 只读扫描并解压 `$DSH_HOME/sessions/.../session.v4.jsonl.zstd`（使用 Node 22 原生 `zlib.zstdDecompressSync`
 *    按 zstd 帧魔数分帧解压，并兼容未压缩 `.jsonl`），复原离线历史会话的最后一轮状态与全量对话上下文。
 *
 * 约束：本模块严格只读，绝不直接改写 DSH 底层存储文件。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { DSH_HOME_PATH } from './dsh-home.js';
import {
  extractSessionHistory,
  extractTurnResult,
  findLastTurnStartSeq,
  readSessionTitle,
} from './dsh-adapter.js';
import { normalizeCwdKey } from './session-manager.js';

/** zstd 帧魔数：0xFD2FB528（小端字节序 28 B5 2F FD） */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * 只读解析 `$DSH_HOME/storages/workspace.json`，返回按展示顺序排列的已注册工作区摘要列表。
 * @returns {Array<{id: string, title: string, path: string|null, paths?: string[], sessionIds: string[]}>}
 */
export function readStoredWorkspaces(dshHome = DSH_HOME_PATH) {
  const filePath = path.join(dshHome, 'storages', 'workspace.json');
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '').trim();
    if (!raw) return [];
    const data = JSON.parse(raw);
    const wsTable = data?.tables?.workspaces;
    const envTable = data?.tables?.environments;
    if (!wsTable || typeof wsTable !== 'object') return [];

    const orderedIds = Array.isArray(data?.global?.workspaceIds)
      ? data.global.workspaceIds.filter((id) => typeof id === 'string' && Object.hasOwn(wsTable, id))
      : Object.keys(wsTable);
    const seenIds = new Set(orderedIds);
    for (const id of Object.keys(wsTable)) {
      if (!seenIds.has(id)) orderedIds.push(id);
    }

    const result = [];
    for (const id of orderedIds) {
      const ws = wsTable[id];
      if (!ws || typeof ws !== 'object') continue;
      const dirs = [];
      const seenDirKeys = new Set();
      const pushDir = (candidate) => {
        if (typeof candidate !== 'string' || !candidate.trim()) return;
        const trimmed = candidate.trim();
        const key = normalizeCwdKey(trimmed);
        if (!key || seenDirKeys.has(key)) return;
        seenDirKeys.add(key);
        dirs.push(trimmed);
      };

      const envId = typeof ws.defaultEnvironmentId === 'string' ? ws.defaultEnvironmentId : '';
      const env = envId && envTable && typeof envTable === 'object' ? envTable[envId] : null;
      if (Array.isArray(env?.resources)) {
        for (const res of env.resources) {
          if (res?.kind === 'dir') pushDir(res.path);
        }
      }
      if (dirs.length === 0) pushDir(ws.path);

      result.push({
        id,
        title: typeof ws.title === 'string' && ws.title.trim() ? ws.title.trim() : id,
        path: dirs[0] ?? null,
        ...(dirs.length > 1 ? { paths: dirs } : {}),
        sessionIds: Array.isArray(ws.sessionIds) ? ws.sessionIds.filter((s) => typeof s === 'string') : [],
      });
    }
    return result;
  } catch {
    return [];
  }
}

/** 按目录路径匹配已注册工作区（主目录优先，其次附加目录，最后匹配父子包含） */
export function matchStoredWorkspaceForCwd(cwd, dshHome = DSH_HOME_PATH) {
  const cwdKey = normalizeCwdKey(cwd);
  if (!cwdKey) return null;
  const workspaces = readStoredWorkspaces(dshHome);
  for (const ws of workspaces) {
    if (normalizeCwdKey(ws.path) === cwdKey) return ws;
  }
  for (const ws of workspaces) {
    if (Array.isArray(ws.paths)) {
      for (const extra of ws.paths.slice(1)) {
        if (normalizeCwdKey(extra) === cwdKey) return ws;
      }
    }
  }
  return null;
}

/** 判断两个归一化目录键是否相同或存在父子嵌套关系 */
function isSameOrNestedPathKey(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const aPrefix = a.endsWith(sep) ? a : `${a}${sep}`;
  const bPrefix = b.endsWith(sep) ? b : `${b}${sep}`;
  return a.startsWith(bPrefix) || b.startsWith(aPrefix);
}

/** 按 cwd 过滤已注册工作区（与桌面 Bridge /capabilities 保持一致） */
export function filterStoredWorkspacesByCwd(workspaces, cwd) {
  const all = Array.isArray(workspaces) ? workspaces : [];
  const cwdKey = normalizeCwdKey(cwd);
  if (!cwdKey) return { workspaces: all, filtered: false, total: all.length };
  const getPaths = (ws) => (Array.isArray(ws?.paths) && ws.paths.length > 0 ? ws.paths : ws?.path ? [ws.path] : []);
  const exact = all.filter((ws) => getPaths(ws).some((p) => normalizeCwdKey(p) === cwdKey));
  const matched =
    exact.length > 0
      ? exact
      : all.filter((ws) => getPaths(ws).some((p) => isSameOrNestedPathKey(normalizeCwdKey(p), cwdKey)));
  return { workspaces: matched, filtered: true, total: all.length };
}

/**
 * 解析规范化工作区路径：优先返回已注册工作区的精确大小写路径，其次尝试 fs.realpathSync.native，
 * 确保 Windows 盘符大小写与符号链接与 DSH workspaceRegistry 的 realpath 校验 100% 对齐。
 */
export function canonicalizeCwdForWorkspace(cwd, dshHome = DSH_HOME_PATH) {
  if (typeof cwd !== 'string' || !cwd.trim()) return '';
  const matched = matchStoredWorkspaceForCwd(cwd, dshHome);
  if (matched?.path) {
    const reqKey = normalizeCwdKey(cwd);
    if (normalizeCwdKey(matched.path) === reqKey) return matched.path;
    if (Array.isArray(matched.paths)) {
      const exactExtra = matched.paths.find((p) => normalizeCwdKey(p) === reqKey);
      if (exactExtra) return exactExtra;
    }
  }
  const resolved = path.resolve(cwd.trim());
  try {
    if (fs.existsSync(resolved)) {
      return typeof fs.realpathSync.native === 'function'
        ? fs.realpathSync.native(resolved)
        : fs.realpathSync(resolved);
    }
  } catch {
    // 目录不可访问时退回 path.resolve
  }
  return resolved;
}

/** 解压多帧拼接的 zstd 缓冲区（DSH v4 会话日志采用追加式多帧 zstd） */
export function decompressConcatenatedZstd(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return '';
  if (typeof zlib.zstdDecompressSync !== 'function') {
    throw new Error('当前 Node 运行时不支持原生 zstd 解压，无法离线读取 .zstd 会话日志');
  }
  const offsets = [];
  let idx = 0;
  while ((idx = buffer.indexOf(ZSTD_MAGIC, idx)) !== -1) {
    offsets.push(idx);
    idx += 4;
  }
  if (offsets.length === 0) {
    return zlib.zstdDecompressSync(buffer).toString('utf8');
  }
  const parts = [];
  for (let i = 0; i < offsets.length; i++) {
    const start = offsets[i];
    const end = i + 1 < offsets.length ? offsets[i + 1] : buffer.length;
    try {
      parts.push(zlib.zstdDecompressSync(buffer.subarray(start, end)).toString('utf8'));
    } catch {
      // 容忍末尾偶发未写完的半帧
    }
  }
  return parts.join('');
}

/** 在 `$DSH_HOME/sessions/<slug>/<sessionId>` 下定位指定 sessionId 的持久化日志文件 */
export function locateSessionLogFile(sessionId, dshHome = DSH_HOME_PATH) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid || sid.includes('/') || sid.includes('\\') || sid.includes('..')) return null;
  const sessionsRoot = path.join(dshHome, 'sessions');
  if (!fs.existsSync(sessionsRoot)) return null;

  const trySessionDir = (dirPath) => {
    for (const name of ['session.v4.jsonl.zstd', 'session.v3.jsonl.zstd', 'session.v4.jsonl', 'session.jsonl']) {
      const candidate = path.join(dirPath, name);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    return null;
  };

  // 先查直接子目录，再查按工作区 slug 分桶的二级目录
  const direct = trySessionDir(path.join(sessionsRoot, sid));
  if (direct) return direct;

  let slugs = [];
  try {
    slugs = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of slugs) {
    if (!entry.isDirectory()) continue;
    const found = trySessionDir(path.join(sessionsRoot, entry.name, sid));
    if (found) return found;
  }
  return null;
}

/**
 * 只读读取磁盘上任意历史 DSH 会话日志，返回 header、事件列表、最后一轮摘要与全量对话历史。
 * 绝不修改任何会话文件。
 */
export function readOfflineSessionFromDisk(sessionId, { dshHome = DSH_HOME_PATH, includeHistory = true } = {}) {
  const filePath = locateSessionLogFile(sessionId, dshHome);
  if (!filePath) return null;

  const rawBuf = fs.readFileSync(filePath);
  const text = filePath.endsWith('.zstd') ? decompressConcatenatedZstd(rawBuf) : rawBuf.toString('utf8');
  const lines = text.split(/\r?\n/);

  let header = null;
  const events = [];
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (!obj || typeof obj !== 'object') continue;
      if (!header && obj.type === 'session') {
        header = obj;
      } else {
        events.push(obj);
      }
    } catch {
      // 忽略单行解析异常
    }
  }

  const fakeSession = { header, events };
  const lastTurnSeq = findLastTurnStartSeq(fakeSession, 0);
  const turn = extractTurnResult(fakeSession, lastTurnSeq, null, true);
  const { title, lastActiveAt } = readSessionTitle(fakeSession);
  const history = includeHistory ? extractSessionHistory(fakeSession) : null;

  return {
    filePath,
    header,
    events,
    title,
    lastActiveAt,
    turn,
    history,
  };
}
