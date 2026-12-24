import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-orch-compat-'));
process.env.DSH_HOME = tmpDshHome;

const adapterMod = await import('../lib/dsh-adapter.js');
const { registerUiRoutes } = await import('../lib/ui-routes.js');

test.after(() => {
  fs.rmSync(tmpDshHome, { recursive: true, force: true });
});

function createMockReqRes(method = 'GET', bodyText = '') {
  const req = new EventEmitter();
  req.method = method;
  req.headers = bodyText ? { 'content-type': 'application/json' } : {};
  req[Symbol.asyncIterator] = async function* () {
    if (bodyText) yield Buffer.from(bodyText, 'utf8');
  };

  let statusCode = null;
  let responseBody = '';
  const headers = {};
  const res = new EventEmitter();
  res.destroyed = false;
  res.setHeader = (k, v) => {
    headers[k.toLowerCase()] = v;
  };
  res.writeHead = (code, h) => {
    statusCode = code;
    Object.assign(headers, h);
  };
  res.end = (chunk = '') => {
    responseBody = String(chunk);
  };
  return {
    req,
    res,
    getResult: () => ({ statusCode, headers, json: responseBody ? JSON.parse(responseBody) : null }),
  };
}

test('DSH 0.2.2 vs 0.2.3/0.3.0/0.4.0 设置页鉴权契约兼容（ui-routes）', async () => {
  const routes = new Map();
  let connectionReject = undefined;
  const mockCtx = {
    webServer: {
      register(def) {
        routes.set(def.path, def);
        return () => routes.delete(def.path);
      },
    },
    get(name) {
      if (name === 'connection') {
        return { requestRejection: () => connectionReject };
      }
      return null;
    },
  };

  const dispose = registerUiRoutes(mockCtx, {
    getState: async () => ({ ok: true, mode: 'state' }),
    readConfig: () => ({ ok: true }),
    saveConfig: async () => ({ ok: true }),
    resetConfig: async () => ({ ok: true }),
    cancelTask: async () => ({ ok: true }),
    clearConvMap: () => ({ ok: true }),
    clearReports: () => ({ ok: true }),
    openReportsDir: async () => ({ ok: true }),
    getHosts: () => ({ ok: true }),
    installHost: () => ({ ok: true }),
    uninstallHost: () => ({ ok: true }),
  });

  const stateRoute = routes.get('/api/dsh-live-bridge/state');
  assert.ok(stateRoute);

  // 1. DSH 0.2.2（无 peer，走 connection.requestRejection）
  connectionReject = undefined;
  let io = createMockReqRes('GET');
  await stateRoute.handler(io.req, io.res);
  assert.equal(io.getResult().statusCode, 200);

  connectionReject = 401;
  io = createMockReqRes('GET');
  await stateRoute.handler(io.req, io.res);
  assert.equal(io.getResult().statusCode, 401);

  // 2. DSH 0.2.3+ / 0.3.0+ / 0.4.0+（携带 peer 对象）
  io = createMockReqRes('GET');
  await stateRoute.handler(io.req, io.res, { principal: { kind: 'owner' }, signal: { aborted: false } });
  assert.equal(io.getResult().statusCode, 200);

  io = createMockReqRes('GET');
  await stateRoute.handler(io.req, io.res, { principal: { kind: 'guest' }, signal: { aborted: false } });
  assert.equal(io.getResult().statusCode, 403);

  io = createMockReqRes('GET');
  await stateRoute.handler(io.req, io.res, { principal: { kind: 'owner' }, signal: { aborted: true } });
  assert.equal(io.getResult().statusCode, 401);

  dispose();
  assert.equal(routes.size, 0);
});

