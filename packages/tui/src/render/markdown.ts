import { sym, truncateVisible, ui, visibleWidth } from "../theme.ts";
import { createHighlighter } from "./highlight.ts";

type Tone = "bold" | "dim" | "italic" | "code" | "accent" | "link";

interface Span {
  text: string;
  tone?: Tone;
}

interface Token {
  text: string;
  tone?: Tone;
  space: boolean;
}

const TONE: Record<Tone, (text: string) => string> = {
  bold: ui.bold,
  dim: ui.dim,
  italic: ui.italic,
  code: ui.code,
  accent: ui.accent,
  link: ui.dim,
};

const INLINE = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\n]+\))/g;

function inlineSpans(line: string): Span[] {
  const spans: Span[] = [];
  let last = 0;
  for (const match of line.matchAll(INLINE)) {
    const index = match.index ?? 0;
    if (index > last) spans.push({ text: line.slice(last, index) });
    const token = match[0];

    if (token.startsWith("**")) {
      spans.push({ text: token.slice(2, -2), tone: "bold" });
    } else if (token.startsWith("`")) {
      spans.push({ text: token.slice(1, -1), tone: "code" });
    } else if (token.startsWith("[")) {
      const link = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(token);
      spans.push({ text: link?.[1] ?? token, tone: "bold" });
      if (link?.[2]) spans.push({ text: ` (${link[2]})`, tone: "link" });
    } else {
      spans.push({ text: token.slice(1, -1), tone: "italic" });
    }
    last = index + token.length;
  }
  if (last < line.length) spans.push({ text: line.slice(last) });
  return spans;
}

function isWide(char: string): boolean {
  const point = char.codePointAt(0) ?? 0;
  return point >= 0x1100;
}

function tokenize(spans: Span[]): Token[] {
  const tokens: Token[] = [];
  for (const span of spans) {
    let buffer = "";
    const flush = (): void => {
      if (!buffer) return;
      tokens.push({ text: buffer, tone: span.tone, space: false });
      buffer = "";
    };
    for (const char of span.text) {
      if (char === " " || char === "\t") {
        flush();
        tokens.push({ text: " ", space: true });
      } else if (isWide(char)) {
        flush();
        tokens.push({ text: char, tone: span.tone, space: false });
      } else {
        buffer += char;
      }
    }
    flush();
  }
  return tokens;
}

function hardSplit(token: Token, width: number): Token[] {
  if (visibleWidth(token.text) <= width) return [token];
  const chunks: Token[] = [];
  let buffer = "";
  let used = 0;
  for (const char of token.text) {
    const charWidthValue = visibleWidth(char);
    if (used + charWidthValue > width && buffer) {
      chunks.push({ ...token, text: buffer });
      buffer = "";
      used = 0;
    }
    buffer += char;
    used += charWidthValue;
  }
  if (buffer) chunks.push({ ...token, text: buffer });
  return chunks;
}

function wrapSpans(spans: Span[], width: number): Span[][] {
  const limit = Math.max(4, width);
  const lines: Span[][] = [];
  let line: Span[] = [];
  let length = 0;
  let pendingSpace = false;

  for (const raw of tokenize(spans)) {
    if (raw.space) {
      pendingSpace = line.length > 0;
      continue;
    }
    for (const token of hardSplit(raw, limit)) {
      const tokenWidth = visibleWidth(token.text);
      const extra = (pendingSpace ? 1 : 0) + tokenWidth;
      if (line.length > 0 && length + extra > limit) {
        lines.push(line);
        line = [];
        length = 0;
        pendingSpace = false;
      }
      if (pendingSpace) {
        line.push({ text: " " });
        length += 1;
        pendingSpace = false;
      }
      line.push({ text: token.text, tone: token.tone });
      length += tokenWidth;
    }
  }
  if (line.length > 0) lines.push(line);
  return lines;
}

function renderLine(spans: Span[]): string {
  return spans
    .map((span) => (span.tone ? TONE[span.tone](span.text) : span.text))
    .join("");
}

export interface FoldedBlock {
  lang: string;
  content: string;
  hiddenLines: number;
  totalLines: number;
}

export type FoldHandler = (block: FoldedBlock) => number | null;

export class MarkdownStream {
  private buffer = "";
  private inFence = false;
  private lastBlank = false;
  private wroteAnything = false;
  private codeLang = "";
  private codeLines: string[] = [];
  private codeShown = 0;
  private codeHidden = 0;
  private highlighter: ((line: string) => string) | null = null;
  private readonly foldAfter: number;

  private readonly emit: (line: string) => void;
  private readonly columns: () => number;
  private readonly onFold: FoldHandler | undefined;

  constructor(
    emit: (line: string) => void,
    columns: () => number = () => process.stdout.columns ?? 80,
    onFold?: FoldHandler,
    foldAfter = 10,
  ) {
    this.emit = emit;
    this.columns = columns;
    this.onFold = onFold;
    this.foldAfter = foldAfter;
  }

