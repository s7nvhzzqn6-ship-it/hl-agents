import { spawn } from "node:child_process";
import type { ComputerFrameMeta, ComputerInputEvent } from "@hl/contracts";
import { InputError } from "../tools/input.ts";
import type {
  ComputerLiveConfig,
  ComputerLiveFrame,
  ComputerLiveStream,
  ComputerLiveStreamHandlers,
} from "./backend.ts";

/** 工作进程（Windows PowerShell / 远端 Python）→ 宿主 的二进制帧魔数 */
export const LIVE_FRAME_MAGIC = Buffer.from("HLFR");
/** 宿主 → 浏览器 WebSocket 的二进制帧魔数（header 为完整 ComputerFrameMeta） */
export const LIVE_WS_MAGIC = Buffer.from("HLF1");
/** 滚轮像素累计量：浏览器一次普通滚轮约 100px → 1 格（Windows 120 单位） */
const WHEEL_PIXELS_PER_NOTCH = 100;

export function normalizeLiveConfig(
  config: Partial<ComputerLiveConfig>,
  fallback: ComputerLiveConfig = { scale: 1, fps: 15, quality: 80 },
): ComputerLiveConfig {
  const scale = Number(config.scale ?? fallback.scale);
  const fps = Number(config.fps ?? fallback.fps);
  const quality = Number(config.quality ?? fallback.quality);
  const rawCodec = config.codec ?? fallback.codec;
  const codec =
    rawCodec === "jpeg" || rawCodec === "h264" || rawCodec === "vp8" ? rawCodec : undefined;
  return {
    scale: Math.round(Math.min(1, Math.max(0.1, Number.isFinite(scale) ? scale : fallback.scale)) * 1000) / 1000,
    fps: Math.round(Math.min(60, Math.max(1, Number.isFinite(fps) ? fps : fallback.fps)) * 10) / 10,
    quality: Math.round(Math.min(95, Math.max(30, Number.isFinite(quality) ? quality : fallback.quality))),
    // 没指定 codec 时不写入键，保持旧配置对象形状（兼容既有调用与测试）
    ...(codec ? { codec } : {}),
  };
}

/** 组装一个 WS 二进制帧：HLF1 | uint32LE(headerLen) | meta JSON | uint32LE(jpegLen) | jpeg */
export function encodeLiveFrameBinary(meta: ComputerFrameMeta, data: Buffer): Buffer {
  const header = Buffer.from(JSON.stringify(meta), "utf8");
  const out = Buffer.allocUnsafe(12 + header.length + data.length);
  LIVE_WS_MAGIC.copy(out, 0);
  out.writeUInt32LE(header.length, 4);
  header.copy(out, 8);
  out.writeUInt32LE(data.length, 8 + header.length);
  data.copy(out, 12 + header.length);
  return out;
}

function parseFrameHeader(
  value: unknown,
  dataLength: number,
): ComputerFrameMeta | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const width = Number(raw.width);
  const height = Number(raw.height);
  const scale = Number(raw.scale);
  const offsetRaw = raw.virtualOffset;
  if (!Number.isFinite(width) || width <= 0 || !Number.isFinite(height) || height <= 0) {
    return null;
  }
  if (!Number.isFinite(scale) || scale <= 0) return null;
  const offset =
    Array.isArray(offsetRaw) && offsetRaw.length >= 2
      ? [Number(offsetRaw[0]) || 0, Number(offsetRaw[1]) || 0]
      : [0, 0];
  let cursor: [number, number] | undefined;
  if (Array.isArray(raw.cursor) && raw.cursor.length >= 2) {
    const cx = Number(raw.cursor[0]);
    const cy = Number(raw.cursor[1]);
    if (Number.isFinite(cx) && Number.isFinite(cy)) cursor = [cx, cy];
  }
  const seq = Number(raw.seq);
  const mime =
    raw.mime === "image/png"
      ? "image/png"
      : raw.mime === "video/h264"
        ? "video/h264"
        : raw.mime === "video/vp8"
          ? "video/vp8"
          : "image/jpeg";
  const codec = raw.codec === "h264" || raw.codec === "vp8" ? raw.codec : undefined;
  const description =
    typeof raw.description === "string" && raw.description ? raw.description : undefined;
  const clipboard =
    typeof raw.clipboard === "string" && raw.clipboard ? raw.clipboard : undefined;
  return {
    width: Math.round(width),
    height: Math.round(height),
    virtualOffset: [offset[0] as number, offset[1] as number],
    scale,
    mime,
    bytes: dataLength,
    capturedAt:
      typeof raw.capturedAt === "string" && raw.capturedAt
        ? raw.capturedAt
        : new Date().toISOString(),
    ...(Number.isFinite(seq) ? { seq } : {}),
    ...(cursor ? { cursor } : {}),
    ...(codec ? { codec } : {}),
    ...(raw.keyframe === true ? { keyframe: true } : {}),
    ...(description ? { description } : {}),
    ...(clipboard ? { clipboard } : {}),
  };
}

