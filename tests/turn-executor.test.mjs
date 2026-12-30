import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-orch-te-'));
process.env.DSH_HOME = tmpDshHome;

const te = await import('../lib/turn-executor.js');

test.after(() => {
  te.disposeStreamActivityMonitor();
  fs.rmSync(tmpDshHome, { recursive: true, force: true });
});

test('classifyModelFailure 严格区分可降级与不可降级错误', () => {
  // 6 类可降级错误
  assert.equal(te.classifyModelFailure({ code: 'RATE_LIMIT' }).fallbackable, true);
  assert.equal(te.classifyModelFailure({ status: 429, message: 'Too Many Requests' }).category, 'rate_limit');
  assert.equal(te.classifyModelFailure({ code: 'QUOTA' }).category, 'quota');
  assert.equal(te.classifyModelFailure({ status: 402, message: 'insufficient_quota' }).fallbackable, true);
  assert.equal(te.classifyModelFailure({ code: 'INVALID_CREDENTIAL' }).category, 'auth');
  assert.equal(te.classifyModelFailure({ status: 503, message: 'overloaded' }).category, 'overloaded');
  assert.equal(te.classifyModelFailure({ code: 'TIMEOUT', message: 'ETIMEDOUT' }).category, 'network');
  assert.equal(te.classifyModelFailure({ code: 'UNKNOWN_MODEL' }).category, 'model_unavailable');

  // 不可降级错误（先判不可降级，防止误降）
  assert.deepEqual(te.classifyModelFailure({ code: 'ABORTED' }).fallbackable, false);
  for (const kind of ['aborted', 'cancelled', 'blocked', 'interrupted', 'forked', 'max-tokens']) {
    assert.equal(
      te.classifyModelFailure({ kind, message: '429 Too Many Requests; network timeout' }).fallbackable,
      false,
      `${kind} 结束原因绝不触发应急兜底`,
    );
  }
  assert.equal(te.classifyModelFailure({ code: 'BLOCKED', message: '429 rate limit' }).fallbackable, false);
  assert.equal(te.classifyModelFailure({ code: 'MAX_TOKENS', message: 'timeout' }).fallbackable, false);
  assert.equal(te.classifyModelFailure({ code: 'CONTEXT_WINDOW_EXCEEDED' }).fallbackable, false);
  assert.equal(te.classifyModelFailure({ code: 'CONTENT_REFUSED' }).fallbackable, false);
  assert.equal(te.classifyModelFailure({ code: 'TOOL_ACTIVATION_FAILED' }).fallbackable, false);
  assert.equal(te.classifyModelFailure({ code: 'EMPTY_RESPONSE' }).fallbackable, false);
  // 本地文件权限错误不能误判为模型鉴权失效
  const fsPerm = te.classifyModelFailure({ message: 'EACCES: permission denied, open file /tmp/a.txt' });
  assert.equal(fsPerm.fallbackable, false);
  assert.equal(fsPerm.category, 'unknown');
});

test('detectResultStatus 准确识别完成、中止、错误与 NEED_INPUT', () => {
  assert.equal(te.detectResultStatus('running', null, ''), 'RUNNING');
  assert.equal(te.detectResultStatus('timeout', null, ''), 'TIMEOUT');
  assert.equal(te.detectResultStatus('idle', { kind: 'error' }, 'STATUS: NEED_INPUT'), 'ERROR');
  assert.equal(te.detectResultStatus('idle', { kind: 'cancelled' }, ''), 'CANCELLED');
  assert.equal(te.detectResultStatus('idle', { kind: 'aborted', reason: { kind: 'user' } }, ''), 'CANCELLED');
  assert.equal(te.detectResultStatus('idle', { kind: 'blocked' }, ''), 'ERROR');
  assert.equal(te.detectResultStatus('idle', { kind: 'interrupted' }, ''), 'ERROR');
  assert.equal(te.detectResultStatus('idle', { kind: 'forked' }, ''), 'ERROR');
  assert.equal(te.detectResultStatus('idle', { kind: 'max-tokens' }, ''), 'ERROR');
  assert.equal(te.detectResultStatus('idle', { kind: 'max_tokens' }, ''), 'ERROR');
  assert.equal(te.detectResultStatus('idle', { kind: 'completed' }, 'STATUS: NEED_INPUT\n请确认字段名'), 'NEED_INPUT');
  assert.equal(te.detectResultStatus('idle', { kind: 'completed' }, '已完成全部改动'), 'DONE');
});

