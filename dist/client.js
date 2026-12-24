window.__ModuleLoader__.load({id:"dsh-live-orchestrator",factory(require){var exports={};var module={exports};
"use strict";
var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name2 in all)
    __defProp(target, name2, { get: all[name2], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// src/client/index.tsx
var index_exports = {};
__export(index_exports, {
  apply: () => apply,
  inject: () => inject,
  name: () => name
});
module.exports = __toCommonJS(index_exports);
var import_react4 = __toESM(require("react"), 1);

// src/client/SettingsSection.tsx
var import_react3 = __toESM(require("react"), 1);

// src/client/api.ts
var PREFIX = "/api/dsh-live-bridge";
async function request(path, method, body, signal) {
  const response = await fetch(`${PREFIX}/${path}`, {
    method,
    credentials: "same-origin",
    signal,
    headers: body === void 0 ? void 0 : { "content-type": "application/json" },
    body: body === void 0 ? void 0 : JSON.stringify(body)
  });
  const raw = await response.text();
  let payload;
  try {
    payload = raw ? JSON.parse(raw) : {};
  } catch {
    throw new Error(response.ok ? "Host \u8FD4\u56DE\u4E86\u65E0\u6CD5\u8BC6\u522B\u7684\u54CD\u5E94" : `\u8BF7\u6C42\u5931\u8D25\uFF08${response.status}\uFF09`);
  }
  if (!response.ok) {
    const detail = Array.isArray(payload.issues) && payload.issues.length > 0 ? `\uFF1A${payload.issues.join("\uFF1B")}` : "";
    throw new Error(`${payload.error ?? `\u8BF7\u6C42\u5931\u8D25\uFF08${response.status}\uFF09`}${detail}`);
  }
  return payload;
}
var api = {
  readState: (signal) => request("state", "GET", void 0, signal),
  readConfig: (signal) => request("config", "GET", void 0, signal),
  saveConfig: (config, signal) => request("config", "PUT", config, signal),
  resetConfig: (signal) => request("config/reset", "POST", {}, signal),
  cancelTask: (sessionId, signal) => request("cancel", "POST", { sessionId }, signal),
  clearConvMap: (signal) => request("clear-conv-map", "POST", {}, signal),
  clearReports: (signal) => request("clear-reports", "POST", {}, signal),
  /** 打开报告目录；传入 dir 时优先打开输入框里的路径（后端会再做安全校验） */
  openReportsDir: (dir, signal) => request(
    "open-reports-dir",
    "POST",
    dir ? { dir } : {},
    signal
  ),
  installHost: (host, signal) => request("hosts/install", "POST", { host }, signal),
  uninstallHost: (host, signal) => request("hosts/uninstall", "POST", { host }, signal)
};

// src/client/IosSelect.tsx
var import_react = __toESM(require("react"), 1);
var import_react_dom = require("react-dom");
var MENU_MAX_HEIGHT = 264;
var VIEWPORT_MARGIN = 8;
var MENU_MIN_WIDTH = 180;
var INHERITED_VARS = [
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
  "--background-elevated"
];
function IosSelect(props) {
  const { value, options, onChange, ariaLabel, disabled = false, title, id } = props;
  const triggerRef = (0, import_react.useRef)(null);
  const menuRef = (0, import_react.useRef)(null);
  const [open, setOpen] = (0, import_react.useState)(false);
  const [position, setPosition] = (0, import_react.useState)(null);
  const [activeIndex, setActiveIndex] = (0, import_react.useState)(-1);
  const [portalVars, setPortalVars] = (0, import_react.useState)({});
  const selectedIndex = (0, import_react.useMemo)(() => options.findIndex((option) => option.value === value), [options, value]);
  const selected = selectedIndex >= 0 ? options[selectedIndex] : void 0;
  const triggerLabel = selected?.label ?? (value || "\u8BF7\u9009\u62E9");
  const snapshotVars = (0, import_react.useCallback)(() => {
    const node = triggerRef.current;
    if (!node || typeof window === "undefined") return;
    const computed = window.getComputedStyle(node);
    const next = {};
    for (const name2 of INHERITED_VARS) {
      const raw = computed.getPropertyValue(name2).trim();
      if (raw) next[name2] = raw;
    }
    setPortalVars(next);
  }, []);
  const measure = (0, import_react.useCallback)(() => {
    const node = triggerRef.current;
    if (!node || typeof window === "undefined") return;
    const rect = node.getBoundingClientRect();
    const settingsEl = node.closest(".lb-settings");
    const settingsRect = settingsEl?.getBoundingClientRect();
    const rightLimit = Math.min(
      window.innerWidth - VIEWPORT_MARGIN,
      settingsRect ? settingsRect.right : window.innerWidth - VIEWPORT_MARGIN
    );
    const panelWidth = settingsRect ? settingsRect.width : window.innerWidth;
    const minWidth = Math.max(rect.width, MENU_MIN_WIDTH);
    const maxAllowed = Math.max(
      Math.min(rect.width + 48, panelWidth - 16),
      Math.min(minWidth, rightLimit - VIEWPORT_MARGIN)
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
      ...openUp ? { bottom: window.innerHeight - rect.top + 6 } : { top: rect.bottom + 6 }
    });
  }, []);
  const close = (0, import_react.useCallback)(() => {
    setOpen(false);
    setPosition(null);
    setActiveIndex(-1);
  }, []);
  const openMenu = (0, import_react.useCallback)(() => {
    if (disabled) return;
    snapshotVars();
    measure();
    setActiveIndex(selectedIndex >= 0 ? selectedIndex : 0);
    setOpen(true);
  }, [disabled, measure, selectedIndex, snapshotVars]);
  const commit = (0, import_react.useCallback)((index) => {
    const option = options[index];
    if (!option) return;
    onChange(option.value);
    close();
    triggerRef.current?.focus();
  }, [close, onChange, options]);
  (0, import_react.useEffect)(() => {
    if (!open) return;
    measure();
    const menu2 = menuRef.current;
    menu2?.focus({ preventScroll: true });
    const onPointerDown = (event) => {
      const targetNode = event.target;
      if (!targetNode) return;
      if (menuRef.current?.contains(targetNode)) return;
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
  (0, import_react.useLayoutEffect)(() => {
    if (open && activeIndex >= options.length) setActiveIndex(Math.max(0, options.length - 1));
  }, [open, options.length, activeIndex]);
  const onTriggerKeyDown = (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!open) openMenu();
    }
  };
  const onMenuKeyDown = (event) => {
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
  (0, import_react.useLayoutEffect)(() => {
    if (!open || !position) return;
    const menu2 = menuRef.current;
    const trigger = triggerRef.current;
    if (!menu2 || !trigger) return;
    const menuWidth = menu2.offsetWidth;
    const rect = trigger.getBoundingClientRect();
    const settingsRect = trigger.closest(".lb-settings")?.getBoundingClientRect();
    const rightLimit = Math.min(
      window.innerWidth - VIEWPORT_MARGIN,
      settingsRect ? settingsRect.right : window.innerWidth - VIEWPORT_MARGIN
    );
    const nextLeft = Math.max(VIEWPORT_MARGIN, Math.min(rect.left, rightLimit - menuWidth));
    if (Math.abs(nextLeft - position.left) > 0.5) {
      setPosition((prev) => prev ? { ...prev, left: nextLeft } : prev);
    }
  }, [open, position, options.length]);
  (0, import_react.useEffect)(() => {
    if (!open || activeIndex < 0) return;
    const menu2 = menuRef.current;
    const item = menu2?.querySelector(`[data-index="${activeIndex}"]`);
    item?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);
  const menu = open && position && typeof document !== "undefined" ? (0, import_react_dom.createPortal)(
    /* @__PURE__ */ import_react.default.createElement(
      "div",
      {
        ref: menuRef,
        className: `lb-portal lb-select-menu${position.openUp ? " lb-select-menu-up" : ""}`,
        style: {
          ...portalVars,
          left: position.left,
          // 固定宽度（已夹在触发器与设置面板之间），hint 纵向换行，绝不横向撑出面板
          width: position.width,
          maxWidth: position.width,
          maxHeight: position.maxHeight,
          top: position.top,
          bottom: position.bottom
        },
        role: "listbox",
        tabIndex: -1,
        "aria-label": ariaLabel,
        "aria-activedescendant": `${id ?? "lb-select"}-opt-${activeIndex}`,
        onKeyDown: onMenuKeyDown
      },
      options.map((option, index) => {
        const isSelected = option.value === value;
        const isActive = index === activeIndex;
        return /* @__PURE__ */ import_react.default.createElement(
          "div",
          {
            key: `${option.value}::${index}`,
            id: `${id ?? "lb-select"}-opt-${index}`,
            "data-index": index,
            "data-active": isActive ? "true" : void 0,
            role: "option",
            "aria-selected": isSelected,
            className: `lb-select-option${isActive ? " lb-select-option-active" : ""}${isSelected ? " lb-select-option-selected" : ""}${option.invalid ? " lb-select-option-invalid" : ""}`,
            onMouseEnter: () => setActiveIndex(index),
            onMouseDown: (event) => event.preventDefault(),
            onClick: () => commit(index),
            title: option.label
          },
          /* @__PURE__ */ import_react.default.createElement("span", { className: "lb-select-check", "aria-hidden": "true" }, isSelected ? "\u2713" : ""),
          /* @__PURE__ */ import_react.default.createElement("span", { className: "lb-select-body" }, /* @__PURE__ */ import_react.default.createElement("span", { className: "lb-select-label" }, option.label), option.hint ? /* @__PURE__ */ import_react.default.createElement("span", { className: "lb-select-hint" }, option.hint) : null)
        );
      })
    ),
    document.body
  ) : null;
  return /* @__PURE__ */ import_react.default.createElement(import_react.default.Fragment, null, /* @__PURE__ */ import_react.default.createElement(
    "button",
    {
      ref: triggerRef,
      id,
      type: "button",
      className: `lb-select-trigger${open ? " lb-select-trigger-open" : ""}`,
      "aria-haspopup": "listbox",
      "aria-expanded": open,
      "aria-label": ariaLabel,
      title: title ?? triggerLabel,
      disabled,
      onClick: () => open ? close() : openMenu(),
      onKeyDown: onTriggerKeyDown
    },
    /* @__PURE__ */ import_react.default.createElement("span", { className: "lb-select-value" }, triggerLabel),
    /* @__PURE__ */ import_react.default.createElement("svg", { className: "lb-select-chevron", viewBox: "0 0 16 16", width: "12", height: "12", "aria-hidden": "true" }, /* @__PURE__ */ import_react.default.createElement("path", { d: "M4 6.5 8 10.5l4-4", fill: "none", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round", strokeLinejoin: "round" }))
  ), menu);
}

// src/client/ModelPicker.tsx
var import_react2 = __toESM(require("react"), 1);
var import_react_dom2 = require("react-dom");

// src/shared/model-picker-helpers.js
function effortOptionsOf(entry) {
  return entry?.reasoning?.efforts ?? [];
}
function badgeTextOf(badge, localeOverride = void 0) {
  if (typeof badge === "string") return badge.trim() || void 0;
  if (!badge || typeof badge !== "object") return void 0;
  const text = badge.text;
  if (typeof text === "string") return text.trim() || void 0;
  if (!text || typeof text !== "object") return void 0;
  const rawLocale = typeof localeOverride === "string" ? localeOverride : typeof navigator !== "undefined" && typeof navigator.language === "string" ? navigator.language : "";
  const locale = rawLocale.trim().toLowerCase();
  for (const key of [locale, locale.split("-")[0], "zh", "en"]) {
    if (!key) continue;
    const value = text[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  for (const value of Object.values(text)) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return void 0;
}
function findModel(groupId, modelId, catalog) {
  if (!groupId || !modelId || !catalog || !Array.isArray(catalog.groups)) return void 0;
  return catalog.groups.find((group) => group.id === groupId)?.models.find((entry) => entry.id === modelId);
}
function effortLabel(entry, effortId) {
  if (!effortId) return null;
  const option = effortOptionsOf(entry).find((item) => item.id === effortId);
  return option?.name || effortId;
}
function filterModelGroups(groups, query) {
  const list = Array.isArray(groups) ? groups : [];
  const keyword = typeof query === "string" ? query.trim().toLowerCase() : "";
  if (!keyword) return list;
  const matched = [];
  for (const group of list) {
    const groupHit = String(group?.name || "").toLowerCase().includes(keyword) || String(group?.id || "").toLowerCase().includes(keyword);
    const models = groupHit ? group.models : (group.models || []).filter(
      (entry) => String(entry?.name || "").toLowerCase().includes(keyword) || String(entry?.id || "").toLowerCase().includes(keyword)
    );
    if (models.length > 0) matched.push({ ...group, models });
  }
  return matched;
}

// src/client/ModelPicker.tsx
var PANEL_MAX_HEIGHT = 360;
var PANEL_MIN_HEIGHT = 160;
var VIEWPORT_MARGIN2 = 8;
var INHERITED_VARS2 = [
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
  "--background-elevated"
];
var FALLBACK_EFFORT_PREFERENCE = ["high", "medium", "low", "minimal", "off", "xhigh", "max"];
function toReasoningEffort(value) {
  return value ? value : null;
}
function ModelPicker(props) {
  const { mode, catalog, catalogError, provider, model, effort, desktopDefault, onChange, disabled = false } = props;
  const triggerRef = (0, import_react2.useRef)(null);
  const panelRef = (0, import_react2.useRef)(null);
  const [open, setOpen] = (0, import_react2.useState)(false);
  const [view, setView] = (0, import_react2.useState)("root");
  const [position, setPosition] = (0, import_react2.useState)(null);
  const [activeIndex, setActiveIndex] = (0, import_react2.useState)(0);
  const [portalVars, setPortalVars] = (0, import_react2.useState)({});
  const [query, setQuery] = (0, import_react2.useState)("");
  const searchRef = (0, import_react2.useRef)(null);
  const groups = catalog?.groups ?? [];
  const currentModel = (0, import_react2.useMemo)(() => findModel(provider, model, catalog), [provider, model, catalog]);
  const visibleGroups = (0, import_react2.useMemo)(() => filterModelGroups(groups, query), [groups, query]);
  const currentEfforts = (0, import_react2.useMemo)(() => effortOptionsOf(currentModel), [currentModel]);
  const staleProvider = Boolean(catalog) && Boolean(provider) && !groups.some((group) => group.id === provider);
  const staleModel = Boolean(catalog) && !staleProvider && Boolean(model) && !currentModel;
  const staleEffort = Boolean(catalog) && Boolean(effort) && Boolean(currentModel) && !currentEfforts.some((item) => item.id === effort);
  const modelLabel = currentModel?.name || model || "";
  const effortText = effortLabel(currentModel, effort);
  const catalogUnavailableLabel = (0, import_react2.useMemo)(() => {
    if (catalog) return null;
    const parts = [provider, model, effort].filter((item) => Boolean(item));
    return parts.length > 0 ? parts.join(" / ") : null;
  }, [catalog, provider, model, effort]);
  const triggerLabel = (0, import_react2.useMemo)(() => {
    if (catalogUnavailableLabel) return catalogUnavailableLabel;
    if (mode === "default") {
      if (!model) return effortText ? "\u8DDF\u968F DSH \u9ED8\u8BA4 \xB7 " + effortText : "\u8DDF\u968F DSH \u9ED8\u8BA4";
      return effortText ? modelLabel + " \xB7 " + effortText : modelLabel;
    }
    if (!provider || !model) return "\u672A\u914D\u7F6E";
    return effortText ? modelLabel + " \xB7 " + effortText : modelLabel;
  }, [mode, model, provider, modelLabel, effortText, catalogUnavailableLabel]);
  const { triggerModelText, triggerEffortText } = (0, import_react2.useMemo)(() => {
    if (catalogUnavailableLabel) return { triggerModelText: catalogUnavailableLabel, triggerEffortText: null };
    if (mode === "default" && !model) return { triggerModelText: "\u8DDF\u968F DSH \u9ED8\u8BA4", triggerEffortText: effortText };
    if (mode === "fallback" && (!provider || !model)) return { triggerModelText: "\u672A\u914D\u7F6E", triggerEffortText: null };
    return { triggerModelText: modelLabel, triggerEffortText: effortText };
  }, [mode, model, provider, modelLabel, effortText, catalogUnavailableLabel]);
  const warns = (0, import_react2.useMemo)(() => {
    const list = [];
    if (staleProvider) {
      list.push({ text: "\u6E20\u9053\u300C" + provider + "\u300D\u5DF2\u4E0D\u5728 DSH \u6A21\u578B\u76EE\u5F55\u4E2D", badge: "\u4E0D\u53EF\u7528" });
    }
    if (staleModel) {
      list.push({ text: "\u6A21\u578B\u300C" + model + "\u300D\u5DF2\u4E0D\u5728\u8BE5\u6E20\u9053\u7684\u6A21\u578B\u76EE\u5F55\u4E2D", badge: "\u4E0D\u53EF\u7528" });
    }
    if (staleEffort) {
      list.push({ text: "\u63A8\u7406\u7B49\u7EA7\u300C" + effort + "\u300D\u4E0D\u5728\u5F53\u524D\u6A21\u578B\u652F\u6301\u7684\u6863\u4F4D\u5185", badge: "\u6863\u4F4D\u65E0\u6548" });
    }
    return list;
  }, [staleProvider, staleModel, staleEffort, provider, model, effort]);
  const hasWarn = warns.length > 0;
  const rootEffortText = (0, import_react2.useMemo)(() => {
    if (mode === "default" && !model) return "\u8DDF\u968F\u6A21\u578B\u9ED8\u8BA4";
    if (currentEfforts.length === 0) {
      if (!model) return "\u8DDF\u968F\u6A21\u578B\u9ED8\u8BA4";
      if (currentModel && !effort) return "\u8DDF\u968F\u6A21\u578B\u9ED8\u8BA4";
      return "\u4E0D\u652F\u6301";
    }
    if (effortText) return effortText;
    if (mode === "default") return "\u8DDF\u968F\u6A21\u578B\u9ED8\u8BA4";
    return "\u672A\u9009\u62E9";
  }, [mode, model, effortText, currentEfforts.length, currentModel, effort]);
  const rootEffortHint = (0, import_react2.useMemo)(() => {
    if (mode === "default" && !model) return "\u5148\u9009\u62E9\u5177\u4F53\u6A21\u578B";
    if (currentModel && currentEfforts.length === 0) return "\u8BE5\u6A21\u578B\u4E0D\u652F\u6301\u601D\u8003\u7B49\u7EA7";
    return void 0;
  }, [mode, model, currentModel, currentEfforts.length]);
  const effortDisabled = !model || !currentModel || currentEfforts.length === 0;
  const hasQuery = query.trim().length > 0;
  const rows = (0, import_react2.useMemo)(() => {
    if (view === "root") {
      const list2 = [{ kind: "model", id: "model" }];
      if (!effortDisabled) list2.push({ kind: "effort", id: "effort" });
      return list2;
    }
    if (view === "model") {
      const list2 = hasQuery ? [] : [{ kind: "reset", id: "" }];
      for (const group of visibleGroups) {
        for (const entry of group.models) {
          list2.push({ kind: "model", id: entry.id, provider: group.id });
        }
      }
      return list2;
    }
    const list = [];
    if (mode === "default") list.push({ kind: "reset", id: "" });
    for (const option of currentEfforts) list.push({ kind: "effort", id: option.id });
    return list;
  }, [view, hasQuery, visibleGroups, mode, currentEfforts, effortDisabled]);
  const rowIsSelected = (0, import_react2.useCallback)(
    (row) => {
      if (row.kind === "model") return row.provider === provider && row.id === (model ?? "");
      if (row.kind === "effort") return row.id === (effort ?? "");
      if (view === "effort") return !effort;
      return !provider && !model && !effort;
    },
    [model, effort, provider, view]
  );
  const snapshotVars = (0, import_react2.useCallback)(() => {
    const node = triggerRef.current;
    if (!node || typeof window === "undefined") return;
    const computed = window.getComputedStyle(node);
    const next = {};
    for (const name2 of INHERITED_VARS2) {
      const raw = computed.getPropertyValue(name2).trim();
      if (raw) next[name2] = raw;
    }
    setPortalVars(next);
  }, []);
  const measure = (0, import_react2.useCallback)(() => {
    const node = triggerRef.current;
    if (!node || typeof window === "undefined") return;
    const rect = node.getBoundingClientRect();
    const settingsEl = node.closest(".lb-settings");
    const settingsRect = settingsEl?.getBoundingClientRect();
    const rightLimit = Math.min(
      window.innerWidth - VIEWPORT_MARGIN2,
      settingsRect ? settingsRect.right : window.innerWidth - VIEWPORT_MARGIN2
    );
    const panelWidth = settingsRect ? settingsRect.width : window.innerWidth;
    const minWidth = Math.max(rect.width, 260);
    const maxAllowed = Math.max(
      Math.min(rect.width + 96, panelWidth - 16),
      Math.min(minWidth, rightLimit - VIEWPORT_MARGIN2)
    );
    const width = Math.max(220, Math.min(minWidth, maxAllowed));
    const left = Math.max(VIEWPORT_MARGIN2, Math.min(rect.left, rightLimit - width));
    const spaceBelow = window.innerHeight - rect.bottom - VIEWPORT_MARGIN2;
    const spaceAbove = rect.top - VIEWPORT_MARGIN2;
    const openUp = spaceBelow < Math.min(PANEL_MAX_HEIGHT, 200) && spaceAbove > spaceBelow;
    const maxHeight = Math.max(PANEL_MIN_HEIGHT, Math.min(PANEL_MAX_HEIGHT, openUp ? spaceAbove : spaceBelow));
    setPosition({
      left,
      width,
      maxHeight,
      openUp,
      ...openUp ? { bottom: window.innerHeight - rect.top + 6 } : { top: rect.bottom + 6 }
    });
  }, []);
  const close = (0, import_react2.useCallback)(() => {
    setOpen(false);
    setPosition(null);
    setView("root");
    setActiveIndex(0);
    setQuery("");
  }, []);
  const openPanel = (0, import_react2.useCallback)(() => {
    if (disabled) return;
    snapshotVars();
    measure();
    setView("root");
    setActiveIndex(0);
    setQuery("");
    setOpen(true);
  }, [disabled, measure, snapshotVars]);
  const goBack = (0, import_react2.useCallback)(() => {
    setView("root");
    setActiveIndex(0);
    setQuery("");
  }, []);
  const commitModel = (0, import_react2.useCallback)(
    (nextProvider, nextModel) => {
      const entry = findModel(nextProvider, nextModel, catalog);
      const options = effortOptionsOf(entry);
      if (options.length === 0) {
        onChange({ provider: nextProvider, model: nextModel, reasoningEffort: null });
        close();
        triggerRef.current?.focus();
        return;
      }
      const keep = options.some((item) => item.id === effort);
      let nextEffort;
      if (keep) {
        nextEffort = toReasoningEffort(effort);
      } else if (mode === "default") {
        nextEffort = null;
      } else {
        const preferred = FALLBACK_EFFORT_PREFERENCE.find((candidate) => options.some((item) => item.id === candidate)) ?? (entry?.reasoning?.defaultEffort && options.some((item) => item.id === entry.reasoning?.defaultEffort) ? entry.reasoning.defaultEffort : options[0].id);
        nextEffort = toReasoningEffort(preferred);
      }
      onChange({ provider: nextProvider, model: nextModel, reasoningEffort: nextEffort });
      setView("effort");
      setActiveIndex(0);
    },
    [catalog, effort, mode, onChange, close]
  );
  const commitReset = (0, import_react2.useCallback)(() => {
    onChange({ provider: null, model: null, reasoningEffort: null });
    close();
    triggerRef.current?.focus();
  }, [close, onChange]);
  const commitEffort = (0, import_react2.useCallback)(
    (nextEffort) => {
      onChange({ provider, model, reasoningEffort: nextEffort });
      close();
      triggerRef.current?.focus();
    },
    [close, model, onChange, provider]
  );
  const activateRow = (0, import_react2.useCallback)(
    (index) => {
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
    [rows, view, commitReset, commitModel, commitEffort]
  );
  (0, import_react2.useEffect)(() => {
    if (!open) return;
    measure();
    panelRef.current?.focus({ preventScroll: true });
    const onPointerDown = (event) => {
      const targetNode = event.target;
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
  (0, import_react2.useLayoutEffect)(() => {
    const last = Math.max(0, rows.length - 1);
    if (activeIndex > last) setActiveIndex(last);
  }, [rows.length, activeIndex]);
  (0, import_react2.useLayoutEffect)(() => {
    if (!open || !position) return;
    const panel2 = panelRef.current;
    const trigger = triggerRef.current;
    if (!panel2 || !trigger) return;
    const panelWidth = panel2.offsetWidth;
    const rect = trigger.getBoundingClientRect();
    const settingsRect = trigger.closest(".lb-settings")?.getBoundingClientRect();
    const rightLimit = Math.min(
      window.innerWidth - VIEWPORT_MARGIN2,
      settingsRect ? settingsRect.right : window.innerWidth - VIEWPORT_MARGIN2
    );
    const nextLeft = Math.max(VIEWPORT_MARGIN2, Math.min(rect.left, rightLimit - panelWidth));
    if (Math.abs(nextLeft - position.left) > 0.5) {
      setPosition((prev) => prev ? { ...prev, left: nextLeft } : prev);
    }
  }, [open, position, view, rows.length]);
  (0, import_react2.useEffect)(() => {
    if (open && view === "model") searchRef.current?.focus();
  }, [open, view]);
  (0, import_react2.useEffect)(() => {
    if (!open || activeIndex < 0) return;
    const item = panelRef.current?.querySelector('[data-row-index="' + activeIndex + '"]');
    item?.scrollIntoView({ block: "nearest" });
  }, [open, activeIndex]);
  const onTriggerKeyDown = (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      if (!open) openPanel();
    }
  };
  const onPanelKeyDown = (event) => {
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
  const onSearchKeyDown = (event) => {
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
  const renderRow = (index, kind, id, title, subtitle, selected, onActivate, extraClass = "", goesInto = false, tooltip) => {
    const isActive = index === activeIndex;
    return /* @__PURE__ */ import_react2.default.createElement(
      "div",
      {
        key: kind + "::" + id,
        "data-row-index": index,
        "data-active": isActive ? "true" : void 0,
        role: "option",
        "aria-selected": selected,
        className: "lb-picker-row" + (isActive ? " lb-picker-row-active" : "") + (selected ? " lb-picker-row-selected" : "") + (extraClass ? " " + extraClass : ""),
        onMouseEnter: () => setActiveIndex(index),
        onMouseDown: (event) => event.preventDefault(),
        onClick: onActivate,
        title: tooltip || title
      },
      /* @__PURE__ */ import_react2.default.createElement("span", { className: "lb-picker-row-body" }, /* @__PURE__ */ import_react2.default.createElement("span", { className: "lb-picker-row-title" }, title), subtitle ? /* @__PURE__ */ import_react2.default.createElement("span", { className: "lb-picker-row-desc" }, subtitle) : null),
      selected ? /* @__PURE__ */ import_react2.default.createElement("svg", { className: "lb-picker-check", viewBox: "0 0 16 16", width: "14", height: "14", "aria-hidden": "true" }, /* @__PURE__ */ import_react2.default.createElement("path", { d: "M3.2 8.4 6.5 11.7 12.8 4.8", fill: "none", stroke: "currentColor", strokeWidth: "1.8", strokeLinecap: "round", strokeLinejoin: "round" })) : null,
      goesInto ? /* @__PURE__ */ import_react2.default.createElement("svg", { className: "lb-picker-row-chevron", viewBox: "0 0 16 16", width: "13", height: "13", "aria-hidden": "true" }, /* @__PURE__ */ import_react2.default.createElement("path", { d: "M6.2 3.8 10.4 8l-4.2 4.2", fill: "none", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round", strokeLinejoin: "round" })) : null
    );
  };
  const renderBody = () => {
    if (!catalog) {
      return /* @__PURE__ */ import_react2.default.createElement("p", { className: "lb-picker-empty" }, "\u6A21\u578B\u76EE\u5F55\u4E0D\u53EF\u7528", catalogError ? "\uFF08" + catalogError + "\uFF09" : "", "\uFF0C\u6682\u65F6\u65E0\u6CD5\u9009\u62E9\u6A21\u578B\u6216\u63A8\u7406\u7B49\u7EA7\u3002");
    }
    if (view === "root") {
      const modelRow = renderRow(
        0,
        "model",
        "model",
        "\u6A21\u578B",
        currentModel?.name || model || (mode === "default" ? "\u8DDF\u968F DSH \u9ED8\u8BA4" : "\u672A\u914D\u7F6E"),
        false,
        () => {
          setView("model");
          setActiveIndex(0);
        },
        "lb-picker-root-row",
        true
      );
      const effortRow = renderRow(
        1,
        "effort",
        "effort",
        "\u63A8\u7406\u7B49\u7EA7",
        rootEffortText,
        false,
        () => {
          if (effortDisabled) return;
          setView("effort");
          setActiveIndex(0);
        },
        "lb-picker-root-row" + (effortDisabled ? " lb-picker-row-disabled" : ""),
        !effortDisabled
      );
      return /* @__PURE__ */ import_react2.default.createElement(import_react2.default.Fragment, null, modelRow, /* @__PURE__ */ import_react2.default.createElement("div", { className: "lb-picker-root-effort", title: rootEffortHint ?? "" }, effortRow, rootEffortHint ? /* @__PURE__ */ import_react2.default.createElement("span", { className: "lb-picker-row-hint" }, rootEffortHint) : null));
    }
    if (view === "model") {
      const nodes2 = [];
      let index2 = 0;
      if (!hasQuery) {
        nodes2.push(
          renderRow(
            0,
            "reset",
            "",
            mode === "default" ? "\u8DDF\u968F DSH \u9ED8\u8BA4" : "\u672A\u914D\u7F6E\uFF08\u4E0D\u81EA\u52A8\u964D\u7EA7\uFF09",
            mode === "default" && desktopDefault ? "\u5F53\u524D\uFF1A" + desktopDefault.model : void 0,
            rowIsSelected({ kind: "reset", id: "" }),
            commitReset,
            "lb-picker-row-reset"
          )
        );
        index2 = 1;
        if (visibleGroups.length > 0) {
          nodes2.push(/* @__PURE__ */ import_react2.default.createElement("div", { className: "lb-picker-sep", key: "reset-sep", "aria-hidden": "true" }));
        }
      }
      if (visibleGroups.length === 0) {
        nodes2.push(
          /* @__PURE__ */ import_react2.default.createElement("p", { className: "lb-picker-empty", key: "empty" }, hasQuery ? "\u6CA1\u6709\u5339\u914D\u7684\u6A21\u578B" : "\u6A21\u578B\u76EE\u5F55\u4E3A\u7A7A\uFF0C\u6682\u65F6\u6CA1\u6709\u53EF\u9009\u6E20\u9053\u4E0E\u6A21\u578B\u3002")
        );
      }
      for (const group of visibleGroups) {
        nodes2.push(
          /* @__PURE__ */ import_react2.default.createElement("div", { className: "lb-picker-group-title", key: "g::" + group.id, title: group.id }, group.name || group.id)
        );
        for (const entry of group.models) {
          const itemTooltip = entry.description ? `${entry.name || entry.id} \u2014 ${entry.description}` : entry.name || entry.id;
          nodes2.push(
            renderRow(
              index2,
              "model",
              group.id + "::" + entry.id,
              entry.name || entry.id,
              badgeTextOf(entry.badge),
              provider === group.id && model === entry.id,
              () => commitModel(group.id, entry.id),
              "",
              false,
              itemTooltip
            )
          );
          index2 += 1;
        }
      }
      return nodes2;
    }
    const nodes = [];
    let index = 0;
    if (mode === "default") {
      const defaultEffortOption = currentEfforts.find((item) => item.id === currentModel?.reasoning?.defaultEffort);
      nodes.push(
        renderRow(
          0,
          "reset",
          "",
          "\u8DDF\u968F\u6A21\u578B\u9ED8\u8BA4",
          defaultEffortOption ? "\u9ED8\u8BA4\uFF1A" + defaultEffortOption.name : void 0,
          !effort,
          () => commitEffort(null),
          "lb-picker-row-reset"
        )
      );
      if (currentEfforts.length > 0) {
        nodes.push(/* @__PURE__ */ import_react2.default.createElement("div", { className: "lb-picker-sep", key: "effort-sep", "aria-hidden": "true" }));
      }
      index = 1;
    }
    if (currentEfforts.length === 0) {
      nodes.push(
        /* @__PURE__ */ import_react2.default.createElement("p", { className: "lb-picker-empty", key: "empty" }, mode === "fallback" ? "\u5F53\u524D\u6A21\u578B\u4E0D\u652F\u6301\u601D\u8003\u7B49\u7EA7\uFF0C\u65E0\u9700\u9009\u62E9\u5177\u4F53\u6863\u4F4D\u3002" : "\u5F53\u524D\u6A21\u578B\u4E0D\u652F\u6301\u601D\u8003\u7B49\u7EA7\u3002")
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
          void 0,
          option.id === effort,
          () => commitEffort(toReasoningEffort(option.id)),
          "",
          false,
          option.description || option.name || option.id
        )
      );
      index += 1;
    }
    return nodes;
  };
  const panel = open && position && typeof document !== "undefined" ? (0, import_react_dom2.createPortal)(
    /* @__PURE__ */ import_react2.default.createElement(
      "div",
      {
        ref: panelRef,
        className: "lb-portal lb-picker-panel" + (view !== "root" ? " lb-picker-panel-sub" : "") + (position.openUp ? " lb-picker-panel-up" : ""),
        style: {
          ...portalVars,
          left: position.left,
          width: position.width,
          maxWidth: position.width,
          maxHeight: position.maxHeight,
          top: position.top,
          bottom: position.bottom
        },
        role: "listbox",
        tabIndex: -1,
        "aria-label": mode === "default" ? "\u9ED8\u8BA4\u6267\u884C\u6A21\u578B" : "\u5E94\u6025\u515C\u5E95\u6A21\u578B",
        onKeyDown: onPanelKeyDown
      },
      hasWarn ? /* @__PURE__ */ import_react2.default.createElement("div", { className: "lb-picker-alert", role: "alert" }, /* @__PURE__ */ import_react2.default.createElement("span", { className: "lb-picker-alert-title" }, "\u5F53\u524D\u914D\u7F6E\u5DF2\u5931\u6548"), warns.map((warn) => /* @__PURE__ */ import_react2.default.createElement("span", { className: "lb-picker-alert-line", key: warn.text }, /* @__PURE__ */ import_react2.default.createElement("span", { className: "lb-picker-badge-warn" }, warn.badge), warn.text, "\uFF0C\u8BF7\u91CD\u65B0\u9009\u62E9\u3002"))) : null,
      view === "model" && catalog ? /* @__PURE__ */ import_react2.default.createElement("div", { className: "lb-picker-topbar" }, /* @__PURE__ */ import_react2.default.createElement(
        "button",
        {
          type: "button",
          tabIndex: -1,
          className: "lb-picker-back-icon",
          title: "\u8FD4\u56DE",
          "aria-label": "\u8FD4\u56DE",
          onMouseDown: (event) => event.preventDefault(),
          onClick: goBack
        },
        /* @__PURE__ */ import_react2.default.createElement("svg", { viewBox: "0 0 16 16", width: "14", height: "14", "aria-hidden": "true" }, /* @__PURE__ */ import_react2.default.createElement("path", { d: "M9.8 3.8 5.6 8l4.2 4.2", fill: "none", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round", strokeLinejoin: "round" }))
      ), /* @__PURE__ */ import_react2.default.createElement(
        "input",
        {
          ref: searchRef,
          type: "search",
          role: "searchbox",
          className: "lb-picker-search-input",
          "aria-label": "\u641C\u7D22\u6A21\u578B",
          placeholder: "\u641C\u7D22\u6A21\u578B...",
          value: query,
          onChange: (event) => {
            setQuery(event.target.value);
            setActiveIndex(0);
          },
          onKeyDown: onSearchKeyDown
        }
      ), hasQuery ? /* @__PURE__ */ import_react2.default.createElement(
        "button",
        {
          type: "button",
          tabIndex: -1,
          className: "lb-picker-clear-icon",
          title: "\u6E05\u7A7A",
          "aria-label": "\u6E05\u7A7A\u641C\u7D22",
          onMouseDown: (event) => event.preventDefault(),
          onClick: () => {
            setQuery("");
            setActiveIndex(0);
            searchRef.current?.focus();
          }
        },
        /* @__PURE__ */ import_react2.default.createElement("svg", { viewBox: "0 0 16 16", width: "12", height: "12", "aria-hidden": "true" }, /* @__PURE__ */ import_react2.default.createElement("path", { d: "M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5", fill: "none", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round" }))
      ) : null) : null,
      view === "effort" || view === "model" && !catalog ? /* @__PURE__ */ import_react2.default.createElement("div", { className: "lb-picker-topbar lb-picker-topbar-effort" }, /* @__PURE__ */ import_react2.default.createElement(
        "button",
        {
          type: "button",
          tabIndex: -1,
          className: "lb-picker-back",
          onMouseDown: (event) => event.preventDefault(),
          onClick: goBack
        },
        /* @__PURE__ */ import_react2.default.createElement("svg", { viewBox: "0 0 16 16", width: "13", height: "13", "aria-hidden": "true" }, /* @__PURE__ */ import_react2.default.createElement("path", { d: "M9.8 3.8 5.6 8l4.2 4.2", fill: "none", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round", strokeLinejoin: "round" })),
        "\u8FD4\u56DE"
      ), /* @__PURE__ */ import_react2.default.createElement("span", { className: "lb-picker-topbar-title" }, view === "effort" ? "\u63A8\u7406\u7B49\u7EA7" : "\u9009\u62E9\u6A21\u578B")) : null,
      /* @__PURE__ */ import_react2.default.createElement("div", { className: "lb-picker-body" }, renderBody())
    ),
    document.body
  ) : null;
  return /* @__PURE__ */ import_react2.default.createElement(import_react2.default.Fragment, null, /* @__PURE__ */ import_react2.default.createElement(
    "button",
    {
      ref: triggerRef,
      type: "button",
      className: "lb-select-trigger lb-picker-trigger" + (open ? " lb-select-trigger-open" : ""),
      "aria-haspopup": "listbox",
      "aria-expanded": open,
      "aria-label": mode === "default" ? "\u9ED8\u8BA4\u6267\u884C\u6A21\u578B" : "\u5E94\u6025\u515C\u5E95\u6A21\u578B",
      title: triggerLabel,
      disabled,
      onClick: onTriggerClick,
      onKeyDown: onTriggerKeyDown
    },
    /* @__PURE__ */ import_react2.default.createElement("span", { className: "lb-select-value" }, /* @__PURE__ */ import_react2.default.createElement("span", { className: "lb-picker-trigger-model" }, triggerModelText), triggerEffortText ? /* @__PURE__ */ import_react2.default.createElement("span", { className: "lb-picker-trigger-effort" }, triggerEffortText) : null),
    hasWarn ? /* @__PURE__ */ import_react2.default.createElement("span", { className: "lb-picker-badge-warn" }, warns[0].badge) : null,
    /* @__PURE__ */ import_react2.default.createElement("svg", { className: "lb-select-chevron", viewBox: "0 0 16 16", width: "12", height: "12", "aria-hidden": "true" }, /* @__PURE__ */ import_react2.default.createElement("path", { d: "M4 6.5 8 10.5l4-4", fill: "none", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round", strokeLinejoin: "round" }))
  ), panel);
}

// src/client/SettingsSection.tsx
var BUILTIN_PRESETS = {
  standard: { name: "\u6807\u51C6\u6A21\u5F0F", description: "\u5904\u7406\u4EE3\u7801\u3001\u6587\u4EF6\u548C\u8D44\u6599\uFF0C\u9002\u5408\u5927\u591A\u6570\u4EFB\u52A1\u3002" },
  chat: { name: "\u804A\u5929\u6A21\u5F0F", description: "\u63A5\u8FD1 DeepSeek \u7F51\u9875\u7AEF\u7684\u5BF9\u8BDD\u4F53\u9A8C\uFF0C\u4EC5\u6309\u9700\u8054\u7F51\u641C\u7D22\uFF0C\u4E0D\u8BFB\u5199\u672C\u5730\u6587\u4EF6\u6216\u6267\u884C\u547D\u4EE4\u3002" },
  ptc: { name: "PTC \u6A21\u5F0F", description: "\u5305\u542B\u6807\u51C6\u6A21\u5F0F\u7684\u5168\u90E8\u80FD\u529B\uFF0C\u66F4\u9002\u5408\u6279\u91CF\u8C03\u7528\u5DE5\u5177\u5E76\u6C47\u603B\u7ED3\u679C\u7684\u4EFB\u52A1\u3002" },
  minimal: { name: "\u6781\u7B80\u6A21\u5F0F", description: "\u4EC5\u7EC8\u7AEF\u4E0E\u56FE\u7247\u8BFB\u53D6\u5DE5\u5177\uFF0C\u652F\u6301\u4E0A\u4E0B\u6587\u538B\u7F29\uFF0C\u9002\u5408\u5BF9\u6BD4\u57FA\u7840\u8868\u73B0\u3002" },
  cordis: { name: "\u521B\u9020\u6A21\u5F0F", description: "\u5728\u6807\u51C6\u80FD\u529B\u4E4B\u4E0A\u589E\u52A0\u8FD0\u884C\u65F6\u68C0\u67E5\uFF0C\u7528\u4E8E\u521B\u5EFA\u63D2\u4EF6\u4E0E\u4E13\u5C5E\u9884\u8BBE\u3002" }
};
var DEFAULT_REPORT_TEMPLATE = "{sessionId}-{timestamp}.md";
var REUSE_DEFAULT_MINUTES = 120;
var PENDING_INPUT_DEFAULT_SEC = 10;
var STALL_DEFAULT_SEC = 180;
var STREAM_HEARTBEAT_FALLBACK_SEC = 90;
function resolveEffectiveStreamHeartbeatSec(streamHeartbeatSec, stallTimeoutSec) {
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
function calcOffloadPreview(limit) {
  const safeLimit = Number.isFinite(limit) && limit > 0 ? Math.round(limit) : 8e3;
  const step = safeLimit >= 8e3 ? 500 : 100;
  const snap = (v) => Math.max(200, Math.round(v / step) * step);
  const head = Math.min(snap(safeLimit * 0.375), Math.floor(safeLimit * 0.45));
  const tail = Math.min(snap(safeLimit * 0.425), Math.floor(safeLimit * 0.5));
  return { head, tail, total: head + tail };
}
var SUMMARY_LIMIT_PRESETS = [
  { value: "4000", label: "\u7CBE\u7B80\uFF08\u7EA6 4 \u5343\u5B57\u7B26\uFF09", hint: "\u843D\u76D8\u9884\u89C8\uFF1A\u5934 1,500 + \u5C3E 1,700\uFF08\u5171 3,200 \u5B57\u7B26\uFF09" },
  { value: "8000", label: "\u6807\u51C6\uFF08\u7EA6 8 \u5343\u5B57\u7B26 \xB7 \u63A8\u8350\uFF09", hint: "\u843D\u76D8\u9884\u89C8\uFF1A\u5934 3,000 + \u5C3E 3,500\uFF08\u5171 6,500 \u5B57\u7B26\uFF09" },
  { value: "12000", label: "\u8F83\u5BBD\uFF08\u7EA6 1.2 \u4E07\u5B57\u7B26\uFF09", hint: "\u843D\u76D8\u9884\u89C8\uFF1A\u5934 4,500 + \u5C3E 5,000\uFF08\u5171 9,500 \u5B57\u7B26\uFF09" },
  { value: "16000", label: "\u5BBD\u677E\uFF08\u7EA6 1.6 \u4E07\u5B57\u7B26\uFF09", hint: "\u843D\u76D8\u9884\u89C8\uFF1A\u5934 6,000 + \u5C3E 7,000\uFF08\u5171 13,000 \u5B57\u7B26\uFF09" }
];
var SPIN_MIN_MS = 480;
var NOTICE_TTL_MS = 3200;
function toForm(config) {
  return {
    ...config,
    reuseMaxIdleMinutes: String(config.reuseMaxIdleMinutes),
    defaultTimeoutSec: String(config.defaultTimeoutSec),
    defaultStallTimeoutSec: String(config.defaultStallTimeoutSec),
    pendingInputNotifySec: String(config.pendingInputNotifySec ?? PENDING_INPUT_DEFAULT_SEC),
    streamHeartbeatSec: config.streamHeartbeatSec === null || config.streamHeartbeatSec === void 0 ? "" : String(config.streamHeartbeatSec),
    inlineSummaryLimit: String(config.inlineSummaryLimit),
    offloadHeadChars: String(config.offloadHeadChars),
    offloadTailChars: String(config.offloadTailChars),
    maxReportFiles: String(config.maxReportFiles),
    maxConvMapEntries: String(config.maxConvMapEntries),
    headlessMode: config.headlessMode ?? "off",
    headlessIdleMinutes: String(config.headlessIdleMinutes ?? 10)
  };
}
function fromForm(form, sticky) {
  const num = (raw, fallback) => {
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
    streamHeartbeatSec: form.streamHeartbeatSec.trim() === "" ? null : num(form.streamHeartbeatSec, sticky.streamHeartbeatSec ?? STREAM_HEARTBEAT_FALLBACK_SEC),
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
    headlessIdleMinutes: num(form.headlessIdleMinutes, sticky.headlessIdleMinutes ?? 10)
  };
}
function formatBytes(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}
function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1e3));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m > 0 ? `${m}m${String(s).padStart(2, "0")}s` : `${s}s`;
}
function useArmedConfirm() {
  const [armed, setArmed] = (0, import_react3.useState)(null);
  const timer = (0, import_react3.useRef)(null);
  (0, import_react3.useEffect)(() => () => {
    if (timer.current !== null) window.clearTimeout(timer.current);
  }, []);
  const confirm = (0, import_react3.useCallback)((key) => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    if (armed === key) {
      setArmed(null);
      return true;
    }
    setArmed(key);
    timer.current = window.setTimeout(() => setArmed(null), 4e3);
    return false;
  }, [armed]);
  return { armed, confirm };
}
function Cell(props) {
  return /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell" }, /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell-text" }, /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-cell-title" }, props.title), props.note ? /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-cell-note" }, props.note) : null), props.children ? /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell-control" }, props.children) : null);
}
function Toggle(props) {
  return /* @__PURE__ */ import_react3.default.createElement("label", { className: "lb-switch", "aria-label": props.label }, /* @__PURE__ */ import_react3.default.createElement("input", { type: "checkbox", checked: props.checked, onChange: (event) => props.onChange(event.target.checked) }), /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-switch-track", "aria-hidden": "true" }));
}
function NumField(props) {
  return /* @__PURE__ */ import_react3.default.createElement("label", { className: `lb-num-field${props.wide ? " lb-num-field-wide" : ""}` }, /* @__PURE__ */ import_react3.default.createElement(
    "input",
    {
      type: "number",
      min: props.min,
      max: props.max,
      className: "lb-num-field-input",
      value: props.value,
      "aria-label": props.ariaLabel,
      onChange: (event) => props.onChange(event.target.value)
    }
  ), /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-num-field-unit" }, props.unit));
}
function formatHumanDuration(seconds) {
  if (!Number.isFinite(seconds) || seconds <= 0) return "\u5DF2\u5173\u95ED";
  const rounded = Math.round(seconds);
  if (rounded < 60) return `${rounded} \u79D2`;
  const m = Math.floor(rounded / 60);
  const s = rounded % 60;
  return s === 0 ? `${m} \u5206\u949F` : `${m} \u5206 ${s} \u79D2`;
}
function DurationSliderCell(props) {
  const { title, note, valueSec, unit, min, max, minLabel, maxLabel, enabled, canDisable, onToggle, onChangeSec } = props;
  const rawSec = Number(valueSec) || 0;
  const unitVal = unit === "m" ? Math.round(rawSec / 60) : Math.round(rawSec);
  const sliderVal = Math.min(max, Math.max(min, unitVal || min));
  const pct = max > min ? (sliderVal - min) / (max - min) * 100 : 0;
  return /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-slider-cell" }, /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-slider-head" }, /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell-text" }, /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-cell-title" }, title), /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-cell-note" }, note)), /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-slider-right" }, /* @__PURE__ */ import_react3.default.createElement("span", { className: `lb-slider-value${enabled ? "" : " lb-slider-value-off"}` }, enabled ? formatHumanDuration(rawSec) : "\u5DF2\u5173\u95ED"), canDisable && onToggle && /* @__PURE__ */ import_react3.default.createElement(Toggle, { checked: enabled, onChange: onToggle, label: title }))), enabled && /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-slider-track-row" }, /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-slider-bound" }, minLabel), /* @__PURE__ */ import_react3.default.createElement(
    "input",
    {
      type: "range",
      className: "lb-range",
      min,
      max,
      step: 1,
      value: sliderVal,
      "aria-label": title,
      style: { "--lb-slider-pct": `${pct.toFixed(1)}%` },
      onChange: (event) => {
        const v = Number(event.target.value);
        onChangeSec(String(unit === "m" ? v * 60 : v));
      }
    }
  ), /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-slider-bound" }, maxLabel)));
}
function Group(props) {
  return /* @__PURE__ */ import_react3.default.createElement("section", { className: "lb-group" }, /* @__PURE__ */ import_react3.default.createElement("h3", { className: "lb-group-title" }, props.title), /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-card" }, props.children));
}
function BridgeSettings() {
  const [state, setState] = (0, import_react3.useState)(null);
  const [selectedHostId, setSelectedHostId] = (0, import_react3.useState)("");
  const [form, setForm] = (0, import_react3.useState)(null);
  const [sticky, setSticky] = (0, import_react3.useState)(null);
  const [loading, setLoading] = (0, import_react3.useState)(true);
  const [refreshing, setRefreshing] = (0, import_react3.useState)(false);
  const [refreshTick, setRefreshTick] = (0, import_react3.useState)(0);
  const [noticeKey, setNoticeKey] = (0, import_react3.useState)(0);
  const [busy, setBusy] = (0, import_react3.useState)(null);
  const [error, setError] = (0, import_react3.useState)("");
  const [notice, setNotice] = (0, import_react3.useState)("");
  const { armed, confirm } = useArmedConfirm();
  const streamHeartbeatRestoreRef = (0, import_react3.useRef)("");
  const showNotice = (0, import_react3.useCallback)((text) => {
    setNotice(text);
    setNoticeKey((key) => key + 1);
  }, []);
  (0, import_react3.useEffect)(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), NOTICE_TTL_MS);
    return () => window.clearTimeout(timer);
  }, [notice, noticeKey]);
  const load = (0, import_react3.useCallback)(async (signal) => {
    const next = await api.readState(signal);
    setState(next);
    setSticky(next.config);
    setForm((current) => current ?? toForm(next.config));
    return next;
  }, []);
  const refreshSilently = (0, import_react3.useCallback)(async () => {
    const next = await api.readState();
    setState(next);
    return next;
  }, []);
  (0, import_react3.useEffect)(() => {
    const controller = new AbortController();
    void load(controller.signal).catch((reason) => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "\u6865\u63A5\u72B6\u6001\u8BFB\u53D6\u5931\u8D25");
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [load]);
  (0, import_react3.useEffect)(() => {
    let timer = null;
    let inFlight = false;
    const schedule = () => {
      if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
      if (timer !== null) window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        timer = null;
        if (inFlight) return;
        inFlight = true;
        void refreshSilently().catch(() => {
        }).finally(() => {
          inFlight = false;
        });
      }, 2e3);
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
  const refresh = async () => {
    setRefreshing(true);
    setError("");
    const startedAt = Date.now();
    try {
      const next = await api.readState();
      setState(next);
      setSticky(next.config);
      setForm(toForm(next.config));
      if (form) showNotice("\u5DF2\u5237\u65B0\u6700\u65B0\u914D\u7F6E\uFF08\u672A\u4FDD\u5B58\u7684\u4FEE\u6539\u5DF2\u8FD8\u539F\uFF09\u3002");
      setRefreshTick((tick) => tick + 1);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "\u5237\u65B0\u5931\u8D25");
    } finally {
      const elapsed = Date.now() - startedAt;
      if (elapsed < SPIN_MIN_MS) {
        await new Promise((resolve) => window.setTimeout(resolve, SPIN_MIN_MS - elapsed));
      }
      setRefreshing(false);
    }
  };
  const update = (key, value) => {
    setForm((current) => current ? { ...current, [key]: value } : current);
    setNotice("");
  };
  const catalog = state?.models ?? null;
  const catalogError = catalog ? null : state?.modelsError ?? null;
  const reuseMinutes = Number(form?.reuseMaxIdleMinutes) || 0;
  const reuseLimitEnabled = form !== null && form.reuseMaxIdleMinutes.trim() !== "0";
  const pendingInputSeconds = Number(form?.pendingInputNotifySec) || 0;
  const pendingInputEnabled = form !== null && form.pendingInputNotifySec.trim() !== "0";
  const stallSeconds = Number(form?.defaultStallTimeoutSec) || 0;
  const stallEnabled = form !== null && form.defaultStallTimeoutSec.trim() !== "0";
  const streamHeartbeatAuto = form !== null && form.streamHeartbeatSec.trim() === "";
  const streamHeartbeatSeconds = Number(form?.streamHeartbeatSec) || 0;
  const streamHeartbeatEnabled = form !== null && form.streamHeartbeatSec.trim() !== "0";
  const effectiveStreamHeartbeatSec = streamHeartbeatAuto ? resolveEffectiveStreamHeartbeatSec(null, stallSeconds) : streamHeartbeatSeconds;
  const streamHeartbeatSliderValue = streamHeartbeatAuto ? String(effectiveStreamHeartbeatSec) : form?.streamHeartbeatSec ?? "";
  const presetOptionRows = (0, import_react3.useMemo)(() => {
    const rows = /* @__PURE__ */ new Map();
    const livePresets = state?.presets ?? [];
    if (livePresets.length > 0) {
      for (const preset of livePresets) {
        const builtin = BUILTIN_PRESETS[preset.id];
        rows.set(preset.id, { id: preset.id, label: preset.name || builtin?.name || preset.id });
      }
    } else {
      for (const [id, meta] of Object.entries(BUILTIN_PRESETS)) {
        rows.set(id, { id, label: meta.name });
      }
    }
    const current = form?.defaultAgentPreset?.trim();
    if (current && !rows.has(current)) rows.set(current, { id: current, label: "\u81EA\u5B9A\u4E49\u9884\u8BBE" });
    return [...rows.values()];
  }, [state?.presets, form?.defaultAgentPreset]);
  const summaryLimitOptions = (0, import_react3.useMemo)(() => {
    const current = form?.inlineSummaryLimit.trim() || "";
    if (!current || SUMMARY_LIMIT_PRESETS.some((item) => item.value === current)) {
      return SUMMARY_LIMIT_PRESETS;
    }
    return [
      ...SUMMARY_LIMIT_PRESETS,
      { value: current, label: `\u81EA\u5B9A\u4E49\uFF08${current} \u5B57\u7B26\uFF09`, hint: "\u6CBF\u7528\u5F53\u524D\u914D\u7F6E\u6587\u4EF6\u4E2D\u7684\u81EA\u5B9A\u4E49\u9608\u503C" }
    ];
  }, [form?.inlineSummaryLimit]);
  const effectiveReportDir = form?.reportDir.trim() || state?.reports?.dir || "~/.dsh/live-bridge-reports";
  const pathSep = state?.reports?.sep || "/";
  const reportExamplePath = (0, import_react3.useMemo)(() => {
    const template = form?.reportFileNameTemplate.trim() || DEFAULT_REPORT_TEMPLATE;
    const stamp = "20260101-0930-000";
    const rendered = template.replaceAll("{sessionId}", "session-xxxx").replaceAll("{timestamp}", stamp).replaceAll("{date}", stamp.slice(0, 8)).replaceAll("{title}", "report");
    const fileName = /\.[A-Za-z0-9]{1,8}$/.test(rendered) ? rendered : `${rendered}.md`;
    const base = effectiveReportDir.replace(/[\\/]+$/u, "");
    return form?.reportGroupByWorkspace ? [base, "<\u5DE5\u4F5C\u533A>", fileName].join(pathSep) : [base, fileName].join(pathSep);
  }, [form?.reportFileNameTemplate, form?.reportGroupByWorkspace, effectiveReportDir, pathSep]);
  const dirty = (0, import_react3.useMemo)(() => {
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
      setState(
        (current) => current ? { ...current, config: payload.config, configSources: payload.sources, configFile: payload.file } : current
      );
      showNotice("\u5DF2\u4FDD\u5B58\u5E76\u5373\u65F6\u751F\u6548\u3002");
      await refreshSilently();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "\u8BBE\u7F6E\u4FDD\u5B58\u5931\u8D25");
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
      showNotice("\u5DF2\u5C06\u6240\u6709\u8BBE\u7F6E\u6062\u590D\u4E3A\u9ED8\u8BA4\u914D\u7F6E\u5E76\u7ACB\u5373\u751F\u6548\u3002");
      await refreshSilently();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "\u6062\u590D\u9ED8\u8BA4\u5931\u8D25");
    } finally {
      setBusy(null);
    }
  };
  const openReportDir = async () => {
    if (busy) return;
    setBusy("open-dir");
    setError("");
    setNotice("");
    const pendingDir = form?.reportDir.trim() || "";
    try {
      const payload = await api.openReportsDir(pendingDir || void 0);
      showNotice(`\u5DF2\u5728\u6587\u4EF6\u7BA1\u7406\u5668\u4E2D\u6253\u5F00\u62A5\u544A\u76EE\u5F55\uFF1A${payload.dir}`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "\u6253\u5F00\u76EE\u5F55\u5931\u8D25");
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
      showNotice(`\u5DF2\u6E05\u7A7A\u4F1A\u8BDD\u590D\u7528\u7F13\u5B58\uFF08\u79FB\u9664 ${payload.removedEntries} \u6761\uFF09\u3002`);
      await refreshSilently();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "\u6E05\u7A7A\u7F13\u5B58\u5931\u8D25");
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
      showNotice(`\u5DF2\u6E05\u7406 ${payload.deletedFiles} \u4EFD\u62A5\u544A\uFF0C\u91CA\u653E ${formatBytes(payload.freedBytes)}\u3002`);
      await refreshSilently();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "\u6E05\u7406\u62A5\u544A\u5931\u8D25");
    } finally {
      setBusy(null);
    }
  };
  const cancelTask = async (sessionId) => {
    if (busy) return;
    setBusy(`cancel:${sessionId}`);
    setError("");
    setNotice("");
    try {
      const payload = await api.cancelTask(sessionId);
      showNotice(payload.lockReleased ? `\u5DF2\u4E2D\u6B62\u4F1A\u8BDD ${sessionId}\u3002` : `\u5DF2\u53D1\u9001\u4E2D\u6B62\u6307\u4EE4\u7ED9 ${sessionId}\u3002`);
      await refreshSilently();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "\u4E2D\u6B62\u4EFB\u52A1\u5931\u8D25");
    } finally {
      setBusy(null);
    }
  };
  const installHostTarget = async (host2, label) => {
    if (busy) return;
    setBusy(`host-install:${host2}`);
    setError("");
    setNotice("");
    try {
      const payload = await api.installHost(host2);
      setState((current) => current ? { ...current, hosts: payload.hosts } : current);
      showNotice(`\u5DF2\u4E3A ${label} \u5199\u5165 MCP \u4E0E\u7F16\u6392\u6280\u80FD\u914D\u7F6E\uFF0C\u8BF7\u91CD\u542F\u5BF9\u5E94\u5BA2\u6237\u7AEF\u751F\u6548\u3002`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : `\u63A5\u5165 ${label} \u5931\u8D25`);
    } finally {
      setBusy(null);
    }
  };
  const uninstallHostTarget = async (host2, label) => {
    if (busy) return;
    setBusy(`host-uninstall:${host2}`);
    setError("");
    setNotice("");
    try {
      const payload = await api.uninstallHost(host2);
      setState((current) => current ? { ...current, hosts: payload.hosts } : current);
      showNotice(`\u5DF2\u79FB\u9664 ${label} \u7684 MCP \u4E0E\u7F16\u6392\u6280\u80FD\u63A5\u5165\u914D\u7F6E\u3002`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : `\u79FB\u9664 ${label} \u914D\u7F6E\u5931\u8D25`);
    } finally {
      setBusy(null);
    }
  };
  if (loading) {
    return /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-settings" }, /* @__PURE__ */ import_react3.default.createElement("p", { className: "lb-settings-muted" }, "\u6B63\u5728\u8BFB\u53D6\u6865\u63A5\u72B6\u6001\u2026"));
  }
  if (!form || !state) {
    return /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-settings" }, /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-banner lb-banner-danger", role: "alert" }, /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-banner-text" }, refreshing ? "\u6B63\u5728\u8BFB\u53D6\u6865\u63A5\u72B6\u6001\u2026" : error || "\u6865\u63A5\u72B6\u6001\u8BFB\u53D6\u5931\u8D25"), /* @__PURE__ */ import_react3.default.createElement("button", { type: "button", className: "lb-btn-tiny", disabled: refreshing, onClick: () => void refresh() }, "\u91CD\u8BD5")));
  }
  const activeTasks = state.activeTasks ?? [];
  const cwdLocks = state.cwdLocks ?? [];
  const hosts = state.hosts ?? [];
  const host = hosts.find((item) => item.id === selectedHostId) ?? hosts.find((item) => item.mcpInstalled || item.skillInstalled) ?? hosts.find((item) => item.detected) ?? hosts[0];
  const fullyReady = host?.mcpInstalled && host.mcpUpToDate && host.skillInstalled;
  const installLabel = !host?.mcpInstalled ? "\u4E00\u952E\u63A5\u5165" : fullyReady ? "\u91CD\u65B0\u5199\u5165" : "\u66F4\u65B0\u914D\u7F6E";
  const hasActivity = activeTasks.length > 0 || cwdLocks.length > 0;
  const reportCount = state.reports?.fileCount ?? 0;
  const convCount = state.convMap?.count ?? 0;
  const hostsOverview = hosts.map((item) => {
    const shortName = item.id === "antigravity" ? "Antigravity" : item.id === "codex" ? "Codex" : item.name;
    const ready = item.mcpInstalled && item.mcpUpToDate && item.skillInstalled;
    const status = ready ? "\u5DF2\u5C31\u7EEA" : item.mcpInstalled || item.skillInstalled ? "\u5F85\u66F4\u65B0" : "\u672A\u63A5\u5165";
    return `${shortName} ${status}`;
  }).join(" \xB7 ");
  const describeHostState = (host2) => {
    const mcpLabel = host2.mcpInstalled ? host2.mcpUpToDate ? "MCP \u5DF2\u63A5\u5165" : "MCP \u8DEF\u5F84\u9700\u66F4\u65B0" : "MCP \u672A\u63A5\u5165";
    const skillLabel = host2.skillInstalled ? "\u6280\u80FD\u5DF2\u5B89\u88C5" : "\u6280\u80FD\u672A\u5B89\u88C5";
    const envHint = host2.detected ? "\u5DF2\u68C0\u6D4B\u5230\u672C\u673A\u76EE\u5F55" : "\u672A\u68C0\u6D4B\u5230\u914D\u7F6E\u76EE\u5F55\uFF08\u63A5\u5165\u65F6\u5C06\u81EA\u52A8\u521B\u5EFA\uFF09";
    return `${mcpLabel} \xB7 ${skillLabel} \xB7 ${envHint} \xB7 ${host2.configPath}`;
  };
  return /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-settings" }, /* @__PURE__ */ import_react3.default.createElement("header", { className: "lb-header" }, /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-header-row" }, /* @__PURE__ */ import_react3.default.createElement("h2", null, "\u534F\u540C\u7F16\u6392", /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-pill", title: `${state.bridge.listenUrl} \xB7 v${state.bridge.version}` }, /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-pill-dot", "aria-hidden": "true" }), "\u5728\u7EBF \xB7 ", state.bridge.host, ":", state.bridge.port, " \xB7 v", state.bridge.version)), /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-header-actions" }, /* @__PURE__ */ import_react3.default.createElement(
    "button",
    {
      className: `lb-btn-ghost lb-btn-with-icon${refreshing ? " lb-spinning" : ""}`,
      type: "button",
      onClick: () => void refresh(),
      disabled: refreshing || busy !== null,
      title: "\u91CD\u65B0\u8BFB\u53D6\u6700\u65B0\u914D\u7F6E\uFF08\u4F1A\u8FD8\u539F\u672A\u4FDD\u5B58\u7684\u4FEE\u6539\uFF09"
    },
    /* @__PURE__ */ import_react3.default.createElement("svg", { viewBox: "0 0 16 16", width: "14", height: "14", fill: "none", stroke: "currentColor", strokeWidth: "1.6", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" }, /* @__PURE__ */ import_react3.default.createElement("path", { d: "M13.2 8a5.2 5.2 0 1 1-1.6-3.7" }), /* @__PURE__ */ import_react3.default.createElement("path", { d: "M13.4 2.6v2.6h-2.6" })),
    "\u5237\u65B0"
  ), /* @__PURE__ */ import_react3.default.createElement(
    "button",
    {
      className: `lb-btn-primary${dirty ? " lb-btn-dirty" : ""}`,
      type: "button",
      onClick: () => void save(),
      disabled: busy !== null || !dirty,
      title: dirty ? "\u5B58\u5728\u672A\u4FDD\u5B58\u4FEE\u6539" : "\u6CA1\u6709\u672A\u4FDD\u5B58\u4FEE\u6539"
    },
    busy === "save" ? "\u4FDD\u5B58\u4E2D\u2026" : "\u4FDD\u5B58\u8BBE\u7F6E",
    dirty ? /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-dirty-dot", "aria-hidden": "true" }) : null
  ))), /* @__PURE__ */ import_react3.default.createElement("p", { className: "lb-header-sub" }, "\u7BA1\u7406\u5916\u90E8\u7F16\u6392\u7AEF\u8C03\u7528\u672C\u673A DSH \u7684\u6267\u884C\u6A21\u578B\u3001\u4F1A\u8BDD\u590D\u7528\u4E0E\u62A5\u544A\u7B56\u7565\uFF0C\u4FDD\u5B58\u540E\u5373\u65F6\u751F\u6548\u3002"), error && /* @__PURE__ */ import_react3.default.createElement("p", { className: "lb-banner lb-banner-danger", role: "alert" }, /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-banner-text" }, error)), notice && /* @__PURE__ */ import_react3.default.createElement("p", { className: "lb-banner lb-banner-ok", role: "status", key: `notice-${noticeKey}` }, /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-banner-icon", "aria-hidden": "true" }, /* @__PURE__ */ import_react3.default.createElement("svg", { viewBox: "0 0 16 16", width: "13", height: "13", fill: "none", stroke: "currentColor", strokeWidth: "1.8", strokeLinecap: "round", strokeLinejoin: "round" }, /* @__PURE__ */ import_react3.default.createElement("path", { d: "m3 8.4 3.2 3.2L13 4.8" }))), /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-banner-text" }, notice))), state.dsh.versionNotice && /* @__PURE__ */ import_react3.default.createElement("p", { className: "lb-banner" }, /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-banner-text" }, state.dsh.versionNotice)), state.configIssues.length > 0 && /* @__PURE__ */ import_react3.default.createElement("p", { className: "lb-banner lb-banner-danger" }, /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-banner-text" }, state.configIssues.join("\uFF1B"))), /* @__PURE__ */ import_react3.default.createElement("div", { key: refreshTick, className: refreshTick > 0 ? "lb-body lb-body-refresh" : "lb-body" }, host && /* @__PURE__ */ import_react3.default.createElement(Group, { title: "\u7F16\u6392\u7AEF\u4E00\u952E\u63A5\u5165" }, /* @__PURE__ */ import_react3.default.createElement(
    Cell,
    {
      title: /* @__PURE__ */ import_react3.default.createElement(
        IosSelect,
        {
          ariaLabel: "\u9009\u62E9\u8981\u7BA1\u7406\u7684\u7F16\u6392\u7AEF",
          value: host.id,
          options: hosts.map((item) => ({ value: item.id, label: item.name })),
          onChange: setSelectedHostId,
          disabled: busy !== null
        }
      ),
      note: describeHostState(host)
    },
    /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-host-actions" }, /* @__PURE__ */ import_react3.default.createElement(
      "button",
      {
        className: `lb-btn-tiny${fullyReady ? "" : " lb-btn-accent-tiny"}`,
        type: "button",
        onClick: () => void installHostTarget(host.id, host.name),
        disabled: busy !== null
      },
      busy === `host-install:${host.id}` ? "\u5199\u5165\u4E2D\u2026" : installLabel
    ), (host.mcpInstalled || host.skillInstalled) && /* @__PURE__ */ import_react3.default.createElement(
      "button",
      {
        className: "lb-btn-tiny lb-btn-danger",
        type: "button",
        onClick: () => void uninstallHostTarget(host.id, host.name),
        disabled: busy !== null
      },
      busy === `host-uninstall:${host.id}` ? "\u79FB\u9664\u4E2D\u2026" : "\u79FB\u9664"
    ))
  ), state.serverPath && /* @__PURE__ */ import_react3.default.createElement(
    Cell,
    {
      title: "MCP \u670D\u52A1\u5165\u53E3\uFF08stdio\uFF09",
      note: /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-host-path" }, state.serverPath)
    }
  ), hosts.length > 1 && /* @__PURE__ */ import_react3.default.createElement("p", { className: "lb-row-footnote" }, "\u63A5\u5165\u6982\u89C8\uFF1A", hostsOverview)), /* @__PURE__ */ import_react3.default.createElement(Group, { title: "\u6267\u884C\u6A21\u578B\u4E0E\u9884\u8BBE" }, /* @__PURE__ */ import_react3.default.createElement(
    Cell,
    {
      title: "\u9ED8\u8BA4\u6267\u884C\u6A21\u578B",
      note: state.desktopDefaultModel ? `\u4EC5\u65B0\u5EFA\u4F1A\u8BDD\u751F\u6548 \xB7 \u5F53\u524D DSH \u9ED8\u8BA4 ${state.desktopDefaultModel.provider}/${state.desktopDefaultModel.model}\uFF1B\u7EED\u804A\u6CBF\u7528\u4F1A\u8BDD\u5F53\u524D\u6A21\u578B` : "\u4EC5\u65B0\u5EFA\u4F1A\u8BDD\u751F\u6548 \xB7 \u5F53\u524D DSH \u9ED8\u8BA4 \u672A\u63A2\u6D4B\u5230\uFF1B\u7EED\u804A\u6CBF\u7528\u4F1A\u8BDD\u5F53\u524D\u6A21\u578B"
    },
    /* @__PURE__ */ import_react3.default.createElement(
      ModelPicker,
      {
        mode: "default",
        catalog,
        catalogError,
        provider: form.defaultProvider,
        model: form.defaultModel,
        effort: form.defaultReasoningEffort,
        desktopDefault: state.desktopDefaultModel,
        onChange: (next) => {
          update("defaultProvider", next.provider);
          update("defaultModel", next.model);
          update("defaultReasoningEffort", next.reasoningEffort);
        }
      }
    )
  ), /* @__PURE__ */ import_react3.default.createElement(Cell, { title: "\u9ED8\u8BA4 Agent \u9884\u8BBE", note: state.presetsDefaultId ? `DSH \u5F53\u524D\u9ED8\u8BA4\uFF1A${state.presetsDefaultId}` : void 0 }, /* @__PURE__ */ import_react3.default.createElement(
    IosSelect,
    {
      ariaLabel: "\u9ED8\u8BA4 Agent \u9884\u8BBE",
      value: form.defaultAgentPreset,
      options: presetOptionRows.map((row) => ({
        value: row.id,
        label: `${row.id} \xB7 ${row.label}`
      })),
      onChange: (next) => update("defaultAgentPreset", next)
    }
  )), state.presetsError && /* @__PURE__ */ import_react3.default.createElement("p", { className: "lb-inline-alert lb-inline-alert-muted" }, state.presetsError), state.modelsError && /* @__PURE__ */ import_react3.default.createElement("p", { className: "lb-inline-alert lb-inline-alert-muted" }, "\u6A21\u578B\u76EE\u5F55\u8BFB\u53D6\u5931\u8D25\uFF1A", state.modelsError)), /* @__PURE__ */ import_react3.default.createElement(Group, { title: "\u5E94\u6025\u515C\u5E95\u6A21\u578B" }, /* @__PURE__ */ import_react3.default.createElement(
    Cell,
    {
      title: "\u989D\u5EA6/\u9650\u6D41\u5E94\u6025\u515C\u5E95",
      note: "\u4EC5\u5728\u5F53\u524D\u6A21\u578B\u65E0\u6CD5\u7EE7\u7EED\uFF08\u989D\u5EA6/\u9650\u6D41/\u9274\u6743/\u8FC7\u8F7D/\u7F51\u7EDC\u7B49\uFF09\u65F6\u81EA\u52A8\u542F\u7528\uFF1B\u6B63\u5E38\u6267\u884C\u4ECD\u7528\u4E0A\u65B9\u300C\u9ED8\u8BA4\u6A21\u578B\u300D\uFF0C\u4E24\u8005\u4E92\u4E0D\u5F71\u54CD"
    },
    /* @__PURE__ */ import_react3.default.createElement(
      Toggle,
      {
        checked: form.fallbackEnabled,
        onChange: (next) => update("fallbackEnabled", next),
        label: "\u989D\u5EA6/\u9650\u6D41\u5E94\u6025\u515C\u5E95"
      }
    )
  ), !form.fallbackEnabled && /* @__PURE__ */ import_react3.default.createElement("p", { className: "lb-inline-alert lb-inline-alert-muted" }, "\u5F53\u524D\u672A\u542F\u7528\uFF1A\u906D\u9047\u989D\u5EA6/\u9650\u6D41/\u9274\u6743/\u8FC7\u8F7D/\u7F51\u7EDC\u7B49\u9519\u8BEF\u65F6\u4E0D\u4F1A\u81EA\u52A8\u964D\u7EA7\u3002"), /* @__PURE__ */ import_react3.default.createElement("p", { className: "lb-inline-alert lb-inline-alert-muted" }, "\u515C\u5E95\u6E20\u9053/\u6A21\u578B\u672A\u914D\u7F6E\u65F6\u4E0D\u4F1A\u81EA\u52A8\u964D\u7EA7\uFF0C\u8BF7\u9009\u62E9\u672C\u673A DSH \u6A21\u578B\u76EE\u5F55\u4E2D\u771F\u5B9E\u5B58\u5728\u7684\u6E20\u9053\u4E0E\u6A21\u578B"), /* @__PURE__ */ import_react3.default.createElement(Cell, { title: "\u5E94\u6025\u515C\u5E95\u6A21\u578B", note: "\u9ED8\u8BA4\u6A21\u578B\u65E0\u6CD5\u7EE7\u7EED\u65F6\u6539\u7528\u7684\u6E20\u9053 / \u6A21\u578B / \u63A8\u7406\u7B49\u7EA7\uFF1B\u4E0B\u62C9\u91CC\u9009\u300C\u672A\u914D\u7F6E\u300D\u5373\u6E05\u7A7A" }, /* @__PURE__ */ import_react3.default.createElement(
    ModelPicker,
    {
      mode: "fallback",
      catalog,
      catalogError,
      provider: form.fallbackProvider,
      model: form.fallbackModel,
      effort: form.fallbackReasoningEffort,
      onChange: (next) => {
        update("fallbackProvider", next.provider);
        update("fallbackModel", next.model);
        update("fallbackReasoningEffort", next.reasoningEffort);
      }
    }
  ))), /* @__PURE__ */ import_react3.default.createElement(Group, { title: "\u4F1A\u8BDD\u590D\u7528\u4E0E\u6765\u6E90" }, /* @__PURE__ */ import_react3.default.createElement(Cell, { title: "\u81EA\u52A8\u590D\u7528\u7A7A\u95F2\u4F1A\u8BDD", note: "\u5173\u95ED\u540E\u6BCF\u6B21\u6D3E\u53D1\u90FD\u65B0\u5EFA\u4F1A\u8BDD" }, /* @__PURE__ */ import_react3.default.createElement(
    Toggle,
    {
      checked: form.autoReuseSession,
      onChange: (next) => update("autoReuseSession", next),
      label: "\u81EA\u52A8\u590D\u7528\u7A7A\u95F2\u4F1A\u8BDD"
    }
  )), form.autoReuseSession && /* @__PURE__ */ import_react3.default.createElement(Cell, { title: "\u9650\u5236\u590D\u7528\u6709\u6548\u671F", note: "\u5F00\u542F\u540E\u7A7A\u95F2\u8D85\u671F\u81EA\u52A8\u65B0\u5EFA\u4F1A\u8BDD\uFF0C\u5173\u95ED\u65F6\u4E0D\u9650\u65F6\u957F" }, /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-toggle-num" }, reuseLimitEnabled && /* @__PURE__ */ import_react3.default.createElement(
    NumField,
    {
      value: form.reuseMaxIdleMinutes,
      unit: "\u5206\u949F",
      min: 1,
      max: 525600,
      wide: true,
      ariaLabel: "\u590D\u7528\u6709\u6548\u671F\u5206\u949F\u6570",
      onChange: (next) => update("reuseMaxIdleMinutes", next)
    }
  ), /* @__PURE__ */ import_react3.default.createElement(
    Toggle,
    {
      checked: reuseLimitEnabled,
      onChange: (next) => update("reuseMaxIdleMinutes", next ? String(reuseMinutes || REUSE_DEFAULT_MINUTES) : "0"),
      label: "\u9650\u5236\u590D\u7528\u6709\u6548\u671F"
    }
  ))), /* @__PURE__ */ import_react3.default.createElement(Cell, { title: "\u81EA\u52A8\u521B\u5EFA\u5DE5\u4F5C\u533A", note: "cwd \u672A\u5EFA\u5DE5\u4F5C\u533A\u65F6\u81EA\u52A8\u521B\u5EFA" }, /* @__PURE__ */ import_react3.default.createElement(
    Toggle,
    {
      checked: form.autoCreateWorkspace,
      onChange: (next) => update("autoCreateWorkspace", next),
      label: "\u81EA\u52A8\u521B\u5EFA\u5DE5\u4F5C\u533A"
    }
  ))), /* @__PURE__ */ import_react3.default.createElement(Group, { title: "\u65E0\u754C\u9762\u6267\u884C\uFF08\u684C\u9762\u79BB\u7EBF\u515C\u5E95\uFF09" }, /* @__PURE__ */ import_react3.default.createElement(
    Cell,
    {
      title: "\u684C\u9762\u79BB\u7EBF\u6267\u884C\u7B56\u7565",
      note: "\u684C\u9762\u7AEF\u5728\u7EBF\u59CB\u7EC8\u4F18\u5148\u590D\u7528\u5B9E\u65F6\u6865\uFF1B\u4EC5\u786E\u8BA4\u684C\u9762\u79BB\u7EBF\u65F6\u6309\u6B64\u7B56\u7565\u6267\u884C\uFF0C\u901A\u4FE1\u8D85\u65F6\u7EDD\u4E0D\u8DE8\u7AEF\u91CD\u53D1"
    },
    /* @__PURE__ */ import_react3.default.createElement(
      IosSelect,
      {
        ariaLabel: "\u684C\u9762\u79BB\u7EBF\u6267\u884C\u7B56\u7565",
        value: form.headlessMode,
        options: [
          {
            value: "off",
            label: "\u5173\u95ED\uFF08\u4EC5\u684C\u9762\u5728\u7EBF\u6267\u884C\uFF09",
            hint: "\u684C\u9762\u672A\u542F\u52A8\u65F6\u76F4\u63A5\u62A5\u9519\u63D0\u9192\uFF0C\u4E0D\u81EA\u52A8\u62C9\u8D77\u540E\u53F0\u8FDB\u7A0B"
          },
          {
            value: "sdk-preset",
            label: "\u5B98\u65B9 SDK \u65E0\u754C\u9762\u6A21\u5F0F\uFF08sdk-preset\uFF09",
            hint: "\u6309\u9700\u62C9\u8D77\u65E0\u754C\u9762 SDK \u8FDB\u7A0B\u6267\u884C\uFF0C\u590D\u7528\u51ED\u636E\u5F15\u7528\u4E14\u4E0D\u6539\u5168\u5C40\u914D\u7F6E"
          },
          {
            value: "desktop-silent",
            label: "\u9759\u9ED8\u542F\u52A8\u684C\u9762\u7AEF\uFF08\u5907\u9009\uFF09",
            hint: "\u79BB\u7EBF\u65F6\u5C1D\u8BD5 --hidden \u540E\u53F0\u542F\u52A8 DSH \u684C\u9762\u7AEF\u5E76\u7B49\u5F85\u5B9E\u65F6\u6865\u5C31\u7EEA"
          }
        ],
        onChange: (next) => update("headlessMode", next)
      }
    )
  ), form.headlessMode === "sdk-preset" && /* @__PURE__ */ import_react3.default.createElement(
    Cell,
    {
      title: "SDK \u7A7A\u95F2\u81EA\u52A8\u56DE\u6536",
      note: "\u5168\u90E8\u65E0\u754C\u9762\u4EFB\u52A1\u6536\u5C3E\u4E14\u7A7A\u95F2\u8D85\u8FC7\u8BE5\u65F6\u957F\u540E\u81EA\u52A8 shutdown \u91CA\u653E\u5185\u5B58\u4E0E\u4F1A\u8BDD\u9501"
    },
    /* @__PURE__ */ import_react3.default.createElement(
      NumField,
      {
        value: form.headlessIdleMinutes,
        unit: "\u5206\u949F",
        min: 1,
        max: 120,
        ariaLabel: "SDK \u7A7A\u95F2\u81EA\u52A8\u56DE\u6536\u5206\u949F\u6570",
        onChange: (next) => update("headlessIdleMinutes", next)
      }
    )
  )), /* @__PURE__ */ import_react3.default.createElement(Group, { title: "\u8D85\u65F6\u4E0E\u62A5\u544A\u843D\u76D8" }, /* @__PURE__ */ import_react3.default.createElement(
    DurationSliderCell,
    {
      title: "\u540C\u6B65\u7B49\u5F85\u4E0A\u9650",
      note: "\u5355\u8F6E\u6700\u957F\u540C\u6B65\u7B49\u5F85\u65F6\u957F\uFF0C\u6309\u6574\u5206\u949F\u6B65\u8FDB\uFF081 ~ 30 \u5206\u949F\uFF09",
      valueSec: form.defaultTimeoutSec,
      unit: "m",
      min: 1,
      max: 30,
      minLabel: "1 \u5206\u949F",
      maxLabel: "30 \u5206\u949F",
      enabled: true,
      onChangeSec: (next) => update("defaultTimeoutSec", next)
    }
  ), /* @__PURE__ */ import_react3.default.createElement(
    DurationSliderCell,
    {
      title: "\u5F85\u5BA1\u6279\u5FEB\u901F\u5524\u9192",
      note: "\u684C\u9762\u7AEF\u6302\u8D77\u5BA1\u6279\u6216\u63D0\u95EE\u5F39\u7A97\u65F6\u63D0\u524D\u901A\u77E5\u7F16\u6392\u7AEF\uFF0C\u6309\u6574\u79D2\u6B65\u8FDB",
      valueSec: form.pendingInputNotifySec,
      unit: "s",
      min: 5,
      max: 120,
      minLabel: "5 \u79D2",
      maxLabel: "2 \u5206\u949F",
      enabled: pendingInputEnabled,
      canDisable: true,
      onToggle: (next) => update("pendingInputNotifySec", next ? String(pendingInputSeconds || PENDING_INPUT_DEFAULT_SEC) : "0"),
      onChangeSec: (next) => update("pendingInputNotifySec", next)
    }
  ), /* @__PURE__ */ import_react3.default.createElement(
    DurationSliderCell,
    {
      title: "\u5361\u6B7B\u7194\u65AD\u4FDD\u62A4",
      note: "\u4E3B\u4F1A\u8BDD\u3001\u5B50\u4EE3\u7406\u3001\u540E\u53F0\u4EFB\u52A1\u4E0E\u6D41\u5F0F\u8F93\u51FA\u5747\u65E0\u8FDB\u5C55\u65F6\u56DE\u62A5 STALLED\uFF0C\u6309\u6574\u5206\u949F\u6B65\u8FDB",
      valueSec: form.defaultStallTimeoutSec,
      unit: "m",
      min: 1,
      max: 15,
      minLabel: "1 \u5206\u949F",
      maxLabel: "15 \u5206\u949F",
      enabled: stallEnabled,
      canDisable: true,
      onToggle: (next) => update("defaultStallTimeoutSec", next ? String(stallSeconds || STALL_DEFAULT_SEC) : "0"),
      onChangeSec: (next) => update("defaultStallTimeoutSec", next)
    }
  ), /* @__PURE__ */ import_react3.default.createElement(
    DurationSliderCell,
    {
      title: "\u6D41\u5F0F\u8F93\u51FA\u4FDD\u6D3B",
      note: streamHeartbeatAuto ? "\u81EA\u52A8\u8DDF\u968F\u5361\u6B7B\u9608\u503C\u5BF9\u534A\uFF08\u624B\u52A8\u62D6\u52A8\u540E\u56FA\u5B9A\u4E3A\u81EA\u5B9A\u4E49\u503C\uFF09" : streamHeartbeatEnabled ? "\u5DF2\u624B\u52A8\u8BBE\u7F6E\uFF0C\u4FEE\u6539\u5361\u6B7B\u9608\u503C\u4E0D\u518D\u8054\u52A8" : "\u5DF2\u624B\u52A8\u5173\u95ED\uFF1B\u91CD\u65B0\u5F00\u542F\u4F1A\u6062\u590D\u4E0A\u6B21\u8BBE\u7F6E\u6216\u81EA\u52A8\u8DDF\u968F",
      valueSec: streamHeartbeatSliderValue,
      unit: "s",
      min: 5,
      max: 450,
      minLabel: "5 \u79D2",
      maxLabel: "7 \u5206 30 \u79D2",
      enabled: streamHeartbeatEnabled,
      canDisable: true,
      onToggle: (next) => {
        if (next) {
          update("streamHeartbeatSec", streamHeartbeatRestoreRef.current);
        } else {
          streamHeartbeatRestoreRef.current = form?.streamHeartbeatSec ?? "";
          update("streamHeartbeatSec", "0");
        }
      },
      onChangeSec: (next) => update("streamHeartbeatSec", next)
    }
  ), /* @__PURE__ */ import_react3.default.createElement(
    Cell,
    {
      title: "\u8D85\u957F\u56DE\u590D\u81EA\u52A8\u5B58\u76D8",
      note: (() => {
        const pv = calcOffloadPreview(Number(form.inlineSummaryLimit));
        return `\u8D85\u51FA\u540E\u81EA\u52A8\u5B58\u4E3A\u62A5\u544A\u6587\u4EF6\u5E76\u7B49\u6BD4\u56DE\u4F20\u9996\u5C3E\u9884\u89C8\uFF08\u5934 ${pv.head.toLocaleString()} + \u5C3E ${pv.tail.toLocaleString()} = ${pv.total.toLocaleString()} \u5B57\u7B26\uFF09`;
      })()
    },
    /* @__PURE__ */ import_react3.default.createElement(
      IosSelect,
      {
        ariaLabel: "\u8D85\u957F\u56DE\u590D\u81EA\u52A8\u5B58\u76D8\u6863\u4F4D",
        value: form.inlineSummaryLimit,
        options: summaryLimitOptions,
        onChange: (next) => update("inlineSummaryLimit", next)
      }
    )
  ), /* @__PURE__ */ import_react3.default.createElement(
    Cell,
    {
      title: "\u72B6\u6001\u67E5\u8BE2\u9644\u5E26\u4F1A\u8BDD\u5168\u91CF\u4E0A\u4E0B\u6587",
      note: "\u67E5\u8BE2\u79BB\u7EBF\u6216\u975E\u6D3B\u8DC3\u4F1A\u8BDD\u65F6\uFF0C\u9ED8\u8BA4\u8FD4\u56DE\u5168\u90E8\u8F6E\u6B21\u7684\u5B8C\u6574\u63D0\u95EE\u4E0E\u56DE\u590D\uFF08\u8FC7\u6EE4\u601D\u7EF4\u94FE\u4E0E\u5DE5\u5177\u65E5\u5FD7\uFF0C\u8D85\u957F\u590D\u7528\u4E0A\u65B9\u5B58\u76D8\u9608\u503C\u843D\u76D8\uFF09\uFF1B\u8FD0\u884C\u4E2D\u8F6E\u8BE2\u4E0D\u81EA\u52A8\u9644\u5E26"
    },
    /* @__PURE__ */ import_react3.default.createElement(
      Toggle,
      {
        checked: form.includeSessionHistoryDefault,
        onChange: (next) => update("includeSessionHistoryDefault", next),
        label: "\u72B6\u6001\u67E5\u8BE2\u9644\u5E26\u4F1A\u8BDD\u5168\u91CF\u4E0A\u4E0B\u6587"
      }
    )
  ), /* @__PURE__ */ import_react3.default.createElement(
    Cell,
    {
      title: "\u8D85\u957F\u62A5\u544A\u76EE\u5F55",
      note: /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-path-note" }, "\u7559\u7A7A\u4F7F\u7528 ", state.reports?.dir || "~/.dsh/live-bridge-reports")
    },
    /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-input-with-action" }, /* @__PURE__ */ import_react3.default.createElement(
      "input",
      {
        className: "lb-input-path",
        value: form.reportDir,
        placeholder: "\u7559\u7A7A = ~/.dsh/live-bridge-reports",
        maxLength: 512,
        onChange: (event) => update("reportDir", event.target.value)
      }
    ), /* @__PURE__ */ import_react3.default.createElement(
      "button",
      {
        className: "lb-btn-tiny lb-btn-with-icon",
        type: "button",
        onClick: () => void openReportDir(),
        disabled: busy !== null,
        title: "\u5728\u7CFB\u7EDF\u6587\u4EF6\u7BA1\u7406\u5668\u4E2D\u6253\u5F00\u62A5\u544A\u76EE\u5F55"
      },
      /* @__PURE__ */ import_react3.default.createElement("svg", { viewBox: "0 0 16 16", width: "13", height: "13", fill: "none", stroke: "currentColor", strokeWidth: "1.5", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" }, /* @__PURE__ */ import_react3.default.createElement("path", { d: "M1.8 4.2h4l1.2 1.6h6.2c.5 0 .8.4.8.9v5.6c0 .5-.3.9-.8.9H2.6c-.5 0-.8-.4-.8-.9V4.2Z" })),
      busy === "open-dir" ? "\u6253\u5F00\u4E2D" : "\u6253\u5F00\u76EE\u5F55"
    ))
  ), /* @__PURE__ */ import_react3.default.createElement(Cell, { title: "\u6309\u5DE5\u4F5C\u533A\u5206\u5B50\u76EE\u5F55", note: "\u4F8B\u5982 my-project \u7684\u62A5\u544A\u843D\u5230 <\u62A5\u544A\u76EE\u5F55>/my-project/ \u4E0B" }, /* @__PURE__ */ import_react3.default.createElement(
    Toggle,
    {
      checked: form.reportGroupByWorkspace,
      onChange: (next) => update("reportGroupByWorkspace", next),
      label: "\u6309\u5DE5\u4F5C\u533A\u5206\u5B50\u76EE\u5F55"
    }
  )), /* @__PURE__ */ import_react3.default.createElement(Cell, { title: "\u62A5\u544A\u6587\u4EF6\u540D\u6A21\u677F", note: /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-path-note" }, "\u53EF\u7528 ", "{sessionId}", " ", "{timestamp}", " ", "{date}", " ", "{title}") }, /* @__PURE__ */ import_react3.default.createElement(
    "input",
    {
      className: "lb-input-path",
      value: form.reportFileNameTemplate,
      placeholder: DEFAULT_REPORT_TEMPLATE,
      maxLength: 200,
      onChange: (event) => update("reportFileNameTemplate", event.target.value)
    }
  )), /* @__PURE__ */ import_react3.default.createElement(Cell, { title: "\u9ED8\u8BA4\u8BBF\u95EE\u6A21\u5F0F", note: "\u63A7\u5236\u540C\u76EE\u5F55\u591A\u4EFB\u52A1\u5E76\u53D1\u7B56\u7565" }, /* @__PURE__ */ import_react3.default.createElement(
    IosSelect,
    {
      ariaLabel: "\u9ED8\u8BA4\u8BBF\u95EE\u6A21\u5F0F",
      value: form.defaultAccessMode,
      options: [
        {
          value: "write",
          label: "\u8BFB\u5199\u6A21\u5F0F\uFF08write\uFF09",
          hint: "\u53EF\u4FEE\u6539\u6587\u4EF6\uFF1B\u540C\u76EE\u5F55\u5199\u64CD\u4F5C\u4E92\u65A5\uFF0C\u4E0D\u963B\u585E\u53EA\u8BFB\u5E76\u53D1"
        },
        {
          value: "read-only",
          label: "\u53EA\u8BFB\u6A21\u5F0F\uFF08read-only\uFF09",
          hint: "\u7981\u6B62\u4FEE\u6539\u6587\u4EF6\uFF1B\u652F\u6301\u540C\u76EE\u5F55\u591A\u4EFB\u52A1\u5E76\u53D1\u6392\u67E5"
        }
      ],
      onChange: (next) => update("defaultAccessMode", next)
    }
  )), /* @__PURE__ */ import_react3.default.createElement("p", { className: "lb-row-footnote" }, "\u62A5\u544A\u843D\u70B9\uFF1A", /* @__PURE__ */ import_react3.default.createElement("code", { className: "lb-inline-code" }, reportExamplePath)), /* @__PURE__ */ import_react3.default.createElement(Cell, { title: "\u62A5\u544A\u6700\u591A\u4FDD\u7559\u4EFD\u6570", note: "\u8D85\u957F\u62A5\u544A\u8D85\u51FA\u6B64\u4EFD\u6570\u65F6\u81EA\u52A8\u5220\u9664\u6700\u65E7\u6587\u4EF6\uFF0C\u907F\u514D\u5360\u6EE1\u78C1\u76D8" }, /* @__PURE__ */ import_react3.default.createElement(
    NumField,
    {
      value: form.maxReportFiles,
      unit: "\u4EFD",
      min: 10,
      max: 2e3,
      ariaLabel: "\u62A5\u544A\u6700\u591A\u4FDD\u7559\u4EFD\u6570",
      onChange: (next) => update("maxReportFiles", next)
    }
  )), /* @__PURE__ */ import_react3.default.createElement(Cell, { title: "\u590D\u7528\u6620\u5C04\u6700\u591A\u4FDD\u7559", note: "\u4F1A\u8BDD\u5173\u8054\u7D22\u5F15\u7684\u6700\u5927\u8BB0\u5F55\u6570\uFF0C\u4EC5\u7528\u4E8E\u81EA\u52A8\u7EED\u5199\u5339\u914D\uFF0C\u4E0D\u5220 DSH \u4F1A\u8BDD" }, /* @__PURE__ */ import_react3.default.createElement(
    NumField,
    {
      value: form.maxConvMapEntries,
      unit: "\u6761",
      min: 20,
      max: 2e3,
      ariaLabel: "\u590D\u7528\u6620\u5C04\u6700\u591A\u4FDD\u7559\u6761\u6570",
      onChange: (next) => update("maxConvMapEntries", next)
    }
  ))), /* @__PURE__ */ import_react3.default.createElement(Group, { title: "\u8FD0\u884C\u4E0E\u7EF4\u62A4" }, hasActivity ? /* @__PURE__ */ import_react3.default.createElement(import_react3.default.Fragment, null, activeTasks.map((task) => /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell", key: task.sessionId }, /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell-text" }, /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-cell-title" }, task.title || task.sessionId), /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-cell-note" }, task.accessMode === "write" ? "\u5199\u9501\u72EC\u5360" : "\u53EA\u8BFB\u5E76\u53D1", " \xB7 ", formatDuration(task.elapsedMs), task.activeSubagentCount ? ` \xB7 ${task.activeSubagentCount} \u4E2A\u5B50\u4EE3\u7406\u8FD0\u884C\u4E2D` : "", task.activeJobCount ? ` \xB7 ${task.activeJobCount} \u4E2A\u540E\u53F0\u4EFB\u52A1` : "", task.pendingInputCount ? task.pendingInputSec ? ` \xB7 \u7B49\u5F85\u684C\u9762\u7AEF\u786E\u8BA4 ${task.pendingInputSec}s` : " \xB7 \u7B49\u5F85\u684C\u9762\u7AEF\u786E\u8BA4" : "", task.stalled ? ` \xB7 \u5DF2\u5361\u987F ${task.idleSec}s` : "")), /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell-control" }, /* @__PURE__ */ import_react3.default.createElement(
    "button",
    {
      className: "lb-btn-tiny lb-btn-danger",
      type: "button",
      onClick: () => void cancelTask(task.sessionId),
      disabled: busy !== null
    },
    busy === `cancel:${task.sessionId}` ? "\u4E2D\u6B62\u4E2D\u2026" : "\u4E2D\u6B62"
  )))), cwdLocks.length > 0 && /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell" }, /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell-text" }, /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-cell-title" }, "\u76EE\u5F55\u5199\u9501"), /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-cell-note" }, cwdLocks.map((lock) => lock.cwd).join("\uFF1B"))))) : /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell" }, /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell-text" }, /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-cell-title lb-ok" }, /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-pill-dot", "aria-hidden": "true" }), "\u5F53\u524D\u7A7A\u95F2\uFF0C\u65E0\u8FD0\u884C\u4E2D\u4EFB\u52A1"))), /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell" }, /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell-text" }, /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-cell-title" }, "\u6E05\u7A7A\u4F1A\u8BDD\u590D\u7528\u7F13\u5B58"), /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-cell-note" }, "\u4EC5\u6E05\u7A7A\u5173\u8054\u7D22\u5F15\uFF0C\u4E0D\u4F1A\u5220\u9664 DSH \u5386\u53F2\u4F1A\u8BDD \xB7 \u5F53\u524D ", convCount, " \u6761")), /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell-control" }, /* @__PURE__ */ import_react3.default.createElement(
    "button",
    {
      className: `lb-btn-tiny${armed === "conv-map" ? " lb-btn-danger" : ""}`,
      type: "button",
      onClick: () => void clearConvMap(),
      disabled: busy !== null
    },
    armed === "conv-map" ? "\u786E\u8BA4\u6E05\u7A7A" : "\u6E05\u7A7A"
  ))), /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell" }, /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell-text" }, /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-cell-title" }, "\u6E05\u7406\u843D\u76D8\u62A5\u544A"), /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-cell-note" }, "\u5F53\u524D ", reportCount, " \u4EFD \xB7 ", formatBytes(state.reports?.totalBytes ?? 0))), /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell-control" }, /* @__PURE__ */ import_react3.default.createElement(
    "button",
    {
      className: `lb-btn-tiny${armed === "reports" ? " lb-btn-danger" : ""}`,
      type: "button",
      onClick: () => void clearReports(),
      disabled: busy !== null
    },
    armed === "reports" ? "\u786E\u8BA4\u6E05\u7406" : "\u6E05\u7406"
  ))), /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell" }, /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell-text" }, /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-cell-title" }, "\u6062\u590D\u9ED8\u8BA4\u914D\u7F6E"), /* @__PURE__ */ import_react3.default.createElement("span", { className: "lb-cell-note" }, "\u5C06\u672C\u9875\u6240\u6709\u8BBE\u7F6E\u91CD\u7F6E\u4E3A\u521D\u59CB\u9ED8\u8BA4\u503C")), /* @__PURE__ */ import_react3.default.createElement("div", { className: "lb-cell-control" }, /* @__PURE__ */ import_react3.default.createElement(
    "button",
    {
      className: "lb-btn-tiny lb-btn-danger",
      type: "button",
      onClick: () => void restoreDefaults(),
      disabled: busy !== null
    },
    armed === "reset" ? "\u786E\u8BA4\u91CD\u7F6E" : "\u6062\u590D"
  )))), /* @__PURE__ */ import_react3.default.createElement("p", { className: "lb-footer" }, "\u914D\u7F6E\u6587\u4EF6 ", state.configFile.path, " \xB7 \u76D1\u542C\u7AEF\u53E3\u7531\u63D2\u4EF6 cordis.patch.yml \u7BA1\u7406\uFF0C\u6B64\u5904\u4EC5\u5C55\u793A\u3002")));
}
function isSameConfig(a, b) {
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.is(a[key], b[key])) return false;
  }
  return true;
}

