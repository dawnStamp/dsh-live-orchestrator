import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const tmpDshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-orch-proj-'));
process.env.DSH_HOME = tmpDshHome;

const projector = await import('../lib/sdk-patch-projector.js');
const heartbeatPlugin = await import('../lib/sdk-stream-heartbeat-plugin.js');
const handoff = await import('../lib/headless-handoff.js');
const storage = await import('../lib/headless-storage.js');
const configStore = await import('../lib/config-store.js');

test.after(() => {
  fs.rmSync(tmpDshHome, { recursive: true, force: true });
});

test('config-store 校验 headlessMode 与 headlessIdleMinutes 默认值及非法值拒绝', () => {
  assert.equal(configStore.DEFAULT_CONFIG.headlessMode, 'off');
  assert.equal(configStore.DEFAULT_CONFIG.headlessIdleMinutes, 10);

  const ok = configStore.normalizeConfig({ headlessMode: 'sdk-preset', headlessIdleMinutes: 15 });
  assert.equal(ok.headlessMode, 'sdk-preset');
  assert.equal(ok.headlessIdleMinutes, 15);

  const silent = configStore.normalizeConfig({ headlessMode: 'desktop-silent' });
  assert.equal(silent.headlessMode, 'desktop-silent');

  assert.throws(() => configStore.normalizeConfig({ headlessMode: 'invalid-mode' }), /headlessMode/);
  assert.throws(() => configStore.normalizeConfig({ headlessIdleMinutes: 0 }), /headlessIdleMinutes/);
});

test('sdk-patch-projector 仅白名单投影非 UI 配置并准确解析桌面默认模型', () => {
  const sampleDesktopYaml = [
    '- id: ui-theme',
    '  name: "@deepseek-ai/dsh-client-ui-theme"',
    '  config:',
    '    theme: dark',
    '',
    '- id: custom-ui-plugin',
    '  name: some-sidebar-plugin',
    '  config:',
    '    enabled: true',
    '',
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '  config:',
    '    provider: provider-a',
    '    model: model-a',
    '    reasoningEffort: high',
    '',
    '- id: llm-custom-adapter',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    credentialId: cred-ref-only',
    '    models:',
    '      - id: model-a',
    '',
    '- id: disabled-adapter',
    '  name: "@deepseek-ai/dsh-llm-deepseek-api-key"',
    '  disabled: true',
    '  config:',
    '    credentialId: cred-disabled',
    '',
    '- id: mcp-manager',
    '  config:',
    '    servers:',
    '      demo: {}',
    '',
    '- id: subagent-model-selection-settings',
    '  name: "@deepseek-ai/dsh-tool-subagent/model-selection-settings"',
    '  config:',
    '    defaultRoute: provider-a/model-a',
  ].join('\n');

  const defaultModel = projector.readDesktopDefaultModelFromPatch(sampleDesktopYaml);
  assert.deepEqual(defaultModel, {
    provider: 'provider-a',
    model: 'model-a',
    reasoningEffort: 'high',
  });

  const built = projector.buildSdkLaunchPatch({
    desktopPatchText: sampleDesktopYaml,
    agentPreset: 'ptc',
    disableHmr: true,
    startupWaitMs: 4000,
  });

  assert.deepEqual(built.projectedIds, [
    'llm-custom-adapter',
    'mcp-manager',
    'subagent-model-selection-settings',
  ]);
  assert.match(built.yaml, /id: hmr\n  disabled: true/);
  assert.match(built.yaml, /default: "ptc"/);
  assert.match(built.yaml, /startupWaitMs: 4000/);
  assert.match(built.yaml, /credentialId: cred-ref-only/);
  // 严格过滤桌面 UI 与已禁用项
  assert.doesNotMatch(built.yaml, /dsh-client-ui-theme/);
  assert.doesNotMatch(built.yaml, /some-sidebar-plugin/);
  assert.doesNotMatch(built.yaml, /cred-disabled/);
});

