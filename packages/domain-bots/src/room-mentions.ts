/**
 * 群聊 @ 解析与路由：纯函数，不依赖宿主状态。
 * 只匹配房间成员与保留的「所有人 / everyone / all」，代码块、引用、网址里的 @ 不算。
 */
import type { RoomMemberInput, StoredReplyMode } from "./room-model.ts";

export const ROOM_RESERVED_NICKNAMES = ["所有人", "everyone", "all"] as const;
export const ROOM_NICKNAME_MAX = 24;
export const ROOM_MAX_AUTO_HANDOFF_CHOICES: readonly (number | null)[] = [2, 3, 5, null];

export interface MentionRosterEntry {
  botId: string;
  nickname: string;
  available?: boolean;
}

export interface ParsedMention {
  botId: string;
  nickname: string;
  start: number;
}

export interface ParsedMentions {
  all: boolean;
  mentions: ParsedMention[];
}

export type MentionTarget = { botId: string; nickname: string };

export type AudienceResult =
  | {
      ok: true;
      targets: MentionTarget[];
      mentions: MentionTarget[];
      everyone: boolean;
    }
  | { ok: false; code: string; message: string };

const ASCII_BOUNDARY_BEFORE = /[A-Za-z0-9._%+-]/;
const ASCII_BOUNDARY_AFTER = /[A-Za-z0-9_]/;

export function normalizeRoomNickname(raw: string): string {
  return String(raw ?? "").replace(/\s+/g, " ").trim();
}

export function validateRoomNickname(raw: string): { ok: true; nickname: string } | { ok: false; message: string } {
  const nickname = normalizeRoomNickname(raw);
  if (!nickname) return { ok: false, message: "群内称呼不能为空" };
  if ([...nickname].length > ROOM_NICKNAME_MAX) {
    return { ok: false, message: `群内称呼不能超过 ${ROOM_NICKNAME_MAX} 个字符` };
  }
  if (/[\u0000-\u001f\u007f]/.test(nickname)) {
    return { ok: false, message: "群内称呼不能包含换行或控制字符" };
  }
  if (nickname.includes("@")) return { ok: false, message: "群内称呼不能包含 @" };
  if (ROOM_RESERVED_NICKNAMES.some((word) => word.toLowerCase() === nickname.toLowerCase())) {
    return { ok: false, message: "该名称为保留词，请换一个群内称呼" };
  }
  return { ok: true, nickname };
}

/** 校验整组成员称呼：唯一（忽略大小写）、合法、无重复 botId。 */
export function validateRoomMemberInputs(
  inputs: readonly RoomMemberInput[],
  defaultName: (botId: string) => string,
): { ok: true; members: Array<{ botId: string; nickname: string }> } | { ok: false; message: string } {
  const seenBots = new Set<string>();
  const seenNames = new Set<string>();
  const out: Array<{ botId: string; nickname: string }> = [];
  for (const input of inputs) {
    const botId = String(input.botId ?? "").trim();
    if (!botId) return { ok: false, message: "成员不能为空" };
    if (seenBots.has(botId)) return { ok: false, message: "同一 Bot 不能重复加入群聊" };
    seenBots.add(botId);
    const raw = input.nickname !== undefined ? input.nickname : defaultName(botId);
    const checked = validateRoomNickname(raw);
    if (!checked.ok) return checked;
    const key = checked.nickname.toLowerCase();
    if (seenNames.has(key)) {
      return { ok: false, message: `群内称呼「${checked.nickname}」重复，请为成员设置不同的称呼` };
    }
    seenNames.add(key);
    out.push({ botId, nickname: checked.nickname });
  }
  return { ok: true, members: out };
}

