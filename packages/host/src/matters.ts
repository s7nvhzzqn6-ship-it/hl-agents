/**
 * 事项（Matter）存储与状态机。
 *
 * 设计要点：
 * - 事项是跨 Turn/委派/自动化的跟进线索，不是执行态；存储按 owner 分目录隔离。
 * - items.json 存快照（原子写），events.jsonl 存追加式时间线；写操作串行，带乐观版本。
 * - 编号按 owner 递增；后台事项（background）不进入默认列表，needs_you 时仍浮出。
 */
import { randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { atomicWriteJson, loadJsonState } from "@hl/harness";
import { HttpError } from "@hl/contracts";
import type {
  Matter,
  MatterActor,
  MatterAnswerInput,
  MatterAssignee,
  MatterCounts,
  MatterCreateInput,
  MatterDetailView,
  MatterEvent,
  MatterEventType,
  MatterLinks,
  MatterListView,
  MatterOrigin,
  MatterPatchInput,
  MatterQuestion,
  MatterQuestionAnswer,
  MatterQuestionInput,
  MatterStatus,
  MatterVisibility,
} from "@hl/contracts";
import { MATTER_OPEN_STATUSES, MATTER_STATUSES } from "@hl/contracts";

export type {
  Matter,
  MatterActor,
  MatterAnswerInput,
  MatterAssignee,
  MatterCounts,
  MatterCreateInput,
  MatterDetailView,
  MatterEvent,
  MatterEventType,
  MatterLinks,
  MatterListView,
  MatterOrigin,
  MatterPatchInput,
  MatterQuestion,
  MatterQuestionAnswer,
  MatterQuestionInput,
  MatterStatus,
  MatterVisibility,
} from "@hl/contracts";

export const MATTER_TITLE_MAX = 200;
export const MATTER_DESCRIPTION_MAX = 20_000;
export const MATTER_DONE_MEANS_MAX = 2_000;
export const MATTER_WAIT_REASON_MAX = 500;
export const MATTER_MAX_QUESTIONS = 5;
export const MATTER_MAX_OPTIONS = 8;
export const MATTER_QUESTION_PROMPT_MAX = 500;
export const MATTER_OPTION_LABEL_MAX = 150;
export const MATTER_OPTION_DETAIL_MAX = 500;
export const MATTER_ANSWER_TEXT_MAX = 4_000;
const MATTER_STALE_DAYS = 7;
const MATTER_EVENTS_PAGE_DEFAULT = 100;
const MATTER_LIST_DEFAULT = 100;
const MATTER_LIST_MAX = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface MatterStoreMeta {
  nextNumber: number;
}

interface MatterState {
  items: Matter[];
}

export function matterScopeKey(ownerUserId?: string): string {
  const owner = ownerUserId?.trim();
  if (!owner || owner === "__owner__") return "local";
  // 避免 owner id 直接进入路径；用稳定摘要保证同一用户共享同一 scope。
  let hash = 2166136261;
  for (let index = 0; index < owner.length; index += 1) {
    hash ^= owner.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  const slug = owner.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || "user";
  return `${slug}-${(hash >>> 0).toString(36)}`;
}

function trimText(value: unknown, max: number): string {
  return typeof value === "string" ? value.trim().slice(0, max) : "";
}

function optionalText(value: unknown, max: number): string | undefined {
  const text = trimText(value, max);
  return text || undefined;
}

function isStatus(value: unknown): value is MatterStatus {
  return typeof value === "string" && (MATTER_STATUSES as readonly string[]).includes(value);
}

function isOpenStatus(status: MatterStatus): boolean {
  return (MATTER_OPEN_STATUSES as readonly string[]).includes(status);
}

function normalizeActor(value: unknown, fallback: MatterActor): MatterActor {
  if (!value || typeof value !== "object") return fallback;
  const raw = value as Record<string, unknown>;
  if (raw.kind === "owner") return { kind: "owner" };
  if (raw.kind === "bot" && typeof raw.botId === "string" && raw.botId.trim()) {
    return {
      kind: "bot",
      botId: raw.botId.trim().slice(0, 100),
      ...(typeof raw.turnId === "string" && raw.turnId.trim() ? { turnId: raw.turnId.trim().slice(0, 120) } : {}),
    };
  }
  if (raw.kind === "system") {
    return { kind: "system", ...(typeof raw.reason === "string" && raw.reason.trim() ? { reason: raw.reason.trim().slice(0, 200) } : {}) };
  }
  return fallback;
}

function normalizeAssignee(value: unknown, fallback: MatterAssignee): MatterAssignee {
  if (!value || typeof value !== "object") return fallback;
  const raw = value as Record<string, unknown>;
  if (raw.kind === "owner") return { kind: "owner" };
  if (raw.kind === "bot" && typeof raw.botId === "string" && raw.botId.trim()) {
    return { kind: "bot", botId: raw.botId.trim().slice(0, 100) };
  }
  return fallback;
}

function emptyLinks(): MatterLinks {
  return { turns: [], delegations: [], actions: [], scheduleIds: [], workflowRunIds: [], artifacts: [] };
}

function normalizeLinks(value: unknown): MatterLinks {
  const links = emptyLinks();
  if (!value || typeof value !== "object") return links;
  const raw = value as Partial<MatterLinks>;
  const strings = (input: unknown, max = 200): string[] =>
    Array.isArray(input)
      ? [...new Set(input.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim().slice(0, 200)))].slice(0, max)
      : [];
  links.turns = strings(raw.turns);
  links.delegations = strings(raw.delegations);
  links.actions = strings(raw.actions);
  links.scheduleIds = strings(raw.scheduleIds);
  links.workflowRunIds = strings(raw.workflowRunIds);
  links.artifacts = Array.isArray(raw.artifacts)
    ? raw.artifacts
        .filter((entry): entry is MatterLinks["artifacts"][number] =>
          Boolean(entry && typeof entry === "object" && typeof (entry as { ref?: unknown }).ref === "string"),
        )
        .slice(0, 100)
        .map((entry) => ({
          kind: entry.kind === "file" || entry.kind === "doc" || entry.kind === "web_job" ? entry.kind : "url",
          ref: entry.ref.trim().slice(0, 2000),
          ...(typeof entry.label === "string" && entry.label.trim() ? { label: entry.label.trim().slice(0, 200) } : {}),
        }))
    : [];
  return links;
}

function normalizeQuestion(value: unknown): MatterQuestion | undefined {
  if (!value || typeof value !== "object") return undefined;
  const raw = value as Partial<MatterQuestion>;
  if (typeof raw.id !== "string" || !raw.id.trim() || !Array.isArray(raw.questions) || raw.questions.length === 0) return undefined;
  const questions = raw.questions
    .filter((item): item is MatterQuestion["questions"][number] => Boolean(item && typeof item === "object" && typeof (item as { prompt?: unknown }).prompt === "string"))
    .slice(0, MATTER_MAX_QUESTIONS)
    .map((item) => ({
      id: typeof item.id === "string" && item.id.trim() ? item.id.trim().slice(0, 80) : `q-${randomUUID().slice(0, 8)}`,
      prompt: item.prompt.trim().slice(0, MATTER_QUESTION_PROMPT_MAX),
      options: Array.isArray(item.options)
        ? item.options
            .filter((option): option is { label: string; detail?: string; recommended?: boolean } =>
              Boolean(option && typeof option === "object" && typeof option.label === "string" && option.label.trim()),
            )
            .slice(0, MATTER_MAX_OPTIONS)
            .map((option) => ({
              label: option.label.trim().slice(0, MATTER_OPTION_LABEL_MAX),
              ...(typeof option.detail === "string" && option.detail.trim()
                ? { detail: option.detail.trim().slice(0, MATTER_OPTION_DETAIL_MAX) }
                : {}),
              ...(option.recommended === true ? { recommended: true } : {}),
            }))
        : [],
      ...(item.multi === true ? { multi: true } : {}),
    }))
    .filter((item) => item.prompt.length > 0);
  if (questions.length === 0) return undefined;
  const answers: Record<string, MatterQuestionAnswer> = {};
  if (raw.answers && typeof raw.answers === "object") {
    for (const [key, answer] of Object.entries(raw.answers)) {
      if (!answer || typeof answer !== "object") continue;
      const picks = Array.isArray(answer.picks)
        ? answer.picks.filter((pick): pick is number => Number.isInteger(pick) && pick >= 0).slice(0, MATTER_MAX_OPTIONS)
        : [];
      const text = optionalText(answer.text, MATTER_ANSWER_TEXT_MAX);
      if (picks.length === 0 && !text) continue;
      answers[key] = {
        picks,
        ...(text ? { text } : {}),
        answeredAt: typeof answer.answeredAt === "number" ? answer.answeredAt : Date.now(),
        ...(answer.answeredBy ? { answeredBy: normalizeActor(answer.answeredBy, { kind: "owner" }) } : {}),
      };
    }
  }
  return {
    id: raw.id.trim().slice(0, 80),
    ...(typeof raw.context === "string" && raw.context.trim() ? { context: raw.context.trim().slice(0, 8_000) } : {}),
    questions,
    askedAt: typeof raw.askedAt === "number" ? raw.askedAt : Date.now(),
    ...(raw.askedBy ? { askedBy: normalizeActor(raw.askedBy, { kind: "system" }) } : {}),
    ...(Object.keys(answers).length > 0 ? { answers } : {}),
    ...(typeof raw.answeredAt === "number" ? { answeredAt: raw.answeredAt } : {}),
  };
}

function normalizeMatter(raw: unknown): Matter | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Partial<Matter>;
  const id = typeof source.id === "string" && source.id.trim() ? source.id.trim() : "";
  const ownerBotId = typeof source.ownerBotId === "string" && source.ownerBotId.trim() ? source.ownerBotId.trim() : "";
  if (!id || !ownerBotId) return null;
  const now = Date.now();
  const fallbackAssignee: MatterAssignee = { kind: "bot", botId: ownerBotId };
  const status: MatterStatus = isStatus(source.status) ? source.status : "planned";
  const question = normalizeQuestion(source.question);
  const waitRaw = source.wait && typeof source.wait === "object" ? source.wait : undefined;
  const waitReason = waitRaw && typeof waitRaw.reason === "string" ? waitRaw.reason.trim().slice(0, MATTER_WAIT_REASON_MAX) : "";
  return {
    id,
    number: typeof source.number === "number" && source.number > 0 ? Math.floor(source.number) : 1,
    ownerBotId,
    assignee: normalizeAssignee(source.assignee, fallbackAssignee),
    madeBy: normalizeActor(source.madeBy, { kind: "system" }),
    origin: source.origin === "user" || source.origin === "assistant" || source.origin === "automation" || source.origin === "specialist"
      ? source.origin
      : "user",
    visibility: source.visibility === "background" ? "background" : "listed",
    title: trimText(source.title, MATTER_TITLE_MAX) || "未命名事项",
    ...(optionalText(source.description, MATTER_DESCRIPTION_MAX) ? { description: optionalText(source.description, MATTER_DESCRIPTION_MAX) } : {}),
    ...(optionalText(source.doneMeans, MATTER_DONE_MEANS_MAX) ? { doneMeans: optionalText(source.doneMeans, MATTER_DONE_MEANS_MAX) } : {}),
    status,
    ...(status === "waiting" && waitReason
      ? { wait: { reason: waitReason, since: typeof waitRaw?.since === "number" ? waitRaw.since : now } }
      : {}),
    ...(typeof source.followUpAt === "number" && Number.isFinite(source.followUpAt) ? { followUpAt: source.followUpAt } : {}),
    ...(typeof source.snoozedUntil === "number" && Number.isFinite(source.snoozedUntil) ? { snoozedUntil: source.snoozedUntil } : {}),
    ...(question ? { question } : {}),
    links: normalizeLinks(source.links),
    lastActivityAt: typeof source.lastActivityAt === "number" ? source.lastActivityAt : now,
    createdAt: typeof source.createdAt === "number" ? source.createdAt : now,
    updatedAt: typeof source.updatedAt === "number" ? source.updatedAt : now,
    ...(typeof source.closedAt === "number" ? { closedAt: source.closedAt } : {}),
    version: typeof source.version === "number" && source.version > 0 ? Math.floor(source.version) : 1,
    lastEventId: typeof source.lastEventId === "string" ? source.lastEventId : "",
  };
}

