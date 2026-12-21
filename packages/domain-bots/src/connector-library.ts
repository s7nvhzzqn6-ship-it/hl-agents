import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { assertAllowedUrl } from "@hl/harness";
import type {
  ConnectorSourceView,
  ConnectorToolView,
  ConnectorUpdateView,
  ConnectorView,
} from "@hl/contracts";
import { atomicWriteJson, expandHome } from "./settings.ts";

const run = promisify(execFile);

const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 50 * 1024 * 1024;
const MAX_EXTRACTED_FILES = 2_000;
const MAX_PENDING = 100;
const HEARTBEAT_MS = 60_000;
const MAX_POLL_MS = 25_000;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const CALL_TIMEOUT_MS = 30_000;
const MAX_CALL_OUTPUT = 64 * 1024;
const MAX_SNAPSHOTS = 5;
const NAME = /^[a-z0-9][a-z0-9_-]{0,47}$/i;
const TOOL_NAME = /^[a-z][a-z0-9._-]{0,95}$/i;

export type ConnectorSourceKind = ConnectorSourceView["kind"];
export type ConnectorKind = "notify" | "stdio";

export interface ConnectorSourceSpec {
  kind: ConnectorSourceKind;
  displayUrl: string;
  url: string;
  gitUrl?: string;
  ref?: string;
  subdir?: string;
}

export interface ConnectorToolSpec extends ConnectorToolView {
  risk: "read" | "write" | "destructive";
  idempotent: boolean;
}

export interface ConnectorRuntimeSpec {
  type: ConnectorKind;
  command: string;
  args: string[];
  timeoutMs?: number;
}

export interface ConnectorPackage {
  id: string;
  name: string;
  title: string;
  description: string;
  version: string;
  kind: ConnectorKind;
  tools: ConnectorToolSpec[];
  runtime?: ConnectorRuntimeSpec;
  bridge?: { script?: string; platform?: string };
}

export interface ConnectorRecord {
  id: string;
  origin: "managed" | "local";
  package: ConnectorPackage;
  source: ConnectorSourceView;
  contentHash: string;
  /** git 来源记录上游 commit；用于检测仅 manifest 未变时的更新 */
  commit?: string;
  installedAt: string;
  updatedAt: string;
  enabled: boolean;
  trusted: boolean;
  userEdited: boolean;
}

export interface ConnectorManifest {
  schemaVersion: 1;
  connectors: ConnectorRecord[];
  localDirs: string[];
  snapshots: Array<{ id: string; path: string; createdAt: string; contentHash: string }>;
}

export interface ConnectorCallInput {
  connectorId: string;
  tool: string;
  input: Record<string, unknown>;
  signal?: AbortSignal;
  context?: Record<string, unknown>;
}

export interface ConnectorCallResult {
  ok: boolean;
  content: string;
  meta?: Record<string, unknown>;
  error?: { code: string; message: string; retryable: boolean };
}

export interface ConnectorPendingMessage {
  id: string;
  title: string;
  message: string;
  createdAt: string;
}

export interface ConnectorNotifyInput {
  title: string;
  message: string;
}

export interface ConnectorNotifyResult extends ConnectorPendingMessage {
  delivered: "bridge" | "browser";
}

export interface ConnectorBridgeStatus {
  connected: boolean;
  machine?: string;
  lastSeenAt?: string;
}

export type ConnectorChangeHandler = (
  id: string,
  action: "enabled" | "disabled" | "trusted" | "token" | "status" | "installed" | "removed",
) => void;

export class ConnectorLibraryError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ConnectorLibraryError";
    this.status = status;
    this.code = code;
  }
}

/** 对整个包目录取哈希：只比 connector.json 会漏掉运行时脚本的变更。 */
async function hashTree(dir: string): Promise<string> {
  const hash = createHash("sha256");
  const walk = async (current: string, rel: string): Promise<void> => {
    const entries = (await readdir(current, { withFileTypes: true })).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(path.join(current, entry.name), next);
        continue;
      }
      if (!entry.isFile()) continue;
      hash.update(next).update("\0");
      hash.update(await readFile(path.join(current, entry.name))).update("\0");
    }
  };
  await walk(dir, "");
  return "sha256:" + hash.digest("hex");
}

function newToken(): string {
  return randomBytes(32).toString("hex");
}

function newId(): string {
  return createHash("sha256").update(randomBytes(32)).digest("hex").slice(0, 24);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeRelative(value?: string): string | undefined {
  if (!value) return undefined;
  const parts = value.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.some((part) => part === "..")) {
    throw new ConnectorLibraryError(422, "CONNECTOR_SOURCE_INVALID", "subdir must not contain ..");
  }
  return parts.join("/") || undefined;
}

/** 与 Skills 同源的 URL 归一：GitHub tree/blob、通用 git、zip/tar.gz、单文件 */
export function parseConnectorSource(
  input: string,
  refOverride?: string,
  subdirOverride?: string,
): ConnectorSourceSpec {
  const trimmed = input.trim();
  if (!trimmed) {
    throw new ConnectorLibraryError(422, "CONNECTOR_SOURCE_INVALID", "url is required");
  }
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new ConnectorLibraryError(
      422,
      "CONNECTOR_SOURCE_INVALID",
      "url must be an absolute http(s) url",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new ConnectorLibraryError(
      422,
      "CONNECTOR_SOURCE_INVALID",
      "url must use http or https",
    );
  }
  if (url.hostname === "github.com" || url.hostname === "www.github.com") {
    const segments = url.pathname.split("/").filter(Boolean);
    const owner = segments[0];
    const repo = segments[1]?.replace(/\.git$/i, "");
    if (!owner || !repo) {
      throw new ConnectorLibraryError(
        422,
        "CONNECTOR_SOURCE_INVALID",
        "github url must be /owner/repo",
      );
    }
    let ref = refOverride;
    let subdir = subdirOverride;
    if (segments[2] === "tree" && segments[3]) {
      ref = refOverride ?? decode(segments[3]);
      subdir = subdirOverride ?? segments.slice(4).map(decode).join("/");
    } else if (segments[2] === "blob" && segments[3]) {
      ref = refOverride ?? decode(segments[3]);
      const rest = segments.slice(4).map(decode);
      if (rest[rest.length - 1]?.toLowerCase() === "connector.json") rest.pop();
      subdir = subdirOverride ?? rest.join("/");
    }
    const resolvedRef = ref?.trim() || "HEAD";
    const refPath = resolvedRef.split("/").map(encodeURIComponent).join("/");
    return {
      kind: "github",
      displayUrl: trimmed,
      url: `https://codeload.github.com/${owner}/${repo}/tar.gz/${refPath}`,
      gitUrl: `https://github.com/${owner}/${repo}.git`,
      ref: resolvedRef,
      subdir: normalizeRelative(subdir),
    };
  }
  if (/\.git$/i.test(url.pathname)) {
    return {
      kind: "git",
      displayUrl: trimmed,
      url: trimmed,
      gitUrl: trimmed,
      subdir: normalizeRelative(subdirOverride),
    };
  }
  const pathname = url.pathname.toLowerCase();
  if (pathname.endsWith(".json")) {
    return { kind: "file", displayUrl: trimmed, url: trimmed };
  }
  if (
    url.hostname === "codeload.github.com" ||
    pathname.endsWith(".zip") ||
    pathname.endsWith(".tar.gz") ||
    pathname.endsWith(".tgz")
  ) {
    return {
      kind: "archive",
      displayUrl: trimmed,
      url: trimmed,
      subdir: normalizeRelative(subdirOverride),
    };
  }
  throw new ConnectorLibraryError(
    422,
    "CONNECTOR_SOURCE_INVALID",
    "unsupported url: use github repo, git url, zip/tar.gz archive or connector.json link",
  );
}

