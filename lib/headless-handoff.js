/**
 * 无界面 SDK 单写者租约与桌面端安全交接队列（零外部依赖）
 *
 * 作用：
 * 1. 维护 `$DSH_HOME/.live-bridge-sdk-lease.json` 单写者租约：标记正由无界面 SDK 进程
 *    占用的 sessionId（带 PID 存活探测），防止桌面端与 SDK 双写同一会话；
 * 2. 维护 `$DSH_HOME/.live-bridge-handoff.json` 待交接队列：记录无界面 SDK 新建的
 *    非空会话，待 DSH 桌面端上线后通过宿主标准接口安全补齐来源标题与已有工作区归属，
 *    绝不直接改写 DSH 底层存储文件，也绝不重建已被移除的工作区。
 */

import fs from 'node:fs';
import path from 'node:path';
import { DSH_HOME_PATH } from './dsh-home.js';
import { formatSourceTitle, normalizeCwdKey } from './session-manager.js';

export const SDK_LEASE_FILE_NAME = '.live-bridge-sdk-lease.json';
export const HANDOFF_QUEUE_FILE_NAME = '.live-bridge-handoff.json';
export const MAX_HANDOFF_ENTRIES = 100;

export function getSdkLeasePath(dshHome = DSH_HOME_PATH) {
  return path.join(dshHome, SDK_LEASE_FILE_NAME);
}

export function getHandoffQueuePath(dshHome = DSH_HOME_PATH) {
  return path.join(dshHome, HANDOFF_QUEUE_FILE_NAME);
}

/** 判断目标 PID 是否仍在运行（跨平台；EPERM 代表进程存活但无权发信号） */
export function isPidAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function readJsonFileSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '').trim();
    if (!raw) return fallback;
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, payload) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmpPath, filePath);
  } catch {
    fs.copyFileSync(tmpPath, filePath);
    try {
      fs.unlinkSync(tmpPath);
    } catch {}
  }
}

/** 读取全部存活的 SDK 会话单写者租约（自动清理已崩溃进程的残留死锁） */
export function readActiveSdkLeases({ dshHome = DSH_HOME_PATH, checkPidAlive = isPidAlive } = {}) {
  const leasePath = getSdkLeasePath(dshHome);
  const raw = readJsonFileSafe(leasePath, null);
  const items = Array.isArray(raw?.leases) ? raw.leases : [];
  const alive = [];
  let staleCount = 0;
  for (const item of items) {
    if (!item || typeof item.sessionId !== 'string' || !item.sessionId) continue;
    if (checkPidAlive(item.pid)) {
      alive.push(item);
    } else {
      staleCount += 1;
    }
  }
  if (staleCount > 0) {
    try {
      if (alive.length > 0) {
        writeJsonAtomic(leasePath, { updatedAt: new Date().toISOString(), leases: alive });
      } else if (fs.existsSync(leasePath)) {
        fs.unlinkSync(leasePath);
      }
    } catch {
      // 清理失败不影响读路径
    }
  }
  return alive;
}

/** 查找某个 sessionId 是否正被某个存活的 SDK 进程独占持有 */
export function findActiveSdkLease(sessionId, options = {}) {
  if (typeof sessionId !== 'string' || !sessionId.trim()) return null;
  const sid = sessionId.trim();
  return readActiveSdkLeases(options).find((item) => item.sessionId === sid) ?? null;
}

