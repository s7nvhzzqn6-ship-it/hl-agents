import os from "node:os";
import path from "node:path";
import type { TerminalInfo } from "../types.ts";
import { sym, terminalColumns, truncateVisible, ui } from "../theme.ts";

export function shortenPath(target: string): string {
  const home = os.homedir();
  if (target === home) return "~";
  if (target.startsWith(`${home}${path.sep}`)) {
    return `~${target.slice(home.length)}`;
  }
  return target;
}

export function renderBanner(info: TerminalInfo): string {
  const width = Math.max(20, terminalColumns() - 14);
  const rows: [string, string][] = [
    ["model", info.model],
    ["workspace", shortenPath(info.workspace)],
    [
      "tools",
      info.tools.map((tool) => tool.name).join(" · ") + (info.bashEnabled ? "" : "  (bash off)"),
    ],
  ];
  if (info.configPath) rows.push(["config", shortenPath(info.configPath)]);

  const lines = [
    "",
    `  ${ui.brand(`${sym.brand} hl`)} ${ui.dim("— personal assistant harness")}`,
    "",
  ];
  for (const [key, value] of rows) {
    lines.push(`  ${ui.dim(key.padEnd(9))}  ${truncateVisible(value, width)}`);
  }
  lines.push("");
  lines.push(`  ${ui.dim("/ 查看命令 · Tab 补全 · Ctrl+C 中断 · Ctrl+D 退出")}`);
  return lines.join("\n");
}
