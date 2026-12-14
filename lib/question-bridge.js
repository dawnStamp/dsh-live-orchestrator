import { randomUUID } from 'node:crypto';

// 超过通知阈值后再留出五分钟作答，编排端掉线时仍能回到桌面。
const ANSWER_WINDOW_MS = 5 * 60_000;

function ordinaryQuestions(items) {
  if (!Array.isArray(items) || !items.length) return false;
  const ids = new Set();
  for (const q of items) {
    if (!q || q.intent != null || typeof q.id !== 'string' || !q.id.trim() || ids.has(q.id) ||
        typeof q.question !== 'string' || !q.question.trim()) return false;
    ids.add(q.id);
    const options = q.options ?? [];
    if (!Array.isArray(options) || options.some(o => typeof o?.label !== 'string' || !o.label.trim()) ||
        new Set(options.map(o => o.label)).size !== options.length) return false;
  }
  return true;
}

function normalizeAnswers(questions, answers) {
  if (!Array.isArray(answers) || answers.length !== questions.length) return null;
  const result = [];
  for (const q of questions) {
    const item = answers.find(a => a?.id === q.id);
    if (!item || (item.custom !== undefined && typeof item.custom !== 'string')) return null;
    const selected = item.selected ?? [];
    const custom = item.custom?.trim();
    if (!Array.isArray(selected) || new Set(selected).size !== selected.length ||
        selected.some(value => !q.options?.some(option => option.label === value))) return null;
    const count = selected.length + (custom ? 1 : 0);
    if (!count || (!q.multiSelect && count !== 1)) return null;
    result.push({ id: q.id, selected, ...(custom ? { custom } : {}) });
  }
  return result;
}

export function installQuestionBridge(ctx, trackers, logger) {
  if (typeof ctx.on !== 'function') return false;
  try {
    ctx.on('user-questions/request', (request, next) => {
      const agent = request?.agent;
      const tracker = agent && trackers.get(agent.id ?? agent.session?.header?.id ?? agent.session?.id);
      // 限定到当前受管轮次。带审批、审阅等意图的题组及计时请求必须由宿主处理。
      if (!tracker?.bridgeQuestions || tracker.state !== 'RUNNING' || tracker.cancelRequested ||
          tracker.agent !== agent || !tracker.sourceConversationId || !tracker.pendingInputNotifyMs ||
          tracker.question || request.wait?.timed || request.signal?.aborted ||
          !ordinaryQuestions(request.questions)) return next();

      const { signal, questions } = request;
      const requestId = randomUUID();
      const timeout = tracker.pendingInputNotifyMs + ANSWER_WINDOW_MS;
      return new Promise((resolve, reject) => {
        const abort = () => settle(null, true);
        const timer = setTimeout(() => settle(null), timeout);
        timer.unref?.();
        function settle(answer, aborted = false) {
          if (tracker.question?.requestId !== requestId) return;
          clearTimeout(timer);
          signal?.removeEventListener('abort', abort);
          tracker.question = null;
          tracker.inputId = null;
          tracker.pendingKey = null;
          tracker.pendingInputSince = null;
          tracker.waitingInput = false;
          tracker.stalled = false;
          tracker.lastActivityAt = Date.now();
          if (aborted) reject(signal?.reason ?? new Error('DSH 提问已取消'));
          else if (answer) resolve(answer);
          else resolve(Promise.resolve().then(next));
        }
        tracker.question = {
          requestId, questions, settle,
          expiresAt: new Date(Date.now() + timeout).toISOString(),
        };
        tracker.pendingInputSince = Date.now();
        tracker.waitingInput = false;
        tracker.stalled = false;
        signal?.addEventListener('abort', abort, { once: true });
      });
    }, { prepend: true, global: true });
    return true;
  } catch (err) {
    logger?.warn?.(`原生提问接管不可用，保留 DSH 桌面处理：${err.message}`);
    return false;
  }
}

export function answerQuestion(tracker, body) {
  const pending = tracker?.question;
  if (pending && Date.parse(pending.expiresAt) <= Date.now()) pending.settle(null);
  if (!pending || tracker.question !== pending || tracker.state !== 'RUNNING' || tracker.cancelRequested ||
      pending.requestId !== body.requestId || tracker.sourceConversationId !== body.sourceConversationId) {
    return { ok: false, error: '提问已失效、已作答或来源不匹配，请用 dsh_status 核对原会话。' };
  }
  if (body.delegateToDesktop === true && body.answers === undefined) {
    pending.settle(null);
    return { ok: true, delegated: true };
  }
  const answers = normalizeAnswers(pending.questions, body.answers);
  if (!answers || body.delegateToDesktop) {
    return { ok: false, error: '请按问题 ID 逐项作答，核对选项原文、单选或多选限制，也可单独转交桌面。' };
  }
  pending.settle({ answers });
  return { ok: true, delegated: false };
}
