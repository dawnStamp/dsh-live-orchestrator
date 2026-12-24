/**
 * 无界面 SDK 流式保活心跳插件（轻量 Cordis 后端插件，零外部依赖）
 *
 * 作用：官方 `dsh --profile sdk-preset` 的 JSON-RPC 2.0 通知流不会透传 LLM 流式文本增量，
 * 当模型单步长思考或长输出超过卡死熔断阈值（如 180s）时，容易触发误报 STALLED。
 * 本插件在 SDK 子进程内部订阅 `agent/assistant-stream`，严格不读取或缓存任何文本内容，
 * 仅按节流周期向 stderr 输出单行轻量 JSON 标记（绝不写入 stdout，保护 JSON-RPC 2.0 通道纯净），
 * 供上层 sdk-runner 刷新活跃时间戳与流式状态。
 */

/** stderr 流式保活标记前缀（与 mcp-server/sdk-runner.mjs 共享，避免协议漂移） */
export const STREAM_HEARTBEAT_PREFIX = '[dsh-live-stream-hb] ';

/** 插件在 Cordis 中的稳定名称 */
export const name = 'dsh-live-sdk-stream-heartbeat';

function writeStderrLine(writer, record) {
  try {
    writer(`${STREAM_HEARTBEAT_PREFIX}${JSON.stringify(record)}\n`);
  } catch {
    // stderr 写入失败时静默忽略，避免影响 SDK 主循环
  }
}

/**
 * Cordis 插件入口：按配置节流监听 `agent/assistant-stream` 并输出轻量 stderr 保活标记。
 * @param {object} ctx Cordis 上下文
 * @param {{intervalSec?: number, _write?: (line: string) => void, _now?: () => number}} [config]
 */
export function apply(ctx, config = {}) {
  const writer = typeof config._write === 'function' ? config._write : (line) => process.stderr.write(line);
  const nowFn = typeof config._now === 'function' ? config._now : () => Date.now();
  const rawSec = config.intervalSec !== undefined && config.intervalSec !== null ? Number(config.intervalSec) : 30;

  if (!Number.isFinite(rawSec) || rawSec <= 0) {
    writeStderrLine(writer, { type: 'ready', available: false, disabled: true });
    return;
  }

  if (typeof ctx?.on !== 'function') {
    writeStderrLine(writer, { type: 'ready', available: false, reason: 'no-event-api' });
    return;
  }

  const intervalMs = Math.max(10, Math.round(rawSec * 1000));
  const lastSentAt = new Map();

  let disposeStream = null;
  try {
    disposeStream = ctx.on(
      'agent/assistant-stream',
      (payload) => {
        try {
          const frameType = payload?.frame?.type;
          if (frameType !== 'start' && frameType !== 'chunk' && frameType !== 'end') return;
          const agentSession = payload?.agent?.session;
          const sessionId = agentSession?.id ?? agentSession?.header?.id ?? null;
          if (!sessionId || typeof sessionId !== 'string') return;
          const parentSessionId =
            typeof agentSession?.header?.parentSession === 'string' && agentSession.header.parentSession.trim()
              ? agentSession.header.parentSession.trim()
              : null;

          const now = nowFn();
          if (frameType === 'chunk') {
            const prev = lastSentAt.get(sessionId);
            if (prev !== undefined && now - prev < intervalMs) return;
            lastSentAt.set(sessionId, now);
          } else if (frameType === 'start') {
            lastSentAt.set(sessionId, now);
          } else if (frameType === 'end') {
            lastSentAt.delete(sessionId);
          }

          writeStderrLine(writer, {
            type: frameType,
            sessionId,
            ...(parentSessionId ? { parentSessionId } : {}),
            ts: now,
          });
        } catch {
          // 单条流式帧处理异常不得干扰宿主事件派发
        }
      },
      { global: true },
    );
  } catch {
    writeStderrLine(writer, { type: 'ready', available: false, reason: 'subscribe-failed' });
    return;
  }

  if (typeof disposeStream !== 'function') {
    writeStderrLine(writer, { type: 'ready', available: false, reason: 'invalid-dispose' });
    return;
  }

  writeStderrLine(writer, { type: 'ready', available: true, intervalSec: rawSec });

  const cleanup = () => {
    lastSentAt.clear();
    try {
      disposeStream();
    } catch {
      // 忽略释放异常
    }
  };

  try {
    ctx.on('dispose', cleanup);
  } catch {
    // 宿主不支持 dispose 事件时仍返回释放函数兜底
  }
  return cleanup;
}