test('cancelTrackedTask 在调用 cancelSession 前标记取消，取消失败时恢复标记', async () => {
  const trackers = new Map();
  const tracker = { state: 'IDLE', cancelRequested: false, question: null };
  trackers.set('s-cancel', tracker);
  let observed = null;
  const result = await te.cancelTrackedTask(
    {
      cancelSession: (sid) => {
        observed = { sid, cancelRequested: tracker.cancelRequested };
        return { ok: true };
      },
    },
    trackers,
    's-cancel',
  );
  assert.equal(observed.sid, 's-cancel');
  assert.equal(observed.cancelRequested, true);
  assert.equal(result.ok, true);

  tracker.cancelRequested = false;
  await assert.rejects(
    () =>
      te.cancelTrackedTask(
        {
          cancelSession: () => {
            throw new Error('boom');
          },
        },
        trackers,
        's-cancel',
      ),
    /取消会话 s-cancel 失败/,
  );
  assert.equal(tracker.cancelRequested, false);
});

test('auditDefaultModelSelection 与 auditFallbackModelSelection 检查失效渠道/模型/档位', () => {
  const catalog = {
    groups: [
      {
        id: 'provider-a',
        name: 'Provider A',
        models: [
          { id: 'model-think', name: 'Think', reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } },
          { id: 'model-plain', name: 'Plain' },
        ],
      },
    ],
  };

  // 有效默认配置
  assert.equal(
    te.auditDefaultModelSelection(
      { defaultProvider: 'provider-a', defaultModel: 'model-think', defaultReasoningEffort: 'high' },
      catalog,
    ),
    null,
  );
  // 档位不被模型支持
  assert.match(
    te.auditDefaultModelSelection(
      { defaultProvider: 'provider-a', defaultModel: 'model-think', defaultReasoningEffort: 'max' },
      catalog,
    ),
    /不在该模型支持的档位/,
  );
  // 兜底模型允许无档位模型配合 null reasoningEffort
  assert.equal(
    te.auditFallbackModelSelection(
      {
        fallbackEnabled: true,
        fallbackProvider: 'provider-a',
        fallbackModel: 'model-plain',
        fallbackReasoningEffort: null,
      },
      catalog,
    ),
    null,
  );
  // 兜底模型渠道失效告警
  assert.match(
    te.auditFallbackModelSelection(
      {
        fallbackEnabled: true,
        fallbackProvider: 'provider-missing',
        fallbackModel: 'model-x',
        fallbackReasoningEffort: 'high',
      },
      catalog,
    ),
    /不在当前 DSH 模型目录中/,
  );
});