function parseTool(raw: unknown): ConnectorToolSpec | null {
  if (!isRecord(raw)) return null;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || !TOOL_NAME.test(name)) return null;
  const description = typeof raw.description === "string" ? raw.description : "";
  if (!description) return null;
  const risk = raw.risk === "read" || raw.risk === "destructive" ? raw.risk : "write";
  return {
    name,
    description,
    inputSchema: isRecord(raw.inputSchema) ? raw.inputSchema : { type: "object", properties: {} },
    risk,
    idempotent: raw.idempotent === true,
    hint: typeof raw.hint === "string" && raw.hint.trim() ? raw.hint.trim().slice(0, 2_000) : undefined,
  };
}

/** 解析 connector.json；坏包返回 null 而不是中断整个库 */
export function parseConnectorPackage(raw: unknown): ConnectorPackage | null {
  if (!isRecord(raw)) return null;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!name || !NAME.test(name)) return null;
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : name;
  if (!NAME.test(id)) return null;
  const kind: ConnectorKind = raw.kind === "notify" ? "notify" : "stdio";
  const tools = Array.isArray(raw.tools)
    ? raw.tools.map(parseTool).filter((tool): tool is ConnectorToolSpec => Boolean(tool))
    : [];
  if (tools.length === 0) return null;
  const runtimeRaw = isRecord(raw.runtime) ? raw.runtime : undefined;
  let runtime: ConnectorRuntimeSpec | undefined;
  if (kind === "stdio") {
    const command = runtimeRaw && typeof runtimeRaw.command === "string" ? runtimeRaw.command : "";
    if (!command || command.length > 512) return null;
    const args = runtimeRaw && Array.isArray(runtimeRaw.args)
      ? runtimeRaw.args.filter((item): item is string => typeof item === "string").slice(0, 64)
      : [];
    if (runtimeRaw && runtimeRaw.timeoutMs !== undefined) {
      const timeout = runtimeRaw.timeoutMs;
      if (typeof timeout !== "number" || timeout < 1_000 || timeout > 120_000) return null;
      runtime = { type: "stdio", command, args, timeoutMs: Math.floor(timeout) };
    } else {
      runtime = { type: "stdio", command, args };
    }
  }
  const bridgeRaw = isRecord(raw.bridge) ? raw.bridge : undefined;
  return {
    id,
    name,
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : name,
    description: typeof raw.description === "string" ? raw.description : "",
    version: typeof raw.version === "string" ? raw.version : "0.0.0",
    kind,
    tools,
    runtime,
    bridge: bridgeRaw
      ? {
          script: typeof bridgeRaw.script === "string" ? bridgeRaw.script : undefined,
          platform: typeof bridgeRaw.platform === "string" ? bridgeRaw.platform : undefined,
        }
      : undefined,
  };
}

function defaultLocalDirs(root: string): string[] {
  const dirs = [path.join(root, "local")];
  // 仓库自带示例连接器包：从 packages/host/src 回到 examples/connectors
  const bundled = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../examples/connectors",
  );
  try {
    if (statSync(bundled).isDirectory()) dirs.push(bundled);
  } catch {
    // 打包部署时没有 examples 目录，忽略
  }
  return dirs;
}

function normalizeManifest(raw: unknown, base: ConnectorManifest): ConnectorManifest {
  if (!isRecord(raw)) return base;
  const connectors: ConnectorRecord[] = [];
  if (Array.isArray(raw.connectors)) {
    for (const item of raw.connectors) {
      if (!isRecord(item)) continue;
      const pkg = parseConnectorPackage(item.package);
      const id = typeof item.id === "string" ? item.id : pkg?.id;
      if (!pkg || !id || connectors.some((entry) => entry.id === id)) continue;
      const source = isRecord(item.source) ? item.source : {};
      connectors.push({
        id,
        origin: item.origin === "local" ? "local" : "managed",
        package: pkg,
        source: {
          kind: ["github", "git", "archive", "file", "local", "imported"].includes(String(source.kind))
            ? (source.kind as ConnectorSourceKind)
            : "local",
          url: typeof source.url === "string" ? source.url : "",
          ref: typeof source.ref === "string" ? source.ref : undefined,
          subdir: typeof source.subdir === "string" ? source.subdir : undefined,
        },
        contentHash: typeof item.contentHash === "string" ? item.contentHash : "",
        commit: typeof item.commit === "string" ? item.commit : undefined,
        installedAt: typeof item.installedAt === "string" ? item.installedAt : new Date().toISOString(),
        updatedAt: typeof item.updatedAt === "string" ? item.updatedAt : new Date().toISOString(),
        enabled: item.enabled !== false,
        trusted: item.trusted === true,
        userEdited: item.userEdited === true,
      });
    }
  }
  const localDirs = Array.isArray(raw.localDirs)
    ? [
        ...new Set(
          raw.localDirs.filter(
            (value): value is string => typeof value === "string" && path.isAbsolute(value),
          ),
        ),
      ]
    : base.localDirs;
  const snapshots: ConnectorManifest["snapshots"] = [];
  if (Array.isArray(raw.snapshots)) {
    for (const item of raw.snapshots) {
      if (!isRecord(item) || typeof item.id !== "string" || typeof item.path !== "string") continue;
      snapshots.push({
        id: item.id,
        path: item.path,
        createdAt: typeof item.createdAt === "string" ? item.createdAt : new Date(0).toISOString(),
        contentHash: typeof item.contentHash === "string" ? item.contentHash : "",
      });
    }
  }
  return { schemaVersion: 1, connectors, localDirs, snapshots };
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function isDirectory(target: string): Promise<boolean> {
  const info = await stat(target).catch(() => null);
  return info?.isDirectory() === true;
}

async function sanitizeTree(root: string): Promise<void> {
  let files = 0;
  let bytes = 0;
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const target = path.join(dir, entry.name);
      const info = await lstat(target);
      if (info.isSymbolicLink()) {
        await rm(target, { force: true });
        continue;
      }
      if (info.isDirectory()) {
        await walk(target);
        continue;
      }
      if (!info.isFile()) {
        await rm(target, { force: true });
        continue;
      }
      files += 1;
      bytes += info.size;
      if (files > MAX_EXTRACTED_FILES || bytes > MAX_EXTRACTED_BYTES) {
        throw new ConnectorLibraryError(
          422,
          "CONNECTOR_SOURCE_INVALID",
          "archive is too large after extraction",
        );
      }
    }
  };
  await walk(root);
}

