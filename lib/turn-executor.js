/**
 * 轮次执行追踪、心跳检测与应急兜底模块
 *
 * 作用：管理任务执行状态追踪器（tracker）、LLM 流式输出/父会话/子代理树/活跃 Job 心跳活跃度检测、
 * 待审批快速唤醒、非破坏性卡死判定、模型错误分类与同会话应急兜底重试、以及配置模型防呆审计。
 */

import crypto from 'node:crypto';
import { withAccessProtocol } from './access-protocol.js';
import { DEFAULT_CONFIG, resolveEffectiveStreamHeartbeatSec } from './config-store.js';
import {
  applySessionModelOverride,
  collectActiveJobs,
  collectPendingInputs,
  collectSubagentDescendants,
  describeTurnEndReason,
  extractTurnEditedPaths,
  extractTurnResult,
  getDshVersionStatus,
  hasSubagentAncestor,
  readSubagentMetaMap,
  safeServiceGet,
  subscribeAssistantStream,
} from './dsh-adapter.js';
import {
  findActiveWriteLock,
  normalizeAccessMode,
  normalizeCwdKey,
  parsePendingInputNotifySec,
  parseStallTimeoutSec,
} from './session-manager.js';
import { collectGitDiffStat, DEFAULT_REPORT_DIR, offloadLongSummary } from './report-store.js';
import {
  captureWorkspaceBaseline,
  classifyWorkspaceChanges,
  collectTurnDiffStat,
  markDiffStatUnclassified,
} from './workspace-baseline.js';

/** 内存中最多保留的已完成任务追踪记录数，防止常驻进程内存增长 */
export const MAX_TRACKER_ENTRIES = 100;

/** 运行中会话的活跃度心跳检测间隔（毫秒） */
export const STALL_POLL_INTERVAL_MS = 5_000;

/** 开启待审批快速唤醒时的细粒度心跳间隔上限（毫秒） */
export const PENDING_INPUT_POLL_INTERVAL_MS = 2_000;

/** 设置页中止任务后等待会话真正空闲（写锁释放）的最长毫秒数 */
export const CANCEL_LOCK_WAIT_MS = 5_000;

/** 当前插件进程的流式事件单监听状态（单例，避免 HMR 或重复初始化产生多条监听） */
let streamActivityMonitor = null;

function resetTrackerStreamState(trackers) {
  if (!trackers || typeof trackers.values !== 'function') return;
  for (const tracker of trackers.values()) {
    if (!tracker) continue;
    tracker.streamActive = false;
    tracker.lastStreamAt = null;
    tracker.knownSubagentIds?.clear?.();
  }
}

/**
 * 注册插件级 DSH 流式事件单监听。重复初始化会先释放旧监听。
 * 仅用于刷新 tracker 的最后活跃时间，不读取任何流式正文。
 */
export function initStreamActivityMonitor(ctx, sessionTrackers) {
  disposeStreamActivityMonitor();
  const subscription = subscribeAssistantStream(ctx, (payload) => {
    handleAssistantStreamFrame(sessionTrackers, ctx, payload?.agent, payload?.frame);
  });
  const state = {
    available: subscription.available === true,
    reason: subscription.reason || null,
    subscription,
    sessionTrackers,
  };
  streamActivityMonitor = state;
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (streamActivityMonitor === state) streamActivityMonitor = null;
    try {
      subscription.dispose?.();
    } catch {
      // 忽略释放异常
    }
    resetTrackerStreamState(sessionTrackers);
  };
  return { available: state.available, reason: state.reason, dispose };
}

/** 释放当前插件级流式事件监听（插件卸载/HMR 时调用）。 */
export function disposeStreamActivityMonitor() {
  const state = streamActivityMonitor;
  if (!state) return;
  streamActivityMonitor = null;
  try {
    state.subscription?.dispose?.();
  } catch {
    // 忽略释放异常
  }
  resetTrackerStreamState(state.sessionTrackers);
}

/** 当前宿主是否成功挂载流式事件监听。 */
export function isStreamActivityMonitorAvailable() {
  return streamActivityMonitor?.available === true;
}

/** 兜底重试续写时固定投递的提示语（保持原访问模式约束，绝不新建会话） */
export const FALLBACK_RETRY_PROMPT =
  '上一轮因模型限流/额度/服务异常中断，请基于已有上下文继续完成原任务，保持原访问模式约束。';

