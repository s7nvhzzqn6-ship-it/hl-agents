import { ruleChar, sym, terminalColumns, truncateVisible, ui, visibleWidth } from "../theme.ts";
import { layoutInput } from "./layout.ts";

export interface PanelContent {
  key: string;
  lines: string[];
}

export interface InputBoxOptions {
  completer: (line: string) => string[];
  onExpand: () => PanelContent | null;
  onMouse?: (x: number, y: number, liveTop: number) => PanelContent | null;
  onInterrupt: () => void;
  onFreeze?: (lines: number) => void;
}

const MOUSE_PATTERN = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
const DSR_PATTERN = /^\x1b\[(\d+);(\d+)R/;

export class InputBox {
  private readonly options: InputBoxOptions;
  private chars: string[] = [];
  private cursor = 0;
  private active = false;
  private resolveLine: ((value: string | null) => void) | null = null;
  private pending = "";
  private lastHeight = 0;
  private cursorRow = 1;
  private cursorCol = 5;
  private history: string[] = [];
  private historyIndex = -1;
  private draft = "";
  private completionHint = "";
  private notice = "";
  private lastCtrlC = 0;
  private screenCursorRow = -1;
  private panelLines: string[] = [];
  private panelKey = "";
  private panelFooterRow = -1;
  private mouseOn = false;

  constructor(options: InputBoxOptions) {
    this.options = options;
    if (!process.stdin.isTTY) {
      throw new Error("InputBox requires a TTY");
    }
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", this.handleData);
    process.stdout.on("resize", this.handleResize);
    process.stdout.write("\x1b[?2004h");
    this.setMouse(true);
  }

  readLine(): Promise<string | null> {
    this.chars = [];
    this.cursor = 0;
    this.historyIndex = -1;
    this.draft = "";
    this.completionHint = "";
    this.notice = "";
    this.panelLines = [];
    this.panelKey = "";
    this.panelFooterRow = -1;
    this.active = true;
    this.render();
    return new Promise<string | null>((resolve) => {
      this.resolveLine = resolve;
    });
  }

  setMouse(enabled: boolean): void {
    this.mouseOn = enabled;
    process.stdout.write(enabled ? "\x1b[?1000h\x1b[?1006h" : "\x1b[?1006l\x1b[?1000l");
    if (this.active) this.render();
  }

  isMouseEnabled(): boolean {
    return this.mouseOn;
  }

  liveTopRow(): number {
    if (!this.active || this.lastHeight === 0) return 0;
    if (this.screenCursorRow >= 0) {
      return Math.max(0, this.screenCursorRow - this.cursorRow);
    }
    const rows = process.stdout.rows ?? 24;
    return Math.max(0, rows - this.lastHeight);
  }

  dispose(): void {
    if (this.active) this.clear();
    this.active = false;
    this.mouseOn = false;
    process.stdout.write("\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[?2004l");
    process.stdin.off("data", this.handleData);
    process.stdout.off("resize", this.handleResize);
    try {
      process.stdin.setRawMode(false);
    } catch {
      // already restored
    }
    process.stdin.pause();
    (process.stdin as NodeJS.ReadStream & { unref?: () => void }).unref?.();
  }

  private readonly handleData = (chunk: string): void => {
    this.pending += chunk;
    this.drain();
  };

  private readonly handleResize = (): void => {
    if (!this.active) return;
    this.clear();
    this.render();
  };

  private drain(): void {
    for (;;) {
      if (!this.pending) return;
      const consumed = this.consume();
      if (consumed === 0) return;
      this.pending = this.pending.slice(consumed);
    }
  }

  private consume(): number {
    const buffer = this.pending;

    if (buffer.startsWith("\x1b[200~")) {
      const end = buffer.indexOf("\x1b[201~", 6);
      if (end === -1) return 0;
      this.insertText(buffer.slice(6, end));
      return end + 6;
    }

    if (buffer.startsWith("\x1b")) {
      const dsr = DSR_PATTERN.exec(buffer);
      if (dsr) {
        this.screenCursorRow = Number(dsr[1]) - 1;
        return dsr[0].length;
      }

      const mouse = MOUSE_PATTERN.exec(buffer);
      if (mouse) {
        const button = Number(mouse[1]);
        const x = Number(mouse[2]);
        const y = Number(mouse[3]);
        if (button === 64 || button === 65) {
          if (this.mouseOn) {
            this.mouseOn = false;
            process.stdout.write("\x1b[?1006l\x1b[?1000l");
            if (this.active) {
              this.notice = "滚轮已恢复；点击已关闭（Ctrl+T 或 /mouse on 恢复）";
              this.render();
              setTimeout(() => {
                if (this.notice.startsWith("滚轮已恢复")) {
                  this.notice = "";
                  if (this.active) this.render();
                }
              }, 2000).unref?.();
            }
          }
        } else if (button === 0 && mouse[4] === "M" && this.mouseOn) {
          this.handleMouse(x, y);
        }
        return mouse[0].length;
      }

      if (buffer.startsWith("\x1b[A")) {
        this.moveHistory(-1);
        return 3;
      }
      if (buffer.startsWith("\x1b[B")) {
        this.moveHistory(1);
        return 3;
      }
      if (buffer.startsWith("\x1b[C")) {
        this.moveCursor(1);
        return 3;
      }
      if (buffer.startsWith("\x1b[D")) {
        this.moveCursor(-1);
        return 3;
      }
      if (buffer.startsWith("\x1b[H") || buffer.startsWith("\x1b[1~") || buffer.startsWith("\x1b[7~")) {
        this.cursor = 0;
        this.render();
        return buffer.startsWith("\x1b[H") ? 3 : 4;
      }
      if (buffer.startsWith("\x1b[F") || buffer.startsWith("\x1b[4~") || buffer.startsWith("\x1b[8~")) {
        this.cursor = this.chars.length;
        this.render();
        return buffer.startsWith("\x1b[F") ? 3 : 4;
      }
      if (buffer.startsWith("\x1b[3~")) {
        this.deleteAtCursor();
        return 4;
      }
      if (buffer.startsWith("\x1b[13;2u") || buffer.startsWith("\x1b[13;2~")) {
        this.insertText("\n");
        return 7;
      }
      if (buffer.startsWith("\x1b\r")) {
        this.insertText("\n");
        return 2;
      }

      if (buffer.startsWith("\x1b[") && buffer.length < 16) {
        if (/^\x1b\[[A-Za-z]$/.test(buffer)) return buffer.length;
        return 0;
      }
      return 1;
    }

    const code = buffer.charCodeAt(0);
    if (code === 13 || code === 10) {
      this.submit();
      return 1;
    }
    if (code === 9) {
      this.complete();
      return 1;
    }
    if (code === 127 || code === 8) {
      this.backspace();
      return 1;
    }
    if (code === 3) {
      this.ctrlC();
      return 1;
    }
    if (code === 4) {
      this.ctrlD();
      return 1;
    }
    if (code === 15) {
      this.ctrlO();
      return 1;
    }
    if (code === 20) {
      this.toggleMouse();
      return 1;
    }
    if (code === 1) {
      this.cursor = 0;
      this.render();
      return 1;
    }
    if (code === 5) {
      this.cursor = this.chars.length;
      this.render();
      return 1;
    }
    if (code === 11) {
      this.chars = this.chars.slice(0, this.cursor);
      this.render();
      return 1;
    }
    if (code === 21) {
      this.chars = this.chars.slice(this.cursor);
      this.cursor = 0;
      this.render();
      return 1;
    }
    if (code === 23) {
      this.killWord();
      return 1;
    }
    if (code === 12) {
      if (!this.active) return 1;
      this.panelLines = [];
      process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
      this.lastHeight = 0;
      this.cursorRow = 0;
      this.render();
      return 1;
    }
    if (code < 32) return 1;

    const text = /^[^\x00-\x1f\x7f]+/.exec(buffer);
    if (text) {
      this.insertText(text[0]);
      return text[0].length;
    }
    return 1;
  }

  private insertText(text: string): void {
    if (!this.active) return;
    const chars = Array.from(text.replace(/\r/g, ""));
    if (chars.length === 0) return;
    this.chars.splice(this.cursor, 0, ...chars);
    this.cursor += chars.length;
    this.completionHint = "";
    this.notice = "";
    this.render();
  }

  private backspace(): void {
    if (this.cursor === 0) return;
    this.chars.splice(this.cursor - 1, 1);
    this.cursor -= 1;
    this.completionHint = "";
    this.render();
  }

  private deleteAtCursor(): void {
    if (this.cursor >= this.chars.length) return;
    this.chars.splice(this.cursor, 1);
    this.render();
  }

  private moveCursor(delta: number): void {
    this.cursor = Math.max(0, Math.min(this.chars.length, this.cursor + delta));
    this.render();
  }

  private killWord(): void {
    let start = this.cursor;
    while (start > 0 && /\s/.test(this.chars[start - 1] ?? "")) start -= 1;
    while (start > 0 && !/\s/.test(this.chars[start - 1] ?? "")) start -= 1;
    this.chars.splice(start, this.cursor - start);
    this.cursor = start;
    this.render();
  }

  private setChars(value: string): void {
    this.chars = Array.from(value);
    this.cursor = this.chars.length;
  }

  private moveHistory(delta: number): void {
    if (this.history.length === 0) return;
    if (this.historyIndex === -1) {
      this.draft = this.chars.join("");
      this.historyIndex = this.history.length;
    }
    const next = Math.max(0, Math.min(this.history.length, this.historyIndex + delta));
    this.setChars(next === this.history.length ? this.draft : this.history[next] ?? "");
    this.historyIndex = next;
    this.render();
  }

  private complete(): void {
    const hits = this.options.completer(this.chars.join(""));
    if (hits.length === 0) {
      this.completionHint = "";
      this.render();
      return;
    }
    if (hits.length === 1) {
      this.setChars(hits[0] ?? "");
      this.completionHint = "";
    } else {
      this.completionHint = hits.join("  ");
    }
    this.render();
  }

  private submit(): void {
    if (!this.active) return;
    if (this.chars.length === 0) {
      this.render();
      return;
    }
    const value = this.chars.join("");
    if (value.trim() && this.history[this.history.length - 1] !== value) {
      this.history.push(value);
      if (this.history.length > 100) this.history.shift();
    }
    this.panelLines = [];
    this.panelKey = "";
    this.active = false;
    this.freeze();
    const resolve = this.resolveLine;
    this.resolveLine = null;
    this.completionHint = "";
    resolve?.(value);
  }

  private ctrlD(): void {
    if (!this.active) return;
    if (this.chars.length === 0) {
      this.cancel();
      return;
    }
    this.deleteAtCursor();
  }

  private ctrlC(): void {
    if (!this.active) {
      this.options.onInterrupt();
      return;
    }
    if (this.chars.length > 0) {
      this.chars = [];
      this.cursor = 0;
      this.notice = "";
      this.render();
      return;
    }
    const now = Date.now();
    if (now - this.lastCtrlC < 1500) {
      this.cancel();
      return;
    }
    this.lastCtrlC = now;
    this.notice = "再按一次 Ctrl+C 退出";
    this.render();
    setTimeout(() => {
      if (this.notice) {
        this.notice = "";
        if (this.active) this.render();
      }
    }, 1500).unref?.();
  }

  private toggleMouse(): void {
    if (!this.active) return;
    const next = !this.mouseOn;
    this.mouseOn = next;
    process.stdout.write(next ? "\x1b[?1000h\x1b[?1006h" : "\x1b[?1006l\x1b[?1000l");
    this.notice = next
      ? "鼠标点击已开启（滚轮会关闭点击）"
      : "鼠标点击已关闭；滚轮与拖选正常";
    this.render();
    setTimeout(() => {
      if (this.notice.startsWith("鼠标点击已")) {
        this.notice = "";
        if (this.active) this.render();
      }
    }, 1500).unref?.();
  }

  private ctrlO(): void {
    if (!this.active) return;
    const content = this.options.onExpand();
    if (!content || content.lines.length === 0) {
      this.notice = "没有可展开的内容";
      this.render();
      setTimeout(() => {
        if (this.notice === "没有可展开的内容") {
          this.notice = "";
          if (this.active) this.render();
        }
      }, 1200).unref?.();
      return;
    }
    if (this.panelKey === content.key) {
      this.closePanel();
      return;
    }
    this.showPanel(content);
  }

  private handleMouse(x: number, y: number): void {
    if (!this.active) return;
    const liveTop = this.liveTopRow();

    if (
      this.panelLines.length > 0 &&
      this.panelFooterRow >= 0 &&
      y - 1 === liveTop + this.panelFooterRow
    ) {
      this.closePanel();
      return;
    }

    const content = this.options.onMouse?.(x, y, liveTop) ?? null;
    if (!content || content.lines.length === 0) return;

    if (this.panelKey === content.key) {
      this.closePanel();
      return;
    }
    this.showPanel(content);
  }

  private showPanel(content: PanelContent): void {
    this.panelLines = content.lines;
    this.panelKey = content.key;
    this.notice = "";
    this.render();
  }

  private closePanel(): void {
    this.panelLines = [];
    this.panelKey = "";
    this.panelFooterRow = -1;
    this.notice = "";
    this.render();
  }

  private cancel(): void {
    this.active = false;
    this.panelLines = [];
    this.panelKey = "";
    this.panelFooterRow = -1;
    this.clear();
    process.stdout.write("\x1b[?25h");
    const resolve = this.resolveLine;
    this.resolveLine = null;
    resolve?.(null);
  }

  private clear(): void {
    this.screenCursorRow = -1;
    if (this.lastHeight === 0) return;
    process.stdout.write("\x1b[?25l");
    if (this.cursorRow > 0) process.stdout.write(`\x1b[${this.cursorRow}A`);
    process.stdout.write("\x1b[1G");
    for (let index = 0; index < this.lastHeight; index += 1) {
      process.stdout.write("\x1b[2K");
      if (index < this.lastHeight - 1) process.stdout.write("\n");
    }
    const back = this.lastHeight - 1;
    if (back > 0) process.stdout.write(`\x1b[${back}A`);
    process.stdout.write("\x1b[1G");
    this.lastHeight = 0;
  }

  private freeze(): void {
    const built = this.buildLines(false, false);
    this.clear();
    process.stdout.write(built.lines.join("\n") + "\n");
    process.stdout.write("\x1b[?25h");
    this.lastHeight = 0;
    this.screenCursorRow = -1;
    this.options.onFreeze?.(built.lines.length);
  }

  private render(): void {
    if (!this.active) return;
    const built = this.buildLines(true);
    this.clear();
    process.stdout.write(built.lines.join("\n"));
    this.lastHeight = built.lines.length;
    this.cursorRow = built.cursorRow;
    this.cursorCol = built.cursorCol;
    const up = this.lastHeight - 1 - this.cursorRow;
    if (up > 0) process.stdout.write(`\x1b[${up}A`);
    process.stdout.write(`\x1b[${this.cursorCol}G\x1b[?25h\x1b[6n`);
  }

  private buildLines(showCursor: boolean, includeHint = true): {
    lines: string[];
    cursorRow: number;
    cursorCol: number;
  } {
    const columns = terminalColumns();
    const rows = process.stdout.rows && process.stdout.rows >= 8 ? process.stdout.rows : 24;
    const ruleWidth = Math.max(20, columns - 4);
    const layout = layoutInput(this.chars, this.cursor, Math.max(1, ruleWidth - 2));
    const maxContent = Math.max(3, rows - 8);

    let start = 0;
    let visible = layout.lines;
    let prefixEllipsis = false;
    let suffixEllipsis = false;

    if (layout.lines.length > maxContent) {
      const capacity = Math.max(1, maxContent - 1);
      start = Math.max(
        0,
        Math.min(
          layout.cursorLine - Math.floor(capacity / 2),
          layout.lines.length - capacity,
        ),
      );
      visible = layout.lines.slice(start, start + capacity);
      prefixEllipsis = start > 0;
      suffixEllipsis = start + capacity < layout.lines.length;
    }

    const content: string[] = [];
    let cursorRow = 1;
    let cursorCol = 5;

    const empty = this.chars.length === 0 && layout.lines.length === 1;
    const placeholder = ui.dim("输入消息，/ 查看命令");

    if (prefixEllipsis) {
      content.push("  " + ui.dim("…"));
    }

    visible.forEach((line, index) => {
      const first = start + index === 0;
      const prefix = first ? `${ui.brand(sym.input)} ` : "  ";
      const text = empty ? placeholder : line.text;
      content.push("  " + prefix + text);

      if (showCursor && index === layout.cursorLine - start) {
        cursorRow = content.length;
        const before = line.text.slice(0, layout.cursorOffset);
        cursorCol = Math.min(columns, 5 + visibleWidth(before));
      }
    });

    if (suffixEllipsis) {
      content.push("  " + ui.dim("…"));
    }

    let panel = this.panelLines;
    let hiddenPanel = 0;
    if (panel.length > 0) {
      const panelCap = Math.max(6, Math.min(20, Math.floor(rows * 0.5)));
      const panelLimit = Math.max(0, Math.min(panelCap, rows - 7 - content.length));
      if (panel.length > panelLimit) {
        hiddenPanel = panel.length - panelLimit;
        panel = panel.slice(0, panelLimit);
      }
    }

    const panelId = /#(\d+)/.exec(this.panelLines[0] ?? "")?.[1];
    this.panelFooterRow = -1;
    const panelBlock: string[] = [];
    panelBlock.push(...panel);
    if (hiddenPanel > 0) {
      panelBlock.push(
        "  " +
          ui.dim(
            panelId
              ? `… +${hiddenPanel} lines · /expand ${panelId} 查看全部`
              : `… +${hiddenPanel} lines · /expand 查看全部`,
          ),
      );
    }
    if (panel.length > 0) {
      this.panelFooterRow = panelBlock.length;
      panelBlock.push(
        "  " +
          ui.dim(
            this.mouseOn
              ? `${sym.close} 点击这里收起 · Ctrl+O`
              : "Ctrl+O 收起 · /mouse on 开启点击",
          ),
      );
    }

    const topRule = "  " + ui.fence(ruleChar.repeat(ruleWidth));
    const bottomRule = topRule;
    const hint =
      this.notice ||
      this.completionHint ||
      `? / 命令 · Tab 补全 · Ctrl+O 预览 · Ctrl+T 鼠标${this.mouseOn ? "开" : "关"}`;
    const hintLine = "  " + ui.dim(truncateVisible(hint, Math.max(10, columns - 4)));

    cursorRow += panelBlock.length;

    return {
      lines: [
        ...panelBlock,
        topRule,
        ...content,
        bottomRule,
        ...(includeHint ? [hintLine] : []),
      ],
      cursorRow,
      cursorCol,
    };
  }
}
