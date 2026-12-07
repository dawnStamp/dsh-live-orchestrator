import React from "react";
import { BridgeSettings } from "./SettingsSection.tsx";

declare const __BRIDGE_CSS__: string;

export const name = "dsh-live-orchestrator-client";
export const inject = ["slots"];

/** 左侧导航图标：一座「本机 ↔ DSH」的桥，线条风格与 DSH 原生设置图标一致。 */
const BridgeIcon = ({ size = 20 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d="M3 17V9a9 9 0 0 1 18 0v8" />
    <path d="M3 13h18" />
    <path d="M7 17v-4M12 17v-4M17 17v-4" />
  </svg>
);

/** 设置页独占一个分区：样式随插件生命周期挂载/移除，不污染宿主。 */
export function apply(ctx: any) {
  ctx.effect(() => {
    const style = document.createElement("style");
    style.dataset.plugin = "dsh-live-bridge";
    style.textContent = __BRIDGE_CSS__;
    document.head.append(style);
    return () => style.remove();
  }, "dsh-live-bridge: settings styles");
  ctx.slots.inject("settings.section.icon", () => ctx.slots.register({
    name: "settings.section.icon",
    id: "dsh-live-bridge",
    order: 72,
    label: () => "协同编排",
  }, ({ size, active }: { size: number; active: boolean }) => <span className={active ? "lb-nav-icon lb-nav-icon-active" : "lb-nav-icon"}><BridgeIcon size={size} /></span>));
  ctx.slots.inject("settings.section", () => ctx.slots.register({
    name: "settings.section",
    id: "dsh-live-bridge",
    order: 72,
    label: () => "协同编排",
  }, BridgeSettings));
}