test('headless-handoff 单写者租约独占互斥、死锁清理与桌面端安全交接', async () => {
  const cwd = path.join(tmpDshHome, 'proj-a');
  const alivePids = new Set([1001, 2002]);
  const checkPidAlive = (pid) => alivePids.has(pid);

  // 1. 进程 1001 取得租约；进程 2002 尝试双写同会话被拒绝
  const acq1 = handoff.acquireSdkLease(
    { sessionId: 'sess-lease-1', pid: 1001, cwd, agentPreset: 'standard' },
    { dshHome: tmpDshHome, checkPidAlive },
  );
  assert.equal(acq1.ok, true);

  const acq2 = handoff.acquireSdkLease(
    { sessionId: 'sess-lease-1', pid: 2002, cwd, agentPreset: 'standard' },
    { dshHome: tmpDshHome, checkPidAlive },
  );
  assert.equal(acq2.ok, false);
  assert.match(acq2.error, /拒绝双写/);

  // 2. 登记待交接记录：在租约存活期间桌面端触发交接必须延后（不抢占）
  handoff.enqueueHeadlessHandoff(
    {
      sessionId: 'sess-lease-1',
      cwd,
      title: '无界面任务',
      sourceConversationId: 'conv-h1',
      sourceHost: 'Antigravity',
      agentPreset: 'standard',
    },
    { dshHome: tmpDshHome },
  );

  const attachedCalls = [];
  const renamedCalls = [];
  let autoCreateArg = null;
  const mockWsEntity = {
    id: 'ws-existing',
    sessionIds: [],
    attachSession: async (sid) => {
      attachedCalls.push(['ws-existing', sid]);
      mockWsEntity.sessionIds.push(sid);
    },
  };
  const mockCtx = {
    workspaceRegistry: {
      get: (wsId) => (wsId === 'ws-existing' ? mockWsEntity : null),
    },
  };
  const mockAdapter = {
    resolveWorkspaceForCwd: async (_cwd, autoCreate) => {
      autoCreateArg = autoCreate;
      return { id: 'ws-existing', title: 'Proj A', path: cwd };
    },
    renameSession: async (sid, title) => {
      renamedCalls.push([sid, title]);
    },
  };

  const deferredRes = await handoff.reconcileHeadlessHandoffs(mockCtx, mockAdapter, {
    dshHome: tmpDshHome,
    checkPidAlive,
  });
  assert.equal(deferredRes.deferred, 1);
  assert.equal(deferredRes.processed, 0);
  assert.equal(attachedCalls.length, 0);

  // 3. 模拟进程 1001 退出（或正常 release）：死锁自动回收后桌面端完成安全交接且绝不自动建工作区
  alivePids.delete(1001);
  const doneRes = await handoff.reconcileHeadlessHandoffs(mockCtx, mockAdapter, {
    dshHome: tmpDshHome,
    checkPidAlive,
  });
  assert.equal(doneRes.processed, 1);
  assert.equal(doneRes.deferred, 0);
  assert.equal(autoCreateArg, false);
  assert.deepEqual(attachedCalls, [['ws-existing', 'sess-lease-1']]);
  assert.deepEqual(renamedCalls, [['sess-lease-1', '无界面任务 Antigravity:conv-h1']]);

  // 4. 再次执行幂等不重复挂载
  const repeatRes = await handoff.reconcileHeadlessHandoffs(mockCtx, mockAdapter, {
    dshHome: tmpDshHome,
    checkPidAlive,
  });
  assert.equal(repeatRes.processed, 0);
});

