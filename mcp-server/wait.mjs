/**
 * dsh-executor 后台等待脚本（v1.0.5，零外部依赖，纯 Node.js ESM）
 *
 * 作用：配合 Antigravity 的 `run_command` 后台任务自动唤醒机制，解决长任务场景下
 * “既不阻塞 MCP、又不让主模型反复调 dsh_status 轮询烧额度”的矛盾：
 * 1. Antigravity 主模型调 `dsh_run(wait: false)` 立即拿到 sessionId；
 * 2. 主模型用 `run_command`（低 WaitMsBeforeAsync 立即转后台）运行本脚本，随即结束本轮进入 0 Token 休眠；
 * 3. 本脚本在本地 Node 进程中安静地对 127.0.0.1:24810/status 做 30s 分段长轮询（期间 0 主模型消耗）；
 * 4. DSH 任务完成或触发非破坏性卡死检测（STATUS: STALLED）的那一秒，本脚本打印精简报告并退出，
 *    由 Antigravity 宿主自动拍醒主模型验收或排查。
 *
 * 用法：
 *   node wait.mjs <sessionId> [maxMinutes]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WAIT_SCRIPT_VERSION = '1.0.5';
const EXPLICIT_BRIDGE_URL = (process.env.DSH_LIVE_BRIDGE_URL || '').trim().replace(/\/+$/u, '');
const FALLBACK_BRIDGE_URL = 'http://127.0.0.1:24810';

/** DSH 配置根目录：优先 DSH_HOME，否则 <用户目录>/.dsh（Windows / macOS 行为一致） */
const DSH_HOME_PATH = (() => {
  const env = (process.env.DSH_HOME || '').trim();
  return env ? path.resolve(env) : path.join(os.homedir(), '.dsh');
})();

const TOKEN_FILE_PATH = process.env.DSH_LIVE_BRIDGE_TOKEN_FILE || path.join(DSH_HOME_PATH, '.live-bridge-token');
const RUNTIME_FILE_PATH =
  process.env.DSH_LIVE_BRIDGE_RUNTIME_FILE || path.join(DSH_HOME_PATH, '.live-bridge-runtime.json');

/** 单次长轮询窗口（毫秒）：30s 既低频又能在 DSH 结束瞬间立刻返回 */
const POLL_WAIT_MS = 30_000;

/** 连续连接失败次数上限：防止 DSH 桌面端关闭后脚本变成僵尸进程 */
const MAX_CONSECUTIVE_ERRORS = 3;

const sessionId = (process.argv[2] || '').trim();
const maxMinutesArg = Number(process.argv[3] || '30');
const maxWaitMs = (Number.isFinite(maxMinutesArg) && maxMinutesArg > 0 ? Math.min(maxMinutesArg, 180) : 30) * 60_000;

if (!sessionId) {
  console.error('用法: node wait.mjs <sessionId> [maxMinutes]');
  process.exit(2);
}

/** 动态读取本机鉴权令牌（不输出到日志） */
function readBridgeToken() {
  try {
    if (fs.existsSync(TOKEN_FILE_PATH)) {
      const t = fs.readFileSync(TOKEN_FILE_PATH, 'utf8').trim();
      if (t) return t;
    }
  } catch {
    // 忽略读取异常
  }
  return '';
}