function normalizeEvent(raw: unknown): MatterEvent | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Partial<MatterEvent>;
  if (typeof source.id !== "string" || typeof source.matterId !== "string" || typeof source.type !== "string") return null;
  return {
    id: source.id,
    matterId: source.matterId,
    type: source.type as MatterEventType,
    actor: normalizeActor(source.actor, { kind: "system" }),
    at: typeof source.at === "number" ? source.at : Date.now(),
    ...(source.data && typeof source.data === "object" ? { data: source.data as Record<string, unknown> } : {}),
    ...(source.untrusted === true ? { untrusted: true } : {}),
  };
}

export function matterStaleDays(matter: Matter, now = Date.now()): number | undefined {
  if (!isOpenStatus(matter.status) || matter.status === "needs_you") return undefined;
  if (matter.snoozedUntil !== undefined && matter.snoozedUntil > now) return undefined;
  const idle = now - matter.lastActivityAt;
  if (idle < MATTER_STALE_DAYS * DAY_MS) return undefined;
  return Math.max(1, Math.floor(idle / DAY_MS));
}

export function decorateMatter(matter: Matter, now = Date.now()): Matter {
  const staleDays = matterStaleDays(matter, now);
  return staleDays !== undefined ? { ...matter, staleDays } : { ...matter };
}

