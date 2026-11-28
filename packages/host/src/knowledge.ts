import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, readdir, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type {
  KnowledgeCommitView,
  KnowledgeConfidence,
  KnowledgeDocView,
  KnowledgeSearchResultView,
  KnowledgeStatus,
  KnowledgeSummaryView,
  KnowledgeType,
  KnowledgeView,
} from "@hl/protocol";
import { assertNoSecret, containsSecret, SecretDetectedError } from "./secrets.ts";

const exec = promisify(execFile);
const SAFE_BOT = /^[A-Za-z0-9._:-]+$/;
const MAX_DOC_CHARS = 64 * 1024;
const MAX_DOCS = 500;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const SLUG = /^[a-z0-9][a-z0-9._-]{0,79}$/;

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

  constructor(registryRoot: string) {
    this.registryRoot = registryRoot;
  }

  dir(botId: string): string {
    assertBot(botId);
    return path.join(this.registryRoot, botId, "knowledge");
  }

  private async git(botId: string, args: string[]): Promise<string> {
    const result = await exec("git", ["-C", this.dir(botId), ...args], {
      timeout: 10_000,
      maxBuffer: 8 * 1024 * 1024,
    });
    return result.stdout;
  }

  private relativePath(id: string): string {
    return id + ".md";
  }

  private assertId(id: string): void {
    const parts = id.split("/");
    if (parts.length !== 2) throw new KnowledgeError("INVALID_ID", "invalid knowledge id");
    const [dir, slug] = parts;
    if ((dir !== "_archive" && !(dir in DIR_TYPE)) || !SLUG.test(slug ?? "")) {
      throw new KnowledgeError("INVALID_ID", "invalid knowledge id");
    }
  }

  private file(botId: string, id: string): string {
    this.assertId(id);
    return path.join(this.dir(botId), this.relativePath(id));
  }

  private async initIfMissing(botId: string): Promise<void> {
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
    try {
      await this.git(botId, ["rev-parse", "--is-inside-work-tree"]);
      return;
    } catch {
      await exec("git", ["init", "--quiet"], { cwd: dir, timeout: 10_000 });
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
  }

  async ensure(botId: string): Promise<void> {
    await this.initIfMissing(botId);
  }

  private async commit(botId: string, message: string): Promise<void> {
    const previous = this.inFlight.get(botId) ?? Promise.resolve();
    const task = previous
      .then(async () => {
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
    for (const type of TYPES) {
      const items = docs.filter((doc) => doc.type === type && doc.status !== "archived");
      lines.push("## " + TYPE_DIR[type] + " (" + items.length + ")", "");
      for (const doc of items.sort((a, b) => a.title.localeCompare(b.title, "zh-CN"))) {
        lines.push("- [" + doc.title + "](" + doc.id + ".md) — " + doc.tags.join(" / "));
      }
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
    for (const folder of [...Object.values(TYPE_DIR), "_archive"]) {
      const dir = path.join(this.dir(botId), folder);
      let names: string[];
      try {
        names = (await readdir(dir)).filter((name) => name.endsWith(".md"));
      } catch {
        continue;
      }
      for (const name of names) {
        const id = folder + "/" + name.slice(0, -3);
        try {
          const raw = await readFile(path.join(dir, name), "utf8");
          docs.push(parseKnowledgeMarkdown(raw, id));
        } catch {
          // 跳过损坏文档，不让整个知识库不可用
        }
      }
    }
    return docs.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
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
    return { summary, docs, index };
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
    if (input.body.length > MAX_DOC_CHARS) {
      throw new KnowledgeError("TOO_LARGE", "knowledge body exceeds 64 KB");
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
    if (existing && (await this.totalDocs(botId)) >= MAX_DOCS) {
      throw new KnowledgeError("TOO_MANY", "knowledge document limit reached");
    }

    const now = new Date().toISOString();
    let doc: KnowledgeDocView;
    if (existing && input.mode === "append") {
      const note = "\n\n## 更新记录\n\n- " + now + "（" + input.actor + "）" + input.body.trim() + "\n";
      doc = {
        ...existing,
        body: existing.body.trimEnd() + note,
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
        body: input.body.trim(),
      };
    }

    const file = this.file(botId, id);
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = path.join(path.dirname(file), "." + path.basename(file) + "." + randomUUID() + ".tmp");
    await writeFile(temp, serializeKnowledgeMarkdown(doc), { mode: 0o600 });
    await rename(temp, file);
    await this.rebuildIndex(botId);
    const verb = input.mode === "append" ? "append" : existing ? "user edit" : "add";
    await this.commit(botId, "kb(" + botId + "): " + verb + " " + id);
    return doc;
  }

  private async totalDocs(botId: string): Promise<number> {
    return (await this.readAll(botId)).length;
  }

  async archive(botId: string, id: string): Promise<boolean> {
    return this.move(botId, id, "_archive", "archived", "archive");
  }

  async restore(botId: string, id: string): Promise<boolean> {
    const doc = await this.read(botId, id);
    if (!doc) return false;
    return this.move(botId, id, TYPE_DIR[doc.type], "active", "restore");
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
    const targetId = targetDir + "/" + id.split("/")[1];
    const from = this.file(botId, id);
    const to = this.file(botId, targetId);
    if (from === to) return false;
    await mkdir(path.dirname(to), { recursive: true, mode: 0o700 });
    await rename(from, to);
    await writeFile(to, serializeKnowledgeMarkdown({ ...doc, id: targetId, status, updatedAt: new Date().toISOString() }), {
      mode: 0o600,
    });
    await this.rebuildIndex(botId);
    await this.commit(botId, "kb(" + botId + "): " + verb + " " + id);
    return true;
  }

  async search(
    botId: string,
    query: string,
    options: { type?: KnowledgeType; tags?: string[]; limit?: number } = {},
  ): Promise<KnowledgeSearchResultView[]> {
    await this.initIfMissing(botId);
    const docs = (await this.readAll(botId)).filter((doc) => doc.status !== "archived");
    const terms = tokenize(query);
    const results: KnowledgeSearchResultView[] = [];
    for (const doc of docs) {
      if (options.type && doc.type !== options.type) continue;
      if (options.tags?.length && !options.tags.every((tag) => doc.tags.includes(tag))) continue;
      let score = 0;
      const haystack = doc.title + " " + doc.tags.join(" ") + " " + doc.body;
      for (const term of terms) {
        if (doc.id.toLowerCase().includes(term)) score += 8;
        if (doc.title.toLowerCase().includes(term)) score += 6;
        if (doc.tags.some((tag) => tag.toLowerCase().includes(term))) score += 4;
        if (haystack.toLowerCase().includes(term)) score += 2;
      }
      if (doc.status === "active") score += 1;
      if (doc.confidence === "high") score += 1;
      if (score === 0) continue;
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
