/**
 * Bot 配置 Tab 注册表：把 8 个 Tab 从硬编码数组改为描述符表，
 * 支持按 Bot 的 ui.settingsTabs / ui.kind 动态过滤（商用级 Bot 差异化配置）。
 * 缺省（无 ui 描述符）显示全部 Tab，保证旧 Bot 行为不变。
 */
import type { BotUiDescriptor } from "@hl/contracts";

export interface BotSettingsTabDescriptor {
  key: string;
  label: string;
  /** 哪些 kind 可用；缺省全部 */
  kinds?: string[];
}

export const BOT_SETTINGS_TABS: readonly BotSettingsTabDescriptor[] = [
  { key: "general", label: "基本" },
  { key: "tools", label: "工具" },
  { key: "skills", label: "Skills" },
  { key: "mcp", label: "MCP" },
  { key: "connectors", label: "连接器" },
  { key: "codeAgent", label: "编码助手" },
  { key: "soul", label: "人格" },
  { key: "learning", label: "自学习" },
];

/** 按 ui 描述符过滤可见 Tab。settingsTabs 优先；否则按 kind 的 kinds 过滤。 */
export function visibleSettingsTabs(ui?: BotUiDescriptor): BotSettingsTabDescriptor[] {
  if (!ui) return [...BOT_SETTINGS_TABS];
  if (Array.isArray(ui.settingsTabs) && ui.settingsTabs.length) {
    const allowed = new Set(ui.settingsTabs);
    return BOT_SETTINGS_TABS.filter((tab) => allowed.has(tab.key));
  }
  if (ui.kind === "code-agent") {
    return BOT_SETTINGS_TABS.filter((tab) =>
      ["general", "tools", "codeAgent", "soul"].includes(tab.key),
    );
  }
  return [...BOT_SETTINGS_TABS];
}