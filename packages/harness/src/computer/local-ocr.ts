import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

/** 本地 OCR 识别出的一行文字（坐标为图片像素的轴对齐矩形 [x0, y0, x1, y1]） */
export interface OcrLine {
  text: string;
  score: number;
  box: [number, number, number, number];
}

export interface OcrRecognition {
  width: number;
  height: number;
  lines: OcrLine[];
  elapsedMs: number;
}

export interface LocalOcrOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type LocalOcrRecognizer = (
  imagePath: string,
  options?: LocalOcrOptions,
) => Promise<OcrRecognition | null>;

/**
 * 常驻本地 OCR 子进程（RapidOCR / PP-OCRv4 ONNX，模型约 15MB，纯 CPU）。
 * 通过 stdin/stdout 逐行 JSON 通信：Python 进程只启动一次并常驻加载好的模型，空闲 2 分钟后自动退出；
 * 未安装 rapidocr_onnxruntime 或找不到 python 时进入冷却期并返回 null，调用方自动回退到其它定位方式。
 * 路径以 base64(UTF-8) 传递，避免 Windows 上 Python 管道编码不一致。
 */
export const OCR_HELPER_PY = String.raw`import base64, json, sys, time

def emit(obj):
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()

def main():
    try:
        import numpy as np
        from PIL import Image
        from rapidocr_onnxruntime import RapidOCR
    except Exception as exc:
        emit({"ready": False, "error": str(exc)})
        return
    try:
        engine = RapidOCR()
    except Exception as exc:
        emit({"ready": False, "error": str(exc)})
        return
    emit({"ready": True})
    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        rid = None
        try:
            req = json.loads(raw)
            rid = req.get("id")
            path = base64.b64decode(req.get("pathB64", "")).decode("utf-8")
            t0 = time.time()
            img = Image.open(path).convert("RGB")
            width, height = img.size
            result, _ = engine(np.array(img))
            lines = []
            for item in (result or []):
                box, text, score = item[0], str(item[1]), float(item[2])
                xs = [float(p[0]) for p in box]
                ys = [float(p[1]) for p in box]
                lines.append({"text": text, "score": score, "box": [min(xs), min(ys), max(xs), max(ys)]})
            emit({"id": rid, "ok": True, "width": width, "height": height, "lines": lines, "elapsedMs": int((time.time() - t0) * 1000)})
        except Exception as exc:
            emit({"id": rid, "ok": False, "error": str(exc)})

if __name__ == "__main__":
    main()
`;

const INIT_TIMEOUT_MS = 25_000;
const REQUEST_TIMEOUT_MS = 15_000;
const IDLE_MS = 120_000;
const FAILURE_COOLDOWN_MS = 10 * 60_000;
const MISSING_PYTHON_COOLDOWN_MS = 30 * 60_000;

interface PendingRequest {
  resolve: (value: OcrRecognition | null) => void;
  timer: NodeJS.Timeout;
  cleanup: () => void;
}

function num(value: unknown, fallback = 0): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeLine(raw: unknown): OcrLine | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const text = typeof row.text === "string" ? row.text : "";
  const box = Array.isArray(row.box) ? row.box.map((v) => num(v, Number.NaN)) : [];
  if (!text || box.length !== 4 || box.some((v) => !Number.isFinite(v))) return null;
  return { text, score: num(row.score, 0), box: box as [number, number, number, number] };
}

class OcrClient {
  private child: ChildProcessWithoutNullStreams | null = null;
  private ready: Promise<boolean> | null = null;
  private pending = new Map<string, PendingRequest>();
  private buffer = "";
  private queue: Promise<void> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | null = null;
  private cooldownUntil = 0;
  private pythonIndex = 0;
  private seq = 0;
  private readonly helperPath: string;
  private readonly pythonCandidates: string[];

  constructor(helperPath: string, pythonCandidates: string[]) {
    this.helperPath = helperPath;
    this.pythonCandidates = pythonCandidates;
  }