async function findConnectorDirs(root: string, subdir?: string): Promise<string[]> {
  let base = root;
  if (subdir) {
    base = path.join(root, subdir);
    if (!(await isDirectory(base))) {
      const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
      const dirs = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."));
      if (dirs.length === 1) {
        const nested = path.join(root, dirs[0]!.name, subdir);
        if (await isDirectory(nested)) base = nested;
      }
    }
  } else {
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    const hasManifest = entries.some((entry) => entry.isFile() && entry.name === "connector.json");
    const dirs = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."));
    if (!hasManifest && dirs.length === 1) base = path.join(root, dirs[0]!.name);
  }
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 4 || found.length > 50) return;
    const info = await stat(path.join(dir, "connector.json")).catch(() => null);
    if (info?.isFile()) {
      found.push(dir);
      return;
    }
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (entry.name === "node_modules" || entry.name === ".git" || entry.name.startsWith(".")) {
        continue;
      }
      await walk(path.join(dir, entry.name), depth + 1);
    }
  };
  await walk(base, 0);
  return found;
}

export interface ConnectorLibraryOptions {
  root?: string;
  dataDir: string;
  fetcher?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
  allowPrivateNetwork?: boolean;
  localDirs?: string[];
  onChange?: ConnectorChangeHandler;
  /** web 启动时自动拉起已信任启用的 Windows 通知助手（WSL/Windows 均支持） */
  autoStartBridge?: boolean;
}

interface Candidate {
  dir: string;
  pkg: ConnectorPackage;
  raw: string;
  commit?: string;
}

/**
 * 连接器包库：管理安装、扫描、清单、信任开关，并作为工具执行边界。
 * 所有来自包的正文都当不可信数据处理；只有 trusted + enabled 的包能执行代码。
 */
export class ConnectorLibrary {
  readonly root: string;
  private readonly dataDir: string;
  private readonly fetcher: typeof fetch;
  private readonly now: () => Date;
  private readonly timeoutMs: number;
  private readonly allowPrivateNetwork: boolean;
  private readonly initialLocalDirs: string[];
  private readonly onChange?: ConnectorChangeHandler;
  private readonly autoStartBridge: boolean;
  private bridgeHelper?: ChildProcess;
  private manifest: ConnectorManifest | null = null;
  private scannedAt = "";
  private pending: ConnectorPendingMessage[] = [];
  private bridge: { sessionId: string; machine?: string; lastSeenAt: number } | null = null;
  private token: string;
  private tokenHash = "";
  /** 最近一次工具调用结果，仅用于状态展示；不参与信任判定。 */
  private readonly callStates = new Map<string, { ok: boolean; error?: string; at: string }>();

  constructor(options: ConnectorLibraryOptions) {
    this.root = options.root ?? path.join(options.dataDir, "connectors");
    this.dataDir = options.dataDir;
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.timeoutMs = options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
    this.allowPrivateNetwork = options.allowPrivateNetwork === true;
    this.initialLocalDirs = options.localDirs ?? defaultLocalDirs(this.root);
    this.onChange = options.onChange;
    this.autoStartBridge = options.autoStartBridge === true;
    this.token = newToken();
    this.scannedAt = this.now().toISOString();
  }

  async init(): Promise<void> {
    await mkdir(this.installedRoot(), { recursive: true, mode: 0o700 });
    await mkdir(path.join(this.root, "local"), { recursive: true, mode: 0o700 });
    await mkdir(this.snapshotRoot(), { recursive: true, mode: 0o700 });
    const manifest = await this.loadManifest();
    if (await this.pruneMissing(manifest)) await this.saveManifest();
    this.tokenHash = createHash("sha256").update(this.token).digest("hex");
  }

  async refresh(): Promise<void> {
    const manifest = await this.loadManifest();
    if (await this.pruneMissing(manifest)) await this.saveManifest();
    this.scannedAt = this.now().toISOString();
  }

  private installedRoot(): string {
    return path.join(this.root, "installed");
  }

  private snapshotRoot(): string {
    return path.join(this.root, ".snapshots");
  }

  private manifestFile(): string {
    return path.join(this.root, "manifest.json");
  }

  private async loadManifest(): Promise<ConnectorManifest> {
    if (this.manifest) return this.manifest;
    const base: ConnectorManifest = {
      schemaVersion: 1,
      connectors: [],
      localDirs: [...this.initialLocalDirs],
      snapshots: [],
    };
    try {
      const raw = JSON.parse(await readFile(this.manifestFile(), "utf8")) as unknown;
      this.manifest = normalizeManifest(raw, base);
    } catch {
      this.manifest = base;
    }
    return this.manifest;
  }

  private async saveManifest(): Promise<void> {
    await atomicWriteJson(this.manifestFile(), await this.loadManifest());
  }

  private async pruneMissing(manifest: ConnectorManifest): Promise<boolean> {
    const kept: ConnectorRecord[] = [];
    let changed = false;
    for (const record of manifest.connectors) {
      const file =
        record.origin === "local" && record.source.kind === "local" && record.source.url
          ? path.join(record.source.url, "connector.json")
          : path.join(this.installedRoot(), record.id, "connector.json");
      if ((await stat(file).catch(() => null))?.isFile()) kept.push(record);
      else changed = true;
    }
    manifest.connectors = kept;
    return changed;
  }

