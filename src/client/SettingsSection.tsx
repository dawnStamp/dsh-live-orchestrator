import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api } from "./api.ts";
import { IosSelect } from "./IosSelect.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import type {
  AccessMode,
  BridgeConfig,
  HeadlessMode,
  HostId,
  HostInstallRow,
  UiState,
} from "../shared/types.ts";

/**
 * DSH 内置五预设的展示名（与 DSH 客户端 i18n 及后端 BUILTIN_AGENT_PRESETS 一致）。
 * 预设声明本身不带 name，这里用于补全展示名及后端读取失败时兜底。
 */
const BUILTIN_PRESETS = {
  standard: { name: "标准模式", description: "处理代码、文件和资料，适合大多数任务。" },
  chat: { name: "聊天模式", description: "接近 DeepSeek 网页端的对话体验，仅按需联网搜索，不读写本地文件或执行命令。" },
  ptc: { name: "PTC 模式", description: "包含标准模式的全部能力，更适合批量调用工具并汇总结果的任务。" },
  minimal: { name: "极简模式", description: "仅终端与图片读取工具，支持上下文压缩，适合对比基础表现。" },
  cordis: { name: "创造模式", description: "在标准能力之上增加运行时检查，用于创建插件与专属预设。" },
} as const;

/** 报告文件名默认模板（与后端一致） */
const DEFAULT_REPORT_TEMPLATE = "{sessionId}-{timestamp}.md";

/** 复用有效期、待审批快速唤醒、卡死熔断与流式保活开启时的默认值 */
const REUSE_DEFAULT_MINUTES = 120;
const PENDING_INPUT_DEFAULT_SEC = 10;
const STALL_DEFAULT_SEC = 180;
const STREAM_HEARTBEAT_FALLBACK_SEC = 90;

/** 与 lib/config-store.js 的自动对半规则保持一致，供设置页实时展示 */
function resolveEffectiveStreamHeartbeatSec(streamHeartbeatSec: number | null, stallTimeoutSec: number): number {
  if (streamHeartbeatSec !== null) {
    const manual = Number(streamHeartbeatSec);
    if (Number.isFinite(manual)) return Math.max(0, Math.min(1800, Math.round(manual)));
  }
  const stall = Number(stallTimeoutSec);
  if (Number.isFinite(stall) && stall > 0) {
    return Math.max(1, Math.min(1800, Math.floor(stall / 2)));
  }
  return STREAM_HEARTBEAT_FALLBACK_SEC;
}

/** 与后端 computeScaledOffloadPreview 一致的等比首尾预览估算，供设置页实时展示 */
function calcOffloadPreview(limit: number): { head: number; tail: number; total: number } {
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.round(limit) : 8000;
  const step = safeLimit >= 8000 ? 500 : 100;
  const snap = (v: number) => Math.max(200, Math.round(v / step) * step);
  const head = Math.min(snap(safeLimit * 0.375), Math.floor(safeLimit * 0.45));
  const tail = Math.min(snap(safeLimit * 0.425), Math.floor(safeLimit * 0.5));
  return { head, tail, total: head + tail };
}

