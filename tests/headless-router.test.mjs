import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

const tmpDshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-orch-headless-'));
process.env.DSH_HOME = tmpDshHome;

const { createBridgeRouter, resolveHeadlessMode } = await import('../mcp-server/bridge-router.mjs');
const { createSdkHeadlessRunner } = await import('../mcp-server/sdk-runner.mjs');
const { formatRunReport } = await import('../mcp-server/shared.mjs');
const { findActiveSdkLease, loadHandoffQueue } = await import('../lib/headless-handoff.js');
const { STREAM_HEARTBEAT_PREFIX } = await import('../lib/sdk-stream-heartbeat-plugin.js');

const WAIT_SCRIPT_PATH = fileURLToPath(new URL('../mcp-server/wait.mjs', import.meta.url));

test.after(() => {
  fs.rmSync(tmpDshHome, { recursive: true, force: true });
});

/** 构造基于内存流的 Mock SDK 子进程，按换行分帧响应 JSON-RPC */
function createMockSdkSpawner(scenarioHandler) {
  const spawned = [];
  const spawnProcess = (opts) => {
    const child = new EventEmitter();
    child.pid = 40_000 + spawned.length;
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.killed = false;
    child.kill = () => {
      if (child.killed) return;
      child.killed = true;
      child.exitCode = 0;
      child.stdout.end();
      child.emit('exit', 0, null);
    };

    const sendFrame = (obj) => {
      if (!child.stdout.destroyed) {
        child.stdout.write(`${JSON.stringify(obj)}\n`);
      }
    };

    const serverSidePending = new Map();
    let serverReqId = 1000;
    const callClient = (method, params) =>
      new Promise((resolve, reject) => {
        const id = serverReqId++;
        serverSidePending.set(id, { resolve, reject });
        sendFrame({ jsonrpc: '2.0', id, method, params });
      });

    const ctx = {
      index: spawned.length,
      opts,
      sendFrame,
      sendStderr: (line) => {
        if (!child.stderr.destroyed) child.stderr.write(line);
      },
      callClient,
      closeProcess: () => {
        child.exitCode = 0;
        child.stdout.end();
        child.emit('exit', 0, null);
      },
    };
    spawned.push(ctx);

    const rl = readline.createInterface({ input: child.stdin });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const msg = JSON.parse(trimmed);
      if (msg.id !== undefined && !msg.method) {
        const waiter = serverSidePending.get(msg.id);
        if (waiter) {
          serverSidePending.delete(msg.id);
          if (msg.error) waiter.reject(new Error(msg.error.message));
          else waiter.resolve(msg.result);
        }
        return;
      }
      if (msg.method === 'shutdown') {
        sendFrame({ jsonrpc: '2.0', id: msg.id, result: {} });
        setTimeout(() => ctx.closeProcess(), 10);
        return;
      }
      Promise.resolve(scenarioHandler(ctx, msg))
        .then((result) => {
          if (result !== undefined) {
            sendFrame({ jsonrpc: '2.0', id: msg.id, result });
          }
        })
        .catch((err) => {
          sendFrame({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
          });
        });
    });

    return child;
  };
  return { spawnProcess, spawned };
}

