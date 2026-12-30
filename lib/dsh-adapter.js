/**
 * DSH 宿主适配层
 *
 * 作用：集中封装所有对 DSH 桌面端原生 Cordis 服务、版本探测、事件流读取、
 * 子代理/Job/待审批探测、已配置 MCP 及已安装 Skill 发现的适配逻辑。
 * 宿主升级造成内部接口变动时仅需维护本模块，避免散落到业务与路由层。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DSH_HOME_PATH } from './dsh-home.js';

/** 实机基线仅供诊断，保留旧版客户端读取的 testedMaxVersion 字段 */
export const TESTED_DSH_BASELINE = '0.2.2-rc.5';
export const MIN_DSH_VERSION = '0.3.0-rc.1';

/**
 * DSH 内置 Agent 预设的中文展示名（与 DSH 客户端 i18n 一致）。
 * 预设声明本身不含 name，读取失败时也用此表兜底，保证设置页下拉框始终有完整五项。
 */
export const BUILTIN_AGENT_PRESETS = Object.freeze({
  standard: {
    name: '标准模式',
    description: '处理代码、文件和资料，适合大多数任务。Agent 会按需使用检索、编辑和终端等工具。',
    order: 1,
  },
  chat: {
    name: '聊天模式',
    description: '接近 DeepSeek 网页端的对话体验。按需使用网页搜索和读取链接，不读写本地文件或执行命令。',
    order: 2,
  },
  ptc: {
    name: 'PTC 模式',
    description: '包含标准模式的所有能力，更适合批量调用工具，并对结果进行筛选、整理、去重、统计或汇总的任务。',
    order: 3,
  },
  minimal: {
    name: '极简模式',
    description: 'Agent 使用终端和图片读取工具，并支持上下文压缩，适合测试和对比其基础表现。',
    order: 4,
  },
  cordis: {
    name: '创造模式',
    description: '在标准模式能力之上增加运行时检查，用于创建插件与为新任务组合专属预设。',
    order: 5,
  },
});

/** Skill 简介最大单行字符数，控制 dsh_status 上下文开销 */
const MAX_SKILL_DESCRIPTION_CHARS = 120;

/** 技能来源展示排序优先级（越靠前越优先保留与展示） */
const SKILL_SOURCE_ORDER = Object.freeze({
  'project-dsh': 1,
  'project-agents': 2,
  'user-dsh': 3,
  'user-agents': 4,
  custom: 5,
  runtime: 6,
  bundled: 7,
});

/** 缓存本进程探测到的 DSH 版本信息（同一进程生命周期内不会变化） */
let cachedVersionInfo = null;

/**
 * 安全读取 DSH 服务：上下文代理对未声明的服务属性会抛异常，统一兜住保证降级可用。
 */
export function safeServiceGet(scope, serviceName) {
  try {
    return scope?.get?.(serviceName) ?? null;
  } catch {
    return null;
  }
}

/**
 * 订阅 DSH 宿主进程内的 LLM 流式输出增量事件，仅用于保活判定。
 * 不读取或缓存 frame.chunk 文本；旧版宿主或注册异常时返回不可用句柄而非抛出。
 */
export function subscribeAssistantStream(ctx, handler) {
  if (typeof ctx?.on !== 'function') {
    return { available: false, dispose: () => {}, reason: '当前 DSH 宿主未提供上下文事件订阅接口' };
  }
  try {
    const listener = (payload) => {
      try {
        handler?.(payload);
      } catch {
        // 监听回调异常不影响宿主事件派发
      }
    };
    const dispose = ctx.on('agent/assistant-stream', listener, { global: true });
    if (typeof dispose !== 'function') {
      return { available: false, dispose: () => {}, reason: 'DSH 流式事件订阅未返回释放句柄' };
    }
    return {
      available: true,
      dispose: () => {
        try {
          dispose();
        } catch {
          // 忽略释放异常
        }
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { available: false, dispose: () => {}, reason: `订阅 DSH 流式事件失败：${msg}` };
  }
}

/** 解析 SemVer（支持 pre-release，如 0.2.2-rc.5） */
export function parseSemver(ver) {
  if (typeof ver !== 'string') return null;
  const m = ver.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] ? m[4].split('.').map((p) => (/^\d+$/.test(p) ? Number(p) : p)) : null,
  };
}

/**
 * 比较两个 SemVer 字符串：返回 1（a > b）、0（相等）、-1（a < b），无法解析返回 null。
 */
export function compareSemver(aStr, bStr) {
  const a = parseSemver(aStr);
  const b = parseSemver(bStr);
  if (!a || !b) return null;
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }
  if (!a.pre && !b.pre) return 0;
  if (!a.pre && b.pre) return 1;
  if (a.pre && !b.pre) return -1;
  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i++) {
    if (i >= a.pre.length) return -1;
    if (i >= b.pre.length) return 1;
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x > y ? 1 : -1;
    if (typeof x === 'number') return -1;
    if (typeof y === 'number') return 1;
    return String(x) > String(y) ? 1 : -1;
  }
  return 0;
}

/** 探测本机运行的 DSH 宿主版本并生成最低版本告警 */
export function getDshVersionStatus() {
  if (cachedVersionInfo) return cachedVersionInfo;

  let detected = null;
  const candidates = [];
  if (typeof process.resourcesPath === 'string' && process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'app.asar', 'package.json'));
    candidates.push(path.join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'));
    candidates.push(path.join(process.resourcesPath, 'app', 'package.json'));
    candidates.push(path.join(process.resourcesPath, 'app', 'dsh', 'package.json'));
  }
  if (typeof process.execPath === 'string' && process.execPath) {
    const execDir = path.dirname(process.execPath);
    if (process.platform === 'darwin') {
      const resourcesDir = path.join(execDir, '..', 'Resources');
      candidates.push(path.join(resourcesDir, 'app.asar', 'package.json'));
      candidates.push(path.join(resourcesDir, 'app.asar', 'dsh', 'package.json'));
    } else {
      candidates.push(path.join(execDir, 'resources', 'app.asar', 'package.json'));
      candidates.push(path.join(execDir, 'resources', 'app.asar', 'dsh', 'package.json'));
    }
  }
  for (const pkgPath of candidates) {
    try {
      if (fs.existsSync(pkgPath)) {
        const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        if (typeof raw?.version === 'string' && raw.version.trim()) {
          detected = raw.version.trim();
          break;
        }
      }
    } catch {
      // 忽略单路径读取失败，继续尝试下一候选
    }
  }

  if (!detected) {
    try {
      const req = createRequire(import.meta.url);
      const basePkg = req('@deepseek-ai/dsh-base/package.json');
      if (typeof basePkg?.version === 'string' && basePkg.version.trim()) {
        detected = basePkg.version.trim();
      }
    } catch {
      // 忽略解析失败
    }
  }

  const versionNotice =
    compareSemver(detected, MIN_DSH_VERSION) === -1
      ? `当前 DSH ${detected} 低于插件要求的最低版本 ${MIN_DSH_VERSION}，请升级 DSH。`
      : null;

  cachedVersionInfo = {
    dshVersion: detected,
    minVersion: MIN_DSH_VERSION,
    testedMaxVersion: TESTED_DSH_BASELINE,
    versionNotice,
  };
  return cachedVersionInfo;
}

/** 归一化 DSH turn/end 原因类型，兼容下划线与连字符两种写法 */
function normalizeTurnEndKind(endReason) {
  if (!endReason || typeof endReason !== 'object' || typeof endReason.kind !== 'string') return '';
  return endReason.kind.trim().toLowerCase().replace(/_/gu, '-');
}

