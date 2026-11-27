import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

/**
 * 当前逻辑会话的结构化状态（长期记忆方案的「会话状态」层）。
 * Writer 在线单写；主助手只读；跨物理窗口重建时注入。
 */
export type Commitment = { text: string; due?: string };

export interface Correction {
  /** 可选的事实 key；明确纠正时带上，供后续按键撤销 */
  key?: string;
  oldText: string;
  newText: string;
}

export interface SessionState {
  currentTopic: string;
  openCommitments: Commitment[];
  constraints: string[];
  decisions: string[];
  pendingQuestions: string[];
  corrections: Correction[];
  nextAction: string;
  updatedAt: string;
  schemaVersion: number;
}

export const SESSION_STATE_SCHEMA_VERSION = 1;
const MAX_TOPIC_CHARS = 600;
const MAX_ITEM_CHARS = 500;
const MAX_ITEMS = 20;
const SAFE_ID = /^[A-Za-z0-9._:-]+$/;

export function emptySessionState(now = new Date().toISOString()): SessionState {
  return {
    currentTopic: "",
    openCommitments: [],
    constraints: [],
    decisions: [],
    pendingQuestions: [],
    corrections: [],
    nextAction: "",
    updatedAt: now,
    schemaVersion: SESSION_STATE_SCHEMA_VERSION,
  };
}

/** 把 Writer 的 JSON 或磁盘内容收敛成可用状态；结构不对返回 null */
export function normalizeSessionState(raw: unknown, now = new Date().toISOString()): SessionState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  return {
    currentTopic: clipText(value.currentTopic, MAX_TOPIC_CHARS),
    openCommitments: normalizeCommitments(value.openCommitments),
    constraints: normalizeStrings(value.constraints),
    decisions: normalizeStrings(value.decisions),
    pendingQuestions: normalizeStrings(value.pendingQuestions),
    corrections: normalizeCorrections(value.corrections),
    nextAction: clipText(value.nextAction, MAX_ITEM_CHARS),
    updatedAt:
      typeof value.updatedAt === "string" && value.updatedAt.trim()
        ? value.updatedAt
        : now,
    schemaVersion: SESSION_STATE_SCHEMA_VERSION,
  };
}

/** 会话状态为空时不注入，避免占用窗口 */
export function isEmptySessionState(state: SessionState): boolean {
  return (
    !state.currentTopic &&
    !state.nextAction &&
    state.openCommitments.length === 0 &&
    state.constraints.length === 0 &&
    state.decisions.length === 0 &&
    state.pendingQuestions.length === 0 &&
    state.corrections.length === 0
  );
}

/** 重建注入用的人类可读投影；只输出非空段落 */
export function formatSessionState(state: SessionState): string {
  const lines: string[] = [];
  if (state.currentTopic) lines.push("当前事务：" + state.currentTopic);
  if (state.nextAction) lines.push("下一步：" + state.nextAction);
  if (state.openCommitments.length) {
    lines.push("待办约定：");
    for (const item of state.openCommitments) {
      lines.push("- " + item.text + (item.due ? "（截止 " + item.due + "）" : ""));
    }
  }
  if (state.constraints.length) {
    lines.push("约束：");
    for (const item of state.constraints) lines.push("- " + item);
  }
  if (state.decisions.length) {
    lines.push("已定事项：");
    for (const item of state.decisions) lines.push("- " + item);
  }
  if (state.pendingQuestions.length) {
    lines.push("待确认：");
    for (const item of state.pendingQuestions) lines.push("- " + item);
  }
  if (state.corrections.length) {
    lines.push("用户纠正：");
    for (const item of state.corrections) {
      lines.push("- " + (item.key ? item.key + "：" : "") + item.oldText + " → " + item.newText);
    }
  }
  return lines.join("\n");
}

/**
 * 会话状态存储：~/.hl/bots/<id>/memory/structured/session-state.json。
 * 与 conversation.json 分开；单 Bot 单文件，写入用临时文件原子替换。
 */
export class SessionStateStore {
  private readonly botsRoot: string;

  constructor(botsRoot: string) {
    this.botsRoot = botsRoot;
  }

  filePath(botId: string): string {
    assertSafe(botId, "bot id");
    return path.join(this.botsRoot, botId, "memory", "structured", "session-state.json");
  }

  async read(botId: string): Promise<SessionState | null> {
    try {
      const raw = JSON.parse(await readFile(this.filePath(botId), "utf8")) as unknown;
      return normalizeSessionState(raw);
    } catch {
      return null;
    }
  }

  async write(botId: string, state: SessionState): Promise<void> {
    const file = this.filePath(botId);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
    await writeFile(temp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
    await rename(temp, file);
  }
}

function normalizeCommitments(raw: unknown): Commitment[] {
  if (!Array.isArray(raw)) return [];
  const items: Commitment[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const value = entry as Record<string, unknown>;
    const text = clipText(value.text, MAX_ITEM_CHARS);
    if (!text) continue;
    const due = clipText(value.due, 80);
    items.push(due ? { text, due } : { text });
    if (items.length >= MAX_ITEMS) break;
  }
  return items;
}

function normalizeStrings(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const items: string[] = [];
  for (const entry of raw) {
    const text = clipText(entry, MAX_ITEM_CHARS);
    if (!text) continue;
    if (!items.includes(text)) items.push(text);
    if (items.length >= MAX_ITEMS) break;
  }
  return items;
}

function normalizeCorrections(raw: unknown): Correction[] {
  if (!Array.isArray(raw)) return [];
  const items: Correction[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const value = entry as Record<string, unknown>;
    const oldText = clipText(value.oldText, MAX_ITEM_CHARS);
    const newText = clipText(value.newText, MAX_ITEM_CHARS);
    if (!oldText || !newText) continue;
    const key = clipText(value.key, 120);
    items.push(key ? { key, oldText, newText } : { oldText, newText });
    if (items.length >= MAX_ITEMS) break;
  }
  return items;
}

function clipText(raw: unknown, max: number): string {
  if (typeof raw !== "string") return "";
  const text = raw.trim();
  return text.length > max ? text.slice(0, max) : text;
}

function assertSafe(value: string, label: string): void {
  if (!SAFE_ID.test(value) || value === "." || value === "..") {
    throw new Error("invalid " + label + ": " + value);
  }
}
