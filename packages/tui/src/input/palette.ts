export interface CommandSuggestion {
  name: string;
  description: string;
}

export interface PaletteWindow {
  start: number;
  end: number;
}

/** 输入是单个以 / 开头的词时，按命令名前缀过滤 */
export function filterCommands(
  commands: readonly CommandSuggestion[],
  text: string,
): CommandSuggestion[] {
  if (!text.startsWith("/") || /\s/.test(text)) return [];
  return commands.filter((command) => command.name.startsWith(text));
}

/** 让选中项始终在可见窗口内，窗口从顶部开始滚动 */
export function paletteWindow(
  index: number,
  total: number,
  maxRows: number,
): PaletteWindow {
  if (total <= 0) return { start: 0, end: 0 };
  const rows = Math.max(1, Math.min(maxRows, total));
  const selected = Math.max(0, Math.min(index, total - 1));
  const start = Math.max(0, Math.min(selected - Math.floor(rows / 2), total - rows));
  return { start, end: start + rows };
}