  write(delta: string): void {
    this.buffer += delta;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index).replace(/\r$/, "");
      this.buffer = this.buffer.slice(index + 1);
      this.render(line);
      index = this.buffer.indexOf("\n");
    }
  }

  flushLine(): void {
    if (!this.buffer) return;
    const line = this.buffer.replace(/\r$/, "");
    this.buffer = "";
    this.render(line);
  }

  end(): void {
    this.flushLine();
    this.closeFence();
  }

  private render(raw: string): void {
    const fence = /^\s*```\s*([\w+-]*)\s*$/.exec(raw);
    if (fence) {
      if (this.inFence) {
        this.closeFence();
      } else {
        this.inFence = true;
        this.lastBlank = false;
        this.codeLang = fence[1] ?? "";
        this.codeLines = [];
        this.codeShown = 0;
        this.codeHidden = 0;
        this.highlighter = createHighlighter(this.codeLang);
        this.emit(ui.fence(`${sym.top}─ ${this.codeLang || "code"}`));
      }
      return;
    }

    if (this.inFence) {
      this.lastBlank = false;
      this.codeLines.push(raw);
      if (this.codeShown < this.foldAfter) {
        this.codeShown += 1;
        const clipped = truncateVisible(raw, Math.max(4, this.columns() - 6));
        const rendered = this.highlighter ? this.highlighter(clipped) : ui.code(clipped);
        this.emit(ui.dim(`${sym.bar} `) + rendered);
      } else {
        this.codeHidden += 1;
      }
      return;
    }

    if (!raw.trim()) {
      if (this.lastBlank || !this.wroteAnything) return;
      this.lastBlank = true;
      this.emit("");
      return;
    }
    this.lastBlank = false;
    this.wroteAnything = true;

    if (/^(-{3,}|\*{3,}|_{3,})$/.test(raw.trim())) {
      this.emit(ui.fence("─".repeat(Math.min(Math.max(8, this.columns() - 6), 48))));
      return;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(raw);
    if (heading) {
      const text = truncateVisible(heading[2] ?? "", Math.max(10, this.columns() - 4));
      this.emit(ui.accent(sym.heading) + " " + ui.bold(ui.accent(text)));
      return;
    }

    const blockquote = /^\s*>\s?(.*)$/.exec(raw);
    if (blockquote) {
      this.wrap([{ text: blockquote[1] ?? "" }], `${sym.bar} `, ui.dim);
      return;
    }

    const task = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/.exec(raw);
    if (task) {
      const checked = (task[2] ?? "").toLowerCase() === "x";
      const mark = checked ? sym.checked : sym.unchecked;
      const indent = " ".repeat((task[1] ?? "").length);
      this.wrap(inlineSpans(task[3] ?? ""), `${indent}${mark} `, checked ? ui.ok : ui.muted);
      return;
    }

    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(raw);
    if (bullet) {
      const indent = " ".repeat((bullet[1] ?? "").length);
      this.wrap(inlineSpans(bullet[2] ?? ""), `${indent}${sym.bullet} `, ui.muted);
      return;
    }

    const ordered = /^(\s*)(\d+[.)])\s+(.*)$/.exec(raw);
    if (ordered) {
      const indent = " ".repeat((ordered[1] ?? "").length);
      this.wrap(inlineSpans(ordered[3] ?? ""), `${indent}${ordered[2]} `, ui.muted);
      return;
    }

    this.wrap(inlineSpans(raw), "", undefined);
  }

  private closeFence(): void {
    if (!this.inFence) return;
    this.inFence = false;

    if (this.codeHidden > 0) {
      const id = this.onFold?.({
        lang: this.codeLang,
        content: this.codeLines.join("\n"),
        hiddenLines: this.codeHidden,
        totalLines: this.codeLines.length,
      });
      const hint =
        id === null || id === undefined
          ? `… +${this.codeHidden} lines`
          : `… +${this.codeHidden} lines · /expand ${id}`;
      this.emit(ui.fence(`${sym.bar} `) + ui.dim(hint));
    }

    this.emit(ui.fence(`${sym.bottom}─`));
    this.codeLang = "";
    this.codeLines = [];
    this.codeShown = 0;
    this.codeHidden = 0;
    this.highlighter = null;
  }

  private wrap(spans: Span[], prefix: string, prefixTone?: (text: string) => string): void {
    const prefixWidth = visibleWidth(prefix);
    const width = Math.max(10, this.columns() - 2 - prefixWidth);
    const lines = wrapSpans(spans, width);
    lines.forEach((line, index) => {
      const lead = index === 0 ? (prefixTone ? prefixTone(prefix) : prefix) : " ".repeat(prefixWidth);
      this.emit(lead + renderLine(line));
    });
  }
}
