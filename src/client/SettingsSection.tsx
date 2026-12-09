import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api.ts";
import { IosSelect } from "./IosSelect.tsx";
import type {
  AccessMode,
  BridgeConfig,
  HostId,
  HostInstallRow,
  UiState,
} from "../shared/types.ts";

/** 推理强度档位与「跟随默认」选项保持一致的展示顺序 */
const REASONING_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "", label: "跟随模型默认" },
  { value: "off", label: "off（关闭思考）" },
  { value: "minimal", label: "minimal" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
  { value: "xhigh", label: "xhigh" },
  { value: "max", label: "max" },
];

/**
 * DSH 内置四预设的展示名（与 DSH 客户端 i18n 及后端 BUILTIN_AGENT_PRESETS 一致）。
 * 预设声明本身不带 name，这里既用于和后端实时列表去重合并，也用于后端读取失败时兜底。
 */
const BUILTIN_PRESETS = {
  standard: { name: "标准模式", description: "处理代码、文件和资料，适合大多数任务。" },
  ptc: { name: "PTC 模式", description: "包含标准模式的全部能力，更适合批量调用工具并汇总结果的任务。" },
  minimal: { name: "极简模式", description: "仅终端与图片读取工具，支持上下文压缩，适合对比基础表现。" },
  cordis: { name: "创造模式", description: "在标准能力之上增加运行时检查，用于创建插件与专属预设。" },
} as const;

/** 报告文件名默认模板（与后端一致） */
const DEFAULT_REPORT_TEMPLATE = "{sessionId}-{timestamp}.md";

/** 复用有效期快捷档位（分钟）与开启时的默认值 */
const REUSE_DEFAULT_MINUTES = 120;
const REUSE_PRESETS: Array<{ label: string; minutes: number }> = [
  { label: "30 分钟", minutes: 30 },
  { label: "2 小时", minutes: 120 },
  { label: "6 小时", minutes: 360 },
  { label: "24 小时", minutes: 1440 },
];

/** 卡死熔断快捷档位（秒）与开启时的默认值 */
const STALL_DEFAULT_SEC = 180;
const STALL_PRESETS: Array<{ label: string; seconds: number }> = [
  { label: "60 秒", seconds: 60 },
  { label: "120 秒", seconds: 120 },
  { label: "180 秒", seconds: 180 },
  { label: "300 秒", seconds: 300 },
  { label: "600 秒", seconds: 600 },
];

/** 刷新按钮最少旋转时长（毫秒）：本地请求极快时也让动画完整播完一圈 */
const SPIN_MIN_MS = 480;

/** 成功提示自动淡出时长（毫秒），与 CSS 的淡出动画配合 */
const NOTICE_TTL_MS = 3_200;

/** 数字型字段在编辑期允许空串，保存前统一回填 */
type NumericField =
  | "reuseMaxIdleMinutes"
  | "defaultTimeoutSec"
  | "defaultStallTimeoutSec"
  | "inlineSummaryLimit"
  | "offloadHeadChars"
  | "offloadTailChars"
  | "maxReportFiles"
  | "maxConvMapEntries";

type FormValue = Omit<BridgeConfig, NumericField> & Record<NumericField, string>;

function toForm(config: BridgeConfig): FormValue {
  return {
    ...config,
    reuseMaxIdleMinutes: String(config.reuseMaxIdleMinutes),
    defaultTimeoutSec: String(config.defaultTimeoutSec),
    defaultStallTimeoutSec: String(config.defaultStallTimeoutSec),
    inlineSummaryLimit: String(config.inlineSummaryLimit),
    offloadHeadChars: String(config.offloadHeadChars),
    offloadTailChars: String(config.offloadTailChars),
    maxReportFiles: String(config.maxReportFiles),
    maxConvMapEntries: String(config.maxConvMapEntries),
  };
}