test('discoverProjectableBackendPlugins 自动发现纯后端工具插件并过滤带前端 UI 的插件', () => {
  const desktopDir = path.join(tmpDshHome, 'profiles', 'desktop');
  const backendDir = path.join(desktopDir, 'node_modules', 'demo-web-tool');
  const uiDir = path.join(desktopDir, 'node_modules', 'demo-ui-plugin');
  fs.mkdirSync(path.join(backendDir, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(uiDir, 'lib'), { recursive: true });

  fs.writeFileSync(
    path.join(desktopDir, 'package.json'),
    JSON.stringify({
      dependencies: { 'demo-web-tool': '1.0.0', 'demo-ui-plugin': '1.0.0' },
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'demo-web-tool', 'demo-ui-plugin'] } },
    }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(backendDir, 'package.json'),
    JSON.stringify({
      name: 'demo-web-tool',
      main: './lib/index.js',
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(backendDir, 'lib', 'index.js'), 'export default {};\n', 'utf8');
  fs.writeFileSync(
    path.join(backendDir, 'cordis.patch.yml'),
    '- insert:\n    - id: web-demo\n      name: demo-web-tool\n',
    'utf8',
  );

  fs.writeFileSync(
    path.join(uiDir, 'package.json'),
    JSON.stringify({
      name: 'demo-ui-plugin',
      main: './lib/index.js',
      dsh: { client: { platform: 'web' }, bundle: { patch: './cordis.patch.yml' } },
    }),
    'utf8',
  );
  fs.writeFileSync(path.join(uiDir, 'lib', 'index.js'), 'export default {};\n', 'utf8');
  fs.writeFileSync(path.join(uiDir, 'cordis.patch.yml'), '- insert:\n    - id: ui-demo\n      name: demo-ui-plugin\n', 'utf8');

  const discovered = projector.discoverProjectableBackendPlugins(tmpDshHome);
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0].packageName, 'demo-web-tool');
  assert.match(discovered[0].patchYaml, /file:\/\/\//);

  const built = projector.buildSdkLaunchPatch({
    desktopPatchText: '- id: web\n  config:\n    searchProvider: demo\n',
    backendPlugins: discovered,
    agentPreset: 'ptc',
  });
  assert.deepEqual(built.projectedPlugins, ['demo-web-tool']);
  assert.match(built.yaml, /id: web-demo/);
  assert.match(built.yaml, /searchProvider: demo/);
  assert.doesNotMatch(built.yaml, /demo-ui-plugin/);
});

test('headless-storage 只读解析 workspace.json 与多帧 zstd 离线会话历史', () => {
  const dirProj = path.join(tmpDshHome, 'MyWorkspace');
  fs.mkdirSync(dirProj, { recursive: true });
  const storagesDir = path.join(tmpDshHome, 'storages');
  fs.mkdirSync(storagesDir, { recursive: true });
  fs.writeFileSync(
    path.join(storagesDir, 'workspace.json'),
    JSON.stringify({
      unit: { name: 'workspace', version: 3 },
      global: { workspaceIds: ['ws-1'] },
      tables: {
        workspaces: {
          'ws-1': { title: 'MyWorkspace', defaultEnvironmentId: 'env-1', sessionIds: ['sess-z1'] },
        },
        environments: {
          'env-1': { resources: [{ kind: 'dir', path: dirProj }] },
        },
      },
    }),
    'utf8',
  );

  const allWs = storage.readStoredWorkspaces(tmpDshHome);
  assert.equal(allWs.length, 1);
  assert.equal(allWs[0].title, 'MyWorkspace');
  assert.equal(allWs[0].path, dirProj);
  assert.equal(storage.matchStoredWorkspaceForCwd(dirProj, tmpDshHome)?.id, 'ws-1');

  // 构造多帧拼接 zstd 会话日志，校验零依赖原生解压与历史提取
  const sessDir = path.join(tmpDshHome, 'sessions', '--MyWorkspace--', 'sess-z1');
  fs.mkdirSync(sessDir, { recursive: true });
  const frame1 = zlib.zstdCompressSync(
    Buffer.from(
      JSON.stringify({ type: 'session', version: 4, id: 'sess-z1', cwd: dirProj, agentPreset: 'ptc' }) +
        '\n' +
        JSON.stringify({ seq: 1, type: 'session/title', data: { title: '离线历史会话 Antigravity:c1' } }) +
        '\n',
      'utf8',
    ),
  );
  const frame2 = zlib.zstdCompressSync(
    Buffer.from(
      JSON.stringify({ seq: 2, type: 'turn/start' }) +
        '\n' +
        JSON.stringify({ seq: 3, type: 'user/message', data: { content: '帮我查配置' } }) +
        '\n' +
        JSON.stringify({
          seq: 4,
          type: 'assistant/message',
          data: {
            message: {
              content: [
                { type: 'reasoning', text: '隐藏思考' },
                { type: 'text', text: '已查明配置正常。' },
              ],
            },
          },
        }) +
        '\n' +
        JSON.stringify({ seq: 5, type: 'turn/end', data: { reason: { kind: 'completed' } } }) +
        '\n',
      'utf8',
    ),
  );
  fs.writeFileSync(path.join(sessDir, 'session.v4.jsonl.zstd'), Buffer.concat([frame1, frame2]));

  const offline = storage.readOfflineSessionFromDisk('sess-z1', { dshHome: tmpDshHome, includeHistory: true });
  assert.ok(offline);
  assert.equal(offline.header?.cwd, dirProj);
  assert.equal(offline.title, '离线历史会话 Antigravity:c1');
  assert.equal(offline.turn.summary, '已查明配置正常。');
  assert.equal(offline.history.totalTurns, 1);
  assert.equal(offline.history.turns[0].user, '帮我查配置');
  assert.doesNotMatch(offline.history.text, /隐藏思考/);
});

