import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { ComputerFrameMeta, ComputerInputEvent } from "@hl/contracts";
import { InputError } from "../tools/input.ts";
import { getComputerBackend, type ComputerBackend, type ComputerScriptName } from "./backend.ts";

/** 右侧远程桌面面板按帧拉取截图；默认缩放以控制带宽。 */
export async function captureComputerFrame(options: {
  backend?: ComputerBackend;
  scale?: number;
  format?: "jpeg" | "png";
  timeoutMs?: number;
  signal?: AbortSignal;
} = {}): Promise<{ data: Buffer; meta: ComputerFrameMeta }> {
  const backend = options.backend ?? getComputerBackend();
  const rawScale = options.scale ?? 0.5;
  const scale = Math.min(1, Math.max(0.1, Number.isFinite(rawScale) ? rawScale : 0.5));
  const format = options.format === "png" ? "png" : "jpeg";
  const extension = format === "jpeg" ? "jpg" : "png";
  const dir = path.join(backend.stateDir, "live");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `frame-${randomUUID()}.${extension}`);
  try {
    // macOS 本机后端走平台无关的动作接口（没有 PowerShell capture.ps1）；
    // 其他后端保持原有 runPs 路径。
    const result =
      backend.platform === "darwin" && typeof backend.execute === "function"
        ? await backend.execute(
            { kind: "screenshot", outPath: file, scale },
            { timeoutMs: options.timeoutMs ?? 20_000, signal: options.signal },
          )
        : await backend.runPs(
            "capture.ps1",
            { outPath: file, scale },
            { timeoutMs: options.timeoutMs ?? 20_000, signal: options.signal },
          );
    const data = await readFile(file);
    const offset = Array.isArray(result.virtual_offset)
      ? (result.virtual_offset as unknown[]).map((value) => Number(value) || 0)
      : [0, 0];
    const screenWidth = Number(result.screenWidth) || 0;
    const metaScale = screenWidth > 0 ? (Number(result.width) || 0) / screenWidth : Number(result.scale) || scale;
    return {
      data,
      meta: {
        width: Math.max(0, Number(result.width) || 0),
        height: Math.max(0, Number(result.height) || 0),
        virtualOffset: [offset[0] ?? 0, offset[1] ?? 0],
        scale: metaScale,
        mime: format === "jpeg" ? "image/jpeg" : "image/png",
        bytes: data.length,
        capturedAt: new Date().toISOString(),
      },
    };
  } finally {
    await rm(file, { force: true }).catch(() => undefined);
  }
}

function finite(value: unknown, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new InputError(`${label} must be a finite number`);
  }
  return value;
}

function text(value: unknown, label: string, max: number): string {
  if (typeof value !== "string" || !value.length) {
    throw new InputError(`${label} must be a non-empty string`);
  }
  if (value.length > max) throw new InputError(`${label} is too long`);
  return value;
}

/** 把面板输入事件翻译成现有 input.ps1 协议；服务端强制校验，前端禁用只是 UI 行为。 */
export function computerInputPayload(
  event: ComputerInputEvent,
  settings: { scrollUnits?: number; typingIntervalMs?: number } = {},
): { script: ComputerScriptName; payload: Record<string, unknown> } {
  if (!event || typeof event !== "object") throw new InputError("invalid input event");
  switch (event.type) {
    case "move":
      return {
        script: "input.ps1",
        payload: { action: "move", coordinate: [finite(event.x, "x"), finite(event.y, "y")] },
      };
    case "down":
    case "up":
      if (event.button !== "left" && event.button !== "right" && event.button !== "middle") {
        throw new InputError("button must be left, right or middle");
      }
      return {
        script: "input.ps1",
        payload: {
          action: event.type === "down" ? "mousedown" : "mouseup",
          coordinate: [finite(event.x, "x"), finite(event.y, "y")],
          button: event.button,
        },
      };
    case "click": {
      if (event.button !== "left" && event.button !== "right" && event.button !== "middle") {
        throw new InputError("button must be left, right or middle");
      }
      const action2 =
        event.button === "right"
          ? "right_click"
          : event.button === "middle"
            ? "middle_click"
            : event.double === true
              ? "double_click"
              : "click";
      return {
        script: "input.ps1",
        payload: {
          action: "click",
          coordinate: [finite(event.x, "x"), finite(event.y, "y")],
          action2,
        },
      };
    }
    case "drag":
      if (!Array.isArray(event.from) || !Array.isArray(event.to)) {
        throw new InputError("drag requires from/to coordinates");
      }
      return {
        script: "input.ps1",
        payload: {
          action: "drag",
          from: [finite(event.from[0], "from.x"), finite(event.from[1], "from.y")],
          to: [finite(event.to[0], "to.x"), finite(event.to[1], "to.y")],
        },
      };
    case "scroll": {
      if (!["up", "down", "left", "right"].includes(event.direction)) {
        throw new InputError("scroll direction must be up/down/left/right");
      }
      const requested = event.clicks ?? settings.scrollUnits ?? 1;
      const clicks = Math.min(20, Math.max(1, Math.round(finite(requested, "clicks"))));
      return {
        script: "input.ps1",
        payload: {
          action: "scroll",
          coordinate: [finite(event.x, "x"), finite(event.y, "y")],
          direction: event.direction,
          clicks,
        },
      };
    }
    case "wheel": {
      const x = finite(event.x, "x");
      const y = finite(event.y, "y");
      const dx = event.deltaX === undefined ? 0 : finite(event.deltaX, "deltaX");
      const dy = event.deltaY === undefined ? 0 : finite(event.deltaY, "deltaY");
      if (dx === 0 && dy === 0) throw new InputError("wheel requires deltaX or deltaY");
      const [direction, delta] =
        Math.abs(dy) >= Math.abs(dx)
          ? [dy > 0 ? "down" : "up", Math.abs(dy)]
          : [dx > 0 ? "right" : "left", Math.abs(dx)];
      const clicks = Math.min(20, Math.max(1, Math.round(delta / 100)));
      return {
        script: "input.ps1",
        payload: { action: "scroll", coordinate: [x, y], direction, clicks },
      };
    }
    case "keys":
      if (!Array.isArray(event.keys) || event.keys.length === 0 || event.keys.length > 12) {
        throw new InputError("keys must be an array of 1..12 key names");
      }
      if (event.keys.some((key) => typeof key !== "string" || !key.length || key.length > 32)) {
        throw new InputError("invalid key name");
      }
      return { script: "input.ps1", payload: { action: "keypress", keys: [...event.keys] } };
    case "keydown":
    case "keyup":
      if (!Array.isArray(event.keys) || event.keys.length === 0 || event.keys.length > 12) {
        throw new InputError("keys must be an array of 1..12 key names");
      }
      if (event.keys.some((key) => typeof key !== "string" || !key.length || key.length > 32)) {
        throw new InputError("invalid key name");
      }
      return {
        script: "input.ps1",
        payload: {
          action: event.type === "keydown" ? "keydown" : "keyup",
          keys: [...event.keys],
        },
      };
    case "text":
      return {
        script: "input.ps1",
        payload: {
          action: "type",
          text: text(event.text, "text", 2000),
          typingIntervalMs: Math.min(
            500,
            Math.max(0, Math.round(finite(settings.typingIntervalMs ?? 0, "typingIntervalMs"))),
          ),
        },
      };
    default:
      throw new InputError("unsupported input event type");
  }
}
