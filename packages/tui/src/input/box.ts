import type { ComposerFrame, Screen } from "../screen/index.ts";
import { padVisible, ruleChar, sym, truncateVisible, ui, visibleWidth } from "../theme.ts";
import { layoutInput } from "./layout.ts";
import { filterCommands, paletteWindow } from "./palette.ts";
import type { CommandSuggestion } from "./palette.ts";

export interface PanelContent {
  lines: string[];
}

export interface InputBoxOptions {
  screen: Screen;
  commands: readonly CommandSuggestion[];
  onExpand: () => PanelContent | null;
  onClickRow?: (bufferRow: number) => PanelContent | null;
  onInterrupt: () => void;
}

const MOUSE_PATTERN = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;

/**
 * 输入区：只负责行编辑与按键解析，画面交给 Screen。
 * Screen 每次渲染时通过 composerFrame() 取当前输入区内容；
 * 提交时把冻结的输入区追加进会话缓冲。
 */
export class InputBox {
  private readonly options: InputBoxOptions;
  private readonly screen: Screen;
  private chars: string[] = [];
  private cursor = 0;
  private active = false;
  private resolveLine: ((value: string | null) => void) | null = null;
  private pending = "";
  private history: string[] = [];
  private historyIndex = -1;
  private draft = "";
  private notice = "";
  private lastCtrlC = 0;
  private mouseOn = false;
  private menuIndex = 0;
  private menuDismissed = false;

  constructor(options: InputBoxOptions) {
    this.options = options;
    this.screen = options.screen;
    this.screen.setComposerSource(() => this.composerFrame());
    if (!process.stdin.isTTY) {
      throw new Error("InputBox requires a TTY");
    }
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", this.handleData);
    process.stdout.write("\x1b[?2004h\x1b]0;hl\x07");
    this.setMouse(true);
  }

  readLine(): Promise<string | null> {
    this.chars = [];
    this.cursor = 0;
    this.historyIndex = -1;
    this.draft = "";
    this.notice = "";
    this.menuIndex = 0;
    this.menuDismissed = false;
    this.active = true;
    this.render();
    return new Promise<string | null>((resolve) => {
      this.resolveLine = resolve;
    });
  }

  composerFrame(): ComposerFrame | null {
    if (!this.active) return null;
    const built = this.buildLines(true, true);
    return { lines: built.lines, cursorRow: built.cursorRow, cursorCol: built.cursorCol };
  }

  setMouse(enabled: boolean): void {
    this.mouseOn = enabled;
    process.stdout.write(enabled ? "\x1b[?1000h\x1b[?1006h" : "\x1b[?1006l\x1b[?1000l");
  }

  isMouseEnabled(): boolean {
    return this.mouseOn;
  }

