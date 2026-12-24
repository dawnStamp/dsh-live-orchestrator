/**
 * dsh-executor 后台等待脚本（v1.1.0，零外部依赖，纯 Node.js ESM）
 *
 * 以本地长轮询等待 DSH 报告。Antigravity 可使用后台通知，Codex 可用 --codex 独立等待并通知原线程。
 *
 * 用法：
 *   node wait.mjs <sessionId> [maxMinutes] [--codex | --after-input <inputId>] [--task-id <taskId>]
 */

import {
  formatRunReport,
  isConnectionRefusedError,
  readBridgeToken,
  readHeadlessRuntimeBridgeUrl,
  readRuntimeBridgeUrl,
  resolveBridgeBaseUrl,
} from './shared.mjs';

const WAIT_SCRIPT_VERSION = '1.1.0';

/** 单次长轮询窗口（毫秒）：30s 既低频又能在 DSH 结束或弹窗唤醒瞬间立刻返回 */
const POLL_WAIT_MS = 30_000;

/** 连续连接失败次数上限：防止 DSH 桌面端关闭后脚本变成僵尸进程 */
const MAX_CONSECUTIVE_ERRORS = 3;

const argv = process.argv.slice(2);
let sessionId = '';
let maxMinutesArg = 30;
let codexMode = false;
let afterInputId;
let taskId = '';
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i] || '';
  if (arg === '--codex') {
    codexMode = true;
    continue;
  }
  if (arg === '--after-input') {
    afterInputId = (argv[++i] || '').trim() || undefined;
    continue;
  }
  if (arg === '--task-id') {
    taskId = (argv[++i] || '').trim();
    continue;
  }
  if (!sessionId) {
    sessionId = arg.trim();
    continue;
  }
  const n = Number(arg);
  if (Number.isFinite(n) && n > 0) maxMinutesArg = n;
}
const maxWaitMs = (Number.isFinite(maxMinutesArg) && maxMinutesArg > 0 ? Math.min(maxMinutesArg, 180) : 30) * 60_000;

if (!sessionId) {
  console.error(
    `用法: node wait.mjs <sessionId> [maxMinutes] [--codex | --after-input <inputId>] [--task-id <taskId>] (v${WAIT_SCRIPT_VERSION})`,
  );
  process.exit(2);
}

async function pollWithUrl(baseUrl, afterInputId) {
  const token = readBridgeToken();
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const qs = new URLSearchParams({ sessionId, waitMs: String(POLL_WAIT_MS) });
  if (taskId) qs.set('taskId', taskId);
  if (afterInputId) qs.set('afterInputId', afterInputId);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), POLL_WAIT_MS + 15_000);
  try {
    const resp = await fetch(`${baseUrl}/status?${qs.toString()}`, {
      method: 'GET',
      headers,
      signal: controller.signal,
    });
    const text = await resp.text();
    let data;
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { ok: false, error: text || `HTTP ${resp.status}` };
    }
    if (!resp.ok) {
      const httpErr = new Error(data?.error || `HTTP ${resp.status}`);
      httpErr.isHttpError = true;
      httpErr.status = resp.status;
      throw httpErr;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function pollOnce(afterInputId) {
  const primaryUrl = resolveBridgeBaseUrl();
  const tryHeadlessFallback = async (origErr) => {
    const headlessUrl = readHeadlessRuntimeBridgeUrl();
    if (headlessUrl && headlessUrl !== primaryUrl) {
      return await pollWithUrl(headlessUrl, afterInputId);
    }
    throw origErr;
  };

  try {
    return await pollWithUrl(primaryUrl, afterInputId);
  } catch (err) {
    if (!err?.isHttpError && isConnectionRefusedError(err)) {
      const discovered = readRuntimeBridgeUrl();
      if (discovered && discovered !== primaryUrl) {
        try {
          return await pollWithUrl(discovered, afterInputId);
        } catch (retryErr) {
          if (!retryErr?.isHttpError && isConnectionRefusedError(retryErr)) {
            return await tryHeadlessFallback(retryErr);
          }
          if (retryErr?.isHttpError && retryErr.status === 404) {
            return await tryHeadlessFallback(retryErr);
          }
          throw retryErr;
        }
      }
      return await tryHeadlessFallback(err);
    }
    // 任务在无界面 SDK 执行期间若用户顺手打开了桌面端，桌面端查不到该内存态会话时自动回退无界面端点
    if (err?.isHttpError && err.status === 404) {
      return await tryHeadlessFallback(err);
    }
    throw err;
  }
}

async function waitForResult(deadline = Infinity, afterInputId) {
  let consecutiveErrors = 0;

  while (Date.now() < deadline) {
    try {
      const res = await pollOnce(afterInputId);
      if (!res?.status) throw new Error('桥接服务未返回任务状态');
      consecutiveErrors = 0;
      if (res.status === 'WAITING_INPUT' && afterInputId && res.inputId === afterInputId) continue;
      if (res.status !== 'RUNNING') return res;
    } catch (err) {
      consecutiveErrors += 1;
      const msg = err instanceof Error ? err.message : String(err);
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        throw new Error(
          `WAIT_FAILED: 连续 ${consecutiveErrors} 次无法查询 DSH 会话 ${sessionId} 状态（${msg}）。请检查 DSH 桌面端是否仍在运行。`,
        );
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  return null;
}

async function main() {
  if (codexMode) {
    const { startCodexWait, runCodexWait } = await import('./codex-notify.mjs');
    if (process.send) return runCodexWait(sessionId, waitForResult, taskId);
    return startCodexWait(sessionId, taskId);
  }

  const res = await waitForResult(Date.now() + maxWaitMs, afterInputId);
  if (res) {
    console.log(formatRunReport(res, { fallbackSessionId: sessionId, mode: 'wait' }));
    process.exit(res.status === 'ERROR' ? 1 : 0);
  }
  console.log(
    [
      'STATUS: TIMEOUT',
      `SESSION_ID: ${sessionId}`,
      ...(taskId ? [`TASK_ID: ${taskId}`] : []),
      `【下一步提示】后台等待已超过 ${Math.round(maxWaitMs / 60_000)} 分钟上限，该会话可能仍在 DSH 桌面端运行，请调 dsh_status(sessionId) 或前往 DSH 桌面端查看。`,
    ].join('\n'),
  );
  process.exit(0);
}

main().catch((err) => {
  console.error(`WAIT_FATAL: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
