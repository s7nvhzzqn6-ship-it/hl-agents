import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  KnowledgeCommitView,
  KnowledgeConfidence,
  KnowledgeDocView,
  KnowledgeFolderView,
  KnowledgeSearchResultView,
  KnowledgeSuggestionView,
  KnowledgeStatus,
  KnowledgeSummaryView,
  KnowledgeType,
  KnowledgeView,
} from "@hl/contracts";
import { localGitConfig, transientGitError } from "./local-git.ts";
import { assertNoSecret, containsSecret } from "@hl/domain-security";
import { renameWithRetry } from "@hl/harness";

const exec = promisify(execFile);
const SAFE_BOT = /^[A-Za-z0-9._:-]+$/;
const MAX_DOC_CHARS = 64 * 1024;
const MAX_DOCS = 500;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const SLUG = /^[a-z0-9][a-z0-9._-]{0,79}$/;
const FOLDER_MARKER = ".hl-folder";
const STALE_DAYS = 180;
/** 自动归档：auto+draft 且超过该天数未更新的草稿；归档走软删除可回滚。 */
const AUTO_ARCHIVE_DAYS = 60;
const AUTO_ARCHIVE_MAX = 3;
const FRAGMENT_CHARS = 200;
const MAINTENANCE_TTL = 6 * 60 * 60 * 1000;
const EMBEDDING_MODEL = "text-embedding-3-small";
const EMBEDDING_QUERY_TTL = 5 * 60 * 1000;
const EMBEDDING_BATCH = 32;
const CHUNK_CHARS = 900;

/** 容量上限；测试可注入更小值，生产使用模块默认值。 */
interface KnowledgeLimits {
  maxDocs?: number;
  maxDocChars?: number;
  maxTotalBytes?: number;
}

/** OpenAI 兼容的 embeddings 配置；未配置时自动回落到关键词检索 */
export interface KnowledgeEmbeddingOptions {
  apiKey: string;
  baseUrl: string;
  model?: string;
  timeoutMs?: number;
}

interface EmbeddingCache {
  version: 1;
  model: string;
  docs: Record<
    string,
    {
      hash: string;
      chunks: Array<{ text: string; embedding: number[] }>;
    }
  >;
}

const TYPE_DIR: Record<KnowledgeType, string> = {
  pitfall: "pitfalls",
  runbook: "runbooks",
  concept: "concepts",
  tool: "tools",
  project: "projects",
};
const DIR_TYPE: Record<string, KnowledgeType> = {
  pitfalls: "pitfall",
  runbooks: "runbook",
  concepts: "concept",
  tools: "tool",
  projects: "project",
};
const TYPES = Object.keys(TYPE_DIR) as KnowledgeType[];

export class KnowledgeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "KnowledgeError";
    this.code = code;
  }
}

export interface KnowledgeWriteInput {
  id?: string;
  title: string;
  type: KnowledgeType;
  tags?: string[];
  body: string;
  mode: "create" | "append" | "replace";
  actor: "bot" | "user";
  status?: KnowledgeStatus;
  confidence?: KnowledgeConfidence;
  lockedByUser?: boolean;
  sourceTurns?: string[];
  sourceTools?: string[];
}

export interface KnowledgeExport {
  filename: string;
  contentType: string;
  data: Buffer;
}

function assertBot(botId: string): void {
  if (!SAFE_BOT.test(botId) || botId === "." || botId === "..") {
    throw new KnowledgeError("INVALID_BOT", "invalid bot id");
  }
}

