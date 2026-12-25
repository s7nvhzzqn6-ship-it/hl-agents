import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { mergeUsage } from "@hl/ai";
import type { ImageInput, Provider, Usage, UsageCall } from "@hl/ai";
import type { Tool, ToolContext, ToolResult, ToolRisk } from "@hl/agent-core";
import {
  DEFAULT_COMPUTER_SETTINGS,
  type ComputerDoctorView,
  type ComputerToolMode,
  type ComputerUseMode,
  type ComputerUseSettingsView,
} from "@hl/contracts";
import {
  asObject,
  fail,
  InputError,
  optionalBoolean,
  optionalNumber,
  requiredString,
} from "../tools/input.ts";
import { PathFailure, resolveWorkspacePath } from "../tools/paths.ts";
import {
  createComputerBackend,
  ComputerError,
  executeComputerAction,
  getComputerBackend,
  type ComputerAction,
  type ComputerBackend,
  type GuardPayload,
} from "./backend.ts";
import { getLocalOcr, type LocalOcrRecognizer, type OcrLine } from "./local-ocr.ts";

const COORD_DESCRIPTION =
  "截图图片上的像素坐标 [x, y]：直接按 computer_screenshot / computer_batch 附带截图的像素量取，工具层会自动换算到屏幕点击坐标（含截图缩放与 region 偏移）；没有最近截图时按虚拟屏像素处理";

/** 观测类工具（只读）；readonly 模式下全部允许 */
const READONLY_TOOLS = new Set([
  "computer_screenshot",
  "computer_get_cursor_position",
  "computer_wait",
  "computer_snapshot",
  "computer_list_windows",
  "computer_doctor",
  "computer_browser",
  "computer_stop",
  "computer_locate_text",
]);

/** 急停后仍可调用的工具：只有自检能告诉用户为什么其他调用都被拒绝 */
const STOP_EXEMPT_TOOLS = new Set(["computer_doctor"]);

/** 观测工具会读取屏幕 / 控件内容；approveObserve 开启时 manual 模式下也需要批准 */
const OBSERVE_TOOLS = new Set([
  "computer_screenshot",
  "computer_snapshot",
  "computer_list_windows",
  "computer_get_cursor_position",
  "computer_browser",
  "computer_doctor",
  "computer_locate_text",
  "computer_click_text",
]);

/** lite 分档保留的常用工具（其余仍需把 toolMode 设为 all 才注册） */
const LITE_TOOLS = new Set([
  "computer_screenshot",
  "computer_batch",
  "computer_snapshot",
  "computer_click",
  "computer_type",
  "computer_keypress",
  "computer_scroll",
  "computer_wait",
  "computer_get_cursor_position",
  "computer_stop",
  "computer_set_mode",
  "computer_locate_text",
  "computer_click_text",
]);

/** 内联图片上限：与附件 / image_view 的 8MB 保持一致，留一点余量 */
const MAX_INLINE_IMAGE_BYTES = 7 * 1024 * 1024;
/** 默认截图的最大边长：超过会被视觉模型内部缩小，模型按缩小后的像素给坐标就会整体偏移 */
const MAX_VISION_SCREENSHOT_EDGE = 1280;
/** 默认发给模型的最大边长：先自己缩到这个尺寸，避免供应商再次缩放导致提示里的换算倍数失真 */
const MAX_DELIVERED_IMAGE_EDGE = 1600;
/** 默认截图目录保留最近多少张 */
const MAX_KEPT_SCREENSHOTS = 30;

/** 帧变化门控：同一 Bot / 同一取景参数下，画面未变时不重复把图片发给模型 */
const frameGates = new Map<string, { hash: string; at: number }>();
const FRAME_GATE_TTL_MS = 60_000;

/** 从实际图片字节读取像素尺寸（PNG/JPEG），避免把后端报告的坐标空间误当成图片尺寸 */
function readImageSize(data: Buffer): { width: number; height: number } | undefined {
  if (data.length >= 24 && data[0] === 0x89 && data.toString("ascii", 1, 4) === "PNG") {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (data.length >= 4 && data[0] === 0xff && data[1] === 0xd8) {
    let offset = 2;
    while (offset + 9 < data.length) {
      if (data[offset] !== 0xff) {
        offset += 1;
        continue;
      }
      let marker = data[offset + 1]!;
      while (marker === 0xff) {
        offset += 1;
        marker = data[offset + 1]!;
      }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
        offset += 2;
        continue;
      }
      if (marker === 0xda) break;
      const segmentLength = data.readUInt16BE(offset + 2);
      if (segmentLength < 2) break;
      if (
        [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(
          marker,
        )
      ) {
        return { width: data.readUInt16BE(offset + 7), height: data.readUInt16BE(offset + 5) };
      }
      offset += 2 + segmentLength;
    }
  }
  return undefined;
}

/** 跨工具调用的按住状态；停止时统一释放，避免键卡住 */
const heldInputs = new Set<string>();
/** 行命令解析结果转平台无关动作，供 executeBatch 一次下发 */
function parsedToAction(parsed: { name: string; input: Record<string, unknown> }, outPath: string, typingIntervalMs = 0): ComputerAction | null {
  const input = parsed.input;
  const point = (value: unknown): [number, number] | null =>
    Array.isArray(value) && value.length === 2 && value.every(Number.isFinite)
      ? [Number(value[0]), Number(value[1])]
      : null;
  switch (parsed.name) {
    case "computer_screenshot":
      // no_context 截图只留档、不内联，必须走工具层逐条路径才能跳过图片回传
      if (input.no_context === true) return null;
      return { kind: "screenshot", outPath, scale: typeof input.scale === "number" ? input.scale : 1, maxEdge: MAX_DELIVERED_IMAGE_EDGE, ...(Array.isArray(input.region) ? { region: input.region.map(Number) } : {}) };
    case "computer_click": {
      const coordinate = point(input.coordinate);
      return coordinate ? { kind: "click", coordinate, action2: typeof input.action === "string" ? input.action : "click" } : null;
    }
    case "computer_keypress":
      return Array.isArray(input.keys) ? { kind: "keypress", keys: input.keys.map(String) } : null;
    case "computer_scroll": {
      const coordinate = point(input.coordinate);
      return coordinate ? { kind: "scroll", coordinate, direction: typeof input.direction === "string" ? input.direction : "down", clicks: typeof input.clicks === "number" ? input.clicks : 1 } : null;
    }
    case "computer_move_mouse": {
      const coordinate = point(input.coordinate);
      return coordinate ? { kind: "moveMouse", coordinate } : null;
    }
    case "computer_type":
      return typeof input.text === "string" && input.text.length > 0
        ? { kind: "type", text: input.text, sendEnter: input.send_enter === true, typingIntervalMs: Math.max(0, Math.round(typingIntervalMs)) }
        : null;
    case "computer_wait": {
      const ms = typeof input.ms === "number" ? input.ms : null;
      return ms !== null ? { kind: "wait", condition: { ms }, timeoutMs: ms + 1000, ms } : null;
    }
    default:
      return null;
  }
}

/** 危险上下文检测（模型外、确定性）：仅看动作参数文本，不看模型自述 */
const CRITICAL_DANGER =
  /支付|付款|转账|交易|银行卡|信用卡|密码|口令|验证码|身份证|私钥|secret|password|passphrase|payment|paypal|transfer|cvv|bank account/i;
const SENSITIVE_DANGER =
  /发送|提交|发布|删除|清空|下单|购买|订单|投递|send|submit|delete|remove|publish|order|confirm/i;
const CONTROL_KEYS = new Set([
  "ctrl", "control", "shift", "alt", "option", "win", "super", "cmd", "command", "meta", "enter", "return",
  "tab", "esc", "escape", "space", "backspace", "delete", "home", "end", "up", "down",
  "left", "right", "pageup", "pagedown", "capslock",
  "add", "subtract", "multiply", "divide", "decimal",
]);

export type DangerLevel = "none" | "sensitive" | "critical";
export interface DangerAssessment {
  level: DangerLevel;
  reasons: string[];
  key: string;
}

const dangerDenials = new Map<string, number>();
const dangerApprovals = new Set<string>();
/** 用户在 /computer 或 UI 里针对某个具体动作显式批准一次 */
export function approveDangerKey(key: string): void {
  if (key) dangerApprovals.add(key);
}
/** 硬停止后清掉危险动作的拒绝计数与一次性批准 */
export function resetDangerState(): void {
  dangerDenials.clear();
  dangerApprovals.clear();
}

/** 危险上下文评估：支付/凭证为 critical，发送/提交/删除为 sensitive */
export function assessDanger(toolName: string, input: Record<string, unknown>): DangerAssessment {
  const key = createHash("sha1")
    .update(toolName + ":" + JSON.stringify(input ?? {}))
    .digest("hex")
    .slice(0, 12);
  const none: DangerAssessment = { level: "none", reasons: [], key };
  const pieces: string[] = [];
  // 只检查承载自然语言语义的字段；keys / key 是物理按键名（如 delete、enter），不是文本
  for (const field of ["text", "value", "target"]) {
    const value = input[field];
    if (typeof value === "string") pieces.push(value);
    else if (Array.isArray(value)) pieces.push(value.map(String).join(" "));
  }
  const text = pieces.join(" ").slice(0, 4000);
  // 组合键里 Ctrl+Enter / Cmd+Enter 等同于提交（按键名不参与文本正则，这里单独判断）
  const rawKeys = Array.isArray(input.keys)
    ? input.keys.map(String)
    : typeof input.keys === "string"
      ? [input.keys]
      : [];
  const normalizedKeys = rawKeys.map((key) => key.toLowerCase());
  const keys = normalizedKeys.join("+");
  const submitModifier = normalizedKeys.some((key) =>
    ["ctrl", "control", "cmd", "command"].includes(key),
  );
  const enterKey = normalizedKeys.some((key) => key === "enter" || key === "return");
  if (enterKey && submitModifier) {
    return { level: "sensitive", reasons: ["提交快捷键 " + keys], key };
  }
  if (!text) return none;
  if (CRITICAL_DANGER.test(text)) {
    return { level: "critical", reasons: ["文本命中支付/凭证类敏感上下文"], key };
  }
  if (SENSITIVE_DANGER.test(text)) {
    return { level: "sensitive", reasons: ["文本命中发送/提交/删除类上下文"], key };
  }
  return none;
}

/** 后台模式：只允许不移动指针、不抢前台的控件动作 */
const BACKGROUND_BLOCKED_TOOLS = new Set([
  "computer_click", "computer_type", "computer_keypress", "computer_scroll",
  "computer_drag", "computer_move_mouse", "computer_hold", "computer_release",
  "computer_click_text",
]);
const BACKGROUND_CONTROL_TOOLS = new Set([
  "computer_invoke", "computer_set_value", "computer_focus",
]);
const NORMALIZED_COORD_FIELDS = [
  "coordinate", "from", "to", "start_coordinate", "end_coordinate",
];
/** 坐标取自截图画面的指针类工具：按最近一张截图的图片像素给坐标，工具层换算到点击坐标空间 */
const FRAME_COORD_TOOLS = new Set([
  "computer_click", "computer_drag", "computer_move_mouse", "computer_scroll",
]);
/** 最近一张发给模型的截图：图片像素与点击坐标空间的对应关系 */
interface ScreenFrame {
  turnId: string;
  /** 截图区域的点击坐标空间尺寸 */
  width: number;
  height: number;
  /** 截图区域左上角在点击坐标空间中的位置（region 裁剪时非零） */
  offsetX: number;
  offsetY: number;
  /** 实际发给模型的图片像素尺寸 */
  imageWidth: number;
  imageHeight: number;
}


export interface ComputerToolsOptions {
  botId: string;
  /** 实时读取全局电脑操作设置；每次门禁与调用都会重新读取 */
  getConfig: () => ComputerUseSettingsView | Partial<ComputerUseSettingsView>;
  /** 该 Bot 是否已通过 /computer 批准（manual 模式使用） */
  isApproved: () => boolean;
  /** 动作级显式批准；未提供时以 manual 模式 + /computer 批准作为显式批准 */
  isDangerApproved?: (request: {
    tool: string;
    input: Record<string, unknown>;
    level: DangerLevel;
    reasons: string[];
  }) => Promise<boolean> | boolean;
  /** computer_set_mode 写回全局设置；未提供时该工具拒绝执行 */
  setMode?: (mode: ComputerUseMode) => Promise<void>;
  /** 测试注入；缺省使用宿主共享后端 */
  backend?: ComputerBackend;
  /** 测试注入 CDP 请求 */
  fetchJson?: (url: string, init?: { signal?: AbortSignal }) => Promise<unknown>;
  /** 默认截图存到工作区 .hl/screenshots；remote 工作区应传 false，存到本机状态目录 */
  screenshotInWorkspace?: boolean;
  /** 快模型（视觉定位）：由宿主注入；缺省时定位工具返回明确错误 */
  fastVision?: {
    provider: Provider;
    model: string;
    /** 模型条目账单名；缺省用 model */
    name?: string;
    /** 每次视觉定位调用的用量回调 */
    onUsage?: (call: UsageCall) => void;
  };
  /** 本地 OCR 定位（RapidOCR）；缺省使用内置常驻子进程；传 false 可关闭（测试用） */
  localOcr?: LocalOcrRecognizer | false;
}

type RunInput = Record<string, unknown>;
type ToolHandler = (input: RunInput, ctx: ToolContext) => Promise<ToolResult>;

function shortId(id: string): string {
  return id
    .replace("hwnd=", "h=")
    .replace("|role=", "|r=")
    .replace("|name=", "|n=")
    .replace("|nth=", "|i=")
    .replace("|auto=", "|a=");
}

interface UiFocusInfo {
  role?: string;
  name?: string;
  value?: string | null;
}

interface UiStateSummary {
  window?: { handle?: number; title?: string };
  focus?: UiFocusInfo | null;
}

const SUMMARY_VALUE_FULL_LIMIT = 120;

function truncateForSummary(value: string, max = 80): string {
  const flat = value.replace(/[\r\n]+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** 长文本只保留首尾片段，避免把整篇文档贴进上下文 */
function excerptHeadTail(value: string, head = 60, tail = 30): string {
  const flat = value.replace(/[\r\n]+/g, " ").trim();
  if (flat.length <= head + tail + 1) return flat;
  return `${flat.slice(0, head)}…${flat.slice(-tail)}`;
}

function asUiFocusInfo(raw: unknown): UiFocusInfo | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  return {
    ...(typeof r.role === "string" ? { role: r.role } : {}),
    ...(typeof r.name === "string" ? { name: r.name } : {}),
    ...(r.value === null || typeof r.value === "string"
      ? { value: r.value as string | null }
      : r.value !== undefined
        ? { value: String(r.value) }
        : {}),
  };
}

function asUiStateSummary(raw: unknown): UiStateSummary | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const winRaw = r.window;
  const win =
    winRaw && typeof winRaw === "object" && !Array.isArray(winRaw)
      ? (winRaw as Record<string, unknown>)
      : undefined;
  const focus = asUiFocusInfo(r.focus);
  const result: UiStateSummary = {};
  if (win) {
    result.window = {
      ...(typeof win.handle === "number" && Number.isFinite(win.handle) ? { handle: win.handle } : {}),
      ...(typeof win.title === "string" ? { title: win.title } : {}),
    };
  }
  if (focus !== undefined) result.focus = focus;
  if (!result.window && result.focus === undefined) return undefined;
  return result;
}

function formatUiFocusLabel(focus: UiFocusInfo | null | undefined): string {
  if (!focus) return "（无焦点控件）";
  const role = focus.role ? `[${focus.role}] ` : "";
  const name = focus.name || "(未命名)";
  return `${role}${name}`;
}

function formatUiFocus(focus: UiFocusInfo | null | undefined): string {
  if (!focus) return "（无焦点控件）";
  const rawValue = focus.value === null || focus.value === undefined ? "" : String(focus.value);
  const flatValue = rawValue.replace(/[\r\n]+/g, " ").trim();
  let value = "";
  if (flatValue) {
    value =
      flatValue.length > SUMMARY_VALUE_FULL_LIMIT
        ? ` 文本/值=${excerptHeadTail(flatValue)}（共 ${flatValue.length} 字符）`
        : ` 文本/值=${flatValue}`;
  }
  return `${formatUiFocusLabel(focus)}${value}`;
}

/** 超长焦点文本的变化用首尾片段 / 追加片段概括，避免每步回传整篇文档 */
function formatLongValueChange(
  before: string | null | undefined,
  after: string | null | undefined,
): string | null {
  const normB = String(before ?? "").replace(/[\r\n]+/g, " ").trim();
  const normA = String(after ?? "").replace(/[\r\n]+/g, " ").trim();
  if (normB.length <= SUMMARY_VALUE_FULL_LIMIT && normA.length <= SUMMARY_VALUE_FULL_LIMIT) {
    return null;
  }
  if (!normB) {
    if (!normA) return null;
    return `文本 已写入「${excerptHeadTail(normA)}」（共 ${normA.length} 字符）`;
  }
  if (!normA) {
    return `文本 已清空（原共 ${normB.length} 字符）`;
  }
  if (normA.startsWith(normB)) {
    const added = normA.slice(normB.length).trim();
    return `文本 已追加「${truncateForSummary(added, 60)}」（共 ${normA.length} 字符，尾部：「${normA.slice(-30)}」）`;
  }
  if (normB.startsWith(normA)) {
    const removed = normB.slice(normA.length).trim();
    return `文本 已删除「${truncateForSummary(removed, 60)}」（现共 ${normA.length} 字符）`;
  }
  return `文本 已变化：「${excerptHeadTail(normB)}」 → 「${excerptHeadTail(normA)}」（共 ${normB.length} → ${normA.length} 字符）`;
}

function sameUiFocus(a: UiFocusInfo | null | undefined, b: UiFocusInfo | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  return (
    String(a.role ?? "") === String(b.role ?? "") &&
    String(a.name ?? "") === String(b.name ?? "") &&
    String(a.value ?? "") === String(b.value ?? "")
  );
}

function buildChangeSummary(
  before: UiStateSummary | undefined,
  after: UiStateSummary | undefined,
): { text: string; meta: Record<string, unknown> } {
  const beforeTitle = before?.window?.title;
  const afterTitle = after?.window?.title ?? beforeTitle;
  let titleLine: string;
  let titleChanged: boolean | undefined;
  if (beforeTitle !== undefined && afterTitle !== undefined) {
    titleChanged = beforeTitle !== afterTitle;
    titleLine = titleChanged
      ? `标题：已变化：「${beforeTitle || "(无标题)"}」 → 「${afterTitle || "(无标题)"}」`
      : `标题：未变化（${afterTitle || "(无标题)"}）`;
  } else if (afterTitle !== undefined) {
    titleLine = `标题：${afterTitle || "(无标题)"}（缺少操作前标题，无法判断是否变化）`;
  } else {
    titleLine = "标题：未检测到（缺少前后窗口信息）";
  }
  const beforeFocus = before?.focus;
  const afterFocus = after?.focus;
  let focusLine: string;
  let focusChanged: boolean | undefined;
  if (beforeFocus === undefined && afterFocus === undefined) {
    focusLine = "焦点控件：未检测到（控件树未返回焦点信息）";
  } else {
    const normBefore = beforeFocus ?? null;
    const normAfter = afterFocus ?? null;
    focusChanged = !sameUiFocus(normBefore, normAfter);
    const longChange = focusChanged
      ? formatLongValueChange(normBefore?.value, normAfter?.value)
      : null;
    if (focusChanged && longChange) {
      const beforeLabel = formatUiFocusLabel(normBefore);
      const afterLabel = formatUiFocusLabel(normAfter);
      const label = beforeLabel === afterLabel ? afterLabel : `${beforeLabel} → ${afterLabel}`;
      focusLine = `焦点控件：已变化（${label}，${longChange}）`;
    } else {
      focusLine = focusChanged
        ? `焦点控件：已变化（${formatUiFocus(normBefore)} → ${formatUiFocus(normAfter)}）`
        : `焦点控件：未变化（${formatUiFocus(normAfter)}）`;
    }
  }
  return {
    text: `变化摘要：\n${titleLine}\n${focusLine}`,
    meta: {
      title: { before: beforeTitle ?? null, after: afterTitle ?? null, changed: titleChanged ?? null },
      focus: {
        before: beforeFocus ?? null,
        after: afterFocus ?? null,
        changed: focusChanged ?? null,
      },
    },
  };
}

function changeSummaryFromResult(res: Record<string, unknown>): {
  text: string;
  meta: Record<string, unknown>;
} {
  const raw = res.state;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const state = raw as Record<string, unknown>;
    const before = asUiStateSummary(state.before);
    const after = asUiStateSummary(state.after);
    if (before || after) {
      const change = buildChangeSummary(before, after);
      return { text: change.text, meta: { ...change.meta, available: true } };
    }
  }
  return {
    text: "变化摘要：\n标题：未检测到（当前后端未返回操作前后界面状态）\n焦点控件：未检测到（当前后端未返回操作前后界面状态）",
    meta: {
      title: { before: null, after: null, changed: null },
      focus: { before: null, after: null, changed: null },
      available: false,
    },
  };
}