/** 解析工作进程 stdout 的二进制帧流；按 magic 自动重同步 */
export function createLiveFrameDecoder(
  onFrame: (frame: ComputerLiveFrame) => void,
): { push(chunk: Buffer): void; reset(): void } {
  let buffer: Buffer = Buffer.alloc(0);
  return {
    reset() {
      buffer = Buffer.alloc(0);
    },
    push(chunk: Buffer) {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      for (;;) {
        if (buffer.length < 4) return;
        if (!buffer.subarray(0, 4).equals(LIVE_FRAME_MAGIC)) {
          const index = buffer.indexOf(LIVE_FRAME_MAGIC, 1);
          if (index < 0) {
            buffer = buffer.subarray(Math.max(0, buffer.length - 3));
            return;
          }
          buffer = buffer.subarray(index);
          continue;
        }
        if (buffer.length < 8) return;
        const headerLength = buffer.readUInt32LE(4);
        if (headerLength <= 0 || headerLength > 64 * 1024) {
          buffer = buffer.subarray(4);
          continue;
        }
        if (buffer.length < 8 + headerLength + 4) return;
        const dataLength = buffer.readUInt32LE(8 + headerLength);
        if (dataLength < 0 || dataLength > 32 * 1024 * 1024) {
          buffer = buffer.subarray(4);
          continue;
        }
        const total = 12 + headerLength + dataLength;
        if (buffer.length < total) return;
        const headerRaw = buffer.subarray(8, 8 + headerLength).toString("utf8");
        const data = Buffer.from(buffer.subarray(12 + headerLength, total));
        buffer = buffer.subarray(total);
        let parsed: unknown;
        try {
          parsed = JSON.parse(headerRaw);
        } catch {
          continue;
        }
        const meta = parseFrameHeader(parsed, dataLength);
        if (!meta) continue;
        onFrame({ data, meta });
      }
    },
  };
}

const KEY_NAME_RE =
  /^(?:[a-z0-9]|ctrl|control|shift|alt|super|win|cmd|meta|enter|return|tab|esc|escape|space|backspace|delete|del|insert|home|end|pageup|pagedown|up|down|left|right|capslock|numlock|scrolllock|printscreen|prtsc|pause|contextmenu|minus|equal|comma|period|slash|backslash|semicolon|quote|apostrophe|backquote|grave|bracketleft|bracketright|multiply|add|subtract|decimal|divide|f(?:[1-9]|1\d|2[0-4])|numpad[0-9])$/;

function finite(value: unknown, label: string, limit = 1_000_000): number {
  if (typeof value !== "number" || !Number.isFinite(value) || Math.abs(value) > limit) {
    throw new InputError(`${label} must be a finite number`);
  }
  return Math.round(value);
}

function validateKeys(value: unknown): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > 12) {
    throw new InputError("keys must be an array of 1..12 key names");
  }
  for (const key of value) {
    if (typeof key !== "string" || !KEY_NAME_RE.test(key.toLowerCase())) {
      throw new InputError(`invalid key name: ${String(key).slice(0, 32)}`);
    }
  }
  return value.map((key) => (key as string).toLowerCase());
}

function buttonOf(value: unknown): "left" | "right" | "middle" {
  if (value !== "left" && value !== "right" && value !== "middle") {
    throw new InputError("button must be left, right or middle");
  }
  return value;
}

function encodeTextCommand(text: string): string {
  return "text " + Buffer.from(text, "utf8").toString("base64");
}

export interface LiveCommandMapper {
  commandsFor(event: ComputerInputEvent): string[];
}

/**
 * 把协议层的 ComputerInputEvent 映射为工作进程行协议。
 * 滚轮在服务端按像素累计，累计满一格才下发，保证触控板小步滚动也平滑。
 */