  async view(options: { includeToken?: boolean } = {}): Promise<ConnectorView[]> {
    const manifest = await this.loadManifest();
    const views = manifest.connectors.map((record) =>
      this.viewOf(record, manifest, options.includeToken === true),
    );
    const known = new Set(manifest.connectors.map((record) => record.id));
    const roots = [path.join(this.root, "local"), ...manifest.localDirs];
    for (const root of roots) {
      const dirs = await findConnectorDirs(root);
      for (const dir of dirs) {
        try {
          const raw = await readFile(path.join(dir, "connector.json"), "utf8");
          const pkg = parseConnectorPackage(JSON.parse(raw));
          if (!pkg || known.has(pkg.id)) continue;
          known.add(pkg.id);
          views.push({
            id: pkg.id,
            kind: pkg.kind === "notify" ? "windows-notify" : "stdio",
            name: pkg.name,
            title: pkg.title,
            description: pkg.description,
            version: pkg.version,
            origin: "local",
            enabled: false,
            trusted: false,
            state: "error",
            tools: pkg.tools,
            runtime: pkg.runtime,
            bridge: pkg.bridge,
            source: { kind: "local", url: dir },
            lastError: "本地包：信任并启用后生效",
            botCount: 0,
          });
        } catch {
          // 坏包跳过
        }
      }
    }
    if (options.includeToken) {
      for (const view of views) view.token = this.token;
    }
    return views;
  }

  private viewOf(
    record: ConnectorRecord,
    manifest: ConnectorManifest,
    includeToken = false,
  ): ConnectorView {
    const bridge = this.bridgeStatus();
    const callState = this.callStates.get(record.id);
    let state: "connected" | "disconnected" | "error" | "disabled" = "disconnected";
    if (!record.trusted) state = "error";
    else if (!record.enabled) state = "disabled";
    else if (record.package.kind === "notify") state = bridge.connected ? "connected" : "disconnected";
    // stdio 没有长连接；已信任启用即视为就绪，最近一次调用失败才标 error。
    else state = callState && !callState.ok ? "error" : "connected";
    return {
      id: record.id,
      kind: record.package.kind === "notify" ? "windows-notify" : "stdio",
      name: record.package.name,
      title: record.package.title,
      description: record.package.description,
      version: record.package.version,
      origin: record.origin,
      enabled: record.enabled,
      trusted: record.trusted,
      state,
      tools: record.package.tools,
      runtime: record.package.runtime,
      bridge: record.package.bridge,
      source: record.source,
      lastSeenAt: bridge.lastSeenAt,
      machine: bridge.machine,
      lastError: !record.trusted
        ? "尚未信任：启用前需确认允许执行包内代码"
        : state === "error" && callState?.error
          ? `上次调用失败：${callState.error}`
          : undefined,
      token: includeToken ? this.token : undefined,
      botCount: manifest.connectors.filter((entry) => entry.id === record.id).length,
    };
  }

  private async ensureRecord(id: string): Promise<ConnectorRecord> {
    const manifest = await this.loadManifest();
    const existing = manifest.connectors.find((entry) => entry.id === id);
    if (existing) return existing;
    const roots = [path.join(this.root, "local"), ...manifest.localDirs];
    for (const root of roots) {
      const dirs = await findConnectorDirs(root);
      for (const dir of dirs) {
        try {
          const raw = await readFile(path.join(dir, "connector.json"), "utf8");
          const pkg = parseConnectorPackage(JSON.parse(raw));
          if (!pkg || pkg.id !== id) continue;
          const now = this.now().toISOString();
          const record: ConnectorRecord = {
            id,
            origin: "local",
            package: pkg,
            source: { kind: "local", url: dir },
            contentHash: await hashTree(dir),
            installedAt: now,
            updatedAt: now,
            enabled: false,
            trusted: false,
            userEdited: false,
          };
          manifest.connectors.push(record);
          await this.saveManifest();
          return record;
        } catch {
          // 继续找
        }
      }
    }
    throw new ConnectorLibraryError(404, "CONNECTOR_NOT_FOUND", `connector not found: ${id}`);
  }

  async setEnabled(id: string, enabled: boolean): Promise<ConnectorView[]> {
    const manifest = await this.loadManifest();
    const record = await this.ensureRecord(id);
    if (enabled && !record.trusted) {
      throw new ConnectorLibraryError(
        409,
        "CONNECTOR_TRUST_REQUIRED",
        "connector must be trusted before enabling",
      );
    }
    record.enabled = enabled;
    // 重新启用视为新的开始，旧的错误状态不应留在界面上。
    this.callStates.delete(id);
    record.updatedAt = this.now().toISOString();
    await this.saveManifest();
    this.onChange?.(id, enabled ? "enabled" : "disabled");
    return this.view();
  }

  async setTrusted(id: string, trusted: boolean): Promise<ConnectorView[]> {
    const manifest = await this.loadManifest();
    const record = await this.ensureRecord(id);
    record.trusted = trusted;
    if (!trusted) record.enabled = false;
    this.callStates.delete(id);
    record.updatedAt = this.now().toISOString();
    await this.saveManifest();
    this.onChange?.(id, "trusted");
    return this.view();
  }

  async rotateToken(): Promise<string> {
    this.token = newToken();
    this.tokenHash = createHash("sha256").update(this.token).digest("hex");
    this.bridge = null;
    this.onChange?.("windows-notify", "token");
    return this.token;
  }