/** 超长回复自动存盘的直观档位（落盘时首尾预览随上限等比例缩放） */
const SUMMARY_LIMIT_PRESETS: Array<{ value: string; label: string; hint: string }> = [
  { value: "4000", label: "精简（约 4 千字符）", hint: "落盘预览：头 1,500 + 尾 1,700（共 3,200 字符）" },
  { value: "8000", label: "标准（约 8 千字符 · 推荐）", hint: "落盘预览：头 3,000 + 尾 3,500（共 6,500 字符）" },
  { value: "12000", label: "较宽（约 1.2 万字符）", hint: "落盘预览：头 4,500 + 尾 5,000（共 9,500 字符）" },
  { value: "16000", label: "宽松（约 1.6 万字符）", hint: "落盘预览：头 6,000 + 尾 7,000（共 13,000 字符）" },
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
  | "pendingInputNotifySec"
  | "streamHeartbeatSec"
  | "inlineSummaryLimit"
  | "offloadHeadChars"
  | "offloadTailChars"
  | "maxReportFiles"
  | "maxConvMapEntries"
  | "headlessIdleMinutes";

type FormValue = Omit<BridgeConfig, NumericField> & Record<NumericField, string>;

function toForm(config: BridgeConfig): FormValue {
  return {
    ...config,
    reuseMaxIdleMinutes: String(config.reuseMaxIdleMinutes),
    defaultTimeoutSec: String(config.defaultTimeoutSec),
    defaultStallTimeoutSec: String(config.defaultStallTimeoutSec),
    pendingInputNotifySec: String(config.pendingInputNotifySec ?? PENDING_INPUT_DEFAULT_SEC),
    streamHeartbeatSec:
      config.streamHeartbeatSec === null || config.streamHeartbeatSec === undefined
        ? ""
        : String(config.streamHeartbeatSec),
    inlineSummaryLimit: String(config.inlineSummaryLimit),
    offloadHeadChars: String(config.offloadHeadChars),
    offloadTailChars: String(config.offloadTailChars),
    maxReportFiles: String(config.maxReportFiles),
    maxConvMapEntries: String(config.maxConvMapEntries),
    headlessMode: config.headlessMode ?? "off",
    headlessIdleMinutes: String(config.headlessIdleMinutes ?? 10),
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
    defaultAgentPreset: form.defaultAgentPreset.trim() || sticky.defaultAgentPreset,
    autoReuseSession: form.autoReuseSession,
    reuseMaxIdleMinutes: num(form.reuseMaxIdleMinutes, sticky.reuseMaxIdleMinutes),
    autoCreateWorkspace: form.autoCreateWorkspace,
    defaultTimeoutSec: num(form.defaultTimeoutSec, sticky.defaultTimeoutSec),
    defaultStallTimeoutSec: num(form.defaultStallTimeoutSec, sticky.defaultStallTimeoutSec),
    pendingInputNotifySec: num(form.pendingInputNotifySec, sticky.pendingInputNotifySec ?? PENDING_INPUT_DEFAULT_SEC),
    streamHeartbeatSec:
      form.streamHeartbeatSec.trim() === ""
        ? null
        : num(form.streamHeartbeatSec, sticky.streamHeartbeatSec ?? STREAM_HEARTBEAT_FALLBACK_SEC),
    inlineSummaryLimit: num(form.inlineSummaryLimit, sticky.inlineSummaryLimit),
    includeSessionHistoryDefault: form.includeSessionHistoryDefault,
    defaultAccessMode: form.defaultAccessMode,
    reportDir: form.reportDir.trim(),
    reportFileNameTemplate: form.reportFileNameTemplate.trim() || DEFAULT_REPORT_TEMPLATE,
    reportGroupByWorkspace: form.reportGroupByWorkspace,
    offloadHeadChars: num(form.offloadHeadChars, sticky.offloadHeadChars),
    offloadTailChars: num(form.offloadTailChars, sticky.offloadTailChars),
    maxReportFiles: num(form.maxReportFiles, sticky.maxReportFiles),
    maxConvMapEntries: num(form.maxConvMapEntries, sticky.maxConvMapEntries),
    clientTimeZone: form.clientTimeZone.trim() || sticky.clientTimeZone,
    fallbackEnabled: form.fallbackEnabled,
    // 兜底渠道/模型留空即「未配置」（null，不自动降级），不再回填基线
    fallbackProvider: form.fallbackProvider?.trim() ? form.fallbackProvider.trim() : null,
    fallbackModel: form.fallbackModel?.trim() ? form.fallbackModel.trim() : null,
    // 兜底推理强度：空串/未选即 null（仅当前模型不支持思考等级时允许）；不给任何隐式回填，避免保存出用户没选过的档位
    fallbackReasoningEffort: form.fallbackReasoningEffort ? form.fallbackReasoningEffort : null,
    headlessMode: form.headlessMode || sticky.headlessMode || "off",
    headlessIdleMinutes: num(form.headlessIdleMinutes, sticky.headlessIdleMinutes ?? 10),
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
function Cell(props: { title: React.ReactNode; note?: React.ReactNode; children?: React.ReactNode }) {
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

/** 单位内嵌的紧凑数值输入框：与 32px 控件等高同圆角，避免单位外飘 */
function NumField(props: {
  value: string;
  unit: string;
  min: number;
  max: number;
  ariaLabel: string;
  wide?: boolean;
  onChange: (next: string) => void;
}) {
  return (
    <label className={`lb-num-field${props.wide ? " lb-num-field-wide" : ""}`}>
      <input
        type="number"
        min={props.min}
        max={props.max}
        className="lb-num-field-input"
        value={props.value}
        aria-label={props.ariaLabel}
        onChange={(event) => props.onChange(event.target.value)}
      />
      <span className="lb-num-field-unit">{props.unit}</span>
    </label>
  );
}

/** 把秒数格式化成易读的中文时长（如 10 秒、1 分 30 秒、10 分钟） */
function formatHumanDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "已关闭";
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded} 秒`;
  const m = Math.floor(rounded / 60);
  const s = rounded % 60;
  return s === 0 ? `${m} 分钟` : `${m} 分 ${s} 秒`;
}

/** 方案 F：细轨滑块时长项（支持按整数分钟或整数秒步进滑动，带填充进度条与可选开关） */
function DurationSliderCell(props: {
  title: string;
  note: string;
  valueSec: string;
  unit: "m" | "s";
  min: number;
  max: number;
  minLabel: string;
  maxLabel: string;
  enabled: boolean;
  canDisable?: boolean;
  onToggle?: (next: boolean) => void;
  onChangeSec: (nextSec: string) => void;
}) {
  const { title, note, valueSec, unit, min, max, minLabel, maxLabel, enabled, canDisable, onToggle, onChangeSec } = props;
  const rawSec = Number(valueSec) || 0;
  const unitVal = unit === "m" ? Math.round(rawSec / 60) : Math.round(rawSec);
  const sliderVal = Math.min(max, Math.max(min, unitVal || min));
  const pct = max > min ? ((sliderVal - min) / (max - min)) * 100 : 0;

  return (
    <div className="lb-slider-cell">
      <div className="lb-slider-head">
        <div className="lb-cell-text">
          <span className="lb-cell-title">{title}</span>
          <span className="lb-cell-note">{note}</span>
        </div>
        <div className="lb-slider-right">
          <span className={`lb-slider-value${enabled ? "" : " lb-slider-value-off"}`}>
            {enabled ? formatHumanDuration(rawSec) : "已关闭"}
          </span>
          {canDisable && onToggle && <Toggle checked={enabled} onChange={onToggle} label={title} />}
        </div>
      </div>
      {enabled && (
        <div className="lb-slider-track-row">
          <span className="lb-slider-bound">{minLabel}</span>
          <input
            type="range"
            className="lb-range"
            min={min}
            max={max}
            step={1}
            value={sliderVal}
            aria-label={title}
            style={{ "--lb-slider-pct": `${pct.toFixed(1)}%` } as React.CSSProperties}
            onChange={(event) => {
              const v = Number(event.target.value);
              onChangeSec(String(unit === "m" ? v * 60 : v));
            }}
          />
          <span className="lb-slider-bound">{maxLabel}</span>
        </div>
      )}
    </div>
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
  const [selectedHostId, setSelectedHostId] = useState("");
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
  /** 记住关闭流式保活前的取值：空串代表自动跟随，正整数字符串代表手动值 */
  const streamHeartbeatRestoreRef = useRef("");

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
      if (form) showNotice("已刷新最新配置（未保存的修改已还原）。");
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

  /**
   * 目录读取成功才让 ModelPicker 做失效判定，避免目录故障时把有效配置误标成不可用。
   * 默认与兜底两套配置由 ModelPicker 内部各自判定，失效原因统一走它的告警条。
   */
  const catalog = state?.models ?? null;
  const catalogError = catalog ? null : state?.modelsError ?? null;

  // 复用有效期 / 待审批快速唤醒 / 卡死熔断以显式 "0" 表示关闭；编辑中清空输入框不会误关开关
  const reuseMinutes = Number(form?.reuseMaxIdleMinutes) || 0;
  const reuseLimitEnabled = form !== null && form.reuseMaxIdleMinutes.trim() !== "0";
  const pendingInputSeconds = Number(form?.pendingInputNotifySec) || 0;
  const pendingInputEnabled = form !== null && form.pendingInputNotifySec.trim() !== "0";
  const stallSeconds = Number(form?.defaultStallTimeoutSec) || 0;
  const stallEnabled = form !== null && form.defaultStallTimeoutSec.trim() !== "0";
  const streamHeartbeatAuto = form !== null && form.streamHeartbeatSec.trim() === "";
  const streamHeartbeatSeconds = Number(form?.streamHeartbeatSec) || 0;
  const streamHeartbeatEnabled = form !== null && form.streamHeartbeatSec.trim() !== "0";
  const effectiveStreamHeartbeatSec = streamHeartbeatAuto
    ? resolveEffectiveStreamHeartbeatSec(null, stallSeconds)
    : streamHeartbeatSeconds;
  const streamHeartbeatSliderValue = streamHeartbeatAuto
    ? String(effectiveStreamHeartbeatSec)
    : form?.streamHeartbeatSec ?? "";

  /**
   * 预设下拉选项：宿主返回实时列表时以实时列表为准（避免旧版 DSH 出现宿主不存在的预设），
   * 仅在列表为空时回退内置五预设，并保留配置里的自定义 preset ID。
   */
  const presetOptionRows = useMemo(() => {
    const rows = new Map<string, { id: string; label: string }>();
    const livePresets = state?.presets ?? [];
    if (livePresets.length > 0) {
      for (const preset of livePresets) {
        const builtin = BUILTIN_PRESETS[preset.id as keyof typeof BUILTIN_PRESETS];
        rows.set(preset.id, { id: preset.id, label: preset.name || builtin?.name || preset.id });
      }
    } else {
      for (const [id, meta] of Object.entries(BUILTIN_PRESETS)) {
        rows.set(id, { id, label: meta.name });
      }
    }
    const current = form?.defaultAgentPreset?.trim();
    if (current && !rows.has(current)) rows.set(current, { id: current, label: "自定义预设" });
    return [...rows.values()];
  }, [state?.presets, form?.defaultAgentPreset]);

  /** 超长回复自动存盘档位选项：兼容保留配置文件中已有的非预设自定义值 */
  const summaryLimitOptions = useMemo(() => {
    const current = form?.inlineSummaryLimit.trim() || "";
    if (!current || SUMMARY_LIMIT_PRESETS.some((item) => item.value === current)) {
      return SUMMARY_LIMIT_PRESETS;
    }
    return [
      ...SUMMARY_LIMIT_PRESETS,
      { value: current, label: `自定义（${current} 字符）`, hint: "沿用当前配置文件中的自定义阈值" },
    ];
  }, [form?.inlineSummaryLimit]);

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

  /** 是否有未保存修改（按字段逐键严格比较，不受属性顺序影响） */
  const dirty = useMemo(() => {
    if (!form || !sticky) return false;
    return !isSameConfig(fromForm(form, sticky), sticky);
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

  if (loading) {
    return <div className="lb-settings"><p className="lb-settings-muted">正在读取桥接状态…</p></div>;
  }
  if (!form || !state) {
    return (
      <div className="lb-settings">
        <div className="lb-banner lb-banner-danger" role="alert">
          <span className="lb-banner-text">{refreshing ? "正在读取桥接状态…" : error || "桥接状态读取失败"}</span>
          <button type="button" className="lb-btn-tiny" disabled={refreshing} onClick={() => void refresh()}>
            重试
          </button>
        </div>
      </div>
    );
  }

  const activeTasks = state.activeTasks ?? [];
  const cwdLocks = state.cwdLocks ?? [];
  const hosts: HostInstallRow[] = state.hosts ?? [];
  // 未手动切换时，优先默认选中已接入或已检测到本机目录的客户端
  const host =
    hosts.find((item) => item.id === selectedHostId) ??
    hosts.find((item) => item.mcpInstalled || item.skillInstalled) ??
    hosts.find((item) => item.detected) ??
    hosts[0];
  const fullyReady = host?.mcpInstalled && host.mcpUpToDate && host.skillInstalled;
  const installLabel = !host?.mcpInstalled ? "一键接入" : fullyReady ? "重新写入" : "更新配置";
  const hasActivity = activeTasks.length > 0 || cwdLocks.length > 0;
  const reportCount = state.reports?.fileCount ?? 0;
  const convCount = state.convMap?.count ?? 0;

  const hostsOverview = hosts
    .map((item) => {
      const shortName = item.id === "antigravity" ? "Antigravity" : item.id === "codex" ? "Codex" : item.name;
      const ready = item.mcpInstalled && item.mcpUpToDate && item.skillInstalled;
      const status = ready
        ? "已就绪"
        : item.mcpInstalled || item.skillInstalled
          ? "待更新"
          : "未接入";
      return `${shortName} ${status}`;
    })
    .join(" · ");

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
      </header>

      {state.dsh.versionNotice && <p className="lb-banner"><span className="lb-banner-text">{state.dsh.versionNotice}</span></p>}
      {state.configIssues.length > 0 && (
        <p className="lb-banner lb-banner-danger"><span className="lb-banner-text">{state.configIssues.join("；")}</span></p>
      )}

      <div key={refreshTick} className={refreshTick > 0 ? "lb-body lb-body-refresh" : "lb-body"}>
      {host && (
        <Group title="编排端一键接入">
          <Cell
            title={
              <IosSelect
                ariaLabel="选择要管理的编排端"
                value={host.id}
                options={hosts.map((item) => ({ value: item.id, label: item.name }))}
                onChange={setSelectedHostId}
                disabled={busy !== null}
              />
            }
            note={describeHostState(host)}
          >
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
          {state.serverPath && (
            <Cell
              title="MCP 服务入口（stdio）"
              note={<span className="lb-host-path">{state.serverPath}</span>}
            />
          )}
          {hosts.length > 1 && <p className="lb-row-footnote">接入概览：{hostsOverview}</p>}
        </Group>
      )}
      <Group title="执行模型与预设">
        <Cell
          title="默认执行模型"
          note={
            state.desktopDefaultModel
              ? `仅新建会话生效 · 当前 DSH 默认 ${state.desktopDefaultModel.provider}/${state.desktopDefaultModel.model}；续聊沿用会话当前模型`
              : "仅新建会话生效 · 当前 DSH 默认 未探测到；续聊沿用会话当前模型"
          }
        >
          <ModelPicker
            mode="default"
            catalog={catalog}
            catalogError={catalogError}
            provider={form.defaultProvider}
            model={form.defaultModel}
            effort={form.defaultReasoningEffort}
            desktopDefault={state.desktopDefaultModel}
            onChange={(next) => {
              update("defaultProvider", next.provider);
              update("defaultModel", next.model);
              update("defaultReasoningEffort", next.reasoningEffort);
            }}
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
        {/* 渠道 / 模型 / 推理等级合并为单触发器两级下钻；失效项由 ModelPicker 的告警条提示 */}
        <Cell title="应急兜底模型" note="默认模型无法继续时改用的渠道 / 模型 / 推理等级；下拉里选「未配置」即清空">
          <ModelPicker
            mode="fallback"
            catalog={catalog}
            catalogError={catalogError}
            provider={form.fallbackProvider}
            model={form.fallbackModel}
            effort={form.fallbackReasoningEffort}
            onChange={(next) => {
              update("fallbackProvider", next.provider);
              update("fallbackModel", next.model);
              update("fallbackReasoningEffort", next.reasoningEffort);
            }}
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
        {/* 自动复用关闭时有效期无意义，整行收起 */}
        {form.autoReuseSession && (
          <Cell title="限制复用有效期" note="开启后空闲超期自动新建会话，关闭时不限时长">
            <div className="lb-toggle-num">
              {reuseLimitEnabled && (
                <NumField
                  value={form.reuseMaxIdleMinutes}
                  unit="分钟"
                  min={1}
                  max={525600}
                  wide
                  ariaLabel="复用有效期分钟数"
                  onChange={(next) => update("reuseMaxIdleMinutes", next)}
                />
              )}
              <Toggle
                checked={reuseLimitEnabled}
                onChange={(next) => update("reuseMaxIdleMinutes", next ? String(reuseMinutes || REUSE_DEFAULT_MINUTES) : "0")}
                label="限制复用有效期"
              />
            </div>
          </Cell>
        )}
        <Cell title="自动创建工作区" note="cwd 未建工作区时自动创建">
          <Toggle
            checked={form.autoCreateWorkspace}
            onChange={(next) => update("autoCreateWorkspace", next)}
            label="自动创建工作区"
          />
        </Cell>
      </Group>

      <Group title="无界面执行（桌面离线兜底）">
        <Cell
          title="桌面离线执行策略"
          note="桌面端在线始终优先复用实时桥；仅确认桌面离线时按此策略执行，通信超时绝不跨端重发"
        >
          <IosSelect
            ariaLabel="桌面离线执行策略"
            value={form.headlessMode}
            options={[
              {
                value: "off",
                label: "关闭（仅桌面在线执行）",
                hint: "桌面未启动时直接报错提醒，不自动拉起后台进程",
              },
              {
                value: "sdk-preset",
                label: "官方 SDK 无界面模式（sdk-preset）",
                hint: "按需拉起无界面 SDK 进程执行，复用凭据引用且不改全局配置",
              },
              {
                value: "desktop-silent",
                label: "静默启动桌面端（备选）",
                hint: "离线时尝试 --hidden 后台启动 DSH 桌面端并等待实时桥就绪",
              },
            ]}
            onChange={(next) => update("headlessMode", next as HeadlessMode)}
          />
        </Cell>
        {form.headlessMode === "sdk-preset" && (
          <Cell
            title="SDK 空闲自动回收"
            note="全部无界面任务收尾且空闲超过该时长后自动 shutdown 释放内存与会话锁"
          >
            <NumField
              value={form.headlessIdleMinutes}
              unit="分钟"
              min={1}
              max={120}
              ariaLabel="SDK 空闲自动回收分钟数"
              onChange={(next) => update("headlessIdleMinutes", next)}
            />
          </Cell>
        )}
      </Group>

      <Group title="超时与报告落盘">
        <DurationSliderCell
          title="同步等待上限"
          note="单轮最长同步等待时长，按整分钟步进（1 ~ 30 分钟）"
          valueSec={form.defaultTimeoutSec}
          unit="m"
          min={1}
          max={30}
          minLabel="1 分钟"
          maxLabel="30 分钟"
          enabled
          onChangeSec={(next) => update("defaultTimeoutSec", next)}
        />
        <DurationSliderCell
          title="待审批快速唤醒"
          note="桌面端挂起审批或提问弹窗时提前通知编排端，按整秒步进"
          valueSec={form.pendingInputNotifySec}
          unit="s"
          min={5}
          max={120}
          minLabel="5 秒"
          maxLabel="2 分钟"
          enabled={pendingInputEnabled}
          canDisable
          onToggle={(next) =>
            update("pendingInputNotifySec", next ? String(pendingInputSeconds || PENDING_INPUT_DEFAULT_SEC) : "0")
          }
          onChangeSec={(next) => update("pendingInputNotifySec", next)}
        />
        <DurationSliderCell
          title="卡死熔断保护"
          note="主会话、子代理、后台任务与流式输出均无进展时回报 STALLED，按整分钟步进"
          valueSec={form.defaultStallTimeoutSec}
          unit="m"
          min={1}
          max={15}
          minLabel="1 分钟"
          maxLabel="15 分钟"
          enabled={stallEnabled}
          canDisable
          onToggle={(next) => update("defaultStallTimeoutSec", next ? String(stallSeconds || STALL_DEFAULT_SEC) : "0")}
          onChangeSec={(next) => update("defaultStallTimeoutSec", next)}
        />
        <DurationSliderCell
          title="流式输出保活"
          note={
            streamHeartbeatAuto
              ? "自动跟随卡死阈值对半（手动拖动后固定为自定义值）"
              : streamHeartbeatEnabled
                ? "已手动设置，修改卡死阈值不再联动"
                : "已手动关闭；重新开启会恢复上次设置或自动跟随"
          }
          valueSec={streamHeartbeatSliderValue}
          unit="s"
          min={5}
          max={450}
          minLabel="5 秒"
          maxLabel="7 分 30 秒"
          enabled={streamHeartbeatEnabled}
          canDisable
          onToggle={(next) => {
            if (next) {
              update("streamHeartbeatSec", streamHeartbeatRestoreRef.current);
            } else {
              streamHeartbeatRestoreRef.current = form?.streamHeartbeatSec ?? "";
              update("streamHeartbeatSec", "0");
            }
          }}
          onChangeSec={(next) => update("streamHeartbeatSec", next)}
        />
        <Cell
          title="超长回复自动存盘"
          note={(() => {
            const pv = calcOffloadPreview(Number(form.inlineSummaryLimit));
            return `超出后自动存为报告文件并等比回传首尾预览（头 ${pv.head.toLocaleString()} + 尾 ${pv.tail.toLocaleString()} = ${pv.total.toLocaleString()} 字符）`;
          })()}
        >
          <IosSelect
            ariaLabel="超长回复自动存盘档位"
            value={form.inlineSummaryLimit}
            options={summaryLimitOptions}
            onChange={(next) => update("inlineSummaryLimit", next)}
          />
        </Cell>
        <Cell
          title="状态查询附带会话全量上下文"
          note="查询离线或非活跃会话时，默认返回全部轮次的完整提问与回复（过滤思维链与工具日志，超长复用上方存盘阈值落盘）；运行中轮询不自动附带"
        >
          <Toggle
            checked={form.includeSessionHistoryDefault}
            onChange={(next) => update("includeSessionHistoryDefault", next)}
            label="状态查询附带会话全量上下文"
          />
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
          <NumField
            value={form.maxReportFiles}
            unit="份"
            min={10}
            max={2000}
            ariaLabel="报告最多保留份数"
            onChange={(next) => update("maxReportFiles", next)}
          />
        </Cell>
        <Cell title="复用映射最多保留" note="会话关联索引的最大记录数，仅用于自动续写匹配，不删 DSH 会话">
          <NumField
            value={form.maxConvMapEntries}
            unit="条"
            min={20}
            max={2000}
            ariaLabel="复用映射最多保留条数"
            onChange={(next) => update("maxConvMapEntries", next)}
          />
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
                    {task.pendingInputCount
                      ? task.pendingInputSec
                        ? ` · 等待桌面端确认 ${task.pendingInputSec}s`
                        : " · 等待桌面端确认"
                      : ""}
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
    </div>
  );
}

/**
 * 与属性插入顺序无关的配置浅比较：
 * 避免后端 DEFAULT_CONFIG 与前端 fromForm() 键序不同导致 JSON.stringify 恒不等、保存按钮常亮。
 */
function isSameConfig(a: BridgeConfig, b: BridgeConfig): boolean {
  const keysA = Object.keys(a) as Array<keyof BridgeConfig>;
  const keysB = Object.keys(b) as Array<keyof BridgeConfig>;
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.is(a[key], b[key])) return false;
  }
  return true;
}