// src/client/index.tsx
var name = "dsh-live-orchestrator-client";
var inject = ["slots"];
var BridgeIcon = ({ size = 20 }) => /* @__PURE__ */ import_react4.default.createElement("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: "1.8", strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" }, /* @__PURE__ */ import_react4.default.createElement("path", { d: "M3 17V9a9 9 0 0 1 18 0v8" }), /* @__PURE__ */ import_react4.default.createElement("path", { d: "M3 13h18" }), /* @__PURE__ */ import_react4.default.createElement("path", { d: "M7 17v-4M12 17v-4M17 17v-4" }));
function apply(ctx) {
  ctx.effect(() => {
    const style = document.createElement("style");
    style.dataset.plugin = "dsh-live-bridge";
    style.textContent = '/* ==========================================================================\n   DSH \u5B9E\u65F6\u6865\u63A5\u63D2\u4EF6\u8BBE\u7F6E\u9875\u6837\u5F0F\uFF08iOS Inset Grouped \u98CE\u683C\uFF09\n   \u8BBE\u8BA1\u610F\u56FE\uFF1A\u4E0E DSH \u539F\u751F\u8BBE\u7F6E\u9875\u53CA dsh-commit-message / dsh-usage \u4FDD\u6301\u540C\u4E00\u89C6\u89C9\u8BED\u8A00\u2014\u2014\n   \u7EDF\u4E00\u5B57\u4F53\u6808 --lb-font\u3001\u5BBF\u4E3B\u4E3B\u9898\u53D8\u91CF\u3001\u514B\u5236\u7684\u5206\u7EC4\u5361\u7247\u4E0E\u5185\u7F29\u5206\u9694\u7EBF\uFF1B\n   \u5168\u90E8\u7C7B\u540D\u4EE5 .lb- \u9694\u79BB\uFF0C\u4E0D\u6C61\u67D3\u5BBF\u4E3B\u3002\n   ========================================================================== */\n\n.lb-settings {\n  /* \u4E0E dsh-commit-message / dsh-usage \u4FDD\u6301\u4E00\u81F4\u7684\u7EDF\u4E00\u5B57\u4F53\u6808\uFF1B--dsh-font-family-text \u4EC5\u4F5C CJK \u56DE\u9000 */\n  --lb-font: var(--dsh-font-family-text, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif);\n  --lb-fg: var(--foreground, #0f172a);\n  --lb-muted: var(--muted-foreground, #64748b);\n  --lb-subtle: color-mix(in srgb, var(--lb-muted) 78%, transparent);\n  --lb-accent: var(--primary, #0d9488);\n  --lb-accent-contrast: #ffffff;\n  --lb-danger: #dc2626;\n  --lb-danger-soft: rgba(220, 38, 38, 0.09);\n  --lb-danger-border: rgba(220, 38, 38, 0.26);\n  --lb-ok: #16a34a;\n  /* iOS \u5206\u7EC4\u5361\u7247\uFF1A\u767D\u5E95 / \u6DF1\u8272\u5206\u5C42\u5E95\uFF0C\u90FD\u8DDF\u968F\u5BBF\u4E3B */\n  --lb-card: var(--background-elevated, #ffffff);\n  --lb-card-alt: color-mix(in srgb, var(--background-elevated, #ffffff) 92%, var(--foreground, #0f172a) 8%);\n  --lb-page-bg: transparent;\n  --lb-border: var(--border, rgba(15, 23, 42, 0.10));\n  --lb-divider: color-mix(in srgb, var(--lb-fg) 8%, transparent);\n  --lb-focus-ring: color-mix(in srgb, var(--lb-accent) 20%, transparent);\n  --lb-pill-bg: color-mix(in srgb, var(--lb-ok) 12%, transparent);\n  --lb-pill-fg: var(--lb-ok);\n\n  color: var(--lb-fg);\n  display: flex;\n  flex-direction: column;\n  gap: 22px;\n  padding-bottom: 8px;\n  font-family: var(--lb-font);\n  font-size: 13px;\n  line-height: 1.5;\n  font-variant-numeric: tabular-nums;\n  -webkit-font-smoothing: antialiased;\n}\n\n@media (prefers-color-scheme: dark) {\n  .lb-settings {\n    --lb-fg: var(--foreground, #f1f5f9);\n    --lb-muted: var(--muted-foreground, #94a3b8);\n    --lb-accent: var(--primary, #2dd4bf);\n    --lb-accent-contrast: #0b1220;\n    --lb-danger: #f87171;\n    --lb-danger-soft: rgba(239, 68, 68, 0.14);\n    --lb-danger-border: rgba(239, 68, 68, 0.32);\n    --lb-ok: #34d399;\n    --lb-card: var(--background-elevated, #151c24);\n    --lb-card-alt: color-mix(in srgb, #ffffff 5%, var(--lb-card));\n    --lb-border: var(--border, rgba(148, 163, 184, 0.16));\n    --lb-divider: color-mix(in srgb, #ffffff 9%, transparent);\n  }\n}\n\n:is(.dark, [data-theme="dark"], [data-ds-dark-theme]) .lb-settings {\n  --lb-fg: var(--foreground, #f1f5f9);\n  --lb-muted: var(--muted-foreground, #94a3b8);\n  --lb-accent: var(--primary, #2dd4bf);\n  --lb-accent-contrast: #0b1220;\n  --lb-danger: #f87171;\n  --lb-danger-soft: rgba(239, 68, 68, 0.14);\n  --lb-danger-border: rgba(239, 68, 68, 0.32);\n  --lb-ok: #34d399;\n  --lb-card: var(--background-elevated, #151c24);\n  --lb-card-alt: color-mix(in srgb, #ffffff 5%, var(--lb-card));\n  --lb-border: var(--border, rgba(148, 163, 184, 0.16));\n  --lb-divider: color-mix(in srgb, #ffffff 9%, transparent);\n}\n\n/* \u5DE6\u4FA7\u5BFC\u822A\u56FE\u6807 */\n.lb-nav-icon {\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  color: inherit;\n}\n.lb-nav-icon-active {\n  color: var(--primary, #0d9488);\n}\n\n/* ==========================================================================\n   \u5438\u9876\u9875\u5934\uFF1A\u6807\u9898 + \u72B6\u6001\u80F6\u56CA + \u4FDD\u5B58/\u5237\u65B0\n   ========================================================================== */\n.lb-header {\n  position: sticky;\n  top: 0;\n  z-index: 5;\n  display: flex;\n  flex-direction: column;\n  gap: 6px;\n  padding: 14px 16px 12px;\n  margin: -4px -16px 0;\n  border-bottom: 1px solid var(--lb-divider);\n  background: color-mix(in srgb, var(--lb-card) 82%, transparent);\n  backdrop-filter: blur(12px);\n  -webkit-backdrop-filter: blur(12px);\n}\n/* \u9876\u884C\uFF1A\u6807\u9898+\u80F6\u56CA\u5728\u5DE6\uFF0C\u64CD\u4F5C\u6309\u94AE\u5728\u53F3\uFF0C\u4E8C\u8005\u540C\u5904\u4E00\u884C */\n.lb-header-row {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 12px 16px;\n  flex-wrap: wrap;\n}\n.lb-header h2 {\n  display: flex;\n  align-items: center;\n  gap: 10px;\n  flex-wrap: wrap;\n  margin: 0;\n  min-width: 0;\n  font-size: 18px;\n  font-weight: 650;\n  letter-spacing: -0.02em;\n}\n/* \u526F\u6807\u9898\u72EC\u5360\u4E0B\u65B9\u6574\u884C */\n.lb-header-sub {\n  margin: 0;\n  color: var(--lb-muted);\n  font-size: 12px;\n  line-height: 1.6;\n}\n\n/* iOS \u98CE\u683C\u72B6\u6001\u80F6\u56CA */\n.lb-pill {\n  display: inline-flex;\n  align-items: center;\n  gap: 6px;\n  padding: 3px 10px;\n  border-radius: 999px;\n  border: 1px solid color-mix(in srgb, var(--lb-pill-fg) 26%, transparent);\n  background: var(--lb-pill-bg);\n  color: var(--lb-pill-fg);\n  font-size: 11px;\n  font-weight: 600;\n  letter-spacing: 0;\n  white-space: nowrap;\n}\n.lb-pill-dot {\n  width: 6px;\n  height: 6px;\n  border-radius: 50%;\n  background: currentColor;\n  box-shadow: 0 0 0 3px color-mix(in srgb, currentColor 16%, transparent);\n}\n\n.lb-header-actions {\n  display: flex;\n  align-items: center;\n  gap: 8px;\n  flex-shrink: 0;\n}\n\n/* \u7EDF\u4E00\u6309\u94AE\u57FA\u5EA7 */\n.lb-btn-ghost,\n.lb-btn-primary,\n.lb-btn-tiny {\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  gap: 6px;\n  min-height: 32px;\n  padding: 0 14px;\n  border-radius: 9px;\n  border: 1px solid var(--lb-border);\n  background: var(--lb-card);\n  color: var(--lb-fg);\n  font: inherit;\n  font-size: 12.5px;\n  font-weight: 550;\n  cursor: pointer;\n  transition: background-color 0.16s ease, border-color 0.16s ease, color 0.16s ease, opacity 0.16s ease, transform 0.12s ease;\n}\n.lb-btn-ghost:hover:not(:disabled) {\n  background: var(--lb-card-alt);\n  border-color: color-mix(in srgb, var(--lb-fg) 18%, transparent);\n}\n.lb-btn-ghost:disabled,\n.lb-btn-primary:disabled,\n.lb-btn-tiny:disabled {\n  opacity: 0.45;\n  cursor: default;\n}\n.lb-btn-ghost:active:not(:disabled),\n.lb-btn-primary:active:not(:disabled),\n.lb-btn-tiny:active:not(:disabled) {\n  transform: scale(0.98);\n}\n\n/* \u4E3B\u6309\u94AE\uFF1A\u4E3B\u8272\u5B9E\u5FC3\u80F6\u56CA\uFF0C\u672A\u4FDD\u5B58\u4FEE\u6539\u65F6\u9AD8\u4EAE + \u5C0F\u5706\u70B9\u63D0\u793A */\n.lb-btn-primary {\n  position: relative;\n  border-color: transparent;\n  background: var(--lb-accent);\n  color: var(--lb-accent-contrast);\n  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.12);\n}\n.lb-btn-primary:hover:not(:disabled) {\n  filter: brightness(1.05);\n}\n.lb-btn-primary:not(.lb-btn-dirty) {\n  /* \u65E0\u6539\u52A8\uFF1A\u67D4\u548C\u6001 */\n  background: color-mix(in srgb, var(--lb-accent) 70%, var(--lb-card));\n}\n.lb-dirty-dot {\n  width: 6px;\n  height: 6px;\n  border-radius: 50%;\n  background: #ffffff;\n  box-shadow: 0 0 0 3px rgba(255, 255, 255, 0.25);\n}\n\n/* \u884C\u5185\u5C0F\u6309\u94AE\uFF08\u7EF4\u62A4\u64CD\u4F5C\uFF09 */\n.lb-btn-tiny {\n  min-height: 28px;\n  padding: 0 11px;\n  font-size: 12px;\n  background: var(--lb-card-alt);\n}\n.lb-btn-tiny:hover:not(:disabled) {\n  border-color: var(--lb-accent);\n  color: var(--lb-accent);\n}\n.lb-btn-danger {\n  color: var(--lb-danger);\n  border-color: var(--lb-danger-border);\n  background: var(--lb-danger-soft);\n}\n.lb-btn-danger:hover:not(:disabled) {\n  color: #ffffff;\n  background: var(--lb-danger);\n  border-color: var(--lb-danger);\n}\n\n/* ==========================================================================\n   \u81EA\u5B9A\u4E49\u4E0B\u62C9\uFF08IosSelect\uFF09\uFF1A\u89E6\u53D1\u5668 + portal \u83DC\u5355\n   ========================================================================== */\n.lb-select-trigger {\n  display: inline-flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 8px;\n  /* \u6536\u8D77\u6001\u7EDF\u4E00\u89C4\u6574\u5BBD\u5EA6\uFF0C\u5355\u884C\u6574\u6D01\u7701\u7565 + title \u60AC\u6D6E\u5B8C\u6574\u6587\u6848 */\n  width: 240px;\n  max-width: 100%;\n  height: 32px;\n  padding: 0 10px;\n  border: 1px solid var(--lb-border);\n  border-radius: 9px;\n  background: var(--lb-card-alt);\n  color: var(--lb-fg);\n  font: inherit;\n  font-size: 13px;\n  cursor: pointer;\n  transition: border-color 0.16s ease, box-shadow 0.16s ease, background-color 0.16s ease;\n}\n.lb-select-trigger:hover:not(:disabled) {\n  border-color: color-mix(in srgb, var(--lb-fg) 22%, transparent);\n}\n.lb-select-trigger:focus-visible,\n.lb-select-trigger-open {\n  outline: none;\n  border-color: var(--lb-accent);\n  box-shadow: 0 0 0 3px var(--lb-focus-ring);\n}\n.lb-select-trigger:disabled {\n  opacity: 0.45;\n  cursor: default;\n}\n.lb-select-value {\n  min-width: 0;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n  text-align: left;\n}\n.lb-select-chevron {\n  flex-shrink: 0;\n  color: var(--lb-muted);\n  transition: transform 0.18s cubic-bezier(0.22, 1, 0.36, 1);\n}\n.lb-select-trigger-open .lb-select-chevron {\n  transform: rotate(180deg);\n  color: var(--lb-accent);\n}\n\n/* portal \u6839\u8282\u70B9\uFF1A\u8131\u79BB .lb-settings \u540E\u7531\u5185\u8054\u53D8\u91CF\u5FEB\u7167\u63A5\u7BA1\u4E3B\u9898\u4E0E\u5B57\u4F53 */\n.lb-portal {\n  position: fixed;\n  z-index: 10000;\n  display: flex;\n  flex-direction: column;\n  gap: 2px;\n  padding: 6px;\n  box-sizing: border-box;\n  overflow-y: auto;\n  overscroll-behavior: contain;\n  border-radius: 12px;\n  border: 1px solid color-mix(in srgb, var(--lb-fg, #0f172a) 14%, transparent);\n  background: color-mix(in srgb, var(--lb-card, #ffffff) 88%, transparent);\n  backdrop-filter: blur(18px) saturate(180%);\n  -webkit-backdrop-filter: blur(18px) saturate(180%);\n  box-shadow: 0 12px 32px -8px rgba(15, 23, 42, 0.28), 0 2px 8px rgba(15, 23, 42, 0.10),\n    0 0 0 0.5px rgba(15, 23, 42, 0.06);\n  color: var(--lb-fg, #0f172a);\n  font-family: var(--lb-font, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif);\n  font-size: 13px;\n  animation: lbMenuIn 0.14s cubic-bezier(0.22, 1, 0.36, 1);\n}\n@keyframes lbMenuIn {\n  from { opacity: 0; transform: translateY(-4px) scale(0.985); }\n  to { opacity: 1; transform: translateY(0) scale(1); }\n}\n.lb-select-menu-up {\n  animation-name: lbMenuInUp;\n}\n@keyframes lbMenuInUp {\n  from { opacity: 0; transform: translateY(4px) scale(0.985); }\n  to { opacity: 1; transform: translateY(0) scale(1); }\n}\n/* \u7EC6\u6EDA\u52A8\u6761 */\n.lb-portal::-webkit-scrollbar {\n  width: 6px;\n}\n.lb-portal::-webkit-scrollbar-thumb {\n  border-radius: 999px;\n  background: color-mix(in srgb, var(--lb-fg, #0f172a) 18%, transparent);\n}\n.lb-portal::-webkit-scrollbar-track {\n  background: transparent;\n}\n\n.lb-select-menu {\n  outline: none;\n}\n.lb-select-option {\n  display: flex;\n  align-items: flex-start;\n  gap: 0;\n  padding: 7px 10px;\n  border-radius: 8px;\n  cursor: pointer;\n  color: var(--lb-fg, #0f172a);\n  line-height: 1.4;\n}\n.lb-select-option-active {\n  background: color-mix(in srgb, var(--lb-fg, #0f172a) 7%, transparent);\n}\n.lb-select-option-selected {\n  background: color-mix(in srgb, var(--lb-accent, #0d9488) 12%, transparent);\n  color: var(--lb-accent, #0d9488);\n  font-weight: 550;\n}\n.lb-select-option-selected.lb-select-option-active {\n  background: color-mix(in srgb, var(--lb-accent, #0d9488) 18%, transparent);\n}\n.lb-select-option-invalid {\n  color: var(--lb-danger, #dc2626);\n}\n/* \u56FA\u5B9A\u5BBD\u5EA6\u52FE\u53F7\u69FD\u4F4D\uFF0C\u4FDD\u8BC1\u6240\u6709\u9009\u9879\u6587\u5B57\u5DE6\u8FB9\u7F18\u5BF9\u9F50 */\n.lb-select-check {\n  flex: 0 0 16px;\n  width: 16px;\n  text-align: center;\n  font-size: 12px;\n  line-height: 1.5;\n}\n.lb-select-body {\n  display: flex;\n  flex-direction: column;\n  gap: 1px;\n  flex: 1 1 auto;\n  min-width: 0;\n}\n.lb-select-label {\n  font-size: 13px;\n  font-weight: 500;\n  white-space: normal;\n  word-break: break-word;\n}\n.lb-select-hint {\n  font-size: 11px;\n  font-weight: 400;\n  color: var(--lb-muted, #64748b);\n  white-space: normal;\n  line-height: 1.45;\n  word-break: break-word;\n}\n\n/* ==========================================================================\n   ModelPicker\uFF1A\u5355\u89E6\u53D1\u5668 + \u4E24\u7EA7\u4E0B\u94BB\u5F39\u7A97\uFF08\u6A21\u578B \u2192 \u63A8\u7406\u7B49\u7EA7\uFF09\n   \u9AD8\u4FDD\u771F\u5BF9\u9F50 DSH \u539F\u751F\u6A21\u578B\u9009\u62E9\u5668\uFF1A\u5B9E\u5FC3\u6D6E\u5C42\u3001\u5DE6\u7F18\u9F50\u5E73\u3001\u53F3\u4FA7\u52FE\u9009\u3001\u65E0\u8FB9\u6846\u9876\u90E8\u641C\u7D22\n   ========================================================================== */\n.lb-picker-trigger {\n  /* \u6BD4\u666E\u901A\u4E0B\u62C9\u7565\u5BBD\uFF1A\u5BB9\u7EB3\u300C\u6A21\u578B\u540D \u6863\u4F4D\u300D\u4E0E\u53EF\u9009\u5931\u6548\u5FBD\u6807 */\n  width: 268px;\n  gap: 6px;\n}\n.lb-picker-trigger.lb-select-trigger-open {\n  border-color: color-mix(in srgb, var(--lb-fg, #0f172a) 26%, transparent);\n  box-shadow: 0 0 0 2px color-mix(in srgb, var(--lb-fg, #0f172a) 6%, transparent);\n}\n.lb-picker-trigger.lb-select-trigger-open .lb-select-chevron {\n  color: var(--lb-fg, #0f172a);\n}\n/* \u89E6\u53D1\u5668\u6587\u6848\uFF1A\u6A21\u578B\u540D\u4E3B\u8272 + \u601D\u8003\u7B49\u7EA7\u67D4\u548C\u526F\u8272\uFF08\u5BF9\u9F50 DSH \u539F\u751F\uFF09 */\n.lb-picker-trigger .lb-select-value {\n  display: inline-flex;\n  align-items: baseline;\n  gap: 5px;\n  min-width: 0;\n  overflow: hidden;\n}\n.lb-picker-trigger-model {\n  min-width: 0;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n  color: var(--lb-fg, #0f172a);\n  font-weight: 500;\n}\n.lb-picker-trigger-effort {\n  flex-shrink: 1000;\n  min-width: 0;\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n  color: var(--lb-muted, #64748b);\n  font-weight: 400;\n  font-size: 12.5px;\n}\n.lb-picker-badge-warn {\n  flex-shrink: 0;\n  padding: 1px 6px;\n  border-radius: 999px;\n  border: 1px solid var(--lb-danger-border, rgba(220, 38, 38, 0.26));\n  background: var(--lb-danger-soft, rgba(220, 38, 38, 0.09));\n  color: var(--lb-danger, #dc2626);\n  font-size: 10.5px;\n  font-weight: 600;\n  line-height: 1.5;\n  white-space: nowrap;\n}\n\n/* \u6D6E\u5C42\u5BB9\u5668\uFF1A\u4F7F\u7528\u5B9E\u5FC3\u80CC\u666F\u907F\u514D\u80CC\u540E\u8BBE\u7F6E\u5361\u7247\u5206\u9694\u7EBF\u900F\u51FA\u5E72\u6270 */\n.lb-picker-panel {\n  gap: 0;\n  padding: 5px;\n  overflow: hidden;\n  outline: none;\n  border-radius: 12px;\n  border: 1px solid color-mix(in srgb, var(--lb-fg, #0f172a) 10%, transparent);\n  background: var(--lb-card, #ffffff);\n  backdrop-filter: none;\n  -webkit-backdrop-filter: none;\n  box-shadow: 0 10px 28px -6px rgba(15, 23, 42, 0.16), 0 2px 8px rgba(15, 23, 42, 0.06);\n}\n.lb-picker-panel-sub {\n  padding: 0;\n}\n.lb-picker-panel-up {\n  animation-name: lbMenuInUp;\n}\n\n/* \u6EDA\u52A8\u533A\u72EC\u7ACB\u6210\u5757\u7EA7\u5BB9\u5668\uFF1A\u5206\u7EC4\u6807\u9898\u4E0D\u518D\u53C2\u4E0E flex \u6536\u7F29\uFF0C\u675C\u7EDD\u88AB\u538B\u6210 1~2px \u6B8B\u5F71 */\n.lb-picker-body {\n  flex: 1 1 auto;\n  min-height: 0;\n  overflow-y: auto;\n  overflow-x: hidden;\n  padding: 0;\n}\n.lb-picker-panel-sub .lb-picker-body {\n  padding: 4px 5px 5px;\n}\n/* \u72EC\u7ACB\u7EC6\u6EDA\u52A8\u6761\uFF0C\u5339\u914D macOS / DSH \u539F\u751F\u624B\u611F */\n.lb-picker-body::-webkit-scrollbar {\n  width: 5px;\n}\n.lb-picker-body::-webkit-scrollbar-thumb {\n  border-radius: 999px;\n  background: color-mix(in srgb, var(--lb-fg, #0f172a) 14%, transparent);\n}\n.lb-picker-body::-webkit-scrollbar-thumb:hover {\n  background: color-mix(in srgb, var(--lb-fg, #0f172a) 26%, transparent);\n}\n.lb-picker-body::-webkit-scrollbar-track {\n  background: transparent;\n}\n\n/* \u4E8C\u7EA7\u89C6\u56FE\u9876\u90E8\u5355\u680F\uFF1A\u6A21\u578B\u89C6\u56FE\u5185\u8054\u8FD4\u56DE\u56FE\u6807+\u65E0\u8FB9\u6846\u641C\u7D22\u6846\uFF1B\u63A8\u7406\u89C6\u56FE\u663E\u793A\u8FD4\u56DE+\u6807\u9898 */\n.lb-picker-topbar {\n  flex: 0 0 auto;\n  box-sizing: border-box;\n  display: flex;\n  align-items: center;\n  gap: 4px;\n  height: 38px;\n  padding: 0 8px 0 6px;\n  border-bottom: 1px solid color-mix(in srgb, var(--lb-fg, #0f172a) 8%, transparent);\n}\n.lb-picker-topbar-effort {\n  height: 34px;\n  padding: 0 10px 0 5px;\n  justify-content: space-between;\n}\n.lb-picker-back-icon {\n  flex: 0 0 auto;\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  width: 24px;\n  height: 24px;\n  padding: 0;\n  border: 0;\n  border-radius: 6px;\n  background: transparent;\n  color: var(--lb-muted, #64748b);\n  cursor: pointer;\n  transition: background-color 0.12s ease, color 0.12s ease;\n}\n.lb-picker-back-icon:hover {\n  background: color-mix(in srgb, var(--lb-fg, #0f172a) 6%, transparent);\n  color: var(--lb-fg, #0f172a);\n}\n.lb-picker-search-input {\n  flex: 1 1 auto;\n  min-width: 0;\n  height: 100%;\n  padding: 0 2px;\n  border: 0;\n  background: transparent;\n  color: var(--lb-fg, #0f172a);\n  font: inherit;\n  font-size: 13px;\n  outline: none;\n}\n.lb-picker-search-input::placeholder {\n  color: var(--lb-subtle, var(--lb-muted, #64748b));\n}\n.lb-picker-search-input::-webkit-search-decoration,\n.lb-picker-search-input::-webkit-search-cancel-button {\n  -webkit-appearance: none;\n  appearance: none;\n}\n.lb-picker-clear-icon {\n  flex: 0 0 auto;\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  width: 20px;\n  height: 20px;\n  padding: 0;\n  border: 0;\n  border-radius: 999px;\n  background: transparent;\n  color: var(--lb-muted, #64748b);\n  cursor: pointer;\n  transition: background-color 0.12s ease, color 0.12s ease;\n}\n.lb-picker-clear-icon:hover {\n  background: color-mix(in srgb, var(--lb-fg, #0f172a) 8%, transparent);\n  color: var(--lb-fg, #0f172a);\n}\n.lb-picker-back {\n  display: inline-flex;\n  align-items: center;\n  gap: 2px;\n  padding: 3px 6px 3px 4px;\n  border: 0;\n  border-radius: 6px;\n  background: transparent;\n  color: var(--lb-muted, #64748b);\n  font: inherit;\n  font-size: 12.5px;\n  cursor: pointer;\n  transition: background-color 0.12s ease, color 0.12s ease;\n}\n.lb-picker-back:hover {\n  background: color-mix(in srgb, var(--lb-fg, #0f172a) 6%, transparent);\n  color: var(--lb-fg, #0f172a);\n}\n.lb-picker-topbar-title {\n  color: var(--lb-subtle, var(--lb-muted, #64748b));\n  font-size: 12px;\n  font-weight: 500;\n}\n\n/* \u9876\u90E8\u5931\u6548\u544A\u8B66\u6761\uFF1A\u9192\u76EE\u4F46\u4E0D\u55A7\u5BBE\u593A\u4E3B */\n.lb-picker-alert {\n  flex: 0 0 auto;\n  display: flex;\n  flex-direction: column;\n  gap: 3px;\n  margin: 0 0 4px;\n  padding: 7px 10px;\n  border-radius: 8px;\n  border: 1px solid var(--lb-danger-border, rgba(220, 38, 38, 0.26));\n  background: var(--lb-danger-soft, rgba(220, 38, 38, 0.09));\n  color: var(--lb-danger, #dc2626);\n  font-size: 11.5px;\n  line-height: 1.45;\n}\n.lb-picker-panel-sub .lb-picker-alert {\n  margin: 6px 6px 2px;\n}\n.lb-picker-alert-title {\n  font-weight: 600;\n}\n.lb-picker-alert-line {\n  display: flex;\n  align-items: baseline;\n  gap: 6px;\n  flex-wrap: wrap;\n  color: var(--lb-muted, #64748b);\n}\n\n/* \u91CD\u7F6E\u9879\u4E0E\u4F9B\u5E94\u5546\u5206\u7EC4\u4E4B\u95F4\u7684\u7EC6\u5206\u9694\u7EBF */\n.lb-picker-sep {\n  height: 1px;\n  margin: 4px 8px;\n  background: color-mix(in srgb, var(--lb-fg, #0f172a) 7%, transparent);\n}\n\n/* \u6E20\u9053\u5206\u7EC4\u6807\u9898\uFF1A\u4E0E\u9009\u9879\u6B63\u6587 10px \u5DE6\u7F18\u9F50\u5E73\uFF0C\u67D4\u548C\u8F7B\u5B57\u91CD */\n.lb-picker-group-title {\n  flex: 0 0 auto;\n  display: block;\n  padding: 8px 10px 3px;\n  color: var(--lb-subtle, var(--lb-muted, #64748b));\n  font-size: 11.5px;\n  font-weight: 500;\n  line-height: 16px;\n  white-space: nowrap;\n  overflow: hidden;\n  text-overflow: ellipsis;\n}\n.lb-picker-group-title:first-child {\n  padding-top: 4px;\n}\n\n/* \u9009\u9879\u884C\uFF1A\u7D27\u51D1 32px \u5355\u884C\u9AD8\u5EA6\u3001\u5DE6\u7F18 10px \u9F50\u5E73\u3001\u52FE\u9009\u56FE\u6807\u7F6E\u53F3 */\n.lb-picker-row {\n  box-sizing: border-box;\n  display: flex;\n  align-items: center;\n  gap: 8px;\n  min-height: 32px;\n  padding: 5px 10px;\n  border-radius: 7px;\n  cursor: pointer;\n  color: var(--lb-fg, #0f172a);\n  line-height: 18px;\n  transition: background-color 0.1s ease;\n}\n.lb-picker-row-active {\n  background: color-mix(in srgb, var(--lb-fg, #0f172a) 6%, transparent);\n}\n/* \u4E0E DSH \u539F\u751F\u4E00\u81F4\uFF1A\u9009\u4E2D\u6001\u4E0D\u94FA\u5F69\u5E95\uFF0C\u9760\u53F3\u4FA7\u52FE\u9009\u4E0E\u5FAE\u8C03\u5B57\u91CD\u533A\u5206 */\n.lb-picker-row-selected {\n  background: transparent;\n  color: var(--lb-fg, #0f172a);\n}\n.lb-picker-row-selected .lb-picker-row-title {\n  font-weight: 500;\n}\n.lb-picker-row-selected.lb-picker-row-active {\n  background: color-mix(in srgb, var(--lb-fg, #0f172a) 6%, transparent);\n}\n/* \u7981\u7528\uFF08\u5982\u672A\u9009\u5177\u4F53\u6A21\u578B\u65F6\u7684\u300C\u63A8\u7406\u7B49\u7EA7\u300D\uFF09\uFF1A\u534A\u900F\u660E\u4E14\u4E0D\u54CD\u5E94\u60AC\u505C\u9AD8\u4EAE */\n.lb-picker-row-disabled {\n  opacity: 0.45;\n  cursor: default;\n  pointer-events: none;\n}\n.lb-picker-row-reset .lb-picker-row-title {\n  color: var(--lb-fg, #0f172a);\n}\n.lb-picker-check {\n  flex: 0 0 auto;\n  color: var(--lb-fg, #0f172a);\n  opacity: 0.85;\n}\n.lb-picker-row-body {\n  display: flex;\n  flex-direction: column;\n  gap: 1px;\n  flex: 1 1 auto;\n  min-width: 0;\n}\n.lb-picker-row-title {\n  font-size: 13px;\n  font-weight: 400;\n  line-height: 18px;\n  white-space: nowrap;\n  overflow: hidden;\n  text-overflow: ellipsis;\n}\n.lb-picker-row-desc {\n  font-size: 11px;\n  font-weight: 400;\n  color: var(--lb-subtle, var(--lb-muted, #64748b));\n  line-height: 1.4;\n  white-space: nowrap;\n  overflow: hidden;\n  text-overflow: ellipsis;\n}\n.lb-picker-row-chevron {\n  flex-shrink: 0;\n  color: var(--lb-subtle, var(--lb-muted, #64748b));\n}\n/* root \u89C6\u56FE\u5165\u53E3\u884C\uFF1A\u5DE6\u6807\u7B7E + \u53F3\u5F53\u524D\u503C\uFF08\u5F31\u5316\u8272\uFF09+ \u53F3\u7BAD\u5934\uFF0C\u5BF9\u9F50 DSH \u56FE\u4E8C */\n.lb-picker-root-row {\n  min-height: 34px;\n  padding: 6px 10px;\n}\n.lb-picker-root-row .lb-picker-row-body {\n  flex-direction: row;\n  align-items: center;\n  justify-content: space-between;\n  gap: 12px;\n}\n.lb-picker-root-row .lb-picker-row-title {\n  flex: 0 0 auto;\n  font-weight: 400;\n}\n.lb-picker-root-row .lb-picker-row-desc {\n  flex: 1 1 auto;\n  min-width: 0;\n  text-align: right;\n  font-size: 12.5px;\n  color: var(--lb-muted, #64748b);\n  overflow: hidden;\n  text-overflow: ellipsis;\n  white-space: nowrap;\n}\n.lb-picker-root-effort {\n  display: flex;\n  flex-direction: column;\n}\n.lb-picker-row-hint {\n  padding: 1px 10px 4px;\n  color: var(--lb-subtle, var(--lb-muted, #64748b));\n  font-size: 11px;\n  line-height: 1.4;\n}\n\n/* \u7A7A\u6001\uFF1A\u76EE\u5F55\u4E0D\u53EF\u7528 / \u65E0\u6A21\u578B / \u65E0\u6863\u4F4D */\n.lb-picker-empty {\n  margin: 0;\n  padding: 16px 10px;\n  text-align: center;\n  color: var(--lb-subtle, var(--lb-muted, #64748b));\n  font-size: 12px;\n  line-height: 1.5;\n}\n\n/* ==========================================================================\n   iOS Inset Grouped \u5206\u7EC4\n   ========================================================================== */\n\n/* ==========================================================================\n   iOS Inset Grouped \u5206\u7EC4\n   ========================================================================== */\n.lb-group {\n  display: flex;\n  flex-direction: column;\n  gap: 7px;\n}\n.lb-group-title {\n  margin: 0;\n  padding-left: 14px;\n  font-size: 12px;\n  font-weight: 600;\n  letter-spacing: 0.01em;\n  color: var(--lb-muted);\n}\n.lb-card {\n  border: 1px solid var(--lb-border);\n  border-radius: 14px;\n  background: var(--lb-card);\n  overflow: hidden;\n}\n\n/* \u5355\u884C Cell\uFF1A\u6807\u9898\u5728\u5DE6\u3001\u63A7\u4EF6\u5728\u53F3\uFF1B\u6298\u884C\u65F6\u63A7\u4EF6\u72EC\u5360\u6574\u884C\u5E76\u5DE6\u5BF9\u9F50\uFF0C\u7EDD\u4E0D\u53F3\u98D8 */\n.lb-cell {\n  display: flex;\n  align-items: center;\n  justify-content: flex-start;\n  flex-wrap: wrap;\n  gap: 10px 16px;\n  padding: 13px 16px;\n  min-height: 48px;\n}\n.lb-cell + .lb-cell,\n.lb-cell + .lb-slider-cell,\n.lb-slider-cell + .lb-cell,\n.lb-slider-cell + .lb-slider-cell {\n  position: relative;\n}\n.lb-cell + .lb-cell::before,\n.lb-cell + .lb-slider-cell::before,\n.lb-slider-cell + .lb-cell::before,\n.lb-slider-cell + .lb-slider-cell::before {\n  content: "";\n  position: absolute;\n  top: 0;\n  left: 16px;\n  right: 0;\n  height: 1px;\n  background: var(--lb-divider);\n}\n.lb-cell-text {\n  display: flex;\n  flex-direction: column;\n  gap: 2px;\n  /* \u7ED9\u6807\u9898\u4FDD\u7559\u53EF\u8BFB\u5BBD\u5EA6\uFF0C\u5141\u8BB8\u63A7\u4EF6\u5728\u7A7A\u95F4\u5145\u8DB3\u65F6\u5E76\u6392\u3001\u4E0D\u8DB3\u65F6\u6574\u4F53\u6362\u884C */\n  min-width: 180px;\n  flex: 1 1 180px;\n}\n.lb-cell-title {\n  display: inline-flex;\n  align-items: center;\n  gap: 6px;\n  font-size: 13px;\n  font-weight: 500;\n  color: var(--lb-fg);\n}\n.lb-cell-title.lb-ok {\n  color: var(--lb-ok);\n  font-weight: 550;\n}\n.lb-cell-note {\n  font-size: 11.5px;\n  color: var(--lb-muted);\n  line-height: 1.5;\n  overflow-wrap: anywhere;\n}\n.lb-cell-control {\n  display: flex;\n  align-items: center;\n  gap: 8px;\n  /* \u5355\u884C\u65F6\u7531\u5DE6\u4FA7\u6587\u672C\u6491\u5F00\u3001\u81EA\u7136\u9760\u53F3\uFF1B\u6298\u884C\u540E\u72EC\u5360\u6574\u884C\u5E76\u4ECE\u5DE6\u4FA7\u6392\u8D77 */\n  flex: 0 1 auto;\n  min-width: 0;\n  justify-content: flex-start;\n}\n\n/* \u7D27\u51D1\u7EA2\u8272\u544A\u8B66\u6761\uFF1A\u53EA\u5728\u5931\u6548\u65F6\u51FA\u73B0\uFF0C\u8D34\u5728\u5BF9\u5E94\u5206\u7EC4\u5361\u7247\u5185 */\n.lb-inline-alert {\n  margin: 0;\n  padding: 9px 16px;\n  border-top: 1px solid var(--lb-divider);\n  background: var(--lb-danger-soft);\n  color: var(--lb-danger);\n  font-size: 11.5px;\n  line-height: 1.55;\n}\n.lb-inline-alert-muted {\n  background: transparent;\n  color: var(--lb-muted);\n}\n\n/* \u884C\u5C3E\u8BF4\u660E\uFF08\u5982\u62A5\u544A\u5B9E\u9645\u76EE\u5F55\uFF09 */\n.lb-row-footnote {\n  margin: 0;\n  padding: 10px 16px 12px;\n  border-top: 1px solid var(--lb-divider);\n  color: var(--lb-muted);\n  font-size: 11.5px;\n  line-height: 1.6;\n}\n\n/* ==========================================================================\n   \u63A7\u4EF6\uFF1A32px \u9AD8\u30019px \u5706\u89D2\u3001\u8F7B\u8FB9\u6846\u3001\u67D4\u548C\u805A\u7126\u5149\u73AF\n   ========================================================================== */\n.lb-settings input:not([type="checkbox"]),\n.lb-settings select {\n  font: inherit;\n  font-size: 13px;\n  color: var(--lb-fg);\n  background: var(--lb-card-alt);\n  border: 1px solid var(--lb-border);\n  border-radius: 9px;\n  box-sizing: border-box;\n  min-height: 32px;\n  height: 32px;\n  padding: 0 10px;\n  outline: none;\n  transition: border-color 0.16s ease, box-shadow 0.16s ease, background-color 0.16s ease;\n}\n.lb-settings select {\n  padding-right: 26px;\n  appearance: none;\n  background-image: linear-gradient(45deg, transparent 50%, var(--lb-muted) 50%),\n    linear-gradient(135deg, var(--lb-muted) 50%, transparent 50%);\n  background-position: calc(100% - 15px) 13px, calc(100% - 10px) 13px;\n  background-size: 5px 5px, 5px 5px;\n  background-repeat: no-repeat;\n}\n.lb-settings input:not([type="checkbox"]):focus,\n.lb-settings select:focus {\n  border-color: var(--lb-accent);\n  box-shadow: 0 0 0 3px var(--lb-focus-ring);\n  background-color: var(--lb-card);\n}\n.lb-settings select:not(.lb-input-num) {\n  max-width: 260px;\n}\n.lb-input-num {\n  width: 80px;\n  text-align: center;\n  font-variant-numeric: tabular-nums;\n  -moz-appearance: textfield;\n}\n.lb-input-num::-webkit-outer-spin-button,\n.lb-input-num::-webkit-inner-spin-button {\n  -webkit-appearance: none;\n  margin: 0;\n}\n/* \u7EDF\u4E00\u5355\u884C\u6570\u503C\u6846\uFF08\u5185\u5D4C\u5355\u4F4D\uFF09\uFF1A\u4E0E 32px \u63A7\u4EF6\u7B49\u9AD8\u540C\u5706\u89D2\uFF0C\u53EF\u5355\u72EC\u4F7F\u7528\u6216\u4E0E\u53F3\u4FA7 Toggle \u5E76\u6392 */\n.lb-num-field {\n  display: inline-flex;\n  align-items: center;\n  gap: 5px;\n  height: 32px;\n  width: 96px;\n  padding: 0 10px;\n  border-radius: 9px;\n  border: 1px solid var(--lb-border);\n  background: var(--lb-card-alt);\n  box-sizing: border-box;\n  transition: border-color 0.16s ease, box-shadow 0.16s ease, background-color 0.16s ease;\n}\n.lb-num-field-wide {\n  width: 112px;\n}\n.lb-num-field:focus-within {\n  border-color: var(--lb-accent);\n  box-shadow: 0 0 0 3px var(--lb-focus-ring);\n  background: var(--lb-card);\n}\n.lb-settings input.lb-num-field-input {\n  flex: 1 1 0;\n  min-width: 0;\n  width: 0;\n  min-height: 0;\n  height: 28px;\n  padding: 0;\n  border: none;\n  border-radius: 0;\n  background: transparent;\n  box-shadow: none;\n  font-size: 13px;\n  font-variant-numeric: tabular-nums;\n  text-align: right;\n  color: var(--lb-fg);\n  -moz-appearance: textfield;\n}\n.lb-settings input.lb-num-field-input:focus {\n  border: none;\n  box-shadow: none;\n  background: transparent;\n}\n.lb-settings input.lb-num-field-input::-webkit-outer-spin-button,\n.lb-settings input.lb-num-field-input::-webkit-inner-spin-button {\n  -webkit-appearance: none;\n  margin: 0;\n}\n.lb-num-field-unit {\n  color: var(--lb-muted);\n  font-size: 12px;\n  user-select: none;\n  flex-shrink: 0;\n}\n/* \u5E26\u5F00\u5173\u7684\u6570\u503C\u884C\u53F3\u4FA7\u7EC4\u5408\uFF1A\u6570\u503C\u6846\u4E0E Toggle \u7D27\u51D1\u5E76\u6392 */\n.lb-toggle-num {\n  display: inline-flex;\n  align-items: center;\n  gap: 10px;\n  flex-shrink: 0;\n}\n/* \u65B9\u6848 F\uFF1A\u7EC6\u8F68\u6ED1\u5757\u8BBE\u7F6E\u9879\uFF08\u6807\u9898/\u8BFB\u6570/\u5F00\u5173\u5728\u9876\u884C\uFF0C\u7EC6\u8F68\u6ED1\u5757\u5728\u4E0B\u884C\uFF0C\u5E26\u8FDB\u5EA6\u586B\u5145\uFF09 */\n.lb-slider-cell {\n  display: flex;\n  flex-direction: column;\n  gap: 10px;\n  padding: 13px 16px;\n}\n.lb-slider-head {\n  display: flex;\n  align-items: center;\n  justify-content: space-between;\n  gap: 12px;\n}\n.lb-slider-right {\n  display: inline-flex;\n  align-items: center;\n  gap: 10px;\n  flex-shrink: 0;\n}\n.lb-slider-value {\n  font-size: 13px;\n  font-weight: 600;\n  font-variant-numeric: tabular-nums;\n  color: var(--lb-accent);\n  white-space: nowrap;\n}\n.lb-slider-value-off {\n  color: var(--lb-muted);\n  font-weight: 500;\n}\n.lb-slider-track-row {\n  display: flex;\n  align-items: center;\n  gap: 10px;\n}\n.lb-slider-bound {\n  font-size: 11px;\n  color: var(--lb-subtle);\n  font-variant-numeric: tabular-nums;\n  white-space: nowrap;\n  flex-shrink: 0;\n}\n.lb-settings input[type="range"].lb-range {\n  -webkit-appearance: none;\n  appearance: none;\n  flex: 1 1 auto;\n  min-width: 0;\n  width: 100%;\n  min-height: 0;\n  height: 4px;\n  padding: 0;\n  border: none;\n  border-radius: 999px;\n  background: linear-gradient(\n    to right,\n    var(--lb-accent) var(--lb-slider-pct, 0%),\n    color-mix(in srgb, var(--lb-fg) 14%, transparent) var(--lb-slider-pct, 0%)\n  );\n  outline: none;\n  cursor: pointer;\n}\n.lb-settings input[type="range"].lb-range:focus {\n  border: none;\n  box-shadow: none;\n  background: linear-gradient(\n    to right,\n    var(--lb-accent) var(--lb-slider-pct, 0%),\n    color-mix(in srgb, var(--lb-fg) 14%, transparent) var(--lb-slider-pct, 0%)\n  );\n}\n.lb-settings input[type="range"].lb-range::-webkit-slider-thumb {\n  -webkit-appearance: none;\n  appearance: none;\n  width: 16px;\n  height: 16px;\n  border-radius: 50%;\n  background: var(--lb-card);\n  border: 2px solid var(--lb-accent);\n  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.24);\n  cursor: pointer;\n  transition: transform 0.14s ease, box-shadow 0.14s ease;\n}\n.lb-settings input[type="range"].lb-range::-webkit-slider-thumb:hover {\n  transform: scale(1.1);\n}\n.lb-settings input[type="range"].lb-range:focus-visible::-webkit-slider-thumb {\n  box-shadow: 0 0 0 3px var(--lb-focus-ring), 0 1px 3px rgba(15, 23, 42, 0.24);\n}\n.lb-settings input[type="range"].lb-range::-moz-range-thumb {\n  width: 16px;\n  height: 16px;\n  border-radius: 50%;\n  background: var(--lb-card);\n  border: 2px solid var(--lb-accent);\n  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.24);\n  cursor: pointer;\n  transition: transform 0.14s ease, box-shadow 0.14s ease;\n}\n/* \u8DEF\u5F84/\u6A21\u677F\u8F93\u5165\uFF1A\u8DB3\u591F\u5BBD\u5EA6\uFF0C\u7A84\u5C4F\u4F18\u96C5\u6298\u884C */\n.lb-input-path {\n  width: 100%;\n  min-width: 260px;\n  max-width: 360px;\n  text-overflow: ellipsis;\n}\n/* \u8DEF\u5F84\u8F93\u5165 + \u53F3\u4FA7\u52A8\u4F5C\u6309\u94AE\u7684\u7EC4\u5408\u5BB9\u5668 */\n.lb-input-with-action {\n  display: flex;\n  align-items: center;\n  gap: 8px;\n  width: 100%;\n}\n.lb-input-with-action .lb-input-path {\n  flex: 1 1 200px;\n  min-width: 0;\n}\n/* \u6253\u5F00\u76EE\u5F55\u6309\u94AE\uFF1A\u6C38\u8FDC\u5355\u884C\u3001\u4E0E\u5DE6\u4FA7\u8F93\u5165\u6846\u7B49\u9AD8 */\n.lb-btn-with-icon {\n  display: inline-flex;\n  align-items: center;\n  justify-content: center;\n  gap: 5px;\n  flex-shrink: 0;\n  height: 32px;\n  padding: 0 12px;\n  white-space: nowrap;\n}\n.lb-btn-with-icon svg {\n  flex-shrink: 0;\n}\n.lb-unit {\n  color: var(--lb-muted);\n  font-size: 12px;\n  flex-shrink: 0;\n}\n.lb-path-note {\n  font-family: var(--lb-font);\n}\n\n/* iOS \u98CE\u683C Toggle\uFF1A\u5F00\u542F\u5E73\u6ED1\u53D8\u7EFF\uFF0C\u767D\u8272\u5706\u94AE\u5E26\u8F7B\u5FAE\u6295\u5F71 */\n.lb-switch {\n  position: relative;\n  display: inline-flex;\n  align-items: center;\n  flex: none;\n  cursor: pointer;\n}\n.lb-switch input[type="checkbox"] {\n  position: absolute;\n  opacity: 0;\n  width: 44px;\n  height: 26px;\n  margin: 0;\n  cursor: pointer;\n}\n.lb-switch-track {\n  position: relative;\n  width: 44px;\n  height: 26px;\n  border-radius: 999px;\n  background: color-mix(in srgb, var(--lb-fg) 16%, transparent);\n  transition: background-color 0.22s ease, box-shadow 0.22s ease;\n}\n.lb-switch-track::after {\n  content: "";\n  position: absolute;\n  left: 2px;\n  top: 2px;\n  width: 22px;\n  height: 22px;\n  border-radius: 50%;\n  background: #ffffff;\n  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.28), 0 0 0 0.5px rgba(15, 23, 42, 0.06);\n  transition: transform 0.22s cubic-bezier(0.22, 1, 0.36, 1);\n}\n.lb-switch input[type="checkbox"]:checked + .lb-switch-track {\n  background: var(--lb-ok);\n}\n.lb-switch input[type="checkbox"]:checked + .lb-switch-track::after {\n  transform: translateX(18px);\n}\n.lb-switch input[type="checkbox"]:focus-visible + .lb-switch-track {\n  box-shadow: 0 0 0 3px var(--lb-focus-ring);\n}\n\n/* ==========================================================================\n   \u63D0\u793A\u6761\u3001\u9875\u811A\u4E0E\u5185\u8054\u4EE3\u7801\n   ========================================================================== */\n.lb-banner {\n  margin: 0;\n  padding: 10px 14px;\n  border-radius: 11px;\n  border: 1px solid var(--lb-border);\n  background: var(--lb-card);\n  color: var(--lb-muted);\n  font-size: 11.5px;\n  line-height: 1.6;\n  display: flex;\n  align-items: flex-start;\n  gap: 8px;\n  animation: lb-banner-in 0.22s cubic-bezier(0.22, 1, 0.36, 1);\n}\n.lb-banner-text {\n  flex: 1 1 auto;\n  min-width: 0;\n}\n@keyframes lb-banner-in {\n  from { opacity: 0; transform: translateY(-6px); }\n  to { opacity: 1; transform: translateY(0); }\n}\n/* \u6210\u529F\u63D0\u793A 3.2s \u540E\u5E73\u6ED1\u6DE1\u51FA\u6536\u8D77\uFF08\u9519\u8BEF\u63D0\u793A\u4E0D\u81EA\u52A8\u6D88\u5931\uFF09 */\n.lb-header .lb-banner {\n  margin-top: 2px;\n  padding: 8px 12px;\n  overflow: hidden;\n}\n.lb-banner-ok {\n  border-color: color-mix(in srgb, var(--lb-ok) 30%, transparent);\n  background: color-mix(in srgb, var(--lb-ok) 10%, transparent);\n  color: var(--lb-ok);\n  animation: lb-banner-in 0.22s cubic-bezier(0.22, 1, 0.36, 1), lb-banner-out 0.3s ease 2.9s forwards;\n}\n@keyframes lb-banner-out {\n  from { opacity: 1; transform: translateY(0); max-height: 120px; }\n  to { opacity: 0; transform: translateY(-4px); max-height: 0; padding-top: 0; padding-bottom: 0; margin-top: -6px; }\n}\n.lb-banner-icon {\n  flex-shrink: 0;\n  margin-top: 1px;\n  display: inline-flex;\n}\n.lb-banner-danger {\n  border-color: var(--lb-danger-border);\n  background: var(--lb-danger-soft);\n  color: var(--lb-danger);\n}\n\n/* \u5237\u65B0\u6309\u94AE\u56FE\u6807\uFF1A\u8BF7\u6C42\u671F\u95F4\u5E73\u6ED1\u65CB\u8F6C\uFF0C\u81F3\u5C11\u8F6C\u6EE1\u4E00\u5708 */\n.lb-btn-ghost svg {\n  flex-shrink: 0;\n}\n.lb-spinning svg {\n  animation: lb-spin 0.48s cubic-bezier(0.22, 1, 0.36, 1) infinite;\n}\n@keyframes lb-spin {\n  from { transform: rotate(0deg); }\n  to { transform: rotate(360deg); }\n}\n\n/* \u5237\u65B0\u5B8C\u6210\u540E\u7684\u5185\u5BB9\u5FAE\u62AC\u6DE1\u5165\uFF0C\u6781\u8F7B\u76C8 */\n.lb-body-refresh {\n  animation: lb-refresh-fade 0.32s cubic-bezier(0.22, 1, 0.36, 1);\n}\n@keyframes lb-refresh-fade {\n  from { opacity: 0.78; transform: translateY(2px); }\n  to { opacity: 1; transform: translateY(0); }\n}\n\n.lb-body {\n  display: flex;\n  flex-direction: column;\n  gap: 22px;\n}\n\n.lb-footer {\n  margin: 0;\n  padding: 0 14px;\n  color: var(--lb-subtle);\n  font-size: 11.5px;\n  line-height: 1.6;\n  overflow-wrap: anywhere;\n}\n\n.lb-settings-muted {\n  margin: 0;\n  color: var(--lb-muted);\n  font-size: 12px;\n  line-height: 1.6;\n}\n.lb-inline-code {\n  display: inline-block;\n  padding: 1px 6px;\n  margin: 0 2px;\n  border-radius: 5px;\n  border: 1px solid var(--lb-border);\n  background: var(--lb-card-alt);\n  color: var(--lb-accent);\n  font-family: var(--lb-font);\n  font-size: 11px;\n  font-weight: 550;\n  overflow-wrap: anywhere;\n}\n\n/* \u7F16\u6392\u7AEF\u4E00\u952E\u63A5\u5165 */\n.lb-host-actions {\n  display: inline-flex;\n  align-items: center;\n  gap: 6px;\n  flex-wrap: wrap;\n}\n.lb-btn-accent-tiny {\n  color: var(--lb-accent);\n  border-color: color-mix(in srgb, var(--lb-accent) 40%, transparent);\n  background: color-mix(in srgb, var(--lb-accent) 12%, transparent);\n  font-weight: 600;\n}\n.lb-btn-accent-tiny:hover:not(:disabled) {\n  color: var(--lb-accent-contrast);\n  background: var(--lb-accent);\n  border-color: var(--lb-accent);\n}\n.lb-host-path {\n  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;\n  font-size: 11.5px;\n  word-break: break-all;\n}\n\n@media (max-width: 640px) {\n  .lb-header {\n    align-items: stretch;\n    flex-direction: column;\n  }\n  .lb-header-actions {\n    justify-content: flex-end;\n  }\n  .lb-cell {\n    align-items: flex-start;\n    flex-direction: column;\n    gap: 8px;\n  }\n  .lb-cell-text {\n    min-width: 0;\n  }\n  .lb-cell-control {\n    width: 100%;\n    justify-content: flex-end;\n  }\n  .lb-select-trigger {\n    min-width: 0;\n    width: 100%;\n  }\n  .lb-input-path {\n    min-width: 0;\n    max-width: 100%;\n  }\n  .lb-settings select {\n    max-width: 100%;\n  }\n}\n';
    document.head.append(style);
    return () => style.remove();
  }, "dsh-live-bridge: settings styles");
  ctx.slots.inject("settings.section.icon", () => ctx.slots.register({
    name: "settings.section.icon",
    id: "dsh-live-bridge",
    order: 72,
    label: () => "\u534F\u540C\u7F16\u6392"
  }, ({ size, active }) => /* @__PURE__ */ import_react4.default.createElement("span", { className: active ? "lb-nav-icon lb-nav-icon-active" : "lb-nav-icon" }, /* @__PURE__ */ import_react4.default.createElement(BridgeIcon, { size }))));
  ctx.slots.inject("settings.section", () => ctx.slots.register({
    name: "settings.section",
    id: "dsh-live-bridge",
    order: 72,
    label: () => "\u534F\u540C\u7F16\u6392"
  }, BridgeSettings));
}
return module.exports;}});