test('bridge-router：桌面在线优先；通信超时与 HTTP 报错绝不跨端重发；确认离线且开启才降级', async () => {
  let mode = 'sdk-preset';
  let sdkCalls = 0;
  let desktopCalls = 0;

  const fakeSdk = {
    hasActiveSession: () => false,
    hasTask: () => false,
    isSessionLeased: () => false,
  };

  const router = createBridgeRouter({
    callDesktopBridge: async () => {},
    probeDesktopHealth: async () => false,
    getHeadlessMode: () => mode,
    sdkRunner: fakeSdk,
  });

  // 1. 桌面在线：始终走桌面，不触碰 SDK
  const onlineRes = await router.dispatch({
    operation: 'run',
    desktopCall: async () => {
      desktopCalls += 1;
      return { ok: true, from: 'desktop' };
    },
    sdkCall: async () => {
      sdkCalls += 1;
      return { ok: true, from: 'sdk' };
    },
  });
  assert.equal(onlineRes.backend, 'desktop');
  assert.equal(desktopCalls, 1);
  assert.equal(sdkCalls, 0);

  // 2. 通信超时（AbortError）：绝不跨端重发到 SDK
  await assert.rejects(
    () =>
      router.dispatch({
        operation: 'run',
        desktopCall: async () => {
          const err = new Error('调用超时');
          err.name = 'AbortError';
          throw err;
        },
        sdkCall: async () => {
          sdkCalls += 1;
          return { ok: true };
        },
      }),
    /调用超时/,
  );
  assert.equal(sdkCalls, 0);

  // 3. HTTP 409 / 500 业务或服务错误：绝不跨端重发到 SDK
  await assert.rejects(
    () =>
      router.dispatch({
        operation: 'run',
        desktopCall: async () => {
          const err = new Error('写锁冲突');
          err.isHttpError = true;
          err.status = 409;
          throw err;
        },
        sdkCall: async () => {
          sdkCalls += 1;
          return { ok: true };
        },
      }),
    /写锁冲突/,
  );
  assert.equal(sdkCalls, 0);

  // 4. 确认离线（isBridgeOffline）且关闭无界面模式（off）：报错并提示如何启用，不启动 SDK
  mode = 'off';
  await assert.rejects(
    () =>
      router.dispatch({
        operation: 'run',
        desktopCall: async () => {
          const err = new Error('connect ECONNREFUSED 127.0.0.1:24810');
          err.isBridgeOffline = true;
          throw err;
        },
        sdkCall: async () => {
          sdkCalls += 1;
          return { ok: true };
        },
      }),
    /无界面执行模式/,
  );
  assert.equal(sdkCalls, 0);

  // 5. 确认离线且启用 sdk-preset：按需路由到 SDK
  mode = 'sdk-preset';
  const offlineRes = await router.dispatch({
    operation: 'run',
    desktopCall: async () => {
      const err = new Error('connect ECONNREFUSED 127.0.0.1:24810');
      err.isBridgeOffline = true;
      throw err;
    },
    sdkCall: async () => {
      sdkCalls += 1;
      return { ok: true, executionBackend: 'sdk-preset' };
    },
  });
  assert.equal(offlineRes.backend, 'sdk-preset');
  assert.equal(sdkCalls, 1);
});

test('bridge-router：会话亲和、单写者租约拦截与 desktop-silent 备选启动', async () => {
  let leased = true;
  let activeInSdk = true;
  let desktopCount = 0;
  let sdkCount = 0;

  const router1 = createBridgeRouter({
    callDesktopBridge: async () => {},
    probeDesktopHealth: async () => false,
    getHeadlessMode: () => 'sdk-preset',
    sdkRunner: {
      hasActiveSession: (sid) => activeInSdk && sid === 'sess-live',
      hasTask: () => false,
      isSessionLeased: (sid) => leased && sid === 'sess-live',
    },
  });

  // 1. 中途打开桌面端时，SDK 活跃会话的状态查询仍直连 SDK，不串到桌面
  const st = await router1.dispatch({
    operation: 'status',
    sessionAffinityId: 'sess-live',
    desktopCall: async () => {
      desktopCount += 1;
      return { ok: true };
    },
    sdkCall: async () => {
      sdkCount += 1;
      return { ok: true, status: 'RUNNING' };
    },
  });
  assert.equal(st.backend, 'sdk-preset');
  assert.equal(desktopCount, 0);
  assert.equal(sdkCount, 1);

  // 2. SDK 租约未释放但本地非活跃追踪时，resume 拒绝交由桌面端双写
  activeInSdk = false;
  await assert.rejects(
    () =>
      router1.dispatch({
        operation: 'resume',
        sessionAffinityId: 'sess-live',
        rejectDesktopIfSdkLeased: true,
        desktopCall: async () => {
          desktopCount += 1;
          return { ok: true };
        },
        sdkCall: async () => ({ ok: true }),
      }),
    /单写者保护/,
  );
  assert.equal(desktopCount, 0);

  // 3. 备选模式 desktop-silent：离线拉起桌面并等 /health 就绪后走桌面 Bridge
  let launched = 0;
  let healthy = false;
  const router2 = createBridgeRouter({
    callDesktopBridge: async () => {},
    probeDesktopHealth: async () => healthy,
    getHeadlessMode: () => 'desktop-silent',
    sdkRunner: null,
    launchDesktopSilent: async () => {
      launched += 1;
      healthy = true;
      return { ok: true, pid: 9999 };
    },
    sleep: async () => {},
    desktopReadyWaitMs: 5000,
    desktopPollIntervalMs: 10,
  });

  let attempts = 0;
  const silentRes = await router2.dispatch({
    operation: 'run',
    desktopCall: async () => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('ECONNREFUSED');
        err.isBridgeOffline = true;
        throw err;
      }
      return { ok: true, from: 'desktop-after-launch' };
    },
    sdkCall: async () => {
      throw new Error('不应走 sdk');
    },
  });
  assert.equal(launched, 1);
  assert.equal(attempts, 2);
  assert.equal(silentRes.backend, 'desktop-silent');
  assert.equal(silentRes.result.from, 'desktop-after-launch');
});