  dispose(): void {
    this.active = false;
    this.mouseOn = false;
    process.stdout.write("\x1b[?25h\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b]0;hl\x07");
    process.stdin.off("data", this.handleData);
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

    if (this.screen.overlayActive()) return this.consumeOverlay(buffer);

    if (buffer.startsWith("\x1b[200~")) {
      const end = buffer.indexOf("\x1b[201~", 6);
      if (end === -1) return 0;
      this.insertText(buffer.slice(6, end));
      return end + 6;
    }

    if (buffer.startsWith("\x1b")) {
      const mouse = MOUSE_PATTERN.exec(buffer);
      if (mouse) {
        const button = Number(mouse[1]);
        const x = Number(mouse[2]);
        const y = Number(mouse[3]);
        if ((button & 0x40) !== 0 && (button & 3) <= 1) {
          this.screen.scroll((button & 1) === 1 ? 3 : -3);
        } else if (button === 0 && mouse[4] === "M" && this.mouseOn) {
          this.handleMouse(x, y);
        }
        return mouse[0].length;
      }

      if (buffer === "\x1b") {
        if (this.menuItems().length > 0) {
          this.menuDismissed = true;
          this.render();
        }
        return 1;
      }

      if (buffer.startsWith("\x1b[5~")) {
        this.screen.page(-1);
        return 4;
      }
      if (buffer.startsWith("\x1b[6~")) {
        this.screen.page(1);
        return 4;
      }
      if (buffer.startsWith("\x1b[1;2A") || buffer.startsWith("\x1b[1;5A")) {
        this.screen.scroll(-1);
        return 6;
      }
      if (buffer.startsWith("\x1b[1;2B") || buffer.startsWith("\x1b[1;5B")) {
        this.screen.scroll(1);
        return 6;
      }
      if (buffer.startsWith("\x1b[1;5H")) {
        this.screen.scrollToTop();
        return 6;
      }
      if (buffer.startsWith("\x1b[1;5F")) {
        this.screen.scrollToBottom();
        return 6;
      }

      if (!this.active) {
        if (buffer.startsWith("\x1b[A")) {
          this.screen.scroll(-1);
          return 3;
        }
        if (buffer.startsWith("\x1b[B")) {
          this.screen.scroll(1);
          return 3;
        }
        if (buffer.startsWith("\x1b[") && buffer.length < 16) {
          if (/^\x1b\[[0-9;]*[A-Za-z~]$/.test(buffer)) return buffer.length;
          return 0;
        }
        return 1;
      }

      if (buffer.startsWith("\x1b[A")) {
        if (this.menuItems().length > 0) this.moveMenu(-1);
        else this.moveHistory(-1);
        return 3;
      }
      if (buffer.startsWith("\x1b[B")) {
        if (this.menuItems().length > 0) this.moveMenu(1);
        else this.moveHistory(1);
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
    if (code === 3) {
      this.ctrlC();
      return 1;
    }
    if (code === 15) {
      this.ctrlO();
      return 1;
    }
    if (!this.active) return 1;

    if (code === 13 || code === 10) {
      this.submit();
      return 1;
    }
    if (code === 9) {
      this.applyMenu();
      return 1;
    }
    if (code === 127 || code === 8) {
      this.backspace();
      return 1;
    }
    if (code === 4) {
      this.ctrlD();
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
      this.resetMenu();
      this.render();
      return 1;
    }
    if (code === 21) {
      this.chars = this.chars.slice(this.cursor);
      this.cursor = 0;
      this.resetMenu();
      this.render();
      return 1;
    }
    if (code === 23) {
      this.killWord();
      return 1;
    }
    if (code === 12) {
      this.screen.repaint();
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

  private consumeOverlay(buffer: string): number {
    if (buffer.startsWith("\x1b[200~")) {
      const end = buffer.indexOf("\x1b[201~", 6);
      if (end === -1) return 0;
      return end + 6;
    }

    if (buffer.startsWith("\x1b")) {
      const mouse = MOUSE_PATTERN.exec(buffer);
      if (mouse) {
        const button = Number(mouse[1]);
        if ((button & 0x40) !== 0 && (button & 3) <= 1) {
          this.screen.overlayScroll((button & 1) === 1 ? 3 : -3);
        } else if (button === 0 && mouse[4] === "M") {
          this.screen.closeOverlay();
        }
        return mouse[0].length;
      }

      if (buffer === "\x1b") {
        this.screen.closeOverlay();
        return 1;
      }
      if (buffer.startsWith("\x1b[A")) {
        this.screen.overlayScroll(-1);
        return 3;
      }
      if (buffer.startsWith("\x1b[B")) {
        this.screen.overlayScroll(1);
        return 3;
      }
      if (buffer.startsWith("\x1b[5~")) {
        this.screen.overlayPage(-1);
        return 4;
      }
      if (buffer.startsWith("\x1b[6~")) {
        this.screen.overlayPage(1);
        return 4;
      }
      if (buffer.startsWith("\x1b[") && buffer.length < 16) return 0;
      return 1;
    }

    const code = buffer.charCodeAt(0);
    if (code === 3 || code === 15 || code === 13 || code === 10 || code === 113) {
      this.screen.closeOverlay();
      return 1;
    }
    return 1;
  }

  private insertText(text: string): void {
    if (!this.active) return;
    const chars = Array.from(text.replace(/\r/g, ""));
    if (chars.length === 0) return;
    this.chars.splice(this.cursor, 0, ...chars);
    this.cursor += chars.length;
    this.resetMenu();
    this.notice = "";
    this.render();
  }

  private backspace(): void {
    if (this.cursor === 0) return;
    this.chars.splice(this.cursor - 1, 1);
    this.cursor -= 1;
    this.resetMenu();
    this.render();
  }

  private deleteAtCursor(): void {
    if (this.cursor >= this.chars.length) return;
    this.chars.splice(this.cursor, 1);
    this.resetMenu();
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
    this.resetMenu();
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
    this.resetMenu();
    this.render();
  }

  private candidates(): CommandSuggestion[] {
    return filterCommands(this.options.commands, this.chars.join(""));
  }

  private menuItems(): CommandSuggestion[] {
    return this.menuDismissed ? [] : this.candidates();
  }

  private resetMenu(): void {
    this.menuDismissed = false;
    this.menuIndex = 0;
  }

  private moveMenu(delta: number): void {
    const items = this.menuItems();
    if (items.length === 0) return;
    const index = Math.max(0, Math.min(this.menuIndex, items.length - 1));
    this.menuIndex = (index + delta + items.length) % items.length;
    this.render();
  }

  private applyMenu(): boolean {
    const items = this.candidates();
    if (items.length === 0) return false;
    const index = Math.max(0, Math.min(this.menuIndex, items.length - 1));
    this.setChars(items[index]?.name ?? "");
    this.menuDismissed = true;
    this.menuIndex = 0;
    this.render();
    return true;
  }

  private submit(): void {
    if (!this.active) return;
    const items = this.menuItems();
    if (items.length > 0) {
      const index = Math.max(0, Math.min(this.menuIndex, items.length - 1));
      this.chars = Array.from(items[index]?.name ?? "");
      this.cursor = this.chars.length;
      this.menuDismissed = true;
    }
    if (this.chars.length === 0) {
      this.render();
      return;
    }
    const value = this.chars.join("");
    if (value.trim() && this.history[this.history.length - 1] !== value) {
      this.history.push(value);
      if (this.history.length > 100) this.history.shift();
    }
    const frozen = this.buildLines(false, false);
    this.active = false;
    this.screen.appendLines([...frozen.lines, ""]);
    this.screen.scrollToBottom();
    const resolve = this.resolveLine;
    this.resolveLine = null;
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
      this.resetMenu();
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

  private ctrlO(): void {
    if (this.screen.overlayActive()) {
      this.screen.closeOverlay();
      return;
    }
    const content = this.options.onExpand();
    if (!content || content.lines.length === 0) {
      if (!this.active) return;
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
    this.screen.openOverlay(content.lines);
  }

  private handleMouse(_x: number, y: number): void {
    if (!this.options.onClickRow) return;
    const bufferRow = this.screen.bufferRowAt(y - 1);
    if (bufferRow === null) return;
    const content = this.options.onClickRow(bufferRow);
    if (content && content.lines.length > 0) this.screen.openOverlay(content.lines);
  }

  private cancel(): void {
    this.active = false;
    this.render();
    const resolve = this.resolveLine;
    this.resolveLine = null;
    resolve?.(null);
  }

  private render(): void {
    this.screen.render();
  }

  private buildLines(showCursor: boolean, includeHint = true): {
    lines: string[];
    cursorRow: number;
    cursorCol: number;
  } {
    const columns = this.screen.width;
    const rows = this.screen.height;
    const ruleWidth = Math.max(20, columns - 4);
    const layout = layoutInput(this.chars, this.cursor, Math.max(1, ruleWidth - 2));
    const menu = showCursor ? this.paletteLines(columns, rows) : [];
    const maxContent = Math.max(3, rows - 8 - menu.length);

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
    let cursorRow = menu.length + 1;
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
        cursorRow = menu.length + content.length;
        const before = line.text.slice(0, layout.cursorOffset);
        cursorCol = Math.min(columns, 5 + visibleWidth(before));
      }
    });

    if (suffixEllipsis) {
      content.push("  " + ui.dim("…"));
    }

    const topRule = "  " + ui.fence(ruleChar.repeat(ruleWidth));
    const bottomRule = topRule;
    const hint =
      this.notice ||
      (menu.length > 0
        ? "↑↓ 选择 · Tab 补全 · Enter 运行 · Esc 关闭"
        : "PgUp/PgDn 回看 · Ctrl+O 预览 · Shift+拖选复制 · / 命令");
    const hintLine = "  " + ui.dim(truncateVisible(hint, Math.max(10, columns - 4)));

    return {
      lines: [...menu, topRule, ...content, bottomRule, ...(includeHint ? [hintLine] : [])],
      cursorRow,
      cursorCol,
    };
  }

  private paletteLines(columns: number, rows: number): string[] {
    const items = this.menuItems();
    if (items.length === 0) return [];

    const maxRows = Math.max(3, Math.min(11, rows - 10));
    const index = Math.max(0, Math.min(this.menuIndex, items.length - 1));
    const window = paletteWindow(index, items.length, maxRows);
    const nameWidth = Math.min(
      14,
      Math.max(10, ...this.options.commands.map((command) => command.name.length)),
    );
    const width = Math.max(16, Math.min(columns - 4, 72));
    const room = Math.max(4, width - nameWidth - 6);
    const lines: string[] = [];

    for (let itemIndex = window.start; itemIndex < window.end; itemIndex += 1) {
      const item = items[itemIndex];
      if (!item) continue;
      const name = item.name.padEnd(nameWidth);
      const description = truncateVisible(item.description, room);
      if (itemIndex === index) {
        const row = padVisible(truncateVisible(`  ${sym.pointer} ${name}  ${description}`, width), width);
        lines.push(ui.select(row));
      } else {
        lines.push(`    ${ui.accent(name)}  ${ui.dim(description)}`);
      }
    }
    return lines;
  }
}
