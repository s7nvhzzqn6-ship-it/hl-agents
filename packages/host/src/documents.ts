/**
 * 个人文档工作区：<dataDir>/documents 下保存文档文件，documents.json 保存元数据与版本。
 * 支持文本/Markdown/CSV/JSON 直接保存，DOCX/XLSX 由轻量 OOXML 生成器创建；
 * 读取预览复用已有 extractWorkspaceText。
 */
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { atomicWriteJson, loadJsonState } from "@hl/harness";
import { HttpError } from "@hl/contracts";
import { extractWorkspaceText } from "@hl/domain-bots";
import { createDocx, createXlsx } from "./document-formats.ts";

export interface DocumentVersionView {
  id: string;
  name: string;
  size: number;
  createdAt: number;
}

export interface DocumentView {
  id: string;
  name: string;
  title: string;
  mime: string;
  size: number;
  tags: string[];
  createdAt: number;
  updatedAt: number;
  versions: DocumentVersionView[];
}

interface DocumentState {
  documents: DocumentRecord[];
}

interface DocumentRecord extends DocumentView {}

const MIME_BY_EXT: Record<string, string> = {
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pdf": "application/pdf",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

function mimeFor(name: string): string {
  return MIME_BY_EXT[path.extname(name).toLowerCase()] ?? "application/octet-stream";
}

function safeName(raw: string): string {
  const base = path.basename(raw.trim()).replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 120);
  if (!base || base === "." || base === "..") throw new HttpError(422, "INVALID_NAME", "文档名称无效");
  return base;
}

export class DocumentStore {
  private readonly root: string;
  private readonly versionsRoot: string;
  private readonly file: string;
  private state: DocumentState = { documents: [] };
  private chain: Promise<void> = Promise.resolve();
  private loaded = false;

