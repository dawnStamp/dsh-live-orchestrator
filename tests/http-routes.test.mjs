import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-orch-http-'));
process.env.DSH_HOME = tmpDshHome;

const { DEFAULT_CONFIG } = await import('../lib/config-store.js');
const { createBridgeRequestHandler, verifyToken } = await import('../lib/http-routes.js');

const TEST_TOKEN = 'test-token-0123456789abcdef0123456789abcdef';

async function startTestBridge(overrides = {}) {
  const calls = {
    readModelCatalog: 0,
    discoverInstalledSkills: 0,
    discoverConfiguredMcpServers: 0,
    listWorkspaces: 0,
  };

  const repoMain = path.join(tmpDshHome, 'ws-main');
  const repoExtra = path.join(tmpDshHome, 'ws-extra');
  const repoOther = path.join(tmpDshHome, 'ws-other');

  const dshAdapter = {
    getVersionStatus: () => ({
      dshVersion: '0.4.0-alpha.1',
      minVersion: '0.3.0-rc.1',
      testedMaxVersion: '0.2.2-rc.5',
      versionNotice: null,
    }),
    getDesktopDefaultModel: () => ({ provider: 'provider-a', model: 'model-a' }),
    readModelCatalog: async () => {
      calls.readModelCatalog += 1;
      return { groups: [{ id: 'provider-a', name: 'Provider A', models: [{ id: 'model-a', name: 'Model A' }] }] };
    },
    listWorkspaces: () => {
      calls.listWorkspaces += 1;
      return [
        { id: 'ws-1', title: 'Multi Workspace', path: repoMain, paths: [repoMain, repoExtra] },
        { id: 'ws-2', title: 'Other Workspace', path: repoOther },
      ];
    },
    discoverConfiguredMcpServers: () => {
      calls.discoverConfiguredMcpServers += 1;
      return [{ name: 'mock-mcp', transport: 'managed', source: 'manager' }];
    },
    discoverInstalledSkills: async () => {
      calls.discoverInstalledSkills += 1;
      return [{ name: 'demo-skill', description: 'demo', source: 'user-dsh' }];
    },
    ...overrides.dshAdapter,
  };

  const sessionTrackers = new Map();
  const pendingWriteCwds = new Map();
  let activePort = 0;

  const handler = createBridgeRequestHandler({
    ctx: { agents: { list: () => [], get: () => null }, get: () => null },
    dshAdapter,
    bridgeVersion: '1.0.13',
    questionListenerRegistered: true,
    host: '127.0.0.1',
    getActivePort: () => activePort,
    token: TEST_TOKEN,
    getCfg: () => ({ ...DEFAULT_CONFIG }),
    sessionTrackers,
    pendingWriteCwds,
    applyModelOverride: async () => null,
    logger: { warn: () => {}, info: () => {} },
  });

  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  activePort = server.address().port;

  return {
    baseUrl: `http://127.0.0.1:${activePort}`,
    calls,
    repoMain,
    repoExtra,
    repoOther,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test.after(() => {
  fs.rmSync(tmpDshHome, { recursive: true, force: true });
});

test('verifyToken 严格校验 Bearer 前缀与等长定长比对', () => {
  assert.equal(verifyToken(`Bearer ${TEST_TOKEN}`, TEST_TOKEN), true);
  assert.equal(verifyToken(`Bearer   ${TEST_TOKEN}  `, TEST_TOKEN), true);
  assert.equal(verifyToken(TEST_TOKEN, TEST_TOKEN), false);
  assert.equal(verifyToken('Bearer wrong-token', TEST_TOKEN), false);
  assert.equal(verifyToken('', TEST_TOKEN), false);
  assert.equal(verifyToken(undefined, TEST_TOKEN), false);
});

test('匿名 /health 仅返回极简探活且零扫描；无效 Token 全部 401', async () => {
  const srv = await startTestBridge();
  try {
    // 1. 匿名 GET /health
    const anonResp = await fetch(`${srv.baseUrl}/health`);
    assert.equal(anonResp.status, 200);
    const anon = await anonResp.json();
    assert.equal(anon.ok, true);
    assert.equal(anon.authRequired, true);
    assert.equal(anon.dshVersion, '0.4.0-alpha.1');
    // 绝不泄露工作区、配置、MCP、Skill、模型或报告目录
    for (const sensitiveKey of ['config', 'workspaces', 'mcpServers', 'skills', 'models', 'cwdLocks', 'reports']) {
      assert.equal(sensitiveKey in anon, false, `匿名 /health 不应返回 ${sensitiveKey}`);
    }
    assert.equal(srv.calls.readModelCatalog, 0);
    assert.equal(srv.calls.discoverInstalledSkills, 0);
    assert.equal(srv.calls.listWorkspaces, 0);
    assert.equal(srv.calls.discoverConfiguredMcpServers, 0);

    // 2. 无效 Token 访问 /health、/capabilities、/models 统一 401
    for (const route of ['/health', '/capabilities', '/models']) {
      const badResp = await fetch(`${srv.baseUrl}${route}`, {
        headers: { Authorization: 'Bearer invalid-token' },
      });
      assert.equal(badResp.status, 401, `${route} 携带无效 token 必须返回 401`);
    }

    // 3. 匿名访问 /capabilities 与 /models 必须 401
    assert.equal((await fetch(`${srv.baseUrl}/capabilities`)).status, 401);
    assert.equal((await fetch(`${srv.baseUrl}/models`)).status, 401);
  } finally {
    await srv.close();
  }
});

test('鉴权 /capabilities 按 detail/fields/cwd 按需裁剪，未请求字段绝不触发扫描', async () => {
  const srv = await startTestBridge();
  const authHeaders = { Authorization: `Bearer ${TEST_TOKEN}` };
  try {
    // standard 默认档位：不扫描 skills、不加载 models、不含 reports
    const stdResp = await fetch(`${srv.baseUrl}/capabilities`, { headers: authHeaders });
    assert.equal(stdResp.status, 200);
    const std = await stdResp.json();
    assert.equal(std.detail, 'standard');
    assert.ok(std.config);
    assert.equal('reportDirResolved' in std.config, false);
    assert.equal(Array.isArray(std.workspaces), true);
    assert.equal(std.workspaces.length, 2);
    assert.equal('skills' in std, false);
    assert.equal('models' in std, false);
    assert.equal('reports' in std, false);
    assert.equal(srv.calls.readModelCatalog, 0);
    assert.equal(srv.calls.discoverInstalledSkills, 0);

    // compact + cwd 过滤（命中多目录工作区的附加目录子路径）
    const nestedExtra = path.join(srv.repoExtra, 'packages', 'sub');
    const filteredResp = await fetch(
      `${srv.baseUrl}/capabilities?fields=workspaces&cwd=${encodeURIComponent(nestedExtra)}`,
      { headers: authHeaders },
    );
    assert.equal(filteredResp.status, 200);
    const filtered = await filteredResp.json();
    assert.equal(filtered.workspacesFilteredByCwd, true);
    assert.equal(filtered.totalWorkspaces, 2);
    assert.equal(filtered.workspaces.length, 1);
    assert.equal(filtered.workspaces[0].id, 'ws-1');

    // full 档位：加载 skills、models、reports 与完整 config
    const fullResp = await fetch(`${srv.baseUrl}/capabilities?detail=full`, { headers: authHeaders });
    assert.equal(fullResp.status, 200);
    const full = await fullResp.json();
    assert.equal(full.detail, 'full');
    assert.equal(srv.calls.readModelCatalog, 1);
    assert.equal(srv.calls.discoverInstalledSkills, 1);
    assert.ok(full.models);
    assert.ok(full.skills);
    assert.ok(full.reports);
    assert.ok(full.config.reportDirResolved);

    // 鉴权 /health 兼容复用能力响应
    const healthAuthResp = await fetch(`${srv.baseUrl}/health?detail=compact`, { headers: authHeaders });
    assert.equal(healthAuthResp.status, 200);
    const healthAuth = await healthAuthResp.json();
    assert.equal(healthAuth.detail, 'compact');
    assert.equal('authRequired' in healthAuth, false);

    // 未知路由返回 404
    const notFoundResp = await fetch(`${srv.baseUrl}/unknown-route`, { headers: authHeaders });
    assert.equal(notFoundResp.status, 404);
  } finally {
    await srv.close();
  }
});
