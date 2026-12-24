import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 在首次加载 lib/dsh-home.js 之前隔离 DSH_HOME，避免读写本机真实配置目录
const tmpDshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-orch-sm-'));
process.env.DSH_HOME = tmpDshHome;

const sm = await import('../lib/session-manager.js');

test.after(() => {
  fs.rmSync(tmpDshHome, { recursive: true, force: true });
});

test('normalizeCwdKey 正确规范化路径尾部斜杠与空值', () => {
  assert.equal(sm.normalizeCwdKey(''), null);
  assert.equal(sm.normalizeCwdKey('   '), null);
  assert.equal(sm.normalizeCwdKey(null), null);

  const base = path.join(tmpDshHome, 'MyProject');
  const k1 = sm.normalizeCwdKey(base);
  const k2 = sm.normalizeCwdKey(`${base}${path.sep}`);
  assert.equal(k1, k2);
  if (process.platform === 'win32') {
    assert.equal(sm.normalizeCwdKey(base.toUpperCase()), sm.normalizeCwdKey(base.toLowerCase()));
  }
});

test('resolveAccessMode 与超时参数边界裁剪', () => {
  assert.deepEqual(sm.resolveAccessMode(undefined, 'read-only'), { mode: 'read-only', warning: null });
  assert.deepEqual(sm.resolveAccessMode('write', 'read-only'), { mode: 'write', warning: null });
  const invalid = sm.resolveAccessMode('admin', 'write');
  assert.equal(invalid.mode, 'write');
  assert.match(invalid.warning, /非法/);

  assert.equal(sm.parseStallTimeoutSec(0, 180), 0);
  assert.equal(sm.parseStallTimeoutSec(-5, 180), 0);
  assert.equal(sm.parseStallTimeoutSec(2, 180), 5);
  assert.equal(sm.parseStallTimeoutSec(9999, 180), 3600);
  assert.equal(sm.parseStallTimeoutSec('bad', 180), 180);

  assert.equal(sm.parsePendingInputNotifySec(0, 10), 0);
  assert.equal(sm.parsePendingInputNotifySec(0.4, 10), 1);
  assert.equal(sm.parsePendingInputNotifySec(5000, 10), 3600);
});

test('parseSourceTagToken / parseTitleSourceTag / formatSourceTitle 兼顾溯源与防误判', () => {
  // 排除 URL 与 Windows 盘符
  assert.equal(sm.parseSourceTagToken('http://example.com'), null);
  assert.equal(sm.parseSourceTagToken('C:\\repo\\app'), null);
  assert.deepEqual(sm.parseSourceTagToken('Antigravity:conv-123'), { host: 'Antigravity', convId: 'conv-123' });

  // 纯标签、后缀格式、旧前缀格式
  assert.deepEqual(sm.parseTitleSourceTag('Codex:thread_01'), {
    host: 'Codex',
    convId: 'thread_01',
    rest: '',
    format: 'tag',
  });
  assert.deepEqual(sm.parseTitleSourceTag('修复登录校验 Antigravity:abc-1'), {
    host: 'Antigravity',
    convId: 'abc-1',
    rest: '修复登录校验',
    format: 'suffix',
  });
  assert.deepEqual(sm.parseTitleSourceTag('Antigravity:abc-1 修复登录校验'), {
    host: 'Antigravity',
    convId: 'abc-1',
    rest: '修复登录校验',
    format: 'prefix',
  });

  // 重复格式化与旧前缀清理不产生叠字
  assert.equal(sm.formatSourceTitle('', 'conv-1', 'Codex'), 'Codex:conv-1');
  assert.equal(sm.formatSourceTitle('新增单测', '', 'Antigravity'), '新增单测 Antigravity:unknown');
  assert.equal(
    sm.formatSourceTitle('新增单测 Antigravity:conv-1', 'conv-1', 'Antigravity'),
    '新增单测 Antigravity:conv-1',
  );
  assert.equal(
    sm.formatSourceTitle('Antigravity: 新增单测', 'conv-2', 'Codex'),
    '新增单测 Codex:conv-2',
  );
});

test('resolveSourceHost 与 isValidConversationId 校验', () => {
  assert.deepEqual(sm.resolveSourceHost('Codex'), { host: 'Codex', warning: null });
  const bad = sm.resolveSourceHost('Bad:Host');
  assert.equal(bad.host, 'MCP');
  assert.ok(bad.warning);

  assert.equal(sm.isValidConversationId('conv-1'), true);
  assert.equal(sm.isValidConversationId('unknown'), false);
  assert.equal(sm.isValidConversationId('UNKNOWN'), false);
  assert.equal(sm.isValidConversationId('  '), false);
});

