/**
 * dsh-live-bridge 本机路径解析
 *
 * 统一优先读取 `DSH_HOME`（trim 非空），否则回退 `<用户目录>/.dsh`，
 * 让 Windows（C:\\Users\\<用户>\\.dsh）与 macOS（/Users/<用户>/.dsh）行为完全一致。
 */

import os from 'node:os';
import path from 'node:path';

/**
 * 解析 DSH 配置根目录。
 * @returns {string} 绝对路径；`DSH_HOME` 为相对路径时按当前工作目录解析
 */
export function resolveDshHome() {
  const env = typeof process.env.DSH_HOME === 'string' ? process.env.DSH_HOME.trim() : '';
  return env ? path.resolve(env) : path.join(os.homedir(), '.dsh');
}

/** 本机 DSH 配置根目录（进程生命周期内固定） */
export const DSH_HOME_PATH = resolveDshHome();

/** 默认超长报告目录 */
export function resolveDefaultReportDir() {
  return path.join(DSH_HOME_PATH, 'live-bridge-reports');
}