test('resolveHeadlessMode 优先级：环境变量 > 本地配置 > 默认 off', () => {
  const cfgPath = path.join(tmpDshHome, 'mode-cfg.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ headlessMode: 'sdk-preset' }), 'utf8');

  assert.equal(resolveHeadlessMode({ configFilePath: cfgPath, env: {} }), 'sdk-preset');
  assert.equal(
    resolveHeadlessMode({ configFilePath: cfgPath, env: { DSH_HEADLESS_MODE: 'desktop-silent' } }),
    'desktop-silent',
  );
  assert.equal(
    resolveHeadlessMode({ configFilePath: cfgPath, env: { DSH_HEADLESS_MODE: 'off' } }),
    'off',
  );
  assert.equal(resolveHeadlessMode({ configFilePath: path.join(tmpDshHome, 'missing.json'), env: {} }), 'off');
});

test('sdk-runner 全链路：429 兜底重试、权限审批回传 AGY 确认、原生提问、跨 cwd 重建进程防串目录', async () => {
  const approvalOutcomes = [];
  const questionAnswers = [];
  const initializedCwds = [];
  let waitResolverBySession = new Map();

  const mock = createMockSdkSpawner(async (ctx, msg) => {
    if (msg.method === 'initialize') {
      initializedCwds.push(msg.params.cwd);
      return { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } };
    }
    if (msg.method === 'session/working-directory/set') {
      return { cwd: msg.params.path };
    }
    if (msg.method === 'session/resume') {
      return {};
    }
    if (msg.method === 'session/query') {
      const sid = msg.params.sessionId;
      const text = msg.params.contentBlocks?.[0]?.text || '';
      const mode = text.includes('TRIGGER_QUESTION')
        ? 'question'
        : text.includes('TRIGGER_429') && ctx.index === 0
          ? 'rate_limit'
          : 'normal';

      const done = (async () => {
        if (mode === 'rate_limit') {
          ctx.sendFrame({
            jsonrpc: '2.0',
            method: 'session.event',
            params: {
              sessionId: sid,
              event: {
                seq: 1,
                type: 'turn/end',
                data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: '429 limited' } } },
              },
            },
          });
          return;
        }
        if (mode === 'question') {
          // 1. 先模拟一次敏感审批：挂起回传 AGY 询问用户，由用户确认后经 dsh_answer 回传 allowed-once
          const approval = await ctx.callClient('approval/request', {
            sessionId: sid,
            toolName: 'bash',
            reason: '运行 git status',
          });
          approvalOutcomes.push(approval);

          // 2. 再发起一次原生提问：等待编排端通过 dsh_answer 回答
          const ans = await ctx.callClient('user-question/ask', {
            sessionId: sid,
            requestId: 'req-q1',
            questions: [{ id: 'q1', prompt: '选择方案？', options: ['A', 'B'] }],
          });
          questionAnswers.push(ans);
        }

        ctx.sendFrame({
          jsonrpc: '2.0',
          method: 'session.event',
          params: {
            sessionId: sid,
            event: {
              seq: 10,
              type: 'assistant/message',
              data: { content: ctx.index === 1 ? '兜底续写完成' : '无界面执行成功' },
            },
          },
        });
        ctx.sendFrame({
          jsonrpc: '2.0',
          method: 'session.event',
          params: {
            sessionId: sid,
            event: { seq: 11, type: 'turn/end', data: { reason: { kind: 'completed' } } },
          },
        });
      })();

      waitResolverBySession.set(sid, done);
      return { kind: 'prompt', messageId: 'm-1' };
    }
    if (msg.method === 'session/wait') {
      const p = waitResolverBySession.get(msg.params.sessionId);
      if (p) await p;
      return {};
    }
    return {};
  });

  const runner = createSdkHeadlessRunner({
    dshHome: tmpDshHome,
    findCli: () => '/mock/dsh',
    detectVersion: () => '0.4.0-alpha.1',
    spawnProcess: mock.spawnProcess,
    readDesktopPatch: () => '',
    discoverBackendPlugins: () => [],
    readConfig: () => ({
      defaultProvider: 'provider-primary',
      defaultModel: 'model-primary',
      defaultReasoningEffort: null,
      defaultAgentPreset: 'standard',
      autoReuseSession: false,
      reuseMaxIdleMinutes: 0,
      defaultTimeoutSec: 60,
      defaultStallTimeoutSec: 0,
      inlineSummaryLimit: 8000,
      defaultAccessMode: 'write',
      reportDir: path.join(tmpDshHome, 'reports'),
      reportFileNameTemplate: '{sessionId}-{timestamp}.md',
      reportGroupByWorkspace: false,
      offloadHeadChars: 3000,
      offloadTailChars: 3500,
      maxReportFiles: 50,
      maxConvMapEntries: 50,
      clientTimeZone: 'Asia/Shanghai',
      fallbackEnabled: true,
      fallbackProvider: 'provider-fallback',
      fallbackModel: 'model-fallback',
      fallbackReasoningEffort: 'high',
      headlessMode: 'sdk-preset',
      headlessIdleMinutes: 10,
    }),
  });

  try {
    const dirA = path.join(tmpDshHome, 'repo-alpha');
    const dirB = path.join(tmpDshHome, 'repo-beta');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    // 场景 1：429 限流 -> 自动同会话切换兜底模型重试 1 次（重启进程 + session/resume）并成功
    const fbRes = await runner.run({
      task: 'TRIGGER_429 测试兜底',
      cwd: dirA,
      sourceConversationId: 'conv-sdk-1',
      sourceHost: 'Antigravity',
      title: '兜底验证',
      wait: true,
    });
    assert.equal(fbRes.status, 'DONE');
    assert.equal(fbRes.attempts, 2);
    assert.equal(fbRes.fallback?.triggered, true);
    assert.equal(fbRes.fallback?.ok, true);
    assert.equal(fbRes.summary, '兜底续写完成');
    assert.equal(fbRes.model.provider, 'provider-fallback');
    assert.equal(findActiveSdkLease(fbRes.sessionId, { dshHome: tmpDshHome }), null);
    assert.ok(loadHandoffQueue(tmpDshHome).some((item) => item.sessionId === fbRes.sessionId));

    // 场景 2：切换到另一个项目目录 dirB，必须重建 SDK 进程传入 dirB（防止会话头串到 dirA）
    // 同时测试审批回传 AGY -> 用户批准 allowed-once -> 再回答原生提问 -> 完成
    const approvalWaiting = await runner.run({
      task: 'TRIGGER_QUESTION 需要审批与提问',
      cwd: dirB,
      sourceConversationId: 'conv-sdk-2',
      sourceHost: 'Antigravity',
      title: '审批与提问验证',
      wait: true,
      timeoutMs: 15_000,
    });
    assert.equal(approvalWaiting.status, 'WAITING_INPUT');
    assert.equal(approvalWaiting.questionRequest?.kind, 'approval');
    assert.equal(approvalWaiting.questionRequest?.toolName, 'bash');
    assert.equal(initializedCwds[initializedCwds.length - 1], fs.realpathSync.native(dirB));

    // 用户同意本次审批，经 dsh_answer 回传 allowed-once
    const apprAns = await runner.answer({
      sessionId: approvalWaiting.sessionId,
      requestId: approvalWaiting.questionRequest.requestId,
      answers: [{ id: 'approval', selected: ['允许本次（allowed-once）'] }],
    });
    assert.equal(apprAns.ok, true);
    assert.equal(apprAns.kind, 'approval');
    assert.equal(apprAns.outcome, 'allowed-once');

    // 审批放行后推进到下一个原生提问
    const qWaiting = await runner.status({
      sessionId: approvalWaiting.sessionId,
      waitMs: 10_000,
      afterInputId: approvalWaiting.inputId,
    });
    assert.equal(qWaiting.status, 'WAITING_INPUT');
    assert.equal(qWaiting.questionRequest?.requestId, 'req-q1');
    assert.deepEqual(approvalOutcomes, [{ outcome: 'allowed-once' }]);

    const ansRes = await runner.answer({
      sessionId: approvalWaiting.sessionId,
      requestId: 'req-q1',
      answers: [{ id: 'q1', selected: ['A'] }],
    });
    assert.equal(ansRes.ok, true);
    assert.equal(ansRes.delegated, false);

    const finalRes = await runner.status({ sessionId: approvalWaiting.sessionId, waitMs: 10_000 });
    assert.equal(finalRes.status, 'DONE');
    assert.equal(finalRes.summary, '无界面执行成功');
    assert.deepEqual(questionAnswers, [{ answers: [{ id: 'q1', selected: ['A'] }] }]);
  } finally {
    await runner.shutdown('test-end');
  }
});