/** 去掉行式命令里用于包住文本的引号 */
function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** 解析快模型返回的图片像素坐标（容忍 JSON / 代码围栏 / 数组） */
function parseLocatedPoint(raw: string): { x: number; y: number } | null {
  const text = raw.trim();
  const brace = /\{[\s\S]*\}/.exec(text);
  if (brace) {
    try {
      const obj = JSON.parse(brace[0]) as Record<string, unknown>;
      const x = Number(obj.x);
      const y = Number(obj.y);
      if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
    } catch {
      // 继续用正则兜底
    }
  }
  const pair =
    /"?x"?\s*[:=]\s*(-?\d+(?:\.\d+)?)[\s,;]+"?y"?\s*[:=]\s*(-?\d+(?:\.\d+)?)/i.exec(text);
  if (pair) {
    const x = Number(pair[1]);
    const y = Number(pair[2]);
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  }
  const arr = /\[\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\]/.exec(text);
  if (arr) {
    const x = Number(arr[1]);
    const y = Number(arr[2]);
    if (Number.isFinite(x) && Number.isFinite(y)) return { x, y };
  }
  return null;
}

/** 在本地 OCR 识别行里挑出与目标最匹配的一行：精确匹配优先，其次互相包含（更短更贴近优先）。 */
function matchOcrLine(lines: OcrLine[], target: string): { line: OcrLine; exact: boolean } | null {
  const norm = (value: string): string => value.toLowerCase().replace(/\s+/g, "");
  const want = norm(target);
  if (!want) return null;
  const items = lines
    .map((line) => ({ line, text: norm(line.text) }))
    .filter((item) => item.text.length > 0);
  const exact = items.filter((item) => item.text === want);
  const pool =
    exact.length > 0
      ? exact
      : items.filter(
          (item) =>
            item.text.includes(want) || (item.text.length >= 2 && want.includes(item.text)),
        );
  if (pool.length === 0) return null;
  const score = (item: { line: OcrLine; text: string }): number =>
    item.line.score / (exact.length > 0 ? 1 : 1 + item.text.length * 0.05);
  const best = [...pool].sort((a, b) => score(b) - score(a))[0]!;
  return { line: best.line, exact: exact.length > 0 };
}

/**
 * 本地即时命令：用户直接输入的电脑操作命令不调用模型。
 * 单行保持原语义；多行（2..12 行，可带结尾 done）且每行都是合法行命令时，
 * 合并成一条 computer_batch 一次执行（对标开源项目 instant commands 的零模型往返短路）。
 */
export function parseLocalComputerCommand(
  input: string,
): { name: string; input: Record<string, unknown> } | null {
  const single = parseComputerActionLine(input.trim());
  if (single) return single;
  const lines = input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length < 2 || lines.length > 12) return null;
  const commands = lines[lines.length - 1] === "done" ? lines.slice(0, -1) : lines;
  if (commands.length === 0) return null;
  if (!commands.every((line) => parseComputerActionLine(line) !== null)) return null;
  return { name: "computer_batch", input: { commands } };
}

/** 解析一行流式动作命令；返回可直接交给 AgentRuntime 执行的工具调用 */
export function parseComputerActionLine(
  line: string,
): { name: string; input: Record<string, unknown> } | null {
  const raw = line.trim();
  if (!raw || raw.length > 4000 || raw.startsWith("#") || raw === "done") return null;
  const match = /^([a-z_]+)(?:\s+([\s\S]*))?$/.exec(raw);
  if (!match) return null;
  const command = match[1] as string;
  const rest = (match[2] ?? "").trim();
  // 数字前的 @ 表示 0..1000 归一化坐标；文本里的 @（邮箱等）不会触发
  const normalized = /@\s*-?\d/.test(rest);
  const cleaned = normalized ? rest.replace(/@/g, "") : rest;
  const tokens = cleaned ? cleaned.split(/\s+/) : [];
  const numbers = (count: number): number[] | null => {
    if (tokens.length !== count) return null;
    const values = tokens.map((token) => Number(token));
    if (values.some((value) => !Number.isFinite(value))) return null;
    if (normalized && values.some((value) => value < 0 || value > 1000)) return null;
    return values;
  };
  const coordInput = (values: number[]): Record<string, unknown> =>
    normalized ? { normalized: true } : {};
  const point = (): [number, number] | null => {
    const values = numbers(2);
    return values ? [values[0] as number, values[1] as number] : null;
  };
  const element = (text: string): { target: string; rest: string } | null => {
    const m = /^#(\d+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    return m ? { target: `#${m[1]}`, rest: (m[2] ?? "").trim() } : null;
  };
  switch (command) {
    case "click":
    case "right_click":
    case "double_click": {
      // click #N：按 computer_snapshot 返回的元素编号（#1、#2…）点击控件中心
      const el = element(rest);
      if (el && !el.rest) {
        return {
          name: "computer_click",
          input: { target: el.target, ...(command === "click" ? {} : { action: command }) },
        };
      }
      const coordinate = point();
      if (!coordinate) return null;
      return {
        name: "computer_click",
        input: {
          coordinate,
          ...coordInput(coordinate),
          ...(command === "click" ? {} : { action: command }),
        },
      };
    }
    case "move": {
      const coordinate = point();
      return coordinate
        ? { name: "computer_move_mouse", input: { coordinate, ...coordInput(coordinate) } }
        : null;
    }
    case "locate": {
      const text = unquote(rest);
      return text && text.length <= 200
        ? { name: "computer_locate_text", input: { text } }
        : null;
    }
    case "click_text": {
      const text = unquote(rest);
      return text && text.length <= 200
        ? { name: "computer_click_text", input: { text } }
        : null;
    }
    case "type": {
      const el = element(rest);
      if (el) {
        const value = unquote(el.rest);
        return value && value.length <= 2000
          ? { name: "computer_set_value", input: { target: el.target, value } }
          : null;
      }
      const text = unquote(rest);
      return text && text.length <= 2000 ? { name: "computer_type", input: { text } } : null;
    }
    case "press": {
      const el = element(rest);
      if (el) return { name: "computer_invoke", input: { target: el.target } };
      const keys = rest.split(/\+/).map((key) => key.trim().toLowerCase()).filter(Boolean);
      if (!keys.length || keys.length > 4) return null;
      if (!keys.every((key) => /^[a-z0-9]$/.test(key) || /^f\d{1,2}$/.test(key) || CONTROL_KEYS.has(key))) {
        return null;
      }
      return { name: "computer_keypress", input: { keys } };
    }
    case "focus": {
      const el = element(rest);
      return el ? { name: "computer_focus", input: { target: el.target } } : null;
    }
    case "hold":
    case "release": {
      if (!rest) return null;
      const tool = command === "hold" ? "computer_hold" : "computer_release";
      const key = rest.toLowerCase();
      if (key === "mouse" || key.startsWith("mouse ")) {
        const button = key === "mouse" ? "left" : key.slice(6).trim();
        if (!["left", "right", "middle"].includes(button)) return null;
        return { name: tool, input: { key: `mouse:${button}` } };
      }
      if (!CONTROL_KEYS.has(key) && !/^[a-z0-9]$/.test(key)) return null;
      return { name: tool, input: { key } };
    }
    case "drag": {
      const nums = numbers(4);
      if (!nums) return null;
      const start: [number, number] = [nums[0] as number, nums[1] as number];
      const end: [number, number] = [nums[2] as number, nums[3] as number];
      return {
        name: "computer_drag",
        input: { start_coordinate: start, end_coordinate: end, ...coordInput(nums) },
      };
    }
    case "scroll": {
      if (tokens.length < 2 || tokens.length > 4) return null;
      const x = Number(tokens[0]);
      const y = Number(tokens[1]);
      if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
      if (normalized && (x < 0 || x > 1000 || y < 0 || y > 1000)) return null;
      const rawDirection = (tokens[2] ?? "down").toLowerCase();
      let direction = "down";
      if (["up", "down", "left", "right"].includes(rawDirection)) {
        direction = rawDirection;
      } else if (Number.isFinite(Number(rawDirection))) {
        const value = Number(rawDirection);
        direction = value < 0 ? "up" : value > 0 ? "down" : "right";
      } else {
        return null;
      }
      const clicksRaw = tokens[3] === undefined ? 1 : Number(tokens[3]);
      if (!Number.isFinite(clicksRaw) || clicksRaw < 1) return null;
      return {
        name: "computer_scroll",
        input: {
          coordinate: [x, y],
          direction,
          // 超过 20 格自动 clamp 到 20，不再整条报非法命令
          clicks: Math.min(20, Math.trunc(clicksRaw)),
          ...coordInput([x, y]),
        },
      };
    }
    case "screenshot":
      if (!rest) return { name: "computer_screenshot", input: {} };
      if (rest === "--no-context") {
        return { name: "computer_screenshot", input: { no_context: true } };
      }
      return null;
    case "snapshot": {
      if (!rest) return { name: "computer_snapshot", input: {} };
      const input: Record<string, unknown> = {};
      const parts = rest.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
      for (let index = 0; index < parts.length; index += 1) {
        const flag = parts[index] as string;
        if (flag === "--depth" || flag === "--nodes" || flag === "--offset" || flag === "--limit") {
          const value = Number(parts[index + 1]);
          if (!Number.isFinite(value) || value < (flag === "--offset" ? 0 : 1)) return null;
          index += 1;
          const key =
            flag === "--depth"
              ? "max_depth"
              : flag === "--nodes"
                ? "max_nodes"
                : flag.slice(2);
          input[key] = Math.trunc(value);
        } else if (flag === "--only") {
          const only = (parts[index + 1] ?? "").toLowerCase();
          if (!["buttons", "inputs", "text"].includes(only)) return null;
          index += 1;
          input.only = only;
        } else if (flag === "--brief") {
          input.brief = true;
        } else if (flag === "--grep") {
          const keyword = unquote(parts[index + 1] ?? "");
          if (!keyword) return null;
          index += 1;
          input.grep = keyword;
        } else {
          return null;
        }
      }
      return { name: "computer_snapshot", input };
    }
    case "windows":
      return rest ? null : { name: "computer_list_windows", input: {} };
    case "cursor":
      return rest ? null : { name: "computer_get_cursor_position", input: {} };
    case "doctor":
      return rest ? null : { name: "computer_doctor", input: {} };
    case "stop":
      return rest ? null : { name: "computer_stop", input: {} };
    case "activate":
    case "close_window": {
      const hwnd = tokens.length === 1 ? Number(tokens[0]) : Number.NaN;
      if (!Number.isFinite(hwnd) || hwnd <= 0) return null;
      return {
        name: command === "activate" ? "computer_activate_window" : "computer_close_window",
        input: { window: hwnd },
      };
    }
    case "move_window": {
      const nums = numbers(5);
      if (!nums) return null;
      const [hwnd, x, y, w, h] = nums;
      return {
        name: "computer_move_window",
        input: { window: hwnd, rect: { x, y, w, h } },
      };
    }
    case "wait": {
      if (tokens.length !== 1) return null;
      const ms = Number(tokens[0]);
      return Number.isFinite(ms) && ms >= 1 && ms <= 600000
        ? { name: "computer_wait", input: { ms } }
        : null;
    }
    default:
      return null;
  }
}

function coordinateArray(value: unknown, key: string): [number, number] {
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    value.some((entry) => typeof entry !== "number" || !Number.isFinite(entry))
  ) {
    throw new InputError(`${key} must be [x, y] numbers`);
  }
  return [value[0] as number, value[1] as number];
}

function numberValue(value: unknown, key: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new InputError(`${key} must be a number`);
  }
  return value;
}

function ok(
  content: string,
  extra: { images?: ImageInput[]; meta?: Record<string, unknown> } = {},
): ToolResult {
  return {
    ok: true,
    content,
    ...(extra.images && extra.images.length > 0 ? { images: extra.images } : {}),
    ...(extra.meta ? { meta: extra.meta } : {}),
  };
}

function failure(error: unknown): ToolResult {
  if (error instanceof ComputerError) return fail(error.code, error.message);
  if (error instanceof InputError) return fail("INVALID_ARGS", error.message);
  if (error instanceof PathFailure) return fail(error.code, error.message);
  return fail(
    "COMPUTER_FAILED",
    `电脑操作失败：${error instanceof Error ? error.message : String(error)}`,
  );
}

