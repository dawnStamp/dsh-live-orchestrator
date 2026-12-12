/**
 * 报告落盘、统计维护与 Git 工作区审计模块
 *
 * 作用：负责超长执行器汇报自动落盘与首尾预览构造、报告目录统计/清理/打开，
 * 以及任务结项的 git diff --stat 采集与只读模式文件变更硬审计。
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { DEFAULT_CONFIG } from './config-store.js';
import { openDirectory } from './open-dir.js';
import {
  buildReportPath,
  getDefaultReportDir,
  normalizeReportDir,
  resolveReportDir,
} from './report-naming.js';

/** 超长报告默认落盘目录（设置页可通过 reportDir 覆盖，不影响项目工作区） */
export const DEFAULT_REPORT_DIR = getDefaultReportDir();

/** 生成适合文件名的本地时间戳（YYYYMMDD-HHmmss-mmm） */
export function formatReportTimestamp(date = new Date()) {
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}-` +
    `${pad(date.getMilliseconds(), 3)}`
  );
}

/**
 * 递归收集目录下所有 `.md` 报告（含一层工作区子目录），返回按 mtime 降序的列表。
 */
export function listReportFiles(reportDir) {
  const files = [];
  let entries = [];
  try {
    entries = fs.readdirSync(reportDir, { withFileTypes: true });
  } catch {
    return files;
  }
  for (const entry of entries) {
    const full = path.join(reportDir, entry.name);
    if (entry.isDirectory()) {
      let children = [];
      try {
        children = fs.readdirSync(full, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of children) {
        if (!child.isFile() || !child.name.endsWith('.md')) continue;
        const childPath = path.join(full, child.name);
        try {
          files.push({ full: childPath, mtimeMs: fs.statSync(childPath).mtimeMs });
        } catch {
          // 单个文件读取失败忽略
        }
      }
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    try {
      files.push({ full, mtimeMs: fs.statSync(full).mtimeMs });
    } catch {
      // 单个文件读取失败忽略
    }
  }
  return files.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

/** 清理超量旧报告文件（含工作区子目录，仅保留最近 maxFiles 份） */
export function pruneOldReports(dir, maxFiles = DEFAULT_CONFIG.maxReportFiles) {
  const reportDir = dir || DEFAULT_REPORT_DIR;
  const limit = Number.isInteger(maxFiles) && maxFiles > 0 ? maxFiles : DEFAULT_CONFIG.maxReportFiles;
  try {
    if (!fs.existsSync(reportDir)) return;
    const entries = listReportFiles(reportDir);
    for (const stale of entries.slice(limit)) {
      try {
        fs.unlinkSync(stale.full);
      } catch {
        // 忽略单个文件清理失败
      }
    }
  } catch {
    // 忽略目录清理异常
  }
}

/**
 * 按当前落盘阈值等比例计算首尾预览字符数（头约 37.5%、尾约 42.5%，合约 80%）。
 */
export function computeScaledOffloadPreview(limit) {
  const safeLimit = Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_CONFIG.inlineSummaryLimit;
  const step = safeLimit >= 8000 ? 500 : 100;
  const snap = (v) => Math.max(200, Math.round(v / step) * step);
  const headChars = Math.min(snap(safeLimit * 0.375), Math.floor(safeLimit * 0.45));
  const tailChars = Math.min(snap(safeLimit * 0.425), Math.floor(safeLimit * 0.5));
  return { headChars, tailChars };
}

/**
 * 超长输出自动落盘：<= inlineLimit 直接原样内联返回；超出时将完整原文写入报告目录，
 * 并构造首尾预览与落盘路径提示，避免截丢结尾关键结论。
 */
export function offloadLongSummary({
  rawSummary,
  sessionId,
  cwd,
  title,
  workspaceTitle = null,
  inlineLimit = DEFAULT_CONFIG.inlineSummaryLimit,
  reportDir = DEFAULT_REPORT_DIR,
  fileNameTemplate = DEFAULT_CONFIG.reportFileNameTemplate,
  groupByWorkspace = DEFAULT_CONFIG.reportGroupByWorkspace,
  headLimit = DEFAULT_CONFIG.offloadHeadChars,
  tailLimit = DEFAULT_CONFIG.offloadTailChars,
  maxReportFiles = DEFAULT_CONFIG.maxReportFiles,
  logger,
}) {
  const text = typeof rawSummary === 'string' ? rawSummary : '';
  const limit = Number.isInteger(inlineLimit) && inlineLimit > 0 ? inlineLimit : DEFAULT_CONFIG.inlineSummaryLimit;
  if (text.length <= limit) {
    return {
      summary: text,
      reportPath: null,
      summaryOffloaded: false,
      rawSummaryChars: text.length,
      offloadWarning: null,
    };
  }

  const timestamp = formatReportTimestamp();
  const reportPath = buildReportPath(reportDir, fileNameTemplate, {
    sessionId: String(sessionId || 'session'),
    timestamp,
    date: timestamp.slice(0, 8),
    title: title || null,
    groupByWorkspace: groupByWorkspace !== false,
    workspaceTitle: workspaceTitle || null,
    cwd: cwd || null,
  });
  const scaled = computeScaledOffloadPreview(limit);
  const hasCustomHead =
    Number.isInteger(headLimit) && headLimit > 0 && headLimit !== DEFAULT_CONFIG.offloadHeadChars;
  const hasCustomTail =
    Number.isInteger(tailLimit) && tailLimit > 0 && tailLimit !== DEFAULT_CONFIG.offloadTailChars;
  const headChars = hasCustomHead ? Math.min(headLimit, Math.floor(limit * 0.45)) : scaled.headChars;
  const tailChars = hasCustomTail ? Math.min(tailLimit, Math.floor(limit * 0.5)) : scaled.tailChars;
  const omittedChars = Math.max(0, text.length - headChars - tailChars);

  let savedPath = null;
  let offloadWarning = null;
  try {
    fs.mkdirSync(path.dirname(reportPath), { recursive: true });
    const header = [
      `# DSH 执行器完整汇报`,
      `- Session ID: \`${sessionId || 'unknown'}\``,
      ...(title ? [`- Title: ${title}`] : []),
      ...(cwd ? [`- CWD: \`${cwd}\``] : []),
      `- Generated At: ${new Date().toISOString()}`,
      `- Total Chars: ${text.length}`,
      '',
      '---',
      '',
    ].join('\n');
    fs.writeFileSync(reportPath, header + text + '\n', { encoding: 'utf8' });
    savedPath = reportPath;
    pruneOldReports(reportDir || DEFAULT_REPORT_DIR, maxReportFiles);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    offloadWarning = `超长输出落盘失败（${msg}），已退回首尾截断预览，完整内容请在 DSH 桌面端查看。`;
    logger?.warn?.(`[dsh-live-bridge] ${offloadWarning}`);
  }

  const middleNote = savedPath
    ? `\n\n... [中间省略 ${omittedChars} 字符；完整 ${text.length} 字符原文已落盘至 ${savedPath}，可按需 read_file 查阅] ...\n\n`
    : `\n\n... [中间省略 ${omittedChars} 字符；落盘失败，请直接在 DSH 桌面端查看完整原文] ...\n\n`;
  const preview = `${text.slice(0, headChars)}${middleNote}${text.slice(-tailChars)}`;

  return {
    summary: preview,
    reportPath: savedPath,
    summaryOffloaded: Boolean(savedPath),
    rawSummaryChars: text.length,
    offloadWarning,
  };
}