test('sdk-preset 零 Token 后台等待：只读 /status 鉴权端点 + 真实 wait.mjs 进程自动发现并回收完成报告', async () => {
  const headlessHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-orch-wait-'));
  let finishTurn = null;
  let currentSid = null;
  let currentCtx = null;

  const mock = createMockSdkSpawner(async (ctx, msg) => {
    if (msg.method === 'initialize') {
      return { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } };
    }
    if (msg.method === 'session/working-directory/set') {
      return { cwd: msg.params.path };
    }
    if (msg.method === 'session/query') {
      currentSid = msg.params.sessionId;
      currentCtx = ctx;
      return { kind: 'prompt', messageId: 'm-bg' };
    }
    if (msg.method === 'session/wait') {
      await new Promise((resolve) => {
        finishTurn = resolve;
      });
      currentCtx.sendFrame({
        jsonrpc: '2.0',
        method: 'session.event',
        params: {
          sessionId: currentSid,
          event: { seq: 1, type: 'assistant/message', data: { content: '后台等待回收成功' } },
        },
      });
      currentCtx.sendFrame({
        jsonrpc: '2.0',
        method: 'session.event',
        params: {
          sessionId: currentSid,
          event: { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } },
        },
      });
      return {};
    }
    return {};
  });

  const runner = createSdkHeadlessRunner({
    dshHome: headlessHome,
    findCli: () => '/mock/dsh',
    detectVersion: () => '0.4.0-alpha.1',
    spawnProcess: mock.spawnProcess,
    readDesktopPatch: () => '',
    readConfig: () => ({
      defaultProvider: 'provider-primary',
      defaultModel: 'model-primary',
      defaultReasoningEffort: null,
      defaultAgentPreset: 'standard',
      autoReuseSession: false,
      reuseMaxIdleMinutes: 0,
      defaultTimeoutSec: 60,
      defaultStallTimeoutSec: 0,
      inlineSummaryLimit: 8000,
      defaultAccessMode: 'read-only',
      reportDir: path.join(headlessHome, 'reports'),
      reportFileNameTemplate: '{sessionId}-{timestamp}.md',
      reportGroupByWorkspace: false,
      offloadHeadChars: 3000,
      offloadTailChars: 3500,
      maxReportFiles: 50,
      maxConvMapEntries: 50,
      clientTimeZone: 'Asia/Shanghai',
      fallbackEnabled: false,
      fallbackProvider: null,
      fallbackModel: null,
      fallbackReasoningEffort: null,
      headlessMode: 'sdk-preset',
      headlessIdleMinutes: 10,
    }),
  });

  try {
    // 1. 非阻塞派单（wait: false）应立即返回 RUNNING，且报告包含 WAIT_SCRIPT
    const started = await runner.run({
      task: '后台执行任务',
      cwd: headlessHome,
      sourceConversationId: 'conv-wait-1',
      sourceHost: 'Antigravity',
      title: '后台零Token等待',
      wait: false,
    });
    assert.equal(started.status, 'RUNNING');
    const reportText = formatRunReport(started, { waitScriptPath: WAIT_SCRIPT_PATH, mode: 'mcp' });
    assert.match(reportText, /WAIT_SCRIPT:/);

    // 2. 验证只读 /status 端点已自动启动并写入 .live-bridge-headless-runtime.json
    const runtimeFile = path.join(headlessHome, '.live-bridge-headless-runtime.json');
    assert.equal(fs.existsSync(runtimeFile), true);
    const statusUrl = runner.getStatusServerUrl();
    assert.ok(statusUrl);

    // 无 Token 访问必返 401
    const unauth = await fetch(`${statusUrl}/status?sessionId=${encodeURIComponent(started.sessionId)}`);
    assert.equal(unauth.status, 401);

    // 有效 Token 长轮询窗口到期应返回 RUNNING（绝不误报 TIMEOUT）
    const token = fs.readFileSync(path.join(headlessHome, '.live-bridge-token'), 'utf8').trim();
    const runningPoll = await fetch(
      `${statusUrl}/status?sessionId=${encodeURIComponent(started.sessionId)}&taskId=${encodeURIComponent(started.taskId)}&waitMs=40`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    assert.equal(runningPoll.status, 200);
    const runningJson = await runningPoll.json();
    assert.equal(runningJson.status, 'RUNNING');

    // 3. 拉起真实 wait.mjs 进程（指向未监听的桌面端口模拟桌面离线，自动发现无界面状态端点）
    const waitChild = spawn(
      process.execPath,
      [WAIT_SCRIPT_PATH, started.sessionId, '1', '--task-id', started.taskId],
      {
        env: {
          ...process.env,
          DSH_HOME: headlessHome,
          DSH_LIVE_BRIDGE_URL: 'http://127.0.0.1:1',
          DSH_LIVE_BRIDGE_RUNTIME_FILE: path.join(headlessHome, '.live-bridge-runtime.json'),
          DSH_LIVE_BRIDGE_HEADLESS_RUNTIME_FILE: runtimeFile,
          DSH_LIVE_BRIDGE_TOKEN_FILE: path.join(headlessHome, '.live-bridge-token'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      },
    );
    const waitOut = [];
    const waitErr = [];
    waitChild.stdout.on('data', (d) => waitOut.push(d.toString('utf8')));
    waitChild.stderr.on('data', (d) => waitErr.push(d.toString('utf8')));

    // 延迟 150ms 后放行后台任务完成
    setTimeout(() => finishTurn?.(), 150);

    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waitChild.kill();
        reject(new Error(`wait.mjs 超时未退出: stderr=${waitErr.join('')}`));
      }, 15_000);
      waitChild.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });

    assert.equal(exitCode, 0, `wait.mjs 异常退出: stderr=${waitErr.join('')}`);
    const waitText = waitOut.join('');
    assert.match(waitText, /STATUS: DONE/);
    assert.match(waitText, /EXECUTION_BACKEND: sdk-preset/);
    assert.match(waitText, /后台等待回收成功/);
  } finally {
    await runner.shutdown('test-wait-end');
    assert.equal(fs.existsSync(path.join(headlessHome, '.live-bridge-headless-runtime.json')), false);
    fs.rmSync(headlessHome, { recursive: true, force: true });
  }
});