/** 格式化与 server.mjs 一致的高信息密度中文汇报 */
function formatReport(res) {
  const wsLabel = res.workspace
    ? `${res.workspace.title} (${res.workspace.path})`
    : `未匹配已建工作区（cwd=${res.cwd || '未知'}）`;
  const modelLabel = res.model
    ? `${res.model.provider}/${res.model.model}${res.model.reasoningEffort ? ` (${res.model.reasoningEffort})` : ''}`
    : 'DSH 默认模型';
  const presetLabel = res.agentPreset || '未指定';
  const toolsText =
    res.toolCounts && Object.keys(res.toolCounts).length > 0
      ? Object.entries(res.toolCounts)
          .map(([k, v]) => `${k}×${v}`)
          .join(', ')
      : '无';

  const lines = [
    `STATUS: ${res.status}`,
    `SESSION_ID: ${res.sessionId || sessionId}${res.reusedSession ? '（已原地续写原 DSH 会话，保留完整前序上下文）' : ''}`,
    ...(res.title ? [`TITLE: ${res.title}`] : []),
    `DSH_WORKSPACE: ${wsLabel}`,
    `AGENT_PRESET: ${presetLabel} | ACCESS_MODE: ${res.accessMode || 'write'} | MODEL: ${modelLabel}`,
    `ELAPSED: ${((res.elapsedMs || 0) / 1000).toFixed(2)}s | TOOL_CALLS: ${res.toolCallTotal || 0} (${toolsText})`,
  ];
  if (res.status === 'STALLED') {
    lines.push(`IDLE: ${res.idleSec ?? '?'}s（卡死阈值 ${res.stallTimeoutSec ?? 180}s，未强杀 DSH 会话）`);
  }
  if (Array.isArray(res.activeSubagents) && res.activeSubagents.length > 0) {
    const subText = res.activeSubagents
      .slice(0, 6)
      .map((s) => `${s.name || s.sessionId}${s.label ? `(${s.label})` : ''}`)
      .join(', ');
    lines.push(`ACTIVE_SUBAGENTS: ${res.activeSubagents.length} (${subText})`);
  }
  if (Array.isArray(res.activeJobs) && res.activeJobs.length > 0) {
    const jobText = res.activeJobs
      .slice(0, 4)
      .map((j) => `${j.kind}${j.label ? `(${j.label.slice(0, 48)})` : ''}`)
      .join(', ');
    lines.push(`ACTIVE_JOBS: ${res.activeJobs.length} (${jobText})`);
  }
  if (Array.isArray(res.pendingInputs) && res.pendingInputs.length > 0) {
    const inputText = res.pendingInputs
      .map((p) => {
        const k = p.kind === 'approval' ? '权限审批弹窗' : p.kind === 'question' ? '用户提问确认' : p.event || '交互确认';
        const target = p.isSubagent ? `子代理 ${p.name || p.label || p.sessionId}` : '主会话';
        return `${target}: ${k}`;
      })
      .join('; ');
    lines.push(`PENDING_INPUTS: ${inputText}`);
  }
  if (res.blockReason) {
    lines.push(`BLOCK_REASON: ${res.blockReason}`);
  }
  if (res.reportPath) {
    lines.push(
      `FULL_REPORT: ${res.reportPath}（原文 ${res.rawSummaryChars ?? '?'} 字符已自动落盘，下方为首尾关键预览，可按需 read_file 查阅）`,
    );
  }
  if (res.versionNotice) lines.push(`VERSION_NOTICE: ${res.versionNotice}`);
  // 兜底降级单独成行，避免只藏在 WARNING 里被忽略
  const fallbackLine = describeFallbackResult(res);
  if (fallbackLine) lines.push(fallbackLine);
  if (res.warning) lines.push(`WARNING: ${res.warning}`);
  if (res.error) lines.push(`ERROR: ${res.error}`);

  if (res.status === 'STALLED') {
    if (res.latestTextPreview) {
      lines.push('', '--- 卡顿前的最新输出预览 ---', res.latestTextPreview);
    }
    const hasPendingInput = Array.isArray(res.pendingInputs) && res.pendingInputs.length > 0;
    const stallHint = hasPendingInput
      ? `【下一步提示】检测到桌面端存在待确认弹窗（${res.blockReason || '权限审批或用户提问'}），已超过空闲阈值未推进，后台未强杀会话。请前往 DSH 桌面端对应工作区处理该弹窗；解除阻塞后可重跑 wait.mjs 继续等待，若需中止并释放同目录写锁请调用 dsh_cancel(sessionId)。`
      : '【下一步提示】该 DSH 会话（含全部子代理与后台任务）已超过设定空闲阈值无新事件推进（可能外部命令卡住或模型响应异常），后台未强杀会话。请前往 DSH 桌面端对应工作区检查；若解除阻塞后需继续等待可重跑 wait.mjs，若需中止并释放同目录写锁请调用 dsh_cancel(sessionId)。';
    lines.push('', stallHint);
    return lines.join('\n');
  }

  lines.push(
    '',
    '--- 执行器汇报 ---',
    res.summary || '（未能提取到助手正文摘要，请查看上方 WARNING/VERSION_NOTICE 或前往 DSH 桌面端对应会话核查）',
  );
  if (res.diffStat) {
    lines.push('', '--- 工作区变更摘要 ---', res.diffStat);
  }
  if (res.status === 'NEED_INPUT') {
    lines.push(
      '',
      '【下一步提示】执行器遇到待确认问题并已暂停，请直接回答或向用户确认后调用 dsh_resume(sessionId, message) 原地续聊。',
    );
  }
  return lines.join('\n');
}