test('findConvSessions 按 cwdKey 与 sourceHost 隔离跨端会话并合并实时状态', () => {
  const dirA = path.join(tmpDshHome, 'repo-a');
  const dirB = path.join(tmpDshHome, 'repo-b');
  sm.clearConvMapFile();

  sm.recordConvSessionMapping({
    sourceConversationId: 'conv-shared',
    sessionId: 'sess-agy-a',
    cwd: dirA,
    title: '任务A Antigravity:conv-shared',
    sourceHost: 'Antigravity',
  });
  sm.recordConvSessionMapping({
    sourceConversationId: 'conv-shared',
    sessionId: 'sess-codex-a',
    cwd: dirA,
    title: '任务B Codex:conv-shared',
    sourceHost: 'Codex',
  });
  sm.recordConvSessionMapping({
    sourceConversationId: 'conv-shared',
    sessionId: 'sess-agy-b',
    cwd: dirB,
    title: '任务C Antigravity:conv-shared',
    sourceHost: 'Antigravity',
  });

  const trackers = new Map([
    [
      'sess-agy-a',
      {
        sessionId: 'sess-agy-a',
        sourceConversationId: 'conv-shared',
        sourceHost: 'Antigravity',
        cwd: dirA,
        cwdKey: sm.normalizeCwdKey(dirA),
        title: '任务A Antigravity:conv-shared',
        state: 'RUNNING',
        startedAt: Date.now() - 1000,
        lastActivityAt: Date.now(),
      },
    ],
  ]);

  const mockCtx = { agents: { list: () => [], get: () => null } };
  const agyDirA = sm.findConvSessions(mockCtx, trackers, 'conv-shared', sm.normalizeCwdKey(dirA), 'Antigravity');
  assert.equal(agyDirA.length, 1);
  assert.equal(agyDirA[0].sessionId, 'sess-agy-a');
  assert.equal(agyDirA[0].state, 'RUNNING');

  const codexDirA = sm.findConvSessions(mockCtx, trackers, 'conv-shared', sm.normalizeCwdKey(dirA), 'Codex');
  assert.equal(codexDirA.length, 1);
  assert.equal(codexDirA[0].sessionId, 'sess-codex-a');
  assert.equal(codexDirA[0].state, 'IDLE');
});

test('pickReusableCandidate 按空闲状态与有效期正确挑选候选', () => {
  const now = Date.now();
  assert.equal(
    sm.pickReusableCandidate([{ sessionId: 's1', state: 'IDLE', updatedAt: now }], { autoReuseSession: false }).candidate,
    null,
  );
  assert.equal(
    sm.pickReusableCandidate([{ sessionId: 's1', state: 'RUNNING', updatedAt: now }], { autoReuseSession: true }).candidate,
    null,
  );
  // 超出 reuseMaxIdleMinutes 淘汰
  const expired = sm.pickReusableCandidate(
    [{ sessionId: 's1', state: 'IDLE', updatedAt: now - 31 * 60_000 }],
    { autoReuseSession: true, reuseMaxIdleMinutes: 30 },
  );
  assert.equal(expired.candidate, null);
  assert.match(expired.reason, /超过复用有效期/);

  // 正常命中首个空闲会话
  const ok = sm.pickReusableCandidate(
    [
      { sessionId: 's-busy', state: 'RUNNING', updatedAt: now },
      { sessionId: 's-idle', state: 'IDLE', updatedAt: now - 5 * 60_000 },
    ],
    { autoReuseSession: true, reuseMaxIdleMinutes: 30 },
  );
  assert.equal(ok.candidate?.sessionId, 's-idle');
  assert.equal(ok.reason, null);
});

test('findActiveWriteLock 仅阻塞同目录写任务，放行只读任务与自身续聊', () => {
  const cwd = path.join(tmpDshHome, 'lock-repo');
  const cwdKey = sm.normalizeCwdKey(cwd);
  const trackers = new Map([
    [
      'sess-ro',
      {
        sessionId: 'sess-ro',
        state: 'RUNNING',
        accessMode: 'read-only',
        cwd,
        cwdKey,
        startedAt: Date.now() - 1000,
        lastActivityAt: Date.now(),
      },
    ],
  ]);
  const pending = new Map();

  // 只读任务不构成写锁冲突
  assert.equal(sm.findActiveWriteLock(trackers, pending, cwdKey), null);

  // 加入运行中写任务后触发互斥，但排除自身 sessionId 时放行
  trackers.set('sess-w', {
    sessionId: 'sess-w',
    title: '写任务',
    state: 'RUNNING',
    accessMode: 'write',
    cwd,
    cwdKey,
    startedAt: Date.now() - 2000,
    lastActivityAt: Date.now(),
  });
  const lock = sm.findActiveWriteLock(trackers, pending, cwdKey);
  assert.equal(lock?.sessionId, 'sess-w');
  assert.equal(sm.findActiveWriteLock(trackers, pending, cwdKey, 'sess-w'), null);

  // pendingWriteCwds 短时创建占位同样触发互斥
  trackers.delete('sess-w');
  pending.set(cwdKey, { sessionId: 'sess-init', cwd, startedAt: Date.now() });
  assert.equal(sm.findActiveWriteLock(trackers, pending, cwdKey)?.sessionId, 'sess-init');
});