test('sdk-runner 流式保活心跳防长思考误报 STALLED，且快照输出 STREAM 与离线 MCP/兜底能力摘要', async () => {
  const hbHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-orch-hb-'));
  fs.mkdirSync(path.join(hbHome, 'profiles', 'desktop'), { recursive: true });
  fs.writeFileSync(
    path.join(hbHome, 'profiles', 'desktop', 'cordis.patch.yml'),
    [
      '- id: mcp-alpha',
      '  name: "@deepseek-ai/dsh-mcp-client"',
      '  config:',
      '    serverName: demo-db',
      '    transport: stdio',
      '- id: mcp-beta',
      '  name: "@deepseek-ai/dsh-mcp-client"',
      '  disabled: true',
      '  config:',
      '    serverName: disabled-mcp',
      '    transport: sse',
    ].join('\n'),
    'utf8',
  );

  let fakeNow = 1_700_000_000_000;
  let releaseTurn = null;
  let activeSid = null;
  let activeCtx = null;
  let queryReadyResolve = null;
  const queryReady = new Promise((resolve) => {
    queryReadyResolve = resolve;
  });

  const mock = createMockSdkSpawner(async (ctx, msg) => {
    if (msg.method === 'initialize') {
      activeCtx = ctx;
      ctx.sendStderr(`${STREAM_HEARTBEAT_PREFIX}${JSON.stringify({ type: 'ready', available: true, intervalSec: 15 })}\n`);
      return { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } };
    }
    if (msg.method === 'session/working-directory/set') return { cwd: msg.params.path };
    if (msg.method === 'session/query') {
      activeSid = msg.params.sessionId;
      queryReadyResolve?.();
      return { kind: 'prompt', messageId: 'm-hb' };
    }
    if (msg.method === 'session/wait') {
      await new Promise((resolve) => {
        releaseTurn = resolve;
      });
      activeCtx.sendFrame({
        jsonrpc: '2.0',
        method: 'session.event',
        params: {
          sessionId: activeSid,
          event: { seq: 1, type: 'assistant/message', data: { content: '长思考后顺利完成' } },
        },
      });
      activeCtx.sendFrame({
        jsonrpc: '2.0',
        method: 'session.event',
        params: {
          sessionId: activeSid,
          event: { seq: 2, type: 'turn/end', data: { reason: { kind: 'completed' } } },
        },
      });
      return {};
    }
    return {};
  });

  const runner = createSdkHeadlessRunner({
    dshHome: hbHome,
    findCli: () => '/mock/dsh',
    detectVersion: () => '0.4.0-alpha.1',
    spawnProcess: mock.spawnProcess,
    readDesktopPatch: () => '',
    discoverBackendPlugins: () => [],
    now: () => fakeNow,
    heartbeatCheckIntervalMs: 20,
    readConfig: () => ({
      defaultProvider: 'provider-primary',
      defaultModel: 'model-primary',
      defaultReasoningEffort: 'high',
      defaultAgentPreset: 'standard',
      autoReuseSession: true,
      reuseMaxIdleMinutes: 30,
      defaultTimeoutSec: 300,
      defaultStallTimeoutSec: 180,
      streamHeartbeatSec: null,
      inlineSummaryLimit: 8000,
      includeSessionHistoryDefault: true,
      defaultAccessMode: 'read-only',
      reportDir: path.join(hbHome, 'reports'),
      reportFileNameTemplate: '{sessionId}-{timestamp}.md',
      reportGroupByWorkspace: false,
      offloadHeadChars: 3000,
      offloadTailChars: 3500,
      maxReportFiles: 50,
      maxConvMapEntries: 50,
      clientTimeZone: 'Asia/Shanghai',
      fallbackEnabled: true,
      fallbackProvider: 'provider-fb',
      fallbackModel: 'model-fb',
      fallbackReasoningEffort: 'medium',
      headlessMode: 'sdk-preset',
      headlessIdleMinutes: 15,
    }),
  });

  try {
    // 1. 启动前 getCapabilities 应暴露只读 MCP（排除 disabled）、流式心跳自动值与应急兜底配置
    const capBefore = await runner.getCapabilities({ cwd: hbHome });
    assert.deepEqual(capBefore.mcpServers, [{ name: 'demo-db', transport: 'stdio', source: 'config' }]);
    assert.equal(capBefore.streamHeartbeatSec, 90);
    assert.equal(capBefore.streamHeartbeatAuto, true);
    assert.equal(capBefore.fallback?.enabled, true);
    assert.equal(capBefore.fallback?.provider, 'provider-fb');
    assert.equal(capBefore.fallback?.model, 'model-fb');

    // 2. 启动 180s 卡死阈值任务（自动对半 90s 流式心跳），模拟跨越 220s 期间持续收到流式心跳不得触发 STALLED
    const started = await runner.run({
      task: '模拟单步长思考任务',
      cwd: hbHome,
      wait: false,
      stallTimeoutSec: 180,
    });
    assert.equal(started.status, 'RUNNING');
    await queryReady;

    activeCtx.sendStderr(
      `${STREAM_HEARTBEAT_PREFIX}${JSON.stringify({ type: 'start', sessionId: started.sessionId })}\n`,
    );
    await new Promise((r) => setTimeout(r, 30));

    // 推进 100s 并发送一次 chunk 心跳 -> 刷新 lastActivityAt
    fakeNow += 100_000;
    activeCtx.sendStderr(
      `${STREAM_HEARTBEAT_PREFIX}${JSON.stringify({ type: 'chunk', sessionId: started.sessionId })}\n`,
    );
    await new Promise((r) => setTimeout(r, 40));

    // 再推进 120s（总计 220s > 180s 卡死阈值，但距上次流式心跳仅 120s < 180s）
    fakeNow += 120_000;
    await new Promise((r) => setTimeout(r, 40));
    const snap = await runner.status({ sessionId: started.sessionId });
    assert.equal(snap.status, 'RUNNING');
    assert.equal(snap.stalled, false);
    assert.equal(snap.streamingActive, true);
    assert.equal(snap.streamListenerAvailable, true);
    assert.equal(snap.streamHeartbeatSec, 90);
    const rendered = formatRunReport(snap, { waitScriptPath: WAIT_SCRIPT_PATH, mode: 'mcp' });
    assert.match(rendered, /STREAM: 流式输出活跃中/);

    const capRunning = await runner.getCapabilities({ cwd: hbHome });
    assert.equal(capRunning.streamListenerAvailable, true);

    activeCtx.sendStderr(
      `${STREAM_HEARTBEAT_PREFIX}${JSON.stringify({ type: 'end', sessionId: started.sessionId })}\n`,
    );
    releaseTurn?.();
    const done = await runner.status({ sessionId: started.sessionId, waitMs: 5_000 });
    assert.equal(done.status, 'DONE');
    assert.equal(done.summary, '长思考后顺利完成');
  } finally {
    await runner.shutdown('test-hb-end');
    fs.rmSync(hbHome, { recursive: true, force: true });
  }
});