export function createLiveCommandMapper(): LiveCommandMapper {
  let wheelX = 0;
  let wheelY = 0;

  function wheelCommands(x: number, y: number, deltaX: number, deltaY: number): string[] {
    const commands: string[] = [];
    let usedX = 0;
    let usedY = 0;
    const totalX = wheelX + deltaX;
    const totalY = wheelY + deltaY;
    let wholeX = Math.trunc(totalX / WHEEL_PIXELS_PER_NOTCH);
    let wholeY = Math.trunc(totalY / WHEEL_PIXELS_PER_NOTCH);
    wholeX = Math.max(-12, Math.min(12, wholeX));
    wholeY = Math.max(-12, Math.min(12, wholeY));
    usedX = totalX - wholeX * WHEEL_PIXELS_PER_NOTCH;
    usedY = totalY - wholeY * WHEEL_PIXELS_PER_NOTCH;
    wheelX = usedX;
    wheelY = usedY;
    if (wholeX !== 0 || wholeY !== 0) {
      commands.push(`wheel ${x} ${y} ${wholeX} ${wholeY}`);
    }
    return commands;
  }

  return {
    commandsFor(event: ComputerInputEvent): string[] {
      if (!event || typeof event !== "object") throw new InputError("invalid input event");
      switch (event.type) {
        case "move":
          return [`move ${finite(event.x, "x")} ${finite(event.y, "y")}`];
        case "down":
        case "up":
          return [
            `${event.type} ${buttonOf(event.button)} ${finite(event.x, "x")} ${finite(event.y, "y")}`,
          ];
        case "click": {
          const button = buttonOf(event.button);
          const x = finite(event.x, "x");
          const y = finite(event.y, "y");
          const times = event.double === true ? 2 : 1;
          const commands: string[] = [];
          for (let index = 0; index < times; index += 1) {
            commands.push(`down ${button} ${x} ${y}`, `up ${button} ${x} ${y}`);
          }
          return commands;
        }
        case "drag": {
          if (!Array.isArray(event.from) || !Array.isArray(event.to)) {
            throw new InputError("drag requires from/to coordinates");
          }
          const sx = finite(event.from[0], "from.x");
          const sy = finite(event.from[1], "from.y");
          const tx = finite(event.to[0], "to.x");
          const ty = finite(event.to[1], "to.y");
          const commands = [`move ${sx} ${sy}`, `down left ${sx} ${sy}`];
          const steps = 8;
          for (let step = 1; step <= steps; step += 1) {
            const px = Math.round(sx + ((tx - sx) * step) / steps);
            const py = Math.round(sy + ((ty - sy) * step) / steps);
            commands.push(`move ${px} ${py}`);
          }
          commands.push(`up left ${tx} ${ty}`);
          return commands;
        }
        case "scroll": {
          if (!["up", "down", "left", "right"].includes(event.direction)) {
            throw new InputError("scroll direction must be up/down/left/right");
          }
          const x = finite(event.x, "x");
          const y = finite(event.y, "y");
          const clicks = Math.min(20, Math.max(1, Math.round(finite(event.clicks ?? 1, "clicks", 100))));
          const pixels = clicks * WHEEL_PIXELS_PER_NOTCH;
          if (event.direction === "up") return wheelCommands(x, y, 0, -pixels);
          if (event.direction === "down") return wheelCommands(x, y, 0, pixels);
          if (event.direction === "left") return wheelCommands(x, y, -pixels, 0);
          return wheelCommands(x, y, pixels, 0);
        }
        case "wheel": {
          const x = finite(event.x, "x");
          const y = finite(event.y, "y");
          const dx = finite(event.deltaX ?? 0, "deltaX", 10_000);
          const dy = finite(event.deltaY ?? 0, "deltaY", 10_000);
          if (dx === 0 && dy === 0) throw new InputError("wheel requires deltaX or deltaY");
          return wheelCommands(x, y, dx, dy);
        }
        case "keys": {
          const keys = validateKeys(event.keys);
          return [
            ...keys.map((key) => `keydown ${key}`),
            ...keys
              .slice()
              .reverse()
              .map((key) => `keyup ${key}`),
          ];
        }
        case "keydown":
          return validateKeys(event.keys).map((key) => `keydown ${key}`);
        case "keyup":
          return validateKeys(event.keys)
            .slice()
            .reverse()
            .map((key) => `keyup ${key}`);
        case "text": {
          if (typeof event.text !== "string" || event.text.length > 16_384) {
            throw new InputError("text must be a string up to 16384 chars");
          }
          const normalized = event.text.replace(/\r\n?/g, "\n");
          const parts = normalized.split("\n");
          const commands: string[] = [];
          parts.forEach((part, index) => {
            if (index > 0) {
              commands.push("keydown enter", "keyup enter");
            }
            if (part.length > 0) commands.push(encodeTextCommand(part));
          });
          return commands;
        }
        default:
          throw new InputError("unsupported input event");
      }
    },
  };
}

