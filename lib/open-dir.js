/**
 * 跨平台「打开文件夹」实现
 *
 * 为什么不用 execFile + 回调：explorer.exe 的失败只会走回调里的 logger.warn，
 * HTTP 请求早已返回 200，前端只能看到"成功"，用户侧表现就是点了没反应。
 * 这里改用 spawn + 'spawn'/'error' 事件，把「进程是否真的起来」变成可等待的结果，
 * 失败时抛真实错误码与消息，再由路由返回给设置页展示。
 *
 * 平台策略：
 * - Windows：绝对路径 `%SystemRoot%\explorer.exe` + 纯反斜杠目标路径，detached 且不隐藏窗口；
 *   仅当 explorer 本身 ENOENT/EACCES 时才回退 `cmd.exe /c start "" "<path>"`。
 * - macOS：`/usr/bin/open`（不存在则退回 PATH 里的 `open`）。
 * - Linux：`xdg-open`。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

/** spawn 成功后等待 'spawn' 事件的最长时间（毫秒），避免请求悬挂 */
const SPAWN_ACK_TIMEOUT_MS = 500;

/**
 * 构造目标平台的启动计划（纯函数，便于冒烟验证参数）。
 * @param {string} targetDir 目标目录（调用方保证已存在）
 * @param {{platform?: string, env?: Record<string, string|undefined>}} [options]
 * @returns {{primary: {command: string, args: string[], options: object}, fallback: ({command: string, args: string[], options: object}|null)}}
 */
export function buildOpenerPlan(targetDir, options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;

  if (platform === 'win32') {
    // explorer.exe 只认 Windows 路径：先 resolve 成纯反斜杠格式
    const winPath = path.win32.resolve(targetDir);
    const systemRoot = env.SystemRoot || 'C:\\Windows';
    return {
      primary: {
        command: path.join(systemRoot, 'explorer.exe'),
        args: [winPath],
        // 绝不隐藏窗口：windowsHide 会把 CREATE_NO_WINDOW 传下去
        options: { detached: true, stdio: 'ignore', windowsHide: false },
      },
      fallback: {
        command: env.ComSpec || path.join(systemRoot, 'System32', 'cmd.exe'),
        args: ['/c', 'start', '', winPath],
        options: { detached: true, stdio: 'ignore', windowsHide: true },
      },
    };
  }

  if (platform === 'darwin') {
    const openBin = fs.existsSync('/usr/bin/open') ? '/usr/bin/open' : 'open';
    return {
      primary: { command: openBin, args: [targetDir], options: { detached: true, stdio: 'ignore' } },
      fallback: null,
    };
  }

  return {
    primary: { command: 'xdg-open', args: [targetDir], options: { detached: true, stdio: 'ignore' } },
    fallback: null,
  };
}

/**
 * 启动一个 detach 的外部程序，并在其真正 spawn 成功（或明确失败）后结算。
 * @param {{command: string, args: string[], options: object}} step
 * @returns {Promise<{pid: number|null}>}
 */
function launch(step) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const settle = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      fn(value);
    };

    let child;
    try {
      child = spawn(step.command, step.args, step.options);
    } catch (err) {
      settle(reject, err);
      return;
    }

    child.once('spawn', () => {
      // 释放引用，避免常驻的 DSH 进程因句柄计数继续持有子进程
      try {
        child.unref();
      } catch {
        // 某些平台不支持 unref 时忽略
      }
      settle(resolve, { pid: child.pid ?? null });
    });
    child.once('error', (err) => settle(reject, err));

    // 兜底：个别平台 'spawn' 事件迟到时不阻塞 HTTP 响应
    timer = setTimeout(() => {
      try {
        child.unref();
      } catch {
        // 忽略
      }
      settle(resolve, { pid: child.pid ?? null });
    }, SPAWN_ACK_TIMEOUT_MS);
    timer.unref?.();
  });
}

/**
 * 打开目录：先走平台主命令，主命令文件缺失时按计划回退。
 * @param {string} targetDir 目录绝对路径（调用方保证已存在）
 * @param {{platform?: string, env?: Record<string, string|undefined>}} [options]
 * @returns {Promise<{command: string, args: string[], pid: number|null, usedFallback: boolean}>}
 */
export async function openDirectory(targetDir, options = {}) {
  const plan = buildOpenerPlan(targetDir, options);
  try {
    const result = await launch(plan.primary);
    return { command: plan.primary.command, args: plan.primary.args, pid: result.pid, usedFallback: false };
  } catch (err) {
    const missing =
      err && (err.code === 'ENOENT' || err.code === 'EACCES' || err.code === 'UNKNOWN');
    if (plan.fallback && missing) {
      const result = await launch(plan.fallback);
      return { command: plan.fallback.command, args: plan.fallback.args, pid: result.pid, usedFallback: true };
    }
    throw err;
  }
}