/** 空串表示沿用上一优先级取值：提交前按「未填写」处理为 null / 默认值 */
function fromForm(form: FormValue, sticky: BridgeConfig): BridgeConfig {
  const num = (raw: string, fallback: number) => {
    const n = Number(raw);
    return raw.trim() !== "" && Number.isFinite(n) ? Math.round(n) : fallback;
  };
  return {
    defaultProvider: form.defaultProvider?.trim() ? form.defaultProvider.trim() : null,
    defaultModel: form.defaultModel?.trim() ? form.defaultModel.trim() : null,
    defaultReasoningEffort: form.defaultReasoningEffort ? form.defaultReasoningEffort : null,
    fallbackEnabled: form.fallbackEnabled,
    // 兜底渠道/模型留空即「未配置」（null，不自动降级），不再回填基线
    fallbackProvider: form.fallbackProvider?.trim() ? form.fallbackProvider.trim() : null,
    fallbackModel: form.fallbackModel?.trim() ? form.fallbackModel.trim() : null,
    // 推理强度是必填枚举（无空选项），仅在意外为空时沿用基线
    fallbackReasoningEffort: form.fallbackReasoningEffort || sticky.fallbackReasoningEffort,
    defaultAgentPreset: form.defaultAgentPreset.trim() || sticky.defaultAgentPreset,
    autoReuseSession: form.autoReuseSession,
    reuseMaxIdleMinutes: num(form.reuseMaxIdleMinutes, sticky.reuseMaxIdleMinutes),
    autoCreateWorkspace: form.autoCreateWorkspace,
    defaultSourceHost: form.defaultSourceHost.trim() || sticky.defaultSourceHost,
    defaultTimeoutSec: num(form.defaultTimeoutSec, sticky.defaultTimeoutSec),
    defaultStallTimeoutSec: num(form.defaultStallTimeoutSec, sticky.defaultStallTimeoutSec),
    inlineSummaryLimit: num(form.inlineSummaryLimit, sticky.inlineSummaryLimit),
    defaultAccessMode: form.defaultAccessMode,
    reportDir: form.reportDir.trim(),
    reportFileNameTemplate: form.reportFileNameTemplate.trim() || DEFAULT_REPORT_TEMPLATE,
    reportGroupByWorkspace: form.reportGroupByWorkspace,
    offloadHeadChars: num(form.offloadHeadChars, sticky.offloadHeadChars),
    offloadTailChars: num(form.offloadTailChars, sticky.offloadTailChars),
    maxReportFiles: num(form.maxReportFiles, sticky.maxReportFiles),
    maxConvMapEntries: num(form.maxConvMapEntries, sticky.maxConvMapEntries),
    clientTimeZone: form.clientTimeZone.trim() || sticky.clientTimeZone,
  };
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}m${String(s).padStart(2, "0")}s` : `${s}s`;
}

/** 危险操作内联二次确认：4 秒内再次点击才真正执行 */
function useArmedConfirm() {
  const [armed, setArmed] = useState<string | null>(null);
  const timer = useRef<number | null>(null);
  useEffect(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  const confirm = useCallback((key: string): boolean => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    if (armed === key) {
      setArmed(null);
      return true;
    }
    setArmed(key);
    timer.current = window.setTimeout(() => setArmed(null), 4000);
    return false;
  }, [armed]);
  return { armed, confirm };
}

/** 单个 iOS 风格设置行：左侧标题 + 说明，右侧控件 */
function Cell(props: { title: string; note?: React.ReactNode; children?: React.ReactNode }) {
  return (
    <div className="lb-cell">
      <div className="lb-cell-text">
        <span className="lb-cell-title">{props.title}</span>
        {props.note ? <span className="lb-cell-note">{props.note}</span> : null}
      </div>
      {props.children ? <div className="lb-cell-control">{props.children}</div> : null}
    </div>
  );
}

/** iOS 风格开关 */
function Toggle(props: { checked: boolean; onChange: (next: boolean) => void; label: string }) {
  return (
    <label className="lb-switch" aria-label={props.label}>
      <input type="checkbox" checked={props.checked} onChange={(event) => props.onChange(event.target.checked)} />
      <span className="lb-switch-track" aria-hidden="true" />
    </label>
  );
}

/** 分组外壳：标题在卡片外，卡片内为行列表 */
function Group(props: { title: string; children: React.ReactNode }) {
  return (
    <section className="lb-group">
      <h3 className="lb-group-title">{props.title}</h3>
      <div className="lb-card">{props.children}</div>
    </section>
  );
}

/** DSH 设置页中的 dsh-live-orchestrator 分区：iOS Inset Grouped 分组列表 + 吸顶保存栏。 */
export function BridgeSettings() {
  const [state, setState] = useState<UiState | null>(null);
  const [form, setForm] = useState<FormValue | null>(null);
  const [sticky, setSticky] = useState<BridgeConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshTick, setRefreshTick] = useState(0);
  const [noticeKey, setNoticeKey] = useState(0);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const { armed, confirm } = useArmedConfirm();

  /** 成功提示：每次递增 key 以重启动画与自动淡出计时 */
  const showNotice = useCallback((text: string) => {
    setNotice(text);
    setNoticeKey((key) => key + 1);
  }, []);

  /** 成功提示 3.2s 后自动收起；错误提示常驻，直到下一次操作清除 */
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), NOTICE_TTL_MS);
    return () => window.clearTimeout(timer);
  }, [notice, noticeKey]);

  /** 全量加载（挂载/手动刷新）：更新实时状态与已保存基线，但不覆盖仍在编辑的表单草稿 */
  const load = useCallback(async (signal?: AbortSignal) => {
    const next = await api.readState(signal);
    setState(next);
    setSticky(next.config);
    setForm((current) => current ?? toForm(next.config));
    return next;
  }, []);

  /** 静默保鲜：只替换实时状态与模型目录，绝不动 form/sticky，避免清掉未保存的编辑 */
  const refreshSilently = useCallback(async () => {
    const next = await api.readState();
    setState(next);
    return next;
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal)
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "桥接状态读取失败");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [load]);

  /** 切回窗口时静默保鲜模型目录：2s 防抖 + 并发去重，不覆盖草稿 */
  useEffect(() => {
    let timer: number | null = null;
    let inFlight = false;
    const schedule = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        if (inFlight) return;
        inFlight = true;
        void refreshSilently()
          .catch(() => {
            // 静默保鲜失败不打扰用户
          })
          .finally(() => {
            inFlight = false;
          });
      }, 2000);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") schedule();
    };
    window.addEventListener("focus", schedule);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.removeEventListener("focus", schedule);
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [refreshSilently]);

  /**
   * 主动刷新：放弃未保存草稿，用最新已保存配置重置表单。
   * 旋转动画至少播满 SPIN_MIN_MS，避免本地请求 15ms 返回时动画一闪而过。
   */
  const refresh = async () => {
    setRefreshing(true);
    setError("");
    const startedAt = Date.now();
    try {
      const next = await api.readState();
      // 主动刷新＝放弃未保存草稿：form 与已保存基线一并重置为最新配置
      setState(next);
      setSticky(next.config);
      setForm(toForm(next.config));
      showNotice("已刷新最新配置（未保存的修改已还原）。");
      setRefreshTick((tick) => tick + 1);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "刷新失败");
    } finally {
      const elapsed = Date.now() - startedAt;
      if (elapsed < SPIN_MIN_MS) {
        await new Promise((resolve) => window.setTimeout(resolve, SPIN_MIN_MS - elapsed));
      }
      setRefreshing(false);
    }
  };

  const update = <K extends keyof FormValue>(key: K, value: FormValue[K]) => {
    setForm((current) => (current ? { ...current, [key]: value } : current));
    setNotice("");
  };

  const providers = state?.models?.groups ?? [];

  const modelOptions = useMemo(() => {
    if (!form?.defaultProvider || !state?.models) return [];
    return state.models.groups.find((g) => g.id === form.defaultProvider)?.models ?? [];
  }, [form?.defaultProvider, state]);

  /** 目录读取成功才做失效判定：目录故障时不能把有效配置误标成不可用 */
  const hasCatalog = Boolean(state?.models);
  const staleProvider =
    hasCatalog && Boolean(form?.defaultProvider) && !providers.some((g) => g.id === form?.defaultProvider);
  const staleModel =
    hasCatalog && Boolean(form?.defaultModel) && !modelOptions.some((model) => model.id === form?.defaultModel);

  /** 兜底渠道的模型列表（与默认模型完全独立，互不联动） */
  const fallbackModelOptions = useMemo(() => {
    if (!form?.fallbackProvider || !state?.models) return [];
    return state.models.groups.find((g) => g.id === form.fallbackProvider)?.models ?? [];
  }, [form?.fallbackProvider, state]);

  // 兜底渠道/模型允许 null（未配置），未配置不算失效；只判「已配置但目录里没有」
  const staleFallbackProvider =
    hasCatalog && Boolean(form?.fallbackProvider) && !providers.some((g) => g.id === form?.fallbackProvider);
  const staleFallbackModel =
    hasCatalog && Boolean(form?.fallbackModel) && !fallbackModelOptions.some((model) => model.id === form?.fallbackModel);

  // 复用有效期 / 卡死熔断都以「0 = 不限制」为底层语义，这里换算成开关状态供 UI 使用
  const reuseMinutes = Number(form?.reuseMaxIdleMinutes) || 0;
  const reuseLimitEnabled = reuseMinutes > 0;
  const stallSeconds = Number(form?.defaultStallTimeoutSec) || 0;
  const stallEnabled = stallSeconds > 0;

  /**
   * 预设下拉选项：以 DSH 实时列表为准，与内置四预设按 id 去重合并（实时名优先），
   * 并保留配置里的自定义 preset ID，避免切换时丢失既有取值。
   */
  const presetOptionRows = useMemo(() => {
    const rows = new Map<string, { id: string; label: string }>();
    for (const [id, meta] of Object.entries(BUILTIN_PRESETS)) {
      rows.set(id, { id, label: meta.name });
    }
    for (const preset of state?.presets ?? []) {
      const builtin = BUILTIN_PRESETS[preset.id as keyof typeof BUILTIN_PRESETS];
      rows.set(preset.id, { id: preset.id, label: preset.name || builtin?.name || preset.id });
    }
    const current = form?.defaultAgentPreset?.trim();
    if (current && !rows.has(current)) rows.set(current, { id: current, label: "自定义预设" });
    return [...rows.values()];
  }, [state?.presets, form?.defaultAgentPreset]);

  /** 实际生效的报告目录：留空时用后端解析出的默认目录 */
  const effectiveReportDir = form?.reportDir.trim() || state?.reports?.dir || "~/.dsh/live-bridge-reports";

  /** 当前平台路径分隔符（由后端返回，前端绝不硬编码反斜杠） */
  const pathSep = state?.reports?.sep || "/";

  /**
   * 报告落点示例：按当前表单实时渲染一个示意文件名，
   * 开启分组时附带 `<工作区>` 层级，段落间用后端返回的当前平台分隔符拼接。
   */
  const reportExamplePath = useMemo(() => {
    const template = form?.reportFileNameTemplate.trim() || DEFAULT_REPORT_TEMPLATE;
    const stamp = "20260101-0930-000";
    const rendered = template
      .replaceAll("{sessionId}", "session-xxxx")
      .replaceAll("{timestamp}", stamp)
      .replaceAll("{date}", stamp.slice(0, 8))
      .replaceAll("{title}", "report");
    const fileName = /\.[A-Za-z0-9]{1,8}$/.test(rendered) ? rendered : `${rendered}.md`;
    const base = effectiveReportDir.replace(/[\\/]+$/u, "");
    return form?.reportGroupByWorkspace
      ? [base, "<工作区>", fileName].join(pathSep)
      : [base, fileName].join(pathSep);
  }, [form?.reportFileNameTemplate, form?.reportGroupByWorkspace, effectiveReportDir, pathSep]);

  /** 是否有未保存修改（比较归一化后的配置与已保存基线） */
  const dirty = useMemo(() => {
    if (!form || !sticky) return false;
    return JSON.stringify(fromForm(form, sticky)) !== JSON.stringify(sticky);
  }, [form, sticky]);

  const save = async () => {
    if (!form || !sticky) return;
    setBusy("save");
    setError("");
    setNotice("");
    try {
      const payload = await api.saveConfig(fromForm(form, sticky));
      setSticky(payload.config);
      setForm(toForm(payload.config));
      setState((current) =>
        current ? { ...current, config: payload.config, configSources: payload.sources, configFile: payload.file } : current,
      );
      showNotice("已保存并即时生效。");
      await refreshSilently();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "设置保存失败");
    } finally {
      setBusy(null);
    }
  };

  const restoreDefaults = async () => {
    if (busy) return;
    if (!confirm("reset")) return;
    setBusy("reset");
    setError("");
    setNotice("");
    try {
      const payload = await api.resetConfig();
      setSticky(payload.config);
      setForm(toForm(payload.config));
      showNotice("已将所有设置恢复为默认配置并立即生效。");
      await refreshSilently();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "恢复默认失败");
    } finally {
      setBusy(null);
    }
  };

  /**
   * 在系统文件管理器中打开报告目录。
   * 输入框里填了路径就打开该路径（后端做与保存相同的安全校验），留空则打开当前生效目录；
   * 失败时把后端返回的真实错误原样显示在错误条，绝不静默。
   */
  const openReportDir = async () => {
    if (busy) return;
    setBusy("open-dir");
    setError("");
    setNotice("");
    const pendingDir = form?.reportDir.trim() || "";
    try {
      const payload = await api.openReportsDir(pendingDir || undefined);
      showNotice(`已在文件管理器中打开报告目录：${payload.dir}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "打开目录失败");
    } finally {
      setBusy(null);
    }
  };

  const clearConvMap = async () => {
    if (busy) return;
    if (!confirm("conv-map")) return;
    setBusy("conv-map");
    setError("");
    setNotice("");
    try {
      const payload = await api.clearConvMap();
      showNotice(`已清空会话复用缓存（移除 ${payload.removedEntries} 条）。`);
      await refreshSilently();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "清空缓存失败");
    } finally {
      setBusy(null);
    }
  };

  const clearReports = async () => {
    if (busy) return;
    if (!confirm("reports")) return;
    setBusy("reports");
    setError("");
    setNotice("");
    try {
      const payload = await api.clearReports();
      showNotice(`已清理 ${payload.deletedFiles} 份报告，释放 ${formatBytes(payload.freedBytes)}。`);
      await refreshSilently();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "清理报告失败");
    } finally {
      setBusy(null);
    }
  };

  const cancelTask = async (sessionId: string) => {
    if (busy) return;
    setBusy(`cancel:${sessionId}`);
    setError("");
    setNotice("");
    try {
      const payload = await api.cancelTask(sessionId);
      showNotice(payload.lockReleased ? `已中止会话 ${sessionId}。` : `已发送中止指令给 ${sessionId}。`);
      await refreshSilently();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "中止任务失败");
    } finally {
      setBusy(null);
    }
  };

  const installHostTarget = async (host: HostId | "all", label: string) => {
    if (busy) return;
    setBusy(`host-install:${host}`);
    setError("");
    setNotice("");
    try {
      const payload = await api.installHost(host);
      setState((current) => (current ? { ...current, hosts: payload.hosts } : current));
      showNotice(`已为 ${label} 写入 MCP 与编排技能配置，请重启对应客户端生效。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : `接入 ${label} 失败`);
    } finally {
      setBusy(null);
    }
  };

  const uninstallHostTarget = async (host: HostId, label: string) => {
    if (busy) return;
    setBusy(`host-uninstall:${host}`);
    setError("");
    setNotice("");
    try {
      const payload = await api.uninstallHost(host);
      setState((current) => (current ? { ...current, hosts: payload.hosts } : current));
      showNotice(`已移除 ${label} 的 MCP 与编排技能接入配置。`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : `移除 ${label} 配置失败`);
    } finally {
      setBusy(null);
    }
  };

  if (loading || !form || !state) {
    return <div className="lb-settings"><p className="lb-settings-muted">正在读取桥接状态…</p></div>;
  }

  const activeTasks = state.activeTasks ?? [];
  const cwdLocks = state.cwdLocks ?? [];
  const hosts: HostInstallRow[] = state.hosts ?? [];
  const hasActivity = activeTasks.length > 0 || cwdLocks.length > 0;
  const reportCount = state.reports?.fileCount ?? 0;
  const convCount = state.convMap?.count ?? 0;

  const describeHostState = (host: HostInstallRow): string => {
    const mcpLabel = host.mcpInstalled
      ? host.mcpUpToDate
        ? "MCP 已接入"
        : "MCP 路径需更新"
      : "MCP 未接入";
    const skillLabel = host.skillInstalled ? "技能已安装" : "技能未安装";
    const envHint = host.detected ? "已检测到本机目录" : "未检测到配置目录（接入时将自动创建）";
    return `${mcpLabel} · ${skillLabel} · ${envHint} · ${host.configPath}`;
  };

  return (
    <div className="lb-settings">
      <header className="lb-header">
        {/* 标题+状态胶囊与操作按钮同处顶行；副标题独占下方整行，避免按钮被挤到第二行 */}
        <div className="lb-header-row">
          <h2>
            协同编排
            <span className="lb-pill" title={`${state.bridge.listenUrl} · v${state.bridge.version}`}>
              <span className="lb-pill-dot" aria-hidden="true" />
              在线 · {state.bridge.host}:{state.bridge.port} · v{state.bridge.version}
            </span>
          </h2>
          <div className="lb-header-actions">
            <button
              className={`lb-btn-ghost lb-btn-with-icon${refreshing ? " lb-spinning" : ""}`}
              type="button"
              onClick={() => void refresh()}
              disabled={refreshing || busy !== null}
              title="重新读取最新配置（会还原未保存的修改）"
            >
              <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M13.2 8a5.2 5.2 0 1 1-1.6-3.7" />
                <path d="M13.4 2.6v2.6h-2.6" />
              </svg>
              刷新
            </button>
            <button
              className={`lb-btn-primary${dirty ? " lb-btn-dirty" : ""}`}
              type="button"
              onClick={() => void save()}
              disabled={busy !== null || !dirty}
              title={dirty ? "存在未保存修改" : "没有未保存修改"}
            >
            {busy === "save" ? "保存中…" : "保存设置"}
            {dirty ? <span className="lb-dirty-dot" aria-hidden="true" /> : null}
          </button>
          </div>
        </div>
        <p className="lb-header-sub">管理外部编排端调用本机 DSH 的执行模型、会话复用与报告策略，保存后即时生效。</p>
      </header>

      {state.dsh.versionNotice && <p className="lb-banner"><span className="lb-banner-text">{state.dsh.versionNotice}</span></p>}
      {state.configIssues.length > 0 && (
        <p className="lb-banner lb-banner-danger"><span className="lb-banner-text">{state.configIssues.join("；")}</span></p>
      )}

      <div key={refreshTick} className={refreshTick > 0 ? "lb-body lb-body-refresh" : "lb-body"}>
      {hosts.length > 0 && (
        <Group title="编排端一键接入">
          {hosts.map((host) => {
            const fullyReady = host.mcpInstalled && host.mcpUpToDate && host.skillInstalled;
            const installLabel = !host.mcpInstalled
              ? "一键接入"
              : host.mcpUpToDate && host.skillInstalled
                ? "重新写入"
                : "更新配置";
            return (
              <Cell key={host.id} title={host.name} note={describeHostState(host)}>
                <div className="lb-host-actions">
                  <button
                    className={`lb-btn-tiny${fullyReady ? "" : " lb-btn-accent-tiny"}`}
                    type="button"
                    onClick={() => void installHostTarget(host.id, host.name)}
                    disabled={busy !== null}
                  >
                    {busy === `host-install:${host.id}` ? "写入中…" : installLabel}
                  </button>
                  {(host.mcpInstalled || host.skillInstalled) && (
                    <button
                      className="lb-btn-tiny lb-btn-danger"
                      type="button"
                      onClick={() => void uninstallHostTarget(host.id, host.name)}
                      disabled={busy !== null}
                    >
                      {busy === `host-uninstall:${host.id}` ? "移除中…" : "移除"}
                    </button>
                  )}
                </div>
              </Cell>
            );
          })}
          {state.serverPath && (
            <Cell
              title="MCP 服务入口（stdio）"
              note={<span className="lb-host-path">{state.serverPath}</span>}
            />
          )}
        </Group>
      )}
      <Group title="执行模型与预设">
        <Cell
          title="默认模型渠道"
          note={
            state.desktopDefaultModel
              ? `仅新建会话生效 · 当前默认 ${state.desktopDefaultModel.provider}/${state.desktopDefaultModel.model}`
              : "仅新建会话生效"
          }
        >
          <IosSelect
            ariaLabel="默认模型渠道"
            value={form.defaultProvider ?? ""}
            options={[
              { value: "", label: "跟随 DSH 默认" },
              ...(staleProvider
                ? [{ value: form.defaultProvider ?? "", label: `${form.defaultProvider}（当前不可用）`, invalid: true }]
                : []),
              ...providers.map((group) => ({ value: group.id, label: `${group.name}（${group.id}）` })),
            ]}
            onChange={(next) => {
              update("defaultProvider", next);
              update("defaultModel", "");
            }}
          />
        </Cell>
        {staleProvider && (
          <p className="lb-inline-alert">
            渠道「{form.defaultProvider}」已不在 DSH 模型目录中，新建会话会回退桌面端默认模型，请重新选择。
          </p>
        )}
        <Cell title="默认执行模型" note="续聊沿用会话当前模型">
          {modelOptions.length > 0 || staleModel ? (
            <IosSelect
              ariaLabel="默认执行模型"
              value={form.defaultModel ?? ""}
              options={[
                { value: "", label: "跟随 DSH 默认" },
                ...(staleModel
                  ? [{ value: form.defaultModel ?? "", label: `${form.defaultModel}（当前不可用）`, invalid: true }]
                  : []),
                ...modelOptions.map((model) => ({ value: model.id, label: model.name || model.id })),
              ]}
              onChange={(next) => update("defaultModel", next)}
            />
          ) : (
            <input
              className="lb-input-select-width"
              value={form.defaultModel ?? ""}
              placeholder="留空 = 跟随 DSH 默认"
              maxLength={200}
              onChange={(event) => update("defaultModel", event.target.value)}
            />
          )}
        </Cell>
        {staleModel && (
          <p className="lb-inline-alert">
            模型「{form.defaultModel}」已不在 DSH 模型目录中，新建会话会回退桌面端默认模型，请重新选择。
          </p>
        )}
        <Cell title="默认推理强度" note="仅新建会话时套用">
          <IosSelect
            ariaLabel="默认推理强度"
            value={form.defaultReasoningEffort ?? ""}
            options={REASONING_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
            onChange={(next) => update("defaultReasoningEffort", next)}
          />
        </Cell>
        <Cell title="默认 Agent 预设" note={state.presetsDefaultId ? `DSH 当前默认：${state.presetsDefaultId}` : undefined}>
          <IosSelect
            ariaLabel="默认 Agent 预设"
            value={form.defaultAgentPreset}
            options={presetOptionRows.map((row) => ({
              value: row.id,
              label: `${row.id} · ${row.label}`,
            }))}
            onChange={(next) => update("defaultAgentPreset", next)}
          />
        </Cell>
        {state.presetsError && <p className="lb-inline-alert lb-inline-alert-muted">{state.presetsError}</p>}
        {state.modelsError && <p className="lb-inline-alert lb-inline-alert-muted">模型目录读取失败：{state.modelsError}</p>}
      </Group>

      <Group title="应急兜底模型">
        <Cell
          title="额度/限流应急兜底"
          note="仅在当前模型无法继续（额度/限流/鉴权/过载/网络等）时自动启用；正常执行仍用上方「默认模型」，两者互不影响"
        >
          <Toggle
            checked={form.fallbackEnabled}
            onChange={(next) => update("fallbackEnabled", next)}
            label="额度/限流应急兜底"
          />
        </Cell>
        {!form.fallbackEnabled && (
          <p className="lb-inline-alert lb-inline-alert-muted">当前未启用：遭遇额度/限流/鉴权/过载/网络等错误时不会自动降级。</p>
        )}
        <p className="lb-inline-alert lb-inline-alert-muted">
          兜底渠道/模型未配置时不会自动降级，请选择本机 DSH 模型目录中真实存在的渠道与模型
        </p>
        <Cell title="兜底模型渠道" note="默认模型无法继续时改用的渠道">
          <IosSelect
            ariaLabel="兜底模型渠道"
            value={form.fallbackProvider ?? ""}
            options={[
              { value: "", label: "未配置（不自动降级）" },
              ...(staleFallbackProvider && form.fallbackProvider
                ? [{ value: form.fallbackProvider, label: `${form.fallbackProvider}（当前不可用）`, invalid: true }]
                : []),
              ...providers.map((group) => ({ value: group.id, label: `${group.name}（${group.id}）` })),
            ]}
            onChange={(next) => {
              if (!next) {
                // 切到「未配置」：渠道与模型一并清空，避免留下指向旧渠道的孤儿模型
                update("fallbackProvider", null);
                update("fallbackModel", null);
                return;
              }
              update("fallbackProvider", next);
              // 渠道变化后旧模型必然不匹配：直接选中新渠道的第一个可用模型
              update(
                "fallbackModel",
                state.models?.groups.find((group) => group.id === next)?.models[0]?.id ?? null,
              );
            }}
          />
        </Cell>
        {staleFallbackProvider && (
          <p className="lb-inline-alert">
            应急兜底模型渠道「{form.fallbackProvider}」已不在 DSH 模型目录中，将不会自动降级，请重新选择。
          </p>
        )}
        <Cell title="兜底执行模型" note="降级后的推理强度跟随下方设置">
          {/* 渠道未配置时禁用，避免选出无渠道可归属的模型 */}
          <IosSelect
            ariaLabel="兜底执行模型"
            value={form.fallbackModel ?? ""}
            disabled={!form.fallbackProvider}
            title={form.fallbackProvider ? undefined : "请先选择兜底模型渠道"}
            options={[
              { value: "", label: "未配置（不自动降级）" },
              ...(form.fallbackProvider && !staleFallbackProvider
                ? fallbackModelOptions.map((model) => ({ value: model.id, label: model.name || model.id }))
                : []),
              ...(staleFallbackModel && form.fallbackModel
                ? [{ value: form.fallbackModel, label: `${form.fallbackModel}（当前不可用）`, invalid: true }]
                : []),
            ]}
            onChange={(next) => update("fallbackModel", next ? next : null)}
          />
        </Cell>
        {!form.fallbackProvider && (
          <p className="lb-inline-alert lb-inline-alert-muted">
            尚未选择兜底渠道，暂不能选择兜底模型；请先在上方「兜底模型渠道」中选择。
          </p>
        )}
        {staleFallbackModel && (
          <p className="lb-inline-alert">
            应急兜底模型「{form.fallbackModel}」已不在 DSH 模型目录中，将不会自动降级，请重新选择。
          </p>
        )}
        <Cell title="兜底推理强度" note="仅降级到兜底模型时套用，不影响默认模型">
          <IosSelect
            ariaLabel="兜底推理强度"
            value={form.fallbackReasoningEffort}
            options={REASONING_OPTIONS.filter((option) => option.value !== "").map((option) => ({
              value: option.value,
              label: option.label,
            }))}
            onChange={(next) => update("fallbackReasoningEffort", next)}
          />
        </Cell>
      </Group>

      <Group title="会话复用与来源">
        <Cell title="自动复用空闲会话" note="关闭后每次派发都新建会话">
          <Toggle
            checked={form.autoReuseSession}
            onChange={(next) => update("autoReuseSession", next)}
            label="自动复用空闲会话"
          />
        </Cell>
        {/* 自动复用关闭时有效期无意义，整块收起 */}
        {form.autoReuseSession && (
          <>
            <Cell title="限制复用有效期" note="关闭时不限空闲时长；开启后超期自动新建会话">
              <Toggle
                checked={reuseLimitEnabled}
                onChange={(next) => update("reuseMaxIdleMinutes", next ? String(reuseMinutes || REUSE_DEFAULT_MINUTES) : "0")}
                label="限制复用有效期"
              />
            </Cell>
            {reuseLimitEnabled && (
              <div className="lb-chips">
                {REUSE_PRESETS.map((preset) => (
                  <button
                    key={preset.minutes}
                    type="button"
                    className={`lb-chip${reuseMinutes === preset.minutes ? " lb-chip-active" : ""}`}
                    onClick={() => update("reuseMaxIdleMinutes", String(preset.minutes))}
                  >
                    {preset.label}
                  </button>
                ))}
                <input
                  type="number"
                  min={1}
                  max={525600}
                  className="lb-input-num lb-chip-input"
                  value={form.reuseMaxIdleMinutes}
                  aria-label="复用有效期分钟数"
                  onChange={(event) => update("reuseMaxIdleMinutes", event.target.value)}
                />
                <span className="lb-unit">分钟</span>
              </div>
            )}
          </>
        )}
        <Cell title="自动创建工作区" note="cwd 未建工作区时自动创建">
          <Toggle
            checked={form.autoCreateWorkspace}
            onChange={(next) => update("autoCreateWorkspace", next)}
            label="自动创建工作区"
          />
        </Cell>
        <Cell title="默认来源标识" note="标题形如 <标题> <来源>:<会话ID>（如 修复登录 Antigravity:xxx）">
          <input
            className="lb-input-select-width"
            value={form.defaultSourceHost}
            maxLength={64}
            placeholder="Antigravity"
            onChange={(event) => update("defaultSourceHost", event.target.value)}
          />
        </Cell>
      </Group>

      <Group title="超时与报告落盘">
        <Cell title="同步等待上限" note="30 ~ 3600 秒">
          <input
            type="number"
            min={30}
            max={3600}
            className="lb-input-num"
            value={form.defaultTimeoutSec}
            onChange={(event) => update("defaultTimeoutSec", event.target.value)}
          />
          <span className="lb-unit">秒</span>
        </Cell>
        <Cell title="卡死熔断保护" note="开启后，仅当主会话及子代理树、活跃后台任务均长时间无新进展时回报 STALLED，不强杀会话">
          <Toggle
            checked={stallEnabled}
            onChange={(next) => update("defaultStallTimeoutSec", next ? String(stallSeconds || STALL_DEFAULT_SEC) : "0")}
            label="卡死熔断保护"
          />
        </Cell>
        {stallEnabled && (
          <div className="lb-chips">
            {STALL_PRESETS.map((preset) => (
              <button
                key={preset.seconds}
                type="button"
                className={`lb-chip${stallSeconds === preset.seconds ? " lb-chip-active" : ""}`}
                onClick={() => update("defaultStallTimeoutSec", String(preset.seconds))}
              >
                {preset.label}
              </button>
            ))}
            <input
              type="number"
              min={10}
              max={3600}
              className="lb-input-num lb-chip-input"
              value={form.defaultStallTimeoutSec}
              aria-label="卡死熔断秒数"
              onChange={(event) => update("defaultStallTimeoutSec", event.target.value)}
            />
            <span className="lb-unit">秒</span>
          </div>
        )}
        <Cell title="内联摘要上限" note="1000 ~ 200000 字符">
          <input
            type="number"
            min={1000}
            max={200000}
            className="lb-input-num"
            value={form.inlineSummaryLimit}
            onChange={(event) => update("inlineSummaryLimit", event.target.value)}
          />
          <span className="lb-unit">字符</span>
        </Cell>
        <Cell
          title="超长报告目录"
          note={<span className="lb-path-note">留空使用 {state.reports?.dir || "~/.dsh/live-bridge-reports"}</span>}
        >
          <div className="lb-input-with-action">
            <input
              className="lb-input-path"
              value={form.reportDir}
              placeholder="留空 = ~/.dsh/live-bridge-reports"
              maxLength={512}
              onChange={(event) => update("reportDir", event.target.value)}
            />
            <button
              className="lb-btn-tiny lb-btn-with-icon"
              type="button"
              onClick={() => void openReportDir()}
              disabled={busy !== null}
              title="在系统文件管理器中打开报告目录"
            >
              <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M1.8 4.2h4l1.2 1.6h6.2c.5 0 .8.4.8.9v5.6c0 .5-.3.9-.8.9H2.6c-.5 0-.8-.4-.8-.9V4.2Z" />
              </svg>
              {busy === "open-dir" ? "打开中" : "打开目录"}
            </button>
          </div>
        </Cell>
        <Cell title="按工作区分子目录" note="例如 my-project 的报告落到 <报告目录>/my-project/ 下">
          <Toggle
            checked={form.reportGroupByWorkspace}
            onChange={(next) => update("reportGroupByWorkspace", next)}
            label="按工作区分子目录"
          />
        </Cell>
        <Cell title="报告文件名模板" note={<span className="lb-path-note">可用 {"{sessionId}"} {"{timestamp}"} {"{date}"} {"{title}"}</span>}>
          <input
            className="lb-input-path"
            value={form.reportFileNameTemplate}
            placeholder={DEFAULT_REPORT_TEMPLATE}
            maxLength={200}
            onChange={(event) => update("reportFileNameTemplate", event.target.value)}
          />
        </Cell>
        <Cell title="默认访问模式" note="控制同目录多任务并发策略">
          <IosSelect
            ariaLabel="默认访问模式"
            value={form.defaultAccessMode}
            options={[
              {
                value: "write",
                label: "读写模式（write）",
                hint: "可修改文件；同目录写操作互斥，不阻塞只读并发",
              },
              {
                value: "read-only",
                label: "只读模式（read-only）",
                hint: "禁止修改文件；支持同目录多任务并发排查",
              },
            ]}
            onChange={(next) => update("defaultAccessMode", next as AccessMode)}
          />
        </Cell>
        <p className="lb-row-footnote">
          报告落点：<code className="lb-inline-code">{reportExamplePath}</code>
        </p>
        <Cell title="报告最多保留份数" note="超长报告超出此份数时自动删除最旧文件，避免占满磁盘">
          <input
            type="number"
            min={10}
            max={2000}
            className="lb-input-num"
            value={form.maxReportFiles}
            onChange={(event) => update("maxReportFiles", event.target.value)}
          />
          <span className="lb-unit">份</span>
        </Cell>
        <Cell title="复用映射最多保留" note="会话关联索引的最大记录数，仅用于自动续写匹配，不删 DSH 会话">
          <input
            type="number"
            min={20}
            max={2000}
            className="lb-input-num"
            value={form.maxConvMapEntries}
            onChange={(event) => update("maxConvMapEntries", event.target.value)}
          />
          <span className="lb-unit">条</span>
        </Cell>
      </Group>

      <Group title="运行与维护">
        {hasActivity ? (
          <>
            {activeTasks.map((task) => (
              <div className="lb-cell" key={task.sessionId}>
                <div className="lb-cell-text">
                  <span className="lb-cell-title">{task.title || task.sessionId}</span>
                  <span className="lb-cell-note">
                    {task.accessMode === "write" ? "写锁独占" : "只读并发"} · {formatDuration(task.elapsedMs)}
                    {task.activeSubagentCount ? ` · ${task.activeSubagentCount} 个子代理运行中` : ""}
                    {task.activeJobCount ? ` · ${task.activeJobCount} 个后台任务` : ""}
                    {task.pendingInputCount ? " · 等待桌面端确认" : ""}
                    {task.stalled ? ` · 已卡顿 ${task.idleSec}s` : ""}
                  </span>
                </div>
                <div className="lb-cell-control">
                  <button
                    className="lb-btn-tiny lb-btn-danger"
                    type="button"
                    onClick={() => void cancelTask(task.sessionId)}
                    disabled={busy !== null}
                  >
                    {busy === `cancel:${task.sessionId}` ? "中止中…" : "中止"}
                  </button>
                </div>
              </div>
            ))}
            {cwdLocks.length > 0 && (
              <div className="lb-cell">
                <div className="lb-cell-text">
                  <span className="lb-cell-title">目录写锁</span>
                  <span className="lb-cell-note">{cwdLocks.map((lock) => lock.cwd).join("；")}</span>
                </div>
              </div>
            )}
          </>
        ) : (
          <div className="lb-cell">
            <div className="lb-cell-text">
              <span className="lb-cell-title lb-ok">
                <span className="lb-pill-dot" aria-hidden="true" />
                当前空闲，无运行中任务
              </span>
            </div>
          </div>
        )}
        <div className="lb-cell">
          <div className="lb-cell-text">
            <span className="lb-cell-title">清空会话复用缓存</span>
            <span className="lb-cell-note">仅清空关联索引，不会删除 DSH 历史会话 · 当前 {convCount} 条</span>
          </div>
          <div className="lb-cell-control">
            <button
              className={`lb-btn-tiny${armed === "conv-map" ? " lb-btn-danger" : ""}`}
              type="button"
              onClick={() => void clearConvMap()}
              disabled={busy !== null}
            >
              {armed === "conv-map" ? "确认清空" : "清空"}
            </button>
          </div>
        </div>
        <div className="lb-cell">
          <div className="lb-cell-text">
            <span className="lb-cell-title">清理落盘报告</span>
            <span className="lb-cell-note">当前 {reportCount} 份 · {formatBytes(state.reports?.totalBytes ?? 0)}</span>
          </div>
          <div className="lb-cell-control">
            <button
              className={`lb-btn-tiny${armed === "reports" ? " lb-btn-danger" : ""}`}
              type="button"
              onClick={() => void clearReports()}
              disabled={busy !== null}
            >
              {armed === "reports" ? "确认清理" : "清理"}
            </button>
          </div>
        </div>
        <div className="lb-cell">
          <div className="lb-cell-text">
            <span className="lb-cell-title">恢复默认配置</span>
            <span className="lb-cell-note">将本页所有设置重置为初始默认值</span>
          </div>
          <div className="lb-cell-control">
            <button
              className="lb-btn-tiny lb-btn-danger"
              type="button"
              onClick={() => void restoreDefaults()}
              disabled={busy !== null}
            >
              {armed === "reset" ? "确认重置" : "恢复"}
            </button>
          </div>
        </div>
      </Group>

      <p className="lb-footer">
        配置文件 {state.configFile.path} · 监听端口由插件 cordis.patch.yml 管理，此处仅展示。
      </p>
      </div>

      {error && (
        <p className="lb-banner lb-banner-danger" role="alert">
          <span className="lb-banner-text">{error}</span>
        </p>
      )}
      {notice && (
        <p className="lb-banner lb-banner-ok" role="status" key={`notice-${noticeKey}`}>
          <span className="lb-banner-icon" aria-hidden="true">
            <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
              <path d="m3 8.4 3.2 3.2L13 4.8" />
            </svg>
          </span>
          <span className="lb-banner-text">{notice}</span>
        </p>
      )}
    </div>
  );
}