  verifyBridgeToken(header: string | undefined): boolean {
    if (!header || !this.tokenHash) return false;
    const candidate = createHash("sha256").update(header.trim()).digest("hex");
    const a = Buffer.from(candidate);
    const b = Buffer.from(this.tokenHash);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  bridgeHello(machine?: string): { sessionId: string; connected: boolean } {
    if (!this.bridge || this.bridge.sessionId !== this.currentSessionId()) {
      this.bridge = { sessionId: newId(), lastSeenAt: Date.now() };
      this.onChange?.("windows-notify", "status");
    }
    this.bridge.machine = machine?.slice(0, 120) || undefined;
    this.bridge.lastSeenAt = Date.now();
    return { sessionId: this.bridge.sessionId, connected: true };
  }

  private currentSessionId(): string {
    return this.bridge?.sessionId ?? "";
  }

  bridgeStatus(): ConnectorBridgeStatus {
    const active = this.bridge && Date.now() - this.bridge.lastSeenAt < HEARTBEAT_MS;
    if (this.bridge && !active) {
      this.bridge = null;
      this.onChange?.("windows-notify", "status");
    }
    return active
      ? {
          connected: true,
          machine: this.bridge!.machine,
          lastSeenAt: new Date(this.bridge!.lastSeenAt).toISOString(),
        }
      : { connected: false };
  }

  /**
   * web 启动时自动拉起 Windows 通知助手：WinRT Toast 只能由 Windows 进程调用。
   * WSL 下 powershell.exe 是 Windows 可执行文件，脚本路径先转成 Windows 路径。
   */
  async startBridgeHelper(baseUrl: string): Promise<boolean> {
    if (!this.autoStartBridge || this.bridgeHelper) return false;
    const manifest = await this.loadManifest();
    const record = manifest.connectors.find(
      (entry) => entry.package.kind === "notify" && entry.trusted && entry.enabled,
    );
    const scriptName = record?.package.bridge?.script;
    if (!record || !scriptName) return false;
    const script = path.join(this.connectorDir(record), scriptName);
    if (!(await pathExists(script))) return false;
    // 旧版助手脚本没有 -ConnectorId 参数；按脚本实际支持情况传参，避免启动即退出。
    const supportsConnectorId = (await readFile(script, "utf8")).includes("ConnectorId");

    let scriptPath = script;
    if (process.platform !== "win32") {
      try {
        const { stdout } = await run("wslpath", ["-w", script]);
        scriptPath = stdout.trim();
      } catch {
        return false;
      }
      if (!scriptPath) return false;
    }
    const child = spawn(
      "powershell.exe",
      [
        "-NoProfile",
        "-WindowStyle",
        "Hidden",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        scriptPath,
        ...(supportsConnectorId ? ["-ConnectorId", record.id] : []),
        "-HostUrl",
        baseUrl,
        "-Token",
        this.token,
      ],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    const clear = (): void => {
      if (this.bridgeHelper === child) this.bridgeHelper = undefined;
    };
    child.once("error", clear);
    child.once("close", clear);
    child.unref();
    this.bridgeHelper = child;
    return true;
  }

  stopBridgeHelper(): void {
    const child = this.bridgeHelper;
    this.bridgeHelper = undefined;
    if (!child) return;
    try {
      child.kill();
    } catch {
      // 进程已经退出
    }
  }

  async bridgePoll(sessionId: string, timeoutMs = MAX_POLL_MS): Promise<ConnectorPendingMessage[]> {
    if (!this.bridge || this.bridge.sessionId !== sessionId) {
      throw new ConnectorLibraryError(401, "CONNECTOR_SESSION_INVALID", "bridge session is invalid");
    }
    const deadline = Date.now() + Math.min(MAX_POLL_MS, Math.max(1_000, timeoutMs));
    while (Date.now() < deadline) {
      this.bridge.lastSeenAt = Date.now();
      if (this.pending.length > 0) return this.pending.splice(0, this.pending.length);
      await sleep(500);
    }
    return [];
  }

  async sendNotify(input: ConnectorNotifyInput): Promise<ConnectorNotifyResult> {
    const title = input.title?.trim() ?? "";
    const message = input.message?.trim() ?? "";
    if (!title || title.length > 120) {
      throw new ConnectorLibraryError(422, "INVALID_INPUT", "title must be 1-120 characters");
    }
    if (!message || message.length > 2_000) {
      throw new ConnectorLibraryError(422, "INVALID_INPUT", "message must be 1-2000 characters");
    }
    const record: ConnectorPendingMessage = {
      id: newId(),
      title,
      message,
      createdAt: this.now().toISOString(),
    };
    if (this.bridgeStatus().connected) {
      this.pending.push(record);
      if (this.pending.length > MAX_PENDING) this.pending.shift();
      return { ...record, delivered: "bridge" };
    }
    return { ...record, delivered: "browser" };
  }

  async call(input: ConnectorCallInput): Promise<ConnectorCallResult> {
    const result = await this.callInner(input);
    this.callStates.set(input.connectorId, {
      ok: result.ok,
      error: result.error?.message,
      at: this.now().toISOString(),
    });
    return result;
  }

  private async callInner(input: ConnectorCallInput): Promise<ConnectorCallResult> {
    const manifest = await this.loadManifest();
    const record = manifest.connectors.find((entry) => entry.id === input.connectorId);
    if (!record) {
      return {
        ok: false,
        content: `connector not found: ${input.connectorId}`,
        error: { code: "CONNECTOR_NOT_FOUND", message: "connector not found", retryable: false },
      };
    }
    if (!record.enabled || !record.trusted) {
      return {
        ok: false,
        content: "connector is disabled or not trusted",
        error: { code: "CONNECTOR_DISABLED", message: "connector is disabled or not trusted", retryable: false },
      };
    }
    if (record.package.kind === "notify") {
      if (!record.package.tools.some((tool) => tool.name === input.tool)) {
        return {
          ok: false,
          content: `unknown tool: ${input.tool}`,
          error: { code: "UNKNOWN_TOOL", message: "unknown tool", retryable: false },
        };
      }
      try {
        const sent = await this.sendNotify({
          title: String(input.input.title ?? ""),
          message: String(input.input.message ?? ""),
        });
        return { ok: true, content: `delivered: ${sent.delivered}`, meta: { ...sent } };
      } catch (caught) {
        return {
          ok: false,
          content: caught instanceof Error ? caught.message : String(caught),
          error: { code: "INVALID_INPUT", message: "invalid notify input", retryable: false },
        };
      }
    }
    const runtime = record.package.runtime;
    if (!runtime || !record.package.tools.some((tool) => tool.name === input.tool)) {
      return {
        ok: false,
        content: `unknown tool: ${input.tool}`,
        error: { code: "UNKNOWN_TOOL", message: "unknown tool", retryable: false },
      };
    }
    const cwd = this.connectorDir(record);
    const payload = JSON.stringify({
      tool: input.tool,
      input: input.input,
      context: input.context ?? {},
    }) + "\n";
    try {
      const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = execFile(runtime.command, runtime.args, {
            cwd,
            timeout: runtime.timeoutMs ?? CALL_TIMEOUT_MS,
            maxBuffer: MAX_CALL_OUTPUT,
            env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" },
          }, (error, stdout, stderr) => {
            if (error) reject(error);
            else resolve({ stdout: String(stdout), stderr: String(stderr) });
          });
          child.stdin?.write(payload);
          child.stdin?.end();
        },
      );
      const text = stdout.trim();
      if (!text) {
        return {
          ok: false,
          content: stderr.trim() || "connector returned empty output",
          error: { code: "EMPTY_OUTPUT", message: "connector returned empty output", retryable: false },
        };
      }
      const parsed = JSON.parse(text) as Record<string, unknown>;
      return {
        ok: parsed.ok !== false,
        content: typeof parsed.content === "string" ? parsed.content : text,
        meta: isRecord(parsed.meta) ? parsed.meta : undefined,
        ...(parsed.ok === false
          ? {
              error: {
                code: typeof parsed.error === "string" ? parsed.error : "CONNECTOR_ERROR",
                message: typeof parsed.content === "string" ? parsed.content : "connector error",
                retryable: false,
              },
            }
          : {}),
      };
    } catch (caught) {
      return {
        ok: false,
        content: caught instanceof Error ? caught.message : String(caught),
        error: { code: "CONNECTOR_CALL_FAILED", message: "connector call failed", retryable: true },
      };
    }
  }

