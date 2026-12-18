/**
 * 工作区基线采集与本轮变更归类模块
 *
 * 作用：派单前采集 Git 脏文件快照（XY 状态码 + 内容指纹），收尾时再次采集并归类
 * added / modifiedAgain / reverted / stagingChanged / preexisting，并生成只统计本轮变更文件的 diff 统计。
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';

/** 小文件计算 SHA1 内容指纹的大小上限（超过退化为 size+mtime） */
export const BASELINE_HASH_LIMIT_BYTES = 2 * 1024 * 1024;

/** 单次基线最多对多少个脏文件计算内容指纹，超出部分退化为 size+mtime */
export const BASELINE_MAX_FINGERPRINT_FILES = 500;

/** 基线采集 git status 超时（毫秒） */
export const BASELINE_GIT_TIMEOUT_MS = 8_000;

/** 基线采集 git status 输出上限（字节，覆盖大量未跟踪文件） */
export const BASELINE_GIT_MAX_BUFFER = 8 * 1024 * 1024;

/** preexisting 样例路径最多保留数量 */
export const PREEXISTING_SAMPLE_LIMIT = 5;

/** 单次 diff --stat 最多传入的路径数，避免超出命令行长度上限 */
const DIFF_STAT_MAX_PATHS = 200;

function normalizeStatusPath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/^\.\//, '');
}

/** 路径比较键：统一 / 分隔，Windows 下大小写不敏感 */
export function normalizeWorkspacePathKey(value) {
  const normalized = normalizeStatusPath(value).replace(/\/+$/u, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * 解析 git status --porcelain=v1 -uall -z 输出。
 * -z 下重命名/复制条目为 `XY 新路径\0原路径\0`（原路径在第二个 NUL 字段），必须整体跳过避免误当独立条目。
 */
export function parsePorcelainStatus(raw) {
  const tokens = String(raw || '').split('\0');
  const entries = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const xy = token.slice(0, 2);
    const relPath = token.slice(3);
    if (!relPath) continue;
    let origPath = null;
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      origPath = tokens[i + 1] || null;
      i += 1;
    }
    entries.push({
      path: normalizeStatusPath(relPath),
      xy,
      origPath: origPath ? normalizeStatusPath(origPath) : null,
    });
  }
  return entries;
}

