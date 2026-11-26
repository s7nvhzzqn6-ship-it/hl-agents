const FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ASCII_FRAMES = ["-", "\\", "|", "/"];

/** 把运行状态写到 Screen 的底部状态行，不再直接操作 stdout。 */
export class Spinner {
  private timer: NodeJS.Timeout | null = null;
  private startedAt = 0;
  private frame = 0;
  private label = "";
  private active = false;
  private readonly sink: (text: string | null) => void;
  private readonly enabled: boolean;
  private readonly frames: string[];

  constructor(sink: (text: string | null) => void, enabled = Boolean(process.stdout.isTTY)) {
    this.sink = sink;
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
      this.sink(`${glyph} ${this.label} ${elapsed}s`);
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
    this.sink(null);
  }
}