test('DSH 0.2.2 (sessionController.modelCatalog) 与 0.2.3-alpha.4/0.3.0/0.4.0 (modelController.catalog) 契约兼容', async () => {
  // 0.2.2 宿主：仅 sessionController.modelCatalog
  const legacyAdapter = adapterMod.createDshAdapter({
    sessionController: {
      modelCatalog: async () => ({ groups: [{ id: 'legacy', name: 'Legacy', models: [] }] }),
    },
  });
  const legacyCatalog = await legacyAdapter.readModelCatalog();
  assert.equal(legacyCatalog.groups[0].id, 'legacy');

  // 0.3.0 / 0.4.0 宿主：通过 ctx.inject(['modelController']) 按需注入
  let injectCb = null;
  const modernAdapter = adapterMod.createDshAdapter({
    sessionController: {},
    inject(deps, cb) {
      if (deps.includes('modelController')) injectCb = cb;
    },
    get: () => null,
  });
  // 尚未注入就绪时给出明确提示
  assert.throws(() => modernAdapter.readModelCatalog(), /尚未就绪/);

  injectCb({
    modelController: {
      catalog: async () => ({ groups: [{ id: 'modern', name: 'Modern', models: [] }] }),
    },
  });
  const modernCatalog = await modernAdapter.readModelCatalog();
  assert.equal(modernCatalog.groups[0].id, 'modern');
});

test('DSH 0.2.2~0.3.x (ws.path) 与 0.4.0-alpha.1+ (workspaceRegistry.environments 多目录) 契约兼容', async () => {
  const dirLegacy = path.join(tmpDshHome, 'legacy-ws');
  const dirMain = path.join(tmpDshHome, 'v04-main');
  const dirExtra = path.join(tmpDshHome, 'v04-extra');

  // 0.2.2 ~ 0.3.x 宿主：ws.path 直接存在，无 environments
  const ctxLegacy = {
    workspaceRegistry: {
      resolveByPath: async () => null,
      list: () => [{ id: 'ws-old', title: 'Old', path: dirLegacy }],
    },
  };
  const oldSummary = adapterMod.toWorkspaceSummary(ctxLegacy, { id: 'ws-old', title: 'Old', path: dirLegacy });
  assert.deepEqual(oldSummary, { id: 'ws-old', title: 'Old', path: dirLegacy });
  const matchedOld = await adapterMod.resolveWorkspaceForCwd(ctxLegacy, dirLegacy);
  assert.equal(matchedOld?.id, 'ws-old');

  // 0.4.0-alpha.1+ 宿主：移除 ws.path，改走 workspaceRegistry.environments
  const ctxV04 = {
    workspaceRegistry: {
      environments: {
        mainDirectory: (envId) => (envId === 'env-1' ? dirMain : null),
        get: (envId) =>
          envId === 'env-1'
            ? {
                id: 'env-1',
                resources: [
                  { kind: 'dir', path: dirMain },
                  { kind: 'dir', path: dirExtra },
                  { kind: 'file', path: path.join(dirMain, 'README.md') },
                ],
              }
            : null,
      },
      resolveByPath: async () => null,
      list: () => [{ id: 'ws-v04', title: 'Modern Multi', defaultEnvironmentId: 'env-1' }],
    },
  };
  const v04Summary = adapterMod.toWorkspaceSummary(ctxV04, {
    id: 'ws-v04',
    title: 'Modern Multi',
    defaultEnvironmentId: 'env-1',
  });
  assert.equal(v04Summary.path, dirMain);
  assert.deepEqual(v04Summary.paths, [dirMain, dirExtra]);

  // 主目录与附加目录均可精准路由到工作区
  assert.equal((await adapterMod.resolveWorkspaceForCwd(ctxV04, dirMain))?.id, 'ws-v04');
  assert.equal((await adapterMod.resolveWorkspaceForCwd(ctxV04, dirExtra))?.id, 'ws-v04');
});

