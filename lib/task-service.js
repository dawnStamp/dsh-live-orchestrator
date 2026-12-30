/**
 * 共享任务服务
 *
 * 作用：统一 /run、/resume、/status、/cancel 的任务参数解析、权限模式、写锁、
 * 基线采集、提示词组装、来源映射、tracker 启动与报告参数；
 * 维护 taskId 任务注册表，支持按任务查询/等待/取消与 idempotencyKey 防重复执行。
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { withAccessProtocol } from './access-protocol.js';
import { findActiveSdkLease } from './headless-handoff.js';
import { resolveReportDir } from './report-naming.js';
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
import { collectGitDiffStat, offloadLongSummary } from './report-store.js';
import { captureWorkspaceBaseline, markDiffStatUnclassified } from './workspace-baseline.js';
import {
  buildRunningSnapshot,
  createStallWaiter,
  detectResultStatus,
  refreshTrackerActivity,
  startTurnTracker,
  waitForTurnOutcome,
} from './turn-executor.js';

/** GET /status 长轮询单次最大阻塞等待上限（毫秒） */
export const MAX_STATUS_WAIT_MS = 60_000;

/** 内存任务注册表最多保留的任务数 */
export const MAX_TASK_ENTRIES = 200;

/** 幂等键防重复执行的有效期（毫秒） */
export const TASK_IDEMPOTENCY_TTL_MS = 30 * 60 * 1000;

