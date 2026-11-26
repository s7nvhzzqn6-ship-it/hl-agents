import { terminalColumns, truncateAnsi, ui } from "../theme.ts";
import { Conversation } from "./viewport.ts";

export interface ComposerFrame {
  lines: string[];
  /** 在 lines 中的 0 基行号 */
  cursorRow: number;
  /** 1 基终端列 */
  cursorCol: number;
}

function terminalRows(): number {
  const rows = process.stdout.rows;
  return rows && rows >= 6 ? rows : 24;
}

/**
 * 全屏自绘主界面：会话滚动区 + 状态行 + 输入区，全部由行缓冲重绘。
 *
 * 与终端原生 scrollback 不同，滚轮、PgUp/PgDn、点击命中和 resize 都由这里处理：
 * 输出不再直接写 stdout，而是进 Conversation；每次变化只重画发生变化的行。
 * 界面运行在 alternate screen，退出时恢复启动前的终端内容。
 */
export class Screen {
  private readonly conversation = new Conversation();
  private readonly output = process.stdout;
  private composerSource: (() => ComposerFrame | null) | null = null;
  private rows = terminalRows();
  private columns = terminalColumns();
  private status: string | null = null;
  private overlay: string[] | null = null;
  private overlayOffset = 0;
  private painted: string[] = [];
  private started = false;

  constructor() {
    this.output.on("resize", this.handleResize);
  }

  get width(): number {
    return this.columns;
  }

  get height(): number {
    return this.rows;
  }

  enter(): void {
    if (this.started) return;
    this.started = true;
    this.output.write("\x1b[?1049h\x1b[H\x1b[?25l");
    this.painted = [];
    this.render();
  }

  dispose(): void {
    if (!this.started) return;
    this.started = false;
    this.output.off("resize", this.handleResize);
    this.output.write("\x1b[?25h\x1b[?1049l");
  }

  setComposerSource(source: () => ComposerFrame | null): void {
    this.composerSource = source;
  }

  /** 追加一段文本（按 \n 切行；末尾换行不产生额外空行） */
  append(text: string): void {
    const lines = text.split("\n");
    if (lines[lines.length - 1] === "") lines.pop();
    if (lines.length === 0) return;
    this.conversation.append(lines);
    this.render();
  }

  appendLines(lines: string[]): void {
    if (lines.length === 0) return;
    this.conversation.append(lines);
    this.render();
  }

  lineCount(): number {
    return this.conversation.length;
  }

  clear(): void {
    this.conversation.reset();
    this.render();
  }

  scroll(delta: number): void {
    this.conversation.scroll(delta, this.layout().conversationHeight);
    this.render();
  }

  page(direction: 1 | -1): void {
    const height = this.layout().conversationHeight;
    this.conversation.scroll(direction * Math.max(1, height - 1), height);
    this.render();
  }

  scrollToTop(): void {
    this.conversation.scrollToTop(this.layout().conversationHeight);
    this.render();
  }

  scrollToBottom(): void {
    this.conversation.scrollToBottom();
    this.render();
  }

  /** 强制整屏重绘（Ctrl+L 或终端内容被外部打乱时） */
  repaint(): void {
    this.painted = [];
    this.render();
  }

  setStatus(text: string | null): void {
    if (this.status === text) return;
    this.status = text;
    this.render();
  }

  openOverlay(lines: string[]): void {
    if (lines.length === 0) return;
    this.overlay = lines;
    this.overlayOffset = 0;
    this.render();
  }

  closeOverlay(): void {
    if (!this.overlay) return;
    this.overlay = null;
    this.overlayOffset = 0;
    this.render();
  }

  overlayActive(): boolean {
    return this.overlay !== null;
  }

  overlayScroll(delta: number): void {
    if (!this.overlay) return;
    this.overlayOffset += delta;
    this.render();
  }

  overlayPage(direction: 1 | -1): void {
    if (!this.overlay) return;
    this.overlayOffset += direction * Math.max(1, this.rows - 2);
    this.render();
  }