test('流式事件监听保活防止长思维链误报 STALLED，无进展超时则正常触发 STALLED', () => {
  let streamHandler = null;
  const mockCtx = {
    on(eventName, fn) {
      if (eventName === 'agent/assistant-stream') streamHandler = fn;
      return () => {
        if (streamHandler === fn) streamHandler = null;
      };
    },
    agents: { list: () => [], get: () => null },
    get: () => null,
  };

  const trackers = new Map();
  const monitor = te.initStreamActivityMonitor(mockCtx, trackers);
  assert.equal(monitor.available, true);
  assert.equal(te.isStreamActivityMonitorAvailable(), true);

  const now = Date.now();
  const tracker = {
    ctx: mockCtx,
    sessionId: 'sess-stream',
    state: 'RUNNING',
    agent: { session: { id: 'sess-stream', seq: 10 } },
    lastSeq: 10,
    startedAt: now - 200_000,
    lastActivityAt: now - 190_000,
    stallTimeoutMs: 180_000,
    pendingInputNotifyMs: 10_000,
    streamHeartbeatMs: 1_000,
    streamActive: false,
    lastStreamAt: null,
    stalled: true,
    waitingInput: false,
    pendingKey: null,
    pendingInputSince: null,
    stallWaiters: new Set(),
    subagentStates: new Map(),
    jobStates: new Map(),
    knownSubagentIds: new Set(),
  };
  trackers.set('sess-stream', tracker);

  // 收到主会话 chunk 帧应立刻刷新 lastActivityAt 并清除 stalled，不读取 chunk 内容
  streamHandler({
    agent: { session: { id: 'sess-stream', header: { id: 'sess-stream' } } },
    frame: { type: 'chunk' },
  });
  assert.equal(tracker.streamActive, true);
  assert.equal(tracker.stalled, false);
  const activeRes = te.refreshTrackerActivity(tracker);
  assert.equal(activeRes.stalled, false);

  // 模拟完全静默超过阈值：应触发 stalled 并唤醒 stallWaiters
  tracker.streamActive = false;
  tracker.lastStreamAt = null;
  tracker.lastActivityAt = Date.now() - 200_000;
  let notified = null;
  tracker.stallWaiters.add((signal) => {
    notified = signal;
  });
  const stalledRes = te.refreshTrackerActivity(tracker);
  assert.equal(stalledRes.stalled, true);
  assert.equal(notified, 'stalled');

  monitor.dispose();
  assert.equal(te.isStreamActivityMonitorAvailable(), false);
});

test('refreshTrackerActivity 检测到待审批弹窗达到阈值立即唤醒 WAITING_INPUT 且不误报 STALLED', () => {
  const mockCtx = {
    agents: { list: () => [], get: () => null },
    get(name) {
      if (name === 'typertGateway') {
        return {
          getPendingRemoteEvents: () => [{ agentId: 'sess-approve', event: 'approval/request' }],
        };
      }
      return null;
    },
  };
  const now = Date.now();
  const tracker = {
    ctx: mockCtx,
    sessionId: 'sess-approve',
    state: 'RUNNING',
    agent: { session: { id: 'sess-approve', seq: 1 } },
    lastSeq: 1,
    startedAt: now - 300_000,
    lastActivityAt: now - 250_000,
    stallTimeoutMs: 180_000,
    pendingInputNotifyMs: 5_000,
    streamHeartbeatMs: 0,
    streamActive: false,
    lastStreamAt: null,
    stalled: false,
    waitingInput: false,
    pendingKey: 'sess-approve:approval/request',
    pendingInputSince: now - 6_000,
    stallWaiters: new Set(),
    subagentStates: new Map(),
    jobStates: new Map(),
    knownSubagentIds: new Set(),
  };

  let signal = null;
  tracker.stallWaiters.add((s) => {
    signal = s;
  });
  const res = te.refreshTrackerActivity(tracker);
  assert.equal(res.waitingInput, true);
  assert.equal(res.stalled, false);
  assert.equal(signal, 'waiting_input');
});