/** 统计落盘报告（文件数、占用字节与示例落点），递归覆盖一层工作区子目录 */
export function collectReportStats(cfg) {
  const reportDir = resolveReportDir(cfg.reportDir);
  const ts = formatReportTimestamp();
  const stats = {
    dir: reportDir,
    fileCount: 0,
    totalBytes: 0,
    groupByWorkspace: cfg.reportGroupByWorkspace !== false,
    sep: path.sep,
    subdirCount: 0,
    examplePath: buildReportPath(reportDir, cfg.reportFileNameTemplate, {
      sessionId: 'session-xxxx',
      timestamp: ts,
      date: ts.slice(0, 8),
      title: null,
      groupByWorkspace: cfg.reportGroupByWorkspace,
      workspaceTitle: cfg.reportGroupByWorkspace !== false ? 'my-project' : null,
      cwd: null,
    }),
  };
  try {
    if (!fs.existsSync(reportDir)) return stats;
    for (const entry of fs.readdirSync(reportDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        stats.subdirCount += 1;
        let children = [];
        try {
          children = fs.readdirSync(path.join(reportDir, entry.name), { withFileTypes: true });
        } catch {
          continue;
        }
        for (const child of children) {
          if (!child.isFile() || !child.name.endsWith('.md')) continue;
          try {
            stats.totalBytes += fs.statSync(path.join(reportDir, entry.name, child.name)).size;
            stats.fileCount += 1;
          } catch {
            // 单个文件读取失败不影响统计
          }
        }
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
      try {
        stats.totalBytes += fs.statSync(path.join(reportDir, entry.name)).size;
        stats.fileCount += 1;
      } catch {
        // 单个文件读取失败不影响统计
      }
    }
  } catch {
    // 目录不可读时返回零值
  }
  return stats;
}

/** 在系统文件管理器中打开报告目录（跨平台） */
export async function openReportsDir(cfg, body = {}) {
  const requested = typeof body?.dir === 'string' ? body.dir.trim() : '';
  const targetDir = requested
    ? normalizeReportDir(requested) || resolveReportDir(cfg.reportDir)
    : resolveReportDir(cfg.reportDir);
  try {
    fs.mkdirSync(targetDir, { recursive: true });
  } catch (err) {
    throw new Error(`创建报告目录失败：${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    const launched = await openDirectory(targetDir);
    return {
      ok: true,
      dir: targetDir,
      platform: process.platform,
      command: launched.command,
      usedFallback: launched.usedFallback,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const code = err && typeof err === 'object' && 'code' in err ? ` (${String(err.code)})` : '';
    throw new Error(`打开报告目录失败${code}：${message}（目标：${targetDir}）`);
  }
}

/** 清理落盘报告：递归删除全部 .md 并移除变空的子目录（保留根目录） */
export function clearReportFiles(cfg) {
  const reportDir = resolveReportDir(cfg.reportDir);
  const result = { dir: reportDir, deletedFiles: 0, freedBytes: 0 };
  let entries = [];
  try {
    if (!fs.existsSync(reportDir)) return result;
    entries = fs.readdirSync(reportDir, { withFileTypes: true });
  } catch (err) {
    throw new Error(`读取报告目录失败：${err instanceof Error ? err.message : String(err)}`);
  }
  for (const entry of entries) {
    const full = path.join(reportDir, entry.name);
    if (entry.isDirectory()) {
      let children = [];
      try {
        children = fs.readdirSync(full, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const child of children) {
        if (!child.isFile() || !child.name.endsWith('.md')) continue;
        const childPath = path.join(full, child.name);
        try {
          const size = fs.statSync(childPath).size;
          fs.unlinkSync(childPath);
          result.deletedFiles += 1;
          result.freedBytes += size;
        } catch {
          // 单个文件删除失败继续处理其余文件
        }
      }
      try {
        if (fs.readdirSync(full).length === 0) fs.rmdirSync(full);
      } catch {
        // 目录非空或占用中则保留
      }
      continue;
    }
    if (!entry.isFile() || !entry.name.endsWith('.md')) continue;
    try {
      const size = fs.statSync(full).size;
      fs.unlinkSync(full);
      result.deletedFiles += 1;
      result.freedBytes += size;
    } catch {
      // 单个文件删除失败继续处理其余文件
    }
  }
  return result;
}

/** 采集目标目录的精简 git diff --stat（非 Git 仓库或失败时静默返回 null） */
export function collectGitDiffStat(cwd) {
  return new Promise((resolve) => {
    if (!cwd || !fs.existsSync(cwd)) {
      resolve(null);
      return;
    }
    execFile('git', ['status', '--short'], { cwd, timeout: 4000, windowsHide: true }, (err1, statusOut) => {
      if (err1) {
        resolve(null);
        return;
      }
      execFile('git', ['diff', '--stat'], { cwd, timeout: 4000, windowsHide: true }, (err2, diffOut) => {
        const statusText = (statusOut || '').trim();
        const diffText = err2 ? '' : (diffOut || '').trim();
        if (!statusText && !diffText) {
          resolve('（工作区无未提交变更）');
          return;
        }
        const combined = [
          statusText ? `git status --short:\n${statusText}` : '',
          diffText ? `git diff --stat:\n${diffText}` : '',
        ]
          .filter(Boolean)
          .join('\n\n');
        resolve(combined.slice(0, 3000));
      });
    });
  });
}

/**
 * 采集目标 Git 工作区的轻量文件状态快照（用于 read-only 结项硬审计）。
 */
export function captureReadOnlyBaseline(cwd) {
  return new Promise((resolve) => {
    if (!cwd || !fs.existsSync(cwd)) {
      resolve(null);
      return;
    }
    execFile(
      'git',
      ['status', '--porcelain=v1', '-uall', '-z'],
      { cwd, timeout: 4000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        const entries = new Map();
        const tokens = String(stdout || '').split('\0');
        for (let i = 0; i < tokens.length; i++) {
          const item = tokens[i];
          if (!item || item.length < 4) continue;
          const xy = item.slice(0, 2);
          const relPath = item.slice(3);
          if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
            i += 1;
          }
          if (!relPath) continue;
          const fullPath = path.join(cwd, relPath);
          let sig = `${xy}|missing`;
          try {
            const st = fs.lstatSync(fullPath);
            sig = `${xy}|${st.size}|${Math.trunc(st.mtimeMs)}`;
          } catch {
            // 文件可能已被删除，保留 missing 签名
          }
          entries.set(relPath, sig);
        }
        resolve({ cwd, entries });
      },
    );
  });
}

/** 对比只读任务结束后的工作区快照与启动前基线，返回本轮变动文件清单 */
export async function auditReadOnlyBaseline(cwd, baseline) {
  if (!baseline || !cwd) return null;
  const after = await captureReadOnlyBaseline(cwd);
  if (!after) return null;
  const changed = [];
  for (const [relPath, sig] of after.entries.entries()) {
    const prev = baseline.entries.get(relPath);
    if (prev === undefined || prev !== sig) {
      changed.push(relPath);
    }
  }
  for (const relPath of baseline.entries.keys()) {
    if (!after.entries.has(relPath)) {
      changed.push(relPath);
    }
  }
  changed.sort((a, b) => a.localeCompare(b));
  return { files: changed };
}