  /** 屏幕绝对行（0 基）对应的会话缓冲行号 */
  bufferRowAt(screenRow: number): number | null {
    if (this.overlay) return null;
    const layout = this.layout();
    if (screenRow < 0 || screenRow >= layout.conversationHeight) return null;
    return this.conversation.indexAt(screenRow, layout.conversationHeight);
  }

  render(): void {
    if (!this.started) return;
    const layout = this.layout();
    let target: string[];
    let cursor: { row: number; col: number } | null = null;

    if (this.overlay) {
      target = this.buildOverlay();
    } else {
      const view = this.conversation.view(layout.conversationHeight);
      target = [];
      for (let index = view.lines.length; index < layout.conversationHeight; index += 1) {
        target.push("");
      }
      target.push(...view.lines);
      target.push(this.statusLine());
      if (layout.composer) {
        target.push(...layout.composer.lines);
        cursor = {
          row: layout.composerTop + layout.composer.cursorRow,
          col: layout.composer.cursorCol,
        };
      }
    }

    this.paint(target, cursor);
  }

  private layout(): {
    conversationHeight: number;
    composer: ComposerFrame | null;
    composerTop: number;
  } {
    const composer = this.composerSource?.() ?? null;
    const composerHeight = composer?.lines.length ?? 0;
    const conversationHeight = Math.max(1, this.rows - composerHeight - 1);
    return { conversationHeight, composer, composerTop: conversationHeight + 1 };
  }

  private statusLine(): string {
    const parts: string[] = [];
    if (this.status) parts.push(this.status);
    const offset = this.conversation.scrolled;
    if (offset > 0) {
      parts.push(`↓ ${offset} ${offset === 1 ? "line" : "lines"} below`);
      if (!this.status) parts.push("PgDn/滚轮向下 · Ctrl+End 回底");
    }
    if (parts.length === 0) return "";
    return "  " + ui.dim(truncateAnsi(parts.join("   "), Math.max(1, this.columns - 2)));
  }

  private buildOverlay(): string[] {
    const all = this.overlay ?? [];
    const header = all[0] ?? "";
    const body = all.slice(1);
    const page = Math.max(1, this.rows - 2);
    this.overlayOffset = Math.max(0, Math.min(this.overlayOffset, Math.max(0, body.length - page)));
    const view = body.slice(this.overlayOffset, this.overlayOffset + page);
    const lines = [header, ...view];
    while (lines.length < this.rows - 1) lines.push("");
    const first = body.length === 0 ? 0 : this.overlayOffset + 1;
    const last = Math.min(this.overlayOffset + page, body.length);
    const percent = body.length === 0 ? 100 : Math.round((last / body.length) * 100);
    const hint = ` ${first}-${last} / ${body.length} · ${percent}% · 滚轮/↑↓ 滚动 · q/点击 关闭`;
    lines.push(ui.dim(truncateAnsi(hint, this.columns)));
    return lines;
  }

  private paint(target: string[], cursor: { row: number; col: number } | null): void {
    const next: string[] = [];
    for (let index = 0; index < this.rows; index += 1) {
      next.push(truncateAnsi(target[index] ?? "", this.columns));
    }

    let out = "";
    const full = this.painted.length !== this.rows;
    if (full) out += "\x1b[2J";
    for (let index = 0; index < this.rows; index += 1) {
      if (!full && next[index] === this.painted[index]) continue;
      out += `\x1b[${index + 1};1H\x1b[2K${next[index]}`;
    }
    if (cursor) {
      const row = Math.min(this.rows, Math.max(1, cursor.row + 1));
      const col = Math.min(this.columns, Math.max(1, cursor.col));
      out += `\x1b[${row};${col}H\x1b[?25h`;
    } else {
      out += "\x1b[?25l";
    }

    this.painted = next;
    if (out) this.output.write(out);
  }

  private readonly handleResize = (): void => {
    this.rows = terminalRows();
    this.columns = terminalColumns();
    this.painted = [];
    this.render();
  };
}