function parseList(value: string | undefined): string[] {
  if (!value) return [];
  const text = value.trim().replace(/^\[/, "").replace(/\]$/, "").trim();
  if (!text) return [];
  return text
    .split(",")
    .map((entry) => entry.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

function parseBool(value: string | undefined, fallback = false): boolean {
  if (value === undefined) return fallback;
  return value.trim().toLowerCase() === "true";
}

function parseFrontmatter(raw: string): { meta: Record<string, string>; body: string } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return { meta: {}, body: raw.trim() };
  const meta: Record<string, string> = {};
  for (const line of (match[1] ?? "").split("\n")) {
    const index = line.indexOf(":");
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    const value = line.slice(index + 1).trim().replace(/^["']|["']$/g, "");
    if (key) meta[key] = value;
  }
  return { meta, body: (match[2] ?? "").trim() };
}

function frontmatterValue(meta: Record<string, string>, key: string, fallback: string): string {
  return meta[key]?.trim() || fallback;
}

export function parseKnowledgeMarkdown(raw: string, idHint?: string): KnowledgeDocView {
  const { meta, body } = parseFrontmatter(raw);
  const id = frontmatterValue(meta, "id", idHint ?? "");
  const type = (frontmatterValue(meta, "type", "pitfall") as KnowledgeType) || "pitfall";
  const status = (frontmatterValue(meta, "status", "active") as KnowledgeStatus) || "active";
  const confidence = (frontmatterValue(meta, "confidence", "medium") as KnowledgeConfidence) ||
    "medium";
  return {
    id,
    title: frontmatterValue(meta, "title", id.split("/").pop() ?? id),
    type: TYPES.includes(type) ? type : "pitfall",
    tags: parseList(meta.tags),
    status: (["active", "draft", "archived"] as string[]).includes(status)
      ? status
      : "active",
    confidence: (["high", "medium", "low"] as string[]).includes(confidence)
      ? confidence
      : "medium",
    createdAt: frontmatterValue(meta, "createdAt", new Date().toISOString()),
    updatedAt: frontmatterValue(meta, "updatedAt", new Date().toISOString()),
    createdBy: frontmatterValue(meta, "createdBy", "bot") === "user" ? "user" : "bot",
    updatedBy: frontmatterValue(meta, "updatedBy", "bot") === "user" ? "user" : "bot",
    userEdited: parseBool(meta.userEdited),
    lockedByUser: parseBool(meta.lockedByUser),
    sourceTurns: parseList(meta.sourceTurns),
    sourceTools: parseList(meta.sourceTools),
    supersedes: parseList(meta.supersedes),
    body,
  };
}

export function serializeKnowledgeMarkdown(doc: KnowledgeDocView): string {
  const lines = [
    "---",
    "id: " + doc.id,
    "title: " + doc.title.replace(/[:]/g, "："),
    "type: " + doc.type,
    "tags: [" + doc.tags.join(", ") + "]",
    "status: " + doc.status,
    "confidence: " + doc.confidence,
    "createdAt: " + doc.createdAt,
    "updatedAt: " + doc.updatedAt,
    "createdBy: " + doc.createdBy,
    "updatedBy: " + doc.updatedBy,
    "userEdited: " + String(doc.userEdited),
    "lockedByUser: " + String(doc.lockedByUser),
    "sourceTurns: [" + doc.sourceTurns.join(", ") + "]",
    "sourceTools: [" + doc.sourceTools.join(", ") + "]",
    "supersedes: [" + doc.supersedes.join(", ") + "]",
    "---",
    "",
    doc.body.trim(),
    "",
  ];
  return lines.join("\n");
}

/** 每个 Bot 独立知识库：~/.hl/bots/<id>/knowledge/，与 memory 的 Git 仓库完全分开。 */
export class KnowledgeStore {
  private readonly registryRoot: string;
  private readonly inFlight = new Map<string, Promise<void>>();
  /** 同一 Bot 的仓库初始化只跑一次，避免并发 git init 互相踩踏 */
  private readonly initTasks = new Map<string, Promise<void>>();
  private readonly maintenanceCache = new Map<
    string,
    { at: number; suggestions: KnowledgeSuggestionView[] }
  >();
  private readonly embedding?: KnowledgeEmbeddingOptions;
  private readonly queryEmbeddings = new Map<string, { at: number; vector: number[] }>();
  private readonly maxDocs: number;
  private readonly maxDocChars: number;
  private readonly maxTotalBytes: number;

  constructor(
    registryRoot: string,
    options: { embedding?: KnowledgeEmbeddingOptions; limits?: KnowledgeLimits } = {},
  ) {
    this.registryRoot = registryRoot;
    this.embedding = options.embedding;
    this.maxDocs = options.limits?.maxDocs ?? MAX_DOCS;
    this.maxDocChars = options.limits?.maxDocChars ?? MAX_DOC_CHARS;
    this.maxTotalBytes = options.limits?.maxTotalBytes ?? MAX_TOTAL_BYTES;
  }

  dir(botId: string): string {
    assertBot(botId);
    return path.join(this.registryRoot, botId, "knowledge");
  }

  private async git(botId: string, args: string[]): Promise<string> {
    let last: unknown;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      try {
        const result = await exec("git", ["-C", this.dir(botId), ...localGitConfig(), ...args], {
          timeout: 30_000,
          maxBuffer: 8 * 1024 * 1024,
        });
        return result.stdout;
      } catch (error) {
        last = error;
        if (!transientGitError(error) || attempt === 5) throw error;
        await new Promise((resolve) => setTimeout(resolve, 40 * (attempt + 1)));
      }
    }
    throw last;
  }

  private relativePath(id: string): string {
    return id + ".md";
  }

  private assertId(id: string): void {
    const parts = id.split("/");
    if (parts.length < 2) throw new KnowledgeError("INVALID_ID", "invalid knowledge id");
    const [dir, ...rest] = parts;
    if (dir !== "_archive" && !(dir in DIR_TYPE)) {
      throw new KnowledgeError("INVALID_ID", "invalid knowledge id");
    }
    for (const segment of rest) {
      if (!SLUG.test(segment ?? "")) throw new KnowledgeError("INVALID_ID", "invalid knowledge id");
    }
  }

  private assertFolderId(folderId: string): void {
    const parts = folderId.split("/");
    if (parts.length < 1) throw new KnowledgeError("INVALID_FOLDER", "invalid folder id");
    const [dir, ...rest] = parts;
    if (dir !== "_archive" && !(dir in DIR_TYPE)) {
      throw new KnowledgeError("INVALID_FOLDER", "invalid folder id");
    }
    for (const segment of rest) {
      if (!SLUG.test(segment ?? "")) {
        throw new KnowledgeError("INVALID_FOLDER", "invalid folder id");
      }
    }
  }

  private file(botId: string, id: string): string {
    this.assertId(id);
    return path.join(this.dir(botId), this.relativePath(id));
  }

  private async initIfMissing(botId: string): Promise<void> {
    const pending = this.initTasks.get(botId);
    if (pending) {
      await pending;
      return;
    }
    const task = this.initialize(botId);
    this.initTasks.set(botId, task);
    try {
      await task;
    } finally {
      if (this.initTasks.get(botId) === task) this.initTasks.delete(botId);
    }
  }

  private async initialize(botId: string): Promise<void> {
    const dir = this.dir(botId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    for (const folder of [...Object.values(TYPE_DIR), "_archive"]) {
      await mkdir(path.join(dir, folder), { recursive: true, mode: 0o700 });
    }
    const readme = path.join(dir, "README.md");
    try {
      await readFile(readme, "utf8");
    } catch {
      await writeFile(
        readme,
        "# 专属知识库\n\n这里保存可复用的经验、做法、踩坑与判断规则。\n" +
          "知识库与 memory 独立：memory 记录“记得什么”，knowledge 记录“会什么”。\n" +
          "INDEX.md 由服务自动生成，勿手工编辑。\n",
        { mode: 0o600 },
      );
    }
    // 向量缓存是派生数据，不进知识库 Git 历史
    const ignore = path.join(dir, ".gitignore");
    try {
      await readFile(ignore, "utf8");
    } catch {
      await writeFile(ignore, ".hl-embeddings/\n", { mode: 0o600 });
    }
    // 完成标记放在 .git 内：git 不会把它当文档，也不会出现在 git status 里。
    // 只判断 .git 是否存在不够——半初始化（init 成功但索引/基线提交失败）会永远跳过后半段。
    const marker = path.join(dir, ".git", "hl-initialized");
    try {
      await stat(marker);
      return;
    } catch {
      // 尚未初始化完成，继续
    }
    try {
      await stat(path.join(dir, ".git", "HEAD"));
    } catch {
      await exec("git", [...localGitConfig(), "init", "--quiet"], { cwd: dir, timeout: 30_000 });
    }
    await this.rebuildIndex(botId);
    await this.git(botId, ["add", "-A"]);
    await this.git(botId, [
      "-c",
      "user.name=hl",
      "-c",
      "user.email=hl@local",
      "commit",
      "--quiet",
      "-m",
      "Initialize knowledge repository",
    ]).catch(() => undefined);
    await writeFile(marker, "ok\n", { mode: 0o600 });
  }

  async ensure(botId: string): Promise<void> {
    await this.initIfMissing(botId);
  }

  private async commit(botId: string, message: string): Promise<void> {
    const previous = this.inFlight.get(botId) ?? Promise.resolve();
    const task = previous
      .then(async () => {
        await this.initIfMissing(botId);
        await this.git(botId, ["add", "-A"]);
        const status = await this.git(botId, ["status", "--porcelain"]);
        if (!status.trim()) return;
        await this.git(botId, [
          "-c",
          "user.name=hl",
          "-c",
          "user.email=hl@local",
          "commit",
          "--quiet",
          "-m",
          message.slice(0, 200),
        ]);
      })
      .catch(() => undefined);
    this.inFlight.set(botId, task);
    await task;
  }

  private async rebuildIndex(botId: string): Promise<void> {
    const docs = await this.readAll(botId);
    const lines = ["# 知识库索引", "", "> 自动生成，请勿手工编辑。", ""];
    type IndexNode = { dirs: Map<string, IndexNode>; docs: KnowledgeDocView[] };
    const emit = (node: IndexNode, depth: number): void => {
      for (const [name, child] of [...node.dirs].sort(([a], [b]) => a.localeCompare(b, "zh-CN"))) {
        lines.push("  ".repeat(depth + 1) + "- [" + name + "/]");
        emit(child, depth + 1);
      }
      for (const doc of [...node.docs].sort((a, b) => a.title.localeCompare(b.title, "zh-CN"))) {
        lines.push(
          "  ".repeat(depth + 1) +
            "- [" + doc.title + "](" + doc.id + ".md) — " + doc.tags.join(" / "),
        );
      }
    };
    for (const type of TYPES) {
      const items = docs.filter((doc) => doc.type === type && doc.status !== "archived");
      lines.push("## " + TYPE_DIR[type] + " (" + items.length + ")", "");
      const root: IndexNode = { dirs: new Map(), docs: [] };
      for (const doc of items) {
        let node = root;
        for (const segment of doc.id.split("/").slice(1, -1)) {
          if (!node.dirs.has(segment)) node.dirs.set(segment, { dirs: new Map(), docs: [] });
          node = node.dirs.get(segment)!;
        }
        node.docs.push(doc);
      }
      emit(root, 0);
      lines.push("");
    }
    const archived = docs.filter((doc) => doc.status === "archived");
    if (archived.length > 0) {
      lines.push("## _archive (" + archived.length + ")", "");
      for (const doc of archived) lines.push("- `" + doc.id + "` — " + doc.title);
      lines.push("");
    }
    await writeFile(path.join(this.dir(botId), "INDEX.md"), lines.join("\n"), { mode: 0o600 });
  }

  private async readAll(botId: string): Promise<KnowledgeDocView[]> {
    const docs: KnowledgeDocView[] = [];
    const visit = async (dir: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await visit(full);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        if (entry.name === "INDEX.md" || entry.name === "README.md") continue;
        try {
          const raw = await readFile(full, "utf8");
          const id = path.relative(this.dir(botId), full).replace(/\\/g, "/").slice(0, -3);
          docs.push(parseKnowledgeMarkdown(raw, id));
        } catch {
          // 跳过损坏文档，不让整个知识库不可用
        }
      }
    };
    for (const folder of [...Object.values(TYPE_DIR), "_archive"]) {
      await visit(path.join(this.dir(botId), folder));
    }
    return docs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  private async listFolders(
    botId: string,
    docs: KnowledgeDocView[],
  ): Promise<KnowledgeFolderView[]> {
    const folders: KnowledgeFolderView[] = [];
    const collect = async (dir: string, prefix: string, type: KnowledgeType | "_archive") => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of [...entries].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"))) {
        if (!entry.isDirectory()) continue;
        const id = prefix + "/" + entry.name;
        folders.push({
          id,
          type,
          path: id.split("/").slice(1).join("/"),
          docCount: docs.filter((doc) => doc.id.startsWith(id + "/")).length,
        });
        await collect(path.join(dir, entry.name), id, type);
      }
    };
    for (const folder of [...Object.values(TYPE_DIR), "_archive"]) {
      const type: KnowledgeType | "_archive" = folder === "_archive" ? "_archive" : DIR_TYPE[folder]!;
      await collect(path.join(this.dir(botId), folder), folder, type);
    }
    return folders;
  }

  async view(botId: string): Promise<KnowledgeView> {
    await this.initIfMissing(botId);
    const docs = await this.readAll(botId);
    const byType = Object.fromEntries(TYPES.map((type) => [type, 0])) as Record<
      KnowledgeType,
      number
    >;
    for (const doc of docs) if (doc.status !== "archived") byType[doc.type] += 1;
    const summary: KnowledgeSummaryView = {
      total: docs.length,
      active: docs.filter((doc) => doc.status === "active").length,
      draft: docs.filter((doc) => doc.status === "draft").length,
      archived: docs.filter((doc) => doc.status === "archived").length,
      byType,
      updatedAt: docs[0]?.updatedAt,
    };
    const index = await readFile(path.join(this.dir(botId), "INDEX.md"), "utf8").catch(() => "");
    const folders = await this.listFolders(botId, docs);
    return { summary, docs, folders, index };
  }

  async read(botId: string, id: string): Promise<KnowledgeDocView | null> {
    await this.initIfMissing(botId);
    try {
      const raw = await readFile(this.file(botId, id), "utf8");
      return parseKnowledgeMarkdown(raw, id);
    } catch {
      return null;
    }
  }

  async write(botId: string, input: KnowledgeWriteInput): Promise<KnowledgeDocView> {
    await this.initIfMissing(botId);
    const title = input.title.trim();
    if (!title) throw new KnowledgeError("INVALID_INPUT", "title is required");
    if (!TYPES.includes(input.type)) throw new KnowledgeError("INVALID_TYPE", "invalid type");
    if (typeof input.body !== "string" || !input.body.trim()) {
      throw new KnowledgeError("INVALID_INPUT", "body is required");
    }
    assertNoSecret(title, "knowledge title");
    assertNoSecret(input.body, "knowledge body");
    const id = input.id?.trim() || TYPE_DIR[input.type] + "/" + slugify(title);
    this.assertId(id);
    const dirFromId = id.split("/")[0];
    if (dirFromId !== "_archive" && DIR_TYPE[dirFromId] !== input.type) {
      throw new KnowledgeError("TYPE_MISMATCH", "id prefix does not match type");
    }
    if (input.body.length > this.maxDocChars) {
      throw new KnowledgeError("TOO_LARGE", "knowledge body exceeds size limit");
    }

    const existing = await this.read(botId, id);
    if (input.mode === "create" && existing) {
      throw new KnowledgeError("ALREADY_EXISTS", "knowledge document already exists");
    }
    if (input.mode !== "create" && !existing) {
      throw new KnowledgeError("NOT_FOUND", "knowledge document not found");
    }
    if (existing?.lockedByUser && input.actor === "bot") {
      throw new KnowledgeError("LOCKED", "document is locked by user");
    }
    const now = new Date().toISOString();
    const note =
      existing && input.mode === "append"
        ? "\n\n## 更新记录\n\n- " + now + "（" + input.actor + "）" + input.body.trim() + "\n"
        : "";
    const nextBody =
      existing && input.mode === "append" ? existing.body.trimEnd() + note : input.body.trim();
    if (nextBody.length > this.maxDocChars) {
      throw new KnowledgeError("TOO_LARGE", "knowledge body exceeds size limit");
    }

    // 数量只在新建时校验；容量按「写入后的状态」校验，append 也不能绕过。
    const usage = await this.kbUsage(botId);
    if (!existing && usage.count >= this.maxDocs) {
      throw new KnowledgeError("TOO_MANY", "knowledge document limit reached");
    }
    const projectedBytes =
      usage.bytes -
      (existing ? Buffer.byteLength(existing.body, "utf8") : 0) +
      Buffer.byteLength(nextBody, "utf8");
    if (projectedBytes > this.maxTotalBytes) {
      throw new KnowledgeError("TOO_MANY", "knowledge storage limit reached");
    }

    let doc: KnowledgeDocView;
    if (existing && input.mode === "append") {
      doc = {
        ...existing,
        body: nextBody,
        updatedAt: now,
        updatedBy: input.actor,
      };
    } else {
      doc = {
        id,
        title: input.mode === "append" ? (existing?.title ?? title) : title,
        type: existing?.type ?? input.type,
        tags: input.tags?.slice(0, 20) ?? existing?.tags ?? [],
        status: input.status ?? existing?.status ?? "draft",
        confidence: input.confidence ?? existing?.confidence ?? "medium",
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
        createdBy: existing?.createdBy ?? input.actor,
        updatedBy: input.actor,
        userEdited: input.actor === "user" ? true : (existing?.userEdited ?? false),
        lockedByUser: input.lockedByUser ?? existing?.lockedByUser ?? false,
        sourceTurns: input.sourceTurns?.slice(0, 50) ?? existing?.sourceTurns ?? [],
        sourceTools: input.sourceTools?.slice(0, 50) ?? existing?.sourceTools ?? [],
        supersedes: existing?.supersedes ?? [],
        body: nextBody,
      };
    }

    const file = this.file(botId, id);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = path.join(path.dirname(file), "." + path.basename(file) + "." + randomUUID() + ".tmp");
    await writeFile(temp, serializeKnowledgeMarkdown(doc), { mode: 0o600 });
    await renameWithRetry(temp, file);
    await this.rebuildIndex(botId);
    const verb = input.mode === "append" ? "append" : existing ? "user edit" : "add";
    await this.commit(botId, "kb(" + botId + "): " + verb + " " + id);
    this.invalidateMaintenance(botId);
    return doc;
  }

  private invalidateMaintenance(botId: string): void {
    this.maintenanceCache.delete(botId);
  }

  /** 外部直接修改知识库文件后清理派生缓存；正文本身始终从磁盘读取。 */
  invalidateCache(botId: string): void {
    this.invalidateMaintenance(botId);
  }

  private async kbUsage(botId: string): Promise<{ count: number; bytes: number }> {
    const docs = await this.readAll(botId);
    return {
      count: docs.length,
      bytes: docs.reduce((sum, doc) => sum + Buffer.byteLength(doc.body, "utf8"), 0),
    };
  }

  async archive(botId: string, id: string): Promise<boolean> {
    return this.move(botId, id, "_archive", "archived", "archive");
  }

  async restore(botId: string, id: string): Promise<boolean> {
    const doc = await this.read(botId, id);
    if (!doc) return false;
    return this.move(botId, id, TYPE_DIR[doc.type], "active", "restore");
  }

  /** 物理删除，保留 Git 提交历史以便回滚；归档仍是默认的可恢复软删除。 */
  async delete(botId: string, id: string): Promise<boolean> {
    await this.initIfMissing(botId);
    const doc = await this.read(botId, id);
    if (!doc) return false;
    await unlink(this.file(botId, id));
    await this.rebuildIndex(botId);
    await this.commit(botId, "kb(" + botId + "): delete " + id);
    this.invalidateMaintenance(botId);
    return true;
  }

  private async move(
    botId: string,
    id: string,
    targetDir: string,
    status: KnowledgeStatus,
    verb: string,
  ): Promise<boolean> {
    await this.initIfMissing(botId);
    const doc = await this.read(botId, id);
    if (!doc) return false;
    const targetId = targetDir + id.slice(id.indexOf("/"));
    if (targetId === id) return false;
    await this.relocate(botId, doc, targetId, status, verb);
    return true;
  }

  private async relocate(
    botId: string,
    doc: KnowledgeDocView,
    targetId: string,
    status: KnowledgeStatus,
    verb: string,
    title?: string,
  ): Promise<KnowledgeDocView> {
    await this.initIfMissing(botId);
    const renamed = title?.trim() || doc.title;
    if (targetId === doc.id && renamed === doc.title) return doc;
    if (targetId !== doc.id && (await this.read(botId, targetId))) {
      throw new KnowledgeError("ALREADY_EXISTS", "knowledge document already exists at target");
    }
    const from = this.file(botId, doc.id);
    const to = this.file(botId, targetId);
    if (targetId !== doc.id) {
      await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
      await rename(from, to);
    }
    const updated: KnowledgeDocView = {
      ...doc,
      id: targetId,
      title: renamed,
      status,
      updatedAt: new Date().toISOString(),
    };
    await writeFile(to, serializeKnowledgeMarkdown(updated), { mode: 0o600 });
    await this.rebuildIndex(botId);
    await this.commit(botId, "kb(" + botId + "): " + verb + " " + doc.id);
    this.invalidateMaintenance(botId);
    return updated;
  }

  /** 重命名文档：同时更新显示标题与文件名（id），保持所在目录不变。 */
  async renameDoc(botId: string, id: string, title: string): Promise<KnowledgeDocView> {
    await this.initIfMissing(botId);
    const doc = await this.read(botId, id);
    if (!doc) throw new KnowledgeError("NOT_FOUND", "knowledge document not found");
    const nextTitle = title.trim();
    if (!nextTitle) throw new KnowledgeError("INVALID_INPUT", "title is required");
    assertNoSecret(nextTitle, "knowledge title");
    const parent = id.split("/").slice(0, -1).join("/");
    return this.relocate(botId, doc, parent + "/" + slugify(nextTitle), doc.status, "rename", nextTitle);
  }

  /** 在同一类型下把文档移动到子目录；一级目录决定 type，不会改变。 */
  async moveDoc(botId: string, id: string, targetFolder: string): Promise<KnowledgeDocView> {
    await this.initIfMissing(botId);
    const doc = await this.read(botId, id);
    if (!doc) throw new KnowledgeError("NOT_FOUND", "knowledge document not found");
    const root = TYPE_DIR[doc.type];
    const folder = targetFolder.trim().replace(/\/+$/g, "") || root;
    this.assertFolderId(folder);
    if (folder.split("/")[0] !== root) {
      throw new KnowledgeError("TYPE_MISMATCH", "folder belongs to another knowledge type");
    }
    await mkdir(path.join(this.dir(botId), folder), { recursive: true, mode: 0o700 });
    const slug = id.split("/").pop()!;
    return this.relocate(botId, doc, folder + "/" + slug, doc.status, "move");
  }

  /** 移动子目录到同类下的另一个目录（含根目录），并重写目录内文档 frontmatter 的 id。 */
  async moveFolder(
    botId: string,
    folderId: string,
    targetParent: string,
    targetName?: string,
  ): Promise<KnowledgeFolderView> {
    await this.initIfMissing(botId);
    const sourceId = folderId.trim().replace(/\/+$/g, "");
    const parent = targetParent.trim().replace(/\/+$/g, "");
    this.assertFolderId(sourceId);
    this.assertFolderId(parent);
    const root = sourceId.split("/")[0]!;
    if (parent.split("/")[0] !== root) {
      throw new KnowledgeError("TYPE_MISMATCH", "folder belongs to another knowledge type");
    }
    if (parent === sourceId || parent.startsWith(sourceId + "/")) {
      throw new KnowledgeError("INVALID_FOLDER", "cannot move a folder into itself");
    }
    const name = targetName?.trim() ? slugify(targetName) : sourceId.split("/").pop()!;
    const targetId = parent + "/" + name;
    if (targetId === sourceId) {
      const docs = await this.readAll(botId);
      return {
        id: sourceId,
        type: root === "_archive" ? "_archive" : DIR_TYPE[root]!,
        path: sourceId.split("/").slice(1).join("/"),
        docCount: docs.filter((doc) => doc.id.startsWith(sourceId + "/")).length,
      };
    }
    const from = path.join(this.dir(botId), sourceId);
    const to = path.join(this.dir(botId), targetId);
    if (await stat(to).then(() => true).catch(() => false)) {
      throw new KnowledgeError("ALREADY_EXISTS", "target folder already exists");
    }
    await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
    await rename(from, to);

    const rewrite = async (dir: string): Promise<void> => {
      const entries = await readdir(dir, { withFileTypes: true });
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await rewrite(full);
          continue;
        }
        if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
        const id = path.relative(this.dir(botId), full).replace(/\\/g, "/").slice(0, -3);
        const raw = await readFile(full, "utf8");
        const doc = parseKnowledgeMarkdown(raw, id);
        await writeFile(full, serializeKnowledgeMarkdown({ ...doc, id }), { mode: 0o600 });
      }
    };
    await rewrite(to);
    await this.rebuildIndex(botId);
    await this.commit(botId, "kb(" + botId + "): move " + sourceId + " -> " + targetId);
    this.invalidateMaintenance(botId);
    const docs = await this.readAll(botId);
    return {
      id: targetId,
      type: root === "_archive" ? "_archive" : DIR_TYPE[root]!,
      path: targetId.split("/").slice(1).join("/"),
      docCount: docs.filter((doc) => doc.id.startsWith(targetId + "/")).length,
    };
  }

  async createFolder(botId: string, folderId: string): Promise<KnowledgeFolderView> {
    await this.initIfMissing(botId);
    const id = folderId.trim().replace(/\/+$/g, "");
    this.assertFolderId(id);
    const dir = path.join(this.dir(botId), id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await writeFile(path.join(dir, FOLDER_MARKER), "# 目录占位，由知识库维护\n", { mode: 0o600 });
    await this.rebuildIndex(botId);
    await this.commit(botId, "kb(" + botId + "): mkdir " + id);
    this.invalidateMaintenance(botId);
    const root = id.split("/")[0]!;
    return {
      id,
      type: root === "_archive" ? "_archive" : DIR_TYPE[root]!,
      path: id.split("/").slice(1).join("/"),
      docCount: 0,
    };
  }

  async deleteFolder(botId: string, folderId: string): Promise<boolean> {
    await this.initIfMissing(botId);
    const id = folderId.trim().replace(/\/+$/g, "");
    this.assertFolderId(id);
    const dir = path.join(this.dir(botId), id);
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return false;
    }
    if (entries.some((entry) => entry.isDirectory() || (entry.isFile() && entry.name.endsWith(".md")))) {
      throw new KnowledgeError("NOT_EMPTY", "folder is not empty");
    }
    await rm(path.join(dir, FOLDER_MARKER), { force: true });
    await rmdir(dir);
    await this.rebuildIndex(botId);
    await this.commit(botId, "kb(" + botId + "): rmdir " + id);
    this.invalidateMaintenance(botId);
    return true;
  }

  /** 定期整理的候选：重复主题、长期未更新、过短碎片。只生成建议，不改正文。 */
  async maintenance(botId: string): Promise<KnowledgeSuggestionView[]> {
    await this.initIfMissing(botId);
    const cached = this.maintenanceCache.get(botId);
    if (cached && Date.now() - cached.at < MAINTENANCE_TTL) return cached.suggestions;
    const docs = (await this.readAll(botId)).filter((doc) => doc.status !== "archived");
    const suggestions: KnowledgeSuggestionView[] = [];
    const termsOf = (doc: KnowledgeDocView): string[] =>
      tokenize(doc.title + " " + doc.tags.join(" ") + " " + doc.body.slice(0, 500));
    const terms = new Map(docs.map((doc) => [doc.id, termsOf(doc)]));

    let duplicates = 0;
    const duplicated = new Set<string>();
    for (let i = 0; i < docs.length && duplicates < 8; i += 1) {
      for (let j = i + 1; j < docs.length && duplicates < 8; j += 1) {
        const a = docs[i]!;
        const b = docs[j]!;
        if (a.type !== b.type || a.lockedByUser || b.lockedByUser) continue;
        const left = terms.get(a.id) ?? [];
        const right = terms.get(b.id) ?? [];
        if (left.length < 3 || right.length < 3) continue;
        if (similarity(left, right) < 0.5) continue;
        suggestions.push({
          id: "duplicate-" + stableId([a.id, b.id]),
          kind: "duplicate",
          title: "可能重复：" + a.title,
          reason: "与「" + b.title + "」主题高度重叠",
          docIds: [a.id, b.id],
        });
        duplicates += 1;
        duplicated.add(a.id);
        duplicated.add(b.id);
      }
    }

    const staleBefore = Date.now() - STALE_DAYS * 86_400_000;
    for (const doc of docs) {
      if (duplicated.has(doc.id)) continue;
      if (doc.status !== "active" || doc.confidence === "high") continue;
      if (Date.parse(doc.updatedAt) > staleBefore) continue;
      suggestions.push({
        id: "stale-" + stableId([doc.id]),
        kind: "stale",
        title: "长期未更新：" + doc.title,
        reason: "超过 " + STALE_DAYS + " 天未更新且置信度不是高，建议复核或归档",
        docIds: [doc.id],
      });
    }
    for (const doc of docs) {
      if (duplicated.has(doc.id)) continue;
      if (doc.status !== "active" || doc.body.length >= FRAGMENT_CHARS) continue;
      suggestions.push({
        id: "fragment-" + stableId([doc.id]),
        kind: "fragment",
        title: "碎片知识：" + doc.title,
        reason: "正文不足 " + FRAGMENT_CHARS + " 字，建议合并进更完整的文档",
        docIds: [doc.id],
      });
    }
    const priority: Record<KnowledgeSuggestionView["kind"], number> = {
      duplicate: 0,
      fragment: 1,
      stale: 2,
    };
    const result = suggestions
      .sort((a, b) => priority[a.kind] - priority[b.kind] || a.title.localeCompare(b.title, "zh-CN"))
      .slice(0, 20);
    this.maintenanceCache.set(botId, { at: Date.now(), suggestions: result });
    return result;
  }

  /**
   * 定期整理：归档「bot 自动产出、始终未转正、长期未更新」的草稿。
   * 条件刻意保守，避免误伤有价值内容：
   *  - 必须有 auto 标签（用户手写文档永不自动归档）
   *  - 必须仍是 draft（一旦被召回验证成功转为 active 就不再动）
   *  - 未被用户编辑或锁定
   *  - 距上次更新超过 days 天
   * 归档是软删除（移到 _archive），Git 提交历史完整保留，可随时 restore。
   * 返回本次归档的文档 id，由调用方记录日志。
   */
  async autoArchiveStaleDrafts(
    botId: string,
    options: { days?: number; max?: number } = {},
  ): Promise<string[]> {
    await this.initIfMissing(botId);
    const days = Math.max(0, options.days ?? AUTO_ARCHIVE_DAYS);
    const max = Math.max(1, options.max ?? AUTO_ARCHIVE_MAX);
    const cutoff = Date.now() - days * 86_400_000;
    const candidates = (await this.readAll(botId))
      .filter(
        (doc) =>
          doc.status === "draft" &&
          doc.tags.includes("auto") &&
          !doc.lockedByUser &&
          !doc.userEdited &&
          // +1s 容差：days=0 时刚写入的文档也算过期（便于测试与立即清理），
          // 生产默认 60 天下这 1 秒可忽略。
          Date.parse(doc.updatedAt) < cutoff + 1000,
      )
      .sort((a, b) => Date.parse(a.updatedAt) - Date.parse(b.updatedAt))
      .slice(0, max);
    const stillStale = (doc: KnowledgeDocView | null): boolean =>
      !!doc &&
      doc.status === "draft" &&
      doc.tags.includes("auto") &&
      !doc.lockedByUser &&
      !doc.userEdited &&
      Date.parse(doc.updatedAt) < cutoff + 1000;
    const archived: string[] = [];
    for (const candidate of candidates) {
      // 候选筛选与归档之间用户可能刚好转正或编辑文档；重读并复核，避免误归档。
      if (!stillStale(await this.read(botId, candidate.id))) continue;
      if (await this.archive(botId, candidate.id)) archived.push(candidate.id);
    }
    if (archived.length) this.invalidateMaintenance(botId);
    return archived;
  }

  /** 采纳建议：合并只生成草稿并归档原文；归档/删除按用户选择执行。 */
  async applySuggestion(
    botId: string,
    suggestionId: string,
    action: "merge" | "archive" | "delete",
  ): Promise<{ docId?: string; affected: number }> {
    const suggestion = (await this.maintenance(botId)).find((item) => item.id === suggestionId);
    if (!suggestion) throw new KnowledgeError("NOT_FOUND", "suggestion not found");
    const docs = (
      await Promise.all(suggestion.docIds.map((id) => this.read(botId, id)))
    ).filter((doc): doc is KnowledgeDocView => doc !== null);
    if (docs.length === 0) throw new KnowledgeError("NOT_FOUND", "knowledge document not found");
    if (action === "merge") {
      const primary = docs[0]!;
      const title = "整合：" + primary.title.replace(/^整合：/, "");
      const body = [
        "# " + title,
        "",
        "> 由整理建议自动生成的草稿，请人工校对后设为生效。",
        "",
        ...docs.flatMap((doc) => ["## " + doc.title, "", doc.body, ""]),
      ].join("\n");
      const merged = await this.write(botId, {
        title,
        type: primary.type,
        tags: [...new Set(docs.flatMap((doc) => doc.tags))].slice(0, 20),
        body,
        mode: "create",
        actor: "user",
        status: "draft",
        confidence: "medium",
      });
      let affected = 0;
      for (const doc of docs) {
        if (await this.archive(botId, doc.id)) affected += 1;
      }
      return { docId: merged.id, affected };
    }
    let affected = 0;
    for (const doc of docs) {
      const done = action === "delete" ? await this.delete(botId, doc.id) : await this.archive(botId, doc.id);
      if (done) affected += 1;
    }
    this.invalidateMaintenance(botId);
    return { affected };
  }

  private embeddingFile(botId: string): string {
    return path.join(this.dir(botId), ".hl-embeddings", "cache.json");
  }

  private async readEmbeddingCache(botId: string): Promise<EmbeddingCache> {
    try {
      const parsed = JSON.parse(await readFile(this.embeddingFile(botId), "utf8")) as EmbeddingCache;
      if (parsed?.version === 1 && typeof parsed.model === "string" && parsed.docs) return parsed;
    } catch {
      // 首次检索或缓存损坏：重建
    }
    return { version: 1, model: this.embedding?.model ?? EMBEDDING_MODEL, docs: {} };
  }

  private async writeEmbeddingCache(botId: string, cache: EmbeddingCache): Promise<void> {
    const file = this.embeddingFile(botId);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, JSON.stringify(cache), { mode: 0o600 });
  }

  private async embed(texts: string[]): Promise<number[][]> {
    const config = this.embedding;
    if (!config || texts.length === 0) return [];
    const base = config.baseUrl.replace(/\/+$/, "");
    const response = await fetch(base + "/embeddings", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + config.apiKey,
      },
      body: JSON.stringify({ model: config.model ?? EMBEDDING_MODEL, input: texts }),
      signal: AbortSignal.timeout(config.timeoutMs ?? 20_000),
    });
    if (!response.ok) throw new Error("embeddings returned " + response.status);
    const body = (await response.json()) as { data?: Array<{ embedding?: number[] }> };
    const vectors = (body.data ?? []).map((entry) => entry.embedding ?? []);
    if (vectors.length !== texts.length || vectors.some((vector) => vector.length === 0)) {
      throw new Error("embeddings returned an unexpected number of vectors");
    }
    return vectors;
  }

  private chunkDoc(doc: KnowledgeDocView): string[] {
    const source = `${doc.title}\n${doc.tags.join(" ")}\n${doc.body}`;
    const chunks: string[] = [];
    let current = "";
    for (const raw of source.split(/\n\s*\n/)) {
      const piece = raw.trim();
      if (!piece) continue;
      for (const segment of piece.length > CHUNK_CHARS
        ? piece.match(new RegExp(`[\\s\\S]{1,${CHUNK_CHARS}}`, "g")) ?? []
        : [piece]) {
        if (current && current.length + segment.length > CHUNK_CHARS) {
          chunks.push(current);
          current = segment;
        } else {
          current = current ? current + "\n\n" + segment : segment;
        }
      }
    }
    if (current) chunks.push(current);
    return chunks;
  }

  private docHash(doc: KnowledgeDocView): string {
    return createHash("sha256")
      .update(JSON.stringify({ title: doc.title, tags: doc.tags, body: doc.body }))
      .digest("hex");
  }

  /** 文档分块向量落盘；查询向量短 TTL 缓存，避免每次搜索都请求 embedding API */
  private async semanticScores(
    botId: string,
    docs: KnowledgeDocView[],
    query: string,
  ): Promise<Map<string, number>> {
    const model = this.embedding?.model ?? EMBEDDING_MODEL;
    const cache = await this.readEmbeddingCache(botId);
    if (cache.model !== model) cache.docs = {};
    cache.model = model;

    const pending: Array<{
      id: string;
      hash: string;
      chunks: Array<{ text: string; embedding?: number[] }>;
    }> = [];
    for (const doc of docs) {
      const hash = this.docHash(doc);
      const cached = cache.docs[doc.id];
      if (cached?.hash === hash && cached.chunks.length > 0) continue;
      pending.push({
        id: doc.id,
        hash,
        chunks: this.chunkDoc(doc).map((text) => ({ text })),
      });
    }
    if (pending.length > 0) {
      const flat = pending.flatMap((entry) => entry.chunks);
      for (let i = 0; i < flat.length; i += EMBEDDING_BATCH) {
        const vectors = await this.embed(flat.slice(i, i + EMBEDDING_BATCH).map((c) => c.text));
        flat.slice(i, i + EMBEDDING_BATCH).forEach((chunk, index) => {
          chunk.embedding = vectors[index];
        });
      }
      for (const entry of pending) {
        if (entry.chunks.some((chunk) => !chunk.embedding)) continue;
        cache.docs[entry.id] = {
          hash: entry.hash,
          chunks: entry.chunks.map((chunk) => ({
            text: chunk.text,
            embedding: chunk.embedding!,
          })),
        };
      }
      await this.writeEmbeddingCache(botId, cache);
    }

    const cachedQuery = this.queryEmbeddings.get(query);
    let queryVector = cachedQuery && Date.now() - cachedQuery.at < EMBEDDING_QUERY_TTL
      ? cachedQuery.vector
      : null;
    if (!queryVector) {
      queryVector = (await this.embed([query]))[0] ?? [];
      this.queryEmbeddings.set(query, { at: Date.now(), vector: queryVector });
    }
    const scores = new Map<string, number>();
    for (const doc of docs) {
      const entry = cache.docs[doc.id];
      if (!entry) continue;
      let best = 0;
      for (const chunk of entry.chunks) {
        best = Math.max(best, cosine(queryVector, chunk.embedding));
      }
      scores.set(doc.id, best);
    }
    return scores;
  }

  async search(
    botId: string,
    query: string,
    options: { type?: KnowledgeType; tags?: string[]; limit?: number } = {},
  ): Promise<KnowledgeSearchResultView[]> {
    await this.initIfMissing(botId);
    const docs = (await this.readAll(botId)).filter((doc) => doc.status !== "archived");
    const terms = tokenize(query);
    let semantic = new Map<string, number>();
    if (this.embedding && docs.length > 0) {
      try {
        semantic = await this.semanticScores(botId, docs, query);
      } catch {
        // embedding 服务不可用时回落到关键词检索
      }
    }
    const results: KnowledgeSearchResultView[] = [];
    for (const doc of docs) {
      if (options.type && doc.type !== options.type) continue;
      if (options.tags?.length && !options.tags.every((tag) => doc.tags.includes(tag))) continue;
      let score = Math.round((semantic.get(doc.id) ?? 0) * 120) / 10;
      const haystack = doc.title + " " + doc.tags.join(" ") + " " + doc.body;
      for (const term of terms) {
        if (doc.id.toLowerCase().includes(term)) score += 8;
        if (doc.title.toLowerCase().includes(term)) score += 6;
        if (doc.tags.some((tag) => tag.toLowerCase().includes(term))) score += 4;
        // 正文命中此前仅 2 分，低于召回门槛 5，导致「换个说法描述同一个坑」召不回来。
        // 提到 4 分，使正文里出现工具名/错误码这类关键词时也能被自动召回。
        if (haystack.toLowerCase().includes(term)) score += 4;
      }
      if (doc.status === "active") score += 1;
      if (doc.confidence === "high") score += 1;
      if (score === 0 && (semantic.get(doc.id) ?? 0) === 0) continue;
      results.push({
        id: doc.id,
        title: doc.title,
        type: doc.type,
        tags: doc.tags,
        status: doc.status,
        score,
        snippet: snippet(doc.body, terms[0] ?? ""),
      });
    }
    return results.sort((a, b) => b.score - a.score).slice(0, options.limit ?? 10);
  }

  async commits(botId: string, id?: string): Promise<KnowledgeCommitView[]> {
    await this.initIfMissing(botId);
    const args = [
      "log",
      "--max-count=50",
      "--pretty=format:%H%x1f%ad%x1f%s",
      "--date=iso-strict",
    ];
    if (id) args.push("--", this.relativePath(id));
    try {
      const out = await this.git(botId, args);
      return out
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [hash, date, subject] = line.split("\x1f");
          return { hash: hash ?? "", date: date ?? "", subject: subject ?? "" };
        });
    } catch {
      return [];
    }
  }

  async diff(botId: string, hash: string): Promise<string> {
    if (!/^[0-9a-f]{7,40}$/i.test(hash)) throw new KnowledgeError("INVALID_HASH", "invalid commit hash");
    await this.initIfMissing(botId);
    return (await this.git(botId, ["show", "--stat", "--patch", hash, "--"])).slice(0, 32_000);
  }

  async export(botId: string, format: "md" | "zip" | "json", docId?: string): Promise<KnowledgeExport> {
    await this.initIfMissing(botId);
    const view = await this.view(botId);
    if (format === "md") {
      if (!docId) throw new KnowledgeError("INVALID_INPUT", "doc is required for markdown export");
      const doc = await this.read(botId, docId);
      if (!doc) throw new KnowledgeError("NOT_FOUND", "knowledge document not found");
      assertNoSecret(doc.body, "knowledge export");
      return {
        filename: docId.split("/")[1] + ".md",
        contentType: "text/markdown; charset=utf-8",
        data: Buffer.from(serializeKnowledgeMarkdown(doc), "utf8"),
      };
    }
    const docs = view.docs;
    if (docs.some((doc) => containsSecret(doc.body))) {
      throw new KnowledgeError("SECRET_DETECTED", "knowledge contains secrets; fix before export");
    }
    if (format === "json") {
      const manifest = JSON.stringify(
        { version: 1, exportedAt: new Date().toISOString(), botId, ...view },
        null,
        2,
      );
      const entries = [
        { name: "manifest.json", data: Buffer.from(manifest, "utf8") },
        ...docs.map((doc) => ({
          name: doc.id + ".md",
          data: Buffer.from(serializeKnowledgeMarkdown(doc), "utf8"),
        })),
      ];
      return {
        filename: "knowledge-" + botId + "-json.zip",
        contentType: "application/zip",
        data: createZip(entries),
      };
    }
    const entries = view.docs.map((doc) => ({
      name: doc.id + ".md",
      data: Buffer.from(serializeKnowledgeMarkdown(doc), "utf8"),
    }));
    entries.push({ name: "INDEX.md", data: Buffer.from(view.index, "utf8") });
    return {
      filename: "knowledge-" + botId + ".zip",
      contentType: "application/zip",
      data: createZip(entries),
    };
  }

  async exportAll(format: "zip" | "json", botIds: string[]): Promise<KnowledgeExport> {
    const entries: Array<{ name: string; data: Buffer }> = [];
    const manifest: Record<string, unknown> = {};
    for (const botId of botIds) {
      const view = await this.view(botId);
      if (view.docs.some((doc) => containsSecret(doc.body))) {
        throw new KnowledgeError("SECRET_DETECTED", "knowledge contains secrets; fix before export");
      }
      manifest[botId] = view.summary;
      for (const doc of view.docs) {
        entries.push({
          name: botId + "/knowledge/" + doc.id + ".md",
          data: Buffer.from(serializeKnowledgeMarkdown(doc), "utf8"),
        });
      }
      entries.push({
        name: botId + "/knowledge/INDEX.md",
        data: Buffer.from(view.index, "utf8"),
      });
    }
    entries.unshift({
      name: "manifest.json",
      data: Buffer.from(
        JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), bots: manifest }, null, 2),
        "utf8",
      ),
    });
    return {
      filename: "knowledge-all-" + (format === "json" ? "json-" : "") + "bundle.zip",
      contentType: "application/zip",
      data: createZip(entries),
    };
  }
}

