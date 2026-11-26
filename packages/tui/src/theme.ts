const ANSI_PATTERN = /\x1b\[[0-9;]*m/g;

export const colorEnabled =
  Boolean(process.stdout.isTTY) &&
  process.env.NO_COLOR === undefined &&
  process.env.TERM !== "dumb";

function paint(open: string, text: string): string {
  if (!colorEnabled || !text) return text;
  return `\x1b[${open}m${text}\x1b[0m`;
}

export const ui = {
  bold: (text: string) => paint("1", text),
  dim: (text: string) => paint("2", text),
  italic: (text: string) => paint("3", text),
  brand: (text: string) => paint("38;5;45", text),
  accent: (text: string) => paint("38;5;39", text),
  ok: (text: string) => paint("38;5;42", text),
  warn: (text: string) => paint("38;5;214", text),
  err: (text: string) => paint("38;5;203", text),
  tool: (text: string) => paint("38;5;147", text),
  code: (text: string) => paint("38;5;180", text),
  kw: (text: string) => paint("38;5;204", text),
  str: (text: string) => paint("38;5;114", text),
  num: (text: string) => paint("38;5;180", text),
  com: (text: string) => paint("38;5;242", text),
  fn: (text: string) => paint("38;5;117", text),
  type: (text: string) => paint("38;5;111", text),
  op: (text: string) => paint("38;5;245", text),
  muted: (text: string) => paint("38;5;245", text),
  fence: (text: string) => paint("38;5;240", text),
  select: (text: string) => paint("48;5;237", text),
};

const ASCII = process.env.HL_ASCII === "1";

export const sym = ASCII
  ? {
      brand: "*",
      tool: "o",
      ok: "+",
      fail: "x",
      bullet: "-",
      bar: "|",
      top: "+",
      bottom: "+",
      checked: "[x]",
      unchecked: "[ ]",
      cancelled: "!",
      heading: "#",
      input: ">",
      pointer: ">",
    }
  : {
      brand: "◆",
      tool: "⏺",
      ok: "✓",
      fail: "✗",
      bullet: "•",
      bar: "│",
      top: "┌",
      bottom: "└",
      checked: "☑",
      unchecked: "☐",
      cancelled: "⊘",
      heading: "▌",
      input: ">",
      pointer: "❯",
    };

export const ruleChar = ASCII ? "-" : "─";

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, "");
}

export function charWidth(codePoint: number): number {
  if (
    codePoint === 0x2329 ||
    codePoint === 0x232a ||
    (codePoint >= 0x1100 && codePoint <= 0x115f) ||
    (codePoint >= 0x2e80 && codePoint <= 0xa4cf) ||
    (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
    (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
    (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
    (codePoint >= 0xff00 && codePoint <= 0xff60) ||
    (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
    (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
    (codePoint >= 0x1f900 && codePoint <= 0x1f9ff) ||
    (codePoint >= 0x20000 && codePoint <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

export function visibleWidth(text: string): number {
  let width = 0;
  for (const char of stripAnsi(text)) {
    width += charWidth(char.codePointAt(0) ?? 0);
  }
  return width;
}

const ANSI_SEQUENCE = /^\x1b\[[0-9;]*m/;

export function truncateAnsi(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(text) <= maxWidth) return text;
  let out = "";
  let width = 0;
  let index = 0;
  while (index < text.length) {
    if (text.charCodeAt(index) === 27) {
      const match = ANSI_SEQUENCE.exec(text.slice(index));
      if (match) {
        out += match[0];
        index += match[0].length;
        continue;
      }
    }
    const codePoint = text.codePointAt(index) ?? 0;
    const char = String.fromCodePoint(codePoint);
    const charWidthValue = charWidth(codePoint);
    if (width + charWidthValue > maxWidth - 1) break;
    out += char;
    width += charWidthValue;
    index += char.length;
  }
  return out + "…\x1b[0m";
}

export function padVisible(text: string, maxWidth: number): string {
  const gap = maxWidth - visibleWidth(text);
  return gap > 0 ? text + " ".repeat(gap) : text;
}

export function truncateVisible(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(text) <= maxWidth) return text;
  let out = "";
  let width = 0;
  for (const char of text) {
    const next = charWidth(char.codePointAt(0) ?? 0);
    if (width + next > maxWidth - 1) break;
    out += char;
    width += next;
  }
  return `${out}…`;
}

export function terminalColumns(): number {
  const columns = process.stdout.columns;
  return columns && columns >= 20 ? columns : 80;
}