function guardPayload(cfg: ComputerUseSettingsView): GuardPayload {
  const minutes = Number(cfg.takeoverMinutes);
  // 0 表示不自动收起；否则至少 1 分钟
  const timeoutMs =
    Number.isFinite(minutes) && minutes > 0 ? Math.max(60_000, minutes * 60_000) : 0;
  return {
    hotkey: cfg.stopHotkey?.trim() || DEFAULT_COMPUTER_SETTINGS.stopHotkey,
    message: cfg.takeoverMessage?.trim() || DEFAULT_COMPUTER_SETTINGS.takeoverMessage,
    hint: "请勿操作鼠标 · 按 {key} 停止",
    timeoutMs,
    visible: cfg.showTakeoverBanner === true,
  };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new ComputerError("COMPUTER_FAILED", "等待已取消"));
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ComputerError("COMPUTER_FAILED", "等待已取消"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function pruneScreenshots(dir: string, keep: number): Promise<void> {
  try {
    const entries = await readdir(dir);
    const shots = entries.filter((name) => /^shot-.*\.(png|jpe?g)$/i.test(name));
    if (shots.length <= keep) return;
    const withTime = await Promise.all(
      shots.map(async (name) => {
        const info = await stat(path.join(dir, name)).catch(() => undefined);
        return { name, mtime: info?.mtimeMs ?? 0 };
      }),
    );
    withTime.sort((a, b) => b.mtime - a.mtime);
    await Promise.all(
      withTime
        .slice(keep)
        .map((entry) => rm(path.join(dir, entry.name), { force: true }).catch(() => undefined)),
    );
  } catch {
    // 清理失败不影响截图结果
  }
}

/**
 * 构造 computer_* 工具组（本机 Windows 后端，或工作区绑定 SSH 远端主机时的远端 Linux 后端；
 * 其余本机平台返回明确的「不支持」错误）。
 * 闭环：computer_screenshot / computer_snapshot 观察 → 键鼠或控件操作 → 再次观察验证。
 */
export function createComputerTools(options: ComputerToolsOptions): Tool[] {
  if (!options || typeof options.getConfig !== "function" || typeof options.isApproved !== "function") {
    throw new Error("createComputerTools: getConfig and isApproved are required");
  }
  const backend = options.backend ?? getComputerBackend();
  const resolveConfig = (): ComputerUseSettingsView => ({
    ...DEFAULT_COMPUTER_SETTINGS,
    ...options.getConfig(),
  });
  /** 本机键鼠拟人化速度倍数（配置缺失时用默认 2 倍速） */
  const resolveInputSpeed = (): number => {
    const value = Number(resolveConfig().inputSpeed);
    return Number.isFinite(value) ? value : DEFAULT_COMPUTER_SETTINGS.inputSpeed;
  };
  /** 最近一次截图的画面尺寸，供归一化坐标换算 */
  const lastFrameSize = new Map<string, { width: number; height: number }>();
  /**
   * 最近一张发给模型的截图与点击坐标空间的对应关系。
   * 屏幕长边超过 MAX_DELIVERED_IMAGE_EDGE 时，发给模型的图片会被等比缩小（如 2560x1600 → 1600x1000），
   * 模型在图上量到的像素不能直接当点击坐标。此前只在结果末尾提示「乘以 1.600」让模型自己换算，
   * 模型经常忽略，点击整体偏到标题栏。现在由工具层统一换算：模型始终按截图图片像素给坐标。
   * 只在同一轮内生效，避免新一轮里把来自窗口列表等处的屏幕坐标误当成图片坐标。
   */
  let frameMap: ScreenFrame | undefined;
  /** 批量执行期间固定用批次开始时的截图：整批坐标都按模型实际看到的那张图换算 */
  let pinnedFrame: ScreenFrame | undefined;
  let pinningFrame = false;
  const frameFor = (ctx: ToolContext): ScreenFrame | undefined => {
    const frame = pinningFrame ? pinnedFrame : frameMap;
    return frame && frame.turnId === ctx.turnId ? frame : undefined;
  };
  const frameIsScaled = (frame: ScreenFrame): boolean =>
    Math.abs(frame.imageWidth - frame.width) > Math.max(1, frame.width * 0.005) ||
    Math.abs(frame.imageHeight - frame.height) > Math.max(1, frame.height * 0.005) ||
    frame.offsetX !== 0 ||
    frame.offsetY !== 0;
  const toClickSpace = (frame: ScreenFrame, value: [number, number]): [number, number] => {
    if (!frameIsScaled(frame)) return value;
    return [
      Math.round(frame.offsetX + (value[0] * frame.width) / frame.imageWidth),
      Math.round(frame.offsetY + (value[1] * frame.height) / frame.imageHeight),
    ];
  };
  const toImageSpace = (frame: ScreenFrame, value: [number, number]): [number, number] => [
    Math.round(((value[0] - frame.offsetX) * frame.imageWidth) / frame.width),
    Math.round(((value[1] - frame.offsetY) * frame.imageHeight) / frame.height),
  ];
  /**
   * 返回给模型看的坐标文本：画面经过缩放时写成图片像素（与模型看到的截图一致），
   * 否则保留点击坐标。这样 locate / cursor / click #N 的结果可以直接拿去 click。
   */
  const pointText = (ctx: ToolContext, value: [number, number]): string => {
    const frame = frameFor(ctx);
    if (!frame || !frameIsScaled(frame)) return `[${value[0]}, ${value[1]}]`;
    const image = toImageSpace(frame, value);
    return `[${image[0]}, ${image[1]}]（截图图片像素）`;
  };
  /** 把按截图图片像素给出的坐标字段换算到点击坐标空间 */
  const applyFrame = <T extends Record<string, unknown>>(name: string, input: T, ctx: ToolContext): T => {
    if (!FRAME_COORD_TOOLS.has(name) || input.normalized === true) return input;
    const frame = frameFor(ctx);
    if (!frame || !frameIsScaled(frame)) return input;
    const converted: Record<string, unknown> = { ...input };
    for (const field of NORMALIZED_COORD_FIELDS) {
      const value = converted[field];
      if (Array.isArray(value) && value.length === 2 && value.every(Number.isFinite)) {
        converted[field] = toClickSpace(frame, [Number(value[0]), Number(value[1])]);
      }
    }
    return converted as T;
  };
  /** 截图结果确实到了模型眼前时，记为后续坐标换算的基准画面 */
  const recordFrame = (ctx: ToolContext, meta: Record<string, unknown>): void => {
    const width = Number(meta.width ?? 0);
    const height = Number(meta.height ?? 0);
    const imageWidth = Number(meta.image_width ?? meta.width ?? 0);
    const imageHeight = Number(meta.image_height ?? meta.height ?? 0);
    const visible = meta.inlined === true || meta.unchanged === true;
    if (meta.no_context === true || !visible || !(width > 0 && height > 0 && imageWidth > 0 && imageHeight > 0)) {
      return;
    }
    const offset = Array.isArray(meta.virtual_offset) ? meta.virtual_offset.map(Number) : [0, 0];
    frameMap = {
      turnId: ctx.turnId,
      width,
      height,
      offsetX: Number(offset[0] ?? 0),
      offsetY: Number(offset[1] ?? 0),
      imageWidth,
      imageHeight,
    };
  };
  /**
   * computer_snapshot 最近一次输出的元素编号表：#1、#2… → locator / 控件中心坐标。
   * 行命令 click #N / press #N / type #N / focus #N 与对应的工具 target 都消费这个编号，
   * 编号过期时明确报错而不是落到错误控件上。
   */
  let snapshotRefs: Array<{ locator: string; name: string; coordinate?: [number, number] }> = [];
  const snapshotRefError = (target: string): ComputerError =>
    new ComputerError(
      "COMPUTER_FAILED",
      `元素编号 ${target} 不存在或已过期：请重新 computer_snapshot（当前有效编号 ${
        snapshotRefs.length > 0 ? `#1..#${snapshotRefs.length}` : "无"
      }）`,
    );
  const resolveLocatorRef = (target: string): string => {
    const match = /^#(\d+)$/.exec(target.trim());
    if (!match) return target;
    const ref = snapshotRefs[Number(match[1]) - 1];
    if (!ref) throw snapshotRefError(target);
    return ref.locator;
  };
  const resolveSnapshotPoint = (
    target: string,
  ): { coordinate: [number, number]; name: string; locator: string } | null => {
    const match = /^#(\d+)$/.exec(target.trim());
    if (!match) return null;
    const ref = snapshotRefs[Number(match[1]) - 1];
    if (!ref) throw snapshotRefError(target);
    if (!ref.coordinate) {
      throw new ComputerError(
        "COMPUTER_FAILED",
        `元素 ${target}（${ref.name || ref.locator}）没有可用的矩形坐标，无法按坐标点击；请改用 press ${target} / focus ${target} 或 click_text`,
      );
    }
    return { coordinate: ref.coordinate, name: ref.name, locator: ref.locator };
  };
  /** 远端状态检查很贵（一次 SSH 往返）：按后端实例做短时缓存，急停与接管检测仍走本地监听 */
  // 缓存的是「在途 Promise」而不是结果：并发动作同时到达时共享同一次远端往返
  const stopCache = new WeakMap<object, { at: number; pending: Promise<boolean> }>();
  const guardCache = new WeakMap<object, { at: number; pending: Promise<unknown> }>();
  const STOP_CACHE_MS = 250;
  const GUARD_CACHE_MS = 5_000;
  const clearGateCaches = (): void => {
    stopCache.delete(backend as object);
    guardCache.delete(backend as object);
  };

  const stoppedError = async (): Promise<ComputerError> => {
    const reason = await backend.stopReason();
    const why: Record<string, string> = {
      timeout: "接管窗口已超时自动急停（无人按停止键）",
      hotkey: "用户按下了停止热键",
      button: "用户点了提示条上的「停止」按钮",
      tool: "调用了 computer_stop 硬停止",
      external: "收到外部停止请求",
      selftest: "自检触发了急停",
      error: "提示条进程异常退出",
    };
    return new ComputerError(
      "COMPUTER_STOPPED",
      `电脑操作已急停：${(reason && why[reason]) || "急停标记仍在"}。` +
        "在对话框输入 /computer 清除急停并恢复，或重启会话。",
    );
  };

  /**
   * 每次调用前的统一门禁：模式 → 批准 → 急停 → 拉起接管提示条。
   * 只读观测工具不弹提示条；有副作用的工具才拉起接管提示条。
   */
  const gate = async (
    toolName: string,
    flags: { readonly?: boolean; ungated?: boolean } = {},
  ): Promise<void> => {
    if (flags.ungated) return;
    const cfg = resolveConfig();
    const readonly = flags.readonly === true || READONLY_TOOLS.has(toolName);
    if (cfg.mode === "disabled") {
      throw new ComputerError(
        "COMPUTER_DISABLED",
        "电脑操作已禁用：请在「全局设置 → 电脑操作」启用并选择模式后再试",
      );
    }
    if ((cfg.mode === "readonly" || cfg.mode === "dry-run" || cfg.mode === "guide") && !readonly) {
      const verb = cfg.mode === "dry-run" ? "干跑模式（未实际执行）" : cfg.mode === "guide" ? "引导模式" : "只读模式";
      throw new ComputerError(
        "COMPUTER_READONLY",
        `电脑操作${verb}：${toolName} 不会执行；仅截图、控件快照、窗口列表、读光标与等待可用`,
      );
    }
    const observeLocked = cfg.approveObserve === true && OBSERVE_TOOLS.has(toolName);
    if (cfg.mode === "manual" && (!readonly || observeLocked) && !options.isApproved()) {
      throw new ComputerError(
        "COMPUTER_APPROVAL_REQUIRED",
        "需要批准：当前为手动批准模式，请在对话框输入 /computer 批准当前 Bot 后再试",
      );
    }
    const cachedStop = stopCache.get(backend as object);
    let stopPending = cachedStop && Date.now() - cachedStop.at < STOP_CACHE_MS ? cachedStop.pending : undefined;
    if (!stopPending) {
      stopPending = backend.isStopped().catch(() => true);
      stopCache.set(backend as object, { at: Date.now(), pending: stopPending });
    }
    const stopped = await stopPending;
    // 只缓存「未急停」；急停后必须每次都重新读，避免 /computer 清除后仍被旧值拒绝
    if (stopped) stopCache.delete(backend as object);
    if (stopped && !STOP_EXEMPT_TOOLS.has(toolName)) {
      const reason = await backend.stopReason();
      // 超时是提示条自动写的急停（无人按停止键），不是用户意图：下一次电脑操作直接恢复，
      // 免得每次都要用户手输 /computer。热键 / 按钮 / 显式 stop 仍保持急停语义。
      if (reason === "timeout") {
        await backend.clearStop();
        clearGateCaches();
      } else {
        throw await stoppedError();
      }
    }
    if (!readonly) {
      const cachedGuard = guardCache.get(backend as object);
      let guardPending =
        cachedGuard && Date.now() - cachedGuard.at < GUARD_CACHE_MS ? cachedGuard.pending : undefined;
      if (!guardPending) {
        // 提示条是安全提示，不是动作前置条件：拉起失败不阻塞动作本身
        guardPending = backend.ensureGuard(guardPayload(cfg)).catch(() => false);
        guardCache.set(backend as object, { at: Date.now(), pending: guardPending });
      }
      await guardPending;
    }
  };

  const define = (spec: {
    name: string;
    description: string;
    risk: ToolRisk;
    inputSchema: Record<string, unknown>;
    readonly?: boolean;
    run: ToolHandler;
  }): Tool => ({
    name: spec.name,
    description: spec.description,
    inputSchema: spec.inputSchema,
    risk: spec.risk,
    idempotent: spec.readonly === true,
    async run(raw: unknown, ctx: ToolContext): Promise<ToolResult> {
      try {
        let input = asObject(raw ?? {});
        const cfg = resolveConfig();
        if (cfg.mode === "background") {
          if (BACKGROUND_BLOCKED_TOOLS.has(spec.name)) {
            throw new ComputerError(
              "COMPUTER_BACKGROUND_BLOCKED",
              `后台注入模式不支持 ${spec.name}（会移动指针或抢焦点）；请改用 computer_snapshot + computer_invoke / computer_set_value`,
            );
          }
          if (BACKGROUND_CONTROL_TOOLS.has(spec.name)) {
            input = { ...input, require_foreground: false };
          }
        }
        if (input.normalized === true) {
          const frame = lastFrameSize.get(options.botId);
          if (!frame) {
            throw new ComputerError(
              "COMPUTER_INVALID_ARGS",
              "归一化坐标需要先调用 computer_screenshot 获取画面尺寸",
            );
          }
          const converted = { ...input };
          delete converted.normalized;
          for (const field of NORMALIZED_COORD_FIELDS) {
            const value = converted[field];
            if (Array.isArray(value) && value.length === 2 && value.every(Number.isFinite)) {
              converted[field] = [
                Math.round((Number(value[0]) * frame.width) / 1000),
                Math.round((Number(value[1]) * frame.height) / 1000),
              ];
            }
          }
          input = converted;
        }
        // 模型按最近一张截图的图片像素给指针坐标；批量执行时由调用方固定批次开始时的画面
        input = applyFrame(spec.name, input, ctx);
        if (!spec.readonly && cfg.mode !== "dry-run" && cfg.mode !== "guide" && cfg.mode !== "readonly") {
          const assessment = assessDanger(spec.name, input);
          if (assessment.level !== "none") {
            if (!dangerApprovals.delete(assessment.key)) {
              const denied = dangerDenials.get(assessment.key) ?? 0;
              if (denied >= 2) {
                throw new ComputerError(
                  "COMPUTER_DANGER_BLOCKED",
                  `同一危险动作已被拒绝两次，停止重试：${assessment.reasons.join("；")}；请在手动批准模式下于对话框输入 /computer 批准当前 Bot 后重试。`,
                );
              }
              // 自动 / 后台模式由模型自行安排，不做动作级审批；只有手动批准模式未批准或宿主显式回调拒绝时才拦截
              const approved = options.isDangerApproved
                ? await options.isDangerApproved({
                    tool: spec.name,
                    input,
                    level: assessment.level,
                    reasons: assessment.reasons,
                  })
                : cfg.mode === "manual"
                  ? options.isApproved()
                  : true;
              if (!approved) {
                dangerDenials.set(assessment.key, denied + 1);
                throw new ComputerError(
                  "COMPUTER_DANGER_APPROVAL_REQUIRED",
                  `${assessment.level === "critical" ? "高危" : "敏感"}动作需显式批准：${assessment.reasons.join("；")}。批准键 ${assessment.key}；请在手动批准模式下于对话框输入 /computer 批准当前 Bot 后重试（同一动作最多重试一次）。`,
                );
              }
            }
          }
        }
        if (spec.name === "computer_stop") {
          clearGateCaches();
          if (input.hard === true) resetDangerState();
        }
        const result = await spec.run(input, ctx);
        if (spec.name === "computer_screenshot" && result.ok && result.meta) {
          const width = Number(result.meta.width);
          const height = Number(result.meta.height);
          if (width > 0 && height > 0) lastFrameSize.set(options.botId, { width, height });
          recordFrame(ctx, result.meta as Record<string, unknown>);
        }
        return result;
      } catch (error) {
        return failure(error);
      }
    },
  });

  const coordinateProperty = (description = COORD_DESCRIPTION): Record<string, unknown> => ({
    type: "array",
    minItems: 2,
    maxItems: 2,
    items: { type: "number" },
    description,
  });

  // ---- 观测 ---------------------------------------------------------------

  const computerScreenshot = define({
    name: "computer_screenshot",
    description:
      "Capture the whole virtual desktop (all monitors) to a file inside the workspace and return its path, size, virtual_offset and the foreground window. " +
      "Screenshots whose long edge exceeds the delivery limit are scaled down before being sent; give click/drag coordinates directly in the delivered image's pixels — the tools convert them to the click coordinate space automatically. " +
      "The image is also attached to this tool result as visual input, so you can inspect it directly; use image_view(path) to look again, and computer_snapshot when you need controls instead of pixels. " +
      "Parameters: path (optional workspace-relative .jpg/.png; default .hl/screenshots/shot-*.jpg), region (optional [x0,y0,x1,y1] fractions 0..1), scale (optional 0.1..1), no_context (optional bool; save the file for the host but do NOT attach the image to the model context — use when you only need it for records), expected_window (optional hwnd; refuse when the foreground window changed). " +
      "Coordinates for other computer_* tools are virtual-screen pixels; add virtual_offset to a monitor-local pixel.",
    risk: "read",
    readonly: true,
    inputSchema: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description:
            "Optional workspace-relative output path ending with .jpg/.png. Defaults to .hl/screenshots/shot-*.jpg (JPEG 90: faster encode and much smaller upload).",
        },
        region: {
          type: "array",
          minItems: 4,
          maxItems: 4,
          items: { type: "number" },
          description: "Optional [x0, y0, x1, y1] fractions (0..1) of the virtual screen to capture.",
        },
        scale: {
          type: "number",
          description: "Optional downscale 0.1..1 (default 1 = native resolution, 1:1 with click coordinates).",
        },
        no_context: {
          type: "boolean",
          description: "Save the screenshot to disk but do not attach it as visual input (line command: screenshot --no-context).",
        },
        expected_window: {
          type: "number",
          description:
            "Optional hwnd from a previous screenshot; refuses when the foreground window changed since then.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    async run(input, ctx) {
      await gate("computer_screenshot");
      const cfg = resolveConfig();
      const noContext = input.no_context === true;
      const scaleRaw = input.scale === undefined ? cfg.defaultScale : optionalNumber(input, "scale");
      let scale = Math.min(
        1,
        Math.max(0.1, typeof scaleRaw === "number" && Number.isFinite(scaleRaw) ? scaleRaw : 1),
      );
      let region: number[] | undefined;
      if (input.region !== undefined) {
        if (
          !Array.isArray(input.region) ||
          input.region.length !== 4 ||
          input.region.some((n) => typeof n !== "number" || !Number.isFinite(n))
        ) {
          throw new InputError("region must be [x0, y0, x1, y1] numbers");
        }
        region = input.region.map(Number);
      }
      const expectedRaw =
        input.expected_window === undefined
          ? undefined
          : numberValue(input.expected_window, "expected_window");
      // 围栏必须在抓屏前确认；否则前台查询与抓屏并行，省一次远端往返
      let foregroundProbe: Record<string, unknown> | undefined;
      let foregroundPending: Promise<Record<string, unknown>> | undefined;
      if (expectedRaw !== undefined) {
        foregroundProbe = await executeComputerAction(backend, { kind: "foreground" }, {
          signal: ctx.signal,
          timeoutMs: 8000,
        });
        const fgNow = (foregroundProbe.foreground ?? {}) as { handle?: number; title?: string };
        if (String(fgNow.handle) !== String(expectedRaw)) {
          throw new ComputerError(
            "COMPUTER_FAILED",
            `前台窗口已变化（expected hwnd=${expectedRaw}，现在是 hwnd=${fgNow.handle} title=${JSON.stringify(fgNow.title ?? "")}）。请重新截图确认界面。`,
          );
        }
      } else {
        foregroundPending = executeComputerAction(backend, { kind: "foreground" }, {
          signal: ctx.signal,
          timeoutMs: 8000,
        }).catch(() => ({}));
      }

      const requested =
        typeof input.path === "string" && input.path.trim() ? input.path.trim() : undefined;
      let target: { absolute: string; display: string };
      let managedDir: string | undefined;
      if (requested) {
        if (options.screenshotInWorkspace === false) {
          throw new InputError(
            "远端工作区的电脑截图只保存在本机状态目录，不能指定 workspace path；可改用 region / scale 控制截图",
          );
        }
        const resolved = await resolveWorkspacePath(ctx.workspace, requested, { forWrite: true });
        if (!/\.(png|jpe?g)$/i.test(resolved.relative)) {
          throw new InputError("path must end with .png, .jpg or .jpeg");
        }
        await mkdir(path.dirname(resolved.absolute), { recursive: true });
        target = { absolute: resolved.absolute, display: resolved.relative };
      } else {
        const name = `shot-${Date.now()}-${randomBytes(3).toString("hex")}.jpg`;
        const saveToStateDir = (): Promise<{ absolute: string; display: string }> =>
          (async () => {
            const dir = path.join(backend.stateDir, "screenshots");
            await mkdir(dir, { recursive: true });
            const absolute = path.join(dir, name);
            return { absolute, display: absolute };
          })();
        if (options.screenshotInWorkspace === false) {
          // 远端 SSH 工作区：不要把宿主机的绝对路径当成本地目录去创建
          target = await saveToStateDir();
          managedDir = path.join(backend.stateDir, "screenshots");
        } else {
          try {
            const dir = path.join(ctx.workspace, ".hl", "screenshots");
            await mkdir(dir, { recursive: true });
            // 截图像是本地中间产物，不应被用户仓库的 git 误提交；只在缺失时写入，不覆盖已有规则
            await writeFile(path.join(dir, ".gitignore"), "*\n", { flag: "wx" }).catch(
              () => undefined,
            );
            const resolved = await resolveWorkspacePath(ctx.workspace, `.hl/screenshots/${name}`, {
              forWrite: true,
            });
            target = { absolute: resolved.absolute, display: resolved.relative };
            managedDir = dir;
          } catch {
            // 工作区在本机不可写时回退到状态目录
            target = await saveToStateDir();
            managedDir = path.join(backend.stateDir, "screenshots");
          }
        }
      }

      let shot = await executeComputerAction(
        backend,
        {
          kind: "screenshot",
          outPath: target.absolute,
          ...(region ? { region } : {}),
          scale,
        },
        { signal: ctx.signal },
      );
      // 默认按原生分辨率抓屏（图片像素 = 点击坐标，1:1），不再自动缩小到 1280；
      // 只有文件超过内联上限（且需要发给模型）时才自动降采重拍一次。
      const retake = async (nextScale: number): Promise<void> => {
        scale = nextScale;
        shot = await executeComputerAction(
          backend,
          {
            kind: "screenshot",
            outPath: target.absolute,
            ...(region ? { region } : {}),
            scale,
          },
          { signal: ctx.signal },
        );
      };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const currentScale = Number(shot.scale ?? scale);
        let nextScale = currentScale;
        const currentBytes = (await stat(target.absolute).catch(() => undefined))?.size ?? 0;
        if (
          !noContext &&
          currentBytes > MAX_INLINE_IMAGE_BYTES &&
          nextScale >= currentScale - 0.001 &&
          currentScale > 0.15
        ) {
          nextScale = Math.max(0.1, Math.floor(currentScale * 0.5 * 1000) / 1000);
        }
        if (nextScale >= currentScale - 0.001) break;
        await retake(nextScale);
      }
      // 供应商会再次缩小超大图片，而提示里的换算倍数无法感知那一步；
      // 因此先把要发给模型的图片缩到已知上限，让提示中的尺寸/倍数就是真实值。
      let imageData: Buffer | undefined;
      if (!noContext) {
        imageData = await readFile(target.absolute).catch(() => undefined);
        const size = imageData ? readImageSize(imageData) : undefined;
        const edge = Math.max(size?.width ?? 0, size?.height ?? 0);
        const currentScale = Number(shot.scale ?? scale);
        if (edge > MAX_DELIVERED_IMAGE_EDGE && currentScale > 0.1) {
          const factor = MAX_DELIVERED_IMAGE_EDGE / edge;
          const capped = Math.max(0.1, Math.floor(currentScale * factor * 1000) / 1000);
          if (capped < currentScale - 0.001) {
            await retake(capped);
            imageData = await readFile(target.absolute).catch(() => undefined);
          }
        }
      }
      const width = Number(shot.width ?? 0);
      const height = Number(shot.height ?? 0);
      const virtualOffset = Array.isArray(shot.virtual_offset)
        ? (shot.virtual_offset as number[])
        : [0, 0];
      let foreground:
        | { handle: number; title: string; pid?: number }
        | undefined;
      try {
        const probe: Record<string, unknown> =
          foregroundProbe ?? (await (foregroundPending ?? Promise.resolve<Record<string, unknown>>({})));
        const fg = probe.foreground as { handle?: number; title?: string; pid?: number } | undefined;
        if (fg && typeof fg.handle === "number") {
          foreground = {
            handle: fg.handle,
            title: typeof fg.title === "string" ? fg.title : "",
            ...(typeof fg.pid === "number" ? { pid: fg.pid } : {}),
          };
        }
      } catch {
        // 前台窗口信息是尽力而为
      }

      const info = await stat(target.absolute).catch(() => undefined);
      const bytes = info?.size ?? 0;
      if (!noContext && !imageData) imageData = await readFile(target.absolute).catch(() => undefined);
      let images: ImageInput[] | undefined;
      let unchanged = false;
      if (!noContext && imageData && bytes > 0 && bytes <= MAX_INLINE_IMAGE_BYTES) {
        try {
          const data = imageData;
          const gateKey = `${options.botId}:${ctx.turnId}:${ctx.workspace}:${scale}:${region ? region.join(",") : "full"}`;
          const hash = createHash("sha256").update(data).digest("hex");
          const cached = frameGates.get(gateKey);
          unchanged = Boolean(cached && cached.hash === hash && Date.now() - cached.at < FRAME_GATE_TTL_MS);
          frameGates.set(gateKey, { hash, at: Date.now() });
          if (frameGates.size > 64) frameGates.delete(frameGates.keys().next().value as string);
          if (!unchanged) {
            const mime = target.absolute.toLowerCase().endsWith(".png") ? "image/png" : "image/jpeg";
            images = [{ url: `data:${mime};base64,${data.toString("base64")}`, detail: "auto" }];
          }
        } catch {
          // 读取失败时只返回路径
        }
      }
      if (managedDir) await pruneScreenshots(managedDir, MAX_KEPT_SCREENSHOTS);

      const effectiveScale = Number(shot.scale ?? 1);
      const predictedWidth = Math.max(1, Math.round(width * effectiveScale));
      const predictedHeight = Math.max(1, Math.round(height * effectiveScale));
      const parsedSize = imageData ? readImageSize(imageData) : undefined;
      // 只在图片字节里的尺寸与后端报告相符时采用实测值（测试夹具等占位图片可能只有 1x1）。
      // 兼容两种后端约定：Windows 的 width/height 是坐标空间，部分 Linux 路径返回的是图片像素。
      const sizeMatches = (candidateW: number, candidateH: number): boolean =>
        Boolean(
          parsedSize &&
            candidateW > 0 &&
            candidateH > 0 &&
            Math.abs(parsedSize.width - candidateW) <= Math.max(2, candidateW * 0.05) &&
            Math.abs(parsedSize.height - candidateH) <= Math.max(2, candidateH * 0.05),
        );
      // 后端可能把坐标空间截图缩小后再交付给模型（例如 2560x1600 → 1600x1000），
      // 但 shot.width/height 仍报告缩放前的坐标空间。此时实测尺寸与坐标空间"同比例"，
      // 既不满足 sizeMatches(predicted) 也不满足 sizeMatches(width)，旧逻辑会误判为
      // "图片即坐标、无需换算"，模型按缩小图的像素读数、系统按大坐标执行，所有点击/拖拽
      // 系统性偏移，画图画不到画布上。这里补一条"同比例缩小"判定，用实测尺寸算 clickScale。
      const sameAspect =
        Boolean(parsedSize) &&
        width > 0 &&
        height > 0 &&
        parsedSize!.width > 0 &&
        parsedSize!.height > 0 &&
        Math.abs(parsedSize!.width / parsedSize!.height - width / height) < 0.02;
      const actualSize =
        sizeMatches(predictedWidth, predictedHeight) ||
        sizeMatches(width, height) ||
        sameAspect
          ? parsedSize
          : undefined;
      const imageWidth = actualSize?.width ?? predictedWidth;
      const imageHeight = actualSize?.height ?? predictedHeight;
      const clickScale = imageWidth > 0 && width > 0 ? width / imageWidth : 1;
      const samePixels = imageWidth === width && imageHeight === height;
      const sizeNote = samePixels
        ? `图片像素即坐标（${imageWidth}x${imageHeight}），直接使用图片上的坐标点击。`
        : `附带图片 ${imageWidth}x${imageHeight}（点击坐标空间 ${width}x${height}）；直接按图片上的像素位置给坐标，click / drag / move / scroll 会自动换算。`;
      const lines = [
        `截图已保存：${target.display}（坐标空间 ${width}x${height}，scale=${effectiveScale}，virtual_offset=[${virtualOffset.join(", ")}]）`,
        sizeNote,
      ];
      if (foreground) lines.push(`前台窗口：hwnd=${foreground.handle} 「${foreground.title}」`);
      if (noContext) {
        lines.push(
          `已留档未发送模型（no_context）：图片只保存到 ${target.display}，没有进入本轮上下文；需要核对画面时可用 image_view(path)，或改用 computer_snapshot 读取控件。`,
        );
      } else if (unchanged) {
        lines.push("画面与上一张截图相同（完全一致），未重复发送图片：如果这一批里刚做了点击/输入，很可能没有生效（焦点不对、坐标偏了或输入法拦截），不要原样重试，先确认焦点/坐标或改用其他方式。");
      } else if (images) {
        lines.push(
          samePixels
            ? "图片已作为视觉输入随本条结果发送，可直接分析画面；坐标直接使用图片上的像素位置。"
            : `图片已作为视觉输入随本条结果发送，可直接分析画面；click / drag / move / scroll 直接使用图片上的像素坐标，工具层自动换算到 ${width}x${height} 的点击坐标空间。`,
        );
      } else if (bytes > MAX_INLINE_IMAGE_BYTES) {
        lines.push(
          `截图文件 ${(bytes / 1024 / 1024).toFixed(1)}MB 超过内联上限，未作为图片发送；可传 scale 重新截图（如 scale=0.5）。`,
        );
      }
      return ok(lines.join("\n"), {
        images,
        meta: {
          path: target.display,
          width,
          height,
          virtual_offset: virtualOffset,
          scale: Number(shot.scale ?? scale),
          image_width: imageWidth,
          image_height: imageHeight,
          click_scale: clickScale,
          bytes,
          inlined: Boolean(images),
          unchanged,
          ...(noContext ? { no_context: true } : {}),
          ...(foreground ? { window: foreground } : {}),
          captured_at: new Date().toISOString(),
        },
      });
    },
  });

  const computerSnapshot = define({
    name: "computer_snapshot",
    description:
      "Read the UI Automation tree (or AT-SPI on a remote Linux desktop) of one window (default: the foreground window) and return a bounded numbered control list (#1, #2, ...) with a replayable id per control. " +
      "Prefer this over pixel guessing for named buttons or text fields: far fewer tokens than a screenshot and it never moves the pointer. " +
      "Pass an element number (#N from the latest snapshot) or its id to computer_click / computer_invoke / computer_set_value / computer_focus; ids are re-resolved on every action and fail loudly when the UI changed. " +
      "Parameters: window (optional hwnd; default foreground), max_depth (default 6, max 10), max_nodes (default 160, max 400), only (optional filter: buttons | inputs | text), offset (optional 0-based start index for paging), limit (optional page size), brief (only print #N and name), grep (case-insensitive keyword filter on name/role/id/value). " +
      "When the output is truncated or the tree is long, page through it with only / offset / limit, or narrow it with brief / grep instead of guessing. Duplicate controls (same role, name and rect) are collapsed keeping the one with a non-empty automationId (shadow nodes without one are dropped), and unavailable controls are marked [disabled]; in brief mode same-name same-rect duplicates across roles are merged too.",
    risk: "read",
    readonly: true,
    inputSchema: {
      type: "object",
      properties: {
        window: { type: "number", description: "Target window handle (hwnd). Omit for the foreground window." },
        max_depth: { type: "number", description: "Tree depth cap (default 6, max 10)." },
        max_nodes: { type: "number", description: "Node budget (default 160, max 400)." },
        only: {
          type: "string",
          enum: ["buttons", "inputs", "text"],
          description: "Only return controls of this category (buttons = clickable controls, inputs = edit/combo/slider, text = static text and values).",
        },
        offset: { type: "number", description: "0-based index of the first control to return (for paging, default 0)." },
        limit: { type: "number", description: "Maximum number of controls to return in this page (default: rest of the list)." },
        brief: {
          type: "boolean",
          description: "Compact output: only print #N and control name (no coordinates, flags, id/locator or value).",
        },
        grep: {
          type: "string",
          description: "Case-insensitive keyword filter on control name/role/id/value.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    async run(input, ctx) {
      await gate("computer_snapshot");
      const maxDepth = Math.min(10, Math.max(1, Math.round(optionalNumber(input, "max_depth") ?? 6)));
      const maxNodes = Math.min(400, Math.max(10, Math.round(optionalNumber(input, "max_nodes") ?? 160)));
      const handle = optionalNumber(input, "window");
      const onlyRaw = input.only;
      if (onlyRaw !== undefined && !["buttons", "inputs", "text"].includes(String(onlyRaw))) {
        throw new InputError("only must be buttons, inputs or text");
      }
      const only = onlyRaw === undefined ? undefined : String(onlyRaw);
      const brief = optionalBoolean(input, "brief") === true;
      const grepRaw = input.grep;
      if (grepRaw !== undefined && grepRaw !== null && typeof grepRaw !== "string") {
        throw new InputError("grep must be a string");
      }
      const grep =
        typeof grepRaw === "string" && grepRaw.trim() ? grepRaw.trim() : undefined;
      const res = await executeComputerAction(
        backend,
        { kind: "snapshot", maxDepth, maxNodes, ...(handle !== undefined ? { handle } : {}) },
        { signal: ctx.signal, timeoutMs: 30000 },
      );
      const observation = (res.observation ?? {}) as {
        window?: { title?: string; handle?: number; process?: string };
        capturedAt?: string;
        truncated?: boolean;
      };
      const win = observation.window ?? {};
      const rawElements = Array.isArray(res.elements)
        ? (res.elements as Array<Record<string, unknown>>).filter(
            // 文件对话框的 Details 视图把列头暴露成 System.* 属性格，会淹没真正要填的输入框
            (element) => !String(element.autoId ?? "").startsWith("System."),
          )
        : [];
      // 同一控件可能因包装/自定义节点被 UIA 重复暴露：role + name + rect 相同即合并，
      // 优先保留带 automationId 的实体节点（空 autoId 往往是读不到真实内容的影子节点）
      const rectKey = (rect: unknown): string | undefined => {
        if (!rect || typeof rect !== "object" || Array.isArray(rect)) return undefined;
        const r = rect as Record<string, unknown>;
        const nums = [r.x, r.y, r.w, r.h];
        if (!nums.every((value) => typeof value === "number" && Number.isFinite(value))) {
          return undefined;
        }
        return `${r.x},${r.y},${r.w},${r.h}`;
      };
      const dedupeByKey = (
        list: Array<Record<string, unknown>>,
        keyOf: (element: Record<string, unknown>, rect: string) => string,
      ): Array<Record<string, unknown>> => {
        const out: Array<Record<string, unknown>> = [];
        const indexByKey = new Map<string, number>();
        for (const element of list) {
          const rect = rectKey(element.rect);
          if (!rect) {
            out.push(element);
            continue;
          }
          const key = keyOf(element, rect);
          const existing = indexByKey.get(key);
          if (existing === undefined) {
            indexByKey.set(key, out.length);
            out.push(element);
            continue;
          }
          const prev = out[existing]!;
          if (!String(prev.autoId ?? "") && String(element.autoId ?? "")) {
            out[existing] = element;
          }
        }
        return out;
      };
      const allElements = dedupeByKey(
        rawElements,
        (element, rect) =>
          [String(element.role ?? "").toLowerCase(), String(element.name ?? ""), rect].join(
            "\u0001",
          ),
      );
      const matchesOnly = (element: Record<string, unknown>, category: string): boolean => {
        const role = String(element.role ?? "").toLowerCase();
        if (category === "buttons") {
          return /button|checkbox|radiobutton|menuitem|tabitem|hyperlink|splitbutton|toggle/.test(role);
        }
        if (category === "inputs") {
          return /edit|combobox|spinner|slider|document|passwordbox|textbox/.test(role);
        }
        return (
          /^(text|statictext|label|textblock)$/.test(role) ||
          (typeof element.value === "string" && element.value !== "")
        );
      };
      const needle = grep?.toLowerCase();
      let filtered = allElements.filter((element) => {
        if (only && !matchesOnly(element, only)) return false;
        if (!needle) return true;
        return [element.name, element.role, element.id, element.autoId, element.value].some(
          (field) =>
            field !== null &&
            field !== undefined &&
            String(field).toLowerCase().includes(needle),
        );
      });
      if (brief) {
        // 精简视图下 MenuItem 与 Button 等同矩形同名的跨角色重复项也合并
        filtered = dedupeByKey(filtered, (element, rect) =>
          [String(element.name ?? ""), rect].join("\u0001"),
        );
      }
      const total = filtered.length;
      const offset = Math.max(0, Math.trunc(optionalNumber(input, "offset") ?? 0));
      const offsetOutOfRange = total > 0 && offset >= total;
      const limitRaw = optionalNumber(input, "limit");
      const limit = limitRaw !== undefined ? Math.max(1, Math.trunc(limitRaw)) : Math.max(1, total - offset);
      const elements = offsetOutOfRange ? [] : filtered.slice(offset, offset + limit);
      if (elements.length > 0) snapshotRefs = elements.map((element) => {
        const rect = element.rect as
          | { x?: number; y?: number; w?: number; h?: number }
          | undefined;
        const hasRect = Boolean(
          rect &&
            [rect.x, rect.y, rect.w, rect.h].every(
              (value) => typeof value === "number" && Number.isFinite(value),
            ),
        );
        const coordinate: [number, number] | undefined = hasRect
          ? [
              Math.round(Number(rect!.x) + Number(rect!.w) / 2),
              Math.round(Number(rect!.y) + Number(rect!.h) / 2),
            ]
          : undefined;
        return {
          locator: String(element.id ?? ""),
          name: String(element.name || element.autoId || ""),
          ...(coordinate ? { coordinate } : {}),
        };
      });
      const lines = [
        `窗口：${win.title || "(无标题)"}（hwnd=${win.handle ?? "?"}${win.process ? `，${win.process}` : ""}）`,
        `采集时间：${observation.capturedAt ?? "?"}${
          observation.truncated
            ? "（已截断：节点超过上限，可用 --only / --depth / --offset 缩小范围）"
            : ""
        }`,
      ];
      for (let index = 0; index < elements.length; index += 1) {
        const element = elements[index]!;
        const label = String(element.name || element.autoId || "(未命名)");
        if (brief) {
          // 精简视图：仅 #N 与名称两列，去掉坐标、禁用/值标记与 locator。
          // 但有些控件的名称很泛、真正的语义在 value 里（如画图形状按钮的 name 都是
          // 「选择」，形状名在 value=椭圆/矩形…），不补 value 的话模型看到一排相同的
          // 「选择」根本认不出该点哪个，只能凭坐标猜。名称里没有 value 时补上 [value]。
          const valueText = String(element.value ?? "").replace(/\s+/g, " ").trim();
          const briefLabel =
            valueText && valueText !== label && !label.includes(valueText)
              ? `${label} [${valueText.slice(0, 48)}]`
              : label;
          lines.push(`#${index + 1} ${briefLabel}`);
          continue;
        }
        const rect = element.rect as
          | { x?: number; y?: number; w?: number; h?: number }
          | undefined;
        const at = rect ? ` @${rect.x},${rect.y} ${rect.w}x${rect.h}` : "";
        const flags =
          `${element.enabled === false ? " [disabled]" : ""}` +
          `${
            element.value !== null && element.value !== undefined && element.value !== ""
              ? ` [${String(element.value)}]`
              : ""
          }`;
        lines.push(
          `#${index + 1} [${String(element.role ?? "Unknown")}] ${label}${at}${flags}  id=${shortId(String(element.id ?? ""))}`,
        );
      }
      const filterNote = `${only ? `，only=${only}` : ""}${grep ? `，grep=${grep}` : ""}`;
      const refsPreserved = elements.length === 0 && snapshotRefs.length > 0;
      if (offsetOutOfRange) {
        lines.push(
          `(offset=${offset} 超出范围：共 ${total} 个控件，可用 offset 0..${total - 1}；本次未更新编号表)`,
        );
      } else if (elements.length === 0) {
        lines.push(
          only || grep
            ? `(当前筛选${filterNote} 下没有匹配控件；可去掉筛选或翻页查看全部 ${allElements.length} 个节点)`
            : "(没有暴露任何控件——应用可能是自绘界面，请改用 computer_screenshot + 坐标点击)",
        );
      }
      if (refsPreserved) {
        lines.push(`本次无有效编号，保留上一次的编号表 #1..#${snapshotRefs.length}。`);
      }
      if (!offsetOutOfRange && elements.length > 0 && (total > elements.length || offset > 0 || only || grep)) {
        const end = offset + elements.length;
        lines.push(
          `分页：显示第 ${offset + 1}-${end} 个（共 ${total} 个控件${filterNote}）；继续翻页用 snapshot --offset ${end} 或传 offset/limit。`,
        );
      }
      return ok(lines.join("\n"), {
        meta: {
          window: win,
          capturedAt: observation.capturedAt,
          truncated: observation.truncated === true,
          count: elements.length,
          total,
          offset,
          offset_out_of_range: offsetOutOfRange,
          refs_preserved: refsPreserved,
          ...(only ? { only } : {}),
          ...(brief ? { brief: true } : {}),
          ...(grep ? { grep } : {}),
        },
      });
    },
  });

  const computerListWindows = define({
    name: "computer_list_windows",
    description:
      "List visible top-level windows (handle, title, process, pid, rectangle, startedAt, focused, minimized, newest among same-app instances). " +
      "Minimized windows are still listed and marked [已最小化] so you keep their handle for activate. Hidden, zero-size, off-screen and dead-process windows are filtered out. Use the handle in computer_snapshot / computer_activate_window / computer_move_window / computer_close_window.",
    risk: "read",
    readonly: true,
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
    async run(_input, ctx) {
      await gate("computer_list_windows");
      const res = await executeComputerAction(backend, { kind: "listWindows" }, {
        signal: ctx.signal,
        timeoutMs: 20000,
      });
      const rawWindows = Array.isArray(res.windows)
        ? (res.windows as Array<{
            handle?: number;
            pid?: number;
            process?: string;
            title?: string;
            rect?: { x?: number; y?: number; w?: number; h?: number };
            focused?: boolean;
            minimized?: boolean;
            startedAt?: string | number;
          }>)
        : [];
      // 工具层再做一次防御性过滤：零尺寸窗口不是可操作窗口
      const windows = rawWindows.filter((win) => {
        const rect = win.rect;
        if (!rect) return true;
        const w = Number(rect.w);
        const h = Number(rect.h);
        if (Number.isFinite(w) && Number.isFinite(h) && (w <= 0 || h <= 0)) return false;
        return true;
      });
      // 同一应用多实例时标出最新启动的那个（按 startedAt，缺失时回退 handle）
      const groups = new Map<string, Array<{ win: (typeof windows)[number]; score: number }>>();
      for (const win of windows) {
        const key = win.process || String(win.pid ?? "");
        if (!key) continue;
        const parsed =
          typeof win.startedAt === "number"
            ? win.startedAt
            : Date.parse(String(win.startedAt ?? ""));
        const score = Number.isFinite(parsed) ? parsed : Number(win.handle ?? 0);
        const list = groups.get(key) ?? [];
        list.push({ win, score });
        groups.set(key, list);
      }
      const newestHandles = new Set<number>();
      for (const list of groups.values()) {
        if (list.length < 2) continue;
        const newest = [...list].sort((a, b) => b.score - a.score)[0]!;
        if (typeof newest.win.handle === "number") newestHandles.add(newest.win.handle);
      }
      const lines = windows.map((win) => {
        const started =
          typeof win.startedAt === "number"
            ? new Date(win.startedAt).toISOString()
            : typeof win.startedAt === "string" && win.startedAt
              ? win.startedAt
              : "";
        return (
          `hwnd=${win.handle} [${win.process || "?"}] ${win.title || "(无标题)"}` +
          (win.rect ? ` @${win.rect.x},${win.rect.y} ${win.rect.w}x${win.rect.h}` : "") +
          (win.focused ? " (前台)" : "") +
          (win.minimized ? " [已最小化]" : "") +
          (typeof win.pid === "number" ? ` pid=${win.pid}` : "") +
          (started ? ` startedAt=${started}` : "") +
          (typeof win.handle === "number" && newestHandles.has(win.handle) ? " (最新)" : "")
        );
      });
      if (lines.length === 0) lines.push("(没有可见的顶层窗口)");
      return ok(lines.join("\n"), { meta: { count: windows.length, windows } });
    },
  });

  const computerGetCursorPosition = define({
    name: "computer_get_cursor_position",
    description:
      "Read the current mouse cursor position as virtual-screen pixels [x, y]. Useful to verify computer_move_mouse / computer_click. No side effects.",
    risk: "read",
    readonly: true,
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
    async run(_input, ctx) {
      await gate("computer_get_cursor_position");
      const res = await executeComputerAction(backend, { kind: "cursor" }, { signal: ctx.signal });
      const cursor = Array.isArray(res.cursor) ? res.cursor : [0, 0];
      return ok(`当前鼠标位置：${pointText(ctx, [Number(cursor[0] ?? 0), Number(cursor[1] ?? 0)])}`, {
        meta: { x: Number(cursor[0] ?? 0), y: Number(cursor[1] ?? 0) },
      });
    },
  });

  const computerWait = define({
    name: "computer_wait",
    description:
      "Wait for a duration, or until a condition becomes true (polled every 250ms). No side effects. " +
      "Parameters: ms (sleep duration when no condition), window (hwnd to appear), target (element id from computer_snapshot to appear), title_contains (substring of a window title), timeout_ms (condition deadline, default 15000, max 60000). " +
      "Prefer a condition over a fixed sleep when an app is slow: it returns as soon as the UI settles.",
    risk: "read",
    readonly: true,
    inputSchema: {
      type: "object",
      properties: {
        ms: { type: "number", description: "Sleep duration (max 60000) when no condition is given." },
        window: { type: "number", description: "Wait until this hwnd exists." },
        target: { type: "string", description: "Wait until this element id (locator) resolves." },
        title_contains: { type: "string", description: "Wait until some window title contains this substring." },
        timeout_ms: { type: "number", description: "Condition deadline in ms (default 15000, max 60000)." },
      },
      required: [],
      additionalProperties: false,
    },
    async run(input, ctx) {
      await gate("computer_wait");
      const condition: Record<string, unknown> = {};
      if (input.window !== undefined && input.window !== null) {
        condition.handle = numberValue(input.window, "window");
      }
      if (typeof input.target === "string" && input.target) {
        condition.locator = resolveLocatorRef(input.target);
      }
      if (typeof input.title_contains === "string" && input.title_contains) {
        condition.titleContains = input.title_contains;
      }
      if (Object.keys(condition).length > 0) {
        const timeoutMs = Math.min(
          60000,
          Math.max(500, optionalNumber(input, "timeout_ms") ?? 15000),
        );
        const res = await executeComputerAction(
          backend,
          { kind: "wait", condition, timeoutMs },
          { signal: ctx.signal, timeoutMs: timeoutMs + 8000 },
        );
        if (!res.found) {
          throw new ComputerError(
            "TIMEOUT",
            `等待条件超时（${timeoutMs}ms）：${JSON.stringify(condition)}`,
          );
        }
        return ok(`等待条件已满足：${JSON.stringify(condition)}（timeout=${timeoutMs}ms）`, {
          meta: { found: true, condition, timeoutMs },
        });
      }
      const ms = Math.min(60000, Math.max(0, optionalNumber(input, "ms") ?? 1000));
      await sleep(ms, ctx.signal);
      return ok(`已等待 ${ms}ms`, { meta: { waited: ms } });
    },
  });

  // ---- 指针与键盘 ---------------------------------------------------------

  const computerClick = define({
    name: "computer_click",
    description:
      "Click at a coordinate on the virtual screen, or click a snapshot element by target (#N from computer_snapshot, which uses the element's screen-rect center). " +
      "Parameters: coordinate ([x, y] virtual-screen pixels) OR target (#N from the latest computer_snapshot), action (click [default] | right_click | double_click). " +
      "The result includes a change summary comparing foreground window title and focused control (with its text/value) before vs after the click. " +
      "Verify the result with computer_screenshot afterwards.",
    risk: "write",
    inputSchema: {
      type: "object",
      properties: {
        coordinate: coordinateProperty(),
        target: {
          type: "string",
          description: "Element number from the latest computer_snapshot, e.g. #3 (clicks its rectangle center); alternative to coordinate.",
        },
        action: {
          type: "string",
          enum: ["click", "right_click", "double_click"],
          description: "Default click.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    async run(input, ctx) {
      await gate("computer_click");
      let coordinate: [number, number];
      let clickedTarget: { raw: string; name?: string; locator?: string } | undefined;
      if (typeof input.target === "string" && input.target.trim()) {
        const raw = input.target.trim();
        const point = resolveSnapshotPoint(raw);
        if (!point) {
          throw new InputError("target must be a snapshot element number like #3 (or omit target and pass coordinate)");
        }
        coordinate = point.coordinate;
        clickedTarget = { raw, name: point.name, locator: point.locator };
      } else {
        coordinate = coordinateArray(input.coordinate, "coordinate");
      }
      const action = input.action === undefined ? "click" : String(input.action);
      if (!["click", "right_click", "double_click"].includes(action)) {
        throw new InputError("action must be click, right_click or double_click");
      }
      const res = await executeComputerAction(
        backend,
        { kind: "click", coordinate, action2: action },
        { signal: ctx.signal, inputSpeed: resolveInputSpeed() },
      );
      const verb = action === "right_click" ? "右键点击" : action === "double_click" ? "双击" : "点击";
      const targetNote = clickedTarget
        ? `（${clickedTarget.raw}${clickedTarget.name ? ` ${clickedTarget.name}` : ""}）`
        : "";
      const change = changeSummaryFromResult(res);
      return ok(
        `已${verb}${targetNote} ${pointText(ctx, coordinate)}\n${change.text}`,
        {
          meta: {
            coordinate,
            action,
            cursor: res.cursor ?? coordinate,
            ...(clickedTarget
              ? {
                  target: clickedTarget.raw,
                  ...(clickedTarget.locator ? { locator: clickedTarget.locator } : {}),
                }
              : {}),
            change: change.meta,
          },
        },
      );
    },
  });

  const computerType = define({
    name: "computer_type",
    description:
      "Type arbitrary Unicode text (including Chinese) at the current focus using SendInput KEYEVENTF_UNICODE. " +
      "Parameters: text (required string), send_enter (optional bool — press Enter after typing). " +
      "The result includes a change summary comparing foreground window title and focused control (with its text/value) before vs after typing.",
    risk: "write",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Text to type." },
        send_enter: { type: "boolean", description: "Press Enter after typing." },
      },
      required: ["text"],
      additionalProperties: false,
    },
    async run(input, ctx) {
      await gate("computer_type");
      const text = requiredString(input, "text");
      const sendEnter = optionalBoolean(input, "send_enter") === true;
      const cfg = resolveConfig();
      const res = await executeComputerAction(
        backend,
        {
          kind: "type",
          text,
          sendEnter,
          typingIntervalMs: Math.max(0, Math.round(cfg.typingIntervalMs || 0)),
        },
        { signal: ctx.signal, inputSpeed: resolveInputSpeed() },
      );
      const chars = Number(res.chars ?? 0);
      const change = changeSummaryFromResult(res);
      return ok(`已输入 ${chars} 个字符${sendEnter ? "并按下回车" : ""}\n${change.text}`, {
        meta: { chars, sendEnter, change: change.meta },
      });
    },
  });

  const computerKeypress = define({
    name: "computer_keypress",
    description:
      "Send a key chord such as [\"ctrl\",\"c\"] or [\"alt\",\"tab\"]. " +
      "Key names: ctrl/control, shift, alt, super/win/cmd, enter, tab, esc, space, backspace, delete, home, end, pageup, pagedown, up/down/left/right, f1..f24, single letters/digits, or single punctuation chars. " +
      "The result includes a change summary comparing foreground window title and focused control (with its text/value) before vs after the keypress.",
    risk: "write",
    inputSchema: {
      type: "object",
      properties: {
        keys: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          description: "Key names pressed together (modifiers first).",
        },
      },
      required: ["keys"],
      additionalProperties: false,
    },
    async run(input, ctx) {
      await gate("computer_keypress");
      const keys = Array.isArray(input.keys) ? input.keys.map((key) => String(key)) : [];
      if (keys.length === 0) throw new InputError("keys must be a non-empty array of key names");
      const res = await executeComputerAction(
        backend,
        { kind: "keypress", keys },
        { signal: ctx.signal, inputSpeed: resolveInputSpeed() },
      );
      const change = changeSummaryFromResult(res);
      return ok(`已按下组合键：${keys.join("+")}\n${change.text}`, {
        meta: { keys: res.keys ?? keys.join("+"), change: change.meta },
      });
    },
  });

  const computerScroll = define({
    name: "computer_scroll",
    description:
      "Scroll the mouse wheel at a coordinate. Parameters: coordinate ([x, y]), direction (down [default] | up | left | right), clicks (optional wheel notches 1..20; values above 20 are clamped to 20; default from settings).",
    risk: "write",
    inputSchema: {
      type: "object",
      properties: {
        coordinate: coordinateProperty(),
        direction: { type: "string", enum: ["up", "down", "left", "right"] },
        clicks: {
          type: "number",
          minimum: 1,
          maximum: 20,
          description: "Number of wheel notches (1..20; values above 20 are clamped to 20).",
        },
      },
      required: ["coordinate"],
      additionalProperties: false,
    },
    async run(input, ctx) {
      await gate("computer_scroll");
      const coordinate = coordinateArray(input.coordinate, "coordinate");
      const direction = input.direction === undefined ? "down" : String(input.direction);
      if (!["up", "down", "left", "right"].includes(direction)) {
        throw new InputError("direction must be up, down, left or right");
      }
      const cfg = resolveConfig();
      const requested = optionalNumber(input, "clicks");
      const rawClicks =
        requested !== undefined && requested > 0
          ? Math.round(requested)
          : Math.max(1, Math.round(cfg.scrollUnits || 1));
      const clicks = Math.min(20, Math.max(1, rawClicks));
      await executeComputerAction(
        backend,
        { kind: "scroll", coordinate, direction, clicks },
        { signal: ctx.signal, inputSpeed: resolveInputSpeed() },
      );
      return ok(`已在 [${coordinate[0]}, ${coordinate[1]}] 向 ${direction} 滚动 ${clicks} 格`, {
        meta: { coordinate, direction, clicks },
      });
    },
  });

  const computerDrag = define({
    name: "computer_drag",
    description:
      "Drag from start to end (press, interpolate, release). Parameters: start_coordinate ([x,y]), end_coordinate ([x,y]), hold_keys (optional array such as [\"shift\"] held while dragging).",
    risk: "write",
    inputSchema: {
      type: "object",
      properties: {
        start_coordinate: coordinateProperty(),
        end_coordinate: coordinateProperty(),
        hold_keys: { type: "array", items: { type: "string" } },
      },
      required: ["start_coordinate", "end_coordinate"],
      additionalProperties: false,
    },
    async run(input, ctx) {
      await gate("computer_drag");
      const from = coordinateArray(input.start_coordinate, "start_coordinate");
      const to = coordinateArray(input.end_coordinate, "end_coordinate");
      const holdKeys = Array.isArray(input.hold_keys)
        ? input.hold_keys.map((key) => String(key))
        : [];
      const res = await executeComputerAction(
        backend,
        { kind: "drag", from, to, holdKeys },
        { signal: ctx.signal, inputSpeed: resolveInputSpeed() },
      );
      return ok(
        `已从 [${from[0]}, ${from[1]}] 拖拽到 [${to[0]}, ${to[1]}]${holdKeys.length ? `（按住 ${holdKeys.join("+")}）` : ""}`,
        { meta: { from: res.from ?? from, to: res.to ?? to } },
      );
    },
  });

  const computerMoveMouse = define({
    name: "computer_move_mouse",
    description:
      "Move the mouse cursor to a coordinate without clicking. Parameters: coordinate ([x, y]). Use computer_get_cursor_position to verify.",
    risk: "write",
    inputSchema: {
      type: "object",
      properties: { coordinate: coordinateProperty() },
      required: ["coordinate"],
      additionalProperties: false,
    },
    async run(input, ctx) {
      await gate("computer_move_mouse");
      const coordinate = coordinateArray(input.coordinate, "coordinate");
      const res = await executeComputerAction(
        backend,
        { kind: "moveMouse", coordinate },
        { signal: ctx.signal, inputSpeed: resolveInputSpeed() },
      );
      return ok(`鼠标已移动到 [${coordinate[0]}, ${coordinate[1]}]`, {
        meta: { moved_to: res.cursor ?? coordinate },
      });
    },
  });

  /**
   * 目标定位：优先查前台窗口的无障碍元素表（精确、免视觉模型），没有唯一匹配时
   * 再让快模型看截图；快模型返回 0..1000 归一化坐标（比直接报像素更准），换算到点击坐标空间。
   */
  const locateWithFastModel = async (
    target: string,
    ctx: ToolContext,
  ): Promise<{
    target: string;
    source: "uia" | "local-ocr" | "fast-vision";
    coordinate: [number, number];
    width?: number;
    height?: number;
    scale?: number;
    imageCoordinate?: [number, number];
    imageWidth?: number;
    imageHeight?: number;
    model?: string;
    elementName?: string;
    ocrText?: string;
    ocrScore?: number;
    ocrScope?: string;
    elapsedMs: number;
  }> => {
    const started = Date.now();
    try {
      const snap = await executeComputerAction(
        backend,
        { kind: "snapshot", maxDepth: 8, maxNodes: 400 },
        { signal: ctx.signal },
      );
      const elements = Array.isArray(snap.elements)
        ? (snap.elements as Array<Record<string, unknown>>)
        : [];
      const norm = (value: unknown): string =>
        String(value ?? "").trim().toLowerCase().replace(/\s+/g, "");
      const want = norm(target);
      const withRect = elements.filter((element) => {
        const rect = element.rect as
          | { x?: unknown; y?: unknown; w?: unknown; h?: unknown }
          | null
          | undefined;
        return (
          rect &&
          [rect.x, rect.y, rect.w, rect.h].every(
            (value) => typeof value === "number" && Number.isFinite(value),
          )
        );
      });
      const exact = withRect.filter((element) => norm(element.name) === want);
      const fuzzy = withRect.filter((element) => {
        const name = norm(element.name);
        return name.length > 0 && (name.includes(want) || want.includes(name));
      });
      const chosen =
        exact.length === 1
          ? exact[0]
          : exact.length === 0 && fuzzy.length === 1
            ? fuzzy[0]
            : undefined;
      if (chosen && chosen.rect) {
        const rect = chosen.rect as { x: number; y: number; w: number; h: number };
        return {
          target,
          source: "uia",
          coordinate: [Math.round(rect.x + rect.w / 2), Math.round(rect.y + rect.h / 2)],
          ...(typeof chosen.name === "string" ? { elementName: chosen.name } : {}),
          elapsedMs: Date.now() - started,
        };
      }
    } catch {
      // 无障碍树不可用或超时时继续走快模型视觉定位
    }
    const fast = options.fastVision;
    const recognize =
      options.localOcr === false ? null : (options.localOcr ?? getLocalOcr(backend.stateDir));
    if (!fast && !recognize) {
      throw new ComputerError(
        "COMPUTER_FAILED",
        "未在控件树找到该目标，且本地文字识别与快模型视觉定位都不可用：请改用坐标 click 或 snapshot+press #N",
      );
    }
    const cfg = resolveConfig();
    const dir = path.join(backend.stateDir, "screenshots");
    await mkdir(dir, { recursive: true });
    const outPath = path.join(dir, `locate-${Date.now()}-${randomBytes(3).toString("hex")}.jpg`);
    try {
      const baseScale = Math.min(1, Math.max(0.1, Number(cfg.defaultScale) || 1));
      let shot = await executeComputerAction(
        backend,
        { kind: "screenshot", outPath, scale: baseScale, maxEdge: MAX_VISION_SCREENSHOT_EDGE },
        { signal: ctx.signal },
      );
      const width = Number(shot.width ?? 0);
      const height = Number(shot.height ?? 0);
      let scale = Number(shot.scale ?? baseScale);
      if (!(width > 0 && height > 0) || !(scale > 0)) {
        throw new ComputerError("COMPUTER_FAILED", "定位截图尺寸无效");
      }
      // 兼容未实现 maxEdge 的后端：第一次拍出来超过视觉上限时按比例补拍一次
      if (Math.max(width * scale, height * scale) > MAX_VISION_SCREENSHOT_EDGE) {
        const cap = Math.max(
          0.1,
          Math.floor((MAX_VISION_SCREENSHOT_EDGE / Math.max(width, height)) * 1000) / 1000,
        );
        if (cap < scale - 0.001) {
          shot = await executeComputerAction(
            backend,
            { kind: "screenshot", outPath, scale: cap, maxEdge: MAX_VISION_SCREENSHOT_EDGE },
            { signal: ctx.signal },
          );
          scale = Number(shot.scale ?? cap);
        }
      }
      const imageWidth = Math.max(1, Math.round(width * scale));
      const imageHeight = Math.max(1, Math.round(height * scale));
      // 本地 OCR 默认只看前台窗口矩形：避免后台窗口的同名文字被误点（参考 OmniParser/ScreenSpot 的区域化落地）
      let foregroundRect: { x: number; y: number; w: number; h: number } | null = null;
      try {
        const winRes = await executeComputerAction(backend, { kind: "listWindows" }, { signal: ctx.signal });
        const wins = Array.isArray(winRes.windows)
          ? (winRes.windows as Array<Record<string, unknown>>)
          : [];
        const withRect = wins.filter((w) => w && w.rect && typeof w.rect === "object");
        const chosen = withRect.find((w) => w.focused === true) ?? withRect[0];
        const rect = chosen?.rect as Record<string, unknown> | undefined;
        if (rect) {
          const x = Number(rect.x);
          const y = Number(rect.y);
          const w = Number(rect.w);
          const h = Number(rect.h);
          if ([x, y, w, h].every(Number.isFinite) && w > 0 && h > 0) {
            foregroundRect = { x, y, w, h };
          }
        }
      } catch {
        // 窗口信息是尽力而为：拿不到就退回全屏匹配
      }
      if (recognize) {
        try {
          const ocr = await recognize(outPath, { signal: ctx.signal, timeoutMs: 20_000 });
          let ocrLines = ocr?.lines ?? [];
          const ocrW = ocr && ocr.width > 0 ? ocr.width : imageWidth;
          const ocrH = ocr && ocr.height > 0 ? ocr.height : imageHeight;
          if (ocr && foregroundRect && ocrLines.length > 0) {
            const fg = foregroundRect;
            ocrLines = ocrLines.filter((line) => {
              const cx = (((line.box[0] + line.box[2]) / 2) / ocrW * imageWidth) / scale;
              const cy = (((line.box[1] + line.box[3]) / 2) / ocrH * imageHeight) / scale;
              return cx >= fg.x && cx <= fg.x + fg.w && cy >= fg.y && cy <= fg.y + fg.h;
            });
          }
          if (ocrLines.length > 0) {
            const matched = matchOcrLine(ocrLines, target);
            if (matched) {
              const cx = (matched.line.box[0] + matched.line.box[2]) / 2;
              const cy = (matched.line.box[1] + matched.line.box[3]) / 2;
              const ix = Math.min(imageWidth - 1, Math.max(0, Math.round((cx / ocrW) * imageWidth)));
              const iy = Math.min(imageHeight - 1, Math.max(0, Math.round((cy / ocrH) * imageHeight)));
              return {
                target,
                source: "local-ocr",
                coordinate: [Math.round(ix / scale), Math.round(iy / scale)],
                imageCoordinate: [ix, iy],
                imageWidth,
                imageHeight,
                width,
                height,
                scale,
                model: "local-ocr",
                ocrText: matched.line.text,
                ocrScore: matched.line.score,
                ocrScope: foregroundRect ? "foreground-window" : "screen",
                elapsedMs: Date.now() - started,
              };
            }
          }
        } catch {
          // 本地 OCR 不可用或超时：继续尝试快模型
        }
      }
      if (!fast) {
        throw new ComputerError(
          "COMPUTER_FAILED",
          "本地文字识别没有找到该目标，且快模型视觉定位不可用：请改用坐标 click 或 snapshot+press #N",
        );
      }
      const data = await readFile(outPath);
      const dataUrl = `data:image/jpeg;base64,${data.toString("base64")}`;
      let text = "";
      let visionUsage: Usage | undefined;
      const callAt = Date.now();
      for await (const event of fast.provider.complete({
        model: fast.model,
        messages: [
          {
            role: "system",
            content:
              '你是桌面 UI 目标定位器。坐标使用 0..1000 归一化值（左上角 0,0；右下角 1000,1000），只输出一个 JSON 对象 {"x":number,"y":number}。',
          },
          {
            role: "user",
            content: `图片分辨率为 ${imageWidth}x${imageHeight} 像素。请定位界面中与「${target}」对应的按钮、链接、输入框或可见文字的中心点，用 0..1000 的相对坐标表示（x 向右、y 向下）。只输出 JSON {"x":number,"y":number}，不要解释。`,
            images: [{ url: dataUrl, detail: "high" }],
          },
        ],
        tools: [],
        temperature: 0,
        maxTokens: 120,
        reasoningEffort: "off",
        ...(ctx.signal ? { signal: ctx.signal } : {}),
      })) {
        if (event.type === "text") text += event.delta;
        if (event.type === "usage") {
          visionUsage = mergeUsage(visionUsage, event.usage);
        }
      }
      if (visionUsage) {
        fast.onUsage?.({
          model: fast.name ?? fast.model,
          at: callAt,
          usage: visionUsage,
        });
      }
      const parsed = parseLocatedPoint(text);
      if (!parsed) {
        throw new ComputerError(
          "COMPUTER_FAILED",
          `快模型未返回有效坐标：${text.trim().slice(0, 160) || "(空响应)"}`,
        );
      }
      const normX = Math.min(1000, Math.max(0, parsed.x));
      const normY = Math.min(1000, Math.max(0, parsed.y));
      const ix = Math.min(imageWidth - 1, Math.max(0, Math.round((normX / 1000) * imageWidth)));
      const iy = Math.min(imageHeight - 1, Math.max(0, Math.round((normY / 1000) * imageHeight)));
      return {
        target,
        source: "fast-vision",
        coordinate: [Math.round(ix / scale), Math.round(iy / scale)],
        imageCoordinate: [ix, iy],
        imageWidth,
        imageHeight,
        width,
        height,
        scale,
        model: fast.model,
        elapsedMs: Date.now() - started,
      };
    } finally {
      await rm(outPath, { force: true }).catch(() => undefined);
    }
  };

  const hitLocationText = (hit: Awaited<ReturnType<typeof locateWithFastModel>>): string =>
    hit.source === "uia"
      ? `无障碍控件「${hit.elementName ?? hit.target}」[${hit.coordinate[0]}, ${hit.coordinate[1]}]（UIA，耗时 ${hit.elapsedMs}ms）`
      : hit.source === "local-ocr"
        ? `图片像素 [${hit.imageCoordinate?.[0]}, ${hit.imageCoordinate?.[1]}]，文字「${hit.ocrText ?? hit.target}」，本地 OCR，scale=${hit.scale}，耗时 ${hit.elapsedMs}ms`
        : `图片像素 [${hit.imageCoordinate?.[0]}, ${hit.imageCoordinate?.[1]}]，scale=${hit.scale}，耗时 ${hit.elapsedMs}ms，模型 ${hit.model}`;

  const hitMeta = (hit: Awaited<ReturnType<typeof locateWithFastModel>>): Record<string, unknown> => ({
    target: hit.target,
    source: hit.source,
    coordinate: hit.coordinate,
    ...(hit.elementName ? { element_name: hit.elementName } : {}),
    ...(hit.ocrText ? { ocr_text: hit.ocrText } : {}),
    ...(hit.ocrScore !== undefined ? { ocr_score: hit.ocrScore } : {}),
    ...(hit.ocrScope ? { ocr_scope: hit.ocrScope } : {}),
    ...(hit.imageCoordinate ? { image_coordinate: hit.imageCoordinate } : {}),
    ...(hit.imageWidth !== undefined ? { image_width: hit.imageWidth } : {}),
    ...(hit.imageHeight !== undefined ? { image_height: hit.imageHeight } : {}),
    ...(hit.width !== undefined ? { width: hit.width } : {}),
    ...(hit.height !== undefined ? { height: hit.height } : {}),
    ...(hit.scale !== undefined ? { scale: hit.scale } : {}),
    ...(hit.model ? { model: hit.model } : {}),
    elapsed_ms: hit.elapsedMs,
  });

  const computerLocateText = define({
    name: "computer_locate_text",
    description:
      "Locate a visible UI target by text/description and return its click coordinate without clicking. " +
      "Prefers the foreground window's accessibility element table (exact, fast), then matches visible text via local OCR, and falls back to the fast vision model. " +
      "Parameters: text (target label or description, e.g. '等号', '保存').",
    risk: "read",
    readonly: true,
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Visible target text or control description." },
      },
      required: ["text"],
      additionalProperties: false,
    },
    async run(input, ctx) {
      await gate("computer_locate_text");
      const target = requiredString(input, "text").trim();
      if (!target || target.length > 200) {
        throw new InputError("text must be 1..200 characters");
      }
      const hit = await locateWithFastModel(target, ctx);
      return ok(
        `定位「${target}」：点击坐标 ${pointText(ctx, hit.coordinate)}（${hitLocationText(hit)}）`,
        { meta: hitMeta(hit) },
      );
    },
  });

  const computerClickText = define({
    name: "computer_click_text",
    description:
      "Locate a visible target by text/description and click it in one step (no pixel math). " +
      "Prefers the foreground window's accessibility element table (exact, fast), then matches visible text via local OCR, and falls back to the fast vision model. " +
      "Use when the target label/text is clear (line command: click_text 等号 / click_text 保存), or for small/uncertain buttons. " +
      "Parameters: text (target label or description), action (click [default] | right_click | double_click).",
    risk: "write",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Visible target text or control description." },
        action: {
          type: "string",
          enum: ["click", "right_click", "double_click"],
          description: "Default click.",
        },
      },
      required: ["text"],
      additionalProperties: false,
    },
    async run(input, ctx) {
      await gate("computer_click_text");
      const target = requiredString(input, "text").trim();
      if (!target || target.length > 200) {
        throw new InputError("text must be 1..200 characters");
      }
      const action = input.action === undefined ? "click" : String(input.action);
      if (!["click", "right_click", "double_click"].includes(action)) {
        throw new InputError("action must be click, right_click or double_click");
      }
      const hit = await locateWithFastModel(target, ctx);
      const verb = action === "right_click" ? "右键点击" : action === "double_click" ? "双击" : "点击";
      const how =
        hit.source === "uia"
          ? "无障碍控件定位并已"
          : hit.source === "local-ocr"
            ? "本地 OCR 定位并已"
            : "快模型定位并已";
      const clickRes = await executeComputerAction(
        backend,
        { kind: "click", coordinate: hit.coordinate, action2: action },
        { signal: ctx.signal, inputSpeed: resolveInputSpeed() },
      );
      const change = changeSummaryFromResult(clickRes);
      return ok(
        `${how}${verb}「${target}」：${pointText(ctx, hit.coordinate)}（${hitLocationText(hit)}）\n${change.text}`,
        { meta: { ...hitMeta(hit), action, change: change.meta } },
      );
    },
  });

  // ---- 控件操作（不移动鼠标） ---------------------------------------------

  const isValuePatternUnsupported = (error: unknown): boolean => {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return (
      message.includes("VALUE_PATTERN_UNSUPPORTED") ||
      /does not support ValuePattern|Unsupported Pattern|GetCurrentPattern/i.test(message)
    );
  };

  const makeActTool = (
    name: string,
    kind: "invoke" | "set_value" | "focus",
    description: string,
    extraProps: Record<string, unknown>,
    extraRequired: string[],
  ): Tool =>
    define({
      name,
      description:
        `${description} Parameters: target (element number #N from the latest computer_snapshot, or its raw element id)` +
        `${extraRequired.length ? ", " + extraRequired.join(", ") : ""}, require_foreground (optional bool, default true — refuses when the target window is not the foreground window). ` +
        "Returns a change summary comparing foreground window title and focused control (with its text/value) before vs after the action.",
      risk: "write",
      inputSchema: {
        type: "object",
        properties: {
          target: {
            type: "string",
            description: "Element number from computer_snapshot (#N) or its raw element id.",
          },
          require_foreground: {
            type: "boolean",
            description: "Refuse unless the target window is the foreground window (default true).",
          },
          ...extraProps,
        },
        required: ["target", ...extraRequired],
        additionalProperties: false,
      },
      async run(input, ctx) {
        await gate(name);
        const rawTarget = requiredString(input, "target");
        const locator = resolveLocatorRef(rawTarget);
        const requireForeground = optionalBoolean(input, "require_foreground") !== false;
        const value = kind === "set_value" ? requiredString(input, "value") : undefined;
        const action: ComputerAction = {
          kind: "control",
          op: kind as "invoke" | "set_value" | "focus",
          locator,
          requireForeground,
          ...(value !== undefined ? { value } : {}),
        };
        let res: Record<string, unknown>;
        let fallbackNote = "";
        try {
          res = await executeComputerAction(backend, action, {
            signal: ctx.signal,
            timeoutMs: 20000,
          });
        } catch (error) {
          if (kind !== "set_value" || value === undefined || !isValuePatternUnsupported(error)) {
            throw error;
          }
          const point = resolveSnapshotPoint(rawTarget);
          if (!point) {
            throw new InputError("type #N 回退失败：目标不是 #N 编号，无法点击控件中心；请重新 snapshot 后用 #N");
          }
          await executeComputerAction(
            backend,
            { kind: "click", coordinate: point.coordinate, action2: "click" },
            { signal: ctx.signal, inputSpeed: resolveInputSpeed() },
          );
          res = await executeComputerAction(
            backend,
            {
              kind: "type",
              text: value,
              sendEnter: false,
              typingIntervalMs: Math.max(0, Math.round(resolveConfig().typingIntervalMs || 0)),
            },
            { signal: ctx.signal, inputSpeed: resolveInputSpeed() },
          );
          fallbackNote = "（控件不支持 ValuePattern，已点击控件中心后按焦点输入）";
        }
        if (
          kind === "set_value" &&
          res.ok === false &&
          value !== undefined &&
          isValuePatternUnsupported(res.error)
        ) {
          const point = resolveSnapshotPoint(rawTarget);
          if (!point) {
            throw new InputError("type #N 回退失败：目标不是 #N 编号，无法点击控件中心；请重新 snapshot 后用 #N");
          }
          await executeComputerAction(
            backend,
            { kind: "click", coordinate: point.coordinate, action2: "click" },
            { signal: ctx.signal, inputSpeed: resolveInputSpeed() },
          );
          res = await executeComputerAction(
            backend,
            {
              kind: "type",
              text: value,
              sendEnter: false,
              typingIntervalMs: Math.max(0, Math.round(resolveConfig().typingIntervalMs || 0)),
            },
            { signal: ctx.signal, inputSpeed: resolveInputSpeed() },
          );
          fallbackNote = "（控件不支持 ValuePattern，已点击控件中心后按焦点输入）";
        }
        const win = res.window as { handle?: number; title?: string } | undefined;
        const verb = kind === "invoke" ? "触发控件" : kind === "set_value" ? "设置控件值" : "聚焦控件";
        const change = changeSummaryFromResult(res);
        return ok(`已${verb}（${rawTarget}）${fallbackNote}${win?.title ? `，窗口：${win.title}` : ""}\n${change.text}`, {
          meta: { action: kind, window: win ?? null, locator, ...(fallbackNote ? { fallback: "click_then_type" } : {}), change: change.meta },
        });
      },
    });

  const computerInvoke = makeActTool(
    "computer_invoke",
    "invoke",
    "Invoke the default action of a control (press a button, follow a link) without moving the pointer. Prefer this over computer_click whenever computer_snapshot exposes an Invoke pattern.",
    {},
    [],
  );

  const computerSetValue = makeActTool(
    "computer_set_value",
    "set_value",
    "Set a control value directly (text field, combo) without typing and without touching the clipboard.",
    { value: { type: "string", description: "New value." } },
    ["value"],
  );

  const computerFocus = makeActTool(
    "computer_focus",
    "focus",
    "Move keyboard focus to a control without clicking it. Follow with computer_type to type into it.",
    {},
    [],
  );

  // ---- 窗口 ---------------------------------------------------------------

  const makeWindowTool = (
    name: string,
    kind: "activate" | "move" | "close",
    description: string,
    extraProps: Record<string, unknown>,
    extraRequired: string[],
  ): Tool =>
    define({
      name,
      description:
        `${description} Parameters: window (required hwnd from computer_list_windows)` +
        `${extraRequired.length ? ", " + extraRequired.join(", ") : ""}.`,
      risk: "write",
      inputSchema: {
        type: "object",
        properties: {
          window: { type: "number", description: "Window handle (hwnd)." },
          ...extraProps,
        },
        required: ["window", ...extraRequired],
        additionalProperties: false,
      },
      async run(input, ctx) {
        await gate(name);
        const window = numberValue(input.window, "window");
        let rect: { x: number; y: number; w: number; h: number } | undefined;
        if (kind === "move") {
          const rawRect = input.rect;
          if (!rawRect || typeof rawRect !== "object" || Array.isArray(rawRect)) {
            throw new InputError("rect must be {x, y, w, h} numbers");
          }
          const r = rawRect as Record<string, unknown>;
          rect = {
            x: numberValue(r.x, "rect.x"),
            y: numberValue(r.y, "rect.y"),
            w: numberValue(r.w, "rect.w"),
            h: numberValue(r.h, "rect.h"),
          };
        }
        const res = await executeComputerAction(
          backend,
          {
            kind: "window",
            op: kind as "activate" | "move" | "close",
            handle: window,
            ...(rect ? { rect } : {}),
          },
          { signal: ctx.signal, timeoutMs: 15000 },
        );
        const meta: Record<string, unknown> = {
          action: (res.action as string | undefined) ?? kind,
          handle: typeof res.handle === "number" ? res.handle : window,
        };
        if (res.rect) meta.rect = res.rect;
        if (kind === "move") {
          const actual = res.rect as
            | { x?: number; y?: number; w?: number; h?: number }
            | undefined;
          const actualText = actual
            ? `，实际 rect=@${actual.x},${actual.y} ${actual.w}x${actual.h}`
            : "";
          return ok(
            `窗口已移动：hwnd=${window}${actualText}。窗口位置/尺寸可能受 DPI 或系统最小尺寸影响与请求不一致；继续按坐标点击前请重新 screenshot 或 snapshot 校正。`,
            { meta },
          );
        }
        const verb = kind === "activate" ? "已激活" : "已请求关闭";
        return ok(`窗口${verb}：hwnd=${window}`, { meta });
      },
    });

  const computerActivateWindow = makeWindowTool(
    "computer_activate_window",
    "activate",
    "Bring a window to the foreground. Use after computer_list_windows; returning focus matters for coordinate clicks.",
    {},
    [],
  );

  const computerMoveWindow = makeWindowTool(
    "computer_move_window",
    "move",
    "Move/resize a window to an explicit rectangle {x, y, w, h} in virtual-screen pixels.",
    {
      rect: {
        type: "object",
        description: "Target rectangle {x,y,w,h} in virtual-screen pixels.",
        properties: {
          x: { type: "number" },
          y: { type: "number" },
          w: { type: "number" },
          h: { type: "number" },
        },
        required: ["x", "y", "w", "h"],
      },
    },
    ["rect"],
  );

  const computerCloseWindow = makeWindowTool(
    "computer_close_window",
    "close",
    "Ask a window to close (posts WM_CLOSE; the app may prompt to save). This is a request, not a kill.",
    {},
    [],
  );

  // ---- 运行时 -------------------------------------------------------------

  const computerDoctor = define({
    name: "computer_doctor",
    description:
      "Self-check the computer-use runtime: OS / desktop session / UI Automation or AT-SPI availability / state directory / pending stop / active mode and foreground window. Run this first when a computer_* call fails without an obvious cause.",
    risk: "read",
    readonly: true,
    inputSchema: { type: "object", properties: {}, required: [], additionalProperties: false },
    async run(_input, ctx) {
      await gate("computer_doctor");
      const view = await probeComputer({
        backend,
        config: resolveConfig(),
        isApproved: options.isApproved(),
        signal: ctx.signal,
      });
      const lines = [
        `平台：${view.platform}（${view.supported ? "支持" : "不支持"}）${view.target === "remote" ? " · 远端 SSH 桌面" : ""}`,
        ...(view.os ? [`系统：${view.os}`] : []),
        ...(view.sessionUser
          ? [
              `桌面会话：${view.sessionUser}（${view.sessionType ?? "?"}）${view.sessionLocked ? " · 已锁屏" : " · 未锁屏"}`,
            ]
          : []),
        ...(view.powershell
          ? [`PowerShell：${view.powershell}（${view.edition ?? "?"}）`]
          : []),
        ...(view.atspi !== undefined
          ? [`AT-SPI 控件树：${view.atspi ? "可用" : "不可用"}${view.atspiError ? `（${view.atspiError}）` : ""}`]
          : []),
        ...(view.uia !== undefined
          ? [`UI Automation：${view.uia ? "可用" : "不可用"}${view.uiaError ? `（${view.uiaError}）` : ""}`]
          : []),
        ...(view.uinput !== undefined
          ? [`uinput 键鼠注入：${view.uinput ? "可用" : "不可用"}`]
          : []),
        ...(view.tempWritable !== undefined
          ? [`状态目录可写：${view.tempWritable ? "是" : "否"}（${view.stateDir ?? "?"}）`]
          : []),
        `运行模式：${view.mode}；工具分档：${view.toolMode}；当前 Bot 已批准：${options.isApproved() ? "是" : "否"}`,
        `急停：${view.stopped ? `是（${view.stopReason ?? "unknown"}）` : "否"}；接管提示条：${view.guardRunning ? "运行中" : "未运行"}`,
        `停止热键：${view.stopHotkey}`,
        ...(view.foreground
          ? [
              view.target === "remote"
                ? `前台窗口：handle=${view.foreground.handle} 「${view.foreground.title}」`
                : `前台窗口：hwnd=${view.foreground.handle} 「${view.foreground.title}」`,
            ]
          : []),
        ...(view.error ? [`错误：${view.error}`] : []),
      ];
      return ok(lines.join("\n"), { meta: { ...view } });
    },
  });

  const computerBrowser = define({
    name: "computer_browser",
    description:
      "List Chromium DevTools targets over the loopback CDP endpoint (set the CDP port in settings, or pass port). Read-only: returns each page id/title/url so you can decide to drive the web UI through CDP instead of pixels. Returns an empty list with a note when no port is configured or the endpoint is closed.",
    risk: "read",
    readonly: true,
    inputSchema: {
      type: "object",
      properties: {
        port: { type: "number", description: "Override the configured CDP port for this call." },
      },
      required: [],
      additionalProperties: false,
    },
    async run(input, ctx) {
      await gate("computer_browser");
      if (backend.platform !== "win32") {
        return ok(
          "远端 / 非 Windows 桌面暂不支持通过宿主直连 CDP：请在远端主机上访问 http://127.0.0.1:<port>/json 查看，或改用 browser_* / bash。",
          { meta: { port: 0, pages: 0 } },
        );
      }
      const cfg = resolveConfig();
      const port = Math.trunc(Number(optionalNumber(input, "port") ?? cfg.cdpPort ?? 0));
      if (!Number.isFinite(port) || port <= 0) {
        return ok(
          "CDP 未配置：在「全局设置 → 电脑操作」填写 Chrome/Edge 的 --remote-debugging-port 后可用",
          { meta: { port: 0, pages: 0 } },
        );
      }
      const fetchJson =
        options.fetchJson ??
        (async (url: string, init?: { signal?: AbortSignal }) => {
          const response = await fetch(url, { signal: init?.signal });
          return (await response.json()) as unknown;
        });
      try {
        const list = await fetchJson(`http://127.0.0.1:${port}/json/list`, {
          signal: ctx.signal,
        });
        const pages = Array.isArray(list)
          ? (list as Array<{
              id?: string;
              type?: string;
              title?: string;
              url?: string;
              webSocketDebuggerUrl?: string;
            }>)
          : [];
        const lines = pages.map(
          (page) =>
            `${page.type ?? "page"} | ${page.title ?? ""} | ${page.url ?? ""} | id=${page.id ?? ""}`,
        );
        if (lines.length === 0) lines.push("(没有可用的 CDP 页面)");
        return ok(`CDP 端口 ${port} 共 ${pages.length} 个页面：\n${lines.join("\n")}`, {
          meta: { port, pages: pages.length },
        });
      } catch (error) {
        return ok(
          `CDP 端点不可达（127.0.0.1:${port}）：${error instanceof Error ? error.message : String(error)}`,
          { meta: { port, pages: 0 } },
        );
      }
    },
  });

  const computerSetMode = define({
    name: "computer_set_mode",
    description:
      "Change the runtime mode to one of disabled / readonly / manual / auto. Only works when the setting「允许模型自行修改运行模式」(aiCanChangeMode) is on; otherwise this tool refuses. Refused in disabled mode as well.",
    risk: "write",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["disabled", "readonly", "manual", "auto"],
          description: "Target runtime mode.",
        },
      },
      required: ["mode"],
      additionalProperties: false,
    },
    async run(input) {
      if (!options.setMode) {
        throw new ComputerError("COMPUTER_FAILED", "设置服务不可用，无法修改运行模式");
      }
      const cfg = resolveConfig();
      if (cfg.mode === "disabled") {
        throw new ComputerError(
          "COMPUTER_DISABLED",
          "电脑操作已禁用：无法在禁用模式下修改运行模式（需用户在设置中先解除禁用）",
        );
      }
      if (cfg.aiCanChangeMode !== true) {
        throw new ComputerError(
          "COMPUTER_FAILED",
          "当前未允许模型修改运行模式（设置「允许模型自行修改运行模式」未开启）",
        );
      }
      const mode = String(input.mode ?? "");
      if (!["disabled", "readonly", "manual", "auto"].includes(mode)) {
        throw new InputError("mode must be disabled, readonly, manual or auto");
      }
      await options.setMode(mode as ComputerUseMode);
      return ok(`运行模式已改为 ${mode}`, { meta: { mode, changed_by: "ai" } });
    },
  });

  /** 把单条动作结果压成简短摘要，避免长截图路径/重复文本累积进消息历史吃 token。 */
  /** 观测类命令返回多行结果（窗口列表 / 控件树 / 自检），批量摘要必须保留正文而不是只留首行 */
  const FULL_RESPONSE_COMMANDS = new Set([
    "windows",
    "snapshot",
    "doctor",
    "computer_list_windows",
    "computer_snapshot",
    "computer_doctor",
  ]);
  const batchStepSummary = (raw: string, ok: boolean, content: string): string => {
    const label = raw.split(/\s+/)[0] || raw;
    if (!ok) return `[${raw}] ${content.slice(0, 120)}`;
    if (label === "screenshot" || label === "computer_screenshot") {
      // 普通截图只回 ok（模型直接看图）；--no-context 截图没有图片，需要把存档路径带给模型
      if (raw.includes("--no-context")) {
        const firstLine = String(content || "ok").split("\n")[0] || "ok";
        return `[${raw}] ${firstLine.slice(0, 200)}`;
      }
      return `[${raw}] ok`;
    }
    if (FULL_RESPONSE_COMMANDS.has(label)) {
      const body = String(content || "").trim();
      // 控件树（如计算器约 125 个节点）可达 1.5 万字符，上限要留够，否则数字键盘会被截掉
      return `[${raw}]\n${body.length > 20000 ? `${body.slice(0, 20000)}\n…(已截断)` : body}`;
    }
    const text = String(content || "ok");
    const first = text.split("\n")[0] || "ok";
    const summary = text.split("\n").find((line) => line.startsWith("变化摘要："));
    if (summary) {
      const detail = text
        .slice(text.indexOf(summary) + summary.length)
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .join("；");
      return `[${raw}] ${first.slice(0, 80)}｜${summary}${detail ? ` ${detail.slice(0, 240)}` : ""}`;
    }
    return `[${raw}] ${first.slice(0, 80)}`;
  };

  const computerBatch = define({
    name: "computer_batch",
    description:
      "Execute up to 12 computer actions in one call to avoid extra model round trips. " +
      "Parameter: commands (array of 1..12 line-command strings, e.g. ['screenshot', 'click 412 88', 'type hello', 'press ctrl+c', 'done']). " +
      "Commands: click/right_click/double_click x y | click/right_click/double_click #N, move x y, drag x1 y1 x2 y2, type 文本 | type #N 文本, press ctrl+c | press #N, focus #N, hold/release key, scroll x y down 3 (clicks 1..20, above 20 clamped to 20), screenshot | screenshot --no-context, snapshot [--depth N] [--nodes N] [--only buttons|inputs|text] [--offset N] [--limit N] [--brief] [--grep 关键词], windows, cursor, activate <hwnd>, close_window <hwnd>, move_window <hwnd> x y w h, wait 1000, doctor, stop. " +
      "Put click/type/press actions back-to-back; do NOT insert 'wait 1000' between them (each input already has a short human-like pause). " +
      "Add a single 'screenshot' only at the END of the batch to verify the result, not after every action. " +
      "The final screenshot is returned as a visual image in this tool result — do NOT re-capture it with bash screencapture and do NOT call image_view on it. " +
      "Click/drag/move/scroll coordinates are pixels on the screenshot image returned by the tool; the tools convert them to the click coordinate space automatically, so never multiply by the scale in the result. " +
      "For named controls (buttons, fields) prefer snapshot first, then click #N / press #N / type #N / focus #N which never needs pixel math. " +
      "In per-command execution the first failed command stops the batch and reports how many completed; no prefix is ever replayed. " +
      "Optional stop conditions: stop_on_text (stop when a control with this text/name appears), stop_on_window_change (stop when the foreground window changes), stop_on_error (default true). " +
      "Each command runs through the same mode gate and approval checks. Click/type/keypress/invoke/set_value/focus commands also report a before/after change summary (window title and focus control) in the batch output.",
    risk: "write",
    inputSchema: {
      type: "object",
      properties: {
        commands: {
          type: "array",
          minItems: 1,
          maxItems: 12,
          items: { type: "string", maxLength: 2000 },
          description: "Line commands to execute in order (at most 12 per call; split longer sequences into multiple calls).",
        },
        stop_on_error: {
          type: "boolean",
          description: "Stop at the first failed command and report how many completed (default true; no prefix replay).",
        },
        stop_on_text: {
          type: "string",
          description: "Optional stop condition: after each command check the UIA tree and stop the batch when a control name/value contains this text.",
        },
        stop_on_window_change: {
          type: "boolean",
          description: "Optional stop condition: stop the batch when the foreground window handle changes.",
        },
      },
      required: ["commands"],
      additionalProperties: false,
    },
    async run(input, ctx) {
      await gate("computer_batch");
      const commands = input.commands;
      if (!Array.isArray(commands) || commands.length < 1 || commands.length > 12) {
        const count = Array.isArray(commands) ? commands.length : 0;
        throw new InputError(
          `commands must be an array of 1..12 strings（收到 ${count} 条；超过 12 条请拆成多批提交，每批最多 12 条）`,
        );
      }
      const stopOnError = input.stop_on_error !== false;
      const stopOnText =
        typeof input.stop_on_text === "string" && input.stop_on_text.trim()
          ? input.stop_on_text.trim()
          : undefined;
      const stopOnWindowChange = input.stop_on_window_change === true;
      const hasStopCondition = Boolean(stopOnText || stopOnWindowChange);
      const effective: Array<{ raw: string; parsed: { name: string; input: Record<string, unknown> } }> = [];
      for (const raw of commands) {
        if (typeof raw !== "string" || raw.trim() === "done") continue;
        const parsed = parseComputerActionLine(raw);
        if (!parsed) return fail("COMPUTER_FAILED", `[${raw}] 非法命令`);
        effective.push({ raw, parsed });
      }
      // 快路径：远端后端支持一次 SSH 执行多条动作；本机 Mac 也在一次注入进程内顺序执行
      if (backend.executeBatch && effective.length > 1 && !hasStopCondition) {
        const batchCfg = resolveConfig();
        const typingIntervalMs = Math.max(0, Math.round(batchCfg.typingIntervalMs || 0));
        const actions = effective.map((entry, index) =>
          parsedToAction(
            { ...entry.parsed, input: applyFrame(entry.parsed.name, entry.parsed.input, ctx) },
            path.join(backend.stateDir, "screenshots", `batch-${Date.now()}-${index}.png`),
            typingIntervalMs,
          ),
        );
        if (actions.every((action) => action !== null)) {
          const results = await backend.executeBatch(actions as ComputerAction[], {
            signal: ctx.signal,
            inputSpeed: batchCfg.inputSpeed,
          });
          const steps: string[] = [];
          let images: ImageInput[] | undefined;
          let failed = false;
          let failedIndex: number | undefined;
          let frameUnchanged = false;
          let foregroundTitle = "";
          let fastShotMeta:
            | { width: number; height: number; scale: number; imageWidth: number; imageHeight: number; offsetX: number; offsetY: number }
            | undefined;
          for (let index = 0; index < results.length; index += 1) {
            const result: import("./backend.ts").PsResult = results[index] ?? { ok: false, content: "无结果" };
            if (!result.ok) {
              failed = true;
              if (failedIndex === undefined) failedIndex = index;
            }
            const errMsg = result.error && typeof result.error === "object" && "message" in result.error ? String((result.error as { message?: unknown }).message ?? "") : "";
            steps.push(batchStepSummary(effective[index]?.raw ?? "", result.ok, result.ok ? "ok" : (errMsg || String(result.content))));
            const fg = result.foreground as { title?: unknown } | undefined;
            if (fg && typeof fg.title === "string" && fg.title) foregroundTitle = fg.title;
            const mime = result.imageMime as string | undefined;
            const inline = typeof result.imageBase64 === "string" ? result.imageBase64 : "";
            if (inline && (mime === "image/jpeg" || mime === "image/png")) {
              // 与独立 computer_screenshot 共用画面门控：整屏没变时不再重复注入大图
              const gateKey = `${options.botId}:${ctx.turnId}:${ctx.workspace}:batch-screenshot`;
              const hash = createHash("sha256").update(inline).digest("hex");
              const cached = frameGates.get(gateKey);
              frameUnchanged = Boolean(cached && cached.hash === hash && Date.now() - cached.at < FRAME_GATE_TTL_MS);
              frameGates.set(gateKey, { hash, at: Date.now() });
              if (frameGates.size > 64) frameGates.delete(frameGates.keys().next().value as string);
              if (!frameUnchanged) images = [{ url: `data:${mime};base64,${inline}`, detail: "auto" }];
              if (actions[index]?.kind === "screenshot") {
                const size = readImageSize(Buffer.from(inline, "base64"));
                const coordW = Number(result.width ?? 0);
                const coordH = Number(result.height ?? 0);
                const scale = Number(result.scale ?? 1);
                const predictedW = Math.max(1, Math.round(coordW * scale));
                const predictedH = Math.max(1, Math.round(coordH * scale));
                const sizeMatches = (candidateW: number, candidateH: number): boolean =>
                  Boolean(
                    size &&
                      candidateW > 0 &&
                      candidateH > 0 &&
                      Math.abs(size.width - candidateW) <= Math.max(2, candidateW * 0.05) &&
                      Math.abs(size.height - candidateH) <= Math.max(2, candidateH * 0.05),
                  );
                // 后端可能报坐标空间而图片字节同比例缩小（2560x1600 → 1600x1000）：
                // 与独立截图路径一样识别，否则快路径拿不到截图帧、后续坐标不会自动换算。
                const sameAspect = Boolean(
                  size &&
                    coordW > 0 &&
                    coordH > 0 &&
                    size.width > 0 &&
                    size.height > 0 &&
                    Math.abs(size.width / size.height - coordW / coordH) < 0.02,
                );
                if (size && (sizeMatches(predictedW, predictedH) || sizeMatches(coordW, coordH) || sameAspect)) {
                  const offset = Array.isArray(result.virtual_offset)
                    ? result.virtual_offset.map(Number)
                    : [0, 0];
                  fastShotMeta = {
                    width: coordW,
                    height: coordH,
                    scale,
                    imageWidth: size.width,
                    imageHeight: size.height,
                    offsetX: Number(offset[0] ?? 0),
                    offsetY: Number(offset[1] ?? 0),
                  };
                }
              }
            }
          }
          if (failed) {
            const failedAt =
              failedIndex === undefined
                ? ""
                : `第 ${failedIndex + 1} 条失败（之前 ${failedIndex} 条已执行一次，后续不再重放）\n`;
            return fail("COMPUTER_FAILED", `${failedAt}${steps.join("\n")}`);
          }
          const fgNote = foregroundTitle ? `\n前台应用：${foregroundTitle}` : "";
          let note = "";
          if (images) {
            const meta = fastShotMeta;
            if (meta && meta.width > 0 && (meta.imageWidth !== meta.width || meta.imageHeight !== meta.height)) {
              note = `\n截图已作为视觉输入随本条结果发送（图片 ${meta.imageWidth}x${meta.imageHeight}、点击坐标空间 ${meta.width}x${meta.height}）；直接用图片像素坐标操作，工具层自动换算。`;
              if (!frameUnchanged) {
                recordFrame(ctx, {
                  width: meta.width,
                  height: meta.height,
                  image_width: meta.imageWidth,
                  image_height: meta.imageHeight,
                  virtual_offset: [meta.offsetX, meta.offsetY],
                  inlined: true,
                });
              }
            } else {
              note = "\n截图已作为视觉输入随本条结果发送，可直接按图片像素坐标继续操作。";
            }
          } else if (frameUnchanged) {
            note = "\n画面与上一张截图相同（完全一致），未重复发送图片：如果这一批里刚做了点击/输入，很可能没有生效（焦点不对、坐标偏了或输入法拦截），不要原样重试。";
            if (effective.some((entry) => entry.raw.trim().startsWith("drag "))) {
              note += "\n拖动后画面没变化：先按 Escape 关掉仍打开的下拉菜单，检查形状填充不是『无填充』，并确认 drag 起终点都在白色画布内；不要直接 Ctrl+Z 重来。";
            }
          }
          return ok(`批量完成（单次连接）：\n${steps.join("\n")}${fgNote}${note}`, { images, meta: { count: effective.length, batch: true, ...(foregroundTitle ? { foreground: foregroundTitle } : {}), ...(frameUnchanged ? { unchanged: true } : {}) } });
        }
      }
      // 回退：逐条走工具（本机 Windows / 测试后端）
      const byName = new Map(tools.map((tool) => [tool.name, tool]));
      const steps: string[] = [];
      let images: ImageInput[] | undefined;
      let failed = false;
      let failedIndex: number | undefined;
      let completed = 0;
      let frameUnchanged = false;
      let foregroundTitle = "";
      let notInlined = false;
      let noContextShot = false;
      let shotMeta:
        | { width: number; height: number; scale: number; imageWidth?: number; imageHeight?: number; clickScale?: number }
        | undefined;
      let stoppedByCondition: string | undefined;
      let stoppedAt: number | undefined;
      let baselineHandle: number | undefined;
      if (stopOnWindowChange) {
        try {
          const probe = await executeComputerAction(
            backend,
            { kind: "foreground" },
            { signal: ctx.signal, timeoutMs: 8000 },
          );
          const fg = probe.foreground as { handle?: number } | undefined;
          if (fg && typeof fg.handle === "number") baselineHandle = fg.handle;
        } catch {
          // 拿不到基线时仅按文本停止条件判断
        }
      }
      const checkStopCondition = async (): Promise<string | undefined> => {
        if (stopOnWindowChange && baselineHandle !== undefined) {
          try {
            const probe = await executeComputerAction(
              backend,
              { kind: "foreground" },
              { signal: ctx.signal, timeoutMs: 8000 },
            );
            const fg = probe.foreground as { handle?: number; title?: string } | undefined;
            if (fg && typeof fg.handle === "number" && fg.handle !== baselineHandle) {
              return `前台窗口已切换（hwnd=${baselineHandle} → ${fg.handle}${fg.title ? ` 「${fg.title}」` : ""}）`;
            }
          } catch {
            // 探测失败不误判为满足条件
          }
        }
        if (stopOnText) {
          try {
            const snap = await executeComputerAction(
              backend,
              { kind: "snapshot", maxDepth: 8, maxNodes: 300 },
              { signal: ctx.signal, timeoutMs: 15000 },
            );
            const elements = Array.isArray(snap.elements)
              ? (snap.elements as Array<Record<string, unknown>>)
              : [];
            const want = stopOnText.toLowerCase();
            const hit = elements.find((element) => {
              const name = String(element.name ?? "").toLowerCase();
              const value = String(element.value ?? "").toLowerCase();
              return name.includes(want) || value.includes(want);
            });
            if (hit) {
              return `出现文本「${stopOnText}」（${String(hit.role ?? "控件")} ${String(hit.name || hit.value || "")}）`;
            }
          } catch {
            // 快照失败不误判为满足条件
          }
        }
        return undefined;
      };
      // 整批固定用模型实际看到的那张截图：批次中间的截图只用于验证，不改变本批坐标基准
      pinnedFrame = frameMap;
      pinningFrame = true;
      try {
      for (let index = 0; index < effective.length; index += 1) {
        const entry = effective[index]!;
        const tool = byName.get(entry.parsed.name);
        if (!tool || tool.name === "computer_batch") {
          steps.push(`[${entry.raw}] 工具不可用`);
          failed = true;
          if (failedIndex === undefined) failedIndex = index;
          if (stopOnError) break;
          continue;
        }
        const result = await tool.run(entry.parsed.input, ctx);
        if (!result.ok) {
          failed = true;
          if (failedIndex === undefined) failedIndex = index;
          steps.push(
            batchStepSummary(
              entry.raw,
              false,
              String(result.error?.message ?? result.content),
            ),
          );
          // 失败即中断：不继续执行后续命令，更不重放已成功的前缀
          if (stopOnError) break;
          continue;
        }
        completed += 1;
        steps.push(batchStepSummary(entry.raw, true, result.content));
        if (result.images?.length) images = result.images;
        const meta = result.meta as Record<string, unknown> | undefined;
        if (meta) {
          if (
            typeof meta.width === "number" &&
            typeof meta.height === "number" &&
            typeof meta.scale === "number"
          ) {
            shotMeta = {
              width: meta.width,
              height: meta.height,
              scale: meta.scale,
              ...(typeof meta.image_width === "number" ? { imageWidth: meta.image_width } : {}),
              ...(typeof meta.image_height === "number" ? { imageHeight: meta.image_height } : {}),
              ...(typeof meta.click_scale === "number" ? { clickScale: meta.click_scale } : {}),
            };
            if (meta.inlined === false && meta.unchanged !== true) {
              if (meta.no_context === true) noContextShot = true;
              else notInlined = true;
            }
          }
          if (meta.unchanged === true) frameUnchanged = true;
          const win = meta.window as { title?: unknown } | undefined;
          if (win && typeof win.title === "string" && win.title) foregroundTitle = win.title;
          if (typeof meta.foreground === "string" && meta.foreground) foregroundTitle = meta.foreground;
        }
        if (hasStopCondition && index < effective.length - 1) {
          const reason = await checkStopCondition();
          if (reason) {
            stoppedByCondition = reason;
            stoppedAt = index + 1;
            break;
          }
        }
      }
      } finally {
        pinningFrame = false;
        pinnedFrame = undefined;
      }
      if (failed) {
        const failedAt =
          failedIndex !== undefined
            ? `第 ${failedIndex + 1} 条失败（已完成 ${completed} 条；${
                stopOnError ? "后续命令已中断，未执行" : "后续命令继续执行"
              }）\n`
            : "";
        return fail("COMPUTER_FAILED", `${failedAt}${steps.join("\n")}`);
      }
      const fgNote = foregroundTitle ? `\n前台应用：${foregroundTitle}` : "";
      let note = "";
      if (images) {
        const imgW = shotMeta?.imageWidth ?? (shotMeta ? Math.round(shotMeta.width * shotMeta.scale) : 0);
        const imgH = shotMeta?.imageHeight ?? (shotMeta ? Math.round(shotMeta.height * shotMeta.scale) : 0);
        if (shotMeta && imgW > 0 && (imgW !== shotMeta.width || imgH !== shotMeta.height)) {
          note =
            `\n截图已作为视觉输入随本条结果发送（图片 ${imgW}x${imgH}、点击坐标空间 ${shotMeta.width}x${shotMeta.height}）；` +
            "直接用图片像素坐标操作，工具层自动换算。";
        } else {
          note = "\n截图已作为视觉输入随本条结果发送，可直接按图片像素坐标继续操作。";
        }
      } else if (noContextShot) {
        note =
          "\n截图已留档但未发送模型（no_context）：图片只在磁盘上，需要核对时用 image_view(path) 或改用 snapshot。";
      } else if (frameUnchanged) {
        note =
          "\n画面与上一张截图相同（完全一致），未重复发送图片：如果这一批里刚做了点击/输入，很可能没有生效（焦点不对、坐标偏了或输入法拦截），不要原样重试，先确认焦点/坐标或改用其他方式。";
        if (effective.some((entry) => entry.raw.trim().startsWith("drag "))) {
          note += "\n拖动后画面没变化：先按 Escape 关掉仍打开的下拉菜单，检查形状填充不是『无填充』，并确认 drag 起终点都在白色画布内；不要直接 Ctrl+Z 重来。";
        }
      } else if (notInlined) {
        note =
          "\n截图超过 7MB 内联上限，未作为图片发送；请重新截图（会自动缩小）或减少区域后再看图。";
      }
      if (stoppedByCondition && stoppedAt !== undefined) {
        note += `\n满足停止条件：${stoppedByCondition}；已在第 ${stoppedAt} 条后停止，后续 ${effective.length - stoppedAt} 条未执行。`;
      }
      return ok(`批量执行完成：\n${steps.join("\n")}${fgNote}${note}`, {
        images,
        meta: {
          count: effective.length,
          completed,
          ...(stoppedByCondition ? { stopped_early: true, stop_reason: stoppedByCondition } : {}),
          ...(foregroundTitle ? { foreground: foregroundTitle } : {}),
          ...(frameUnchanged ? { unchanged: true } : {}),
        },
      });
    },
  });

  const computerStop = define({
    name: "computer_stop",
    description:
      "Close the takeover pill and end the current takeover, keeping the approval. " +
      "Call this when you are done with computer use for now so the pill does not stay on screen. " +
      "Parameters: hard (optional bool, default false — true also write the stop flag so later calls are refused until /computer).",
    risk: "read",
    readonly: true,
    inputSchema: {
      type: "object",
      properties: {
        hard: {
          type: "boolean",
          description: "Also stop hard: later calls are refused until the user runs /computer again.",
        },
      },
      required: [],
      additionalProperties: false,
    },
    async run(input) {
      const hard = input.hard === true;
      const released = await releaseHeldInputs();
      let result = { killed: false, hard };
      try {
        result = await backend.stopGuard({ hard });
      } catch {
        // 收提示条是安全动作，失败也不阻塞收尾
      }
      return ok(
        hard
          ? "已硬停止电脑操作并关闭接管提示条：后续调用会被拒绝，需在对话框输入 /computer 恢复。"
          : "已关闭接管提示条并结束本次接管（保留批准状态）。",
        { meta: { stopped: true, killed: result.killed, hard, released } },
      );
    },
  });

  const releaseHeldInputs = async (signal?: AbortSignal): Promise<string[]> => {
    const released: string[] = [];
    for (const key of [...heldInputs]) {
      try {
        if (key.startsWith("mouse:")) {
          const button = key.slice("mouse:".length) || "left";
          const pos = await executeComputerAction(backend, { kind: "cursor" }, { signal });
          const coordinate = (Array.isArray(pos.cursor) ? pos.cursor : [0, 0]) as [number, number];
          await executeComputerAction(backend, { kind: "mouseUp", coordinate, button }, { signal, inputSpeed: resolveInputSpeed() });
        } else {
          await executeComputerAction(backend, { kind: "keyUp", keys: [key] }, { signal, inputSpeed: resolveInputSpeed() });
        }
        heldInputs.delete(key);
        released.push(key);
      } catch {
        heldInputs.delete(key);
      }
    }
    return released;
  };

  const computerHold = define({
    name: "computer_hold",
    description:
      "Hold a key or mouse button down until computer_release / computer_stop. Parameters: key (e.g. ctrl, shift, alt, or mouse:left|mouse:right|mouse:middle).",
    risk: "write",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string", description: "Key name or mouse:left|mouse:right|mouse:middle" } },
      required: ["key"],
      additionalProperties: false,
    },
    async run(input, ctx) {
      await gate("computer_hold");
      const key = requiredString(input, "key").toLowerCase();
      if (key.startsWith("mouse:")) {
        const button = key.slice("mouse:".length) || "left";
        const pos = await executeComputerAction(backend, { kind: "cursor" }, { signal: ctx.signal });
        const coordinate = (Array.isArray(pos.cursor) ? pos.cursor : [0, 0]) as [number, number];
        await executeComputerAction(backend, { kind: "mouseDown", coordinate, button }, { signal: ctx.signal, inputSpeed: resolveInputSpeed() });
      } else {
        await executeComputerAction(backend, { kind: "keyDown", keys: [key] }, { signal: ctx.signal, inputSpeed: resolveInputSpeed() });
      }
      heldInputs.add(key);
      return ok(`已按住 ${key}`, { meta: { key, held: [...heldInputs] } });
    },
  });

  const computerRelease = define({
    name: "computer_release",
    description:
      "Release a previously held key or mouse button. Parameters: key (same syntax as computer_hold).",
    risk: "write",
    inputSchema: {
      type: "object",
      properties: { key: { type: "string", description: "Key name or mouse:left|mouse:right|mouse:middle" } },
      required: ["key"],
      additionalProperties: false,
    },
    async run(input, ctx) {
      await gate("computer_release");
      const key = requiredString(input, "key").toLowerCase();
      if (key.startsWith("mouse:")) {
        const button = key.slice("mouse:".length) || "left";
        const pos = await executeComputerAction(backend, { kind: "cursor" }, { signal: ctx.signal });
        const coordinate = (Array.isArray(pos.cursor) ? pos.cursor : [0, 0]) as [number, number];
        await executeComputerAction(backend, { kind: "mouseUp", coordinate, button }, { signal: ctx.signal, inputSpeed: resolveInputSpeed() });
      } else {
        await executeComputerAction(backend, { kind: "keyUp", keys: [key] }, { signal: ctx.signal, inputSpeed: resolveInputSpeed() });
      }
      heldInputs.delete(key);
      return ok(`已松开 ${key}`, { meta: { key, held: [...heldInputs] } });
    },
  });

  const tools: Tool[] = [
    computerScreenshot,
    computerBatch,
    computerSnapshot,
    computerListWindows,
    computerGetCursorPosition,
    computerWait,
    computerClick,
    computerType,
    computerKeypress,
    computerHold,
    computerRelease,
    computerScroll,
    computerDrag,
    computerMoveMouse,
    computerLocateText,
    computerClickText,
    computerInvoke,
    computerSetValue,
    computerFocus,
    computerActivateWindow,
    computerMoveWindow,
    computerCloseWindow,
    computerDoctor,
    computerBrowser,
    computerSetMode,
    computerStop,
  ];

  const cfg = resolveConfig();
  if (cfg.toolMode === "lite") {
    return tools.filter((tool) => LITE_TOOLS.has(tool.name));
  }
  return tools;
}

