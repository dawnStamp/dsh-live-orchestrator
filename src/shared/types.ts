/** 设置页与 Host 之间的配置契约（与 lib/config-store.js 的字段一一对应）。 */

export type AccessMode = "write" | "read-only";

/** 桌面端离线时的无界面执行策略 */
export type HeadlessMode = "off" | "sdk-preset" | "desktop-silent";

/** 思考等级枚举；具体模型实际支持哪些档位以 ModelEntry.reasoning.efforts 为准，不得写死全集 */
export type ReasoningEffort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** 可配置字段全集；`null` 表示「跟随 DSH 桌面端默认」。 */
export interface BridgeConfig {
  defaultProvider: string | null;
  defaultModel: string | null;
  defaultReasoningEffort: string | null;
  /**
   * 应急兜底：仅在首轮结果是「当前模型无法继续」的失败（限流/额度/鉴权/过载/网络/模型不可用）时，
   * 于同一会话内改用兜底模型续写一次。与 defaultProvider/defaultModel/defaultReasoningEffort
   * 相互独立，正常执行始终走「默认模型」。
   * fallbackProvider / fallbackModel 默认 null，未配置时不自动降级。
   */
  fallbackEnabled: boolean;
  /** 兜底渠道；默认 null，未配置时不自动降级 */
  fallbackProvider: string | null;
  /** 兜底模型；默认 null，未配置时不自动降级 */
  fallbackModel: string | null;
  /**
   * 兜底推理强度，默认 'high'；仅当所选兜底模型不支持思考等级时允许 null
   * （此时不传等级，由模型自身默认行为决定），不存在「跟随默认」取值。
   */
  fallbackReasoningEffort: ReasoningEffort | null;
  defaultAgentPreset: string;
  autoReuseSession: boolean;
  reuseMaxIdleMinutes: number;
  autoCreateWorkspace: boolean;
  defaultTimeoutSec: number;
  defaultStallTimeoutSec: number;
  /** 桌面端挂起权限审批/提问弹窗后提前唤醒编排端的秒数（0 表示关闭） */
  pendingInputNotifySec: number;
  /** LLM 流式增量心跳节流秒数（null=跟随卡死阈值对半，0=关闭，1~1800=手动自定义） */
  streamHeartbeatSec: number | null;
  inlineSummaryLimit: number;
  /** 状态查询附带会话全量上下文（超长复用超长回复自动存盘） */
  includeSessionHistoryDefault: boolean;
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
  /** 桌面端离线时的无界面执行策略（默认 off 仅桌面在线时执行） */
  headlessMode: HeadlessMode;
  /** 无界面 SDK 空闲自动退出释放会话锁的分钟数（1~120） */
  headlessIdleMinutes: number;
}

/** 单个字段的取值来源：UI 持久化 > cordis.patch.yml > 代码内置默认。 */
export type ConfigSource = "ui" | "patch" | "default";

export interface ReasoningEffortOption {
  id: string;
  name: string;
  description?: string;
}

/** 模型对应的思考等级元数据，由 DSH modelCatalog 原样透传 */
export interface ModelReasoning {
  efforts: ReasoningEffortOption[];
  defaultEffort?: string;
}

/** DSH 模型徽标文案：纯字符串或多语言映射（新版宿主为对象，至少含 en）。 */
export type LocalizedText = string | { readonly en: string; readonly [locale: string]: string };

export type ModelBadgeTone = "neutral" | "info" | "success" | "warning";

/**
 * DSH 模型目录的展示徽标。0.3.0-rc.2 起为 `{ text, tone }` 对象，
 * 旧版宿主仍可能直接返回字符串，类型与渲染层需同时兼容两种形态。
 */
export interface ModelBadge {
  text: LocalizedText;
  tone?: ModelBadgeTone;
}

export interface ModelEntry {
  id: string;
  name: string;
  description?: string;
  badge?: string | ModelBadge;
  reasoning?: ModelReasoning;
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
  /** 是否属于 DSH 内置预设之一 */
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
  waitingInput?: boolean;
  pendingInputSec?: number;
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

export interface InstalledSkillRow {
  name: string;
  description: string;
  source: string;
  modelInvocable?: boolean;
  userInvocable?: boolean;
}

export interface UiState {
  ok: true;
  bridge: { name: string; version: string; host: string; port: number; listenUrl: string };
  serverPath?: string;
  hosts?: HostInstallRow[];
  dsh: {
    version: string | null;
    minVersion?: string;
    testedMaxVersion: string;
    versionNotice: string | null;
  };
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
  skills?: InstalledSkillRow[];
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
  workspaces: Array<{ id: string; title: string; path: string | null; paths?: string[] }>;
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