test('sdk-runner 应急兜底重试前重置 stalled 与活跃时间，避免沿用首轮旧卡死标记', async () => {
  const fbHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-orch-fbreset-'));
  let fakeNow = 1_700_000_000_000;
  let failAttempt1 = null;
  let finishAttempt2 = null;
  let attempt2Started = null;
  const attempt2Ready = new Promise((resolve) => {
    attempt2Started = resolve;
  });

  const mock = createMockSdkSpawner(async (ctx, msg) => {
    if (msg.method === 'initialize') {
      return { serverInfo: { name: 'deepseek-harness-sdk-runtime', version: '0.0.1' } };
    }
    if (msg.method === 'session/working-directory/set' || msg.method === 'session/resume') return {};
    if (msg.method === 'session/query') {
      return { kind: 'prompt', messageId: `m-${ctx.index}` };
    }
    if (msg.method === 'session/wait') {
      const sid = msg.params.sessionId;
      if (ctx.index === 0) {
        await new Promise((resolve) => {
          failAttempt1 = resolve;
        });
        ctx.sendFrame({
          jsonrpc: '2.0',
          method: 'session.event',
          params: {
            sessionId: sid,
            event: {
              seq: 1,
              type: 'turn/end',
              data: { reason: { kind: 'error', error: { code: 'RATE_LIMIT', status: 429, message: '429 limited' } } },
            },
          },
        });
        return {};
      }
      attempt2Started?.();
      await new Promise((resolve) => {
        finishAttempt2 = resolve;
      });
      ctx.sendFrame({
        jsonrpc: '2.0',
        method: 'session.event',
        params: {
          sessionId: sid,
          event: { seq: 2, type: 'assistant/message', data: { content: '兜底重置后完成' } },
        },
      });
      ctx.sendFrame({
        jsonrpc: '2.0',
        method: 'session.event',
        params: {
          sessionId: sid,
          event: { seq: 3, type: 'turn/end', data: { reason: { kind: 'completed' } } },
        },
      });
      return {};
    }
    return {};
  });

  const runner = createSdkHeadlessRunner({
    dshHome: fbHome,
    findCli: () => '/mock/dsh',
    detectVersion: () => '0.4.0-alpha.1',
    spawnProcess: mock.spawnProcess,
    readDesktopPatch: () => '',
    discoverBackendPlugins: () => [],
    now: () => fakeNow,
    heartbeatCheckIntervalMs: 20,
    readConfig: () => ({
      defaultProvider: 'provider-primary',
      defaultModel: 'model-primary',
      defaultReasoningEffort: null,
      defaultAgentPreset: 'standard',
      autoReuseSession: false,
      reuseMaxIdleMinutes: 0,
      defaultTimeoutSec: 60,
      defaultStallTimeoutSec: 30,
      streamHeartbeatSec: 0,
      inlineSummaryLimit: 8000,
      defaultAccessMode: 'read-only',
      reportDir: path.join(fbHome, 'reports'),
      reportFileNameTemplate: '{sessionId}-{timestamp}.md',
      reportGroupByWorkspace: false,
      offloadHeadChars: 3000,
      offloadTailChars: 3500,
      maxReportFiles: 50,
      maxConvMapEntries: 50,
      clientTimeZone: 'Asia/Shanghai',
      fallbackEnabled: true,
      fallbackProvider: 'provider-fallback',
      fallbackModel: 'model-fallback',
      fallbackReasoningEffort: null,
      headlessMode: 'sdk-preset',
      headlessIdleMinutes: 10,
    }),
  });

  try {
    const started = await runner.run({
      task: '首轮先卡死再 429 触发兜底',
      cwd: fbHome,
      wait: false,
      stallTimeoutSec: 30,
    });
    // 推进模拟时钟 35s 触发首轮 STALLED
    fakeNow += 35_000;
    await new Promise((r) => setTimeout(r, 60));
    const stalledSnap = await runner.status({ sessionId: started.sessionId });
    assert.equal(stalledSnap.status, 'STALLED');
    assert.equal(stalledSnap.stalled, true);

    // 首轮因 429 失败，自动切兜底进程并重置 stalled / lastActivityAt
    failAttempt1?.();
    await attempt2Ready;
    await new Promise((r) => setTimeout(r, 40));
    const retrySnap = await runner.status({ sessionId: started.sessionId });
    assert.equal(retrySnap.attempts, 2);
    assert.equal(retrySnap.status, 'RUNNING');
    assert.equal(retrySnap.stalled, false);
    assert.equal(retrySnap.idleSec, 0);
    assert.equal(retrySnap.model.provider, 'provider-fallback');

    finishAttempt2?.();
    const done = await runner.status({ sessionId: started.sessionId, waitMs: 5_000 });
    assert.equal(done.status, 'DONE');
    assert.equal(done.summary, '兜底重置后完成');
  } finally {
    await runner.shutdown('test-fb-reset-end');
    fs.rmSync(fbHome, { recursive: true, force: true });
  }
});