/** 获取某个 sessionId 的 SDK 单写者租约；若已被其他存活进程占用则返回冲突错误 */
export function acquireSdkLease(entry, { dshHome = DSH_HOME_PATH, checkPidAlive = isPidAlive } = {}) {
  const sid = typeof entry?.sessionId === 'string' ? entry.sessionId.trim() : '';
  if (!sid) return { ok: false, error: '缺少 sessionId' };
  const pid = Number.isInteger(entry.pid) ? entry.pid : process.pid;
  const alive = readActiveSdkLeases({ dshHome, checkPidAlive });
  const existing = alive.find((item) => item.sessionId === sid);
  if (existing && existing.pid !== pid) {
    return {
      ok: false,
      conflict: existing,
      error: `会话 ${sid} 当前正由无界面 SDK 进程（PID=${existing.pid}）占用，拒绝双写`,
    };
  }
  const nextLease = {
    sessionId: sid,
    pid,
    sdkPid: Number.isInteger(entry.sdkPid) ? entry.sdkPid : null,
    cwd: entry.cwd || null,
    cwdKey: normalizeCwdKey(entry.cwd),
    agentPreset: entry.agentPreset || null,
    provider: entry.provider || null,
    model: entry.model || null,
    acquiredAt: existing?.acquiredAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
  const nextList = alive.filter((item) => item.sessionId !== sid);
  nextList.push(nextLease);
  writeJsonAtomic(getSdkLeasePath(dshHome), {
    updatedAt: new Date().toISOString(),
    leases: nextList,
  });
  return { ok: true, lease: nextLease };
}

/** 释放指定 sessionId（或指定 pid 全部）的 SDK 单写者租约 */
export function releaseSdkLease({ sessionId = null, pid = process.pid, dshHome = DSH_HOME_PATH, checkPidAlive = isPidAlive } = {}) {
  const leasePath = getSdkLeasePath(dshHome);
  const alive = readActiveSdkLeases({ dshHome, checkPidAlive });
  const next = alive.filter((item) => {
    if (sessionId) return !(item.sessionId === sessionId && (!pid || item.pid === pid));
    return item.pid !== pid;
  });
  try {
    if (next.length > 0) {
      writeJsonAtomic(leasePath, { updatedAt: new Date().toISOString(), leases: next });
    } else if (fs.existsSync(leasePath)) {
      fs.unlinkSync(leasePath);
    }
  } catch {
    // 释放写盘失败不阻断退出
  }
}

/** 读取待交接会话队列 */
export function loadHandoffQueue(dshHome = DSH_HOME_PATH) {
  const raw = readJsonFileSafe(getHandoffQueuePath(dshHome), []);
  return Array.isArray(raw) ? raw.filter((item) => item && typeof item.sessionId === 'string') : [];
}

/** 登记一条由无界面 SDK 创建/更新、待桌面端上线后安全补挂的会话记录 */
export function enqueueHeadlessHandoff(record, { dshHome = DSH_HOME_PATH } = {}) {
  const sid = typeof record?.sessionId === 'string' ? record.sessionId.trim() : '';
  if (!sid) return null;
  const list = loadHandoffQueue(dshHome).filter((item) => item.sessionId !== sid);
  const entry = {
    sessionId: sid,
    cwd: record.cwd || null,
    cwdKey: normalizeCwdKey(record.cwd),
    title: record.title || null,
    sourceConversationId: record.sourceConversationId || null,
    sourceHost: record.sourceHost || 'MCP',
    agentPreset: record.agentPreset || null,
    provider: record.provider || null,
    model: record.model || null,
    createdAt: record.createdAt || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    handedOff: false,
  };
  list.unshift(entry);
  const trimmed = list.slice(0, MAX_HANDOFF_ENTRIES);
  writeJsonAtomic(getHandoffQueuePath(dshHome), trimmed);
  return entry;
}

/**
 * 桌面端上线后的安全交接处理：
 * - 仅处理本插件记录且已释放 SDK 单写者租约的会话；
 * - 绝不自动创建或恢复已移除的工作区，仅匹配桌面已注册的工作区；
 * - 通过宿主标准接口（rename / 可选的工作区绑定接口）安全同步标题与归属，绝不直接改写存储文件。
 */
export async function reconcileHeadlessHandoffs(
  ctx,
  dshAdapter,
  { dshHome = DSH_HOME_PATH, checkPidAlive = isPidAlive, logger = null } = {},
) {
  const queue = loadHandoffQueue(dshHome);
  // 同时重试历史记录中已改名但工作区尚未挂接成功的条目（例如升级旧版接口前留下的记录）
  const pending = queue.filter(
    (item) => item && (!item.handedOff || (item.workspaceId && item.workspaceAttached === false && !item.attachRetried)),
  );
  if (pending.length === 0) return { processed: 0, deferred: 0, failed: 0 };

  let processed = 0;
  let deferred = 0;
  let failed = 0;
  let mutated = false;

  for (const item of pending) {
    // 单写者保护：若该会话仍被活跃 SDK 进程持有，延后交接，绝不抢占
    const activeLease = findActiveSdkLease(item.sessionId, { dshHome, checkPidAlive });
    if (activeLease) {
      deferred += 1;
      continue;
    }

    try {
      // 1. 仅匹配桌面已存在的工作区（autoCreateWorkspace 严格传 false，避免恢复已移除分组）
      const matchedWorkspace = item.cwd
        ? await dshAdapter.resolveWorkspaceForCwd(item.cwd, false)
        : undefined;

      // 2. 使用 DSH 官方 Workspace 实体接口 `workspace.attachSession(sessionId)` 安全归位（绝不直接改写存储文件）
      const wsRegistry = ctx?.workspaceRegistry;
      let workspaceAttached = false;
      let attachError = null;
      if (matchedWorkspace?.id && wsRegistry) {
        const wsEntity = typeof wsRegistry.get === 'function' ? wsRegistry.get(matchedWorkspace.id) : null;
        const alreadyInWorkspace =
          Array.isArray(wsEntity?.sessionIds) && wsEntity.sessionIds.includes(item.sessionId);
        if (alreadyInWorkspace) {
          workspaceAttached = true;
        } else if (typeof wsEntity?.attachSession === 'function') {
          try {
            await wsEntity.attachSession(item.sessionId);
            workspaceAttached = true;
          } catch (attachErr) {
            attachError = attachErr instanceof Error ? attachErr.message : String(attachErr);
            logger?.warn?.(
              `[dsh-live-bridge] 无界面会话 ${item.sessionId} 归属工作区 ${matchedWorkspace.id} 失败: ${attachError}`,
            );
          }
        } else if (typeof wsRegistry.attachSession === 'function') {
          await wsRegistry.attachSession(matchedWorkspace.id, item.sessionId);
          workspaceAttached = true;
        }
      }

      // 3. 通过宿主标准 rename 接口补齐来源标题（区分 SDK 默认标题与插件来源标题）
      if (item.title && typeof dshAdapter.renameSession === 'function') {
        const expectedTitle = formatSourceTitle(item.title, item.sourceConversationId, item.sourceHost || 'MCP');
        await dshAdapter.renameSession(item.sessionId, expectedTitle);
      }

      const needsWorkspaceAttach = Boolean(matchedWorkspace?.id);
      if (needsWorkspaceAttach && !workspaceAttached) {
        // 已有明确报错（如 header.cwd 与工作区目录不匹配）标记已重试避免死循环，同时记录原因供诊断
        item.attachRetried = true;
        item.attachError = attachError || '当前宿主工作区实体未暴露 attachSession 接口';
        item.handedOff = true;
      } else {
        item.handedOff = true;
        delete item.attachError;
      }
      item.handedOffAt = new Date().toISOString();
      item.workspaceId = matchedWorkspace?.id || null;
      item.workspaceAttached = workspaceAttached;
      mutated = true;
      processed += 1;
    } catch (err) {
      failed += 1;
      const msg = err instanceof Error ? err.message : String(err);
      logger?.warn?.(`[dsh-live-bridge] 无界面会话 ${item.sessionId} 桌面交接失败（稍后重试）: ${msg}`);
    }
  }

  if (mutated) {
    // 仅保留未交接项与最近 30 条已交接记录供诊断
    const remainingPending = queue.filter((i) => !i.handedOff);
    const recentDone = queue.filter((i) => i.handedOff).slice(0, 30);
    writeJsonAtomic(getHandoffQueuePath(dshHome), [...remainingPending, ...recentDone]);
  }

  return { processed, deferred, failed };
}