  recognize = async (imagePath: string, options: LocalOcrOptions = {}): Promise<OcrRecognition | null> => {
    if (Date.now() < this.cooldownUntil) return null;
    if (options.signal?.aborted) return null;
    const run = async (): Promise<OcrRecognition | null> => {
      const ok = await this.ensureReady();
      if (!ok || !this.child) return null;
      return await this.send(imagePath, options);
    };
    const next = this.queue.then(run, run);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return await next;
  };

  private async ensureReady(): Promise<boolean> {
    if (this.child && this.ready) return await this.ready;
    if (!this.ready) {
      this.ready = this.start().then((ok) => {
        if (!ok) this.ready = null;
        return ok;
      });
    }
    return await this.ready;
  }

  private async start(): Promise<boolean> {
    try {
      await mkdir(path.dirname(this.helperPath), { recursive: true });
      await writeFile(this.helperPath, OCR_HELPER_PY, "utf8");
    } catch {
      this.cooldownUntil = Date.now() + FAILURE_COOLDOWN_MS;
      return false;
    }
    while (this.pythonIndex < this.pythonCandidates.length) {
      const candidate = this.pythonCandidates[this.pythonIndex++]!;
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(candidate, ["-u", this.helperPath], {
          windowsHide: true,
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch {
        continue;
      }
      child.stdin.on("error", () => undefined);
      const outcome = await this.awaitReady(child);
      if (outcome.ready) {
        this.child = child;
        this.attach(child);
        this.touchIdle();
        return true;
      }
      try {
        child.kill();
      } catch {
        // 进程可能已退出
      }
      if (!outcome.spawnError) {
        // python 存在但 rapidocr 不可用：冷却一段时间，避免每次定位都白等启动
        this.cooldownUntil = Date.now() + FAILURE_COOLDOWN_MS;
        return false;
      }
    }
    this.cooldownUntil = Date.now() + MISSING_PYTHON_COOLDOWN_MS;
    return false;
  }

  private awaitReady(child: ChildProcessWithoutNullStreams): Promise<{ ready: boolean; spawnError?: boolean }> {
    return new Promise((resolve) => {
      let buf = "";
      let done = false;
      const finish = (value: { ready: boolean; spawnError?: boolean }): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.stdout.removeListener("data", onData);
        child.removeListener("error", onError);
        child.removeListener("exit", onExit);
        if (value.ready) this.buffer = buf;
        resolve(value);
      };
      const timer = setTimeout(() => finish({ ready: false }), INIT_TIMEOUT_MS);
      const onData = (chunk: Buffer | string): void => {
        buf += String(chunk);
        for (;;) {
          const index = buf.indexOf("\n");
          if (index < 0) break;
          const line = buf.slice(0, index).trim();
          buf = buf.slice(index + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as Record<string, unknown>;
            if (msg.ready === true) {
              finish({ ready: true });
              return;
            }
            if (msg.ready === false) {
              finish({ ready: false });
              return;
            }
          } catch {
            // 非协议输出（库日志等）忽略
          }
        }
      };
      const onError = (): void => finish({ ready: false, spawnError: true });
      const onExit = (): void => finish({ ready: false });
      child.stdout.on("data", onData);
      child.once("error", onError);
      child.once("exit", onExit);
      child.stdout.on("error", () => undefined);
      const unrefStream = (stream: { unref?: () => void } | null | undefined): void => {
        try {
          stream?.unref?.();
        } catch {
          // 某些平台/版本没有 unref
        }
      };
      unrefStream(child.stdin as unknown as { unref?: () => void } | null);
      unrefStream(child.stdout as unknown as { unref?: () => void } | null);
      unrefStream(child.stderr as unknown as { unref?: () => void } | null);
      child.unref();
    });
  }

  private attach(child: ChildProcessWithoutNullStreams): void {
    child.stderr?.on("data", () => undefined);
    child.stdout?.on("data", (chunk: Buffer | string) => {
      this.buffer += String(chunk);
      this.processLines();
    });
    const onGone = (): void => {
      if (this.child !== child) return;
      this.shutdown(false);
      // 异常退出后短暂冷却，避免频繁重启
      this.cooldownUntil = Date.now() + 60_000;
    };
    child.once("exit", onGone);
    child.once("error", onGone);
  }

  private processLines(): void {
    for (;;) {
      const index = this.buffer.indexOf("\n");
      if (index < 0) break;
      const line = this.buffer.slice(0, index).trim();
      this.buffer = this.buffer.slice(index + 1);
      if (!line) continue;
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const id = typeof msg.id === "string" ? msg.id : "";
      if (!id) continue;
      const entry = this.pending.get(id);
      if (!entry) continue;
      if (msg.ok === true) {
        const lines = Array.isArray(msg.lines)
          ? (msg.lines as unknown[]).map(normalizeLine).filter((l): l is OcrLine => l !== null)
          : [];
        entry.resolve({
          width: num(msg.width),
          height: num(msg.height),
          lines,
          elapsedMs: num(msg.elapsedMs),
        });
      } else {
        entry.resolve(null);
      }
    }
  }

  private send(imagePath: string, options: LocalOcrOptions): Promise<OcrRecognition | null> {
    const child = this.child;
    if (!child || !child.stdin?.writable) return Promise.resolve(null);
    const id = `ocr-${++this.seq}`;
    const timeoutMs = Math.max(1000, options.timeoutMs ?? REQUEST_TIMEOUT_MS);
    return new Promise((resolve) => {
      let done = false;
      const onAbort = (): void => finish(null);
      const finish = (value: OcrRecognition | null): void => {
        if (done) return;
        done = true;
        const entry = this.pending.get(id);
        if (entry) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.cleanup();
        }
        resolve(value);
        this.touchIdle();
      };
      const cleanup = (): void => {
        options.signal?.removeEventListener("abort", onAbort);
      };
      const timer = setTimeout(() => {
        finish(null);
        // 超时可能子进程卡死：重置，下次重新拉起
        this.shutdown(false);
      }, timeoutMs);
      options.signal?.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, { resolve: finish, timer, cleanup });
      const payload = JSON.stringify({
        id,
        pathB64: Buffer.from(imagePath, "utf8").toString("base64"),
      });
      try {
        child.stdin.write(payload + "\n");
      } catch {
        finish(null);
        this.shutdown(false);
      }
    });
  }

  private touchIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.pending.size === 0) this.shutdown(false);
    }, IDLE_MS);
    this.idleTimer.unref?.();
  }

  private shutdown(countDown: boolean): void {
    const child = this.child;
    this.child = null;
    this.ready = null;
    this.buffer = "";
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanup();
      entry.resolve(null);
    }
    if (child) {
      try {
        child.stdin?.end();
      } catch {
        // 忽略
      }
      try {
        child.kill();
      } catch {
        // 进程可能已退出
      }
    }
    if (countDown) this.cooldownUntil = Date.now() + FAILURE_COOLDOWN_MS;
  }
}

function pythonCandidates(): string[] {
  const explicit = process.env.HL_OCR_PYTHON?.trim();
  if (explicit) return [explicit];
  return process.platform === "win32" ? ["python", "py"] : ["python3", "python"];
}

const clients = new Map<string, LocalOcrRecognizer>();

/** 按状态目录（helper 脚本落盘位置）复用同一个本地 OCR 客户端；未安装时可随时重试（带冷却）。 */
export function getLocalOcr(stateDir: string): LocalOcrRecognizer {
  if (process.env.HL_OCR_DISABLED === "1") return async () => null;
  const helperPath = path.join(stateDir, "local-ocr", "ocr_helper.py");
  let client = clients.get(helperPath);
  if (!client) {
    const instance = new OcrClient(helperPath, pythonCandidates());
    client = instance.recognize;
    clients.set(helperPath, client);
  }
  return client;
}

/** 测试用：清空客户端缓存（下一次调用重新探测 python / 模型）。 */
export function resetLocalOcrForTest(): void {
  clients.clear();
}