/** 生成任务 ID：task_ + 短 UUID */
export function generateTaskId() {
  return `task_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

/** 规范化幂等键：空值视为未传 */
export function normalizeIdempotencyKey(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

/** 解析执行参数：/run 以配置默认值为准，/resume 优先继承上一轮 tracker */
export function resolveExecutionParams(body, cfg, prevTracker = null) {
  const timeoutMs =
    Number.isInteger(body.timeoutMs) && body.timeoutMs > 0 ? body.timeoutMs : cfg.defaultTimeoutSec * 1000;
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
  const accessModeResolved = resolveAccessMode(body.accessMode, prevTracker?.accessMode ?? cfg.defaultAccessMode);
  return {
    timeoutMs,
    stallTimeoutSec,
    pendingInputNotifySec,
    inlineSummaryLimit,
    accessMode: accessModeResolved.mode,
    accessModeWarning: accessModeResolved.warning,
  };
}

/** 报告落盘参数统一组装，避免各入口分别读取配置字段 */
export function buildReportOptions(cfg) {
  return {
    reportDir: resolveReportDir(cfg.reportDir),
    fileNameTemplate: cfg.reportFileNameTemplate,
    groupByWorkspace: cfg.reportGroupByWorkspace,
    headLimit: cfg.offloadHeadChars,
    tailLimit: cfg.offloadTailChars,
    maxReportFiles: cfg.maxReportFiles,
  };
}

/** 组装最终投递提示词：所有入口共用此处，避免重复追加访问约束 */
export function buildTaskPrompt(text, accessMode) {
  return withAccessProtocol(text, accessMode);
}

/**
 * 统一基线采集挂点：写任务与只读任务都在派单前采集工作区基线；
 * 自定义 captureWriteBaseline 仍可在写模式下覆盖默认采集。
 */
export async function captureTaskBaseline({ accessMode, cwd, captureWriteBaseline = null }) {
  if (accessMode === 'write' && typeof captureWriteBaseline === 'function') {
    const custom = await captureWriteBaseline(cwd);
    if (custom !== undefined && custom !== null) return custom;
  }
  return captureWorkspaceBaseline(cwd);
}

/** 构造同目录写锁冲突载荷（供各入口统一返回） */
export function buildWriteLockConflictPayload(cwd, holder, versionInfo) {
  const elapsedSec = ((holder.elapsedMs || 0) / 1000).toFixed(1);
  const holderState = holder.stalled ? `已卡顿约 ${holder.idleSec}s（STALLED）` : `运行中（已耗时 ${elapsedSec}s）`;
  const titlePart = holder.title ? `「${holder.title}」` : '';
  const error =
    `同目录写锁冲突：工作区 ${cwd} 当前已被会话 ${holder.sessionId}${titlePart} 占用写锁（${holderState}），已拒绝并行写入以防代码互踩。\n` +
    `可选处理：\n` +
    `1. 等待占用会话结束（dsh_status / wait.mjs）后再派发写任务；\n` +
    `2. 若本任务仅需查代码/审计不改文件，改传 accessMode: "read-only" 并发执行；\n` +
    `3. 若旧任务已不再需要或卡死，先调用 dsh_cancel("${holder.sessionId}") 释放写锁。`;
  return {
    ok: false,
    status: 'LOCKED',
    code: 'CWD_WRITE_LOCKED',
    cwd,
    lockHolder: holder,
    error,
    ...(versionInfo?.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
  };
}

/** 控制内存任务注册表体积，优先淘汰最旧的已结束任务 */
export function pruneTaskRegistry(registry, maxEntries = MAX_TASK_ENTRIES) {
  if (!registry || registry.size <= maxEntries) return;
  for (const [taskId, entry] of registry.entries()) {
    if (entry.state === 'RUNNING') continue;
    registry.delete(taskId);
    if (registry.size <= maxEntries) break;
  }
  if (registry.size > maxEntries) {
    for (const taskId of registry.keys()) {
      registry.delete(taskId);
      if (registry.size <= maxEntries) break;
    }
  }
}

/**
 * 创建任务服务实例：持有内存任务注册表，并集中处理派单、续聊、查询与取消。
 */
export function createTaskService({
  ctx,
  dshAdapter,
  getCfg,
  sessionTrackers,
  pendingWriteCwds,
  applyModelOverride,
  questionListenerRegistered = false,
  logger,
  captureWriteBaseline = null,
}) {
  const taskRegistry = new Map();

  function reserveTaskEntry({
    sessionId = null,
    sourceConversationId,
    sourceHost,
    cwdKey,
    accessMode,
    idempotencyKey,
    startedAt,
  }) {
    const taskId = generateTaskId();
    let resolveReady = null;
    const trackerReady = new Promise((resolve) => {
      resolveReady = resolve;
    });
    const entry = {
      taskId,
      sessionId,
      sourceConversationId: sourceConversationId || null,
      sourceHost: sourceHost || null,
      cwdKey: cwdKey || null,
      accessMode,
      idempotencyKey: idempotencyKey || null,
      attempts: 1,
      state: 'RUNNING',
      startedAt,
      finishedAt: null,
      finalPayload: null,
      reportPath: null,
      _tracker: null,
      _trackerReady: trackerReady,
      _resolveTrackerReady: resolveReady,
    };
    taskRegistry.set(taskId, entry);
    pruneTaskRegistry(taskRegistry);
    return entry;
  }

  /** 派发失败且尚未真正投递 prompt 时撤销预约，释放幂等键与等待者 */
  function discardTaskEntry(entry) {
    if (!entry || entry._tracker) return;
    if (entry.state !== 'RUNNING' || entry.finalPayload) return;
    taskRegistry.delete(entry.taskId);
    entry._resolveTrackerReady?.(null);
  }

  function findIdempotentEntry(idempotencyKey) {
    if (!idempotencyKey) return null;
    const now = Date.now();
    let found = null;
    for (const entry of taskRegistry.values()) {
      if (entry.idempotencyKey !== idempotencyKey) continue;
      const active =
        entry.state === 'RUNNING' ||
        now - (entry.finishedAt || entry.startedAt || 0) <= TASK_IDEMPOTENCY_TTL_MS;
      if (!active) continue;
      if (!found || (entry.startedAt || 0) > (found.startedAt || 0)) found = entry;
    }
    return found;
  }

  function idempotencyFieldsMatch(entry, expected) {
    if ((entry.sourceHost || '') !== (expected.sourceHost || '')) return false;
    if ((entry.sourceConversationId || '') !== (expected.sourceConversationId || '')) return false;
    if ((entry.cwdKey || null) !== (expected.cwdKey || null)) return false;
    if (expected.checkSessionId && entry.sessionId && entry.sessionId !== expected.sessionId) return false;
    return true;
  }

  function buildIdempotencyConflictPayload(idempotencyKey, entry) {
    const taskLabel = entry?.taskId ? `（原任务 ${entry.taskId}）` : '';
    return {
      ok: false,
      code: 'IDEMPOTENCY_KEY_CONFLICT',
      error:
        `幂等键冲突：idempotencyKey「${idempotencyKey}」已被${taskLabel}另一请求使用，` +
        `来源宿主/来源会话/工作区（或会话）不一致，已拒绝执行。`,
      idempotencyKey,
      ...(entry?.taskId ? { existingTaskId: entry.taskId } : {}),
    };
  }

  /** 等待任务真正启动 tracker 后返回，避免并发重复请求读到半初始化状态 */
  async function resolveEntryTracker(entry) {
    if (entry._tracker) return entry._tracker;
    if (entry.state === 'RUNNING') {
      await entry._trackerReady;
    }
    return entry._tracker || null;
  }

  function buildEntrySnapshot(entry) {
    return {
      ok: true,
      status: entry.state === 'RUNNING' ? 'RUNNING' : entry.state,
      taskId: entry.taskId,
      sessionId: entry.sessionId,
      sourceConversationId: entry.sourceConversationId,
      accessMode: entry.accessMode,
      attempts: entry.attempts,
      elapsedMs: Math.max(0, Date.now() - (entry.startedAt || Date.now())),
      ...(entry.reportPath ? { reportPath: entry.reportPath } : {}),
    };
  }

  /** 按任务当前状态返回运行中快照或最终结果（按 taskId 等待时始终绑定该任务自己的 tracker） */
  async function resolveEntryPayload(entry, { waitMs = 0, afterInputId = null } = {}) {
    let tracker = entry._tracker;
    if (!tracker && entry.state === 'RUNNING') {
      await entry._trackerReady;
      tracker = entry._tracker;
    }
    if (!taskRegistry.has(entry.taskId) && !entry.finalPayload) return null;
    if (tracker) return resolveTrackerPayload(tracker, { waitMs, afterInputId });
    if (entry.finalPayload) return entry.finalPayload;
    return buildEntrySnapshot(entry);
  }

  async function evaluateIdempotencyEntry(entry, expected) {
    if (expected.checkSessionId) {
      await entry._trackerReady;
      if (!taskRegistry.has(entry.taskId)) return { kind: 'stale' };
    }
    if (!idempotencyFieldsMatch(entry, expected)) {
      return { kind: 'conflict', entry };
    }
    const payload = await resolveEntryPayload(entry, { waitMs: 0, afterInputId: null });
    if (!payload) return { kind: 'stale' };
    return { kind: 'deduped', payload: { ...payload, deduplicated: true } };
  }

  async function resolveTrackerPayload(tracker, { waitMs = 0, afterInputId = null } = {}) {
    if (tracker.state === 'RUNNING') {
      const before = refreshTrackerActivity(tracker);
      if (before.waitingInput && tracker.inputId !== afterInputId) {
        return buildRunningSnapshot(tracker, logger, 'WAITING_INPUT');
      }
      if (before.stalled) {
        return buildRunningSnapshot(tracker, logger, 'STALLED');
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
      return tracker.finalPayload;
    }
    const after = refreshTrackerActivity(tracker);
    const nextStatus = after.waitingInput ? 'WAITING_INPUT' : after.stalled ? 'STALLED' : 'RUNNING';
    return buildRunningSnapshot(tracker, logger, nextStatus);
  }

  /** 统一写锁闸门：write 模式返回 409 冲突载荷，read-only 模式返回并发告知 */
  function checkWriteLockGate({ cwd, cwdKey, excludeSessionId = null, accessMode, versionInfo, warningSuffix }) {
    const holder = findActiveWriteLock(
      sessionTrackers,
      pendingWriteCwds,
      cwdKey,
      excludeSessionId,
      refreshTrackerActivity,
    );
    if (!holder) return { holder: null, conflictPayload: null, warning: null };
    if (accessMode === 'write') {
      return { holder, conflictPayload: buildWriteLockConflictPayload(cwd, holder, versionInfo), warning: null };
    }
    return {
      holder,
      conflictPayload: null,
      warning:
        `同目录当前存在活跃写任务 ${holder.sessionId}${holder.title ? `「${holder.title}」` : ''}，` +
        `本次 read-only ${warningSuffix}读取到的文件内容可能正处于变更中。`,
    };
  }

  /** 共享的投递后半段：模型覆写、基线采集、prompt 组装投递、来源映射、tracker 启动与收尾登记 */
  async function startTaskTurn({
    taskEntry,
    body,
    cfg,
    sessionId,
    agent,
    workspace,
    cwd,
    title,
    sourceConversationId,
    sourceHost,
    reusedSession,
    agentPreset,
    accessMode,
    params,
    hadConcurrentWrite = false,
    warnings,
    taskText,
    mapping = null,
    startedAt,
    applyDefaults,
  }) {
    taskEntry.sessionId = sessionId;
    let promptSent = false;
    try {
      const modelWarning = await applyModelOverride(agent, body, { applyDefaults });
      if (modelWarning) warnings.push(modelWarning);
      const taskBaseline = await captureTaskBaseline({
        accessMode,
        cwd,
        captureWriteBaseline,
      });
      const startSeq = agent.session?.seq ?? 0;
      const promptText = buildTaskPrompt(taskText, accessMode);
      const ac = new AbortController();
      await dshAdapter.promptSession(
        {
          sessionId,
          requestId: crypto.randomUUID(),
          mode: 'queue',
          clientTimeZone: cfg.clientTimeZone,
          content: [{ type: 'text', text: promptText }],
        },
        ac.signal,
      );
      promptSent = true;
      if (mapping && mapping.sourceConversationId) {
        recordConvSessionMapping({
          sourceConversationId: mapping.sourceConversationId,
          sessionId,
          cwd,
          title,
          workspaceTitle: workspace?.title || null,
          sourceHost: mapping.sourceHost || sourceHost || null,
          maxEntries: cfg.maxConvMapEntries,
        });
      }
      const reportOptions = buildReportOptions(cfg);
      const tracker = startTurnTracker(sessionTrackers, {
        bridgeQuestions: questionListenerRegistered && body.bridgeQuestions === true,
        ctx,
        readModelCatalog: dshAdapter.readModelCatalog,
        sessionId,
        agent,
        workspace,
        cwd,
        title,
        sourceConversationId: sourceConversationId || null,
        sourceHost: sourceHost || null,
        taskId: taskEntry.taskId,
        reusedSession,
        agentPreset,
        accessMode,
        stallTimeoutSec: params.stallTimeoutSec,
        pendingInputNotifySec: params.pendingInputNotifySec,
        streamHeartbeatSec: cfg.streamHeartbeatSec,
        taskBaseline,
        hadConcurrentWrite: Boolean(hadConcurrentWrite),
        inlineSummaryLimit: params.inlineSummaryLimit,
        reportDir: reportOptions.reportDir,
        fileNameTemplate: reportOptions.fileNameTemplate,
        groupByWorkspace: reportOptions.groupByWorkspace,
        headLimit: reportOptions.headLimit,
        tailLimit: reportOptions.tailLimit,
        maxReportFiles: reportOptions.maxReportFiles,
        extraWarnings: warnings,
        fallback: cfg,
        clientTimeZone: cfg.clientTimeZone,
        startSeq,
        startedAt,
        logger,
        onAttemptChange: (attempts) => {
          taskEntry.attempts = attempts;
        },
      });
      taskEntry._tracker = tracker;
      taskEntry.attempts = tracker.attempts || 1;
      taskEntry._resolveTrackerReady?.(tracker);
      tracker.donePromise
        .then((finalPayload) => {
          taskEntry.state = finalPayload.status || 'DONE';
          taskEntry.finishedAt = tracker.finishedAt || Date.now();
          taskEntry.finalPayload = finalPayload;
          taskEntry.reportPath = finalPayload.reportPath || null;
          taskEntry.attempts = tracker.attempts || taskEntry.attempts;
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          logger?.warn?.(`[dsh-live-bridge] 任务 ${taskEntry.taskId} 收尾记录失败: ${msg}`);
          if (taskEntry.state === 'RUNNING') {
            taskEntry.state = 'ERROR';
            taskEntry.finishedAt = Date.now();
          }
        });
      return tracker;
    } catch (err) {
      if (promptSent) {
        const msg = err instanceof Error ? err.message : String(err);
        taskEntry.state = 'ERROR';
        taskEntry.finishedAt = Date.now();
        taskEntry.finalPayload = {
          ok: false,
          status: 'ERROR',
          taskId: taskEntry.taskId,
          sessionId,
          sourceConversationId: sourceConversationId || null,
          accessMode,
          error: msg,
        };
        taskEntry._resolveTrackerReady?.(null);
      } else {
        discardTaskEntry(taskEntry);
      }
      throw err;
    }
  }

  async function run(body = {}) {
    const task = typeof body.task === 'string' ? body.task.trim() : '';
    if (!task) return { statusCode: 400, payload: { ok: false, error: '缺少必填字段 task' } };
    const cfg = getCfg();
    const cwd = typeof body.cwd === 'string' && body.cwd.trim() ? path.resolve(body.cwd.trim()) : undefined;
    const wait = body.wait !== false;
    const params = resolveExecutionParams(body, cfg, null);
    const autoCreateWorkspace =
      typeof body.autoCreateWorkspace === 'boolean' ? body.autoCreateWorkspace : cfg.autoCreateWorkspace;
    const forceNewSession = body.forceNewSession === true;
    const rawConvId = typeof body.sourceConversationId === 'string' ? body.sourceConversationId.trim() : '';
    const sourceConversationId = isValidConversationId(rawConvId) ? rawConvId : '';
    const sourceHostResolved = resolveSourceHost(body.sourceHost);
    const idempotencyKey = normalizeIdempotencyKey(body.idempotencyKey);
    const extraWarnings = [];
    if (params.accessModeWarning) extraWarnings.push(params.accessModeWarning);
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
    const effectiveCwd =
      workspace?.isExtraDirectory === true ? workspace.matchedPath || cwd : workspace?.path ?? cwd;
    const cwdKey = normalizeCwdKey(effectiveCwd);
    if (idempotencyKey) {
      const expected = {
        sourceHost: sourceHostResolved.host,
        sourceConversationId,
        cwdKey,
        checkSessionId: false,
      };
      // 同步检查与预约之间不插入 await，避免并发同 key 请求同时穿过防重
      for (let attempt = 0; attempt < 2; attempt++) {
        const entry = findIdempotentEntry(idempotencyKey);
        if (!entry) break;
        const idem = await evaluateIdempotencyEntry(entry, expected);
        if (idem.kind === 'conflict') {
          return { statusCode: 409, payload: buildIdempotencyConflictPayload(idempotencyKey, entry) };
        }
        if (idem.kind === 'deduped') return { statusCode: 200, payload: idem.payload };
      }
    }
    const versionInfo = dshAdapter.getVersionStatus();
    const lockGate = checkWriteLockGate({
      cwd: effectiveCwd || cwd || 'unknown',
      cwdKey,
      accessMode: params.accessMode,
      versionInfo,
      warningSuffix: '只读排查',
    });
    const holder = lockGate.holder;
    if (lockGate.conflictPayload) return { statusCode: 409, payload: lockGate.conflictPayload };
    if (lockGate.warning) extraWarnings.push(lockGate.warning);
    const taskEntry = reserveTaskEntry({
      sourceConversationId,
      sourceHost: sourceHostResolved.host,
      cwdKey,
      accessMode: params.accessMode,
      idempotencyKey,
      startedAt: t0,
    });
    if (params.accessMode === 'write' && cwdKey) {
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
        const candidates = findConvSessions(
          ctx,
          sessionTrackers,
          sourceConversationId,
          cwdKey,
          sourceHostResolved.host,
        );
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
        const isExtraDirectory = workspace?.isExtraDirectory === true;
        const created = await dshAdapter.createSession({
          ...(isExtraDirectory
            ? { cwd: effectiveCwd }
            : workspace
              ? { workspaceId: workspace.id }
              : cwd
                ? { cwd }
                : {}),
          agentPreset: requestedPreset,
        });
        sessionId = created.sessionId;
        effectivePreset = created.agentPreset ?? requestedPreset;
        if (isExtraDirectory && workspace?.id) {
          const attached =
            typeof dshAdapter.attachSessionToWorkspace === 'function'
              ? await dshAdapter.attachSessionToWorkspace(workspace.id, sessionId)
              : {
                  ok: false,
                  reason: '当前桥接适配器未提供 attachSessionToWorkspace 方法',
                  code: 'WORKSPACE_ATTACH_UNSUPPORTED',
                };
          if (!attached?.ok) {
            extraWarnings.push(
              `会话已在附加目录「${effectiveCwd}」创建，但未能归入 DSH 工作区「${workspace.title || workspace.id}」：${attached?.reason || attached?.code || '未知原因'}`,
            );
          }
        }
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
      tracker = await startTaskTurn({
        taskEntry,
        body,
        cfg,
        sessionId,
        agent,
        workspace,
        cwd: effectiveCwd,
        title: sessionTitle,
        sourceConversationId,
        sourceHost: sourceHostResolved.host,
        reusedSession,
        agentPreset: effectivePreset,
        accessMode: params.accessMode,
        params,
        hadConcurrentWrite: Boolean(holder),
        warnings: extraWarnings,
        taskText: task,
        mapping: sourceConversationId ? { sourceConversationId, sourceHost: sourceHostResolved.host } : null,
        startedAt: t0,
        applyDefaults: !reusedSession,
      });
    } catch (err) {
      discardTaskEntry(taskEntry);
      throw err;
    } finally {
      if (params.accessMode === 'write' && cwdKey) {
        pendingWriteCwds.delete(cwdKey);
      }
    }
    if (!wait) {
      return { statusCode: 200, payload: buildRunningSnapshot(tracker, logger, 'RUNNING') };
    }
    return { statusCode: 200, payload: await waitForTurnOutcome(tracker, params.timeoutMs, logger) };
  }

  async function resume(body = {}) {
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    const message = typeof body.message === 'string' ? body.message.trim() : '';
    if (!sessionId || !message) {
      return { statusCode: 400, payload: { ok: false, error: '缺少必填字段 sessionId 或 message' } };
    }
    const activeSdkLease = findActiveSdkLease(sessionId);
    if (activeSdkLease) {
      return {
        statusCode: 409,
        payload: {
          ok: false,
          error: `单写者冲突：会话 ${sessionId} 当前正由无界面 SDK 进程（PID=${activeSdkLease.pid}）占用，请等待其收尾释放后再在桌面端续聊，禁止双写。`,
        },
      };
    }
    const wait = body.wait !== false;
    const cfg = getCfg();
    const prevTracker = sessionTrackers.get(sessionId);
    const params = resolveExecutionParams(body, cfg, prevTracker || null);
    const idempotencyKey = normalizeIdempotencyKey(body.idempotencyKey);
    if (!idempotencyKey && prevTracker?.question) {
      return {
        statusCode: 409,
        payload: { ok: false, error: '原生提问仍在等待，请使用 dsh_answer 作答或转交桌面。' },
      };
    }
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
    const resolvedCwd =
      workspace?.isExtraDirectory === true
        ? workspace.matchedPath || effectiveCwd
        : workspace?.path ?? effectiveCwd;
    const cwdKey = normalizeCwdKey(resolvedCwd);
    const existingTitle = prevTracker?.title || dshAdapter.readSessionTitle(agent.session).title || null;
    const parsedTitle = parseTitleSourceTag(existingTitle);
    const explicitHostResolved =
      typeof body.sourceHost === 'string' && body.sourceHost.trim() ? resolveSourceHost(body.sourceHost) : null;
    const inferredHost = explicitHostResolved?.host || prevTracker?.sourceHost || parsedTitle?.host || null;
    const inferredConvId =
      prevTracker?.sourceConversationId ||
      (isValidConversationId(body.sourceConversationId) ? body.sourceConversationId.trim() : null) ||
      (parsedTitle && isValidConversationId(parsedTitle.convId) ? parsedTitle.convId : null);
    if (idempotencyKey) {
      const expected = {
        sourceHost: inferredHost || '',
        sourceConversationId: inferredConvId || '',
        cwdKey,
        checkSessionId: true,
        sessionId,
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        const entry = findIdempotentEntry(idempotencyKey);
        if (!entry) break;
        const idem = await evaluateIdempotencyEntry(entry, expected);
        if (idem.kind === 'conflict') {
          return { statusCode: 409, payload: buildIdempotencyConflictPayload(idempotencyKey, entry) };
        }
        if (idem.kind === 'deduped') return { statusCode: 200, payload: idem.payload };
      }
    }
    if (prevTracker?.question) {
      return {
        statusCode: 409,
        payload: { ok: false, error: '原生提问仍在等待，请使用 dsh_answer 作答或转交桌面。' },
      };
    }
    const versionInfo = dshAdapter.getVersionStatus();
    const lockGate = checkWriteLockGate({
      cwd: resolvedCwd || 'unknown',
      cwdKey,
      excludeSessionId: sessionId,
      accessMode: params.accessMode,
      versionInfo,
      warningSuffix: '续聊',
    });
    const holder = lockGate.holder;
    if (lockGate.conflictPayload) return { statusCode: 409, payload: lockGate.conflictPayload };
    const concurrencyWarning = lockGate.warning;
    const taskEntry = reserveTaskEntry({
      sessionId,
      sourceConversationId: inferredConvId || null,
      sourceHost: inferredHost || null,
      cwdKey,
      accessMode: params.accessMode,
      idempotencyKey,
      startedAt: t0,
    });
    if (params.accessMode === 'write' && cwdKey) {
      pendingWriteCwds.set(cwdKey, {
        startedAt: t0,
        cwd: resolvedCwd,
        title: existingTitle,
        sessionId,
        excludeSessionId: sessionId,
      });
    }
    const resumeWarnings = [concurrencyWarning, params.accessModeWarning].filter(Boolean);
    let tracker;
    try {
      tracker = await startTaskTurn({
        taskEntry,
        body,
        cfg,
        sessionId,
        agent,
        workspace,
        cwd: resolvedCwd,
        title: existingTitle,
        sourceConversationId: inferredConvId || null,
        sourceHost: inferredHost || null,
        reusedSession: true,
        agentPreset: agent.session?.header?.agentPreset ?? null,
        accessMode: params.accessMode,
        params,
        hadConcurrentWrite: Boolean(holder),
        warnings: resumeWarnings,
        taskText: message,
        mapping: inferredConvId ? { sourceConversationId: inferredConvId, sourceHost: inferredHost } : null,
        startedAt: t0,
        applyDefaults: false,
      });
    } catch (err) {
      discardTaskEntry(taskEntry);
      throw err;
    } finally {
      if (params.accessMode === 'write' && cwdKey) {
        pendingWriteCwds.delete(cwdKey);
      }
    }
    if (!wait) {
      return { statusCode: 200, payload: buildRunningSnapshot(tracker, logger, 'RUNNING') };
    }
    return { statusCode: 200, payload: await waitForTurnOutcome(tracker, params.timeoutMs, logger) };
  }

  function parseIncludeHistoryOption(value) {
    if (value === undefined || value === null) return undefined;
    if (typeof value === 'boolean') return value;
    const text = String(value).trim().toLowerCase();
    if (!text) return undefined;
    if (text === 'true' || text === '1') return true;
    if (text === 'false' || text === '0') return false;
    return undefined;
  }

  /** 显式 includeHistory 优先；未传时仅 liveAgent/离线分支的非运行态查询按设置页开关附带 */
  function shouldAttachSessionHistory({ includeHistory, branch, status }) {
    if (includeHistory === false) return false;
    if (includeHistory === true) return true;
    if (branch !== 'live' && branch !== 'offline') return false;
    if (getCfg().includeSessionHistoryDefault !== true) return false;
    return !['RUNNING', 'WAITING_INPUT', 'STALLED', 'TIMEOUT'].includes(status);
  }

  async function attachSessionHistory(payload, { includeHistory, branch, session = null, sessionId = null }) {
    if (!shouldAttachSessionHistory({ includeHistory, branch, status: payload?.status })) return payload;
    let targetSession = session;
    if (!targetSession && sessionId) {
      try {
        const resolved = await dshAdapter.resolveAgent(sessionId);
        if (!resolved?.error && resolved?.agent?.session) targetSession = resolved.agent.session;
      } catch {
        // 附加会话上下文失败不阻断状态查询
      }
    }
    if (!targetSession) return payload;
    const cfg = getCfg();
    const history = dshAdapter.extractSessionHistory(targetSession);
    const rawText = typeof history?.text === 'string' ? history.text : '';
    const targetSessionId = sessionId || payload?.sessionId || targetSession?.header?.id || '';
    const offload = offloadLongSummary({
      rawSummary: rawText,
      sessionId: targetSessionId,
      cwd: payload?.cwd ?? targetSession?.header?.cwd ?? null,
      title: `${payload?.title || targetSessionId || '会话'}（全量上下文）`,
      workspaceTitle: payload?.workspace?.title ?? null,
      inlineLimit: cfg.inlineSummaryLimit,
      reportDir: resolveReportDir(cfg.reportDir),
      fileNameTemplate: cfg.reportFileNameTemplate,
      groupByWorkspace: cfg.reportGroupByWorkspace,
      headLimit: cfg.offloadHeadChars,
      tailLimit: cfg.offloadTailChars,
      maxReportFiles: cfg.maxReportFiles,
      logger,
    });
    const warnings = [history?.warning, offload.offloadWarning].filter(Boolean);
    const sessionHistory = {
      totalTurns:
        Number.isFinite(history?.totalTurns)
          ? history.totalTurns
          : Array.isArray(history?.turns)
            ? history.turns.length
            : 0,
      text: offload.summary,
      offloaded: Boolean(offload.summaryOffloaded),
      rawChars: Number.isFinite(offload.rawSummaryChars) ? offload.rawSummaryChars : rawText.length,
      ...(offload.reportPath ? { reportPath: offload.reportPath } : {}),
      ...(warnings.length > 0 ? { warning: warnings.join(' | ') } : {}),
    };
    return { ...payload, sessionHistory };
  }


  async function resolveOfflineStatusAgent(sessionId, versionInfo) {
    let resolved;
    try {
      resolved = await dshAdapter.resolveAgent(sessionId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        statusCode: 500,
        payload: {
          ok: false,
          error: `离线恢复会话 ${sessionId} 时宿主异常：${msg}`,
          ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
        },
      };
    }
    if (resolved?.error) {
      const error = resolved.error;
      const code = typeof error === 'string' ? '' : String(error?.code ?? error?.name ?? '');
      const message = typeof error === 'string' ? error : String(error?.message ?? error);
      const notFound =
        /not[\s_-]*found|SESSION_NOT_FOUND|不存在|未找到|没有找到/iu.test(code) ||
        /not[\s_-]*found|不存在|未找到|没有找到/iu.test(message);
      if (notFound) {
        return {
          statusCode: 404,
          payload: {
            ok: false,
            error: `未找到会话 ${sessionId} 的活跃执行记录（可能尚未创建或 DSH 已重启）`,
          },
        };
      }
      return {
        statusCode: 500,
        payload: {
          ok: false,
          error: `离线恢复会话 ${sessionId} 失败：${message || '未知宿主错误'}`,
          ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
        },
      };
    }
    if (!resolved?.agent) {
      return {
        statusCode: 404,
        payload: {
          ok: false,
          error: `未找到会话 ${sessionId} 的活跃执行记录（可能尚未创建或 DSH 已重启）`,
        },
      };
    }
    return { agent: resolved.agent };
  }

  /** 在线 liveAgent 与离线恢复会话共用的状态快照构造（只提取最后一轮摘要/工具计数） */
  async function buildSessionStatusPayload({ sessionId, agent, sessionSource = null, versionInfo }) {
    const isRunning = agent?.status === 'running';
    const session = agent?.session ?? null;
    const effectiveCwd = session?.header?.cwd ?? null;
    const workspace = await dshAdapter.resolveWorkspaceForCwd(effectiveCwd, false);
    const lastTurnSeq = dshAdapter.findLastTurnStartSeq(session, 0);
    const { summary: rawSummary, toolCounts, toolCallTotal, endReason, extractWarning } =
      dshAdapter.extractTurnResult(session, lastTurnSeq, logger, !isRunning);
    const resultStatus = detectResultStatus(isRunning ? 'running' : 'idle', endReason, rawSummary);
    const title = dshAdapter.readSessionTitle(session).title;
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
          title,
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
    const rawDiffStat = isRunning ? null : await collectGitDiffStat(effectiveCwd);
    const diffStat = isRunning ? null : markDiffStatUnclassified(rawDiffStat);
    const warnings = [extractWarning, offload.offloadWarning].filter(Boolean);
    return {
      ok: resultStatus !== 'ERROR',
      status: resultStatus,
      sessionId,
      ...(sessionSource ? { sessionSource } : {}),
      title,
      workspace: workspace
        ? {
            id: workspace.id,
            title: workspace.title,
            path: workspace.path ?? null,
            ...(Array.isArray(workspace.paths) && workspace.paths.length > 1 ? { paths: workspace.paths } : {}),
          }
        : null,
      cwd: effectiveCwd,
      agentPreset: session?.header?.agentPreset ?? null,
      model: agent?.model?.current?.() ?? null,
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
    };
  }

  async function status({
    sessionId = '',
    taskId = '',
    waitMs: rawWaitMs = 0,
    afterInputId = null,
    includeHistory,
  } = {}) {
    const versionInfo = dshAdapter.getVersionStatus();
    const parsedWaitMs = Number(rawWaitMs);
    const waitMs =
      Number.isFinite(parsedWaitMs) && parsedWaitMs > 0 ? Math.min(parsedWaitMs, MAX_STATUS_WAIT_MS) : 0;
    const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
    const tid = typeof taskId === 'string' ? taskId.trim() : '';
    if (!sid && !tid) {
      return { statusCode: 400, payload: { ok: false, error: '缺少必填查询参数 sessionId 或 taskId' } };
    }
    const includeHistoryOption = parseIncludeHistoryOption(includeHistory);
    if (tid) {
      const entry = taskRegistry.get(tid);
      if (!entry) {
        return {
          statusCode: 404,
          payload: { ok: false, error: `未找到任务 ${tid} 的执行记录（可能尚未创建或桥接已重启）` },
        };
      }
      const tracker = await resolveEntryTracker(entry);
      const entrySessionId = entry.sessionId || tracker?.sessionId || null;
      if (sid && entrySessionId && sid !== entrySessionId) {
        return {
          statusCode: 400,
          payload: { ok: false, error: `taskId ${tid} 与 sessionId ${sid} 不一致` },
        };
      }
      if (!taskRegistry.has(tid) && !entry.finalPayload) {
        return {
          statusCode: 404,
          payload: { ok: false, error: `未找到任务 ${tid} 的执行记录（可能尚未创建或桥接已重启）` },
        };
      }
      if (tracker) {
        const payload = await resolveTrackerPayload(tracker, { waitMs, afterInputId });
        const withHistory = await attachSessionHistory(payload, {
          includeHistory: includeHistoryOption,
          branch: 'tracker',
          session: tracker.agent?.session ?? null,
          sessionId: entrySessionId,
        });
        return { statusCode: 200, payload: withHistory };
      }
      if (entry.finalPayload) {
        const withHistory = await attachSessionHistory(entry.finalPayload, {
          includeHistory: includeHistoryOption,
          branch: 'task-final',
          session: null,
          sessionId: entrySessionId,
        });
        return { statusCode: 200, payload: withHistory };
      }
      const withHistory = await attachSessionHistory(buildEntrySnapshot(entry), {
        includeHistory: includeHistoryOption,
        branch: 'task-final',
        session: null,
        sessionId: entrySessionId,
      });
      return { statusCode: 200, payload: withHistory };
    }
    const tracker = sessionTrackers.get(sid);
    if (tracker) {
      const payload = await resolveTrackerPayload(tracker, { waitMs, afterInputId });
      const withHistory = await attachSessionHistory(payload, {
        includeHistory: includeHistoryOption,
        branch: 'tracker',
        session: tracker.agent?.session ?? null,
        sessionId: sid,
      });
      return { statusCode: 200, payload: withHistory };
    }
    const liveAgent = dshAdapter.getLiveAgent(sid);
    if (liveAgent) {
      const snapshot = await buildSessionStatusPayload({
        sessionId: sid,
        agent: liveAgent,
        sessionSource: null,
        versionInfo,
      });
      const withHistory = await attachSessionHistory(snapshot, {
        includeHistory: includeHistoryOption,
        branch: 'live',
        session: liveAgent.session ?? null,
        sessionId: sid,
      });
      return { statusCode: 200, payload: withHistory };
    }
    const offline = await resolveOfflineStatusAgent(sid, versionInfo);
    if (offline.statusCode) return offline;
    const snapshot = await buildSessionStatusPayload({
      sessionId: sid,
      agent: offline.agent,
      sessionSource: 'restored-offline',
      versionInfo,
    });
    const withHistory = await attachSessionHistory(snapshot, {
      includeHistory: includeHistoryOption,
      branch: 'offline',
      session: offline.agent.session ?? null,
      sessionId: sid,
    });
    return { statusCode: 200, payload: withHistory };
  }


  async function cancel(body = {}) {
    const rawSessionId = typeof body.sessionId === 'string' ? body.sessionId.trim() : '';
    const rawTaskId = typeof body.taskId === 'string' ? body.taskId.trim() : '';
    if (!rawSessionId && !rawTaskId) {
      return { statusCode: 400, payload: { ok: false, error: '缺少必填字段 sessionId 或 taskId' } };
    }
    const versionInfo = dshAdapter.getVersionStatus();
    if (rawTaskId) {
      const entry = taskRegistry.get(rawTaskId);
      if (!entry) {
        return {
          statusCode: 404,
          payload: { ok: false, error: `未找到任务 ${rawTaskId} 的执行记录` },
        };
      }
      const tracker = await resolveEntryTracker(entry);
      const entrySessionId = entry.sessionId || tracker?.sessionId || null;
      if (rawSessionId && entrySessionId && rawSessionId !== entrySessionId) {
        return {
          statusCode: 400,
          payload: { ok: false, error: `taskId ${rawTaskId} 与 sessionId ${rawSessionId} 不一致` },
        };
      }
      const sessionId = rawSessionId || entrySessionId || '';
      const currentTracker = sessionId ? sessionTrackers.get(sessionId) : null;
      // 仅当该 taskId 仍是该会话当前运行中的任务时才允许取消，避免误杀新一轮
      const isCurrentRunning = Boolean(
        entry.state === 'RUNNING' &&
          tracker &&
          tracker.state === 'RUNNING' &&
          currentTracker === tracker &&
          currentTracker.taskId === rawTaskId,
      );
      if (!isCurrentRunning) {
        const targetSession = sessionId || entry.sessionId || '';
        return {
          statusCode: 409,
          payload: {
            ok: false,
            code: 'TASK_NOT_RUNNING',
            status: 'FINISHED',
            taskId: rawTaskId,
            sessionId: targetSession || null,
            state: entry.state,
            error: `任务已结束（${rawTaskId}），未取消会话 ${targetSession || '未知'} 的新一轮任务。`,
            ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
          },
        };
      }
      tracker.cancelRequested = true;
      const result = dshAdapter.cancelSession(sessionId);
      tracker?.question?.settle(null, true);
      return {
        statusCode: 200,
        payload: {
          ok: true,
          sessionId,
          taskId: rawTaskId,
          result,
          ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
        },
      };
    }
    const tracker = sessionTrackers.get(rawSessionId);
    if (tracker) tracker.cancelRequested = true;
    const result = dshAdapter.cancelSession(rawSessionId);
    tracker?.question?.settle(null, true);
    return {
      statusCode: 200,
      payload: {
        ok: true,
        sessionId: rawSessionId,
        ...(tracker?.taskId ? { taskId: tracker.taskId } : {}),
        result,
        ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
      },
    };
  }

  function getTask(taskId) {
    const key = typeof taskId === 'string' ? taskId.trim() : '';
    return key ? taskRegistry.get(key) || null : null;
  }

  return { taskRegistry, run, resume, status, cancel, getTask };
}