/** 把双工流（子进程 stdio 或 SSH exec 流）包装成 ComputerLiveStream */
export interface LiveDuplex {
  writeLine(line: string): void;
  close(): void;
  onData(callback: (chunk: Buffer) => void): void;
  onError(callback: (error: Error) => void): void;
  onClose(callback: (detail?: { code?: number | null; stderr?: string }) => void): void;
}

export function createLiveStreamFromDuplex(
  duplex: LiveDuplex,
  config: ComputerLiveConfig,
  handlers: ComputerLiveStreamHandlers,
): ComputerLiveStream {
  let closed = false;
  let current = normalizeLiveConfig(config);
  const mapper = createLiveCommandMapper();
  const decoder = createLiveFrameDecoder((frame) => {
    if (!closed) handlers.onFrame(frame);
  });
  duplex.onData((chunk) => {
    if (closed) return;
    try {
      decoder.push(chunk);
    } catch (error) {
      handlers.onError(error instanceof Error ? error : new Error(String(error)));
    }
  });
  duplex.onError((error) => {
    if (!closed) handlers.onError(error);
  });
  duplex.onClose((detail) => {
    if (closed) return;
    closed = true;
    if (detail?.stderr && detail.stderr.trim()) {
      handlers.onError(new Error(`实时桌面流已结束：${detail.stderr.trim().slice(-400)}`));
    }
    handlers.onClose();
  });
  return {
    sendInput(event) {
      if (closed) return;
      const commands = mapper.commandsFor(event);
      for (const line of commands) duplex.writeLine(line);
    },
    setClipboard(text) {
      if (closed) return;
      if (typeof text !== "string" || text.length > 65_536) return;
      duplex.writeLine("clipboard " + Buffer.from(text, "utf8").toString("base64"));
    },
    configure(next) {
      if (closed) return;
      current = normalizeLiveConfig({ ...current, ...next }, current);
      // 旧行协议只有 3 个参数；指定了 codec 时追加第 4 个参数（helper 兼容缺省 jpeg）
      duplex.writeLine(
        `config ${current.scale} ${current.fps} ${current.quality}` +
          (current.codec ? ` ${current.codec}` : ""),
      );
    },
    close() {
      if (closed) return;
      try {
        duplex.writeLine("stop");
      } catch {
        // 进程/流可能已经断开
      }
      duplex.close();
      closed = true;
    },
  };
}

/** 启动本机常驻子进程（Windows PowerShell live.ps1）并包装成实时流 */
export function createLiveProcessStream(options: {
  command: string;
  args: string[];
  config: ComputerLiveConfig;
  handlers: ComputerLiveStreamHandlers;
  cwd?: string;
}): ComputerLiveStream {
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(options.command, options.args, {
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      ...(options.cwd ? { cwd: options.cwd } : {}),
    });
  } catch (error) {
    const wrapped = new Error(
      `无法启动实时桌面进程：${error instanceof Error ? error.message : String(error)}`,
    );
    queueMicrotask(() => {
      options.handlers.onError(wrapped);
      options.handlers.onClose();
    });
    return {
      sendInput() {},
      configure() {},
      close() {},
    };
  }
  let stderrTail = "";
  let dataListener: ((chunk: Buffer) => void) | undefined;
  let errorListener: ((error: Error) => void) | undefined;
  let closeListener: ((detail?: { code?: number | null; stderr?: string }) => void) | undefined;
  child.stderr?.on("data", (chunk) => {
    stderrTail = (stderrTail + String(chunk)).slice(-2000);
  });
  child.stdout?.on("data", (chunk: Buffer) => dataListener?.(chunk));
  child.on("error", (error) => {
    errorListener?.(new Error(`实时桌面进程错误：${error.message}`));
  });
  child.on("close", (code) => {
    closeListener?.({ code, stderr: stderrTail });
  });
  child.stdin?.on("error", () => undefined);
  const duplex: LiveDuplex = {
    writeLine(line) {
      if (!child.stdin || child.stdin.destroyed || !child.stdin.writable) return;
      child.stdin.write(line + "\n");
    },
    close() {
      try {
        child.stdin?.end();
      } catch {
        // 已关闭
      }
      try {
        child.kill();
      } catch {
        // 进程已退出
      }
    },
    onData(callback) {
      dataListener = callback;
    },
    onError(callback) {
      errorListener = callback;
    },
    onClose(callback) {
      closeListener = callback;
    },
  };
  return createLiveStreamFromDuplex(duplex, options.config, options.handlers);
}