  private connectorDir(record: ConnectorRecord): string {
    if (record.origin === "managed") return path.join(this.installedRoot(), record.id);
    if (record.source.kind === "local" && record.source.url) return record.source.url;
    return path.join(this.root, "local", record.id);
  }

  /** 预览安装：下载并解析，不写盘；confirm 后才安装 */
  async install(input: {
    url: string;
    ref?: string;
    subdir?: string;
    confirm?: boolean;
  }): Promise<{ connectors: ConnectorView[]; warnings: string[]; skipped?: Array<{ id: string; reason: string }> }> {
    const spec = parseConnectorSource(input.url, input.ref, input.subdir);
    return await this.withCandidates(spec, async (candidates) => {
      const warnings: string[] = [];
      if (!input.confirm) {
        return {
          connectors: candidates.map((candidate) =>
            this.candidateView(candidate, spec),
          ),
          warnings: candidates.length === 0 ? ["no connector.json found in source"] : [],
        };
      }
      const manifest = await this.loadManifest();
      const installed: ConnectorView[] = [];
      const skipped: Array<{ id: string; reason: string }> = [];
      const seen = new Set<string>();
      for (const candidate of candidates) {
        const id = candidate.pkg.id;
        if (seen.has(id)) {
          skipped.push({ id, reason: "源里存在重名连接器" });
          continue;
        }
        seen.add(id);
        if (manifest.connectors.some((entry) => entry.id === id)) {
          skipped.push({ id, reason: "已安装同名连接器" });
          continue;
        }
        const target = path.join(this.installedRoot(), id);
        if (await pathExists(target)) {
          skipped.push({ id, reason: "目标目录已存在" });
          continue;
        }
        const tmp = path.join(this.installedRoot(), `.tmp-${id}-${randomUUID()}`);
        try {
          await cp(candidate.dir, tmp, { recursive: true });
          await sanitizeTree(tmp);
          await rename(tmp, target);
        } catch (caught) {
          await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
          warnings.push(`安装 ${id} 失败：${caught instanceof Error ? caught.message : String(caught)}`);
          continue;
        }
        const now = this.now().toISOString();
        const record: ConnectorRecord = {
          id,
          origin: "managed",
          package: candidate.pkg,
          source: { kind: spec.kind, url: spec.displayUrl, ref: spec.ref, subdir: spec.subdir },
          contentHash: await hashTree(target),
          commit: spec.gitUrl ? await this.gitCommit(spec) : undefined,
          installedAt: now,
          updatedAt: now,
          enabled: false,
          trusted: false,
          userEdited: false,
        };
        manifest.connectors.push(record);
        installed.push(this.viewOf(record, manifest, true));
        this.onChange?.(id, "installed");
      }
      await this.saveManifest();
      return { connectors: installed, warnings, skipped };
    });
  }

  /** 从模板包暂存目录导入连接器：默认停用且未信任，来源 imported 不参与远端更新 */
  async importPackage(input: { stagedDir: string; overwrite?: boolean }): Promise<{ id: string; skipped?: string }> {
    const file = path.join(input.stagedDir, "connector.json");
    let pkg: ConnectorPackage | null = null;
    try {
      pkg = parseConnectorPackage(JSON.parse(await readFile(file, "utf8")));
    } catch { /* ignore */ }
    if (!pkg) return { id: "?", skipped: "invalid connector.json" };
    const manifest = await this.loadManifest();
    const target = path.join(this.installedRoot(), pkg.id);
    if (manifest.connectors.some((entry) => entry.id === pkg!.id) || await pathExists(target)) {
      if (!input.overwrite) return { id: pkg.id, skipped: "already exists" };
      await rm(target, { recursive: true, force: true });
      manifest.connectors = manifest.connectors.filter((entry) => entry.id !== pkg!.id);
    }
    const tmp = path.join(this.installedRoot(), ".tmp-" + pkg.id + "-" + randomUUID().slice(0, 8));
    try {
      await cp(input.stagedDir, tmp, { recursive: true });
      await sanitizeTree(tmp);
      await rename(tmp, target);
    } catch (caught) {
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      return { id: pkg.id, skipped: caught instanceof Error ? caught.message : String(caught) };
    }
    const now = this.now().toISOString();
    manifest.connectors.push({
      id: pkg.id,
      origin: "managed",
      package: pkg,
      source: { kind: "imported", url: "template://imported/" + pkg.id },
      contentHash: await hashTree(target),
      installedAt: now,
      updatedAt: now,
      enabled: false,
      trusted: false,
      userEdited: false,
    });
    await this.saveManifest();
    this.onChange?.(pkg.id, "installed");
    return { id: pkg.id };
  }

  async addLocalDir(input: string): Promise<ConnectorView[]> {
    const dir = await this.resolveLocalDir(input, true);
    const manifest = await this.loadManifest();
    if (!manifest.localDirs.includes(dir)) {
      manifest.localDirs.push(dir);
      await this.saveManifest();
    }
    await this.refresh();
    return this.view();
  }

  async removeLocalDir(input: string): Promise<ConnectorView[]> {
    const dir = await this.resolveLocalDir(input, false);
    const manifest = await this.loadManifest();
    manifest.localDirs = manifest.localDirs.filter((entry) => entry !== dir);
    await this.saveManifest();
    return this.view();
  }

  async localDirs(): Promise<string[]> {
    return [...(await this.loadManifest()).localDirs];
  }

  async uninstall(id: string): Promise<void> {
    const manifest = await this.loadManifest();
    const record = manifest.connectors.find((entry) => entry.id === id);
    if (!record || record.origin !== "managed") {
      throw new ConnectorLibraryError(
        409,
        "CONNECTOR_READONLY",
        "only managed connectors can be uninstalled",
      );
    }
    await rm(path.join(this.installedRoot(), id), { recursive: true, force: true });
    this.callStates.delete(id);
    manifest.connectors = manifest.connectors.filter((entry) => entry.id !== id);
    await this.saveManifest();
    this.onChange?.(id, "removed");
  }

