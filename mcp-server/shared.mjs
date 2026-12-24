/**
 * dsh-executor 共享桥接发现与报告格式化模块（零外部依赖，纯 Node.js ESM）
 *
 * 供 mcp-server/server.mjs 与 mcp-server/wait.mjs 复用，避免两处重复维护
 * 端口发现、令牌读取、兜底标注与状态汇报格式。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const EXPLICIT_BRIDGE_URL = (process.env.DSH_LIVE_BRIDGE_URL || '').trim().replace(/\/+$/u, '');
export const FALLBACK_BRIDGE_URL = 'http://127.0.0.1:24810';

/** DSH 配置根目录：优先 DSH_HOME，否则 <用户目录>/.dsh（Windows / macOS 行为一致） */
export const DSH_HOME_PATH = (() => {
  const env = (process.env.DSH_HOME || '').trim();
  return env ? path.resolve(env) : path.join(os.homedir(), '.dsh');
})();

export const TOKEN_FILE_PATH = process.env.DSH_LIVE_BRIDGE_TOKEN_FILE || path.join(DSH_HOME_PATH, '.live-bridge-token');

/** 运行时端口发现文件路径（由插件写入当前实际监听的 loopback 端口） */
export const RUNTIME_FILE_PATH =
  process.env.DSH_LIVE_BRIDGE_RUNTIME_FILE || path.join(DSH_HOME_PATH, '.live-bridge-runtime.json');

/** 无界面 SDK 只读状态微服务发现文件路径（独立于桌面端，绝不互相覆盖） */
export const HEADLESS_RUNTIME_FILE_PATH =
  process.env.DSH_LIVE_BRIDGE_HEADLESS_RUNTIME_FILE || path.join(DSH_HOME_PATH, '.live-bridge-headless-runtime.json');

/** 动态读取本机鉴权令牌（每次请求现读，避免 DSH 重启生成新令牌后需重启编排端） */
export function readBridgeToken() {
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

/** 解析单个运行时发现文件中的本机 loopback 地址，非法或非本机地址一律忽略 */
function readLoopbackUrlFromFile(filePath, { requireAlivePid = false } = {}) {
  try {
    if (!fs.existsSync(filePath)) return '';
    const raw = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/u, '').trim();
    if (!raw) return '';
    const data = JSON.parse(raw);
    if (requireAlivePid && Number.isInteger(data?.pid) && data.pid > 0) {
      try {
        process.kill(data.pid, 0);
      } catch (err) {
        if (err?.code !== 'EPERM') return '';
      }
    }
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
    // 忽略读取或解析异常
  }
  return '';
}

/** 读取本机运行时发现文件里的 loopback 地址，非法或非本机地址一律忽略 */
export function readRuntimeBridgeUrl() {
  return readLoopbackUrlFromFile(RUNTIME_FILE_PATH);
}

/** 读取本机无界面 SDK 状态端点地址（自动跳过已退出进程的残留文件） */
export function readHeadlessRuntimeBridgeUrl() {
  return readLoopbackUrlFromFile(HEADLESS_RUNTIME_FILE_PATH, { requireAlivePid: true });
}

/** 解析当前请求使用的桥接基地址：显式环境变量 > 运行时发现文件 > 默认 24810 */
export function resolveBridgeBaseUrl() {
  return EXPLICIT_BRIDGE_URL || readRuntimeBridgeUrl() || FALLBACK_BRIDGE_URL;
}

export function isConnectionRefusedError(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return /ECONNREFUSED|fetch failed|Unable to connect|ECONNRESET/i.test(msg);
}

/** 把结果里的兜底标记整理成独立的 FALLBACK 行：优先用结构化 fallback 的分类，其次从 warning 中抽取 */
export function describeFallbackResult(res) {
  const fb = res?.fallback && typeof res.fallback === 'object' ? res.fallback : null;
  if (fb?.triggered) {
    const from = fb.from?.provider && fb.from?.model ? `${fb.from.provider}/${fb.from.model}` : fb.from?.model || '未知';
    const to = fb.to?.provider && fb.to?.model ? `${fb.to.provider}/${fb.to.model}` : fb.to?.model || '兜底模型';
    const suffix = res.status === 'ERROR' ? '（兜底重试后仍失败，详见下方 ERROR）' : '（已降级重试并拿到结果）';
    const category = typeof fb.category === 'string' && fb.category.trim() ? fb.category.trim() : '';
    const label = typeof fb.label === 'string' && fb.label.trim() ? fb.label.trim() : '';
    const cause = category ? `因 ${category}${label ? `(${label})` : ''} ` : '';
    return `FALLBACK: ${cause}降级 ${from} -> ${to}${suffix}`;
  }
  if (typeof res?.warning === 'string') {
    const m = res.warning.match(/FALLBACK:\s*[^|]*/u);
    if (m) return m[0].trim();
  }
  return null;
}

