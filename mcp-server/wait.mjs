/**
 * dsh-executor 后台等待脚本（v1.0.8，零外部依赖，纯 Node.js ESM）
 *
 * 以本地长轮询等待 DSH 报告。Antigravity 可使用后台通知，Codex 需等待进程并收取输出。
 *
 * 用法：
 *   node wait.mjs <sessionId> [maxMinutes]
 */

import {
  formatRunReport,
  isConnectionRefusedError,
  readBridgeToken,
  readRuntimeBridgeUrl,
  resolveBridgeBaseUrl,
} from './shared.mjs';

const WAIT_SCRIPT_VERSION = '1.0.8';

/** 单次长轮询窗口（毫秒）：30s 既低频又能在 DSH 结束或弹窗唤醒瞬间立刻返回 */
const POLL_WAIT_MS = 30_000;

/** 连续连接失败次数上限：防止 DSH 桌面端关闭后脚本变成僵尸进程 */
const MAX_CONSECUTIVE_ERRORS = 3;

const sessionId = (process.argv[2] || '').trim();
const maxMinutesArg = Number(process.argv[3] || '30');
const maxWaitMs = (Number.isFinite(maxMinutesArg) && maxMinutesArg > 0 ? Math.min(maxMinutesArg, 180) : 30) * 60_000;

if (!sessionId) {
  console.error(`用法: node wait.mjs <sessionId> [maxMinutes] (v${WAIT_SCRIPT_VERSION})`);
  process.exit(2);
}

async function pollWithUrl(baseUrl) {
  const token = readBridgeToken();
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;

  const qs = new URLSearchParams({ sessionId, waitMs: String(POLL_WAIT_MS) });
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
      throw httpErr;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function pollOnce() {
  const primaryUrl = resolveBridgeBaseUrl();
  try {
    return await pollWithUrl(primaryUrl);
  } catch (err) {
    if (!err?.isHttpError && isConnectionRefusedError(err)) {
      const discovered = readRuntimeBridgeUrl();
      if (discovered && discovered !== primaryUrl) {
        return await pollWithUrl(discovered);
      }
    }
    throw err;
  }
}

async function main() {
  const deadline = Date.now() + maxWaitMs;
  let consecutiveErrors = 0;

  while (Date.now() < deadline) {
    try {
      const res = await pollOnce();
      consecutiveErrors = 0;
      if (res.status !== 'RUNNING') {
        console.log(formatRunReport(res, { fallbackSessionId: sessionId, mode: 'wait' }));
        process.exit(res.status === 'ERROR' ? 1 : 0);
      }
    } catch (err) {
      consecutiveErrors += 1;
      const msg = err instanceof Error ? err.message : String(err);
      if (consecutiveErrors >= MAX_CONSECUTIVE_ERRORS) {
        console.error(
          `WAIT_FAILED: 连续 ${consecutiveErrors} 次无法查询 DSH 会话 ${sessionId} 状态（${msg}）。请检查 DSH 桌面端是否仍在运行。`,
        );
        process.exit(1);
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
  }

  console.log(
    [
      'STATUS: TIMEOUT',
      `SESSION_ID: ${sessionId}`,
      `【下一步提示】后台等待已超过 ${Math.round(maxWaitMs / 60_000)} 分钟上限，该会话可能仍在 DSH 桌面端运行，请调 dsh_status(sessionId) 或前往 DSH 桌面端查看。`,
    ].join('\n'),
  );
  process.exit(0);
}

main().catch((err) => {
  console.error(`WAIT_FATAL: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