  async checkUpdates(): Promise<ConnectorUpdateView[]> {
    const manifest = await this.loadManifest();
    const out: ConnectorUpdateView[] = [];
    for (const record of manifest.connectors) {
      if (record.origin !== "managed" || record.source.kind === "local") continue;
      try {
        const spec = parseConnectorSource(record.source.url, record.source.ref, record.source.subdir);
        const latest = await this.latestVersion(spec, record.id);
        out.push({
          id: record.id,
          current: { contentHash: record.contentHash, commit: record.commit },
          latest,
          changed:
            (Boolean(latest.commit) && latest.commit !== record.commit) ||
            (Boolean(latest.contentHash) &&
              Boolean(record.contentHash) &&
              latest.contentHash !== record.contentHash),
        });
      } catch (caught) {
        out.push({
          id: record.id,
          current: { contentHash: record.contentHash, commit: record.commit },
          latest: {},
          changed: false,
          error: caught instanceof Error ? caught.message : String(caught),
        });
      }
    }
    return out;
  }

  async update(id: string, force = false): Promise<ConnectorView> {
    const manifest = await this.loadManifest();
    const record = manifest.connectors.find((entry) => entry.id === id);
    if (!record || record.origin !== "managed") {
      throw new ConnectorLibraryError(404, "CONNECTOR_NOT_FOUND", `connector not managed: ${id}`);
    }
    const localHash = await this.hashInstalled(id);
    if (!force && (record.userEdited || (localHash && localHash !== record.contentHash))) {
      throw new ConnectorLibraryError(
        409,
        "CONNECTOR_LOCAL_CHANGES",
        "connector has local changes; confirm force to overwrite",
      );
    }
    const spec = parseConnectorSource(record.source.url, record.source.ref, record.source.subdir);
    const commit = await this.gitCommit(spec);
    return await this.withCandidates(spec, async (candidates) => {
      const candidate = candidates.find((entry) => entry.pkg.id === id);
      if (!candidate) {
        throw new ConnectorLibraryError(404, "CONNECTOR_NOT_FOUND", `connector missing in source: ${id}`);
      }
      await this.snapshot(manifest, record);
      const target = path.join(this.installedRoot(), id);
      const tmp = path.join(this.installedRoot(), `.tmp-${id}-${randomUUID()}`);
      const backup = path.join(this.installedRoot(), `.old-${id}-${randomUUID()}`);
      await cp(candidate.dir, tmp, { recursive: true });
      await sanitizeTree(tmp);
      const moved = await pathExists(target);
      if (moved) await rename(target, backup);
      try {
        await rename(tmp, target);
      } catch (caught) {
        if (moved) await rename(backup, target).catch(() => undefined);
        await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
        throw new ConnectorLibraryError(
          502,
          "CONNECTOR_UPDATE_FAILED",
          caught instanceof Error ? caught.message : String(caught),
        );
      }
      await rm(backup, { recursive: true, force: true }).catch(() => undefined);
      record.package = candidate.pkg;
      record.contentHash = await hashTree(target);
      record.commit = commit;
      record.updatedAt = this.now().toISOString();
      record.userEdited = false;
      // 代码已被替换：旧的信任不能继承给新版本，必须重新确认。
      record.trusted = false;
      record.enabled = false;
      this.callStates.delete(id);
      await this.saveManifest();
      this.onChange?.(id, "trusted");
      return this.viewOf(record, manifest, true);
    });
  }