/** 电脑操作环境自检：设置页「检测环境」与 computer_doctor 共用 */
export async function probeComputer(
  options: {
    backend?: ComputerBackend;
    config?: ComputerUseSettingsView | Partial<ComputerUseSettingsView>;
    isApproved?: boolean;
    signal?: AbortSignal;
    /** 面板能力检测用：跳过 AT-SPI / 前台窗口等慢探测，只返回采集与输入是否可用 */
    lightweight?: boolean;
  } = {},
): Promise<ComputerDoctorView> {
  const backend = options.backend ?? getComputerBackend();
  const cfg: ComputerUseSettingsView = { ...DEFAULT_COMPUTER_SETTINGS, ...(options.config ?? {}) };
  const base: ComputerDoctorView = {
    supported: backend.supported,
    platform: backend.platform,
    target: backend.target ?? "local",
    stopped: false,
    guardRunning: false,
    mode: cfg.mode,
    toolMode: cfg.toolMode,
    stopHotkey: cfg.stopHotkey,
  };
  let guard: Awaited<ReturnType<ComputerBackend["guardState"]>>;
  let stopReason: Awaited<ReturnType<ComputerBackend["stopReason"]>>;
  let stopped: boolean;
  try {
    [guard, stopReason, stopped] = await Promise.all([
      backend.guardState(),
      backend.stopReason(),
      backend.isStopped(),
    ]);
  } catch (error) {
    // 远端连接不可用时也要返回结构化自检结果，而不是让整个工具调用抛错
    return {
      ...base,
      stateDir: backend.stateDir,
      error: error instanceof Error ? error.message : String(error),
    };
  }
  const state: ComputerDoctorView = {
    ...base,
    stopped,
    ...(stopReason ? { stopReason } : {}),
    guardRunning: guard.running,
    ...(typeof guard.sessionLocked === "boolean" ? { sessionLocked: guard.sessionLocked } : {}),
  };
  if (!backend.supported) {
    return {
      ...state,
      stateDir: backend.stateDir,
      error:
        backend.target === "remote"
          ? `远端电脑操作不可用（${backend.platform}）`
          : `本机电脑操作当前平台不支持（${backend.platform}）；本机支持 Windows / macOS / Linux，远端 Linux 桌面需将 Bot 工作区设为 SSH 远端连接`,
    };
  }
  try {
    const probe = await executeComputerAction(
      backend,
      { kind: "probe", stateDir: backend.stateDir, lightweight: options.lightweight },
      { timeoutMs: 30000, signal: options.signal },
    );
    let foreground: ComputerDoctorView["foreground"];
    if (!options.lightweight) {
      try {
        const res = await executeComputerAction(backend, { kind: "foreground" }, {
          timeoutMs: 10000,
          signal: options.signal,
        });
        const fg = res.foreground as { handle?: number; title?: string } | undefined;
        if (fg && typeof fg.handle === "number") {
          foreground = { handle: fg.handle, title: typeof fg.title === "string" ? fg.title : "" };
        }
      } catch {
        // 前台窗口信息是尽力而为
      }
    }
    if (backend.platform === "linux" || probe.platform === "linux") {
      const session = (probe.session ?? {}) as {
        user?: unknown;
        type?: unknown;
        locked?: unknown;
      };
      const probeTools = (probe.tools ?? {}) as {
        gnomeScreenshot?: unknown;
        pillow?: unknown;
        xclip?: unknown;
        screencast?: unknown;
        videoH264?: unknown;
        videoVp8?: unknown;
      };
      const hasSession = typeof session.user === "string";
      // 采集后端：优先常驻 screencast（Mutter ScreenCast + PipeWire，~30fps），
      // 否则回退 gnome-screenshot。两者任一可用即可。
      const captureBackendReady = probeTools.screencast === true || probeTools.gnomeScreenshot === true;
      const captureReady =
        captureBackendReady &&
        probeTools.pillow === true &&
        probe.tempWritable === true &&
        hasSession;
      const inputReady = probe.uinput === true && probe.tempWritable === true && hasSession;
      const videoCodecs: Array<"h264" | "vp8"> = [];
      if (probeTools.videoH264 === true) videoCodecs.push("h264");
      if (probeTools.videoVp8 === true) videoCodecs.push("vp8");
      const missing: string[] = [];
      if (!hasSession) missing.push("活动图形桌面会话");
      if (!captureBackendReady) missing.push("gnome-screenshot 或 Mutter ScreenCast(PipeWire)");
      if (probeTools.pillow !== true) missing.push("Python Pillow");
      if (probe.tempWritable !== true) missing.push("可写状态目录");
      return {
        ...state,
        ...(typeof probe.os === "string" ? { os: probe.os } : {}),
        ...(typeof session.user === "string" ? { sessionUser: session.user } : {}),
        ...(typeof session.type === "string" ? { sessionType: session.type } : {}),
        ...(typeof session.locked === "boolean" ? { sessionLocked: session.locked } : {}),
        ...(typeof probe.atspi === "boolean" ? { atspi: probe.atspi } : {}),
        ...(typeof probe.atspiError === "string" && probe.atspiError
          ? { atspiError: probe.atspiError }
          : {}),
        ...(typeof probe.uinput === "boolean" ? { uinput: probe.uinput } : {}),
        ...(typeof probe.helperVersion === "string"
          ? { helperVersion: probe.helperVersion }
          : {}),
        tools: {
          gnomeScreenshot: probeTools.gnomeScreenshot === true,
          pillow: probeTools.pillow === true,
          xclip: probeTools.xclip === true,
          ...(probeTools.screencast === true ? { screencast: true } : {}),
          ...(probeTools.videoH264 === true ? { videoH264: true } : {}),
          ...(probeTools.videoVp8 === true ? { videoVp8: true } : {}),
        },
        ...(videoCodecs.length > 0 ? { videoCodecs } : {}),
        capture: captureReady,
        ...(!captureReady
          ? { captureError: `远端实时截图不可用，缺少：${missing.join("、") || "未知条件"}` }
          : {}),
        input: inputReady,
        unicodeInput: probeTools.xclip === true,
        tempWritable: probe.tempWritable === true,
        stateDir: typeof probe.tempDir === "string" ? probe.tempDir : backend.stateDir,
        ...(foreground ? { foreground } : {}),
      };
    }
    const desktopReady =
      backend.supported && probe.tempWritable === true && typeof probe.powershell === "string";
    const localVideoCodecs: Array<"h264"> = [];
    if (probe.videoH264 === true) localVideoCodecs.push("h264");
    return {
      ...state,
      ...(typeof probe.powershell === "string" ? { powershell: probe.powershell } : {}),
      ...(typeof probe.edition === "string" ? { edition: probe.edition } : {}),
      uia: probe.uia === true,
      ...(typeof probe.uiaError === "string" && probe.uiaError ? { uiaError: probe.uiaError } : {}),
      capture: desktopReady,
      ...(!desktopReady ? { captureError: "本机 PowerShell 截图环境未就绪" } : {}),
      input: desktopReady,
      unicodeInput: true,
      tempWritable: probe.tempWritable === true,
      stateDir: typeof probe.tempDir === "string" ? probe.tempDir : backend.stateDir,
      ...(localVideoCodecs.length > 0 ? { videoCodecs: localVideoCodecs } : {}),
      ...(foreground ? { foreground } : {}),
    };
  } catch (error) {
    return {
      ...state,
      stateDir: backend.stateDir,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

const summaryCache = new Map<
  ComputerToolMode,
  Array<{ name: string; risk: ToolRisk; description: string }>
>();

/** 工具清单摘要（Bot 设置页与 availableTools 用），与 createComputerTools 单一事实来源 */
export function computerToolSummaries(
  toolMode: ComputerToolMode = "all",
): Array<{ name: string; risk: ToolRisk; description: string }> {
  const cached = summaryCache.get(toolMode);
  if (cached) return cached;
  const tools = createComputerTools({
    botId: "",
    getConfig: () => ({ ...DEFAULT_COMPUTER_SETTINGS, toolMode }),
    isApproved: () => false,
    backend: createComputerBackend({ platform: process.platform }),
  });
  const summaries = tools.map((tool) => ({
    name: tool.name,
    risk: tool.risk,
    description: tool.description,
  }));
  summaryCache.set(toolMode, summaries);
  return summaries;
}