/** 格式化会话全量上下文分段；超长时展示首尾预览并标出落盘报告路径 */
function formatSessionHistoryLines(sessionHistory) {
  const lines = [];
  if (!sessionHistory || typeof sessionHistory !== 'object') return lines;
  const text = typeof sessionHistory.text === 'string' ? sessionHistory.text.trim() : '';
  if (text) {
    const total = Number.isFinite(Number(sessionHistory.totalTurns)) ? Number(sessionHistory.totalTurns) : 0;
    lines.push('', `--- 会话全量上下文（共 ${total} 轮） ---`, text);
    if (sessionHistory.offloaded) {
      if (sessionHistory.reportPath) {
        lines.push(
          `HISTORY_REPORT: ${sessionHistory.reportPath}（原文 ${sessionHistory.rawChars ?? '?'} 字符已超长落盘，上方为首尾关键预览）`,
        );
      } else {
        lines.push(`HISTORY_OFFLOADED: 原文 ${sessionHistory.rawChars ?? '?'} 字符已超长处理`);
      }
    }
  }
  if (sessionHistory.warning) lines.push(`WARNING: ${sessionHistory.warning}`);
  return lines;
}

/** 把 DSH 桥返回的执行结果或进度快照格式化成高信息密度、低 Token 占用的中文报告 */
export function formatRunReport(res, { waitScriptPath = '', fallbackSessionId = '', mode = 'mcp' } = {}) {
  const wsLabel = res.workspace
    ? `${res.workspace.title} (${res.workspace.path || res.cwd || '未知目录'})`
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
  const turnChanges = res.turnChanges && typeof res.turnChanges === 'object' ? res.turnChanges : null;
  const turnChangesClassified = Boolean(turnChanges && !turnChanges.baselineUnavailable);
  const turnChangeFiles =
    turnChangesClassified && Array.isArray(turnChanges.files) ? turnChanges.files : [];
  const revertedFiles = turnChangeFiles.filter((file) => file?.category === 'reverted');

  const isHeadless = res.executionBackend === 'sdk-preset';
  const lines = [
    `STATUS: ${res.status}`,
    ...(isHeadless ? ['EXECUTION_BACKEND: sdk-preset（无界面模式）'] : []),
    `SESSION_ID: ${res.sessionId || fallbackSessionId}`,
    ...(res.sessionSource === 'restored-offline' ? ['SESSION_SOURCE: restored-offline（已从本地历史会话只读恢复）'] : []),
    ...(res.taskId ? [`TASK_ID: ${res.taskId}`] : []),
    ...(res.deduplicated ? ['DEDUPLICATED: true'] : []),
    ...(Number.isInteger(res.attempts) && res.attempts > 1 ? [`ATTEMPTS: ${res.attempts}`] : []),
    ...(res.reusedSession ? ['REUSED_SESSION: 已原地续写原 DSH 会话，保留完整前序上下文'] : []),
    ...(res.title ? [`TITLE: ${res.title}`] : []),
    `DSH_WORKSPACE: ${wsLabel}`,
    `AGENT_PRESET: ${presetLabel} | ACCESS_MODE: ${res.accessMode || 'write'} | MODEL: ${modelLabel}`,
    `ELAPSED: ${((res.elapsedMs || 0) / 1000).toFixed(2)}s | TOOL_CALLS: ${res.toolCallTotal || 0} (${toolsText})`,
  ];

  const sessionHistoryLines = formatSessionHistoryLines(res.sessionHistory);
  if (sessionHistoryLines.length > 0) lines.push(...sessionHistoryLines);

  if (res.status === 'WAITING_INPUT') {
    if (waitScriptPath) lines.push(`WAIT_SCRIPT: ${waitScriptPath}`);
    lines.push(
      `PENDING_WAIT: ${res.pendingInputSec ?? '?'}s（待输入快速唤醒阈值 ${res.pendingInputNotifySec ?? 10}s，未强杀 DSH 会话）`,
    );
  }
  if (res.status === 'STALLED') {
    lines.push(
      `IDLE: ${res.idleSec ?? '?'}s（卡死阈值 ${res.stallTimeoutSec ?? 180}s，期间无流式输出与事件进展，未强杀 DSH 会话）`,
    );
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
    if (res.inputId) lines.push(`INPUT_ID: ${res.inputId}`);
    if (res.questionRequest) {
      const { requestId, questions, expiresAt, kind } = res.questionRequest;
      lines.push(
        'CAN_ANSWER: true',
        ...(kind === 'approval' ? ['APPROVAL_REQUIRED: true'] : []),
        `REQUEST_ID: ${requestId}`,
        `DESKTOP_FALLBACK_AT: ${expiresAt}`,
        `QUESTIONS: ${JSON.stringify(questions)}`,
      );
    } else if (res.status === 'WAITING_INPUT' || res.status === 'STALLED') {
      lines.push('CAN_ANSWER: false');
    }
  }
  if (res.blockReason) {
    lines.push(`BLOCK_REASON: ${res.blockReason}`);
  }
  if (res.readOnlyViolation && Array.isArray(res.readOnlyViolation.files) && res.readOnlyViolation.files.length > 0) {
    const files = res.readOnlyViolation.files;
    const preview = files.slice(0, 10).join(', ') + (files.length > 10 ? ` 等 ${files.length} 个文件` : '');
    const suffix = res.readOnlyViolation.concurrentWrite
      ? '（同目录存在并发写任务，请核对变更归属）'
      : '（只读模式检测到越界文件变动，请立即核查 git diff）';
    lines.push(`READ_ONLY_VIOLATION: ${preview}${suffix}`);
  }
  if (res.reportPath) {
    lines.push(
      `FULL_REPORT: ${res.reportPath}（原文 ${res.rawSummaryChars ?? '?'} 字符已自动落盘，下方为首尾关键预览，可按需 read_file 查阅）`,
    );
  }
  if (res.versionNotice) {
    lines.push(`VERSION_NOTICE: ${res.versionNotice}`);
  }
  const fallbackLine = describeFallbackResult(res);
  if (fallbackLine) {
    lines.push(fallbackLine);
  }
  if (res.warning) {
    let warningText = String(res.warning);
    if (turnChangesClassified && revertedFiles.length > 0) {
      warningText = warningText
        .split(' | ')
        .filter((part) => !part.startsWith('REVERTED:'))
        .join(' | ');
    }
    if (warningText) lines.push(`WARNING: ${warningText}`);
  }
  if (res.error) {
    lines.push(`ERROR: ${res.error}`);
  }

  const resumeWaitHint = mode === 'wait' ? '重跑 wait.mjs 继续等待' : '继续等待（wait.mjs / dsh_status）';

  if (res.status === 'RUNNING') {
    if (waitScriptPath) lines.push(`WAIT_SCRIPT: ${waitScriptPath}`);
    if (res.streamingActive) {
      lines.push(`STREAM: 流式输出活跃中（最近 ${res.lastStreamAgoSec ?? '?'}s 前刷新）`);
    }
    if (res.latestTextPreview) {
      lines.push('', '--- 当前阶段输出预览 ---', res.latestTextPreview);
    }
    lines.push(
      '',
      isHeadless
        ? '【下一步提示】任务已在无界面 SDK（sdk-preset）后台运行并开启本机状态端点。请直接通过后台命令运行 node "<WAIT_SCRIPT>" "<SESSION_ID>"（Codex 加 --codex）静默等待完成通知，等待期间主模型无需轮询 dsh_status；如需中止并释放单写者租约请调用 dsh_cancel(sessionId)。'
        : '【下一步提示】任务已在 DSH 桌面端对应工作区实时启动并后台运行。Codex 可执行 node "<WAIT_SCRIPT>" "<SESSION_ID>" --codex 注册后台通知，收到 CODEX_WAIT: STARTED 或 ACTIVE 后结束本轮，通知到达后用 dsh_status 收取结果。其他宿主可用普通 wait.mjs 或 dsh_status 等待；如需中止请调用 dsh_cancel(sessionId)。',
    );
    return lines.join('\n');
  }

  if (res.status === 'WAITING_INPUT') {
    if (res.latestTextPreview) {
      lines.push('', '--- 等待确认前的最新输出预览 ---', res.latestTextPreview);
    }
    const waitingHint =
      res.questionRequest?.kind === 'approval'
        ? '【下一步提示】此为无界面权限审批请求，严禁主模型自行代批！请原样向用户说明工具名称与原因，获得用户明确指示后，调用 dsh_answer(sessionId, sourceConversationId, requestId, answers=[{id:"approval", selected:["允许本次（allowed-once）"|"拒绝（rejected）"|"取消（cancelled）"]}]) 回传决定，随后重跑 wait.mjs --after-input "<INPUT_ID>" 继续等待。'
        : res.questionRequest
          ? '【下一步提示】按原任务授权判断，能确定的普通问题直接用 dsh_answer 回答，需用户决定时在编排端询问。不要调用 dsh_resume。作答后继续等待原会话。'
          : '【下一步提示】请提醒用户在 DSH 桌面处理，不要代批。继续监听原会话，避免重复通知同一交互。';
    lines.push('', waitingHint);
    return lines.join('\n');
  }

  if (res.status === 'STALLED') {
    if (res.latestTextPreview) {
      lines.push('', '--- 卡顿前的最新输出预览 ---', res.latestTextPreview);
    }
    const hasPendingInput = Array.isArray(res.pendingInputs) && res.pendingInputs.length > 0;
    const stallHint = hasPendingInput
      ? `【下一步提示】检测到桌面端存在待确认弹窗（${res.blockReason || '权限审批或用户提问'}），已超过空闲阈值未推进，未强杀会话。请前往 DSH 桌面端对应工作区处理该弹窗；解除阻塞后可${resumeWaitHint}，若需中止并释放同目录写锁请调用 dsh_cancel(sessionId)。`
      : `【下一步提示】该 DSH 会话（含全部子代理与后台任务）已超过空闲阈值且无流式输出或新事件推进（可能命令卡住或模型响应异常），未强杀会话。请前往 DSH 桌面端对应工作区查看；若解除阻塞后可${resumeWaitHint}，若需中止并释放同目录写锁请调用 dsh_cancel(sessionId)。`;
    lines.push('', stallHint);
    return lines.join('\n');
  }

  if (res.status === 'TIMEOUT') {
    if (res.latestTextPreview) {
      lines.push('', '--- 截至超时时的输出预览 ---', res.latestTextPreview);
    }
    lines.push(
      '',
      '【下一步提示】本次同步等待已超时，但该会话仍在 DSH 桌面端继续运行。可稍后调用 dsh_status(sessionId, waitMs=15000) 收取最终结果，或直接前往 DSH 桌面端对应工作区查看实时进度。',
    );
    return lines.join('\n');
  }

  lines.push(
    '',
    '--- 执行器汇报 ---',
    res.summary || '（未能提取到助手正文摘要，请查看上方 WARNING/VERSION_NOTICE 或前往 DSH 桌面端对应会话核查）',
  );
  if (turnChangesClassified) {
    lines.push('', '--- 本轮变更 ---');
    if (turnChangeFiles.length > 0) {
      for (const file of turnChangeFiles) {
        const attr =
          file?.attribution === 'uncertain'
            ? ' [归属不确定：同目录存在并发写任务]'
            : file?.attribution === 'possible-external'
              ? ' [可能为外部并发修改]'
              : '';
        lines.push(`- ${file?.category || 'changed'}: ${file?.path || '?'}${attr}`);
      }
    } else if (!(Number(turnChanges.preexistingCount) > 0)) {
      lines.push('（本轮无变更文件）');
    }
    if (revertedFiles.length > 0) {
      const preview =
        revertedFiles.slice(0, 6).map((file) => file.path).join(', ') +
        (revertedFiles.length > 6 ? ` 等 ${revertedFiles.length} 个` : '');
      lines.push(`WARNING: reverted：基线已有改动在本轮结束后变干净（可能被回滚/丢弃）: ${preview}`);
    }
    const preexistingCount = Number(turnChanges.preexistingCount) || 0;
    if (preexistingCount > 0) {
      lines.push(`工作区已有未提交改动 ${preexistingCount} 个（本轮未触碰，已省略）`);
    }
    if (turnChanges.baselineWarning && !String(res.warning || '').includes(turnChanges.baselineWarning)) {
      lines.push(`WARNING: ${turnChanges.baselineWarning}`);
    }
    if (res.diffStat) {
      lines.push('', '--- 本轮变更统计 ---', res.diffStat);
    }
  } else {
    if (turnChanges?.baselineWarning && !String(res.warning || '').includes(turnChanges.baselineWarning)) {
      lines.push(`WARNING: ${turnChanges.baselineWarning}`);
    }
    if (res.diffStat) {
      lines.push('', '--- 工作区变更摘要（未区分本轮） ---', res.diffStat);
    }
  }
  if (res.status === 'NEED_INPUT') {
    lines.push(
      '',
      '【下一步提示】执行器遇到待确认问题并已暂停，请直接回答或向用户确认后调用 dsh_resume(sessionId, message) 原地续聊。',
    );
  }
  return lines.join('\n');
}