/** 将 turn/end 的中止原因转为可读中文，供取消类结束原因说明使用 */
function describeTurnEndCancelCause(cause) {
  if (!cause || typeof cause !== 'object') return '未知取消原因';
  switch (cause.kind) {
    case 'user':
      return '用户取消';
    case 'parent':
      return '父代理取消';
    case 'hook':
      return typeof cause.reason === 'string' && cause.reason.trim() ? `钩子取消：${cause.reason.trim()}` : '钩子取消';
    case 'disposed':
      return 'Agent 已释放';
    case 'legacy':
      return '旧版取消原因';
    default:
      return '未知取消原因';
  }
}

/**
 * 将 DSH turn/end 的异常结束原因转为清晰中文说明。
 * error 由调用方从 endReason.error 读取具体错误信息，这里返回 null 避免重复。
 */
export function describeTurnEndReason(endReason) {
  const kind = normalizeTurnEndKind(endReason);
  switch (kind) {
    case 'aborted':
    case 'cancelled':
      return `轮次已取消（${describeTurnEndCancelCause(endReason?.reason)}；DSH turn/end: ${kind}）`;
    case 'blocked':
      return '轮次被阻塞而未执行（可能由工作区停止/归档或未归档门禁触发；DSH turn/end: blocked）';
    case 'interrupted':
      return '轮次异常中断（可能由崩溃恢复或宿主中断补记；DSH turn/end: interrupted）';
    case 'forked':
      return '轮次在会话分叉边界被关闭，结果可能未完整结束（DSH turn/end: forked）';
    case 'max-tokens':
      return '输出达到模型 token 上限，结果可能不完整（DSH turn/end: max-tokens）';
    default:
      return null;
  }
}

/**
 * 读取会话当前标题与最近事件时间。
 * DSH 会话标题存放在事件日志的 `session/title` 事件里，必须折叠事件日志才能拿到最新标题。
 * @returns {{title: string|null, lastActiveAt: number|null}}
 */
export function readSessionTitle(session) {
  const result = { title: null, lastActiveAt: null };
  try {
    const events =
      typeof session?.snapshotEvents === 'function'
        ? session.snapshotEvents()
        : Array.isArray(session?.events)
          ? session.events
          : [];
    const last = events[events.length - 1];
    if (typeof last?.time === 'number' && Number.isFinite(last.time)) result.lastActiveAt = last.time;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev?.type === 'session/title' && typeof ev.data?.title === 'string' && ev.data.title.trim()) {
        result.title = ev.data.title.trim();
        break;
      }
    }
  } catch {
    // 事件读取失败时按无标题处理，由调用方降级
  }
  return result;
}

/**
 * 从会话事件流中提取指定序号之后的最终助手文本、工具调用概览与结束原因。
 * 读取失败或完成后无文本时显式返回 extractWarning 并记录 logger.warn。
 */
export function extractTurnResult(session, sinceSeq, logger, isFinished = true) {
  let events = [];
  let extractWarning = null;

  try {
    if (!session) {
      throw new Error('session 对象缺失');
    }
    if (typeof session.snapshotEvents === 'function') {
      events = session.snapshotEvents(sinceSeq);
    } else if (Array.isArray(session.events)) {
      events = session.events.filter((e) => (e?.seq ?? 0) >= sinceSeq);
    } else {
      throw new Error('session 既无 snapshotEvents() 也无 events 数组（DSH 内部会话接口可能已变更）');
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    extractWarning = `读取 DSH 会话事件失败: ${msg}`;
    logger?.warn?.(`[dsh-live-bridge] ${extractWarning}`);
    events = [];
  }

  const assistantTexts = [];
  const toolNames = [];
  let endReason = null;

  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    if (ev.type === 'tool/call') {
      const toolName = ev.data?.name || ev.data?.toolName || ev.name || 'tool';
      toolNames.push(String(toolName));
    } else if (ev.type === 'assistant/message') {
      const content = ev.data?.message?.content ?? ev.data?.content ?? ev.content;
      const texts = [];
      if (typeof content === 'string') {
        texts.push(content);
      } else if (Array.isArray(content)) {
        for (const part of content) {
          if (!part) continue;
          // 跳过思维链 reasoning/thinking，仅保留面向调用方的正文回复
          if (part.type === 'text' || part.type === 'output_text') {
            if (typeof part.text === 'string' && part.text.trim()) {
              texts.push(part.text);
            }
          }
        }
      }
      if (texts.length > 0) {
        assistantTexts.push(texts.join('\n'));
      }
    } else if (ev.type === 'turn/end') {
      endReason = ev.data?.reason ?? null;
    }
  }

  let summary = assistantTexts.length > 0 ? assistantTexts[assistantTexts.length - 1].trim() : '';
  if (!summary && assistantTexts.length > 0) {
    summary = assistantTexts.join('\n\n').trim();
  }

  const endKind = normalizeTurnEndKind(endReason);
  const suppressSummaryWarning = [
    'error',
    'aborted',
    'cancelled',
    'blocked',
    'interrupted',
    'forked',
    'max-tokens',
  ].includes(endKind);
  if (isFinished && !summary && !extractWarning && !suppressSummaryWarning) {
    extractWarning =
      `本轮执行已结束（共扫描 ${events.length} 条事件、${toolNames.length} 次工具调用），` +
      `但未能提取到助手正文摘要。请直接在 DSH 桌面端打开对应会话查看完整输出，并检查 DSH 版本是否已升级。`;
    logger?.warn?.(`[dsh-live-bridge] ${extractWarning}`);
  }

  const toolCounts = {};
  for (const t of toolNames) {
    toolCounts[t] = (toolCounts[t] || 0) + 1;
  }

  return { summary, toolCounts, toolCallTotal: toolNames.length, endReason, extractWarning };
}

/** 本机可解析目标文件路径的结构化编辑工具 */
const EDIT_TOOL_NAMES = new Set([
  'write',
  'edit',
  'apply_patch',
  'patch',
  'str_replace_editor',
  'write_file',
  'edit_file',
  'create_file',
  'delete_file',
  'move_file',
]);

/** 无法枚举全部目标文件的工具：出现时跳过外部修改归因，避免硬猜 */
const OPAQUE_TARGET_TOOL_NAMES = new Set([
  'run_code',
  'cua_run_code',
  'execute_code',
  'bash',
  'pwsh',
  'terminal',
  'shell',
  'exec',
  'subagent',
  'workflow',
  'agent',
  'agent_team',
  'jobs',
]);

function normalizeToolEventName(value) {
  const text = String(value || '').trim().toLowerCase();
  return text.includes('.') ? text.slice(text.lastIndexOf('.') + 1) : text;
}

