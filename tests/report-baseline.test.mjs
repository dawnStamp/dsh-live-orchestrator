import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const tmpDshHome = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-orch-rb-'));
process.env.DSH_HOME = tmpDshHome;

const wb = await import('../lib/workspace-baseline.js');
const rs = await import('../lib/report-store.js');

test.after(() => {
  fs.rmSync(tmpDshHome, { recursive: true, force: true });
});

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
}

test('parsePorcelainStatus 正确解析修改、新增、重命名与中文路径', () => {
  const raw = [
    ' M src/app.js',
    '?? notes/说明.md',
    'R  src/new-name.js',
    'src/old-name.js',
    'D  legacy.txt',
    '',
  ].join('\0');

  const parsed = wb.parsePorcelainStatus(raw);
  assert.equal(parsed.length, 4);
  assert.deepEqual(parsed[0], { path: 'src/app.js', xy: ' M', origPath: null });
  assert.deepEqual(parsed[1], { path: 'notes/说明.md', xy: '??', origPath: null });
  assert.deepEqual(parsed[2], { path: 'src/new-name.js', xy: 'R ', origPath: 'src/old-name.js' });
  assert.deepEqual(parsed[3], { path: 'legacy.txt', xy: 'D ', origPath: null });
});

test('classifyWorkspaceChanges 准确归类 added/modifiedAgain/reverted/stagingChanged/preexisting 与归因标注', () => {
  const mkSnap = (rows) => ({
    cwd: '/repo',
    available: true,
    entries: new Map(rows.map((r) => [wb.normalizeWorkspacePathKey(r.path), r])),
  });

  const before = mkSnap([
    { path: 'stay.txt', xy: ' M', fingerprint: 'sha1:aaa' },
    { path: 'mod.txt', xy: ' M', fingerprint: 'sha1:bbb' },
    { path: 'stage.txt', xy: ' M', fingerprint: 'sha1:ccc' },
    { path: 'gone.txt', xy: ' M', fingerprint: 'sha1:ddd' },
  ]);
  const after = mkSnap([
    { path: 'stay.txt', xy: ' M', fingerprint: 'sha1:aaa' },
    { path: 'mod.txt', xy: ' M', fingerprint: 'sha1:bbb2' },
    { path: 'stage.txt', xy: 'M ', fingerprint: 'sha1:ccc' },
    { path: 'new.txt', xy: '??', fingerprint: 'sha1:eee' },
  ]);

  // 精确结构化编辑归因：仅 mod.txt 在 editedPaths 中，其余变更标 possible-external
  const res = wb.classifyWorkspaceChanges(before, after, {
    cwd: '/repo',
    compareEditedPaths: true,
    editedPaths: new Set(['mod.txt']),
  });
  assert.equal(res.preexistingCount, 1);
  assert.deepEqual(res.preexistingSample, ['stay.txt']);

  const byPath = new Map(res.files.map((f) => [f.path, f]));
  assert.equal(byPath.get('new.txt')?.category, 'added');
  assert.equal(byPath.get('new.txt')?.attribution, 'possible-external');
  assert.equal(byPath.get('mod.txt')?.category, 'modifiedAgain');
  assert.equal(byPath.get('mod.txt')?.attribution, undefined);
  assert.equal(byPath.get('stage.txt')?.category, 'stagingChanged');
  assert.equal(byPath.get('gone.txt')?.category, 'reverted');

  // 并发写任务优先标 uncertain
  const uncertain = wb.classifyWorkspaceChanges(before, after, {
    cwd: '/repo',
    attributionUncertain: true,
  });
  assert.ok(uncertain.files.every((f) => f.attribution === 'uncertain'));
});