export function matterCounts(items: readonly Matter[]): MatterCounts {
  const counts: MatterCounts = {
    planned: 0, working: 0, waiting: 0, needs_you: 0, done: 0, canceled: 0, following: 0, total: items.length,
  };
  for (const item of items) {
    counts[item.status] += 1;
    if (item.status === "planned" || item.status === "working" || item.status === "waiting") counts.following += 1;
  }
  return counts;
}

export function questionAllAnswered(question: MatterQuestion): boolean {
  return question.questions.every((item) => Boolean(question.answers?.[item.id]));
}

export function needsYouMatter(matter: Matter): boolean {
  return matter.status === "needs_you";
}

const ALLOWED_TRANSITIONS: Record<MatterStatus, readonly MatterStatus[]> = {
  planned: ["working", "waiting", "needs_you", "done", "canceled"],
  working: ["planned", "waiting", "needs_you", "done", "canceled"],
  waiting: ["planned", "working", "needs_you", "done", "canceled"],
  needs_you: ["planned", "working", "done", "canceled"],
  done: ["planned"],
  canceled: ["planned"],
};

export function canTransitionMatter(from: MatterStatus, to: MatterStatus): boolean {
  if (from === to) return true;
  return ALLOWED_TRANSITIONS[from].includes(to);
}