/** 从 turn/end 的结束原因里取出完整失败对象 */
export function readEndReasonFailure(endReason) {
  if (!endReason || endReason.kind !== 'error') return null;
  return endReason.error ?? null;
}

/** 把生效配置裁剪成本轮次的兜底快照；未配置时安全降级为未启用 */
export function normalizeFallbackConfig(cfg) {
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
 * 先判不可降级再判可降级，未命中一律不降级（宁可少降也不误降）。
 * @returns {{fallbackable: boolean, category: string, label: string}}
 */
export function classifyModelFailure(failure) {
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

  // turn/end 的异常结束类型优先阻断兜底，避免摘要文本里的网络/限流字样触发误降级
  const rawKind = failure && typeof failure === 'object' ? failure.kind : undefined;
  const kind = typeof rawKind === 'string' ? rawKind.trim().toLowerCase().replace(/_/gu, '-') : '';
  const nonFallbackKinds = {
    aborted: ['cancelled', '用户取消'],
    cancelled: ['cancelled', '用户取消'],
    blocked: ['blocked', '会话被阻塞'],
    interrupted: ['interrupted', '会话异常中断'],
    forked: ['forked', '会话分叉'],
    'max-tokens': ['max_tokens', '输出达到模型上限'],
  };
  if (kind && nonFallbackKinds[kind]) {
    return nonFallback(nonFallbackKinds[kind][0], nonFallbackKinds[kind][1]);
  }
  const nonFallbackCodes = {
    CANCELLED: ['cancelled', '用户取消'],
    BLOCKED: ['blocked', '会话被阻塞'],
    INTERRUPTED: ['interrupted', '会话异常中断'],
    FORKED: ['forked', '会话分叉'],
    MAX_TOKENS: ['max_tokens', '输出达到模型上限'],
  };
  if (code && nonFallbackCodes[code]) {
    return nonFallback(nonFallbackCodes[code][0], nonFallbackCodes[code][1]);
  }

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
  if (code === 'EMPTY_RESPONSE' || code === 'MALFORMED_RESPONSE' || code === 'STREAM_CLOSED') {
    return nonFallback('unknown', '未分类错误');
  }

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

/** 判断执行器回复状态（含遇歧义停手回问 NEED_INPUT 标记） */
export function detectResultStatus(waitOutcome, endReason, summary) {
  if (waitOutcome === 'running') return 'RUNNING';
  if (waitOutcome === 'timeout') return 'TIMEOUT';
  const rawKind = endReason && typeof endReason === 'object' ? endReason.kind : undefined;
  const kind = typeof rawKind === 'string' ? rawKind.trim().toLowerCase().replace(/_/gu, '-') : '';
  if (kind === 'error') return 'ERROR';
  if (kind === 'aborted' || kind === 'cancelled') return 'CANCELLED';
  if (['blocked', 'interrupted', 'forked', 'max-tokens'].includes(kind)) return 'ERROR';
  if (/^\s*STATUS\s*:\s*NEED_INPUT\b/im.test(summary || '')) return 'NEED_INPUT';
  return 'DONE';
}

/** 将待审批/提问、子代理与活跃 Job 状态归纳为简洁中文原因 */
export function describeBlockReason(pendingInputs, activeSubagents, activeJobs) {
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

/** 控制内存追踪表体积，淘汰最旧的已完成记录 */
export function pruneTrackers(trackers) {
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

/** 刷新运行中会话（含 LLM 流式输出、子代理树与活跃 Job）的活动时间戳，判定待审批唤醒或卡死 */
export function refreshTrackerActivity(tracker) {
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

  // 异常断流可能缺少 end 帧，超时后主动清理流式活跃标记，交给常规无进展判定
  if (
    tracker.streamActive &&
    (tracker.lastStreamAt == null ||
      now - tracker.lastStreamAt > Math.max((tracker.streamHeartbeatMs || 0) * 3, 60_000))
  ) {
    tracker.streamActive = false;
  }

  const curSeq = Number(tracker.agent?.session?.seq ?? tracker.lastSeq ?? 0);
  if (Number.isFinite(curSeq) && curSeq !== tracker.lastSeq) {
    tracker.lastSeq = curSeq;
    progressed = true;
  }

  const descendants = collectSubagentDescendants(tracker.ctx, tracker.sessionId);
  if (tracker.knownSubagentIds instanceof Set) {
    for (const child of descendants) tracker.knownSubagentIds.add(child.sessionId);
  }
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

  const pendingInputs = collectPendingInputs(tracker.ctx, tracker.sessionId, treeSessionIds);
  if (tracker.question) pendingInputs.unshift({ kind: 'question', sessionId: tracker.sessionId, isSubagent: false });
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
    const key = tracker.question?.requestId ?? pendingInputs.map(p => p.sessionId + ':' + p.event).sort().join('|');
    if (tracker.pendingKey !== key) {
      tracker.pendingKey = key;
      tracker.inputId = tracker.question?.requestId ?? crypto.randomUUID();
      if (tracker.pendingInputNotifyMs > 0) tracker.stalled = false;
      if (!tracker.question) tracker.pendingInputSince = now;
      tracker.waitingInput = false;
    }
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
    if (tracker.pendingKey) {
      tracker.lastActivityAt = now;
      tracker.stalled = false;
    }
    tracker.pendingKey = null;
    tracker.inputId = null;
    tracker.pendingInputSince = null;
    tracker.waitingInput = false;
  }

  const idleMs = Math.max(0, now - tracker.lastActivityAt);
  const awaitingInput = pendingInputs.length > 0 && tracker.pendingInputNotifyMs > 0;
  if (!awaitingInput && tracker.state === 'RUNNING' && tracker.stallTimeoutMs > 0 && idleMs >= tracker.stallTimeoutMs) {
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

/**
 * 处理单条流式事件：仅按 frame.type 轻量保活，严禁触碰 frame.chunk 文本。
 * 支持主会话与子代理归属匹配；子代理命中后缓存会话 ID，避免高频 chunk 重复追溯。
 */
function handleAssistantStreamFrame(sessionTrackers, ctx, agent, frame) {
  if (!sessionTrackers || typeof sessionTrackers.values !== 'function') return;
  const frameType = frame?.type;
  if (frameType !== 'start' && frameType !== 'chunk' && frameType !== 'end') return;
  const agentSessionId = agent?.session?.id ?? agent?.session?.header?.id ?? null;
  if (!agentSessionId) return;

  let hasRunningTracker = false;
  for (const tracker of sessionTrackers.values()) {
    if (tracker?.state === 'RUNNING') {
      hasRunningTracker = true;
      break;
    }
  }
  if (!hasRunningTracker) return;

  const now = Date.now();
  const header = agent?.session?.header;
  for (const tracker of sessionTrackers.values()) {
    if (!tracker || tracker.state !== 'RUNNING') continue;
    if (!(Number(tracker.streamHeartbeatMs) > 0)) continue;
    const isMain = agentSessionId === tracker.sessionId;
    if (!isMain) {
      const cached =
        tracker.knownSubagentIds instanceof Set && tracker.knownSubagentIds.has(agentSessionId);
      const directChild = header?.parentSession === tracker.sessionId;
      if (!cached && !directChild && !hasSubagentAncestor(tracker.ctx ?? ctx, agent, tracker.sessionId)) {
        continue;
      }
      if (!(tracker.knownSubagentIds instanceof Set)) tracker.knownSubagentIds = new Set();
      tracker.knownSubagentIds.add(agentSessionId);
    }

    if (frameType === 'start') {
      tracker.streamActive = true;
      tracker.lastStreamAt = now;
      tracker.lastActivityAt = Math.max(tracker.lastActivityAt || 0, now);
      tracker.stalled = false;
      continue;
    }
    if (frameType === 'chunk') {
      tracker.streamActive = true;
      const last = Number.isFinite(tracker.lastStreamAt) ? tracker.lastStreamAt : null;
      if (last === null || now - last >= tracker.streamHeartbeatMs || tracker.stalled === true) {
        tracker.lastStreamAt = now;
        tracker.lastActivityAt = Math.max(tracker.lastActivityAt || 0, now);
        tracker.stalled = false;
      }
      continue;
    }
    if (isMain) tracker.streamActive = false;
    tracker.lastStreamAt = now;
    tracker.lastActivityAt = Math.max(tracker.lastActivityAt || 0, now);
    tracker.stalled = false;
  }
}

/** 构造等待待审批唤醒或卡死信号的 Promise（返回 promise 与 cleanup，避免内存泄漏） */
export function createStallWaiter(tracker, afterInputId) {
  const { waitingInput, stalled } = refreshTrackerActivity(tracker);
  if (waitingInput && (!afterInputId || afterInputId !== tracker.inputId)) {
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

/** 构造正在运行中、等待桌面确认或已卡顿的实时进度快照 */
export function buildRunningSnapshot(tracker, logger, overrideStatus = 'RUNNING') {
  const versionInfo = getDshVersionStatus();
  const { idleMs, stalled, waitingInput, pendingInputMs, activeSubagents, activeJobs } =
    refreshTrackerActivity(tracker);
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
  if (tracker.question) pendingInputs.unshift({ kind: 'question', sessionId: tracker.sessionId, isSubagent: false });
  const isWaitingInput = overrideStatus === 'WAITING_INPUT' || waitingInput;
  const isStalled = overrideStatus === 'STALLED' || (stalled && !isWaitingInput);
  const blockReason =
    isStalled || isWaitingInput || pendingInputs.length > 0
      ? describeBlockReason(pendingInputs, subagentSummaries, jobSummaries)
      : null;

  const currentModel = tracker.agent?.model?.current?.() ?? null;
  const preview = summary ? summary.slice(-800) : '';
  const streamHeartbeatSec = Number.isFinite(tracker.streamHeartbeatSec)
    ? tracker.streamHeartbeatSec
    : DEFAULT_CONFIG.streamHeartbeatSec;
  const streamingActive = Boolean(tracker.streamActive);
  const lastStreamAgoSec = Number.isFinite(tracker.lastStreamAt)
    ? Math.max(0, Math.round((Date.now() - tracker.lastStreamAt) / 1000))
    : null;
  const streamListenerAvailable = isStreamActivityMonitorAvailable();
  const streamWarning =
    streamHeartbeatSec > 0 && !streamListenerAvailable
      ? '当前 DSH 宿主不支持流式活动监听，卡死判定仅依据会话/子代理/Job 进展。'
      : null;
  const warnings = [...(tracker.extraWarnings || []), streamWarning, extractWarning].filter(Boolean);
  return {
    ok: true,
    status: overrideStatus,
    sessionId: tracker.sessionId,
    ...(tracker.taskId ? { taskId: tracker.taskId } : {}),
    attempts: Number.isInteger(tracker.attempts) && tracker.attempts > 0 ? tracker.attempts : 1,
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
    streamHeartbeatSec,
    streamingActive,
    lastStreamAgoSec,
    streamListenerAvailable,
    stalled: isStalled,
    waitingInput: isWaitingInput,
    pendingInputSec: pendingInputMs > 0 ? Math.round(pendingInputMs / 1000) : 0,
    pendingInputNotifySec: tracker.pendingInputNotifySec,
    toolCallTotal,
    toolCounts,
    ...(subagentSummaries.length > 0 ? { activeSubagents: subagentSummaries } : {}),
    ...(jobSummaries.length > 0 ? { activeJobs: jobSummaries } : {}),
    ...(pendingInputs.length > 0 ? { pendingInputs, inputId: tracker.inputId } : {}),
    ...(tracker.question && isWaitingInput ? {
      questionRequest: {
        requestId: tracker.question.requestId,
        questions: tracker.question.questions,
        expiresAt: tracker.question.expiresAt,
      },
    } : {}),
    ...(blockReason ? { blockReason } : {}),
    latestTextPreview: preview,
    ...(warnings.length > 0 ? { warning: warnings.join(' | ') } : {}),
    ...(versionInfo.versionNotice ? { versionNotice: versionInfo.versionNotice } : {}),
  };
}

/**
 * 启动对某次轮次的后台监控：统一负责空闲汇合、可降级失败自动兜底重试、
 * 超长落盘、git diff 与只读越界硬审计，并缓存最终结果。
 */
export function startTurnTracker(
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
    sourceHost = null,
    taskId = null,
    onAttemptChange = null,
    bridgeQuestions = false,
    reusedSession = false,
    agentPreset,
    accessMode,
    stallTimeoutSec,
    pendingInputNotifySec,
    streamHeartbeatSec,
    readOnlyBaseline = null,
    taskBaseline = null,
    hadConcurrentWrite = false,
    inlineSummaryLimit,
    reportDir,
    fileNameTemplate,
    groupByWorkspace,
    headLimit,
    tailLimit,
    maxReportFiles,
    extraWarnings = [],
    fallback = null,
    clientTimeZone = null,
    startSeq,
    startedAt,
    logger,
  },
) {
  const prev = trackers.get(sessionId);
  prev?.question?.settle(null);
  if (prev?.heartbeatTimer) {
    clearInterval(prev.heartbeatTimer);
    prev.heartbeatTimer = null;
  }
  if (prev) {
    prev.streamActive = false;
    prev.lastStreamAt = null;
    prev.knownSubagentIds?.clear?.();
  }

  const versionInfo = getDshVersionStatus();
  // 显式 cwd 优先，保证多目录工作区附加目录的执行/基线/写锁落在真实目录
  const effectiveCwd = cwd ?? workspace?.path ?? agent.session?.header?.cwd ?? null;
  const normalizedMode = normalizeAccessMode(accessMode);
  const effectiveStallSec = parseStallTimeoutSec(stallTimeoutSec, DEFAULT_CONFIG.defaultStallTimeoutSec);
  const effectivePendingInputSec = parsePendingInputNotifySec(
    pendingInputNotifySec,
    DEFAULT_CONFIG.pendingInputNotifySec,
  );
  const effectiveStreamHeartbeatSec = resolveEffectiveStreamHeartbeatSec(streamHeartbeatSec, effectiveStallSec);
  const normalizedWarnings = Array.isArray(extraWarnings) ? extraWarnings.filter(Boolean) : [];
  const effectiveBaseline =
    taskBaseline !== null && taskBaseline !== undefined
      ? taskBaseline
      : normalizedMode === 'read-only'
        ? readOnlyBaseline
        : null;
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
    taskId: taskId || null,
    sourceHost: sourceHost || null,
    attempts: 1,
    workspace: workspace
      ? {
          id: workspace.id,
          title: workspace.title,
          path: workspace.path ?? null,
          ...(Array.isArray(workspace.paths) && workspace.paths.length > 1 ? { paths: workspace.paths } : {}),
        }
      : null,
    cwd: effectiveCwd,
    cwdKey: normalizeCwdKey(effectiveCwd),
    title: title || null,
    sourceConversationId: sourceConversationId || null,
    bridgeQuestions,
    reusedSession: Boolean(reusedSession),
    agentPreset: agentPreset ?? agent.session?.header?.agentPreset ?? null,
    accessMode: normalizedMode,
    stallTimeoutSec: effectiveStallSec,
    stallTimeoutMs: effectiveStallSec > 0 ? effectiveStallSec * 1000 : 0,
    pendingInputNotifySec: effectivePendingInputSec,
    pendingInputNotifyMs: effectivePendingInputSec > 0 ? effectivePendingInputSec * 1000 : 0,
    streamHeartbeatSec: effectiveStreamHeartbeatSec,
    streamHeartbeatMs: effectiveStreamHeartbeatSec > 0 ? effectiveStreamHeartbeatSec * 1000 : 0,
    streamActive: false,
    lastStreamAt: null,
    knownSubagentIds: new Set(),
    readOnlyBaseline: normalizedMode === 'read-only' ? effectiveBaseline : null,
    taskBaseline: effectiveBaseline,
    hadConcurrentWrite: Boolean(hadConcurrentWrite),
    otherWriteDetected: false,
    initialStartSeq: startSeq,
    inlineSummaryLimit: inlineSummaryLimit || DEFAULT_CONFIG.inlineSummaryLimit,
    reportDir: reportDir || DEFAULT_REPORT_DIR,
    reportFileNameTemplate: fileNameTemplate || DEFAULT_CONFIG.reportFileNameTemplate,
    reportGroupByWorkspace: groupByWorkspace !== false,
    offloadHeadChars: headLimit || DEFAULT_CONFIG.offloadHeadChars,
    offloadTailChars: tailLimit || DEFAULT_CONFIG.offloadTailChars,
    maxReportFiles: maxReportFiles || DEFAULT_CONFIG.maxReportFiles,
    extraWarnings: normalizedWarnings,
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

  const detectOtherWrite = () => {
    if (tracker.otherWriteDetected || tracker.state !== 'RUNNING' || !tracker.cwdKey) return;
    try {
      if (findActiveWriteLock(trackers, null, tracker.cwdKey, sessionId, refreshTrackerActivity)) {
        tracker.otherWriteDetected = true;
      }
    } catch {
      // 忽略并发写锁探测异常
    }
  };
  if (tracker.stallTimeoutMs > 0 || tracker.pendingInputNotifyMs > 0) {
    const pollIntervalMs =
      tracker.pendingInputNotifyMs > 0 && tracker.pendingInputNotifyMs <= 30_000
        ? Math.min(PENDING_INPUT_POLL_INTERVAL_MS, Math.max(1_000, Math.floor(tracker.pendingInputNotifyMs / 2)))
        : STALL_POLL_INTERVAL_MS;
    tracker.heartbeatTimer = setInterval(() => {
      refreshTrackerActivity(tracker);
      detectOtherWrite();
    }, pollIntervalMs);
    tracker.heartbeatTimer.unref?.();
  }

  async function waitForTurnSettled() {
    const subagents = safeServiceGet(ctx, 'subagents');
    for (let round = 0; round < 200; round++) {
      await agent.whenIdle();
      if (tracker.cancelRequested) break;
      const idleSeq = agent.session?.seq;
      if (typeof subagents?.waitForTreeWork !== 'function') break;
      const { endReason: currentEnd } = extractTurnResult(agent.session, tracker.startSeq, null, false);
      const stopKinds = new Set(['aborted', 'cancelled', 'error', 'blocked', 'interrupted', 'forked']);
      const currentKind =
        currentEnd && typeof currentEnd.kind === 'string'
          ? currentEnd.kind.trim().toLowerCase().replace(/_/gu, '-')
          : '';
      if (currentKind && stopKinds.has(currentKind)) break;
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

  async function evaluateFallbackDecision(classification) {
    const fb = tracker.fallback;
    const current = agent.model?.current?.() ?? null;
    const to = { provider: fb.provider, model: fb.model, reasoningEffort: fb.reasoningEffort };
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

    for (let round = 1; round <= 2; round++) {
      if (status !== 'ERROR') break;
      if (fallbacks.length > 0) break;
      // 只有真实模型/传输 error 才允许降级；blocked/interrupted/forked/max-tokens 等终止原因绝不重试
      const endReasonKind =
        endReason && typeof endReason.kind === 'string'
          ? endReason.kind.trim().toLowerCase().replace(/_/gu, '-')
          : '';
      if (!endReason || endReasonKind !== 'error') break;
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
        tracker.startSeq = Number(agent.session?.seq ?? tracker.startSeq ?? 0);
        tracker.lastSeq = tracker.startSeq;
        tracker.lastActivityAt = Date.now();
        tracker.pendingKey = null;
        tracker.inputId = null;
        tracker.pendingInputSince = null;
        tracker.waitingInput = false;
        tracker.stalled = false;
        tracker.streamActive = false;
        tracker.lastStreamAt = null;
        tracker.knownSubagentIds?.clear?.();
        tracker.attempts = (Number.isInteger(tracker.attempts) ? tracker.attempts : 1) + 1;
        if (typeof onAttemptChange === 'function') {
          try {
            onAttemptChange(tracker.attempts);
          } catch {
            // 忽略任务进度回调异常
          }
        }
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
        const finalMsg = readEndReasonFailure(endReason)?.message || rawSummary || '未知错误';
        endReason = {
          ...(endReason || {}),
          kind: 'error',
          error: new Error(`${finalMsg}（兜底 ${decision.to.provider}/${decision.to.model} 也失败）`),
        };
      }
    }

    const finalEndKind =
      endReason && typeof endReason.kind === 'string'
        ? endReason.kind.trim().toLowerCase().replace(/_/gu, '-')
        : '';
    if (tracker.cancelRequested && status === 'DONE' && finalEndKind !== 'completed') {
      status = 'CANCELLED';
    }
    const endReasonDescription = describeTurnEndReason(endReason);

    if (tracker.heartbeatTimer) {
      clearInterval(tracker.heartbeatTimer);
      tracker.heartbeatTimer = null;
    }
    tracker.streamActive = false;
    tracker.lastStreamAt = null;
    tracker.knownSubagentIds?.clear?.();
    tracker.stallWaiters.clear();

    const offload = offloadLongSummary({
      rawSummary,
      sessionId,
      taskId: tracker.taskId,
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
    const activeWriteNow = Boolean(
      findActiveWriteLock(trackers, null, tracker.cwdKey, sessionId, refreshTrackerActivity),
    );
    const concurrentWrite = tracker.hadConcurrentWrite || tracker.otherWriteDetected || activeWriteNow;
    const baseline = tracker.taskBaseline;
    const baselineWarning = baseline?.warning || null;
    let afterBaselineWarning = null;
    let turnChanges = null;
    let diffStat = null;
    if (baseline?.available && baseline.entries instanceof Map) {
      const afterBaseline = await captureWorkspaceBaseline(tracker.cwd);
      if (afterBaseline?.available && afterBaseline.entries instanceof Map) {
        const editedInfo = extractTurnEditedPaths(agent.session, tracker.initialStartSeq ?? tracker.startSeq);
        const compareEditedPaths = editedInfo.paths.size > 0 && !editedInfo.hasOpaqueTools;
        const classified = classifyWorkspaceChanges(baseline, afterBaseline, {
          cwd: tracker.cwd,
          editedPaths: compareEditedPaths ? editedInfo.paths : null,
          compareEditedPaths,
          attributionUncertain: concurrentWrite,
        });
        if (classified) {
          turnChanges = classified;
          diffStat = await collectTurnDiffStat(tracker.cwd, turnChanges, { afterBaseline });
        }
      } else {
        afterBaselineWarning = afterBaseline?.warning || '工作区基线对比失败：结束快照不可用';
      }
    }
    if (!turnChanges) {
      const unavailableWarning = baselineWarning || afterBaselineWarning;
      turnChanges = {
        files: [],
        preexistingCount: 0,
        preexistingSample: [],
        ...(unavailableWarning ? { baselineWarning: unavailableWarning } : {}),
        baselineUnavailable: true,
      };
      const rawDiffStat = await collectGitDiffStat(tracker.cwd);
      diffStat = markDiffStatUnclassified(rawDiffStat, {
        reason: afterBaselineWarning ? '工作区基线对比失败' : baselineWarning ? '工作区基线采集失败' : null,
      });
    }
    let readOnlyViolation = null;
    let readOnlyViolationWarning = null;
    const changedFiles =
      turnChanges && !turnChanges.baselineUnavailable ? turnChanges.files.map((file) => file.path) : [];
    if (tracker.accessMode === 'read-only' && baseline?.available && changedFiles.length > 0) {
      readOnlyViolation = { files: changedFiles, concurrentWrite };
      const previewFiles =
        changedFiles.slice(0, 6).join(', ') +
        (changedFiles.length > 6 ? ` 等 ${changedFiles.length} 个文件` : '');
      readOnlyViolationWarning = concurrentWrite
        ? `READ_ONLY_VIOLATION: 只读任务期间工作区发生文件变更（${previewFiles}），但同目录存在并发写任务，请核对归属。`
        : `READ_ONLY_VIOLATION: 只读任务结束时检测到工作区文件发生越界变更（${previewFiles}），请立即核查 git diff。`;
      logger?.warn?.(`[dsh-live-bridge] ${readOnlyViolationWarning}`);
    }
    const revertedFiles = (turnChanges?.files || [])
      .filter((file) => file.category === 'reverted')
      .map((file) => file.path);
    const revertedWarning =
      revertedFiles.length > 0
        ? `REVERTED: 基线已有未提交改动在本轮结束后变干净（可能被回滚/丢弃）：${
            revertedFiles.slice(0, 6).join(', ') +
            (revertedFiles.length > 6 ? ` 等 ${revertedFiles.length} 个` : '')
          }`
        : null;
    const currentModel = agent.model?.current?.() ?? null;
    const warnings = [
      ...tracker.extraWarnings,
      ...fallbackWarnings,
      endReasonDescription,
      baselineWarning || afterBaselineWarning,
      revertedWarning,
      readOnlyViolationWarning,
      extractWarning,
      offload.offloadWarning,
    ].filter(Boolean);

    tracker.question?.settle(null, true);
    tracker.state = status;
    tracker.pendingKey = null;
    tracker.inputId = null;
    tracker.pendingInputSince = null;
    tracker.waitingInput = false;
    tracker.stalled = false;
    tracker.finishedAt = Date.now();
    tracker.finalPayload = {
      ok: status !== 'ERROR',
      status,
      sessionId,
      ...(tracker.taskId ? { taskId: tracker.taskId } : {}),
      attempts: Number.isInteger(tracker.attempts) && tracker.attempts > 0 ? tracker.attempts : 1,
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
      turnChanges,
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
      ...(finalEndKind === 'error'
        ? { error: endReason.error?.message || String(endReason.error) }
        : status === 'ERROR' && endReasonDescription
          ? { error: endReasonDescription }
          : {}),
    };
    pruneTrackers(trackers);
    return tracker.finalPayload;
  })();

  trackers.set(sessionId, tracker);
  return tracker;
}

/** 同步等待本轮完成、待审批唤醒、卡死熔断或总超时，返回统一结果载荷 */
export async function waitForTurnOutcome(tracker, timeoutMs, logger) {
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
    return buildRunningSnapshot(tracker, logger, 'WAITING_INPUT');
  }
  if (outcome === 'stalled' && tracker.state === 'RUNNING') {
    return buildRunningSnapshot(tracker, logger, 'STALLED');
  }
  if (outcome === 'timeout' && tracker.state === 'RUNNING') {
    return buildRunningSnapshot(tracker, logger, 'TIMEOUT');
  }
  return tracker.finalPayload;
}

/** 中止运行中任务，并在返回前尽量等待会话空闲以释放同目录写锁 */
export async function cancelTrackedTask(dshAdapter, sessionTrackers, sessionId) {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!sid) throw new Error('缺少必填字段 sessionId');
  const tracker = sessionTrackers.get(sid);
  if (tracker) tracker.cancelRequested = true;
  let result;
  try {
    result = dshAdapter.cancelSession(sid);
  } catch (err) {
    if (tracker) tracker.cancelRequested = false;
    const msg = err instanceof Error ? err.message : String(err);
    const error = new Error(`取消会话 ${sid} 失败：${msg}`);
    error.name = 'NotFoundError';
    throw error;
  }
  tracker?.question?.settle(null, true);
  let lockReleased = !tracker || tracker.state !== 'RUNNING';
  if (!lockReleased) {
    const settled = await Promise.race([
      tracker.donePromise.then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), CANCEL_LOCK_WAIT_MS)),
    ]);
    lockReleased = settled === true || tracker.state !== 'RUNNING';
  }
  return { ok: true, sessionId: sid, result, lockReleased };
}

/** 读取模型目录条目公布的思考等级列表（兼容 efforts / levels 命名） */
export function readModelEfforts(entry) {
  const reasoning = entry && typeof entry.reasoning === 'object' && entry.reasoning !== null ? entry.reasoning : null;
  const list = Array.isArray(reasoning?.efforts)
    ? reasoning.efforts
    : Array.isArray(reasoning?.levels)
      ? reasoning.levels
      : null;
  if (!Array.isArray(list)) return [];
  return list
    .map((item) => (typeof item === 'string' ? item.trim() : typeof item?.id === 'string' ? item.id.trim() : ''))
    .filter(Boolean);
}

/** 校验配置的推理强度是否被目标模型支持 */
export function auditReasoningEffortForModel(effort, entry) {
  const value = typeof effort === 'string' ? effort.trim() : '';
  if (!value) return null;
  const efforts = readModelEfforts(entry);
  if (efforts.length === 0) {
    return `所配置的推理强度「${value}」不被该模型支持（该模型无思考等级），请改为跟随模型默认`;
  }
  if (efforts.includes(value)) return null;
  return `所配置的推理强度「${value}」不在该模型支持的档位（${efforts.join('/')}）内，请重新选择`;
}

/** 校验 UI 配置的默认渠道/模型与推理强度是否存在于实时模型目录 */
export function auditDefaultModelSelection(cfg, models) {
  if (!models || !Array.isArray(models.groups)) return null;
  const provider = typeof cfg.defaultProvider === 'string' && cfg.defaultProvider ? cfg.defaultProvider : null;
  const model = typeof cfg.defaultModel === 'string' && cfg.defaultModel ? cfg.defaultModel : null;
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
  return effortIssue ? `外包默认模型「${provider}/${model}」${effortIssue}` : null;
}

/** 校验应急兜底模型与推理强度是否存在于实时模型目录 */
export function auditFallbackModelSelection(cfg, models) {
  if (!models || !Array.isArray(models.groups)) return null;
  const provider = typeof cfg.fallbackProvider === 'string' && cfg.fallbackProvider ? cfg.fallbackProvider : null;
  const model = typeof cfg.fallbackModel === 'string' && cfg.fallbackModel ? cfg.fallbackModel : null;
  if (!provider || !model) return null;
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
  const effortIssue = auditReasoningEffortForModel(cfg.fallbackReasoningEffort, entry);
  return effortIssue ? `应急兜底模型「${provider}/${model}」${effortIssue}` : null;
}
