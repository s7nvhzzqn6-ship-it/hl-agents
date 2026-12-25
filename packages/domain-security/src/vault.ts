import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { appendFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { renameWithRetry } from "@hl/harness";
import type {
  VaultFieldView,
  VaultItemView,
  VaultKind,
  VaultProposalView,
} from "@hl/contracts";
import { assertNoSecret } from "./secrets.ts";

const SAFE_ID = /^cred-[A-Za-z0-9-]+$/;
const PROPOSAL_ID = /^vp-[A-Za-z0-9-]+$/;
const FIELD_KEY = /^[a-z][a-z0-9_]{0,39}$/;
const HOST_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const MAX_ALLOWED_HOSTS = 20;
const MAX_HOST_LENGTH = 253;
const MAX_TITLE = 200;
const MAX_SECRET = 4_096;
const MAX_PLAIN = 2_000;
const MAX_FIELDS = 20;
const MAX_TAGS = 10;
const MAX_TAG = 32;
const KINDS: VaultKind[] = ["login", "contact", "note", "secret"];

/** 归一化 allowlist：小写、去重、限制数量；非法条目直接拒绝 */
export function normalizeAllowedHosts(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("allowedHosts must be an array");
  if (value.length > MAX_ALLOWED_HOSTS) {
    throw new Error("allowedHosts supports at most " + MAX_ALLOWED_HOSTS + " entries");
  }
  const hosts: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") throw new Error("allowedHosts entries must be strings");
    const host = raw.trim().toLowerCase();
    if (!host || !HOST_PATTERN.test(host) || host.length > MAX_HOST_LENGTH) {
      throw new Error("allowedHosts entry is not a hostname or *.suffix pattern: " + raw);
    }
    if (!hosts.includes(host)) hosts.push(host);
  }
  return hosts;
}

/** 目标主机是否命中 allowlist：精确相等或通配后缀 */
export function hostAllowed(host: string, allowedHosts: readonly string[]): boolean {
  if (allowedHosts.length === 0) return true;
  const target = host.toLowerCase().replace(/^\[|\]$/g, "");
  return allowedHosts.some((pattern) =>
    pattern.startsWith("*.")
      ? target.endsWith(pattern.slice(1)) && target.length > pattern.length
      : target === pattern,
  );
}

/** 加密后的字段；secret=false 的字段直接存明文，便于列表展示与搜索 */
interface VaultFieldFile {
  key: string;
  label: string;
  secret: boolean;
  value?: string;
  iv?: string;
  tag?: string;
  ciphertext?: string;
}

interface VaultItemFile {
  schemaVersion: 2;
  id: string;
  ref: string;
  kind: VaultKind;
  title: string;
  fields: VaultFieldFile[];
  tags?: string[];
  ownerBotId?: string;
  allowedHosts?: string[];
  createdBy: "user" | "bot";
  createdAt: string;
  updatedAt: string;
}

/** v1 单 secret 条目：读取时自动投影成分类型结构 */
interface VaultItemFileV1 {
  schemaVersion: 1;
  id: string;
  ref: string;
  label: string;
  ownerBotId?: string;
  allowedHosts?: string[];
  createdAt: string;
  updatedAt: string;
  iv: string;
  tag: string;
  ciphertext: string;
}