  constructor(dataDir: string) {
    this.root = path.join(dataDir, "documents");
    this.versionsRoot = path.join(this.root, ".versions");
    this.file = path.join(dataDir, "documents.json");
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    const loaded = await loadJsonState<Partial<DocumentState>>(
      this.file,
      (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<DocumentState>) : null),
    );
    this.state = {
      documents: Array.isArray(loaded.data?.documents) ? loaded.data!.documents : [],
    };
    this.loaded = true;
  }

  private persist(): Promise<void> {
    const snapshot = JSON.parse(JSON.stringify(this.state)) as DocumentState;
    const run = this.chain.then(async () => {
      await mkdir(path.dirname(this.file), { recursive: true, mode: 0o700 });
      await atomicWriteJson(this.file, snapshot);
    });
    this.chain = run.catch(() => undefined);
    return run;
  }

  private filePath(id: string): string {
    const record = this.state.documents.find((entry) => entry.id === id);
    if (!record) throw new HttpError(404, "DOCUMENT_NOT_FOUND", "文档不存在");
    return path.join(this.root, `${record.id}-${record.name}`);
  }

  private record(id: string): DocumentRecord {
    const record = this.state.documents.find((entry) => entry.id === id);
    if (!record) throw new HttpError(404, "DOCUMENT_NOT_FOUND", "文档不存在");
    return record;
  }

  private view(record: DocumentRecord): DocumentView {
    return JSON.parse(JSON.stringify(record)) as DocumentView;
  }

  async list(query = ""): Promise<DocumentView[]> {
    await this.load();
    const needle = query.trim().toLowerCase();
    return this.state.documents
      .filter((doc) => !needle || `${doc.name} ${doc.title} ${doc.tags.join(" ")}`.toLowerCase().includes(needle))
      .slice()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((doc) => this.view(doc));
  }

  get(id: string): Promise<DocumentView | null> {
    return this.load().then(() => {
      const record = this.state.documents.find((entry) => entry.id === id);
      return record ? this.view(record) : null;
    });
  }

  async save(input: {
    name: string;
    title?: string;
    tags?: string[];
    mime?: string;
    contentBase64?: string;
    text?: string;
    format?: "docx" | "xlsx" | "md" | "txt" | "csv" | "json";
    rows?: string[][];
  }): Promise<DocumentView> {
    await this.load();
    let name = safeName(input.name);
    const format = input.format;
    if (format && !path.extname(name)) name += "." + format;
    const tags = (input.tags ?? [])
      .filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0)
      .map((tag) => tag.trim().slice(0, 32))
      .slice(0, 12);
    let bytes: Buffer;
    if (format === "docx") {
      bytes = createDocx(input.text ?? "");
    } else if (format === "xlsx") {
      bytes = createXlsx(input.rows ?? (input.text ?? "").split(/\r?\n/).map((line) => line.split(",")));
    } else if (typeof input.contentBase64 === "string" && input.contentBase64.trim()) {
      bytes = Buffer.from(input.contentBase64.replace(/\s+/g, ""), "base64");
    } else if (typeof input.text === "string") {
      bytes = Buffer.from(input.text, "utf8");
    } else {
      throw new HttpError(422, "EMPTY_CONTENT", "需要 contentBase64、text 或 format");
    }
    if (bytes.length > 20 * 1024 * 1024) throw new HttpError(413, "DOCUMENT_TOO_LARGE", "文档超过 20MB 上限");
    const id = "doc-" + randomUUID();
    const now = Date.now();
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const record: DocumentRecord = {
      id,
      name,
      title: (input.title?.trim() || name).slice(0, 160),
      mime: input.mime?.trim() || mimeFor(name),
      size: bytes.length,
      tags,
      createdAt: now,
      updatedAt: now,
      versions: [],
    };
    await writeFile(path.join(this.root, `${id}-${name}`), bytes, { mode: 0o600 });
    this.state.documents.push(record);
    await this.persist();
    return this.view(record);
  }

  async update(
    id: string,
    input: {
      text?: string;
      contentBase64?: string;
      title?: string;
      tags?: string[];
      name?: string;
    },
  ): Promise<DocumentView> {
    await this.load();
    const record = this.record(id);
    const currentFile = this.filePath(id);
    let bytes: Buffer | null = null;
    if (typeof input.contentBase64 === "string" && input.contentBase64.trim()) {
      bytes = Buffer.from(input.contentBase64.replace(/\s+/g, ""), "base64");
    } else if (typeof input.text === "string") {
      bytes = Buffer.from(input.text, "utf8");
    }
    if (bytes) {
      if (bytes.length > 20 * 1024 * 1024) throw new HttpError(413, "DOCUMENT_TOO_LARGE", "文档超过 20MB 上限");
      const versionDir = path.join(this.versionsRoot, id);
      await mkdir(versionDir, { recursive: true, mode: 0o700 });
      const versionId = `v-${Date.now()}`;
      const versionName = `${versionId}-${record.name}`;
      await copyFile(currentFile, path.join(versionDir, versionName)).catch(() => undefined);
      record.versions.push({ id: versionId, name: versionName, size: record.size, createdAt: Date.now() });
      if (record.versions.length > 10) record.versions.splice(0, record.versions.length - 10);
      await writeFile(currentFile, bytes, { mode: 0o600 });
      record.size = bytes.length;
    }
    if (input.title !== undefined) record.title = input.title.trim().slice(0, 160) || record.name;
    if (typeof input.name === "string" && input.name.trim()) {
      const nextName = safeName(input.name);
      if (nextName !== record.name) {
        const nextFile = path.join(this.root, `${record.id}-${nextName}`);
        await copyFile(currentFile, nextFile);
        await rm(currentFile, { force: true });
        record.name = nextName;
        record.mime = mimeFor(nextName);
      }
    }
    if (Array.isArray(input.tags)) {
      record.tags = input.tags
        .filter((tag): tag is string => typeof tag === "string" && tag.trim().length > 0)
        .map((tag) => tag.trim().slice(0, 32))
        .slice(0, 12);
    }
    record.updatedAt = Date.now();
    await this.persist();
    return this.view(record);
  }

  async readBytes(id: string): Promise<{ document: DocumentView; bytes: Buffer }> {
    await this.load();
    const doc = this.record(id);
    const bytes = await readFile(path.join(this.root, `${doc.id}-${doc.name}`));
    return { document: this.view(doc), bytes };
  }

  async extractText(id: string): Promise<{ document: DocumentView; text: string; truncated: boolean }> {
    const { document, bytes } = await this.readBytes(id);
    const text = extractWorkspaceText(bytes, document.name).slice(0, 50_000);
    return { document, text, truncated: text.length >= 50_000 };
  }

  async versionBytes(id: string, versionId: string): Promise<{ document: DocumentView; version: DocumentVersionView; bytes: Buffer }> {
    await this.load();
    const doc = this.record(id);
    const version = doc.versions.find((entry) => entry.id === versionId);
    if (!version) throw new HttpError(404, "VERSION_NOT_FOUND", "文档版本不存在");
    const bytes = await readFile(path.join(this.versionsRoot, id, version.name));
    return { document: this.view(doc), version, bytes };
  }

  async remove(id: string): Promise<boolean> {
    await this.load();
    const record = this.state.documents.find((entry) => entry.id === id);
    if (!record) return false;
    await rm(path.join(this.root, `${record.id}-${record.name}`), { force: true }).catch(() => undefined);
    await rm(path.join(this.versionsRoot, id), { recursive: true, force: true }).catch(() => undefined);
    this.state.documents = this.state.documents.filter((entry) => entry.id !== id);
    await this.persist();
    return true;
  }

  async statSize(id: string): Promise<number> {
    try {
      return (await stat(this.filePath(id))).size;
    } catch {
      return 0;
    }
  }
}