function parseToolArguments(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string' || !raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function collectPatchPaths(input, targetSet) {
  if (typeof input !== 'string' || !input) return;
  for (const line of input.split(/\r?\n/u)) {
    const match = line.match(/^\*\*\* (?:Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/u);
    if (match && match[1]) targetSet.add(match[1]);
  }
}

/**
 * 从会话工具调用事件提取本轮结构化编辑目标路径。
 * tool/call 的 data.arguments 为模型原始 JSON 字符串；解析失败或无参数路径时静默跳过。
 * @returns {{paths: Set<string>, hasOpaqueTools: boolean}}
 */
export function extractTurnEditedPaths(session, sinceSeq) {
  const paths = new Set();
  let hasOpaqueTools = false;
  let events = [];
  try {
    if (typeof session?.snapshotEvents === 'function') {
      events = session.snapshotEvents(sinceSeq);
    } else if (Array.isArray(session?.events)) {
      events = session.events.filter((e) => (e?.seq ?? 0) >= sinceSeq);
    }
  } catch {
    return { paths, hasOpaqueTools };
  }
  for (const ev of events) {
    if (!ev || typeof ev !== 'object' || ev.type !== 'tool/call') continue;
    const toolName = normalizeToolEventName(ev.data?.name || ev.data?.toolName || ev.name);
    if (!toolName) continue;
    if (OPAQUE_TARGET_TOOL_NAMES.has(toolName)) {
      hasOpaqueTools = true;
      continue;
    }
    if (!EDIT_TOOL_NAMES.has(toolName)) continue;
    const args = parseToolArguments(ev.data?.arguments ?? ev.data?.args ?? ev.arguments);
    if (toolName === 'apply_patch' || toolName === 'patch') {
      collectPatchPaths(typeof args.input === 'string' ? args.input : args.patch, paths);
      continue;
    }
    if (toolName === 'str_replace_editor') {
      if (args.command === 'view') continue;
      if (typeof args.path === 'string' && args.path.trim()) paths.add(args.path);
      continue;
    }
    const target =
      typeof args.file_path === 'string' && args.file_path.trim()
        ? args.file_path
        : typeof args.path === 'string' && args.path.trim()
          ? args.path
          : null;
    if (target) paths.add(target);
  }
  return { paths, hasOpaqueTools };
}

function readSessionEvents(session, sinceSeq = 0) {
  if (typeof session?.snapshotEvents === 'function') {
    return session.snapshotEvents(sinceSeq);
  }
  if (Array.isArray(session?.events)) {
    return session.events.filter((e) => (e?.seq ?? 0) >= sinceSeq);
  }
  throw new Error('session 既无 snapshotEvents() 也无 events 数组（DSH 内部会话接口可能已变更）');
}

/**
 * 定位最后一轮起始 seq：优先最后一个 turn/start，缺失时回退最后一条 user/message。
 * 用于离线/在线状态只提取最后一轮摘要，避免 sinceSeq=0 把历史工具调用计数混入。
 */
export function findLastTurnStartSeq(session, fallback = 0) {
  try {
    const events = readSessionEvents(session, 0);
    if (!Array.isArray(events)) return fallback;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev?.type === 'turn/start' && Number.isFinite(ev.seq)) return ev.seq;
    }
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev?.type === 'user/message' && Number.isFinite(ev.seq)) return ev.seq;
    }
  } catch {
    // 事件不可读时由调用方按 fallback 降级
  }
  return fallback;
}

/** 提取文本块，明确跳过 reasoning/thinking/tool-call/image/file 等内容 */
function extractMessageText(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) {
    if (
      content &&
      typeof content === 'object' &&
      typeof content.text === 'string' &&
      (content.type === undefined || content.type === 'text' || content.type === 'output_text' || content.type === 'input_text')
    ) {
      return content.text.trim();
    }
    return '';
  }
  const parts = [];
  for (const part of content) {
    if (!part) continue;
    if (typeof part === 'string') {
      if (part.trim()) parts.push(part);
      continue;
    }
    if (typeof part !== 'object') continue;
    if (part.type === 'text' || part.type === 'output_text' || part.type === 'input_text') {
      if (typeof part.text === 'string' && part.text.trim()) parts.push(part.text);
    }
  }
  return parts.join('\n').trim();
}

function readEventMessageText(event, type) {
  const data = event?.data;
  const content =
    type === 'user/message'
      ? data?.content ?? data?.message?.content ?? event?.content
      : data?.message?.content ?? data?.content ?? event?.content;
  return extractMessageText(content);
}

function normalizeHistoryText(text) {
  return String(text || '').replace(/\r\n?/gu, '\n').trim();
}

/**
 * 只读提取会话全部轮次的完整用户提问与助手回复文本。
 * 基于 DSH 会话事件流（兼容有/无压缩事件）：忽略被 surface replace 遮蔽的旧节点与压缩检查点合成消息，
 * 仅保留用户提问与助手最终文本回复、工具调用总数，严格过滤 reasoning 与工具原始参数/输出。
 * @returns {{turns: Array<{index:number,user:string,assistant:string,toolCallTotal:number,endReason:string|null}>, totalTurns:number, text:string, warning?:string}}
 */
export function extractSessionHistory(session) {
  let events;
  try {
    events = readSessionEvents(session, 0);
    if (!Array.isArray(events)) events = [];
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      turns: [],
      totalTurns: 0,
      text: '',
      warning: `读取会话事件失败：${msg}`,
    };
  }
  if (events.length === 0) {
    return {
      turns: [],
      totalTurns: 0,
      text: '',
      warning: '会话事件流为空，无法提取会话对话上下文。',
    };
  }
  const shadowedSeqs = new Set();
  for (const ev of events) {
    if (
      ev?.surfaceOp &&
      typeof ev.surfaceOp === 'object' &&
      ev.surfaceOp.op === 'replace' &&
      Array.isArray(ev.sourceEventSeqs)
    ) {
      for (const seq of ev.sourceEventSeqs) {
        if (Number.isFinite(seq)) shadowedSeqs.add(seq);
      }
    }
  }
  const turns = [];
  let current = null;
  let pendingTurnTime = null;
  const createTurn = (time) => ({
    userTexts: [],
    assistantTexts: [],
    toolCallTotal: 0,
    endReason: null,
    timestamp: Number.isFinite(time) ? time : null,
  });
  const finalizeCurrent = () => {
    if (!current) return;
    const user = normalizeHistoryText(current.userTexts.join('\n'));
    const assistant = current.assistantTexts.length
      ? normalizeHistoryText(current.assistantTexts[current.assistantTexts.length - 1])
      : '';
    if (user || assistant) {
      turns.push({
        user,
        assistant,
        toolCallTotal: current.toolCallTotal,
        endReason: current.endReason,
      });
    }
    current = null;
  };
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    if (Number.isFinite(ev.seq) && shadowedSeqs.has(ev.seq)) continue;
    if (ev.type === 'turn/start') {
      pendingTurnTime = Number.isFinite(ev.time) ? ev.time : null;
      continue;
    }
    if (ev.type === 'user/message') {
      if (ev.surfaceOp && typeof ev.surfaceOp === 'object' && ev.surfaceOp.op === 'replace') continue;
      const data = ev.data;
      const source = data?.source ?? data?.message?.source ?? ev.source;
      const sourceKind =
        source && typeof source === 'object' && typeof source.kind === 'string' ? source.kind : null;
      if (sourceKind && sourceKind !== 'user') continue;
      const text = readEventMessageText(ev, 'user/message');
      if (!text) continue;
      if (
        current &&
        current.userTexts.length > 0 &&
        (current.assistantTexts.length > 0 || current.toolCallTotal > 0)
      ) {
        finalizeCurrent();
      }
      if (!current) current = createTurn(pendingTurnTime ?? ev.time);
      current.userTexts.push(text);
      pendingTurnTime = null;
      continue;
    }
    if (ev.type === 'assistant/message') {
      if (!current) current = createTurn(pendingTurnTime ?? ev.time);
      const text = readEventMessageText(ev, 'assistant/message');
      if (text) current.assistantTexts.push(text);
      continue;
    }
    if (ev.type === 'tool/call') {
      if (!current) current = createTurn(ev.time);
      current.toolCallTotal += 1;
      continue;
    }
    if (ev.type === 'turn/end') {
      if (current) {
        const reason = ev.data?.reason;
        current.endReason =
          typeof reason === 'string'
            ? reason
            : reason && typeof reason === 'object' && typeof reason.kind === 'string'
              ? reason.kind
              : null;
        finalizeCurrent();
      }
      pendingTurnTime = null;
    }
  }
  finalizeCurrent();
  if (turns.length === 0) {
    return {
      turns: [],
      totalTurns: 0,
      text: '',
      warning: '未在会话事件中找到用户/助手对话内容。',
    };
  }
  const formattedTurns = turns.map((turn, position) => {
    const toolLabel = `（工具 ${turn.toolCallTotal} 次）`;
    return {
      index: position + 1,
      user: turn.user,
      assistant: turn.assistant,
      toolCallTotal: turn.toolCallTotal,
      endReason: turn.endReason || null,
      toolLabel,
    };
  });
  const text = formattedTurns
    .map((turn) => {
      const sections = [];
      if (turn.user) sections.push(`**用户**：\n${turn.user}`);
      if (turn.assistant) {
        sections.push(`**助手**${turn.toolLabel}：\n${turn.assistant}`);
      } else if (turn.toolCallTotal > 0) {
        sections.push(`**助手**${turn.toolLabel}：\n（无文本回复）`);
      }
      return `### 第 ${turn.index} 轮\n${sections.join('\n\n')}`;
    })
    .join('\n\n');
  const publicTurns = formattedTurns.map(({ toolLabel, ...turn }) => turn);
  return { turns: publicTurns, totalTurns: publicTurns.length, text };
}