interface VaultProposalFile {
  schemaVersion: 1;
  id: string;
  botId: string;
  conversationId?: string;
  turnId?: string;
  kind: VaultKind;
  title: string;
  fields: VaultFieldFile[];
  tags?: string[];
  allowedHosts?: string[];
  status: "pending" | "accepted" | "rejected";
  createdItemId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface VaultFieldInput {
  key: string;
  label?: string;
  value?: string;
  secret?: boolean;
}

export interface VaultItemInput {
  kind?: VaultKind;
  title?: string;
  label?: string;
  fields?: VaultFieldInput[];
  tags?: unknown;
  ownerBotId?: string;
  allowedHosts?: unknown;
  createdBy?: "user" | "bot";
}

export interface VaultProposalInput {
  botId: string;
  conversationId?: string;
  turnId?: string;
  kind?: VaultKind;
  title: string;
  fields: VaultFieldInput[];
  tags?: unknown;
  allowedHosts?: unknown;
}

const DEFAULT_KIND_FIELDS: Record<VaultKind, Array<{ key: string; label: string; secret: boolean }>> = {
  login: [
    { key: "username", label: "用户名", secret: false },
    { key: "password", label: "密码", secret: true },
  ],
  contact: [
    { key: "phone", label: "电话", secret: true },
    { key: "email", label: "邮箱", secret: true },
    { key: "address", label: "地址", secret: true },
  ],
  note: [{ key: "note", label: "内容", secret: true }],
  secret: [{ key: "secret", label: "密钥", secret: true }],
};

function normalizeKind(value: unknown): VaultKind {
  return KINDS.includes(value as VaultKind) ? (value as VaultKind) : "secret";
}

function normalizeTags(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new Error("tags must be an array");
  const tags: string[] = [];
  for (const raw of value) {
    if (typeof raw !== "string") throw new Error("tags entries must be strings");
    const tag = raw.trim().toLowerCase();
    if (!tag) continue;
    if (tag.length > MAX_TAG) throw new Error("tag is too long");
    if (!tags.includes(tag)) tags.push(tag);
  }
  if (tags.length > MAX_TAGS) throw new Error("tags supports at most " + MAX_TAGS + " entries");
  return tags;
}

/**
 * 凭证保险库：敏感字段用 AES-256-GCM 加密落盘，API 只返回字段引用与元数据。
 * 明文只在用户显式「显示」或工具执行边界内解析，且都会写审计日志。
 */
export class CredentialVault {
  private readonly root: string;

  constructor(dataDir: string) {
    this.root = path.join(dataDir, "vault");
  }

  /** 兼容旧调用：单 secret 条目 */
  async put(input: {
    label: string;
    secret: string;
    ownerBotId?: string;
    allowedHosts?: string[];
  }): Promise<VaultItemView> {
    return this.create({
      kind: "secret",
      title: input.label,
      fields: [{ key: "secret", label: "密钥", secret: true, value: input.secret }],
      ownerBotId: input.ownerBotId,
      allowedHosts: input.allowedHosts,
      createdBy: "user",
    });
  }

  async create(input: VaultItemInput): Promise<VaultItemView> {
    const key = await this.key();
    const item = await this.buildItem(input, key);
    await mkdir(this.itemsDir(), { recursive: true, mode: 0o700 });
    await this.writeJson(this.file(item.id), item);
    await this.audit({
      action: "create",
      itemId: item.id,
      kind: item.kind,
      title: item.title,
      fields: item.fields.map((field) => field.key),
      actor: input.createdBy === "bot" ? "bot" : "user",
    });
    return this.view(item);
  }

  async update(
    refOrId: string,
    input: VaultItemInput & { removeFields?: string[] },
  ): Promise<VaultItemView | null> {
    const existing = await this.readFile(refOrId);
    if (!existing) return null;
    const key = await this.key();
    const next: VaultItemFile = { ...existing };
    if (input.title !== undefined || input.label !== undefined) {
      next.title = this.normalizeTitle(input.title ?? input.label ?? "");
    }
    if (input.kind !== undefined) next.kind = normalizeKind(input.kind);
    if (input.tags !== undefined) next.tags = normalizeTags(input.tags);
    if (input.ownerBotId !== undefined) {
      next.ownerBotId = input.ownerBotId.trim() || undefined;
    }
    if (input.allowedHosts !== undefined) {
      const hosts = normalizeAllowedHosts(input.allowedHosts);
      next.allowedHosts = hosts.length ? hosts : undefined;
    }
    if (input.fields !== undefined) {
      next.fields = await this.mergeFields(existing.fields, input.fields, input.removeFields, key);
    } else if (input.removeFields?.length) {
      next.fields = existing.fields.filter((field) => !input.removeFields!.includes(field.key));
    }
    if (next.fields.length === 0) throw new Error("vault entry needs at least one field");
    next.updatedAt = new Date().toISOString();
    await this.writeJson(this.file(existing.id), next);
    await this.audit({
      action: "update",
      itemId: next.id,
      kind: next.kind,
      title: next.title,
      fields: next.fields.map((field) => field.key),
      actor: input.createdBy === "bot" ? "bot" : "user",
    });
    return this.view(next);
  }

