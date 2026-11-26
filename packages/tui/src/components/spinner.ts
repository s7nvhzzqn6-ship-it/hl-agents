import { ui } from "../theme.ts";

const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ASCII_FRAMES = ["-", "\\", "|", "/"];

export class Spinner {
  private timer: NodeJS.Timeout | null = null;
  private startedAt = 0;
  private frame = 0;
  private label = "";
  private active = false;
  private readonly enabled: boolean;
  private readonly frames: string[];

  constructor(enabled = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR) {
    this.enabled = enabled;
    this.frames = process.env.HL_ASCII === "1" ? ASCII_FRAMES : FRAMES;
  }

  start(label: string): void {
    if (!this.enabled) return;
    if (this.active && this.label === label) return;
    this.stop();
    this.label = label;
    this.startedAt = Date.now();
    this.frame = 0;
    this.active = true;

    const tick = (): void => {
      if (!this.active) return;
      const elapsed = ((Date.now() - this.startedAt) / 1000).toFixed(1);
      const glyph = this.frames[this.frame % this.frames.length] ?? "-";
      this.frame += 1;
      process.stdout.write(`\r\x1b[2K  ${ui.dim(`${glyph} ${this.label} ${elapsed}s`)}`);
    };
    tick();
    this.timer = setInterval(tick, 90);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.active) return;
    this.active = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    process.stdout.write("\r\x1b[2K");
  }
}