test('DSH 0.3.0+/0.4.0 mcpManager、CUA 归因防范、会话历史提取与五预设兜底契约', async () => {
  // 1. mcpManager + runtime 工具合并（自动跳过未配置与已禁用条目）
  const mcpCtx = {
    get(name) {
      if (name === 'mcpManager') {
        return {
          list: () => [
            { name: 'db-srv', configured: true, status: { state: 'connected' } },
            { name: 'unconfigured-srv', configured: false, status: { state: 'idle' } },
            { name: 'disabled-srv', configured: true, status: { state: 'disabled' } },
          ],
        };
      }
      if (name === 'tools') {
        return { list: () => [{ name: 'mcp__db-srv__query' }, { name: 'mcp__extra-srv__ping' }] };
      }
      return null;
    },
  };
  const servers = adapterMod.discoverConfiguredMcpServers(mcpCtx);
  assert.deepEqual(
    servers.map((s) => `${s.name}:${s.source}`),
    ['db-srv:manager+runtime', 'extra-srv:runtime'],
  );

  // 2. extractTurnEditedPaths：结构化编辑路径解析 + cua_run_code / run_code 标记不可知工具
  const edited = adapterMod.extractTurnEditedPaths(
    {
      events: [
        { seq: 1, type: 'tool/call', data: { name: 'edit', arguments: JSON.stringify({ file_path: 'src/a.ts' }) } },
        {
          seq: 2,
          type: 'tool/call',
          data: { name: 'apply_patch', arguments: JSON.stringify({ input: '*** Update File: src/b.ts\n' }) },
        },
        { seq: 3, type: 'tool/call', data: { name: 'cua_run_code', arguments: '{}' } },
      ],
    },
    1,
  );
  assert.equal(edited.hasOpaqueTools, true);
  assert.deepEqual([...edited.paths].sort(), ['src/a.ts', 'src/b.ts']);

  // 3. extractSessionHistory：过滤 reasoning 与被 replace 遮蔽事件
  const history = adapterMod.extractSessionHistory({
    events: [
      { seq: 1, type: 'turn/start' },
      { seq: 2, type: 'user/message', data: { content: '旧消息（将被压缩遮蔽）' } },
      {
        seq: 3,
        type: 'user/message',
        surfaceOp: { op: 'replace' },
        sourceEventSeqs: [2],
        data: { content: '压缩检查点合成消息' },
      },
      { seq: 4, type: 'user/message', data: { content: '请修复登录接口' } },
      { seq: 5, type: 'tool/call', data: { name: 'read' } },
      {
        seq: 6,
        type: 'assistant/message',
        data: {
          message: {
            content: [
              { type: 'reasoning', text: '内部思考不应暴露' },
              { type: 'text', text: '已修复登录校验。' },
            ],
          },
        },
      },
      { seq: 7, type: 'turn/end', data: { reason: { kind: 'completed' } } },
    ],
  });
  assert.equal(history.totalTurns, 1);
  assert.equal(history.turns[0].user, '请修复登录接口');
  assert.equal(history.turns[0].assistant, '已修复登录校验。');
  assert.equal(history.turns[0].toolCallTotal, 1);
  assert.doesNotMatch(history.text, /内部思考/);
  assert.doesNotMatch(history.text, /压缩检查点/);

  // 4. readAgentPresets 内置兜底含 5 项且顺序正确（含 0.3.0+ chat）
  const presetInfo = await adapterMod.readAgentPresets({ get: () => null });
  assert.equal(presetInfo.source, 'builtin-fallback');
  assert.deepEqual(
    presetInfo.presets.map((p) => p.id),
    ['standard', 'chat', 'ptc', 'minimal', 'cordis'],
  );

  // 5. 最低支持版本与 compareSemver 预发布版本排序正确
  assert.equal(adapterMod.MIN_DSH_VERSION, '0.3.0-rc.1');
  assert.equal(adapterMod.compareSemver('0.2.2-rc.2', '0.2.2-rc.5'), -1);
  assert.equal(adapterMod.compareSemver('0.2.2-rc.5', '0.3.0-rc.1'), -1);
  assert.equal(adapterMod.compareSemver('0.3.0-rc.5', '0.4.0-alpha.1'), -1);
  assert.equal(adapterMod.compareSemver('0.4.0-alpha.1', '0.3.0-rc.1'), 1);
});