  async list(kind?: VaultKind): Promise<VaultItemView[]> {
    let names: string[];
    try {
      names = (await readdir(this.itemsDir())).filter((name) => name.endsWith(".json"));
    } catch {
      return [];
    }
    const items: VaultItemView[] = [];
    for (const name of names) {
      try {
        const raw = JSON.parse(await readFile(path.join(this.itemsDir(), name), "utf8")) as
          | VaultItemFile
          | VaultItemFileV1;
        const item = this.toV2(raw);
        if (item && (!kind || item.kind === kind)) items.push(this.view(item));
      } catch {
        // 跳过损坏条目
      }
    }
    items.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return items;
  }

  async get(refOrId: string): Promise<VaultItemView | null> {
    const parsed = this.parseRef(refOrId);
    if (!parsed) return null;
    const item = await this.readFile(parsed.id);
    return item ? this.view(item) : null;
  }

  /**
   * 显式读取明文：只给用户界面「显示」用，调用方必须记审计。
   * 返回指定字段；不传则返回全部字段。
   */
  async reveal(refOrId: string, keys?: string[]): Promise<Record<string, string> | null> {
    const parsed = this.parseRef(refOrId);
    if (!parsed) return null;
    const item = await this.readFile(parsed.id);
    if (!item) return null;
    const key = await this.key();
    const wanted = keys?.length ? keys : item.fields.map((field) => field.key);
    const out: Record<string, string> = {};
    for (const field of item.fields) {
      if (!wanted.includes(field.key)) continue;
      const value = this.decrypt(field, key);
      if (value !== null) out[field.key] = value;
    }
    await this.audit({
      action: "reveal",
      itemId: item.id,
      kind: item.kind,
      title: item.title,
      fields: Object.keys(out),
      actor: "user",
    });
    return out;
  }

  /**
   * 仅供宿主工具在执行边界内使用；支持字段级引用 vault://<id>/<key>。
   * 不传字段时返回第一个敏感字段，保持旧行为。
   */
  async resolve(refOrId: string): Promise<string | null> {
    const parsed = this.parseRef(refOrId);
    if (!parsed) return null;
    const item = await this.readFile(parsed.id);
    if (!item) return null;
    const key = await this.key();
    const field = parsed.field
      ? item.fields.find((entry) => entry.key === parsed.field)
      : item.fields.find((entry) => entry.secret) ?? item.fields[0];
    return field ? this.decrypt(field, key) : null;
  }

  /** Bot 被彻底删除时清理其专属凭证条目 */
  async removeByOwnerBotId(botId: string): Promise<number> {
    const items = await this.list();
    let removed = 0;
    for (const item of items) {
      if (item.ownerBotId === botId && (await this.remove(item.ref))) removed += 1;
    }
    return removed;
  }

  async remove(refOrId: string): Promise<boolean> {
    const parsed = this.parseRef(refOrId);
    if (!parsed) return false;
    const item = await this.readFile(parsed.id);
    try {
      await rm(this.file(parsed.id));
    } catch {
      return false;
    }
    await this.audit({
      action: "delete",
      itemId: parsed.id,
      ...(item ? { kind: item.kind, title: item.title } : {}),
      actor: "user",
    });
    return true;
  }