/** 列出 DSH 内存中所有在世 Agent（兼容新版 list() 与旧版 values()） */
export function listLiveAgents(ctx) {
  const agents = ctx?.agents;
  if (!agents) return [];
  try {
    if (typeof agents.list === 'function') {
      const rows = agents.list();
      return Array.isArray(rows) ? rows : [...rows];
    }
    if (typeof agents.values === 'function') return [...agents.values()];
  } catch {
    // 忽略服务读取异常
  }
  return [];
}

/** 沿 session.header.parentSession 向上追溯，判断某个 Agent 是否属于指定根会话的子代理后代 */
export function hasSubagentAncestor(ctx, agent, rootSessionId) {
  let header = agent?.session?.header;
  if (!header || header.origin !== 'subagent') return false;
  const selfId = agent.id || header.id || agent.session?.id;
  const visited = new Set(selfId ? [selfId] : []);
  while (header?.origin === 'subagent' && typeof header.parentSession === 'string' && header.parentSession) {
    const parentId = header.parentSession;
    if (parentId === rootSessionId) return true;
    if (visited.has(parentId)) break;
    visited.add(parentId);
    header = ctx?.agents?.get?.(parentId)?.session?.header;
  }
  return false;
}

/** 收集根会话下所有在世子代理（轻量 O(n)，供心跳高频调用，不扫描完整事件日志） */
export function collectSubagentDescendants(ctx, rootSessionId) {
  if (!ctx || !rootSessionId) return [];
  const results = [];
  for (const agent of listLiveAgents(ctx)) {
    const sid = agent?.id || agent?.session?.header?.id || agent?.session?.id;
    if (!sid || sid === rootSessionId) continue;
    if (!hasSubagentAncestor(ctx, agent, rootSessionId)) continue;
    results.push({
      sessionId: sid,
      status: agent.status === 'running' ? 'running' : 'idle',
      seq: Number(agent.session?.seq ?? 0),
      agent,
    });
  }
  return results;
}

/** 从父会话与子会话事件中按需解析子代理的展示名与任务标签 */
export function readSubagentMetaMap(parentSession, descendants) {
  const map = new Map();
  try {
    const events =
      typeof parentSession?.snapshotEvents === 'function'
        ? parentSession.snapshotEvents()
        : Array.isArray(parentSession?.events)
          ? parentSession.events
          : [];
    for (const ev of events) {
      if (ev?.type !== 'subagent/catalog') continue;
      const cid = typeof ev.data?.childId === 'string' ? ev.data.childId : '';
      if (!cid) continue;
      const prev = map.get(cid) || {};
      map.set(cid, {
        name: typeof ev.data?.name === 'string' && ev.data.name.trim() ? ev.data.name.trim() : prev.name || null,
        label: typeof ev.data?.label === 'string' && ev.data.label.trim() ? ev.data.label.trim() : prev.label || null,
      });
    }
  } catch {
    // 忽略父事件解析异常
  }

  for (const child of descendants || []) {
    const existing = map.get(child.sessionId);
    if (existing?.label) continue;
    try {
      const childSession = child.agent?.session;
      const events =
        typeof childSession?.snapshotEvents === 'function'
          ? childSession.snapshotEvents()
          : Array.isArray(childSession?.events)
            ? childSession.events
            : [];
      for (const ev of events) {
        if (ev?.type === 'subagent/descriptor' && typeof ev.data?.label === 'string' && ev.data.label.trim()) {
          map.set(child.sessionId, {
            name: existing?.name || null,
            label: ev.data.label.trim(),
          });
          break;
        }
      }
    } catch {
      // 忽略子事件解析异常
    }
  }
  return map;
}

/** 收集根会话及全部子代理下运行中的 Job（pwsh/bash 等命令），含输出总字节数用于心跳活跃判定 */
export function collectActiveJobs(ctx, sessionIds) {
  const jobsService = safeServiceGet(ctx, 'jobs');
  if (!jobsService || typeof jobsService.list !== 'function') return [];
  const seen = new Set();
  const active = [];
  for (const sid of sessionIds) {
    if (!sid) continue;
    let list = [];
    try {
      const raw = jobsService.list(sid);
      list = Array.isArray(raw) ? raw : [];
    } catch {
      continue;
    }
    for (const job of list) {
      if (!job || !job.id || seen.has(job.id)) continue;
      if (job.owner !== sid) continue;
      if (job.status !== 'running' && job.status !== 'stopping') continue;
      seen.add(job.id);
      active.push({
        id: String(job.id),
        owner: sid,
        kind: typeof job.kind === 'string' && job.kind ? job.kind : 'job',
        label: typeof job.label === 'string' ? job.label.replace(/\s+/g, ' ').trim().slice(0, 140) : '',
        status: job.status,
        startedAt: Number.isFinite(job.startedAt) ? job.startedAt : null,
        outputTotal: Number.isFinite(job.output?.total) ? job.output.total : 0,
      });
    }
  }
  return active;
}