test('sdk-stream-heartbeat-plugin 节流输出轻量 stderr 标记、绝不读取正文且支持关闭', () => {
  const listeners = new Map();
  let disposed = false;
  const mockCtx = {
    on(event, fn) {
      listeners.set(event, fn);
      return () => {
        if (event === 'agent/assistant-stream') disposed = true;
        listeners.delete(event);
      };
    },
  };

  // 1. intervalSec=0 时直接关闭且不订阅流式事件
  const disabledLines = [];
  heartbeatPlugin.apply(mockCtx, { intervalSec: 0, _write: (line) => disabledLines.push(line) });
  assert.equal(listeners.has('agent/assistant-stream'), false);
  assert.equal(disabledLines.length, 1);
  assert.match(disabledLines[0], /"disabled":true/);

  // 2. 开启时仅按 intervalSec 节流 chunk，严禁触碰 frame.chunk 文本，并透传 parentSessionId
  let fakeNow = 10_000;
  const lines = [];
  let chunkGetterCalled = false;
  const cleanup = heartbeatPlugin.apply(mockCtx, {
    intervalSec: 10,
    _now: () => fakeNow,
    _write: (line) => lines.push(line),
  });
  assert.equal(listeners.has('agent/assistant-stream'), true);

  const emit = listeners.get('agent/assistant-stream');
  const makeChunkFrame = () => ({
    type: 'chunk',
    get chunk() {
      chunkGetterCalled = true;
      return 'SECRET_BODY_MUST_NOT_BE_READ';
    },
  });

  emit({ agent: { session: { id: 'sess-main' } }, frame: { type: 'start' } });
  fakeNow += 3_000;
  emit({ agent: { session: { id: 'sess-main' } }, frame: makeChunkFrame() }); // 节流窗口内忽略
  fakeNow += 8_000;
  emit({ agent: { session: { id: 'sess-main' } }, frame: makeChunkFrame() }); // 超过 10s 放行
  emit({
    agent: { session: { id: 'sess-sub', header: { parentSession: 'sess-main' } } },
    frame: { type: 'start' },
  });
  emit({ agent: { session: { id: 'sess-main' } }, frame: { type: 'end' } });

  assert.equal(chunkGetterCalled, false);
  const parsed = lines.map((l) => {
    assert.ok(l.startsWith(heartbeatPlugin.STREAM_HEARTBEAT_PREFIX));
    return JSON.parse(l.slice(heartbeatPlugin.STREAM_HEARTBEAT_PREFIX.length));
  });
  assert.deepEqual(
    parsed.map((p) => [p.type, p.sessionId || null, p.parentSessionId || null]),
    [
      ['ready', null, null],
      ['start', 'sess-main', null],
      ['chunk', 'sess-main', null],
      ['start', 'sess-sub', 'sess-main'],
      ['end', 'sess-main', null],
    ],
  );
  assert.doesNotMatch(lines.join(''), /SECRET_BODY/);

  cleanup();
  assert.equal(disposed, true);
});

test('buildSdkLaunchPatch 按 streamHeartbeatSec 条件注入内置流式保活插件', () => {
  const withoutHb = projector.buildSdkLaunchPatch({ agentPreset: 'standard', streamHeartbeatSec: 0 });
  assert.equal(withoutHb.streamHeartbeatInjected, false);
  assert.doesNotMatch(withoutHb.yaml, /dsh-live-sdk-stream-heartbeat/);

  const withHb = projector.buildSdkLaunchPatch({ agentPreset: 'standard', streamHeartbeatSec: 15 });
  assert.equal(withHb.streamHeartbeatInjected, true);
  assert.match(withHb.yaml, /- insert:\n\s+- id: dsh-live-sdk-stream-heartbeat/);
  assert.match(withHb.yaml, /sdk-stream-heartbeat-plugin\.js/);
  assert.match(withHb.yaml, /intervalSec: 15/);
});
