/** 设置页与 Host 之间的配置契约（与 lib/config-store.js 的字段一一对应）。 */

export type AccessMode = "write" | "read-only";

/** 可配置字段全集；`null` 表示「跟随 DSH 桌面端默认」。 */
export interface BridgeConfig {
  defaultProvider: string | null;
  defaultModel: string | null;
  defaultReasoningEffort: string | null;
  defaultAgentPreset: string;
  autoReuseSession: boolean;
  reuseMaxIdleMinutes: number;
  autoCreateWorkspace: boolean;
  defaultSourceHost: string;
  defaultTimeoutSec: number;
  defaultStallTimeoutSec: number;
  inlineSummaryLimit: number;
  defaultAccessMode: AccessMode;
  /** 超长报告目录；空串表示使用默认 ~/.dsh/live-bridge-reports */
  reportDir: string;
  /** 报告文件名模板，支持 {sessionId} {timestamp} {date} {title} */
  reportFileNameTemplate: string;
  /** 是否按工作区分子目录存放报告 */
  reportGroupByWorkspace: boolean;
  /** 超长落盘时回传主模型的开头/结尾预览字符数 */
  offloadHeadChars: number;
  offloadTailChars: number;
  /** 报告最多保留份数与会话复用映射最多保留条数 */
  maxReportFiles: number;
  maxConvMapEntries: number;
  /** 派发 prompt 时传给 DSH 的 IANA 时区 */
  clientTimeZone: string;
}

/** 单个字段的取值来源：UI 持久化 > cordis.patch.yml > 代码内置默认。 */
export type ConfigSource = "ui" | "patch" | "default";

export interface ModelEntry {
  id: string;
  name: string;
  description?: string;
  badge?: string;
}

export interface ModelGroup {
  id: string;
  name: string;
  models: ModelEntry[];
}

export interface ModelCatalog {
  default?: { provider: string; model: string; reasoningEffort?: string };
  routableProviders?: string[];
  groups: ModelGroup[];
  failures?: Array<{ id: string; name: string; message: string }>;
}

export interface AgentPresetRow {
  id: string;
  name?: string;
  description?: string | null;
  /** 声明顺序，用于下拉框排序 */
  order?: number | null;
  /** 是否属于 DSH 内置四预设之一 */
  builtin?: boolean;
  broken?: string;
}

export interface ActiveTaskRow {
  sessionId: string;
  title: string | null;
  cwd: string | null;
  accessMode: AccessMode;
  agentPreset: string | null;
  sourceConversationId: string | null;
  elapsedMs: number;
  idleSec: number;
  stalled: boolean;
  activeSubagentCount?: number;
  activeJobCount?: number;
  pendingInputCount?: number;
}

export interface CwdLockRow {
  cwd: string;
  sessionId: string;
  title: string | null;
  elapsedMs: number;
  idleSec: number;
  stalled: boolean;
}

export interface UiState {
  ok: true;
  bridge: { name: string; version: string; host: string; port: number; listenUrl: string };
  serverPath?: string;
  hosts?: HostInstallRow[];
  dsh: { version: string | null; testedMaxVersion: string; versionNotice: string | null };
  config: BridgeConfig;
  configSources: Record<keyof BridgeConfig, ConfigSource>;
  configFile: { path: string; exists: boolean };
  configIssues: string[];
  models: ModelCatalog | null;
  modelsError: string | null;
  desktopDefaultModel: { provider: string; model: string; reasoningEffort?: string } | null;
  presets: AgentPresetRow[];
  presetsError: string | null;
  /** 预设清单来源：loader 声明 / agentPresets 服务 / 内置兜底 */
  presetsSource?: "loader" | "registry" | "builtin-fallback";
  /** DSH 当前的新会话默认预设（读取不到为 null） */
  presetsDefaultId?: string | null;
  mcpServers: Array<{ name: string; transport: string; source: string }>;
  activeTasks: ActiveTaskRow[];
  cwdLocks: CwdLockRow[];
  reports: {
    dir: string;
    fileCount: number;
    totalBytes: number;
    /** 是否按工作区分子目录存放 */
    groupByWorkspace?: boolean;
    /** 已存在的工作区子目录数量 */
    subdirCount?: number;
    /** 当前平台路径分隔符（前端拼接示例路径用，避免硬编码反斜杠） */
    sep?: string;
    /** 设置页展示用的报告落点示例 */
    examplePath?: string;
  };
  convMap: { path: string; count: number };
  workspaces: Array<{ id: string; title: string; path: string }>;
}

export interface ConfigPayload {
  ok: true;
  config: BridgeConfig;
  sources: Record<keyof BridgeConfig, ConfigSource>;
  file: { path: string; exists: boolean };
  issues: string[];
}

export interface ResetPayload extends ConfigPayload {
  removed: boolean;
}

export interface CancelPayload {
  ok: true;
  sessionId: string;
  lockReleased: boolean;
}

export interface ClearConvMapPayload {
  ok: true;
  path: string;
  removedEntries: number;
}

export interface ClearReportsPayload {
  ok: true;
  dir: string;
  deletedFiles: number;
  freedBytes: number;
}

export type HostId = "antigravity" | "codex";

export interface HostInstallRow {
  id: HostId;
  name: string;
  detected: boolean;
  mcpInstalled: boolean;
  mcpUpToDate: boolean;
  skillInstalled: boolean;
  configPath: string;
  skillPath: string;
  serverPath: string;
  nodeCommand: string;
}

export interface HostActionPayload {
  ok: true;
  host: HostId | "all";
  actions: string[];
  hosts: HostInstallRow[];
}
