import type {
  BridgeConfig,
  CancelPayload,
  ClearConvMapPayload,
  ClearReportsPayload,
  ConfigPayload,
  HostActionPayload,
  HostId,
  ResetPayload,
  UiState,
} from "../shared/types.ts";

/** 与本机 127.0.0.1:24810 桥接服务无关：全部请求同源打到 DSH 桌面端自身。 */
const PREFIX = "/api/dsh-live-bridge";

async function request<T>(path: string, method: "GET" | "POST" | "PUT", body?: unknown, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`${PREFIX}/${path}`, {
    method,
    credentials: "same-origin",
    signal,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await response.text();
  let payload: any;
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(response.ok ? "Host 返回了无法识别的响应" : `请求失败（${response.status}）`);
  }
  if (!response.ok) {
    const detail = Array.isArray(payload.issues) && payload.issues.length > 0 ? `：${payload.issues.join("；")}` : "";
    throw new Error(`${payload.error ?? `请求失败（${response.status}）`}${detail}`);
  }
  return payload as T;
}

export const api = {
  readState: (signal?: AbortSignal) => request<UiState>("state", "GET", undefined, signal),
  readConfig: (signal?: AbortSignal) => request<ConfigPayload>("config", "GET", undefined, signal),
  saveConfig: (config: BridgeConfig, signal?: AbortSignal) => request<ConfigPayload>("config", "PUT", config, signal),
  resetConfig: (signal?: AbortSignal) => request<ResetPayload>("config/reset", "POST", {}, signal),
  cancelTask: (sessionId: string, signal?: AbortSignal) =>
    request<CancelPayload>("cancel", "POST", { sessionId }, signal),
  clearConvMap: (signal?: AbortSignal) => request<ClearConvMapPayload>("clear-conv-map", "POST", {}, signal),
  clearReports: (signal?: AbortSignal) => request<ClearReportsPayload>("clear-reports", "POST", {}, signal),
  /** 打开报告目录；传入 dir 时优先打开输入框里的路径（后端会再做安全校验） */
  openReportsDir: (dir?: string, signal?: AbortSignal) =>
    request<{ ok: true; dir: string; platform: string; command?: string; usedFallback?: boolean }>(
      "open-reports-dir",
      "POST",
      dir ? { dir } : {},
      signal,
    ),
  installHost: (host: HostId | "all", signal?: AbortSignal) =>
    request<HostActionPayload>("hosts/install", "POST", { host }, signal),
  uninstallHost: (host: HostId | "all", signal?: AbortSignal) =>
    request<HostActionPayload>("hosts/uninstall", "POST", { host }, signal),
};
