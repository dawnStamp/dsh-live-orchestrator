/**
 * 双执行端调度路由器（桌面 Bridge 优先 + 离线无界面按需降级，零外部依赖）
 *
 * 核心铁律：
 * 1. 桌面在线优先复用现有 Bridge；
 * 2. 通信超时（AbortError）与 HTTP 业务/服务错误（isHttpError）绝不自动跨执行端重发；
 * 3. 仅在确认桌面 Bridge 连接拒绝（offline）且用户已启用无界面模式时，才按需路由到 SDK 或静默拉起桌面端；
 * 4. 严格维护会话归属与单写者边界：正由 SDK 持有的会话绝不交由桌面双写。
 */

import fs from 'node:fs';
import { HEADLESS_MODES } from '../lib/config-store.js';
import { isConnectionRefusedError } from './shared.mjs';

/** 判断某个错误是否明确表示目标桥接服务不可达（offline），而非请求超时或业务错误 */
export function isBridgeOfflineError(err) {
  if (!err) return false;
  if (err.isHttpError) return false;
  if (err.name === 'AbortError') return false;
  if (err.isBridgeOffline === true) return true;
  return isConnectionRefusedError(err);
}

/**
 * 解析当前生效的无界面模式（环境变量 DSH_HEADLESS_MODE > 本地配置文件 > 默认 off）。
 * @returns {'off'|'sdk-preset'|'desktop-silent'}
 */
export function resolveHeadlessMode({ configFilePath, env = process.env } = {}) {
  const envRaw = typeof env?.DSH_HEADLESS_MODE === 'string' ? env.DSH_HEADLESS_MODE.trim().toLowerCase() : '';
  if (HEADLESS_MODES.includes(envRaw)) return envRaw;

  if (configFilePath) {
    try {
      if (fs.existsSync(configFilePath)) {
        const parsed = JSON.parse(fs.readFileSync(configFilePath, 'utf8'));
        const fileMode = typeof parsed?.headlessMode === 'string' ? parsed.headlessMode.trim().toLowerCase() : '';
        if (HEADLESS_MODES.includes(fileMode)) return fileMode;
      }
    } catch {
      // 配置文件读取失败时安全回退 off，绝不静默启动后台进程
    }
  }
  return 'off';
}

/**
 * 创建双端调度器。
 * 所有外部 I/O 均通过参数注入，方便在契约测试中覆盖各种断线/超时/并发切换场景。
 */
export function createBridgeRouter({
  callDesktopBridge,
  probeDesktopHealth,
  getHeadlessMode,
  sdkRunner,
  launchDesktopSilent = null,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  desktopReadyWaitMs = 20_000,
  desktopPollIntervalMs = 800,
}) {
  let silentLaunchInflight = null;

  /** 备选方案：静默拉起桌面端并等待 Bridge /health 就绪 */
  async function ensureDesktopSilentReady() {
    if (typeof launchDesktopSilent !== 'function') {
      throw new Error('当前环境未配置桌面静默启动器');
    }
    if (!silentLaunchInflight) {
      silentLaunchInflight = (async () => {
        const launched = await launchDesktopSilent();
        if (!launched?.ok) {
          throw new Error(`按需静默启动 DSH 桌面端失败：${launched?.error || '未知原因'}`);
        }
        const deadline = Date.now() + desktopReadyWaitMs;
        while (Date.now() < deadline) {
          await sleep(desktopPollIntervalMs);
          try {
            const ok = await probeDesktopHealth();
            if (ok) return true;
          } catch {
            // 继续轮询直至超时
          }
        }
        throw new Error(
          `已尝试静默启动 DSH 桌面端，但在 ${Math.round(desktopReadyWaitMs / 1000)}s 内实时桥仍未就绪，请检查桌面端状态。`,
        );
      })().finally(() => {
        silentLaunchInflight = null;
      });
    }
    return await silentLaunchInflight;
  }

  /**
   * 统一执行「桌面优先 → 确认离线才降级」调度。
   * - 通信超时（AbortError）与 HTTP 4xx/5xx 立即抛出，绝不跨执行端重发！
   * - sessionAffinityId 若正由本进程 SDK 活跃持有，直接发往 SDK，防止中途打开桌面端导致跨端撕裂。
   */
  async function dispatch({
    operation,
    sessionAffinityId = '',
    taskAffinityId = '',
    desktopCall,
    sdkCall,
    rejectDesktopIfSdkLeased = false,
  }) {
    const sid = String(sessionAffinityId || '').trim();
    const tid = String(taskAffinityId || '').trim();

    // 1. 会话归属亲和：若该会话/任务正由本进程 SDK 活跃持有，始终由 SDK 处理
    if (
      sdkRunner &&
      ((sid && sdkRunner.hasActiveSession?.(sid)) ||
        (tid && sdkRunner.hasTask?.(tid) && (operation === 'status' || operation === 'cancel')))
    ) {
      const res = await sdkCall();
      return { backend: 'sdk-preset', result: res };
    }

    // 2. 单写者保护：桌面端续聊前若检测到该会话仍被某存活 SDK 进程租约独占，禁止双写
    if (rejectDesktopIfSdkLeased && sid && sdkRunner?.isSessionLeased?.(sid)) {
      throw new Error(
        `单写者保护：会话 ${sid} 当前仍由无界面 SDK 进程独占持有，请等待其收尾释放租约（或调用 dsh_cancel）后再在桌面端续聊，禁止双写。`,
      );
    }

    // 3. 桌面在线优先：尝试走现有桌面 Bridge
    try {
      const desktopRes = await desktopCall();
      return { backend: 'desktop', result: desktopRes };
    } catch (err) {
      // 铁律：超时或服务端/业务报错绝不跨执行端重发！
      if (!isBridgeOfflineError(err)) {
        throw err;
      }

      // 4. 确认桌面 Bridge 离线：检查用户是否已启用无界面模式
      const mode = getHeadlessMode();
      if (mode === 'off') {
        const offlineHint =
          `${err instanceof Error ? err.message : String(err)}\n` +
          `提示：如需在未打开 DSH 桌面端时自动执行任务，请在 DSH 设置页「协同编排 → 无界面执行模式」启用 sdk-preset（或设置环境变量 DSH_HEADLESS_MODE=sdk-preset）。`;
        const wrapped = new Error(offlineHint);
        wrapped.isBridgeOffline = true;
        throw wrapped;
      }

      // 5. 备选路线：按需静默启动桌面端，就绪后重试桌面 Bridge（因前一次是 ECONNREFUSED，任务尚未送达，重试安全）
      if (mode === 'desktop-silent') {
        await ensureDesktopSilentReady();
        const desktopRes = await desktopCall();
        return { backend: 'desktop-silent', result: desktopRes };
      }

      // 6. 主路线：官方 sdk-preset 无界面模式
      if (!sdkRunner) {
        throw new Error('无界面 SDK 执行器未初始化');
      }
      const sdkRes = await sdkCall();
      return { backend: 'sdk-preset', result: sdkRes };
    }
  }

  return {
    dispatch,
    callDesktopBridge,
  };
}