/** 把代码块、引用、网址等替换成等长空白，保留索引与换行。 */
export function maskRoomMentionNoise(text: string): string {
  const source = String(text ?? "");
  if (!source) return "";
  const chars = [...source];
  // 按 UTF-16 索引处理，需要保留原字符串长度；下面统一用字符串长度操作。
  void chars;
  let masked = source;

  const blankRange = (input: string, start: number, end: number): string => {
    if (end <= start) return input;
    let out = "";
    for (let i = 0; i < input.length; i += 1) {
      if (i >= start && i < end) out += input[i] === "\n" ? "\n" : " ";
      else out += input[i];
    }
    return out;
  };

  // 1) 围栏代码块：``` / ~~~，支持更长的同字符围栏与缩进。
  {
    let index = 0;
    let fence: { char: string; len: number; start: number } | null = null;
    while (index < source.length) {
      const lineEndRaw = source.indexOf("\n", index);
      const lineEnd = lineEndRaw === -1 ? source.length : lineEndRaw;
      const line = source.slice(index, lineEnd);
      const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (!fence) {
        if (match) {
          fence = { char: match[1]![0]!, len: match[1]!.length, start: index };
        }
      } else if (match && match[1]![0] === fence.char && match[1]!.length >= fence.len) {
        const end = lineEnd;
        masked = blankRange(masked, fence.start, end);
        fence = null;
      }
      index = lineEnd + 1;
    }
    if (fence) masked = blankRange(masked, fence.start, source.length);
  }

  // 2) 行首引用块（> 开头）；用于忽略引用的群聊历史与回复引用。
  {
    let index = 0;
    while (index < masked.length) {
      const lineEndRaw = masked.indexOf("\n", index);
      const lineEnd = lineEndRaw === -1 ? masked.length : lineEndRaw;
      const line = masked.slice(index, lineEnd);
      if (/^ {0,3}>/.test(line)) masked = blankRange(masked, index, lineEnd);
      index = lineEnd + 1;
    }
  }

  // 3) 行内代码：`...` / ``...``，支持跨行但不跨越更长反引号。
  {
    let i = 0;
    while (i < masked.length) {
      if (masked[i] !== "`") {
        i += 1;
        continue;
      }
      let run = 1;
      while (masked[i + run] === "`") run += 1;
      let j = i + run;
      let found = -1;
      while (j < masked.length) {
        if (masked[j] === "`") {
          let close = 1;
          while (masked[j + close] === "`") close += 1;
          if (close === run) {
            found = j;
            break;
          }
          j += close;
        } else {
          j += 1;
        }
      }
      if (found === -1) {
        i += run;
        continue;
      }
      const end = found + run;
      masked = blankRange(masked, i, end);
      i = end;
    }
  }

  // 4) 网址与 Markdown 链接目标：只抹掉链接目标，保留链接文字。
  {
    const targets: Array<[number, number]> = [];
    const urlRe = /(?:https?:\/\/|www\.)[^\s<>"')]+/gi;
    for (const m of masked.matchAll(urlRe)) {
      const start = m.index ?? 0;
      targets.push([start, start + m[0].length]);
    }
    // [label](target) 的 (target) 部分
    const linkRe = /\[[^\]]*\]\(([^)]*)\)/g;
    for (const m of masked.matchAll(linkRe)) {
      const full = m[0];
      const target = m[1] ?? "";
      const targetStart = (m.index ?? 0) + full.length - target.length - 1;
      targets.push([targetStart, targetStart + target.length + 1]);
    }
    targets.sort((a, b) => b[0] - a[0]);
    for (const [start, end] of targets) masked = blankRange(masked, start, end);
  }

  // 5) 像文件路径的片段（含 / 或 \ 且无空格的 token），避免路径里的 @ 触发。
  {
    const pathRe = /(?:^|\s)([A-Za-z]:\\[^\s]+|(?:\.{0,2}\/)[^\s]+|[^\s]*\/[A-Za-z0-9._-]+)/g;
    const targets: Array<[number, number]> = [];
    for (const m of masked.matchAll(pathRe)) {
      const token = m[1] ?? "";
      if (!token.includes("@")) continue;
      const start = (m.index ?? 0) + m[0].indexOf(token);
      targets.push([start, start + token.length]);
    }
    targets.sort((a, b) => b[0] - a[0]);
    for (const [start, end] of targets) masked = blankRange(masked, start, end);
  }

  return masked;
}

function isAsciiWord(ch: string | undefined): boolean {
  return Boolean(ch && ASCII_BOUNDARY_AFTER.test(ch));
}

function boundaryBeforeOk(text: string, at: number): boolean {
  if (at <= 0) return true;
  const prev = text[at - 1]!;
  return !ASCII_BOUNDARY_BEFORE.test(prev);
}

