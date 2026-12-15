import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ModelCatalog, ModelEntry, ReasoningEffort, ReasoningEffortOption } from "../shared/types.ts";

/**
 * 两级下钻的模型选择器（单触发器 + 一个弹窗），替代原先「渠道 / 模型 / 推理强度」三行下拉。
 *
 * 推理档位按所选模型的 reasoning.efforts 动态渲染（真实模型常见只有 off/low/high/max，或仅 off），
 * 任何档位列表都不写死。弹窗命中 DSH 对话页模型选择器的交互：root 两个入口 → 选模型 → 选档位。
 */

export interface ModelPickerProps {
  mode: "default" | "fallback";
  catalog: ModelCatalog | null;
  catalogError?: string | null;
  provider: string | null;
  model: string | null;
  effort: string | null;
  desktopDefault?: { provider: string; model: string; reasoningEffort?: string } | null;
  onChange: (next: { provider: string | null; model: string | null; reasoningEffort: ReasoningEffort | null }) => void;
  disabled?: boolean;
}

/** 面板高度上限 / 下限（上限之外内部滚动，下限保证极端窄高视口仍可操作） */
const PANEL_MAX_HEIGHT = 360;
const PANEL_MIN_HEIGHT = 160;
const VIEWPORT_MARGIN = 8;

/** 需要从触发器继承到 portal 的 CSS 变量（字体与主题令牌），与 IosSelect 保持一致 */
const INHERITED_VARS = [
  "--lb-font",
  "--lb-fg",
  "--lb-muted",
  "--lb-subtle",
  "--lb-accent",
  "--lb-accent-contrast",
  "--lb-card",
  "--lb-card-alt",
  "--lb-border",
  "--lb-divider",
  "--lb-focus-ring",
  "--lb-danger",
  "--lb-danger-soft",
  "--lb-danger-border",
  "--lb-ok",
  "--dsh-font-family-text",
  "--foreground",
  "--muted-foreground",
  "--border",
  "--primary",
  "--background-elevated",
];

/** 兜底模式自动选档的优先级：思考等级过高会更慢，默认取 high */
const FALLBACK_EFFORT_PREFERENCE = ["high", "medium", "low", "minimal", "off", "xhigh", "max"] as const;

type View = "root" | "model" | "effort";
type RowKind = "reset" | "model" | "effort";

interface PanelPosition {
  left: number;
  width: number;
  maxHeight: number;
  openUp: boolean;
  /** 向下弹出时使用（相对视口顶部） */
  top?: number;
  /** 向上弹出时使用（相对视口底部），避免面板高度小于 maxHeight 时悬空 */
  bottom?: number;
}

/** 高亮行：按本视图内的渲染顺序拍平，键盘上下移动即索引加减 */
interface RowTarget {
  kind: RowKind;
  /** model：模型 id；effort：等级 id；reset：固定为 "" */
  id: string;
  provider?: string | null;
}

function effortOptionsOf(entry: ModelEntry | undefined): ReasoningEffortOption[] {
  return entry?.reasoning?.efforts ?? [];
}

/**
 * 解析模型徽标文案：新版 DSH 的 badge 是 `{ text, tone }`，text 还可能是多语言映射；
 * 旧版直接给字符串。这里统一收敛为可安全渲染的字符串。
 */