test('真实临时 Git 仓库基线采集与仅本轮变更 diffStat 验证', async () => {
  const repoDir = path.join(tmpDshHome, 'git-repo');
  fs.mkdirSync(repoDir, { recursive: true });
  git(repoDir, ['init']);
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'line1\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'b.txt'), 'base\n', 'utf8');
  git(repoDir, ['add', '.']);
  git(repoDir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init']);

  // 派单前已有脏文件 a.txt
  fs.writeFileSync(path.join(repoDir, 'a.txt'), 'line1\npreexisting\n', 'utf8');
  const before = await wb.captureWorkspaceBaseline(repoDir);
  assert.equal(before.available, true);
  assert.equal(before.entries.size, 1);

  // 本轮修改 b.txt 并新增 c.txt，不碰 a.txt
  fs.writeFileSync(path.join(repoDir, 'b.txt'), 'base\nchanged-in-turn\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'c.txt'), 'brand new\n', 'utf8');
  const after = await wb.captureWorkspaceBaseline(repoDir);
  const turnChanges = wb.classifyWorkspaceChanges(before, after, { cwd: repoDir });

  assert.equal(turnChanges.preexistingCount, 1);
  assert.deepEqual(
    turnChanges.files.map((f) => `${f.path}:${f.category}`),
    ['b.txt:added', 'c.txt:added'],
  );

  // diffStat 仅统计本轮变更文件，绝不混入基线未触碰的 a.txt
  const diffStat = await wb.collectTurnDiffStat(repoDir, turnChanges, { afterBaseline: after });
  assert.match(diffStat, /b\.txt/);
  assert.match(diffStat, /c\.txt/);
  assert.doesNotMatch(diffStat, /a\.txt/);

  // 非 Git 目录静默降级 available=false 且无 warning
  const plainDir = path.join(tmpDshHome, 'plain-dir');
  fs.mkdirSync(plainDir, { recursive: true });
  const plainBaseline = await wb.captureWorkspaceBaseline(plainDir);
  assert.equal(plainBaseline.available, false);
  assert.equal(plainBaseline.warning, null);
});

test('offloadLongSummary / pruneOldReports / collectReportStats 超长落盘与清理契约', () => {
  const reportDir = path.join(tmpDshHome, 'reports-case');

  // 未超限不落盘
  const shortRes = rs.offloadLongSummary({
    rawSummary: '简短结论',
    sessionId: 'sess-short',
    inlineLimit: 1000,
    reportDir,
  });
  assert.equal(shortRes.summaryOffloaded, false);
  assert.equal(shortRes.reportPath, null);
  assert.equal(shortRes.summary, '简短结论');

  // 超限自动落盘并构造首尾预览
  const headMark = 'HEAD_MARKER_START_';
  const tailMark = '_TAIL_MARKER_END';
  const longText = headMark + 'x'.repeat(2500) + tailMark;
  const offloaded = rs.offloadLongSummary({
    rawSummary: longText,
    sessionId: 'sess-long',
    taskId: 'task_abc123',
    workspaceTitle: 'DemoProj',
    inlineLimit: 1000,
    reportDir,
    groupByWorkspace: true,
    maxReportFiles: 2,
  });
  assert.equal(offloaded.summaryOffloaded, true);
  assert.ok(offloaded.reportPath && fs.existsSync(offloaded.reportPath));
  assert.ok(offloaded.summary.startsWith(headMark));
  assert.ok(offloaded.summary.endsWith(tailMark));
  assert.match(offloaded.summary, /已落盘至/);

  const savedRaw = fs.readFileSync(offloaded.reportPath, 'utf8');
  assert.match(savedRaw, /task_abc123/);
  assert.ok(savedRaw.includes(longText));

  // 写入超过 maxReportFiles 份后自动裁剪旧报告
  for (let i = 0; i < 3; i++) {
    const f = path.join(reportDir, `extra-${i}.md`);
    fs.writeFileSync(f, `report ${i}`, 'utf8');
    const t = new Date(Date.now() - (10 - i) * 1000);
    fs.utimesSync(f, t, t);
  }
  rs.pruneOldReports(reportDir, 2);
  assert.equal(rs.listReportFiles(reportDir).length, 2);

  const stats = rs.collectReportStats({
    reportDir,
    reportFileNameTemplate: '{sessionId}-{timestamp}.md',
    reportGroupByWorkspace: true,
  });
  assert.equal(stats.fileCount, 2);
  assert.ok(stats.totalBytes > 0);
});