function everyoneTokenAt(text: string, at: number): { token: string; length: number } | null {
  if (text[at] !== "@") return null;
  if (!boundaryBeforeOk(text, at)) return null;
  const lowered = text.slice(at + 1).toLowerCase();
  if (lowered.startsWith("所有人")) {
    return { token: "所有人", length: 3 };
  }
  for (const word of ["everyone", "all"]) {
    if (lowered.startsWith(word) && !isAsciiWord(text[at + 1 + word.length])) {
      return { token: word, length: word.length };
    }
  }
  return null;
}

/** 扫描文本中的所有 @（忽略代码/引用/网址）；保留成员可能不可用，由调用方决定如何处理。 */
export function parseRoomMentions(text: string, roster: readonly MentionRosterEntry[]): ParsedMentions {
  const masked = maskRoomMentionNoise(text);
  const sorted = [...roster]
    .map((entry) => ({ ...entry, nickname: normalizeRoomNickname(entry.nickname) }))
    .filter((entry) => entry.nickname && entry.botId)
    .sort((a, b) => [...b.nickname].length - [...a.nickname].length || a.nickname.localeCompare(b.nickname));
  const mentions: ParsedMention[] = [];
  const seen = new Set<string>();
  let all = false;
  let i = 0;
  while (i < masked.length) {
    if (masked[i] !== "@") {
      i += 1;
      continue;
    }
    if (!boundaryBeforeOk(masked, i)) {
      i += 1;
      continue;
    }
    const everyone = everyoneTokenAt(masked, i);
    if (everyone) {
      // 保留词不能是某个成员称呼的前缀时，优先匹配更长的成员称呼。
      const shadowed = sorted.some((entry) => {
        const candidate = masked.slice(i + 1, i + 1 + entry.nickname.length).toLowerCase();
        return candidate === entry.nickname.toLowerCase();
      });
      if (!shadowed) {
        all = true;
        i += 1 + everyone.length;
        continue;
      }
    }
    let matched: MentionRosterEntry | null = null;
    for (const entry of sorted) {
      const candidate = masked.slice(i + 1, i + 1 + entry.nickname.length);
      if (candidate.toLowerCase() !== entry.nickname.toLowerCase()) continue;
      const after = masked[i + 1 + entry.nickname.length];
      // 拉丁字母/数字边界；CJK 等非 ASCII 字符可直接接在名字后。
      const lastChar = entry.nickname[entry.nickname.length - 1] ?? "";
      if (isAsciiWord(after) && (/[A-Za-z0-9_]/.test(lastChar) || after === "_")) continue;
      matched = entry;
      break;
    }
    if (matched) {
      if (!seen.has(matched.botId)) {
        seen.add(matched.botId);
        mentions.push({ botId: matched.botId, nickname: matched.nickname, start: i });
      }
      i += 1 + matched.nickname.length;
      continue;
    }
    i += 1;
  }
  return { all, mentions };
}

/** Bot 最终回复里可唤醒的成员：只认单个成员 @，忽略自己/@所有人/歧义。 */
export function parseBotHandoffs(
  text: string,
  roster: readonly MentionRosterEntry[],
  speakerBotId: string,
): MentionTarget[] {
  const parsed = parseRoomMentions(text, roster);
  return parsed.mentions
    .filter((mention) => mention.botId !== speakerBotId)
    .map((mention) => ({ botId: mention.botId, nickname: mention.nickname }));
}

export interface ResolveAudienceInput {
  /** 房间全部成员（含不可用/已离开，用于识别显式 @ 到不可用成员并报错） */
  roster: readonly MentionRosterEntry[];
  replyMode: StoredReplyMode;
  text: string;
  /** 输入框候选选中的成员 id（解决 @名字 手输的歧义/误匹配） */
  mentionIds?: readonly string[];
}

/**
 * 用户发帖的路由：
 * - 显式 @ 优先于默认模式；@所有人 唤醒全部可用成员；
 * - 无 @ 时按 replyMode；必须至少有一位可用成员；
 * - 显式 @ 到不可用/不存在成员时明确报错，不静默换人。
 */