function badgeTextOf(badge: ModelEntry["badge"]): string | undefined {
  if (typeof badge === "string") return badge.trim() || undefined;
  if (!badge || typeof badge !== "object") return undefined;
  const text = badge.text;
  if (typeof text === "string") return text.trim() || undefined;
  if (!text || typeof text !== "object") return undefined;
  const locale = typeof navigator !== "undefined" ? navigator.language.toLowerCase() : "";
  for (const key of [locale, locale.split("-")[0], "zh", "en"]) {
    if (!key) continue;
    const value = (text as Record<string, unknown>)[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  for (const value of Object.values(text)) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function findModel(groupId: string | null, modelId: string | null, catalog: ModelCatalog | null): ModelEntry | undefined {
  if (!groupId || !modelId || !catalog) return undefined;
  return catalog.groups.find((group) => group.id === groupId)?.models.find((entry) => entry.id === modelId);
}

/** 档位展示名优先取目录里的 name，取不到就回退 id 原文 */
function effortLabel(entry: ModelEntry | undefined, effortId: string | null): string | null {
  if (!effortId) return null;
  const option = effortOptionsOf(entry).find((item) => item.id === effortId);
  return option?.name || effortId;
}

function toReasoningEffort(value: string | null): ReasoningEffort | null {
  return value ? (value as ReasoningEffort) : null;
}

export function ModelPicker(props: ModelPickerProps) {
  const { mode, catalog, catalogError, provider, model, effort, desktopDefault, onChange, disabled = false } = props;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<View>("root");
  const [position, setPosition] = useState<PanelPosition | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const [portalVars, setPortalVars] = useState<Record<string, string>>({});
  /** 模型视图的搜索词：按模型名 / 模型 ID / 渠道名实时过滤 */
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement | null>(null);

  const groups = catalog?.groups ?? [];
  const currentModel = useMemo(() => findModel(provider, model, catalog), [provider, model, catalog]);

  /** 搜索过滤：命中渠道名/ID 时保留整组，否则只保留命中的模型 */
  const visibleGroups = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return groups;
    const matched: typeof groups = [];
    for (const group of groups) {
      const groupHit =
        group.name.toLowerCase().includes(keyword) || group.id.toLowerCase().includes(keyword);
      const models = groupHit
        ? group.models
        : group.models.filter(
            (entry) =>
              entry.name.toLowerCase().includes(keyword) || entry.id.toLowerCase().includes(keyword),
          );
      if (models.length > 0) matched.push({ ...group, models });
    }
    return matched;
  }, [groups, query]);
  const currentEfforts = useMemo(() => effortOptionsOf(currentModel), [currentModel]);

  /**
   * 失效判定：只有模型目录读取成功才做，目录故障时不能把有效配置误标成不可用。
   * 兜底模式的 provider/model 允许为空（未配置不算失效）。
   */
  const staleProvider = Boolean(catalog) && Boolean(provider) && !groups.some((group) => group.id === provider);
  // 渠道已失效时模式不可用已有单独告警，这里避免重复报「模型不可用」
  const staleModel = Boolean(catalog) && !staleProvider && Boolean(model) && !currentModel;
  const staleEffort = Boolean(catalog) && Boolean(effort) && Boolean(currentModel) && !currentEfforts.some((item) => item.id === effort);

  const modelLabel = currentModel?.name || model || "";
  const effortText = effortLabel(currentModel, effort);

  /**
   * 目录不可用时触发器仍如实显示已保存的原始值（而非解析后的模型名），
   * 避免用户误以为配置被清空或自动改写了。
   */
  const catalogUnavailableLabel = useMemo(() => {
    if (catalog) return null;
    const parts = [provider, model, effort].filter((item): item is string => Boolean(item));
    return parts.length > 0 ? parts.join(" / ") : null;
  }, [catalog, provider, model, effort]);

  const triggerLabel = useMemo(() => {
    if (catalogUnavailableLabel) return catalogUnavailableLabel;
    if (mode === "default") {
      if (!model) return effortText ? "跟随 DSH 默认 · " + effortText : "跟随 DSH 默认";
      return effortText ? modelLabel + " · " + effortText : modelLabel;
    }
    if (!provider || !model) return "未配置";
    return effortText ? modelLabel + " · " + effortText : modelLabel;
  }, [mode, model, provider, modelLabel, effortText, catalogUnavailableLabel]);

  // 触发器拆成两段：模型名用主色，档位用柔和副色；目录不可用时整体退化为原始文本
  const { triggerModelText, triggerEffortText } = useMemo<{
    triggerModelText: string;
    triggerEffortText: string | null;
  }>(() => {
    if (catalogUnavailableLabel) return { triggerModelText: catalogUnavailableLabel, triggerEffortText: null };
    if (mode === "default" && !model) return { triggerModelText: "跟随 DSH 默认", triggerEffortText: effortText };
    if (mode === "fallback" && (!provider || !model)) return { triggerModelText: "未配置", triggerEffortText: null };
    return { triggerModelText: modelLabel, triggerEffortText: effortText };
  }, [mode, model, provider, modelLabel, effortText, catalogUnavailableLabel]);

  const warns = useMemo(() => {
    const list: Array<{ text: string; badge: string }> = [];
    if (staleProvider) {
      list.push({ text: "渠道「" + provider + "」已不在 DSH 模型目录中", badge: "不可用" });
    }
    if (staleModel) {
      list.push({ text: "模型「" + model + "」已不在该渠道的模型目录中", badge: "不可用" });
    }
    if (staleEffort) {
      list.push({ text: "推理等级「" + effort + "」不在当前模型支持的档位内", badge: "档位无效" });
    }
    return list;
  }, [staleProvider, staleModel, staleEffort, provider, model, effort]);
  const hasWarn = warns.length > 0;

  const rootEffortText = useMemo(() => {
    if (mode === "default" && !model) return "跟随模型默认";
    if (currentEfforts.length === 0) {
      if (!model) return "跟随模型默认";
      if (currentModel && !effort) return "跟随模型默认";
      return "不支持";
    }
    if (effortText) return effortText;
    if (mode === "default") return "跟随模型默认";
    return "未选择";
  }, [mode, model, effortText, currentEfforts.length, currentModel, effort]);

  const rootEffortHint = useMemo(() => {
    if (mode === "default" && !model) return "先选择具体模型";
    if (currentModel && currentEfforts.length === 0) return "该模型不支持思考等级";
    return undefined;
  }, [mode, model, currentModel, currentEfforts.length]);

  const effortDisabled = !model || !currentModel || currentEfforts.length === 0;

  /** 拍平本视图的行顺序，供键盘导航与渲染共用 */
  const hasQuery = query.trim().length > 0;
  const rows = useMemo<RowTarget[]>(() => {
    if (view === "root") {
      const list: RowTarget[] = [{ kind: "model", id: "model" }];
      if (!effortDisabled) list.push({ kind: "effort", id: "effort" });
      return list;
    }
    if (view === "model") {
      const list: RowTarget[] = hasQuery ? [] : [{ kind: "reset", id: "" }];
      for (const group of visibleGroups) {
        for (const entry of group.models) {
          list.push({ kind: "model", id: entry.id, provider: group.id });
        }
      }
      return list;
    }
    const list: RowTarget[] = [];
    if (mode === "default") list.push({ kind: "reset", id: "" });
    for (const option of currentEfforts) list.push({ kind: "effort", id: option.id });
    return list;
  }, [view, hasQuery, visibleGroups, mode, currentEfforts, effortDisabled]);

  const rowIsSelected = useCallback(
    (row: RowTarget): boolean => {
      if (row.kind === "model") return row.provider === provider && row.id === (model ?? "");
      if (row.kind === "effort") return row.id === (effort ?? "");
      if (view === "effort") return !effort;
      // 重置项：default 模式表示「完全没有配置」，fallback 模式表示「未配置」
      return !provider && !model && !effort;
    },
    [model, effort, provider, view],
  );

  /** 读取触发器上生效的 CSS 自定义属性，快照给 portal 根节点 */
  const snapshotVars = useCallback(() => {
    const node = triggerRef.current;
    if (!node || typeof window === "undefined") return;
    const computed = window.getComputedStyle(node);
    const next: Record<string, string> = {};
    for (const name of INHERITED_VARS) {
      const raw = computed.getPropertyValue(name).trim();
      if (raw) next[name] = raw;
    }
    setPortalVars(next);
  }, []);

  /**
   * 基于触发器矩形计算面板位置：水平夹在视口留白与 .lb-settings 右边界之间，
   * 垂直按下方剩余空间决定是否向上弹出（向上用 bottom 锚定，紧贴触发器）。
   */
  const measure = useCallback(() => {
    const node = triggerRef.current;
    if (!node || typeof window === "undefined") return;
    const rect = node.getBoundingClientRect();
    const settingsEl = node.closest(".lb-settings") as HTMLElement | null;
    const settingsRect = settingsEl?.getBoundingClientRect();
    const rightLimit = Math.min(
      window.innerWidth - VIEWPORT_MARGIN,
      settingsRect ? settingsRect.right : window.innerWidth - VIEWPORT_MARGIN,
    );
    const panelWidth = settingsRect ? settingsRect.width : window.innerWidth;
    const minWidth = Math.max(rect.width, 260);
    const maxAllowed = Math.max(
      Math.min(rect.width + 96, panelWidth - 16),
      Math.min(minWidth, rightLimit - VIEWPORT_MARGIN),
    );
    const width = Math.max(220, Math.min(minWidth, maxAllowed));
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, rightLimit - width));

    const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_MARGIN;
    const spaceAbove = rect.top - VIEWPORT_MARGIN;
    const openUp = spaceBelow < Math.min(PANEL_MAX_HEIGHT, 200) && spaceAbove > spaceBelow;
    const maxHeight = Math.max(PANEL_MIN_HEIGHT, Math.min(PANEL_MAX_HEIGHT, openUp ? spaceAbove : spaceBelow));

    setPosition({
      left,
      width,
      maxHeight,
      openUp,
      ...(openUp ? { bottom: window.innerHeight - rect.top + 6 } : { top: rect.bottom + 6 }),
    });
  }, []);

  const close = useCallback(() => {
    setOpen(false);
    setPosition(null);
    setView("root");
    setActiveIndex(0);
    setQuery("");
  }, []);

  const openPanel = useCallback(() => {
    if (disabled) return;
    snapshotVars();
    measure();
    setView("root");
    setActiveIndex(0);
    setQuery("");
    setOpen(true);
  }, [disabled, measure, snapshotVars]);

  const goBack = useCallback(() => {
    setView("root");
    setActiveIndex(0);
    setQuery("");
  }, []);

  /**
   * 切换模型：旧档位在新模型下不适用时，
   * default 模式回到「跟随模型默认」，fallback 模式必须落在真实档位上（high → 模型默认 → 第一档）。
   */
  const commitModel = useCallback(
    (nextProvider: string, nextModel: string) => {
      const entry = findModel(nextProvider, nextModel, catalog);
      const options = effortOptionsOf(entry);
      if (options.length === 0) {
        onChange({ provider: nextProvider, model: nextModel, reasoningEffort: null });
        close();
        triggerRef.current?.focus();
        return;
      }
      const keep = options.some((item) => item.id === effort);
      let nextEffort: ReasoningEffort | null;
      if (keep) {
        nextEffort = toReasoningEffort(effort);
      } else if (mode === "default") {
        nextEffort = null;
      } else {
        const preferred =
          FALLBACK_EFFORT_PREFERENCE.find((candidate) => options.some((item) => item.id === candidate)) ??
          (entry?.reasoning?.defaultEffort && options.some((item) => item.id === entry.reasoning?.defaultEffort)
            ? entry.reasoning.defaultEffort
            : options[0].id);
        nextEffort = toReasoningEffort(preferred);
      }
      onChange({ provider: nextProvider, model: nextModel, reasoningEffort: nextEffort });
      setView("effort");
      setActiveIndex(0);
    },
    [catalog, effort, mode, onChange, close],
  );

  const commitReset = useCallback(() => {
    onChange({ provider: null, model: null, reasoningEffort: null });
    close();
    triggerRef.current?.focus();
  }, [close, onChange]);

  const commitEffort = useCallback(
    (nextEffort: ReasoningEffort | null) => {
      onChange({ provider, model, reasoningEffort: nextEffort });
      close();
      triggerRef.current?.focus();
    },
    [close, model, onChange, provider],
  );

  const activateRow = useCallback(
    (index: number) => {
      const row = rows[index];
      if (!row) return;
      if (row.kind === "model" && view === "root") {
        setView("model");
        setActiveIndex(0);
        return;
      }
      if (row.kind === "effort" && view === "root") {
        setView("effort");
        setActiveIndex(0);
        return;
      }
      if (row.kind === "reset") {
        if (view === "effort") commitEffort(null);
        else commitReset();
        return;
      }
      if (row.kind === "model") {
        commitModel(row.provider ?? "", row.id);
        return;
      }
      commitEffort(toReasoningEffort(row.id));
    },
    [rows, view, commitReset, commitModel, commitEffort],
  );

  /** 打开后：定位、焦点进入面板、外部点击关闭、滚动/尺寸变化重测 */
  useEffect(() => {
    if (!open) return;
    measure();
    panelRef.current?.focus({ preventScroll: true });

    const onPointerDown = (event: MouseEvent) => {
      const targetNode = event.target as Node | null;
      if (!targetNode) return;
      if (panelRef.current?.contains(targetNode)) return;
      if (triggerRef.current?.contains(targetNode)) return;
      close();
    };
    const onScrollOrResize = () => {
      const node = triggerRef.current;
      if (!node) return close();
      const rect = node.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) {
        close();
        return;
      }
      measure();
    };
    document.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("resize", onScrollOrResize);
    window.addEventListener("scroll", onScrollOrResize, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("resize", onScrollOrResize);
      window.removeEventListener("scroll", onScrollOrResize, true);
    };
  }, [open, measure, close]);

  // 视图切换 / 目录刷新后行数变化时，把高亮夹回合法范围（空列表保持 0，Enter 时无行可激活）
  useLayoutEffect(() => {
    const last = Math.max(0, rows.length - 1);
    if (activeIndex > last) setActiveIndex(last);
  }, [rows.length, activeIndex]);

  // 渲染后按真实宽度二次收口，防止字体度量差异导致越界
  useLayoutEffect(() => {
    if (!open || !position) return;
    const panel = panelRef.current;
    const trigger = triggerRef.current;
    if (!panel || !trigger) return;
    const panelWidth = panel.offsetWidth;
    const rect = trigger.getBoundingClientRect();
    const settingsRect = (trigger.closest(".lb-settings") as HTMLElement | null)?.getBoundingClientRect();
    const rightLimit = Math.min(
      window.innerWidth - VIEWPORT_MARGIN,
      settingsRect ? settingsRect.right : window.innerWidth - VIEWPORT_MARGIN,
    );
    const nextLeft = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, rightLimit - panelWidth));
    if (Math.abs(nextLeft - position.left) > 0.5) {
      setPosition((prev) => (prev ? { ...prev, left: nextLeft } : prev));
    }
  }, [open, position, view, rows.length]);

  // 进入模型列表视图时聚焦搜索框，符合 DSH 原生的「打开即可输入」
  useEffect(() => {
    if (open && view === "model") searchRef.current?.focus();
  }, [open, view]);

  // 高亮行滚动进视口
  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const item = panelRef.current?.querySelector<HTMLElement>('[data-row-index="' + activeIndex + '"]');
    item?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  const onTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!open) openPanel();
    }
  };

  const onPanelKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    switch (event.key) {
      case "Escape":
        event.preventDefault();
        close();
        triggerRef.current?.focus();
        break;
      case "ArrowDown":
        event.preventDefault();
        setActiveIndex((index) => Math.min(rows.length - 1, index + 1));
        break;
      case "ArrowUp":
        event.preventDefault();
        setActiveIndex((index) => Math.max(0, index - 1));
        break;
      case "ArrowLeft":
        event.preventDefault();
        if (view !== "root") goBack();
        break;
      case "ArrowRight":
        event.preventDefault();
        if (view === "root") activateRow(activeIndex);
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        activateRow(activeIndex);
        break;
      // 视觉焦点常驻在「← 返回」按钮上，回车/空格由键盘处理统一接管，避免原生点击重复触发
      case "Tab":
        close();
        break;
      default:
        break;
    }
  };

  /** 搜索框内键盘：上下移动高亮、回车激活当前高亮、Esc 关闭 */
  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setActiveIndex((index) => Math.min(rows.length - 1, index + 1));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setActiveIndex((index) => Math.max(0, index - 1));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      activateRow(activeIndex);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      close();
      triggerRef.current?.focus();
      return;
    }
    if (event.key === "ArrowLeft" && query === "") {
      event.preventDefault();
      goBack();
    }
  };

  const onTriggerClick = () => {
    if (open) close();
    else openPanel();
  };

  /** 渲染一行：正文左对齐（与分组标题齐平）+ 右侧选中勾或下钻箭头 */
  const renderRow = (
    index: number,
    kind: RowKind,
    id: string,
    title: string,
    subtitle: string | undefined,
    selected: boolean,
    onActivate: () => void,
    extraClass = "",
    goesInto = false,
    tooltip?: string,
  ) => {
    const isActive = index === activeIndex;
    return (
      <div
        key={kind + "::" + id}
        data-row-index={index}
        data-active={isActive ? "true" : undefined}
        role="option"
        aria-selected={selected}
        className={
          "lb-picker-row" +
          (isActive ? " lb-picker-row-active" : "") +
          (selected ? " lb-picker-row-selected" : "") +
          (extraClass ? " " + extraClass : "")
        }
        onMouseEnter={() => setActiveIndex(index)}
        onMouseDown={(event) => event.preventDefault()}
        onClick={onActivate}
        title={tooltip || title}
      >
        <span className="lb-picker-row-body">
          <span className="lb-picker-row-title">{title}</span>
          {subtitle ? <span className="lb-picker-row-desc">{subtitle}</span> : null}
        </span>
        {selected ? (
          <svg className="lb-picker-check" viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
            <path d="M3.2 8.4 6.5 11.7 12.8 4.8" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : null}
        {goesInto ? (
          <svg className="lb-picker-row-chevron" viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
            <path d="M6.2 3.8 10.4 8l-4.2 4.2" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        ) : null}
      </div>
    );
  };

  const renderBody = () => {
    if (!catalog) {
      return (
        <p className="lb-picker-empty">
          模型目录不可用{catalogError ? "（" + catalogError + "）" : ""}，暂时无法选择模型或推理等级。
        </p>
      );
    }

    if (view === "root") {
      const modelRow = renderRow(
        0,
        "model",
        "model",
        "模型",
        currentModel?.name || model || (mode === "default" ? "跟随 DSH 默认" : "未配置"),
        false,
        () => {
          setView("model");
          setActiveIndex(0);
        },
        "lb-picker-root-row",
        true,
      );
      const effortRow = renderRow(
        1,
        "effort",
        "effort",
        "推理等级",
        rootEffortText,
        false,
        () => {
          if (effortDisabled) return;
          setView("effort");
          setActiveIndex(0);
        },
        "lb-picker-root-row" + (effortDisabled ? " lb-picker-row-disabled" : ""),
        !effortDisabled,
      );
      return (
        <>
          {modelRow}
          <div className="lb-picker-root-effort" title={rootEffortHint ?? ""}>
            {effortRow}
            {rootEffortHint ? <span className="lb-picker-row-hint">{rootEffortHint}</span> : null}
          </div>
        </>
      );
    }

    if (view === "model") {
      const nodes: React.ReactNode[] = [];
      // 序号与 rows（键盘导航）严格同序：有搜索词时隐藏重置项，直接从匹配模型开始
      let index = 0;
      if (!hasQuery) {
        nodes.push(
          renderRow(
            0,
            "reset",
            "",
            mode === "default" ? "跟随 DSH 默认" : "未配置（不自动降级）",
            mode === "default" && desktopDefault ? "当前：" + desktopDefault.model : undefined,
            rowIsSelected({ kind: "reset", id: "" }),
            commitReset,
            "lb-picker-row-reset",
          ),
        );
        index = 1;
        if (visibleGroups.length > 0) {
          nodes.push(<div className="lb-picker-sep" key="reset-sep" aria-hidden="true" />);
        }
      }
      if (visibleGroups.length === 0) {
        nodes.push(
          <p className="lb-picker-empty" key="empty">
            {hasQuery ? "没有匹配的模型" : "模型目录为空，暂时没有可选渠道与模型。"}
          </p>,
        );
      }
      for (const group of visibleGroups) {
        nodes.push(
          <div className="lb-picker-group-title" key={"g::" + group.id} title={group.id}>
            {group.name || group.id}
          </div>,
        );
        for (const entry of group.models) {
          const itemTooltip = entry.description ? `${entry.name || entry.id} — ${entry.description}` : entry.name || entry.id;
          nodes.push(
            renderRow(
              index,
              "model",
              group.id + "::" + entry.id,
              entry.name || entry.id,
              badgeTextOf(entry.badge),
              provider === group.id && model === entry.id,
              () => commitModel(group.id, entry.id),
              "",
              false,
              itemTooltip,
            ),
          );
          index += 1;
        }
      }
      return nodes;
    }

    // effort 视图：档位完全按当前模型的 efforts 渲染（不写死档位全集）
    const nodes: React.ReactNode[] = [];
    let index = 0;
    if (mode === "default") {
      const defaultEffortOption = currentEfforts.find((item) => item.id === currentModel?.reasoning?.defaultEffort);
      nodes.push(
        renderRow(
          0,
          "reset",
          "",
          "跟随模型默认",
          defaultEffortOption ? "默认：" + defaultEffortOption.name : undefined,
          !effort,
          () => commitEffort(null),
          "lb-picker-row-reset",
        ),
      );
      if (currentEfforts.length > 0) {
        nodes.push(<div className="lb-picker-sep" key="effort-sep" aria-hidden="true" />);
      }
      index = 1;
    }
    if (currentEfforts.length === 0) {
      nodes.push(
        <p className="lb-picker-empty" key="empty">
          {mode === "fallback" ? "当前模型不支持思考等级，无需选择具体档位。" : "当前模型不支持思考等级。"}
        </p>,
      );
      return nodes;
    }
    for (const option of currentEfforts) {
      nodes.push(
        renderRow(
          index,
          "effort",
          option.id,
          option.name || option.id,
          undefined,
          option.id === effort,
          () => commitEffort(toReasoningEffort(option.id)),
          "",
          false,
          option.description || option.name || option.id,
        ),
      );
      index += 1;
    }
    return nodes;
  };

  const panel =
    open && position && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={panelRef}
            className={
              "lb-portal lb-picker-panel" +
              (view !== "root" ? " lb-picker-panel-sub" : "") +
              (position.openUp ? " lb-picker-panel-up" : "")
            }
            style={{
              ...portalVars,
              left: position.left,
              width: position.width,
              maxWidth: position.width,
              maxHeight: position.maxHeight,
              top: position.top,
              bottom: position.bottom,
            }}
            role="listbox"
            tabIndex={-1}
            aria-label={mode === "default" ? "默认执行模型" : "应急兜底模型"}
            onKeyDown={onPanelKeyDown}
          >
            {hasWarn ? (
              <div className="lb-picker-alert" role="alert">
                <span className="lb-picker-alert-title">当前配置已失效</span>
                {warns.map((warn) => (
                  <span className="lb-picker-alert-line" key={warn.text}>
                    <span className="lb-picker-badge-warn">{warn.badge}</span>
                    {warn.text}，请重新选择。
                  </span>
                ))}
              </div>
            ) : null}
            {view === "model" && catalog ? (
              <div className="lb-picker-topbar">
                <button
                  type="button"
                  tabIndex={-1}
                  className="lb-picker-back-icon"
                  title="返回"
                  aria-label="返回"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={goBack}
                >
                  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
                    <path d="M9.8 3.8 5.6 8l4.2 4.2" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </button>
                <input
                  ref={searchRef}
                  type="search"
                  role="searchbox"
                  className="lb-picker-search-input"
                  aria-label="搜索模型"
                  placeholder="搜索模型..."
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value);
                    setActiveIndex(0);
                  }}
                  onKeyDown={onSearchKeyDown}
                />
                {hasQuery ? (
                  <button
                    type="button"
                    tabIndex={-1}
                    className="lb-picker-clear-icon"
                    title="清空"
                    aria-label="清空搜索"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      setQuery("");
                      setActiveIndex(0);
                      searchRef.current?.focus();
                    }}
                  >
                    <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                      <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
                    </svg>
                  </button>
                ) : null}
              </div>
            ) : null}
            {view === "effort" || (view === "model" && !catalog) ? (
              <div className="lb-picker-topbar lb-picker-topbar-effort">
                <button
                  type="button"
                  tabIndex={-1}
                  className="lb-picker-back"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={goBack}
                >
                  <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
                    <path d="M9.8 3.8 5.6 8l4.2 4.2" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                  返回
                </button>
                <span className="lb-picker-topbar-title">{view === "effort" ? "推理等级" : "选择模型"}</span>
              </div>
            ) : null}
            <div className="lb-picker-body">{renderBody()}</div>
          </div>,
          document.body,
        )
      : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={"lb-select-trigger lb-picker-trigger" + (open ? " lb-select-trigger-open" : "")}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={mode === "default" ? "默认执行模型" : "应急兜底模型"}
        title={triggerLabel}
        disabled={disabled}
        onClick={onTriggerClick}
        onKeyDown={onTriggerKeyDown}
      >
        <span className="lb-select-value">
          <span className="lb-picker-trigger-model">{triggerModelText}</span>
          {triggerEffortText ? <span className="lb-picker-trigger-effort">{triggerEffortText}</span> : null}
        </span>
        {hasWarn ? <span className="lb-picker-badge-warn">{warns[0].badge}</span> : null}
        <svg className="lb-select-chevron" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path d="M4 6.5 8 10.5l4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {panel}
    </>
  );
}

export default ModelPicker;