function validateTransition(
  matter: Matter,
  to: MatterStatus,
  patch: MatterPatchInput,
  now: number,
): void {
  if (!isStatus(to)) throw new HttpError(422, "INVALID_MATTER_STATUS", "invalid matter status");
  if (!canTransitionMatter(matter.status, to)) {
    throw new HttpError(409, "MATTER_INVALID_TRANSITION", `matter cannot move from ${matter.status} to ${to}`);
  }
  if (to === "waiting" && !(patch.waitReason?.trim() || matter.wait?.reason)) {
    throw new HttpError(422, "MATTER_WAIT_REASON_REQUIRED", "waiting 事项必须填写等待原因");
  }
  if (to === "needs_you" && matter.status !== "needs_you" && !(matter.question && !matter.question.answeredAt)) {
    throw new HttpError(422, "MATTER_QUESTION_REQUIRED", "进入 needs_you 必须通过 matter_ask 提问");
  }
  if (matter.status === "needs_you" && to !== "needs_you" && to !== "done" && to !== "canceled") {
    const openQuestion = matter.question && !matter.question.answeredAt;
    if (openQuestion && !patch.force) {
      throw new HttpError(409, "MATTER_QUESTION_OPEN", "问题尚未回答；先回答，或传 force 撤回问题");
    }
  }
  if (matter.status === "needs_you" && (to === "done" || to === "canceled") && matter.question && !matter.question.answeredAt && !patch.force) {
    throw new HttpError(409, "MATTER_QUESTION_OPEN", "问题尚未回答；关闭事项需要 force");
  }
  if (now < 0) {
    // 占位，保证参数被使用
  }
}

export interface MatterAnswerStoreResult {
  matter: Matter;
  completed: boolean;
  newlyCompleted: boolean;
  duplicate: boolean;
}

/**
 * 单个 owner scope 的 Matter 存储。
 * 所有写操作在内部串行；读操作直接读内存快照。
 */
export class MatterStore {
  readonly dir: string;
  private readonly itemsFile: string;
  private readonly eventsFile: string;
  private readonly metaFile: string;
  private items: Matter[] = [];
  private meta: MatterStoreMeta = { nextNumber: 1 };
  private loaded: Promise<void> | null = null;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(dir: string) {
    this.dir = dir;
    this.itemsFile = path.join(dir, "items.json");
    this.eventsFile = path.join(dir, "events.jsonl");
    this.metaFile = path.join(dir, "meta.json");
  }

  async load(): Promise<void> {
    if (!this.loaded) {
      this.loaded = this.ensureLoaded();
    }
    await this.loaded;
  }