  /** 工具执行边界的取用审计 */
  async recordUse(entry: {
    itemId: string;
    botId: string;
    purpose: string;
    host?: string;
    fields?: string[];
  }): Promise<void> {
    await this.audit({
      action: "use",
      itemId: entry.itemId,
      actor: "bot",
      botId: entry.botId,
      purpose: entry.purpose,
      ...(entry.host ? { host: entry.host } : {}),
      ...(entry.fields?.length ? { fields: entry.fields } : {}),
    });
  }

  // —— 待确认提案 ——

  async propose(input: VaultProposalInput): Promise<VaultProposalView> {
    const key = await this.key();
    const title = this.normalizeTitle(input.title);
    const kind = normalizeKind(input.kind);
    const fields = await this.buildFields(input.fields, key, kind);
    const id = "vp-" + randomUUID();
    const now = new Date().toISOString();
    const proposal: VaultProposalFile = {
      schemaVersion: 1,
      id,
      botId: input.botId,
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.turnId ? { turnId: input.turnId } : {}),
      kind,
      title,
      fields,
      ...(input.tags !== undefined ? { tags: normalizeTags(input.tags) } : {}),
      ...(input.allowedHosts !== undefined
        ? { allowedHosts: normalizeAllowedHosts(input.allowedHosts) }
        : {}),
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };
    await mkdir(this.proposalsDir(), { recursive: true, mode: 0o700 });
    await this.writeJson(this.proposalFile(id), proposal);
    return this.proposalView(proposal);
  }

  async listProposals(status?: "pending" | "accepted" | "rejected"): Promise<VaultProposalView[]> {
    let names: string[];
    try {
      names = (await readdir(this.proposalsDir())).filter((name) => name.endsWith(".json"));
    } catch {
      return [];
    }
    const items: VaultProposalView[] = [];
    for (const name of names) {
      try {
        const proposal = JSON.parse(
          await readFile(path.join(this.proposalsDir(), name), "utf8"),
        ) as VaultProposalFile;
        if (!PROPOSAL_ID.test(proposal.id)) continue;
        if (status && proposal.status !== status) continue;
        items.push(this.proposalView(proposal));
      } catch {
        // 跳过损坏提案
      }
    }
    items.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return items;
  }

  async acceptProposal(
    id: string,
    actor: "user" | "bot" = "user",
  ): Promise<VaultItemView | null> {
    const proposal = await this.readProposal(id);
    if (!proposal || proposal.status !== "pending") return null;
    const now = new Date().toISOString();
    const itemId = "cred-" + randomUUID();
    const item: VaultItemFile = {
      schemaVersion: 2,
      id: itemId,
      ref: "vault://" + itemId,
      kind: proposal.kind,
      title: proposal.title,
      fields: proposal.fields,
      ...(proposal.tags?.length ? { tags: proposal.tags } : {}),
      ...(proposal.allowedHosts?.length ? { allowedHosts: proposal.allowedHosts } : {}),
      createdBy: "bot",
      createdAt: now,
      updatedAt: now,
    };
    await mkdir(this.itemsDir(), { recursive: true, mode: 0o700 });
    await this.writeJson(this.file(itemId), item);
    proposal.status = "accepted";
    proposal.createdItemId = itemId;
    proposal.updatedAt = now;
    await this.writeJson(this.proposalFile(id), proposal);
    await this.audit({
      action: "accept",
      itemId,
      kind: item.kind,
      title: item.title,
      fields: item.fields.map((field) => field.key),
      actor,
      proposalId: id,
    });
    return this.view(item);
  }

  async rejectProposal(id: string): Promise<boolean> {
    const proposal = await this.readProposal(id);
    if (!proposal || proposal.status !== "pending") return false;
    proposal.status = "rejected";
    proposal.updatedAt = new Date().toISOString();
    await this.writeJson(this.proposalFile(id), proposal);
    await this.audit({
      action: "reject",
      proposalId: id,
      kind: proposal.kind,
      title: proposal.title,
      actor: "user",
    });
    return true;
  }