function fingerprintFile(cwd, relPath, { allowHash, hashLimitBytes }) {
  const fullPath = path.join(cwd, relPath);
  let stat;
  try {
    stat = fs.lstatSync(fullPath);
  } catch {
    return 'missing';
  }
  if (stat.isSymbolicLink()) {
    try {
      return `link:${fs.readlinkSync(fullPath)}`;
    } catch {
      return `meta:link:${Math.trunc(stat.mtimeMs)}`;
    }
  }
  if (stat.isFile() && allowHash && stat.size <= hashLimitBytes) {
    try {
      const content = fs.readFileSync(fullPath);
      return `sha1:${crypto.createHash('sha1').update(content).digest('hex')}`;
    } catch {
      return `meta:file:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
    }
  }
  const kind = stat.isFile() ? 'file' : stat.isDirectory() ? 'dir' : 'other';
  return `meta:${kind}:${stat.size}:${Math.trunc(stat.mtimeMs)}`;
}

/**
 * 采集工作区基线：只扫描 git status 列出的脏文件并记录 XY + 指纹。
 * 非 Git 目录静默返回 available=false；Git 失败返回 available=false + warning 供报告告警。
 */
export function captureWorkspaceBaseline(cwd, options = {}) {
  return new Promise((resolve) => {
    const dir = typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd.trim()) : '';
    const unavailable = (warning = null) => ({
      cwd: dir || null,
      available: false,
      entries: null,
      warning,
      degradedFingerprintCount: 0,
    });
    if (!dir || !fs.existsSync(dir)) {
      resolve(unavailable(null));
      return;
    }
    const timeoutMs =
      Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : BASELINE_GIT_TIMEOUT_MS;
    const maxBuffer =
      Number.isFinite(options.maxBuffer) && options.maxBuffer > 0
        ? options.maxBuffer
        : BASELINE_GIT_MAX_BUFFER;
    const hashLimitBytes =
      Number.isFinite(options.hashLimitBytes) && options.hashLimitBytes >= 0
        ? options.hashLimitBytes
        : BASELINE_HASH_LIMIT_BYTES;
    const maxFingerprintFiles =
      Number.isInteger(options.maxFingerprintFiles) && options.maxFingerprintFiles >= 0
        ? options.maxFingerprintFiles
        : BASELINE_MAX_FINGERPRINT_FILES;
    execFile(
      'git',
      ['status', '--porcelain=v1', '-uall', '-z'],
      { cwd: dir, timeout: timeoutMs, maxBuffer, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || err.message || '').trim();
          if (/not a git repository/i.test(detail)) {
            resolve(unavailable(null));
            return;
          }
          const shortDetail = (detail || String(err.code || 'git status 执行失败')).slice(0, 400);
          resolve(unavailable(`工作区基线采集失败：${shortDetail}`));
          return;
        }
        try {
          const parsed = parsePorcelainStatus(stdout);
          const entries = new Map();
          let degraded = 0;
          for (let i = 0; i < parsed.length; i++) {
            const item = parsed[i];
            const allowHash = i < maxFingerprintFiles;
            const fingerprint = fingerprintFile(dir, item.path, { allowHash, hashLimitBytes });
            if (fingerprint.startsWith('meta:') || fingerprint === 'missing') degraded += 1;
            const key = normalizeWorkspacePathKey(item.path);
            entries.set(key, {
              path: item.path,
              xy: item.xy,
              fingerprint,
              ...(item.origPath ? { origPath: item.origPath } : {}),
            });
          }
          resolve({
            cwd: dir,
            available: true,
            entries,
            warning: null,
            degradedFingerprintCount: degraded,
          });
        } catch (parseErr) {
          const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
          resolve(unavailable(`工作区基线解析失败：${msg}`));
        }
      },
    );
  });
}

function toWorkspaceRelativeKey(cwd, rawPath) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const trimmed = rawPath.trim();
  if (!cwd) return normalizeWorkspacePathKey(trimmed);
  const base = path.resolve(cwd);
  const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(base, trimmed);
  const rel = path.relative(base, abs);
  if (!rel || rel.startsWith('..')) return normalizeWorkspacePathKey(trimmed);
  return normalizeWorkspacePathKey(rel);
}

/**
 * 对比基线快照并归类本轮变更。
 * attributionUncertain 存在时优先标记 attribution: uncertain；
 * 已拿到本轮结构化编辑路径时，未命中的变更文件标记 attribution: possible-external。
 */
export function classifyWorkspaceChanges(before, after, options = {}) {
  if (
    !before?.available ||
    !(before.entries instanceof Map) ||
    !after?.available ||
    !(after.entries instanceof Map)
  ) {
    return null;
  }
  const cwd = options.cwd || after.cwd || before.cwd || null;
  const editedKeys = new Set();
  if (options.compareEditedPaths && options.editedPaths) {
    for (const rawPath of options.editedPaths) {
      const key = toWorkspaceRelativeKey(cwd, rawPath);
      if (key) editedKeys.add(key);
    }
  }
  const attributionUncertain = options.attributionUncertain === true;
  const useEditedCheck = options.compareEditedPaths === true && editedKeys.size > 0;
  const files = [];
  const preexisting = [];
  const makeFile = (entry, category) => {
    const file = { path: entry.path, category };
    if (attributionUncertain) file.attribution = 'uncertain';
    else if (useEditedCheck && !editedKeys.has(normalizeWorkspacePathKey(entry.path))) {
      file.attribution = 'possible-external';
    }
    return file;
  };
  for (const [key, afterEntry] of after.entries.entries()) {
    const beforeEntry = before.entries.get(key);
    if (!beforeEntry) {
      files.push(makeFile(afterEntry, 'added'));
      continue;
    }
    if (beforeEntry.fingerprint !== afterEntry.fingerprint) {
      files.push(makeFile(afterEntry, 'modifiedAgain'));
      continue;
    }
    if (beforeEntry.xy !== afterEntry.xy) {
      files.push(makeFile(afterEntry, 'stagingChanged'));
      continue;
    }
    preexisting.push(afterEntry.path);
  }
  for (const [key, beforeEntry] of before.entries.entries()) {
    if (!after.entries.has(key)) files.push(makeFile(beforeEntry, 'reverted'));
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  preexisting.sort((a, b) => a.localeCompare(b));
  return {
    files,
    preexistingCount: preexisting.length,
    preexistingSample: preexisting.slice(0, PREEXISTING_SAMPLE_LIMIT),
    ...(options.baselineWarning ? { baselineWarning: options.baselineWarning } : {}),
  };
}

/**
 * 仅统计本轮变更文件的 diff --stat；未跟踪文件单独列出，并注明 modifiedAgain 含本轮前已有改动。
 */
export function collectTurnDiffStat(cwd, turnChanges, options = {}) {
  return new Promise((resolve) => {
    const dir = typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd.trim()) : '';
    const files = Array.isArray(turnChanges?.files) ? turnChanges.files : [];
    if (!dir || !fs.existsSync(dir)) {
      resolve(null);
      return;
    }
    if (files.length === 0) {
      resolve('（本轮无工作区变更）');
      return;
    }
    const afterEntries = options.afterBaseline?.entries instanceof Map ? options.afterBaseline.entries : null;
    const untracked = [];
    const tracked = [];
    for (const file of files) {
      if (!file || typeof file.path !== 'string') continue;
      const entry = afterEntries?.get(normalizeWorkspacePathKey(file.path));
      if (entry?.xy === '??') untracked.push(file.path);
      else tracked.push(file.path);
    }
    const modifiedAgain = files
      .filter((file) => file?.category === 'modifiedAgain' && typeof file.path === 'string')
      .map((file) => file.path);
    const limitedTracked = tracked.slice(0, DIFF_STAT_MAX_PATHS);
    const omittedCount = tracked.length - limitedTracked.length;
    const buildStat = (diffStdout, diffError) => {
      const lines = ['git diff --stat（仅本轮变更文件）:'];
      const diffText = diffError ? '' : String(diffStdout || '').trim();
      lines.push(diffText || '（无已跟踪文件差异）');
      if (untracked.length > 0) {
        lines.push('未跟踪新文件:');
        for (const p of untracked.slice(0, 50)) lines.push(`- ${p}`);
        if (untracked.length > 50) lines.push(`- ... 其余 ${untracked.length - 50} 个未跟踪文件`);
      }
      if (omittedCount > 0) {
        lines.push(`（变更文件过多，diff --stat 仅统计前 ${DIFF_STAT_MAX_PATHS} 个，其余 ${omittedCount} 个已省略）`);
      }
      if (modifiedAgain.length > 0) {
        const preview =
          modifiedAgain.slice(0, 3).join(', ') +
          (modifiedAgain.length > 3 ? ` 等 ${modifiedAgain.length} 个` : '');
        lines.push(`备注：modifiedAgain 文件（${preview}）的行数统计包含本轮前已有改动。`);
      }
      return lines.join('\n');
    };
    if (limitedTracked.length === 0) {
      resolve(buildStat('', null));
      return;
    }
    const timeoutMs =
      Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? options.timeoutMs
        : BASELINE_GIT_TIMEOUT_MS;
    const maxBuffer =
      Number.isFinite(options.maxBuffer) && options.maxBuffer > 0
        ? options.maxBuffer
        : BASELINE_GIT_MAX_BUFFER;
    execFile(
      'git',
      ['diff', '--stat', '--', ...limitedTracked],
      { cwd: dir, timeout: timeoutMs, maxBuffer, windowsHide: true },
      (err, stdout) => {
        resolve(buildStat(stdout, err));
      },
    );
  });
}

/** 无可用基线时给旧整工作区统计补上“未区分本轮”标注 */
export function markDiffStatUnclassified(diffStat, { reason = null } = {}) {
  if (!diffStat) return null;
  const detail = reason ? `：${reason}` : '';
  return `${diffStat}\n（未区分本轮${detail}：无可用工作区基线，以上为整个工作区统计）`;
}
