export interface MentionTrigger {
  /** 文本中 @ 的下标 */
  start: number;
  /** 当前光标位置 */
  end: number;
  /** @ 后面已输入的查询词 */
  query: string;
}

export interface MentionCandidate {
  key: string;
  kind: "user" | "bot" | "all";
  label: string;
  /** 插入到输入框里的称呼（不含 @） */
  insert: string;
  detail: string;
  online?: boolean;
}

const MENTION_PREFIX = /[A-Za-z0-9._%+-]/;
const MENTION_SUFFIX = /[A-Za-z0-9_]/;
const ALL_MENTION_RE = /(^|[^A-Za-z0-9._%+-])@(?:所有人|everyone|all)(?![A-Za-z0-9_])/i;

/** 找到光标前正在输入的 @ 片段；规则与 Gateway 解析 @ 的前置边界保持一致。 */
export function findMentionTrigger(text: string, caret: number): MentionTrigger | null {
  const position = Math.max(0, Math.min(Number.isFinite(caret) ? caret : text.length, text.length));
  const before = text.slice(0, position);
  const start = before.lastIndexOf("@");
  if (start < 0) return null;
  const previous = start > 0 ? before[start - 1]! : "";
  if (previous && MENTION_PREFIX.test(previous)) return null;
  const query = before.slice(start + 1);
  if (/[\s@]/.test(query) || query.length > 48) return null;
  return { start, end: position, query };
}

/** 用 @称呼 替换触发片段，并在后面保留一个空格方便继续输入。 */
export function insertMention(
  text: string,
  trigger: MentionTrigger,
  nickname: string,
): { text: string; caret: number } {
  const before = text.slice(0, trigger.start);
  const after = text.slice(trigger.end);
  const trailing = after.startsWith(" ") || after.startsWith("\n") || after.startsWith("\r") ? "" : " ";
  const insertion = `@${nickname}${trailing}`;
  const next = before + insertion + after;
  return { text: next, caret: before.length + insertion.length };
}

/** 按称呼过滤候选；称呼前缀优先，其次匹配说明文字。 */
export function filterMentionCandidates<T extends MentionCandidate>(
  candidates: readonly T[],
  query: string,
  limit = 8,
): T[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return candidates.slice(0, limit);
  const prefix: T[] = [];
  const rest: T[] = [];
  for (const candidate of candidates) {
    const label = candidate.label.toLowerCase();
    if (label.startsWith(needle)) prefix.push(candidate);
    else if (label.includes(needle) || candidate.detail.toLowerCase().includes(needle)) rest.push(candidate);
  }
  return [...prefix, ...rest].slice(0, limit);
}

/** 判断文本中是否包含指向某个称呼的 @（与 Gateway 的提及边界规则一致）。 */
export function hasMentionToken(text: string, nickname: string): boolean {
  const name = nickname.trim();
  if (!name) return false;
  const lowerText = text.toLowerCase();
  const needle = `@${name.toLowerCase()}`;
  let from = 0;
  while (from <= lowerText.length - needle.length) {
    const index = lowerText.indexOf(needle, from);
    if (index < 0) return false;
    const previous = index > 0 ? text[index - 1]! : "";
    const after = text[index + needle.length];
    if ((!previous || !MENTION_PREFIX.test(previous)) && (!after || !MENTION_SUFFIX.test(after))) {
      return true;
    }
    from = index + 1;
  }
  return false;
}

/** 判断文本是否包含 @所有人 / @everyone / @all。 */
export function hasAllMention(text: string): boolean {
  return ALL_MENTION_RE.test(text);
}

export interface MentionSegment {
  text: string;
  mention: boolean;
}

const ALL_MENTION_PREFIX = /^(所有人|everyone|all)(?![A-Za-z0-9_])/i;

/** 把正文切分为普通文本与 @提及 片段；匹配边界与 Gateway 解析规则一致。 */
export function splitMentionSegments(text: string, labels: readonly string[]): MentionSegment[] {
  if (!text) return [];
  const names = [...new Set(labels.map((label) => label.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  const segments: MentionSegment[] = [];
  let cursor = 0;
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    const previous = index > 0 ? text[index - 1]! : "";
    if (char !== "@" || (previous && MENTION_PREFIX.test(previous))) {
      index += 1;
      continue;
    }
    const rest = text.slice(index + 1);
    let matchedLength = 0;
    const allMatch = ALL_MENTION_PREFIX.exec(rest);
    if (allMatch) {
      matchedLength = 1 + allMatch[1]!.length;
    } else {
      for (const name of names) {
        if (!rest.toLowerCase().startsWith(name.toLowerCase())) continue;
        const after = rest[name.length];
        if (after && MENTION_SUFFIX.test(after)) continue;
        matchedLength = 1 + name.length;
        break;
      }
    }
    if (matchedLength === 0) {
      index += 1;
      continue;
    }
    if (index > cursor) segments.push({ text: text.slice(cursor, index), mention: false });
    segments.push({ text: text.slice(index, index + matchedLength), mention: true });
    index += matchedLength;
    cursor = index;
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), mention: false });
  return segments;
}