  async rollback(id: string): Promise<ConnectorView> {
    const manifest = await this.loadManifest();
    const record = manifest.connectors.find((entry) => entry.id === id);
    if (!record || record.origin !== "managed") {
      throw new ConnectorLibraryError(404, "CONNECTOR_NOT_FOUND", `connector not managed: ${id}`);
    }
    const latest = manifest.snapshots
      .filter((entry) => entry.id === id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (!latest) {
      throw new ConnectorLibraryError(409, "CONNECTOR_UPDATE_FAILED", "no snapshot to roll back to");
    }
    const source = path.join(this.root, latest.path);
    if (!(await isDirectory(source))) {
      throw new ConnectorLibraryError(409, "CONNECTOR_UPDATE_FAILED", "snapshot directory is missing");
    }
    const target = path.join(this.installedRoot(), id);
    const tmp = path.join(this.installedRoot(), `.tmp-${id}-${randomUUID()}`);
    const backup = path.join(this.installedRoot(), `.old-${id}-${randomUUID()}`);
    await cp(source, tmp, { recursive: true });
    await sanitizeTree(tmp);
    const moved = await pathExists(target);
    if (moved) await rename(target, backup);
    try {
      await rename(tmp, target);
    } catch (caught) {
      if (moved) await rename(backup, target).catch(() => undefined);
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      throw new ConnectorLibraryError(
        502,
        "CONNECTOR_UPDATE_FAILED",
        caught instanceof Error ? caught.message : String(caught),
      );
    }
    await rm(backup, { recursive: true, force: true }).catch(() => undefined);
    const raw = await readFile(path.join(target, "connector.json"), "utf8");
    record.package = parseConnectorPackage(JSON.parse(raw)) ?? record.package;
    record.contentHash = await hashTree(target);
    record.commit = undefined;
    record.updatedAt = this.now().toISOString();
    record.userEdited = false;
    // 回滚同样替换了代码，必须重新信任。
    record.trusted = false;
    record.enabled = false;
    this.callStates.delete(id);
    await this.saveManifest();
    this.onChange?.(id, "trusted");
    return this.viewOf(record, manifest, true);
  }

  private async snapshot(manifest: ConnectorManifest, record: ConnectorRecord): Promise<void> {
    const dir = path.join(
      this.snapshotRoot(),
      `${record.id}-${this.now().getTime()}-${randomUUID().slice(0, 8)}`,
    );
    await cp(path.join(this.installedRoot(), record.id), dir, { recursive: true });
    await sanitizeTree(dir);
    manifest.snapshots.push({
      id: record.id,
      path: path.relative(this.root, dir),
      createdAt: this.now().toISOString(),
      contentHash: record.contentHash,
    });
    const mine = manifest.snapshots
      .filter((entry) => entry.id === record.id)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    for (const stale of mine.slice(MAX_SNAPSHOTS)) {
      await rm(path.join(this.root, stale.path), { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
    const staleSet = new Set(mine.slice(MAX_SNAPSHOTS));
    manifest.snapshots = manifest.snapshots.filter((entry) => !staleSet.has(entry));
  }

  private async hashInstalled(id: string): Promise<string | undefined> {
    try {
      return await hashTree(path.join(this.installedRoot(), id));
    } catch {
      return undefined;
    }
  }

  private async gitCommit(spec: ConnectorSourceSpec): Promise<string | undefined> {
    if (!spec.gitUrl) return undefined;
    try {
      const { stdout } = await run("git", ["ls-remote", spec.gitUrl, spec.ref ?? "HEAD"], {
        timeout: this.timeoutMs,
      });
      return stdout.split("\n").find(Boolean)?.split(/\s+/)[0] || undefined;
    } catch {
      // 网络失败时退回内容哈希比较
      return undefined;
    }
  }

  private async latestVersion(
    spec: ConnectorSourceSpec,
    id: string,
  ): Promise<{ contentHash?: string; commit?: string }> {
    if (spec.gitUrl) {
      const commit = await this.gitCommit(spec);
      if (commit) return { commit };
    }
    return await this.withCandidates(spec, async (candidates) => {
      const match = candidates.find((entry) => entry.pkg.id === id);
      if (!match) {
        throw new ConnectorLibraryError(404, "CONNECTOR_NOT_FOUND", `connector missing in source: ${id}`);
      }
      return { contentHash: await hashTree(match.dir) };
    });
  }

  private candidateView(candidate: Candidate, spec: ConnectorSourceSpec): ConnectorView {
    return {
      id: candidate.pkg.id,
      kind: candidate.pkg.kind === "notify" ? "windows-notify" : "stdio",
      name: candidate.pkg.name,
      title: candidate.pkg.title,
      description: candidate.pkg.description,
      version: candidate.pkg.version,
      origin: "managed",
      enabled: false,
      trusted: false,
      state: "disabled",
      tools: candidate.pkg.tools,
      runtime: candidate.pkg.runtime,
      bridge: candidate.pkg.bridge,
      source: { kind: spec.kind, url: spec.displayUrl, ref: spec.ref, subdir: spec.subdir },
      lastError: "安装后需先信任并启用",
      botCount: 0,
    };
  }

  private async withCandidates<T>(
    spec: ConnectorSourceSpec,
    fn: (candidates: Candidate[]) => Promise<T>,
  ): Promise<T> {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-connector-"));
    try {
      return await fn(await this.collectCandidates(spec, workspace));
    } finally {
      await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async collectCandidates(spec: ConnectorSourceSpec, workspace: string): Promise<Candidate[]> {
    if (spec.kind === "file") {
      const file = path.join(workspace, "connector.json");
      await this.download(spec.url, file);
      const raw = await readFile(file, "utf8");
      const pkg = parseConnectorPackage(JSON.parse(raw));
      return pkg ? [{ dir: workspace, pkg, raw }] : [];
    }
    if (spec.kind === "git") {
      await assertAllowedUrl(new URL(spec.url), this.allowPrivateNetwork);
      const repo = path.join(workspace, "repo");
      await run(
        "git",
        [
          "clone",
          "--depth",
          "1",
          ...(spec.ref ? ["--branch", spec.ref] : []),
          spec.url,
          repo,
        ],
        { timeout: this.timeoutMs },
      );
      const dirs = await findConnectorDirs(repo, spec.subdir);
      return await this.readCandidates(dirs);
    }
    const archive = path.join(
      workspace,
      spec.kind === "github" ? "source.tar.gz" : "source." + (spec.url.toLowerCase().includes(".zip") ? "zip" : "tar.gz"),
    );
    await this.download(spec.url, archive);
    const stage = path.join(workspace, "stage");
    await mkdir(stage, { recursive: true, mode: 0o700 });
    // Git Bash 的 tar/unzip 会把 Windows 绝对路径里的 "C:" 当成远程主机；
    // 统一在归档所在目录执行，并传相对路径。
    const cwd = path.dirname(archive);
    const relativeArchive = path.basename(archive);
    const relativeStage = path.relative(cwd, stage).split(path.sep).join("/");
    try {
      if (/\.zip$/i.test(archive)) {
        await run("unzip", ["-q", relativeArchive, "-d", relativeStage], {
          cwd,
          timeout: this.timeoutMs,
        });
      } else {
        await run("tar", ["-xzf", relativeArchive, "-C", relativeStage], {
          cwd,
          timeout: this.timeoutMs,
        });
      }
    } catch (caught) {
      throw new ConnectorLibraryError(
        422,
        "CONNECTOR_SOURCE_INVALID",
        `extract failed: ${caught instanceof Error ? caught.message : String(caught)}`,
      );
    }
    await sanitizeTree(stage);
    const dirs = await findConnectorDirs(stage, spec.subdir);
    return await this.readCandidates(dirs);
  }

  private async readCandidates(dirs: string[]): Promise<Candidate[]> {
    const out: Candidate[] = [];
    for (const dir of dirs) {
      if (out.length >= 50) break;
      let raw: string;
      try {
        raw = await readFile(path.join(dir, "connector.json"), "utf8");
      } catch {
        continue;
      }
      const pkg = parseConnectorPackage(JSON.parse(raw));
      if (pkg) out.push({ dir, pkg, raw });
    }
    return out;
  }

  private async download(url: string, dest: string): Promise<void> {
    let current = new URL(url);
    for (let hop = 0; hop < 5; hop += 1) {
      await assertAllowedUrl(current, this.allowPrivateNetwork);
      const response = await this.fetcher(current, {
        redirect: "manual",
        headers: { "user-agent": "hl-agents-connector-installer" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) {
          throw new ConnectorLibraryError(422, "CONNECTOR_SOURCE_INVALID", "redirect without location");
        }
        current = new URL(location, current);
        continue;
      }
      if (!response.ok) {
        throw new ConnectorLibraryError(
          422,
          "CONNECTOR_SOURCE_INVALID",
          `download failed: HTTP ${response.status}`,
        );
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.byteLength > MAX_ARCHIVE_BYTES) {
        throw new ConnectorLibraryError(422, "CONNECTOR_SOURCE_INVALID", "archive exceeds 20MB");
      }
      await writeFile(dest, buffer, { mode: 0o600 });
      return;
    }
    throw new ConnectorLibraryError(422, "CONNECTOR_SOURCE_INVALID", "too many redirects");
  }

  private async resolveLocalDir(input: string, mustExist: boolean): Promise<string> {
    const expanded = expandHome(input.trim());
    if (!expanded) {
      throw new ConnectorLibraryError(422, "CONNECTOR_SOURCE_INVALID", "path is required");
    }
    if (!path.isAbsolute(expanded)) {
      throw new ConnectorLibraryError(
        422,
        "CONNECTOR_SOURCE_INVALID",
        "local dir must be an absolute path",
      );
    }
    const resolved = path.resolve(expanded);
    if (mustExist && !(await isDirectory(resolved))) {
      throw new ConnectorLibraryError(422, "CONNECTOR_SOURCE_INVALID", "local dir does not exist");
    }
    return resolved;
  }
}
