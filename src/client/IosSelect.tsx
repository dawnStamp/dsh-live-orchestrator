import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

/**
 * 类 iOS / macOS Popover 下拉选择器。
 *
 * 为什么不用原生 <select>：Windows/Electron 下系统菜单是直角黑边 + 系统蓝高亮，
 * 与 DSH 设置页的 iOS 风格完全割裂；这里用 portal 自绘菜单，既避开卡片 overflow 裁切，
 * 又能完全控制视觉与键盘交互。
 *
 * portal 挂在 document.body 上会脱离 .lb-settings 作用域，导致 --lb-* 与 --lb-font 自定义属性失效，
 * 因此菜单根节点显式带上 `lb-portal` 类名，并在挂载时把当前生效的 CSS 变量快照内联到该节点，
 * 保证深浅色主题与统一字体在 portal 内同样成立。
 */

export interface IosSelectOption {
  value: string;
  label: string;
  /** 次要说明，展示在选项右侧或下一行 */
  hint?: string;
  /** 失效选项（如已删除的模型/渠道），用危险色标记 */
  invalid?: boolean;
}

export interface IosSelectProps {
  value: string;
  options: IosSelectOption[];
  onChange: (next: string) => void;
  /** 触发器的可访问名称 */
  ariaLabel: string;
  disabled?: boolean;
  /** 触发器上的悬浮完整文案 */
  title?: string;
  id?: string;
}

/** 菜单最大高度与视口留白 */
const MENU_MAX_HEIGHT = 264;
const VIEWPORT_MARGIN = 8;
const MENU_MIN_WIDTH = 180;

/** 需要从触发器继承到 portal 的 CSS 变量（字体与主题令牌） */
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

interface MenuPosition {
  left: number;
  width: number;
  maxHeight: number;
  openUp: boolean;
  /** 向下弹出时使用（相对视口顶部） */
  top?: number;
  /** 向上弹出时使用（相对视口底部），避免菜单高度小于 maxHeight 时悬空 */
  bottom?: number;
}