function slugify(title: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return ascii || "doc-" + Date.now().toString(36);
}

function tokenize(query: string): string[] {
  const text = query.trim().toLowerCase();
  if (!text) return [];
  const terms = new Set<string>();
  for (const word of text.split(/[^a-z0-9\u4e00-\u9fff]+/).filter(Boolean)) {
    if (/^[a-z0-9]+$/.test(word)) {
      if (word.length >= 2) terms.add(word);
    } else {
      for (let i = 0; i + 1 < word.length; i += 1) terms.add(word.slice(i, i + 2));
      if (word.length === 1) terms.add(word);
    }
  }
  return [...terms];
}

function similarity(left: string[], right: string[]): number {
  const a = new Set(left);
  const b = new Set(right);
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const term of a) if (b.has(term)) shared += 1;
  return shared / new Set([...a, ...b]).size;
}

function stableId(parts: string[]): string {
  return parts.join("|").replace(/[^a-z0-9]/gi, "").slice(0, 80) || "none";
}

function cosine(left: number[], right: number[]): number {
  const size = Math.min(left.length, right.length);
  let dot = 0;
  let a = 0;
  let b = 0;
  for (let i = 0; i < size; i += 1) {
    dot += left[i]! * right[i]!;
    a += left[i]! * left[i]!;
    b += right[i]! * right[i]!;
  }
  if (a === 0 || b === 0) return 0;
  return dot / (Math.sqrt(a) * Math.sqrt(b));
}

function snippet(body: string, term: string): string {
  if (!term) return body.slice(0, 160);
  const index = body.toLowerCase().indexOf(term.toLowerCase());
  if (index < 0) return body.slice(0, 160);
  const start = Math.max(0, index - 60);
  return (start > 0 ? "…" : "") + body.slice(start, start + 160).replace(/\s+/g, " ");
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(data: Buffer): number {
  let c = 0xffffffff;
  for (const byte of data) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/** 最小 ZIP 写入器（STORE，不压缩），避免为导出引入第三方依赖。 */
function createZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, entry.data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(entry.data.length, 20);
    central.writeUInt32LE(entry.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + entry.data.length;
  }
  const centralSize = centrals.reduce((sum, chunk) => sum + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...centrals, end]);
}