  // —— 内部实现 ——

  private async buildItem(input: VaultItemInput, key: Buffer): Promise<VaultItemFile> {
    const kind = normalizeKind(input.kind);
    const title = this.normalizeTitle(input.title ?? input.label ?? "");
    const tags = normalizeTags(input.tags);
    const fields = await this.buildFields(input.fields, key, kind);
    const allowedHosts = normalizeAllowedHosts(input.allowedHosts);
    const id = "cred-" + randomUUID();
    const now = new Date().toISOString();
    return {
      schemaVersion: 2,
      id,
      ref: "vault://" + id,
      kind,
      title,
      fields,
      ...(tags.length ? { tags } : {}),
      ...(input.ownerBotId?.trim() ? { ownerBotId: input.ownerBotId.trim() } : {}),
      ...(allowedHosts.length ? { allowedHosts } : {}),
      createdBy: input.createdBy === "bot" ? "bot" : "user",
      createdAt: now,
      updatedAt: now,
    };
  }

  private async buildFields(
    input: VaultFieldInput[] | undefined,
    key: Buffer,
    kind: VaultKind,
  ): Promise<VaultFieldFile[]> {
    const source = input ?? [];
    if (source.length === 0) throw new Error("vault entry needs at least one field");
    if (source.length > MAX_FIELDS) {
      throw new Error("vault entry supports at most " + MAX_FIELDS + " fields");
    }
    const defaults = new Map(DEFAULT_KIND_FIELDS[kind].map((field) => [field.key, field]));
    const fields: VaultFieldFile[] = [];
    const seen = new Set<string>();
    for (const raw of source) {
      const field = await this.prepareField(raw, key, defaults.get(raw.key));
      if (seen.has(field.key)) throw new Error("duplicate vault field: " + field.key);
      seen.add(field.key);
      fields.push(field);
    }
    return fields;
  }

  private async prepareField(
    raw: VaultFieldInput,
    key: Buffer,
    preset?: { label: string; secret: boolean },
  ): Promise<VaultFieldFile> {
    const fieldKey = typeof raw.key === "string" ? raw.key.trim().toLowerCase() : "";
    if (!FIELD_KEY.test(fieldKey)) {
      throw new Error("vault field key must match ^[a-z][a-z0-9_]*$ and be 1..40 chars: " + raw.key);
    }
    const label = (raw.label ?? preset?.label ?? fieldKey).trim();
    if (!label || label.length > 40) throw new Error("vault field label must be 1..40 characters");
    if (typeof raw.value !== "string" || raw.value.length === 0) {
      throw new Error("vault field " + fieldKey + " is empty");
    }
    const secret = raw.secret ?? preset?.secret ?? true;
    const limit = secret ? MAX_SECRET : MAX_PLAIN;
    if (raw.value.length > limit) {
      throw new Error("vault field " + fieldKey + " exceeds " + limit + " characters");
    }
    if (secret) {
      const { iv, tag, ciphertext } = this.encrypt(raw.value, key);
      return { key: fieldKey, label, secret: true, iv, tag, ciphertext };
    }
    assertNoSecret(raw.value, "vault field " + fieldKey);
    return { key: fieldKey, label, secret: false, value: raw.value };
  }

  private async mergeFields(
    existing: VaultFieldFile[],
    incoming: VaultFieldInput[],
    removeKeys: string[] | undefined,
    key: Buffer,
  ): Promise<VaultFieldFile[]> {
    if (incoming.length > MAX_FIELDS) {
      throw new Error("vault entry supports at most " + MAX_FIELDS + " fields");
    }
    const removed = new Set(removeKeys ?? []);
    const merged: VaultFieldFile[] = existing.filter((field) => !removed.has(field.key));
    for (const raw of incoming) {
      const index = merged.findIndex((field) => field.key === raw.key);
      const previous = index >= 0 ? merged[index] : undefined;
      if (!raw.value) {
        // 只更新标签、保留原值
        if (previous && typeof raw.label === "string" && raw.label.trim()) {
          previous.label = raw.label.trim().slice(0, 40);
        }
        continue;
      }
      const next = await this.prepareField(raw, key, previous);
      if (index >= 0) merged[index] = next;
      else merged.push(next);
    }
    return merged;
  }