export function IosSelect(props: IosSelectProps) {
  const { value, options, onChange, ariaLabel, disabled = false, title, id } = props;
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<MenuPosition | null>(null);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [portalVars, setPortalVars] = useState<Record<string, string>>({});

  const selectedIndex = useMemo(() => options.findIndex((option) => option.value === value), [options, value]);
  const selected = selectedIndex >= 0 ? options[selectedIndex] : undefined;
  const triggerLabel = selected?.label ?? (value || "请选择");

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
   * 基于触发器矩形计算菜单位置与宽度。
   * 宽度严格夹在「触发器左右边」与「设置面板右边界」之间，绝不允许菜单捅出配置框；
   * 选项的 hint 走纵向第二行换行，因此不需要更宽的横向空间。
   */
  const measure = useCallback(() => {
    const node = triggerRef.current;
    if (!node || typeof window === "undefined") return;
    const rect = node.getBoundingClientRect();
    const settingsEl = node.closest(".lb-settings") as HTMLElement | null;
    const settingsRect = settingsEl?.getBoundingClientRect();
    // 右边界取「视口」与「设置面板」中更靠内的那个
    const rightLimit = Math.min(
      window.innerWidth - VIEWPORT_MARGIN,
      settingsRect ? settingsRect.right : window.innerWidth - VIEWPORT_MARGIN,
    );
    const panelWidth = settingsRect ? settingsRect.width : window.innerWidth;
    // 至少与触发器同宽（且不小于 240），最多比触发器宽 48px，且不超过面板宽度减 16px
    const minWidth = Math.max(rect.width, MENU_MIN_WIDTH);
    const maxAllowed = Math.max(
      Math.min(rect.width + 48, panelWidth - 16),
      Math.min(minWidth, rightLimit - VIEWPORT_MARGIN),
    );
    const width = Math.max(MENU_MIN_WIDTH, Math.min(minWidth, maxAllowed));
    const left = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, rightLimit - width));

    const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_MARGIN;
    const spaceAbove = rect.top - VIEWPORT_MARGIN;
    const openUp = spaceBelow < Math.min(MENU_MAX_HEIGHT, 160) && spaceAbove > spaceBelow;
    const maxHeight = Math.max(120, Math.min(MENU_MAX_HEIGHT, openUp ? spaceAbove : spaceBelow));

    setPosition({
      left,
      width,
      maxHeight,
      openUp,
      // 向上弹出时用 bottom 锚定，菜单实际高度不论多小都紧贴触发器上方 6px
      ...(openUp
        ? { bottom: window.innerHeight - rect.top + 6 }
        : { top: rect.bottom + 6 }),
    });
  }, []);

  const close = useCallback(() => {
    setOpen(false);
    setPosition(null);
    setActiveIndex(-1);
  }, []);

  const openMenu = useCallback(() => {
    if (disabled) return;
    snapshotVars();
    measure();
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0);
    setOpen(true);
  }, [disabled, measure, selectedIndex, snapshotVars]);

  const commit = useCallback((index: number) => {
    const option = options[index];
    if (!option) return;
    onChange(option.value);
    close();
    triggerRef.current?.focus();
  }, [close, onChange, options]);

  /** 打开后：定位修正、焦点进入菜单、键盘与点击外部处理 */
  useEffect(() => {
    if (!open) return;
    measure();
    const menu = menuRef.current;
    menu?.focus({ preventScroll: true });

    const onPointerDown = (event: MouseEvent) => {
      const targetNode = event.target as Node | null;
      if (!targetNode) return;
      if (menuRef.current?.contains(targetNode)) return;
      if (triggerRef.current?.contains(targetNode)) return;
      close();
    };
    const onScrollOrResize = () => {
      // 滚动/尺寸变化后重新定位；触发器已离开视口则直接关闭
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

  // 允许父级（如静默保鲜）刷新选项时保持菜单开启，但选中项消失时关闭高亮越界
  useLayoutEffect(() => {
    if (open && activeIndex >= options.length) setActiveIndex(Math.max(0, options.length - 1));
  }, [open, options.length, activeIndex]);

  const onTriggerKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!open) openMenu();
    }
  };

  const onMenuKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    switch (event.key) {
      case "Escape":
        event.preventDefault();
        close();
        triggerRef.current?.focus();
        break;
      case "ArrowDown":
        event.preventDefault();
        setActiveIndex((index) => Math.min(options.length - 1, (index < 0 ? -1 : index) + 1));
        break;
      case "ArrowUp":
        event.preventDefault();
        setActiveIndex((index) => Math.max(0, (index < 0 ? options.length : index) - 1));
        break;
      case "Home":
        event.preventDefault();
        setActiveIndex(0);
        break;
      case "End":
        event.preventDefault();
        setActiveIndex(options.length - 1);
        break;
      case "Enter":
      case " ":
        event.preventDefault();
        commit(activeIndex);
        break;
      case "Tab":
        close();
        break;
      default:
        break;
    }
  };

  // 渲染后按真实宽度做一次兜底收口（防止字体度量差异导致轻微越界）
  useLayoutEffect(() => {
    if (!open || !position) return;
    const menu = menuRef.current;
    const trigger = triggerRef.current;
    if (!menu || !trigger) return;
    const menuWidth = menu.offsetWidth;
    const rect = trigger.getBoundingClientRect();
    const settingsRect = (trigger.closest(".lb-settings") as HTMLElement | null)?.getBoundingClientRect();
    const rightLimit = Math.min(
      window.innerWidth - VIEWPORT_MARGIN,
      settingsRect ? settingsRect.right : window.innerWidth - VIEWPORT_MARGIN,
    );
    const nextLeft = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, rightLimit - menuWidth));
    if (Math.abs(nextLeft - position.left) > 0.5) {
      setPosition((prev) => (prev ? { ...prev, left: nextLeft } : prev));
    }
  }, [open, position, options.length]);

  // 高亮项滚动进视口
  useEffect(() => {
    if (!open || activeIndex < 0) return;
    const menu = menuRef.current;
    const item = menu?.querySelector<HTMLElement>(`[data-index="${activeIndex}"]`);
    item?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);

  const menu = open && position && typeof document !== "undefined"
    ? createPortal(
        <div
          ref={menuRef}
          className={`lb-portal lb-select-menu${position.openUp ? " lb-select-menu-up" : ""}`}
          style={{
            ...portalVars,
            left: position.left,
            // 固定宽度（已夹在触发器与设置面板之间），hint 纵向换行，绝不横向撑出面板
            width: position.width,
            maxWidth: position.width,
            maxHeight: position.maxHeight,
            top: position.top,
            bottom: position.bottom,
          }}
          role="listbox"
          tabIndex={-1}
          aria-label={ariaLabel}
          aria-activedescendant={`${id ?? "lb-select"}-opt-${activeIndex}`}
          onKeyDown={onMenuKeyDown}
        >
          {options.map((option, index) => {
            const isSelected = option.value === value;
            const isActive = index === activeIndex;
            return (
              <div
                key={`${option.value}::${index}`}
                id={`${id ?? "lb-select"}-opt-${index}`}
                data-index={index}
                data-active={isActive ? "true" : undefined}
                role="option"
                aria-selected={isSelected}
                className={`lb-select-option${isActive ? " lb-select-option-active" : ""}${isSelected ? " lb-select-option-selected" : ""}${option.invalid ? " lb-select-option-invalid" : ""}`}
                onMouseEnter={() => setActiveIndex(index)}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => commit(index)}
                title={option.label}
              >
                <span className="lb-select-check" aria-hidden="true">{isSelected ? "✓" : ""}</span>
                {/* 选项正文纵向排列：label 一行，hint 作为第二行自然换行 */}
                <span className="lb-select-body">
                  <span className="lb-select-label">{option.label}</span>
                  {option.hint ? <span className="lb-select-hint">{option.hint}</span> : null}
                </span>
              </div>
            );
          })}
        </div>,
        document.body,
      )
    : null;

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        className={`lb-select-trigger${open ? " lb-select-trigger-open" : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={ariaLabel}
        title={title ?? triggerLabel}
        disabled={disabled}
        onClick={() => (open ? close() : openMenu())}
        onKeyDown={onTriggerKeyDown}
      >
        <span className="lb-select-value">{triggerLabel}</span>
        <svg className="lb-select-chevron" viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
          <path d="M4 6.5 8 10.5l4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {menu}
    </>
  );
}

export default IosSelect;