export function resolveHumanAudience(input: ResolveAudienceInput): AudienceResult {
  const active = input.roster.filter((entry) => entry.available !== false);
  const byId = new Map(input.roster.map((entry) => [entry.botId, entry]));
  const parsed = parseRoomMentions(input.text, input.roster);
  const explicit: MentionTarget[] = [];
  const addExplicit = (entry: MentionRosterEntry | undefined) => {
    if (!entry) return;
    if (!explicit.some((item) => item.botId === entry.botId)) {
      explicit.push({ botId: entry.botId, nickname: normalizeRoomNickname(entry.nickname) });
    }
  };
  for (const mention of parsed.mentions) addExplicit(byId.get(mention.botId));
  for (const id of input.mentionIds ?? []) {
    const entry = byId.get(String(id));
    if (!entry) {
      return { ok: false, code: "MENTION_UNAVAILABLE", message: "被 @ 的成员已不在群聊中" };
    }
    addExplicit(entry);
  }
  const unavailable = explicit.find((item) => !active.some((entry) => entry.botId === item.botId));
  if (unavailable) {
    return {
      ok: false,
      code: "MENTION_UNAVAILABLE",
      message: `成员「${unavailable.nickname}」当前不可用，无法被 @ 唤醒`,
    };
  }
  let targets: MentionTarget[] = [];
  let everyone = false;
  if (parsed.all) {
    everyone = true;
    targets = active.map((entry) => ({ botId: entry.botId, nickname: normalizeRoomNickname(entry.nickname) }));
  } else if (explicit.length > 0) {
    targets = explicit;
  } else if (input.replyMode.kind === "bot") {
    const mode = input.replyMode;
    const defEntry = active.find((entry) => entry.botId === mode.botId);
    if (!defEntry) {
      return {
        ok: false,
        code: "NO_AVAILABLE_RESPONDER",
        message: "默认回答的 Bot 当前不可用，请在群设置里重新选择默认回答者",
      };
    }
    targets = [{ botId: defEntry.botId, nickname: normalizeRoomNickname(defEntry.nickname) }];
  } else if (input.replyMode.kind === "mentions") {
    return { ok: false, code: "MENTION_REQUIRED", message: "这个群设置为仅被 @ 时回答，请先 @ 一位成员" };
  } else {
    targets = active.map((entry) => ({ botId: entry.botId, nickname: normalizeRoomNickname(entry.nickname) }));
  }
  if (targets.length === 0) {
    return { ok: false, code: "NO_AVAILABLE_RESPONDER", message: "当前没有可用成员，无法唤醒任何 Bot" };
  }
  return { ok: true, targets, mentions: explicit, everyone };
}

/** 校验自动接龙设置：次数只允许 2 / 3 / 5 / null（不限）。 */
export function normalizeRoomAutoHandoff(input: {
  enabled?: unknown;
  maxAutoTurns?: unknown;
} | undefined, fallback: { enabled: boolean; maxAutoTurns: number | null }): { enabled: boolean; maxAutoTurns: number | null } {
  const enabled = typeof input?.enabled === "boolean" ? input.enabled : fallback.enabled;
  let maxAutoTurns = fallback.maxAutoTurns;
  if (input && "maxAutoTurns" in input) {
    const raw = input.maxAutoTurns;
    if (raw === null) maxAutoTurns = null;
    else if (typeof raw === "number" && ROOM_MAX_AUTO_HANDOFF_CHOICES.includes(raw)) maxAutoTurns = raw;
  }
  return { enabled, maxAutoTurns };
}

/** 创建/更新房间时校验 replyMode 形态。 */
export function normalizeRoomReplyMode(
  input: unknown,
  fallback: StoredReplyMode,
  activeBotIds: ReadonlySet<string>,
): { ok: true; mode: StoredReplyMode } | { ok: false; message: string } {
  if (input === undefined) return { ok: true, mode: fallback };
  if (!input || typeof input !== "object") return { ok: false, message: "默认回答模式无效" };
  const raw = input as { kind?: unknown; botId?: unknown };
  if (raw.kind === "mentions" || raw.kind === "all") return { ok: true, mode: { kind: raw.kind } };
  if (raw.kind === "bot") {
    const botId = typeof raw.botId === "string" ? raw.botId.trim() : "";
    if (!botId || !activeBotIds.has(botId)) {
      return { ok: false, message: "默认回答的 Bot 必须是当前可用成员" };
    }
    return { ok: true, mode: { kind: "bot", botId } };
  }
  return { ok: false, message: "默认回答模式无效" };
}