  private normalizeTitle(value: string): string {
    const title = typeof value === "string" ? value.trim() : "";
    if (!title || title.length > MAX_TITLE) {
      throw new Error("title must be 1.." + MAX_TITLE + " characters");
    }
    assertNoSecret(title, "vault title");
    return title;
  }

  private encrypt(value: string, key: Buffer): { iv: string; tag: string; ciphertext: string } {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const ciphertext = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
    return {
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    };
  }

  private decrypt(field: VaultFieldFile, key: Buffer): string | null {
    if (!field.secret) return field.value ?? null;
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(field.iv ?? "", "base64"));
      decipher.setAuthTag(Buffer.from(field.tag ?? "", "base64"));
      return Buffer.concat([
        decipher.update(Buffer.from(field.ciphertext ?? "", "base64")),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      return null;
    }
  }

  private parseRef(refOrId: string): { id: string; field?: string } | null {
    const raw = refOrId.startsWith("vault://") ? refOrId.slice("vault://".length) : refOrId;
    const slash = raw.indexOf("/");
    const id = slash >= 0 ? raw.slice(0, slash) : raw;
    const field = slash >= 0 ? raw.slice(slash + 1) : undefined;
    if (!SAFE_ID.test(id)) return null;
    if (field !== undefined && !FIELD_KEY.test(field)) return null;
    return { id, ...(field ? { field } : {}) };
  }

  private async readFile(id: string): Promise<VaultItemFile | null> {
    try {
      const raw = JSON.parse(await readFile(this.file(id), "utf8")) as
        | VaultItemFile
        | VaultItemFileV1;
      return this.toV2(raw);
    } catch {
      return null;
    }
  }

  private toV2(raw: VaultItemFile | VaultItemFileV1): VaultItemFile | null {
    if (raw?.schemaVersion === 2) {
      return this.validV2(raw) ? raw : null;
    }
    if (raw?.schemaVersion === 1 && SAFE_ID.test(raw.id) && raw.ref === "vault://" + raw.id) {
      return {
        schemaVersion: 2,
        id: raw.id,
        ref: raw.ref,
        kind: "secret",
        title: raw.label,
        fields: [
          {
            key: "secret",
            label: "密钥",
            secret: true,
            iv: raw.iv,
            tag: raw.tag,
            ciphertext: raw.ciphertext,
          },
        ],
        ...(raw.ownerBotId ? { ownerBotId: raw.ownerBotId } : {}),
        ...(raw.allowedHosts?.length ? { allowedHosts: raw.allowedHosts } : {}),
        createdBy: "user",
        createdAt: raw.createdAt,
        updatedAt: raw.updatedAt,
      };
    }
    return null;
  }

  private validV2(item: VaultItemFile): boolean {
    return (
      item?.schemaVersion === 2 &&
      SAFE_ID.test(item.id) &&
      item.ref === "vault://" + item.id &&
      KINDS.includes(item.kind) &&
      typeof item.title === "string" &&
      item.title.length > 0 &&
      Array.isArray(item.fields) &&
      item.fields.length > 0 &&
      item.fields.every(
        (field) =>
          FIELD_KEY.test(field.key) &&
          typeof field.label === "string" &&
          typeof field.secret === "boolean" &&
          (field.secret
            ? typeof field.iv === "string" &&
              typeof field.tag === "string" &&
              typeof field.ciphertext === "string"
            : typeof field.value === "string"),
      ) &&
      typeof item.createdAt === "string" &&
      typeof item.updatedAt === "string" &&
      (item.allowedHosts === undefined ||
        (Array.isArray(item.allowedHosts) &&
          item.allowedHosts.every((host) => HOST_PATTERN.test(host))))
    );
  }