  private async ensureLoaded(): Promise<void> {
    const itemsRaw = await loadJsonState<Partial<MatterState>>(
      this.itemsFile,
      (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<MatterState>) : null),
    );
    const metaRaw = await loadJsonState<Partial<MatterStoreMeta>>(
      this.metaFile,
      (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<MatterStoreMeta>) : null),
    );
    const items = Array.isArray(itemsRaw.data?.items)
      ? itemsRaw.data!.items.map(normalizeMatter).filter((item): item is Matter => Boolean(item))
      : [];
    this.items = items;
    const maxNumber = items.reduce((max, item) => Math.max(max, item.number), 0);
    this.meta = {
      nextNumber: Math.max(
        typeof metaRaw.data?.nextNumber === "number" && metaRaw.data.nextNumber > 0 ? Math.floor(metaRaw.data.nextNumber) : 1,
        maxNumber + 1,
      ),
    };
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.chain.then(operation, operation);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async persist(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await atomicWriteJson(this.itemsFile, { items: this.items } satisfies MatterState);
    await atomicWriteJson(this.metaFile, this.meta);
  }

  private async appendEvent(event: MatterEvent): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await appendFile(this.eventsFile, JSON.stringify(event) + "\n", { mode: 0o600 });
  }

  private clone(item: Matter): Matter {
    return JSON.parse(JSON.stringify(item)) as Matter;
  }

  private async record(
    item: Matter,
    type: MatterEventType,
    actor: MatterActor,
    data: Record<string, unknown> | undefined,
    now: number,
    untrusted = false,
  ): Promise<MatterEvent> {
    const event: MatterEvent = {
      id: "mev-" + randomUUID(),
      matterId: item.id,
      type,
      actor,
      at: now,
      ...(data && Object.keys(data).length > 0 ? { data } : {}),
      ...(untrusted ? { untrusted: true } : {}),
    };
    item.lastEventId = event.id;
    item.version += 1;
    item.updatedAt = now;
    item.lastActivityAt = Math.max(item.lastActivityAt, now);
    await this.appendEvent(event);
    return event;
  }

  private find(id: string): Matter {
    const item = this.items.find((entry) => entry.id === id);
    if (!item) throw new HttpError(404, "MATTER_NOT_FOUND", "事项不存在");
    return item;
  }

  async list(filter: {
    statuses?: MatterStatus[];
    includeBackground?: boolean;
    includeClosed?: boolean;
    limit?: number;
    cursor?: string;
    now?: number;
  } = {}): Promise<MatterListView> {
    await this.load();
    const now = filter.now ?? Date.now();
    const limit = Math.max(1, Math.min(filter.limit ?? MATTER_LIST_DEFAULT, MATTER_LIST_MAX));
    const base = this.items.filter((item) => {
      if (!filter.includeBackground && item.visibility === "background" && item.status !== "needs_you") return false;
      if (!filter.includeClosed && (item.status === "done" || item.status === "canceled")) return false;
      return true;
    });
    const counts = matterCounts(base);
    let visible = filter.statuses ? base.filter((item) => filter.statuses!.includes(item.status)) : base;
    visible = visible.sort((a, b) => {
      const priority = (item: Matter) => (item.status === "needs_you" ? 0 : item.status === "waiting" ? 1 : item.followUpAt && item.followUpAt <= now ? 2 : 3);
      return priority(a) - priority(b) || b.lastActivityAt - a.lastActivityAt;
    });
    if (filter.cursor) {
      const cursorIndex = visible.findIndex((item) => item.id === filter.cursor);
      if (cursorIndex >= 0) visible = visible.slice(cursorIndex + 1);
    }
    const page = visible.slice(0, limit).map((item) => decorateMatter(item, now));
    const nextCursor = visible.length > limit ? page[page.length - 1]?.id : undefined;
    return { matters: page, counts, ...(nextCursor ? { nextCursor } : {}) };
  }

  async get(id: string, now = Date.now()): Promise<Matter | null> {
    await this.load();
    const item = this.items.find((entry) => entry.id === id);
    return item ? decorateMatter(item, now) : null;
  }

  async detail(id: string, options: { eventLimit?: number; now?: number } = {}): Promise<MatterDetailView> {
    await this.load();
    const item = this.find(id);
    const limit = Math.max(1, Math.min(options.eventLimit ?? MATTER_EVENTS_PAGE_DEFAULT, 500));
    let events: MatterEvent[] = [];
    try {
      const raw = await readFile(this.eventsFile, "utf8");
      events = raw
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => {
          try {
            return normalizeEvent(JSON.parse(line));
          } catch {
            return null;
          }
        })
        .filter((event): event is MatterEvent => Boolean(event) && event!.matterId === item.id);
    } catch {
      events = [];
    }
    const hasMoreEvents = events.length > limit;
    return {
      matter: decorateMatter(item, options.now ?? Date.now()),
      events: events.slice(-limit),
      ...(hasMoreEvents ? { hasMoreEvents: true } : {}),
    };
  }

  async create(
    input: MatterCreateInput & { actor: MatterActor; now?: number },
  ): Promise<Matter> {
    await this.load();
    return await this.enqueue(async () => {
      const now = input.now ?? Date.now();
      const title = trimText(input.title, MATTER_TITLE_MAX);
      if (!title) throw new HttpError(422, "INVALID_INPUT", "事项标题不能为空");
      const ownerBotId = trimText(input.ownerBotId, 100) || (input.actor.kind === "bot" ? input.actor.botId : "");
      if (!ownerBotId) throw new HttpError(422, "INVALID_INPUT", "ownerBotId is required");
      const assignee = normalizeAssignee(input.assignee, { kind: "bot", botId: ownerBotId });
      const origin: MatterOrigin = input.origin ?? (input.actor.kind === "owner" ? "user" : "assistant");
      const visibility: MatterVisibility = input.visibility === "background" ? "background" : "listed";
      const nowNumber = this.meta.nextNumber;
      this.meta.nextNumber += 1;
      const item: Matter = {
        id: "matter-" + randomUUID(),
        number: nowNumber,
        ownerBotId,
        assignee,
        madeBy: input.actor,
        origin,
        visibility,
        title,
        ...(optionalText(input.description, MATTER_DESCRIPTION_MAX) ? { description: optionalText(input.description, MATTER_DESCRIPTION_MAX) } : {}),
        ...(optionalText(input.doneMeans, MATTER_DONE_MEANS_MAX) ? { doneMeans: optionalText(input.doneMeans, MATTER_DONE_MEANS_MAX) } : {}),
        status: "planned",
        links: emptyLinks(),
        ...(typeof input.followUpAt === "number" && Number.isFinite(input.followUpAt) ? { followUpAt: input.followUpAt } : {}),
        lastActivityAt: now,
        createdAt: now,
        updatedAt: now,
        version: 0,
        lastEventId: "",
      };
      if (input.turnId) item.links.turns.push(input.turnId);
      // 创建时如果已经绑定在一个进行中的 Turn 上，默认进入 working；否则 planned。
      item.status = "planned";
      await this.record(
        item,
        "created",
        input.actor,
        {
          ...(item.visibility === "background" ? { visibility: item.visibility } : {}),
          ...(item.links.turns.length ? { turnId: item.links.turns[0] } : {}),
        },
        now,
      );
      this.items.push(item);
      await this.persist();
      return this.clone(item);
    });
  }

  async update(id: string, patch: MatterPatchInput, actor: MatterActor): Promise<Matter> {
    await this.load();
    return await this.enqueue(async () => {
      const item = this.find(id);
      if (patch.expectedVersion !== undefined && patch.expectedVersion !== item.version) {
        throw new HttpError(409, "MATTER_VERSION_CONFLICT", "事项已被其他操作更新，请刷新后重试");
      }
      const now = Date.now();
      const before = this.clone(item);
      const nextStatus: MatterStatus = patch.status ?? item.status;
      if (patch.status !== undefined || patch.status !== item.status) {
        validateTransition(item, nextStatus, { ...patch, force: patch.force }, now);
      }
      if (patch.title !== undefined) {
        const title = trimText(patch.title, MATTER_TITLE_MAX);
        if (!title) throw new HttpError(422, "INVALID_INPUT", "事项标题不能为空");
        item.title = title;
      }
      if (patch.description !== undefined) {
        const description = optionalText(patch.description, MATTER_DESCRIPTION_MAX);
        if (description) item.description = description;
        else delete item.description;
      }
      if (patch.doneMeans !== undefined) {
        const doneMeans = optionalText(patch.doneMeans, MATTER_DONE_MEANS_MAX);
        if (doneMeans) item.doneMeans = doneMeans;
        else delete item.doneMeans;
      }
      if (patch.followUpAt !== undefined) {
        if (patch.followUpAt === null) delete item.followUpAt;
        else if (Number.isFinite(patch.followUpAt)) item.followUpAt = patch.followUpAt;
      }
      if (patch.snoozedUntil !== undefined) {
        if (patch.snoozedUntil === null || (patch.snoozedUntil !== null && patch.snoozedUntil <= now)) {
          delete item.snoozedUntil;
        } else if (Number.isFinite(patch.snoozedUntil)) {
          item.snoozedUntil = patch.snoozedUntil;
        }
      }
      if (patch.assignee !== undefined) {
        const assignee = normalizeAssignee(patch.assignee, item.assignee);
        if (assignee.kind !== item.assignee.kind || (assignee.kind === "bot" && item.assignee.kind === "bot" && assignee.botId !== item.assignee.botId)) {
          item.assignee = assignee;
        }
      }
      if (patch.visibility !== undefined) {
        item.visibility = patch.visibility === "background" ? "background" : "listed";
      }
      const waitReason = optionalText(patch.waitReason, MATTER_WAIT_REASON_MAX);
      if (nextStatus === "waiting") {
        if (waitReason) {
          item.wait = { reason: waitReason, since: item.wait?.since ?? now };
        } else if (item.status !== "waiting" || !item.wait) {
          throw new HttpError(422, "MATTER_WAIT_REASON_REQUIRED", "waiting 事项必须填写等待原因");
        }
      } else if (item.wait) {
        delete item.wait;
      }
      if (nextStatus !== "needs_you" && item.question && !item.question.answeredAt && item.status === "needs_you") {
        // 仅当 force 才到达这里；撤回未答问题（已回答的问题保留作历史）。
        delete item.question;
      }
      const statusChanged = nextStatus !== item.status;
      item.status = nextStatus;
      if (nextStatus === "done" || nextStatus === "canceled") {
        if (!item.closedAt) item.closedAt = now;
      } else if (item.closedAt) {
        delete item.closedAt;
      }
      // 检测实际变更，避免空 PATCH 增加版本。
      const changedKeys = Object.keys(patch).filter((key) => !["expectedVersion", "force", "reason", "status", "waitReason", "snoozedUntil", "assignee", "visibility", "followUpAt"].includes(key));
      const meaningful =
        JSON.stringify(before) !== JSON.stringify({ ...item, version: before.version, updatedAt: before.updatedAt, lastActivityAt: before.lastActivityAt, lastEventId: before.lastEventId });
      if (!meaningful) return this.clone(item);
      let eventType: MatterEventType = "updated";
      if (before.status !== "needs_you" && item.status === "needs_you") eventType = "status_changed";
      if ((before.status === "done" || before.status === "canceled") && item.status === "planned") eventType = "reopened";
      else if ((before.status === "done" || before.status === "canceled") !== (item.status === "done" || item.status === "canceled")) {
        eventType = item.status === "done" || item.status === "canceled" ? "closed" : "reopened";
      } else if (patch.snoozedUntil !== undefined) eventType = "snoozed";
      else if (patch.assignee !== undefined && JSON.stringify(before.assignee) !== JSON.stringify(item.assignee)) eventType = "reassigned";
      else if (statusChanged) eventType = "status_changed";
      const data: Record<string, unknown> = {};
      if (before.status !== item.status) data.from = before.status;
      if (before.status !== item.status) data.to = item.status;
      if (patch.waitReason !== undefined && item.wait) data.waitReason = item.wait.reason;
      if (patch.reason) data.reason = patch.reason;
      if (patch.assignee !== undefined) data.assignee = item.assignee;
      if (changedKeys.length > 0) data.fields = changedKeys;
      await this.record(item, eventType, actor, data, now);
      await this.persist();
      return this.clone(item);
    });
  }

  async comment(id: string, text: string, actor: MatterActor, untrusted = false): Promise<Matter> {
    await this.load();
    return await this.enqueue(async () => {
      const item = this.find(id);
      const body = trimText(text, 8_000);
      if (!body) throw new HttpError(422, "INVALID_INPUT", "评论内容不能为空");
      const now = Date.now();
      await this.record(item, "commented", actor, { text: body }, now, untrusted);
      await this.persist();
      return this.clone(item);
    });
  }

  async ask(id: string, input: MatterQuestionInput, actor: MatterActor): Promise<Matter> {
    await this.load();
    return await this.enqueue(async () => {
      const item = this.find(id);
      if (item.status === "done" || item.status === "canceled") {
        throw new HttpError(409, "MATTER_CLOSED", "已关闭的事项不能再提问");
      }
      if (item.question && !item.question.answeredAt) {
        throw new HttpError(409, "MATTER_QUESTION_OPEN", "已有待回答的问题；请等用户回答或先撤回");
      }
      const rawQuestions = Array.isArray(input.questions) ? input.questions : [];
      if (rawQuestions.length === 0) throw new HttpError(422, "INVALID_INPUT", "至少需要一个问题");
      const questions = rawQuestions
        .filter((entry) => entry && typeof entry.prompt === "string" && entry.prompt.trim())
        .slice(0, MATTER_MAX_QUESTIONS)
        .map((entry, index) => {
          const options = Array.isArray(entry.options)
            ? entry.options
                .filter((option) => option && typeof option.label === "string" && option.label.trim())
                .slice(0, MATTER_MAX_OPTIONS)
                .map((option) => ({
                  label: option.label.trim().slice(0, MATTER_OPTION_LABEL_MAX),
                  ...(typeof option.detail === "string" && option.detail.trim()
                    ? { detail: option.detail.trim().slice(0, MATTER_OPTION_DETAIL_MAX) }
                    : {}),
                  ...(option.recommended === true ? { recommended: true } : {}),
                }))
            : [];
          const labels = new Set(options.map((option) => option.label.toLowerCase()));
          if (labels.size !== options.length) throw new HttpError(422, "INVALID_INPUT", "问题选项不能重名");
          return {
            id: "q" + (index + 1),
            prompt: entry.prompt.trim().slice(0, MATTER_QUESTION_PROMPT_MAX),
            options,
            ...(entry.multi === true ? { multi: true } : {}),
          };
        });
      if (questions.length === 0) throw new HttpError(422, "INVALID_INPUT", "至少需要一个有效问题");
      if (new Set(questions.map((q) => q.prompt)).size !== questions.length) {
        throw new HttpError(422, "INVALID_INPUT", "问题不能重复");
      }
      const now = Date.now();
      const beforeStatus = item.status;
      item.question = {
        id: "question-" + randomUUID(),
        ...(optionalText(input.context, 8_000) ? { context: optionalText(input.context, 8_000) } : {}),
        questions,
        askedAt: now,
        askedBy: actor,
      };
      item.status = "needs_you";
      delete item.wait;
      await this.record(
        item,
        "question_asked",
        actor,
        { questionId: item.question.id, prompts: questions.map((q) => q.prompt), ...(beforeStatus !== item.status ? { from: beforeStatus, to: item.status } : {}) },
        now,
      );
      await this.persist();
      return this.clone(item);
    });
  }

  async answer(id: string, input: MatterAnswerInput, actor: MatterActor): Promise<MatterAnswerStoreResult> {
    await this.load();
    return await this.enqueue(async () => {
      const item = this.find(id);
      const now = Date.now();
      if (!item.question) throw new HttpError(409, "MATTER_NO_QUESTION", "该事项当前没有待回答的问题");
      const question = item.question;
      const answerId = typeof input.answerId === "string" && input.answerId.trim() ? input.answerId.trim().slice(0, 120) : undefined;
      if (answerId) {
        const events = await this.readItemEvents(item.id);
        if (events.some((event) => event.type === "answered" && event.data?.answerId === answerId)) {
          return { matter: this.clone(item), completed: questionAllAnswered(question), newlyCompleted: false, duplicate: true };
        }
      }
      if (question.answeredAt) {
        return { matter: this.clone(item), completed: true, newlyCompleted: false, duplicate: true };
      }
      if (!input.answers || typeof input.answers !== "object") throw new HttpError(422, "INVALID_INPUT", "answers is required");
      let touched = false;
      for (const [key, rawAnswer] of Object.entries(input.answers)) {
        const target = question.questions.find((entry) => entry.id === key);
        if (!target) throw new HttpError(422, "INVALID_INPUT", "未知的问题 id: " + key);
        if (!rawAnswer || typeof rawAnswer !== "object") continue;
        const picks = Array.isArray(rawAnswer.picks)
          ? [...new Set(rawAnswer.picks.filter((pick): pick is number => Number.isInteger(pick) && pick >= 0 && pick < target.options.length))]
          : [];
        const text = optionalText(rawAnswer.text, MATTER_ANSWER_TEXT_MAX);
        if (picks.length === 0 && !text) continue;
        if (!target.multi && picks.length > 1) throw new HttpError(422, "INVALID_INPUT", "单选问题只能选择一个选项");
        question.answers = {
          ...question.answers,
          [key]: { picks, ...(text ? { text } : {}), answeredAt: now, answeredBy: actor },
        };
        touched = true;
      }
      if (!touched) throw new HttpError(422, "INVALID_INPUT", "至少回答一个问题");
      const completed = questionAllAnswered(question);
      const previouslyCompleted = Boolean(question.answeredAt);
      if (completed && !previouslyCompleted) {
        question.answeredAt = now;
        item.status = "working";
        delete item.wait;
      }
      await this.record(
        item,
        "answered",
        actor,
        {
          questionId: question.id,
          ...(answerId ? { answerId } : {}),
          ...(completed ? { completed: true, to: "working" } : { partial: true }),
        },
        now,
      );
      await this.persist();
      return { matter: this.clone(item), completed, newlyCompleted: completed && !previouslyCompleted, duplicate: false };
    });
  }

  /** 追加一条系统/外部事件（如委派结果），供宿主的委派回填或动作回执使用。 */
  async appendTimelineEvent(
    id: string,
    type: MatterEventType,
    actor: MatterActor,
    data: Record<string, unknown>,
    untrusted = false,
  ): Promise<Matter> {
    await this.load();
    return await this.enqueue(async () => {
      const item = this.find(id);
      const now = Date.now();
      await this.record(item, type, actor, data, now, untrusted);
      await this.persist();
      return this.clone(item);
    });
  }

  async link(
    id: string,
    patch: {
      turnId?: string;
      delegationId?: string;
      actionId?: string;
      scheduleId?: string;
      workflowRunId?: string;
      artifact?: MatterLinks["artifacts"][number];
    },
    actor: MatterActor,
  ): Promise<Matter> {
    await this.load();
    return await this.enqueue(async () => {
      const item = this.find(id);
      const now = Date.now();
      const added: Record<string, unknown> = {};
      const pushUnique = (list: string[], value?: string, max = 200): boolean => {
        if (!value) return false;
        const text = value.trim().slice(0, 200);
        if (!text || list.includes(text)) return false;
        list.push(text);
        if (list.length > max) list.splice(0, list.length - max);
        return true;
      };
      if (pushUnique(item.links.turns, patch.turnId)) added.turnId = patch.turnId;
      if (pushUnique(item.links.delegations, patch.delegationId)) added.delegationId = patch.delegationId;
      if (pushUnique(item.links.actions, patch.actionId)) added.actionId = patch.actionId;
      if (pushUnique(item.links.scheduleIds, patch.scheduleId)) added.scheduleId = patch.scheduleId;
      if (pushUnique(item.links.workflowRunIds, patch.workflowRunId)) added.workflowRunId = patch.workflowRunId;
      if (patch.artifact?.ref) {
        const ref = patch.artifact.ref.trim().slice(0, 2000);
        if (ref && !item.links.artifacts.some((entry) => entry.ref === ref && entry.kind === patch.artifact!.kind)) {
          if (item.links.artifacts.length >= 100) item.links.artifacts.shift();
          item.links.artifacts.push({
            kind: patch.artifact.kind,
            ref,
            ...(patch.artifact.label ? { label: patch.artifact.label.trim().slice(0, 200) } : {}),
          });
          added.artifact = ref;
        }
      }
      if (Object.keys(added).length === 0) return this.clone(item);
      await this.record(item, "linked", actor, added, now);
      await this.persist();
      return this.clone(item);
    });
  }

  private async readItemEvents(matterId: string): Promise<MatterEvent[]> {
    try {
      const raw = await readFile(this.eventsFile, "utf8");
      return raw
        .split("\n")
        .filter((line) => line.trim())
        .map((line) => {
          try {
            return normalizeEvent(JSON.parse(line));
          } catch {
            return null;
          }
        })
        .filter((event): event is MatterEvent => Boolean(event) && event!.matterId === matterId);
    } catch {
      return [];
    }
  }
}

export type { MatterEventType as MatterEventKind };
