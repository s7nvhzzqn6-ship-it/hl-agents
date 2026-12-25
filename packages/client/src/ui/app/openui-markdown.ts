import { createContext } from "react";

/**
 * OpenUI 流式标记与 Markdown 表格转换：纯函数/轻量 context。
 * 独立的 OpenUI 渲染器（@openuidev/react-lang + react-ui）体积很大，
 * 拆到 openui-showcase.tsx 里按需懒加载，首屏不再下载这几 MB 资源。
 */
export const OpenUIStreamingContext = createContext(false);

const TABLE_SEPARATOR = /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/;

function openuiString(value: string): string {
  return JSON.stringify(value);
}

function officialCell(value: string): string {
  if (value.startsWith("✅")) return `Tag(${openuiString(value.slice(1).trim() || "完成")}, null, "sm", "success")`;
  if (value.startsWith("⚠")) return `Tag(${openuiString(value.replace(/^⚠️?\s*/, "") || "注意")}, null, "sm", "warning")`;
  if (value.startsWith("❌")) return `Tag(${openuiString(value.slice(1).trim() || "失败")}, null, "sm", "danger")`;
  return openuiString(value);
}

/** 用官方聊天组件库生成 Card + CardHeader + Table 程序。 */
export function officialTableLang(title: string, description: string, columns: string[], rows: string[][]): string {
  const columnVars = columns.map((_, index) => `col${index}`);
  return [
    "root = Card([header, table])",
    `header = CardHeader(${openuiString(title)}, ${openuiString(description)})`,
    `table = Table([${columnVars.join(", ")}])`,
    ...columns.map(
      (column, index) =>
        `col${index} = Col(${openuiString(column)}, [${rows
          .map((row) => officialCell(row[index] ?? ""))
          .join(", ")}])`,
    ),
  ].join("\n");
}

function tableCells(line: string): string[] {
  return line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split(/(?<!\\)\|/)
    .map((cell) =>
      cell
        .replace(/\\\|/g, "|")
        .replace(/`([^`]+)`/g, "$1")
        .replace(/\*\*([^*]+)\*\*/g, "$1")
        .replace(/\*([^*]+)\*/g, "$1")
        .trim(),
    );
}

/** 把正文里的 GFM 表格自动转成 OpenUI DataTable；代码块内的表格原样保留。 */
export function markdownTablesToOpenUI(text: string): string {
  // 快速路径：正文里没有任何表格分隔行时直接原样返回，流式输出时避免每帧拆行扫描
  if (!text.includes("|")) return text;
  const lines = text.split("\n");
  const out: string[] = [];
  let inFence = false;
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence;
      out.push(line);
      index += 1;
      continue;
    }
    const separator = lines[index + 1] ?? "";
    if (
      !inFence &&
      line.includes("|") &&
      TABLE_SEPARATOR.test(separator) &&
      tableCells(line).length >= 2
    ) {
      const columns = tableCells(line);
      const rows: string[][] = [];
      let cursor = index + 2;
      while (cursor < lines.length && (lines[cursor] ?? "").trim().startsWith("|")) {
        const cells = tableCells(lines[cursor] ?? "");
        rows.push(columns.map((_, column) => cells[column] ?? ""));
        cursor += 1;
      }
      if (rows.length > 0) {
        out.push("```openui");
        out.push(
          officialTableLang(`${columns[0]}列表`, `共 ${rows.length} 条`, columns, rows),
        );
        out.push("```");
        index = cursor;
        continue;
      }
    }
    out.push(line);
    index += 1;
  }
  return out.join("\n");
}