/** 读取本机运行时发现文件里的 loopback 地址 */
function readRuntimeBridgeUrl() {
  try {
    if (!fs.existsSync(RUNTIME_FILE_PATH)) return '';
    const raw = fs.readFileSync(RUNTIME_FILE_PATH, 'utf8').replace(/^\uFEFF/u, '').trim();
    if (!raw) return '';
    const data = JSON.parse(raw);
    const portNum = Number(data?.port);
    if (Number.isInteger(portNum) && portNum >= 1 && portNum <= 65535) {
      return `http://127.0.0.1:${portNum}`;
    }
    if (typeof data?.url === 'string' && data.url.trim()) {
      const parsed = new URL(data.url.trim());
      if ((parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') && parsed.port) {
        const p = Number(parsed.port);
        if (Number.isInteger(p) && p >= 1 && p <= 65535) {
          return `http://127.0.0.1:${p}`;
        }
      }
    }
  } catch {
    // 忽略异常
  }
  return '';
}

function resolveBridgeBaseUrl() {
  return EXPLICIT_BRIDGE_URL || readRuntimeBridgeUrl() || FALLBACK_BRIDGE_URL;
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
    const msg = err instanceof Error ? err.message : String(err);
    if (!err?.isHttpError && /ECONNREFUSED|fetch failed|Unable to connect|ECONNRESET/i.test(msg)) {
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
        console.log(formatReport(res));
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

/** 把结果里的兜底标记整理成独立的 FALLBACK 行：优先用结构化 fallback 的分类，其次从 warning 中抽取 */
function describeFallbackResult(res) {
  const fb = res?.fallback && typeof res.fallback === 'object' ? res.fallback : null;
  if (fb?.triggered) {
    const from = fb.from?.provider && fb.from?.model ? `${fb.from.provider}/${fb.from.model}` : fb.from?.model || '未知';
    const to = fb.to?.provider && fb.to?.model ? `${fb.to.provider}/${fb.to.model}` : fb.to?.model || '兜底模型';
    const suffix = res.status === 'ERROR' ? '（兜底重试后仍失败，详见下方 ERROR）' : '（已降级重试并拿到结果）';
    const category = typeof fb.category === 'string' && fb.category.trim() ? fb.category.trim() : '';
    const label = typeof fb.label === 'string' && fb.label.trim() ? fb.label.trim() : '';
    // 结构化分类缺失（老版本结果）时退回通用措辞，保持行格式不变
    const cause = category ? `因 ${category}${label ? `(${label})` : ''} ` : '';
    return `FALLBACK: ${cause}降级 ${from} -> ${to}${suffix}`;
  }
  if (typeof res?.warning === 'string') {
    const m = res.warning.match(/FALLBACK:\s*[^|]*/u);
    if (m) return m[0].trim();
  }
  return null;
}

main().catch((err) => {
  console.error(`WAIT_FATAL: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