  private view(item: VaultItemFile): VaultItemView {
    const fields: VaultFieldView[] = item.fields.map((field) => ({
      key: field.key,
      label: field.label,
      secret: field.secret,
      ref: item.ref + "/" + field.key,
      ...(field.secret ? {} : { value: field.value ?? "" }),
    }));
    return {
      id: item.id,
      ref: item.ref,
      kind: item.kind,
      title: item.title,
      label: item.title,
      fields,
      ...(item.tags?.length ? { tags: item.tags } : {}),
      ...(item.ownerBotId ? { ownerBotId: item.ownerBotId } : {}),
      ...(item.allowedHosts?.length ? { allowedHosts: item.allowedHosts } : {}),
      createdBy: item.createdBy,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }

  private proposalView(proposal: VaultProposalFile): VaultProposalView {
    return {
      id: proposal.id,
      botId: proposal.botId,
      ...(proposal.conversationId ? { conversationId: proposal.conversationId } : {}),
      ...(proposal.turnId ? { turnId: proposal.turnId } : {}),
      kind: proposal.kind,
      title: proposal.title,
      fields: proposal.fields.map((field) => ({
        key: field.key,
        label: field.label,
        secret: field.secret,
        ...(field.secret ? {} : { value: field.value ?? "" }),
      })),
      ...(proposal.tags?.length ? { tags: proposal.tags } : {}),
      ...(proposal.allowedHosts?.length ? { allowedHosts: proposal.allowedHosts } : {}),
      status: proposal.status,
      ...(proposal.createdItemId ? { createdItemId: proposal.createdItemId } : {}),
      createdAt: proposal.createdAt,
      updatedAt: proposal.updatedAt,
    };
  }

  private async readProposal(id: string): Promise<VaultProposalFile | null> {
    if (!PROPOSAL_ID.test(id)) return null;
    try {
      return JSON.parse(await readFile(this.proposalFile(id), "utf8")) as VaultProposalFile;
    } catch {
      return null;
    }
  }

  private async writeJson(file: string, value: unknown): Promise<void> {
    const temp = file + "." + process.pid + ".tmp";
    await writeFile(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    await renameWithRetry(temp, file);
  }

  private async audit(entry: {
    action: "create" | "update" | "delete" | "reveal" | "accept" | "reject" | "use";
    itemId?: string;
    proposalId?: string;
    kind?: string;
    title?: string;
    fields?: string[];
    actor: "user" | "bot";
    botId?: string;
    host?: string;
    purpose?: string;
  }): Promise<void> {
    try {
      await mkdir(this.root, { recursive: true, mode: 0o700 });
      const line = JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n";
      await appendFile(path.join(this.root, "audit.jsonl"), line, { mode: 0o600 });
    } catch {
      // 审计失败不影响主流程
    }
  }

  private itemsDir(): string {
    return path.join(this.root, "items");
  }

  private proposalsDir(): string {
    return path.join(this.root, "proposals");
  }

  private file(id: string): string {
    return path.join(this.itemsDir(), id + ".json");
  }

  private proposalFile(id: string): string {
    return path.join(this.proposalsDir(), id + ".json");
  }

  private async key(): Promise<Buffer> {
    const file = path.join(this.root, "key");
    try {
      const raw = await readFile(file);
      if (raw.length === 32) return raw;
      throw new Error("vault key has an invalid length");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const created = randomBytes(32);
    try {
      await writeFile(file, created, { mode: 0o600, flag: "wx" });
      return created;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const raw = await readFile(file);
      if (raw.length !== 32) throw new Error("vault key has an invalid length");
      return raw;
    }
  }
}
