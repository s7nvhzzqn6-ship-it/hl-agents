export interface ConversationView {
  start: number;
  end: number;
  lines: string[];
}

/**
 * 已提交输出的行缓冲。
 *
 * offset 表示“视口下方还有多少行”（0 表示贴底）。
 * 用户向上翻看时追加新行会把 offset 一起推高，视口内容保持不动；
 * 贴底时追加则自动跟随最新输出。
 */
export class Conversation {
  private lines: string[] = [];
  private offset = 0;

  get length(): number {
    return this.lines.length;
  }

  get scrolled(): number {
    return this.offset;
  }

  append(lines: string[]): void {
    if (lines.length === 0) return;
    this.lines.push(...lines);
    if (this.offset > 0) this.offset += lines.length;
  }

  reset(): void {
    this.lines = [];
    this.offset = 0;
  }

  view(height: number): ConversationView {
    const limit = Math.max(1, height);
    const maxOffset = Math.max(0, this.lines.length - limit);
    this.offset = Math.min(this.offset, maxOffset);
    const end = this.lines.length - this.offset;
    const start = Math.max(0, end - limit);
    return { start, end, lines: this.lines.slice(start, end) };
  }

  /** delta > 0 向底部滚动，delta < 0 向历史滚动 */
  scroll(delta: number, height: number): void {
    const limit = Math.max(1, height);
    const maxOffset = Math.max(0, this.lines.length - limit);
    this.offset = Math.max(0, Math.min(this.offset - delta, maxOffset));
  }

  scrollToTop(height: number): void {
    this.offset = Math.max(0, this.lines.length - Math.max(1, height));
  }

  scrollToBottom(): void {
    this.offset = 0;
  }

  /** 视口第 row 行对应的缓冲行号；顶部空白补位返回 null */
  indexAt(row: number, height: number): number | null {
    if (row < 0) return null;
    const view = this.view(height);
    const pad = Math.max(0, Math.max(1, height) - (view.end - view.start));
    const index = view.start + row - pad;
    return index >= view.start && index < view.end ? index : null;
  }
}