/** 探测桌面端当前挂起的权限审批弹窗 / ask_user 提问（覆盖父会话与全部子代理） */
export function collectPendingInputs(ctx, rootSessionId, sessionIds, subagentMetaMap = null) {
  const gateway = safeServiceGet(ctx, 'typertGateway');
  if (!gateway || typeof gateway.getPendingRemoteEvents !== 'function') return [];
  let rawEvents = [];
  try {
    const list = gateway.getPendingRemoteEvents();
    rawEvents = Array.isArray(list) ? list : [...(list || [])];
  } catch {
    return [];
  }
  const idSet = new Set(sessionIds.filter(Boolean));
  const seen = new Set();
  const pending = [];
  for (const item of rawEvents) {
    const sid = item?.agentId != null ? String(item.agentId) : '';
    if (!sid || !idSet.has(sid)) continue;
    const evName = typeof item.event === 'string' ? item.event : '';
    const kind =
      evName === 'approval/request'
        ? 'approval'
        : evName === 'user-questions/request'
          ? 'question'
          : 'other';
    const dedupeKey = `${sid}:${kind}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    const meta = subagentMetaMap?.get(sid);
    pending.push({
      sessionId: sid,
      kind,
      event: evName || null,
      isSubagent: sid !== rootSessionId,
      ...(meta?.name ? { name: meta.name } : {}),
      ...(meta?.label ? { label: meta.label } : {}),
    });
  }
  return pending;
}

/**
 * 解析单份 DSH cordis.patch.yml 中挂载的 @deepseek-ai/dsh-mcp-client 服务名与传输方式。
 * 仅提取非敏感元信息（serverName / transport / disabled），绝不读取或暴露 token / headers / env。
 */
export function parseMcpServersFromPatchYaml(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return [];
  const entries = [];
  const lines = rawText.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const jsonCandidate = trimmed.replace(/^-\s*/, '');
    if (jsonCandidate.startsWith('{') && jsonCandidate.endsWith('}') && jsonCandidate.includes('dsh-mcp-client')) {
      try {
        const obj = JSON.parse(jsonCandidate);
        if (obj?.name === '@deepseek-ai/dsh-mcp-client' && obj?.disabled !== true) {
          const serverName = typeof obj?.config?.serverName === 'string' ? obj.config.serverName.trim() : '';
          const transport = typeof obj?.config?.transport === 'string' ? obj.config.transport.trim() : '';
          if (serverName) {
            entries.push({ id: obj.id || null, name: serverName, transport: transport || 'unknown', disabled: false });
          }
        }
      } catch {
        // 忽略非标准 JSON 行，交由多行扫描兜底
      }
    }
  }

  let current = null;
  const flushCurrent = () => {
    if (!current) return;
    if (current.isMcpClient && current.serverName) {
      entries.push({
        id: current.id,
        name: current.serverName,
        transport: current.transport || 'unknown',
        disabled: current.disabled === true,
      });
    } else if (current.id && current.disabled === true) {
      entries.push({ id: current.id, name: null, transport: null, disabled: true });
    }
    current = null;
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+#.*$/, '');
    if (!line.trim()) continue;
    if (/^\s*-\s+(?:id|name)\s*:/i.test(line)) {
      flushCurrent();
      current = { id: null, isMcpClient: false, serverName: null, transport: null, disabled: false };
    }
    if (!current) continue;
    const idMatch = line.match(/^\s*(?:-\s*)?id\s*:\s*["']?([^"'\s]+)["']?/i);
    if (idMatch) current.id = idMatch[1].trim();
    if (/^\s*(?:-\s*)?name\s*:\s*["']?@deepseek-ai\/dsh-mcp-client["']?/i.test(line)) {
      current.isMcpClient = true;
    }
    const serverMatch = line.match(/^\s*serverName\s*:\s*["']?([^"'\s]+)["']?/i);
    if (serverMatch) current.serverName = serverMatch[1].trim();
    const transportMatch = line.match(/^\s*transport\s*:\s*["']?([^"'\s]+)["']?/i);
    if (transportMatch) current.transport = transportMatch[1].trim();
    if (/^\s*disabled\s*:\s*true\b/i.test(line)) {
      current.disabled = true;
    }
  }
  flushCurrent();
  return entries;
}

/**
 * 发现本机 DSH 桌面端已配置/已挂载的 MCP 服务清单（仅返回名称、传输方式与来源，不含任何凭据）。
 */
export function discoverConfiguredMcpServers(ctx) {
  const byName = new Map();
  const disabledIds = new Set();
  const patchPaths = [
    path.join(DSH_HOME_PATH, 'cordis.patch.yml'),
    path.join(DSH_HOME_PATH, 'profiles', 'desktop', 'cordis.patch.yml'),
  ];

  const allEntries = [];
  for (const p of patchPaths) {
    try {
      if (fs.existsSync(p)) {
        const raw = fs.readFileSync(p, 'utf8');
        allEntries.push(...parseMcpServersFromPatchYaml(raw));
      }
    } catch {
      // 忽略单份配置文件读取异常，不影响主流程
    }
  }

  for (const item of allEntries) {
    if (item.disabled && item.id) disabledIds.add(item.id);
  }
  for (const item of allEntries) {
    if (item.disabled || !item.name) continue;
    if (item.id && disabledIds.has(item.id)) continue;
    byName.set(item.name, {
      name: item.name,
      transport: item.transport || 'unknown',
      source: 'config',
    });
  }

  // 0.3.0+/0.4.0 由 mcpManager 统一托管连接器与导入的 MCP（含按需加载），仅读取非敏感元信息
  try {
    const mcpManager = safeServiceGet(ctx, 'mcpManager');
    if (typeof mcpManager?.list === 'function') {
      const managedList = mcpManager.list();
      if (Array.isArray(managedList)) {
        for (const item of managedList) {
          const name = typeof item?.name === 'string' ? item.name.trim() : '';
          if (!name) continue;
          if (item?.configured === false) continue;
          if (item?.status?.state === 'disabled') continue;
          const existing = byName.get(name);
          const source = existing
            ? existing.source.split('+').includes('manager')
              ? existing.source
              : `${existing.source}+manager`
            : 'manager';
          byName.set(name, {
            name,
            transport: existing?.transport && existing.transport !== 'unknown' ? existing.transport : 'managed',
            source,
          });
        }
      }
    }
  } catch {
    // 新版管理器读取异常时静默保留配置清单
  }

  try {
    const toolService = ctx?.get?.('tools') ?? ctx?.tools;
    const rawList =
      typeof toolService?.list === 'function'
        ? toolService.list()
        : Array.isArray(toolService?.entries)
          ? toolService.entries
          : [];
    if (Array.isArray(rawList)) {
      for (const tool of rawList) {
        const tName = typeof tool === 'string' ? tool : tool?.name || tool?.id || '';
        const m = String(tName).match(/^mcp__([^_]+(?:-[^_]+)*)__/);
        if (m && m[1]) {
          const existing = byName.get(m[1]);
          const source = existing
            ? existing.source.split('+').includes('runtime')
              ? existing.source
              : `${existing.source}+runtime`
            : 'runtime';
          byName.set(m[1], {
            name: m[1],
            transport: existing?.transport || 'runtime',
            source,
          });
        }
      }
    }
  } catch {
    // 运行时结构探测失败静默回退配置清单
  }

  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** 规范化单行技能简介并按上限安全截断 */
export function normalizeSkillDescription(raw, maxChars = MAX_SKILL_DESCRIPTION_CHARS) {
  if (typeof raw !== 'string') return '';
  const singleLine = raw.replace(/\s+/gu, ' ').trim();
  if (!singleLine) return '';
  if (singleLine.length <= maxChars) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

/** 去掉 YAML 标量首尾成对引号并还原常见转义 */
function unquoteYamlScalar(raw) {
  const s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, ' ').replace(/\\\\/g, '\\');
  }
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
    return s.slice(1, -1).replace(/''/g, "'");
  }
  return s;
}

/**
 * 轻量解析 SKILL.md 顶部的 YAML frontmatter，仅提取 name / description / whenToUse 与调用开关。
 * 无 frontmatter 时退回首个非标题正文行作为简介兜底。
 */
export function parseSkillFrontmatter(rawText) {
  const text = typeof rawText === 'string' ? rawText.replace(/^\uFEFF/u, '') : '';
  if (!text.trim()) return { name: '', description: '', whenToUse: '', modelInvocable: true, userInvocable: true };

  let name = '';
  let description = '';
  let whenToUse = '';
  let modelInvocable = true;
  let userInvocable = true;
  let bodyStart = 0;

  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fmMatch) {
    const fmBody = fmMatch[1];
    bodyStart = fmMatch[0].length;
    const lines = fmBody.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
      if (!kv) continue;
      const key = kv[1].trim();
      let value = kv[2].trim();
      // 支持 YAML 块标量（> / >- / | / |-）
      if (/^[>|][+-]?$/.test(value)) {
        const blockLines = [];
        while (i + 1 < lines.length && (/^\s+/.test(lines[i + 1]) || !lines[i + 1].trim())) {
          i += 1;
          blockLines.push(lines[i].trim());
        }
        value = blockLines.filter(Boolean).join(' ');
      } else {
        value = unquoteYamlScalar(value);
      }
      if (key === 'name' && !name) name = value.trim();
      else if (key === 'description' && !description) description = value;
      else if ((key === 'whenToUse' || key === 'when_to_use') && !whenToUse) whenToUse = value;
      else if (key === 'disable-model-invocation' || key === 'disableModelInvocation') {
        if (/^true$/i.test(value)) modelInvocable = false;
      } else if (key === 'user-invocable' || key === 'userInvocable') {
        if (/^false$/i.test(value)) userInvocable = false;
      }
    }
  }

  if (!description) {
    const bodyLines = text.slice(bodyStart).split(/\r?\n/);
    for (const rawLine of bodyLines) {
      const t = rawLine.trim();
      if (!t || t.startsWith('#') || t.startsWith('---') || t.startsWith('>')) continue;
      description = t;
      break;
    }
  }

  return {
    name,
    description: normalizeSkillDescription(description),
    whenToUse: normalizeSkillDescription(whenToUse),
    modelInvocable,
    userInvocable,
  };
}

/** 向上寻找包含 .git 的仓库根目录（用于发现项目级技能目录） */
function findGitRootDir(startCwd) {
  if (typeof startCwd !== 'string' || !startCwd.trim()) return null;
  let current = path.resolve(startCwd.trim());
  for (let depth = 0; depth < 16; depth++) {
    try {
      if (fs.existsSync(path.join(current, '.git'))) return current;
    } catch {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

/** 扫描单个技能根目录，收集一级子目录（兼容符号链接/Junction）下的 SKILL.md 元信息 */
function scanFilesystemSkillRoot(rootDir, source, { skipSystem = false } = {}) {
  const results = [];
  let entries = [];
  try {
    if (!fs.existsSync(rootDir)) return results;
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return results;
  }
  for (const entry of entries) {
    if (!entry?.name || entry.name.startsWith('.')) {
      if (skipSystem || entry?.name === '.system' || entry?.name?.startsWith('.')) continue;
    }
    if (skipSystem && entry.name === '.system') continue;
    const entryDir = path.join(rootDir, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir) {
      try {
        isDir = fs.statSync(entryDir).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    const skillFile = path.join(entryDir, 'SKILL.md');
    try {
      if (!fs.existsSync(skillFile) || !fs.statSync(skillFile).isFile()) continue;
      // 限制单次读取前 16KB 足够覆盖 frontmatter 与首段，避免大文件拖慢 /health
      const fd = fs.openSync(skillFile, 'r');
      let raw = '';
      try {
        const buf = Buffer.alloc(16 * 1024);
        const bytes = fs.readSync(fd, buf, 0, buf.length, 0);
        raw = buf.toString('utf8', 0, bytes);
      } finally {
        fs.closeSync(fd);
      }
      const parsed = parseSkillFrontmatter(raw);
      const skillName = parsed.name || entry.name;
      if (!skillName) continue;
      results.push({
        name: skillName,
        description: parsed.description || parsed.whenToUse || '（无简介）',
        source,
        modelInvocable: parsed.modelInvocable,
        userInvocable: parsed.userInvocable,
      });
    } catch {
      // 单个技能文件异常不影响其余技能扫描
    }
  }
  return results;
}

/** 文件系统兜底扫描：按 DSH 约定的项目级与用户级目录发现已安装 Skill */
export function scanFilesystemSkills(cwd = null) {
  const roots = [];
  const seenDirs = new Set();
  const pushRoot = (dirPath, source, opts = {}) => {
    const resolved = path.resolve(dirPath);
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    roots.push({ dirPath: resolved, source, opts });
  };

  if (typeof cwd === 'string' && cwd.trim()) {
    const resolvedCwd = path.resolve(cwd.trim());
    pushRoot(path.join(resolvedCwd, '.dsh', 'skills'), 'project-dsh');
    pushRoot(path.join(resolvedCwd, '.agents', 'skills'), 'project-agents');
    const gitRoot = findGitRootDir(resolvedCwd);
    if (gitRoot && gitRoot !== resolvedCwd) {
      pushRoot(path.join(gitRoot, '.dsh', 'skills'), 'project-dsh');
      pushRoot(path.join(gitRoot, '.agents', 'skills'), 'project-agents');
    }
  }

  pushRoot(path.join(DSH_HOME_PATH, 'skills'), 'user-dsh', { skipSystem: true });
  pushRoot(path.join(os.homedir(), '.agents', 'skills'), 'user-agents');

  const byName = new Map();
  for (const root of roots) {
    for (const item of scanFilesystemSkillRoot(root.dirPath, root.source, root.opts)) {
      if (!byName.has(item.name)) {
        byName.set(item.name, item);
      }
    }
  }
  return sortSkillRows([...byName.values()]);
}

function sortSkillRows(rows) {
  return rows.sort((a, b) => {
    const rankA = SKILL_SOURCE_ORDER[a.source] ?? 50;
    const rankB = SKILL_SOURCE_ORDER[b.source] ?? 50;
    if (rankA !== rankB) return rankA - rankB;
    return a.name.localeCompare(b.name);
  });
}

/**
 * 发现本机 DSH 已挂载的 Skill 清单（仅返回名称、一句话简介与来源，不加载正文）。
 * 优先走 DSH 原生 `skills` 服务（含指定 preset 的 scope 视角，拿到与执行器完全一致的胜出技能名）；
 * 当旧版 DSH 无该服务或调用异常时自动回退至本地文件系统扫描（~/.dsh/skills、~/.agents/skills 及 cwd 项目级目录）。
 */
export async function discoverInstalledSkills(ctx, { cwd = null, presetId = null } = {}) {
  const effectiveCwd = typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd.trim()) : undefined;
  const skillRegistry = safeServiceGet(ctx, 'skills');

  if (skillRegistry && typeof skillRegistry.list === 'function') {
    const presets = safeServiceGet(ctx, 'agentPresets');
    let lease = null;
    try {
      if (presets && typeof presets.acquireScope === 'function') {
        try {
          lease = await presets.acquireScope(presetId || presets.defaultId || undefined);
        } catch {
          lease = null;
        }
      }
      const listOptions = {
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        ...(lease?.key ? { scope: lease.key } : {}),
      };
      const rawSkills = await skillRegistry.list(listOptions);
      if (Array.isArray(rawSkills) && rawSkills.length > 0) {
        const byName = new Map();
        for (const item of rawSkills) {
          const skillName = typeof item?.name === 'string' ? item.name.trim() : '';
          if (!skillName) continue;
          const modelInvocable = item?.invocation?.modelInvocable !== false;
          const userInvocable = item?.invocation?.userInvocable !== false;
          if (!modelInvocable && !userInvocable) continue;
          const desc =
            normalizeSkillDescription(item?.description) ||
            normalizeSkillDescription(item?.whenToUse) ||
            '（无简介）';
          const source = typeof item?.source === 'string' && item.source.trim() ? item.source.trim() : 'runtime';
          if (!byName.has(skillName)) {
            byName.set(skillName, {
              name: skillName,
              description: desc,
              source,
              modelInvocable,
              userInvocable,
            });
          }
        }
        return sortSkillRows([...byName.values()]);
      }
    } catch {
      // 运行时 skills 服务调用异常时静默回退本地文件系统扫描
    } finally {
      try {
        if (lease && typeof lease[Symbol.asyncDispose] === 'function') {
          await lease[Symbol.asyncDispose]();
        } else if (lease && typeof lease.dispose === 'function') {
          await lease.dispose();
        }
      } catch {
        // 忽略 scope lease 释放异常
      }
    }
  }

  return scanFilesystemSkills(effectiveCwd);
}

/**
 * 读取工作区关联的全部本地目录（主目录排在首位）。
 * 0.4.0-alpha.1 起移除 Workspace.path，改为通过 environments 读取；无 environments 时回退 ws.path。
 * @returns {{path: string|null, paths: string[]}}
 */
export function readWorkspaceDirectories(ctx, ws) {
  const paths = [];
  const seen = new Set();
  const pushDir = (candidate) => {
    if (typeof candidate !== 'string') return;
    const trimmed = candidate.trim();
    if (!trimmed) return;
    const key = process.platform === 'win32' ? trimmed.toLowerCase().replace(/[\\/]+$/u, '') : trimmed;
    if (seen.has(key)) return;
    seen.add(key);
    paths.push(trimmed);
  };

  const environments = ctx?.workspaceRegistry?.environments;
  const envId = ws?.defaultEnvironmentId;
  if (environments && envId) {
    if (typeof environments.mainDirectory === 'function') {
      try {
        pushDir(environments.mainDirectory(envId));
      } catch {
        // 忽略缺失环境记录，继续尝试 resources 与旧版 path
      }
    }
    if (typeof environments.get === 'function') {
      try {
        const env = environments.get(envId);
        if (Array.isArray(env?.resources)) {
          for (const res of env.resources) {
            if (res?.kind === 'dir') pushDir(res.path);
          }
        }
      } catch {
        // 忽略环境资源读取异常
      }
    }
  }

  if (paths.length === 0) {
    pushDir(ws?.path);
  }

  return { path: paths[0] ?? null, paths };
}

/** 构造统一的工作区摘要对象（兼容单目录与多目录工作区） */
export function toWorkspaceSummary(ctx, ws) {
  if (!ws) return null;
  const { path: mainPath, paths } = readWorkspaceDirectories(ctx, ws);
  return {
    id: ws.id,
    title: ws.title,
    path: mainPath,
    ...(paths.length > 1 ? { paths } : {}),
  };
}

/** 按目录路径解析已注册的 DSH 工作区，支持多目录环境与按需自动创建 */
export async function resolveWorkspaceForCwd(ctx, cwd, autoCreateWorkspace = false) {
  if (!cwd) return undefined;
  const resolvedCwd = path.resolve(cwd);
  const normalizeCandidate = (dir) => {
    if (typeof dir !== 'string' || !dir.trim()) return null;
    try {
      return path.resolve(dir.trim()).toLowerCase().replace(/[\\/]+$/u, '');
    } catch {
      return null;
    }
  };
  /** 生成带命中目录元数据的工作区摘要；主目录命中 isExtraDirectory=false */
  const summaryFor = (ws, candidate) => {
    const summary = toWorkspaceSummary(ctx, ws);
    if (!summary) return null;
    const dirs = readWorkspaceDirectories(ctx, ws);
    const targetKey = normalizeCandidate(candidate ?? resolvedCwd);
    const mainKey = normalizeCandidate(dirs.path);
    let matchedPath = dirs.path ?? resolvedCwd;
    let isExtraDirectory = false;
    if (targetKey && mainKey && targetKey !== mainKey) {
      const extra = dirs.paths.slice(1).find((dir) => normalizeCandidate(dir) === targetKey);
      if (extra) {
        matchedPath = extra;
        isExtraDirectory = true;
      }
    }
    return { ...summary, matchedPath, isExtraDirectory };
  };

  try {
    const matched = await ctx.workspaceRegistry.resolveByPath(resolvedCwd);
    if (matched) return summaryFor(matched, resolvedCwd);
  } catch {
    // 遇到未注册目录时继续大小写不敏感兜底扫描
  }
  const norm = normalizeCandidate(resolvedCwd);
  try {
    const all = ctx.workspaceRegistry.list();
    const candidates = all.map((ws) => ({ ws, dirs: readWorkspaceDirectories(ctx, ws) }));
    // 第一轮优先匹配各工作区主目录，第二轮匹配多目录工作区的附加目录
    for (const { ws, dirs } of candidates) {
      if (normalizeCandidate(dirs.path) === norm) return summaryFor(ws, dirs.path);
    }
    for (const { ws, dirs } of candidates) {
      for (const extraDir of dirs.paths.slice(1)) {
        if (normalizeCandidate(extraDir) === norm) return summaryFor(ws, extraDir);
      }
    }
  } catch {
    // 忽略扫描异常
  }
  if (autoCreateWorkspace && fs.existsSync(resolvedCwd)) {
    try {
      const controller = safeServiceGet(ctx, 'workspaceController');
      const created = await controller?.create({ path: resolvedCwd });
      const wsId = created?.workspace?.workspaceId;
      if (wsId) {
        const ws = ctx.workspaceRegistry.get(wsId);
        if (ws) return summaryFor(ws, resolvedCwd);
        if (typeof created?.workspace?.path === 'string' && created.workspace.path.trim()) {
          return {
            id: wsId,
            title: created.workspace.title,
            path: created.workspace.path.trim(),
            matchedPath: created.workspace.path.trim(),
            isExtraDirectory: false,
          };
        }
      }
    } catch {
      // 创建失败时退回按 cwd 创建会话
    }
  }
  return undefined;
}

/**
 * 安全把已创建会话归入指定 DSH 工作区。
 * 0.4.0+ 使用工作区实体的 attachSession(sessionId)；老版本/环境不支持或已归属其他工作区时返回失败结果。
 * @returns {Promise<{ok: true} | {ok: false, reason: string, code: string}>}
 */
export async function attachSessionToWorkspace(ctx, workspaceId, sessionId) {
  const wid = typeof workspaceId === 'string' ? workspaceId.trim() : '';
  const sid = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!wid || !sid) {
    return {
      ok: false,
      reason: '缺少 workspaceId 或 sessionId，无法将会话归入 DSH 工作区',
      code: 'WORKSPACE_ATTACH_INVALID_ARGUMENT',
    };
  }
  try {
    const registry = ctx?.workspaceRegistry;
    if (!registry || typeof registry.get !== 'function') {
      return {
        ok: false,
        reason: '当前 DSH 宿主未提供 workspaceRegistry.get，无法将会话归入工作区',
        code: 'WORKSPACE_ATTACH_UNSUPPORTED',
      };
    }
    const workspace = registry.get(wid);
    if (!workspace) {
      return {
        ok: false,
        reason: `未找到 DSH 工作区 ${wid}，无法将会话归入该工作区`,
        code: 'WORKSPACE_NOT_FOUND',
      };
    }
    if (typeof workspace.attachSession !== 'function') {
      return {
        ok: false,
        reason: '当前 DSH 工作区未提供 attachSession 接口，无法将会话归入工作区',
        code: 'WORKSPACE_ATTACH_UNSUPPORTED',
      };
    }
    await workspace.attachSession(sid);
    return { ok: true };
  } catch (error) {
    const rawCode = error && typeof error === 'object' && typeof error.code === 'string' ? error.code.trim() : '';
    const code = rawCode || 'WORKSPACE_ATTACH_FAILED';
    const detail = error instanceof Error ? error.message : String(error);
    if (code === 'WORKSPACE_SESSION_OWNED') {
      return {
        ok: false,
        reason: `会话 ${sid} 已归属其他 DSH 工作区，未改挂到工作区 ${wid}：${detail}`,
        code,
      };
    }
    return {
      ok: false,
      reason: `将会话 ${sid} 归入 DSH 工作区 ${wid} 失败：${detail}`,
      code,
    };
  }
}

/** 解析并安全应用“仅限本次会话”的模型覆写，不修改用户 DSH 桌面端的全局默认模型 */
export async function applySessionModelOverride(ctx, agent, { provider, model, reasoningEffort }) {
  if (!provider && !model && !reasoningEffort) return;
  const current = agent.model.current() ?? {};
  const target = {
    provider: provider || current.provider,
    model: model || current.model,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
  if (!target.provider || !target.model) return;
  if (!reasoningEffort && target.provider === current.provider && target.model === current.model) return;

  // 切换路由时由目标适配器决定默认档位，不把解析出的默认值写成会话显式选择
  await ctx.llm.resolveCallConfig(target);
  agent.model.select(target);
}

/**
 * 读取当前挂载的全部 Agent 预设。
 * 优先读 Loader 中 `@deepseek-ai/dsh-agent-preset` 声明行，其次退回 agentPresets 服务，
 * 仍为空则兜底返回 DSH 内置四预设。
 */
export async function readAgentPresets(ctx) {
  const rows = new Map();
  const addRow = (row) => {
    const id = typeof row?.id === 'string' ? row.id.trim() : '';
    if (!id) return;
    const prev = rows.get(id);
    if (!prev) {
      rows.set(id, { ...row, id });
      return;
    }
    rows.set(id, {
      ...prev,
      ...row,
      id,
      name: row.name || prev.name || null,
      description: row.description || prev.description || null,
      order: row.order ?? prev.order ?? null,
    });
  };

  try {
    const loader = safeServiceGet(ctx, 'loader');
    const entries = typeof loader?.entries === 'function' ? [...loader.entries()] : [];
    for (const entry of entries) {
      if (entry?.options?.name !== '@deepseek-ai/dsh-agent-preset') continue;
      if (entry.disabled) continue;
      const raw = entry.options.config;
      addRow({
        id: raw?.id,
        name: typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : null,
        description: typeof raw?.description === 'string' && raw.description.trim() ? raw.description.trim() : null,
        order: Number.isFinite(raw?.order) ? raw.order : null,
      });
    }
  } catch {
    // Loader 结构不可读时继续走服务读取
  }

  let source = rows.size > 0 ? 'loader' : 'builtin-fallback';
  let error = null;
  if (rows.size === 0) {
    try {
      const registry = safeServiceGet(ctx, 'agentPresets');
      const list = registry && typeof registry.list === 'function' ? await registry.list() : [];
      for (const item of Array.isArray(list) ? list : []) addRow(item);
      if (rows.size > 0) source = 'registry';
    } catch (err) {
      error = `预设服务读取失败：${err instanceof Error ? err.message : String(err)}，已回退内置预设清单`;
    }
  }

  if (rows.size === 0) {
    for (const [id, meta] of Object.entries(BUILTIN_AGENT_PRESETS)) {
      addRow({ id, name: meta.name, description: meta.description, order: meta.order });
    }
    source = 'builtin-fallback';
  }

  let defaultPresetId = null;
  try {
    const registry = safeServiceGet(ctx, 'agentPresets');
    if (registry && typeof registry.defaultId === 'string') defaultPresetId = registry.defaultId;
  } catch {
    // 默认预设读取失败不影响列表展示
  }

  const presets = [...rows.values()]
    .map((row) => {
      const builtin = BUILTIN_AGENT_PRESETS[row.id];
      return {
        id: row.id,
        name: row.name || builtin?.name || row.id,
        description: row.description || builtin?.description || null,
        order: row.order ?? builtin?.order ?? null,
        builtin: Boolean(builtin),
        ...(row.broken ? { broken: row.broken } : {}),
      };
    })
    .sort((a, b) => (a.order ?? Number.MAX_SAFE_INTEGER) - (b.order ?? Number.MAX_SAFE_INTEGER) || a.id.localeCompare(b.id));

  return { presets, source, error, defaultPresetId };
}

/**
 * 创建绑定到当前 Cordis ctx 的 DSH 宿主适配器实例。
 * 统一封装按需注入的 `modelController` 与常用宿主服务调用。
 */
export function createDshAdapter(ctx) {
  // 0.2.3-alpha.4 起模型目录迁到 modelController；按需注入，避免在老版本上阻断插件启动
  let catalogScope;
  if (typeof ctx?.sessionController?.modelCatalog !== 'function') {
    ctx?.inject?.(['modelController'], (scope) => {
      catalogScope = scope;
      return () => {
        if (catalogScope === scope) catalogScope = undefined;
      };
    });
  }

  function readModelCatalog() {
    const controller = catalogScope?.modelController ?? safeServiceGet(ctx, 'modelController');
    if (typeof controller?.catalog === 'function') return controller.catalog();
    if (typeof ctx?.sessionController?.modelCatalog === 'function') return ctx.sessionController.modelCatalog();
    throw new Error('DSH 模型目录服务尚未就绪，请稍后刷新');
  }

  function getDesktopDefaultModel() {
    try {
      return safeServiceGet(ctx, 'agentDefaultModel')?.currentSelection?.() ?? null;
    } catch {
      return null;
    }
  }

  function listWorkspaces() {
    try {
      return (ctx?.workspaceRegistry?.list?.() ?? []).map((ws) => toWorkspaceSummary(ctx, ws)).filter(Boolean);
    } catch {
      return [];
    }
  }

  function getLiveAgent(sessionId) {
    try {
      return ctx?.agents?.get?.(sessionId) ?? null;
    } catch {
      return null;
    }
  }

  async function resolveAgent(sessionId) {
    const existing = getLiveAgent(sessionId);
    if (existing) return { agent: existing, error: null };
    const resolved = await ctx.sessionController.resolveAgent(sessionId);
    if (resolved && 'error' in resolved) {
      return { agent: null, error: resolved.error };
    }
    return { agent: resolved?.agent ?? resolved ?? null, error: null };
  }

  return {
    ctx,
    getVersionStatus: () => getDshVersionStatus(),
    readModelCatalog,
    getDesktopDefaultModel,
    readAgentPresets: () => readAgentPresets(ctx),
    listWorkspaces,
    resolveWorkspaceForCwd: (cwd, autoCreateWorkspace = false) =>
      resolveWorkspaceForCwd(ctx, cwd, autoCreateWorkspace),
    listLiveAgents: () => listLiveAgents(ctx),
    getLiveAgent,
    resolveAgent,
    createSession: (params) => ctx.sessionController.create(params),
    renameSession: (sessionId, title) => ctx.sessionController.rename({ sessionId, title }),
    promptSession: (params, signal) => ctx.sessionController.prompt(params, signal),
    cancelSession: (sessionId) => ctx.sessionController.cancel({ sessionId }),
    applySessionModelOverride: (agent, target) => applySessionModelOverride(ctx, agent, target),
    readSessionTitle,
    findLastTurnStartSeq,
    extractTurnResult,
    extractSessionHistory,
    collectSubagentDescendants: (rootSessionId) => collectSubagentDescendants(ctx, rootSessionId),
    readSubagentMetaMap,
    collectActiveJobs: (sessionIds) => collectActiveJobs(ctx, sessionIds),
    collectPendingInputs: (rootSessionId, sessionIds, subagentMetaMap = null) =>
      collectPendingInputs(ctx, rootSessionId, sessionIds, subagentMetaMap),
    getSubagentsService: () => safeServiceGet(ctx, 'subagents'),
    discoverConfiguredMcpServers: () => discoverConfiguredMcpServers(ctx),
    discoverInstalledSkills: (options = {}) => discoverInstalledSkills(ctx, options),
    attachSessionToWorkspace: (workspaceId, sessionId) =>
      attachSessionToWorkspace(ctx, workspaceId, sessionId),
  };
}