test('startTurnTracker 遭遇可降级 429 错误在同会话自动兜底重试一次，不可降级错误不重试', async () => {
  const catalog = {
    groups: [
      {
        id: 'provider-fallback',
        name: 'Fallback Provider',
        models: [{ id: 'model-fallback', name: 'Fallback Model', reasoning: { efforts: [{ id: 'high' }] } }],
      },
    ],
  };

  // 场景 A：首次 429 失败，自动切兜底模型在同一会话续写一次并成功
  let selectedModel = { provider: 'provider-primary', model: 'model-primary', reasoningEffort: 'high' };
  let promptCalls = 0;
  let currentEvents = [
    { seq: 1, type: 'turn/start' },
    { seq: 2, type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: 'rate limited' } } } },
  ];
  const agentA = {
    status: 'idle',
    session: {
      id: 'sess-fb-ok',
      get seq() {
        return currentEvents[currentEvents.length - 1]?.seq ?? 0;
      },
      snapshotEvents(since = 0) {
        return currentEvents.filter((e) => e.seq >= since);
      },
    },
    model: {
      current: () => selectedModel,
      select: (next) => {
        selectedModel = { ...next };
      },
    },
    whenIdle: async () => {},
  };
  const ctxA = {
    agents: { list: () => [], get: () => agentA },
    llm: { resolveCallConfig: async () => ({}) },
    sessionController: {
      prompt: async () => {
        promptCalls += 1;
        currentEvents = [
          ...currentEvents,
          { seq: 3, type: 'turn/start' },
          { seq: 4, type: 'assistant/message', data: { content: '兜底模型续写完成' } },
          { seq: 5, type: 'turn/end', data: { reason: { kind: 'completed' } } },
        ];
      },
    },
    get: () => null,
  };

  const trackers = new Map();
  let attemptCount = 1;
  const trackerA = te.startTurnTracker(trackers, {
    ctx: ctxA,
    readModelCatalog: async () => catalog,
    sessionId: 'sess-fb-ok',
    agent: agentA,
    workspace: null,
    cwd: tmpDshHome,
    title: '测试兜底',
    sourceConversationId: 'conv-fb',
    taskId: 'task_fb1',
    onAttemptChange: (n) => {
      attemptCount = n;
    },
    agentPreset: 'standard',
    accessMode: 'write',
    startSeq: 1,
    stallTimeoutSec: 0,
    pendingInputNotifySec: 0,
    inlineSummaryLimit: 8000,
    fallback: {
      fallbackEnabled: true,
      fallbackProvider: 'provider-fallback',
      fallbackModel: 'model-fallback',
      fallbackReasoningEffort: 'high',
    },
  });

  const resultA = await trackerA.donePromise;
  assert.equal(promptCalls, 1);
  assert.equal(attemptCount, 2);
  assert.equal(resultA.status, 'DONE');
  assert.equal(resultA.summary, '兜底模型续写完成');
  assert.equal(resultA.fallback?.triggered, true);
  assert.equal(resultA.fallback?.category, 'rate_limit');
  assert.equal(selectedModel.provider, 'provider-fallback');

  // 场景 B：不可降级 CONTEXT_WINDOW_EXCEEDED 绝不触发兜底重试
  let promptCallsB = 0;
  const eventsB = [
    { seq: 1, type: 'turn/start' },
    { seq: 2, type: 'turn/end', data: { reason: { kind: 'error', error: { code: 'CONTEXT_WINDOW_EXCEEDED', message: 'context too long' } } } },
  ];
  const agentB = {
    status: 'idle',
    session: {
      id: 'sess-no-fb',
      seq: 2,
      snapshotEvents: (since = 0) => eventsB.filter((e) => e.seq >= since),
    },
    model: { current: () => ({ provider: 'provider-primary', model: 'model-primary' }), select: () => {} },
    whenIdle: async () => {},
  };
  const ctxB = {
    agents: { list: () => [], get: () => agentB },
    llm: { resolveCallConfig: async () => ({}) },
    sessionController: {
      prompt: async () => {
        promptCallsB += 1;
      },
    },
    get: () => null,
  };
  const trackerB = te.startTurnTracker(trackers, {
    ctx: ctxB,
    readModelCatalog: async () => catalog,
    sessionId: 'sess-no-fb',
    agent: agentB,
    workspace: null,
    cwd: tmpDshHome,
    title: '不降级',
    sourceConversationId: 'conv-no-fb',
    taskId: 'task_fb2',
    agentPreset: 'standard',
    accessMode: 'write',
    startSeq: 1,
    stallTimeoutSec: 0,
    pendingInputNotifySec: 0,
    inlineSummaryLimit: 8000,
    fallback: {
      fallbackEnabled: true,
      fallbackProvider: 'provider-fallback',
      fallbackModel: 'model-fallback',
      fallbackReasoningEffort: 'high',
    },
  });

  const resultB = await trackerB.donePromise;
  assert.equal(promptCallsB, 0);
  assert.equal(resultB.status, 'ERROR');
  assert.equal(resultB.fallback, undefined);
});
