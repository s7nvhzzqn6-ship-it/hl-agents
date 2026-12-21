import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { assertAllowedUrl, parseSkillMarkdown, SkillRegistry } from "@hl/harness";
import {
  wslAvailable,
  wslDirectoryExists,
  wslDistro,
  wslHome,
  wslKeepAlive,
  wslLinuxToUnc,
  wslUncToLinux,
  type WorkspaceEnvironment,
} from "@hl/harness";
import type { ParsedSkill, SkillMeta, SkillRoot } from "@hl/harness";
import type {
  SkillInstallPreviewView,
  SkillInstallResultView,
  SkillLibraryView,
  SkillSourceView,
  SkillSummaryView,
  SkillUpdateView,
  SkillVersionView,
  SkillView,
} from "@hl/contracts";
import { atomicWriteJson, expandHome, normalizeSkillDirEntry } from "./settings.ts";

const run = promisify(execFile);

const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 50 * 1024 * 1024;
const MAX_EXTRACTED_FILES = 2_000;
const MAX_CANDIDATES = 50;
const MAX_SNAPSHOTS_PER_SKILL = 5;
const MAX_AUTHORED_PER_BOT = 20;
const MAX_AUTHORED_BODY = 8_000;
const MIN_AUTHORED_BODY = 80;
const AUTHORED_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/** 自建技能必须写清这五段，避免只沉淀一句泛泛的经验。 */
const AUTHORED_SECTIONS = ["触发条件", "前置检查", "步骤", "验证", "已知坑"] as const;
/** 技能会在未来任务里当指令读取；拒绝把“覆盖上层指令”的注入写进去。 */
const AUTHORED_FORBIDDEN =
  /忽略(之前|以上|前面)[^。\n]{0,12}(指令|要求)|ignore\s+(all\s+)?(previous|prior)\s+instructions|disregard\s+(all\s+)?(previous|prior)/i;
const DOWNLOAD_TIMEOUT_MS = 30_000;

export type SkillLibraryErrorCode =
  | "SKILL_NOT_FOUND"
  | "SKILL_CONFLICT"
  | "SKILL_LOCAL_CHANGES"
  | "SKILL_SOURCE_INVALID"
  | "SKILL_UPDATE_FAILED"
  | "SKILL_INVALID"
  | "SKILL_READONLY";

export class SkillLibraryError extends Error {
  readonly code: SkillLibraryErrorCode;

  constructor(code: SkillLibraryErrorCode, message: string) {
    super(message);
    this.name = "SkillLibraryError";
    this.code = code;
  }
}

export interface ManagedSkillRecord {
  name: string;
  description: string;
  triggers: string[];
  userInvocable: boolean;
  source: SkillSourceView;
  /** 自建技能的作者 Bot id；只有作者默认可见 */
  authoredBy?: string;
  /** 安装时的版本锚点；本地编辑不会改写它 */
  version: SkillVersionView;
  installedAt: string;
  updatedAt: string;
  /** 用户通过页面改过正文 */
  userEdited: boolean;
}

export interface SkillSnapshotRecord {
  name: string;
  /** 相对 skills root 的快照目录 */
  path: string;
  createdAt: string;
  version: SkillVersionView;
}

export interface SkillManifest {
  schemaVersion: 1;
  skills: ManagedSkillRecord[];
  localDirs: string[];
  /** WSL 环境的扫描目录（Linux 绝对路径） */
  wslLocalDirs: string[];
  snapshots: SkillSnapshotRecord[];
}

export interface SkillSourceSpec {
  kind: "github" | "git" | "archive" | "file";
  /** 展示用原始地址 */
  displayUrl: string;
  /** 下载地址或 git 克隆地址 */
  url: string;
  /** git 远端（github / git），用于 ls-remote */
  gitUrl?: string;
  ref?: string;
  subdir?: string;
}

interface Candidate {
  dir: string;
  raw: string;
  parsed: ParsedSkill;
  commit?: string;
}

export interface SkillLibraryOptions {
  /** 技能根目录；默认 ~/.hl/skills */
  root?: string;
  /** 测试可注入的 fetch */
  fetcher?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
  /** 仅测试/内网部署：允许从回环与私有地址下载 */
  allowPrivateNetwork?: boolean;
  /** 初始本地扫描目录；省略时使用 ~/.codebuddy/skills 与 <root>/local */
  localDirs?: string[];
  /** WSL 初始扫描目录（Linux 绝对路径）；省略时用发行版内 ~/.codebuddy/skills 与 ~/.hl/skills */
  wslLocalDirs?: string[];
  /** 测试可注入：宿主是否可用 WSL */
  wslSupported?: () => boolean;
}

function hashContent(text: string): string {
  return "sha256:" + createHash("sha256").update(text).digest("hex");
}

function normalizeRelative(value?: string): string | undefined {
  if (!value) return undefined;
  const parts = value.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.some((part) => part === "..")) {
    throw new SkillLibraryError("SKILL_SOURCE_INVALID", "subdir must not contain ..");
  }
  return parts.join("/") || undefined;
}

function decode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * 把用户输入的地址归一成可执行的来源：
 * GitHub 仓库/tree 子目录、通用 git URL、zip/tar.gz 直链、单个 SKILL.md。
 */
export function parseSkillSource(
  input: string,
  refOverride?: string,
  subdirOverride?: string,
): SkillSourceSpec {
  const trimmed = input.trim();
  if (!trimmed) throw new SkillLibraryError("SKILL_SOURCE_INVALID", "url is required");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new SkillLibraryError("SKILL_SOURCE_INVALID", "url must be an absolute http(s) url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new SkillLibraryError("SKILL_SOURCE_INVALID", "url must use http or https");
  }

  if (url.hostname === "github.com" || url.hostname === "www.github.com") {
    const segments = url.pathname.split("/").filter(Boolean);
    const owner = segments[0];
    const repo = segments[1]?.replace(/\.git$/i, "");
    if (!owner || !repo) {
      throw new SkillLibraryError("SKILL_SOURCE_INVALID", "github url must be /owner/repo");
    }
    let ref = refOverride;
    let subdir = subdirOverride;
    if (segments[2] === "tree" && segments[3]) {
      ref = refOverride ?? decode(segments[3]);
      subdir = subdirOverride ?? segments.slice(4).map(decode).join("/");
    } else if (segments[2] === "blob" && segments[3]) {
      ref = refOverride ?? decode(segments[3]);
      const rest = segments.slice(4).map(decode);
      if (rest[rest.length - 1]?.toLowerCase() === "skill.md") rest.pop();
      subdir = subdirOverride ?? rest.join("/");
    }
    const resolvedRef = ref?.trim() || "HEAD";
    const safeSubdir = normalizeRelative(subdir);
    const refPath = resolvedRef.split("/").map(encodeURIComponent).join("/");
    return {
      kind: "github",
      displayUrl: trimmed,
      url: `https://codeload.github.com/${owner}/${repo}/tar.gz/${refPath}`,
      gitUrl: `https://github.com/${owner}/${repo}.git`,
      ref: resolvedRef,
      subdir: safeSubdir,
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
  if (pathname.endsWith(".md")) {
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
  throw new SkillLibraryError(
    "SKILL_SOURCE_INVALID",
    "unsupported url: use github repo, git url, zip/tar.gz archive or a SKILL.md link",
  );
}

function defaultLocalDirs(root: string): string[] {
  return [path.join(os.homedir(), ".codebuddy", "skills"), path.join(root, "local")];
}

/** WSL 侧的默认扫描目录：与宿主对称，但都在发行版内 */
function defaultWslLocalDirs(): string[] {
  const home = wslHome();
  return [
    path.posix.join(home, ".codebuddy", "skills"),
    path.posix.join(home, ".hl", "skills"),
  ];
}

function normalizeManifest(raw: unknown, base: SkillManifest): SkillManifest {
  if (!raw || typeof raw !== "object") return base;
  const input = raw as Partial<SkillManifest>;
  const skills: ManagedSkillRecord[] = [];
  if (Array.isArray(input.skills)) {
    for (const item of input.skills) {
      const record = normalizeRecord(item);
      if (record && !skills.some((entry) => entry.name === record.name)) skills.push(record);
    }
  }
  const localDirs = Array.isArray(input.localDirs)
    ? [
        ...new Set(
          input.localDirs.filter(
            (value): value is string => typeof value === "string" && path.isAbsolute(value),
          ),
        ),
      ]
    : base.localDirs;
  const snapshots: SkillSnapshotRecord[] = [];
  if (Array.isArray(input.snapshots)) {
    for (const item of input.snapshots) {
      const raw = item as Partial<SkillSnapshotRecord> | undefined;
      if (!raw || typeof raw.name !== "string" || typeof raw.path !== "string") continue;
      snapshots.push({
        name: raw.name,
        path: raw.path,
        createdAt: typeof raw.createdAt === "string" ? raw.createdAt : new Date(0).toISOString(),
        version: normalizeVersion(raw.version),
      });
    }
  }
  // WSL 目录必须是 Linux 绝对路径；旧清单没有该字段时沿用默认值
  const wslLocalDirs = Array.isArray(input.wslLocalDirs)
    ? [
        ...new Set(
          input.wslLocalDirs.filter(
            (value): value is string => typeof value === "string" && value.startsWith("/"),
          ),
        ),
      ]
    : base.wslLocalDirs;
  return { schemaVersion: 1, skills, localDirs, wslLocalDirs, snapshots };
}

function normalizeVersion(raw: unknown): SkillVersionView {
  const input = (raw && typeof raw === "object" ? raw : {}) as Partial<SkillVersionView>;
  return {
    commit: typeof input.commit === "string" && input.commit ? input.commit : undefined,
    contentHash:
      typeof input.contentHash === "string" && input.contentHash ? input.contentHash : undefined,
  };
}

function isSourceKind(value: unknown): value is SkillSourceView["kind"] {
  return (
    value === "github" ||
    value === "git" ||
    value === "archive" ||
    value === "file" ||
    value === "local" ||
    value === "authored" ||
    value === "imported"
  );
}

function normalizeRecord(raw: unknown): ManagedSkillRecord | null {
  const input = (raw && typeof raw === "object" ? raw : {}) as Partial<ManagedSkillRecord>;
  if (typeof input.name !== "string" || !input.name.trim()) return null;
  const source = input.source as Partial<SkillSourceView> | undefined;
  if (!source || typeof source.url !== "string" || !isSourceKind(source.kind)) return null;
  const now = new Date().toISOString();
  return {
    name: input.name.trim(),
    description: typeof input.description === "string" ? input.description : "",
    triggers: Array.isArray(input.triggers)
      ? input.triggers.filter((item): item is string => typeof item === "string")
      : [],
    userInvocable: input.userInvocable !== false,
    source: {
      kind: source.kind,
      url: source.url,
      ref: typeof source.ref === "string" ? source.ref : undefined,
      subdir: typeof source.subdir === "string" ? source.subdir : undefined,
    },
    authoredBy:
      typeof input.authoredBy === "string" && input.authoredBy.trim()
        ? input.authoredBy.trim()
        : undefined,
    version: normalizeVersion(input.version),
    installedAt: typeof input.installedAt === "string" ? input.installedAt : now,
    updatedAt: typeof input.updatedAt === "string" ? input.updatedAt : now,
    userEdited: input.userEdited === true,
  };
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

/** 解压后清理非普通文件（符号链接、设备文件），并限制体积与数量 */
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
        throw new SkillLibraryError(
          "SKILL_SOURCE_INVALID",
          "archive is too large after extraction",
        );
      }
    }
  };
  await walk(root);
}

/** 递归找含 SKILL.md 的目录；找到后不再向下，限制深度与数量 */
async function findSkillDirs(root: string, subdir?: string): Promise<string[]> {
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
    // GitHub tarball 解压后通常有一层 repo-ref/ 目录
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    const hasSkill = entries.some((entry) => entry.isFile() && entry.name === "SKILL.md");
    const dirs = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."));
    if (!hasSkill && dirs.length === 1) base = path.join(root, dirs[0]!.name);
  }

  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > 5 || found.length >= MAX_CANDIDATES) return;
    const info = await stat(path.join(dir, "SKILL.md")).catch(() => null);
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

function candidateWhenToUse(meta: ParsedSkill["meta"]): string {
  const cue = meta.triggers.slice(0, 3).join(" / ") || meta.description || meta.name;
  return cue.length <= 20 ? cue : cue.slice(0, 19) + "…";
}

function versionChanged(current: SkillVersionView, latest: SkillVersionView): boolean {
  if (current.commit && latest.commit) return current.commit !== latest.commit;
  if (current.contentHash && latest.contentHash) return current.contentHash !== latest.contentHash;
  return false;
}

function validateAuthored(input: {
  name: string;
  description: string;
  triggers: string[];
  body: string;
}): void {
  if (!AUTHORED_NAME_RE.test(input.name)) {
    throw new SkillLibraryError(
      "SKILL_INVALID",
      "skill name must be 1-64 chars: a-z, 0-9, dot, underscore or hyphen",
    );
  }
  const description = input.description.trim();
  if (!description) throw new SkillLibraryError("SKILL_INVALID", "description is required");
  if (description.length > 200) {
    throw new SkillLibraryError("SKILL_INVALID", "description must be at most 200 chars");
  }
  if (input.triggers.length < 1 || input.triggers.length > 8) {
    throw new SkillLibraryError("SKILL_INVALID", "triggers must contain 1-8 items");
  }
  for (const trigger of input.triggers) {
    const text = trigger.trim();
    if (!text || text.length > 40) {
      throw new SkillLibraryError("SKILL_INVALID", "each trigger must be 1-40 chars");
    }
  }
  const body = input.body.trim();
  if (body.length < MIN_AUTHORED_BODY || body.length > MAX_AUTHORED_BODY) {
    throw new SkillLibraryError(
      "SKILL_INVALID",
      `skill body must be ${MIN_AUTHORED_BODY}-${MAX_AUTHORED_BODY} chars`,
    );
  }
  if (AUTHORED_FORBIDDEN.test(body)) {
    throw new SkillLibraryError(
      "SKILL_INVALID",
      "skill body contains instruction-override text; keep it as reference material",
    );
  }
  const missing = AUTHORED_SECTIONS.filter((section) => !body.includes(section));
  if (missing.length > 0) {
    throw new SkillLibraryError(
      "SKILL_INVALID",
      "skill body must include sections: " + missing.join(" / "),
    );
  }
}

/** 用 JSON 字符串作为 YAML 标量，避免中文、引号和冒号破坏 frontmatter。 */
function composeAuthoredMarkdown(input: {
  botId: string;
  name: string;
  description: string;
  triggers: string[];
  body: string;
}): string {
  const lines = [
    "---",
    "name: " + JSON.stringify(input.name),
    "description: " + JSON.stringify(input.description.trim()),
    "triggers:",
  ];
  for (const trigger of input.triggers) {
    lines.push("  - " + JSON.stringify(trigger.trim()));
  }
  lines.push('authored-by: ' + JSON.stringify(input.botId));
  lines.push("user-invocable: true");
  lines.push("---");
  lines.push("");
  lines.push(input.body.trim());
  lines.push("");
  return lines.join("\n");
}

/** 单个远端连接的技能上下文：fs / 扫描目录 / 注册表彼此隔离 */
interface RemoteSkillContext {
  fs: import("@hl/harness").WorkspaceFs;
  rootsProvider: () => Promise<import("@hl/harness").SkillRoot[]>;
  roots: import("@hl/harness").SkillRoot[];
  registry: SkillRegistry;
}

export class SkillLibrary {
  readonly root: string;
  readonly registry: SkillRegistry;
  /** WSL 侧注册表：只读扫描发行版内目录，全部按 local 来源处理 */
  readonly wslRegistry: SkillRegistry;

  private readonly fetcher: typeof fetch;
  private readonly now: () => Date;
  private readonly timeoutMs: number;
  private readonly allowPrivateNetwork: boolean;
  private readonly initialLocalDirs: string[];
  private readonly initialWslLocalDirs?: string[];
  private readonly wslSupportedProbe: () => boolean;
  private wslSupportedCache: boolean | undefined;
  private wslDirsConfigured = false;
  private wslDefaultsCache?: string[];
  private manifest: SkillManifest | null = null;
  /** 按环境 + 连接 + 目录集合缓存的 Bot 专属注册表；无专属目录时直接复用全局注册表 */
  private readonly profileRegistries = new Map<string, SkillRegistry>();
  /** 同一技能的写入串行化，避免 agent 与页面并发改写互相覆盖 */
  private readonly writeChains = new Map<string, Promise<unknown>>();
  private scannedAt = new Date().toISOString();

  constructor(options: SkillLibraryOptions = {}) {
    this.root = options.root ?? path.join(os.homedir(), ".hl", "skills");
    this.fetcher = options.fetcher ?? fetch;
    this.now = options.now ?? (() => new Date());
    this.timeoutMs = options.timeoutMs ?? DOWNLOAD_TIMEOUT_MS;
    this.allowPrivateNetwork = options.allowPrivateNetwork === true;
    this.initialLocalDirs = options.localDirs ?? defaultLocalDirs(this.root);
    // 默认 WSL 目录要调用 wslHome()，会在构造时拉起 WSL；改为首次访问 WSL 时再算
    this.initialWslLocalDirs = options.wslLocalDirs;
    this.wslSupportedProbe = options.wslSupported ?? wslAvailable;
    this.registry = new SkillRegistry({ roots: async () => this.roots() });
    this.wslRegistry = new SkillRegistry({ roots: async () => this.wslRoots() });
  }

  /** 按 connectionId 隔离的远端技能上下文 */
  private readonly remoteContexts = new Map<string, RemoteSkillContext>();
  /** 最近一次配置的默认连接；全局技能页在未指定连接时用它 */
  private activeRemoteId?: string;

  /** 刷新指定连接的远端技能注册表；省略 connectionId 时用默认连接 */
  async refreshRemoteRegistry(connectionId?: string): Promise<void> {
    const ctx = this.remoteContextFor(connectionId);
    if (!ctx) return;
    // 先解析扫描目录再刷新，避免 registry 读到尚未回填的空 roots
    const resolved = await ctx.rootsProvider();
    ctx.roots.splice(0, ctx.roots.length, ...resolved);
    await ctx.registry.refresh();
  }

  /**
   * 配置某个远端连接的技能扫描：由宿主在连接扫描后调用。
   * 传 undefined 表示清空全部远端上下文（连接被删除/无连接时）。
   * 不同连接拥有独立的 fs、roots 与 registry，切换 Bot 的连接不会再串台。
   */
  configureRemote(
    connectionId: string,
    config: {
      fs: import("@hl/harness").WorkspaceFs;
      roots: () => Promise<import("@hl/harness").SkillRoot[]>;
    },
  ): void;
  configureRemote(connectionId: undefined, config: undefined): void;
  configureRemote(
    connectionId: string | undefined,
    config:
      | {
          fs: import("@hl/harness").WorkspaceFs;
          roots: () => Promise<import("@hl/harness").SkillRoot[]>;
        }
      | undefined,
  ): void {
    if (!connectionId || !config) {
      this.remoteContexts.clear();
      this.activeRemoteId = undefined;
      this.clearRemoteProfileRegistries();
      return;
    }
    const roots: import("@hl/harness").SkillRoot[] = [];
    // registry 的 roots 回调按引用读取共享数组：refreshRemoteRegistry 先解析再替换内容，
    // 回填后无需重建 registry；Bot 专属注册表也复用同一份 roots。
    const rootsNow = async (): Promise<import("@hl/harness").SkillRoot[]> => roots;
    const registry = new SkillRegistry({ fs: config.fs, roots: rootsNow });
    this.remoteContexts.set(connectionId, {
      fs: config.fs,
      rootsProvider: config.roots,
      roots,
      registry,
    });
    this.activeRemoteId = connectionId;
    this.clearRemoteProfileRegistries(connectionId);
  }

  /** 移除某个连接的远端上下文（连接删除时） */
  removeRemote(connectionId: string): void {
    this.remoteContexts.delete(connectionId);
    if (this.activeRemoteId === connectionId) {
      this.activeRemoteId = [...this.remoteContexts.keys()][0];
    }
    this.clearRemoteProfileRegistries(connectionId);
  }

  /** 是否已有该连接的远端技能上下文 */
  hasRemote(connectionId: string | undefined): boolean {
    return Boolean(connectionId && this.remoteContexts.has(connectionId));
  }

  /** 当前默认连接 id（全局技能页展示用） */
  remoteDefaultId(): string | undefined {
    return this.activeRemoteId;
  }

  private remoteContextFor(connectionId?: string): RemoteSkillContext | undefined {
    if (connectionId) return this.remoteContexts.get(connectionId);
    return this.activeRemoteId ? this.remoteContexts.get(this.activeRemoteId) : undefined;
  }

  private clearRemoteProfileRegistries(connectionId?: string): void {
    if (!connectionId) {
      for (const key of [...this.profileRegistries.keys()]) {
        if (key.startsWith("remote\u0000")) this.profileRegistries.delete(key);
      }
      return;
    }
    const prefix = `remote\u0000${connectionId}\u0000`;
    for (const key of [...this.profileRegistries.keys()]) {
      if (key.startsWith(prefix)) this.profileRegistries.delete(key);
    }
  }

  /** 当前生效的 WSL 扫描目录；默认值只在第一次真正访问 WSL 时计算 */
  private wslLocalDirs(): string[] {
    // manifest 里已经落盘过目录时以它为准，否则显式传入的初始值会盖掉增删结果
    if (this.wslDirsConfigured && this.manifest) return this.manifest.wslLocalDirs;
    if (this.initialWslLocalDirs) return this.initialWslLocalDirs;
    this.wslDefaultsCache ??= defaultWslLocalDirs();
    return this.wslDefaultsCache;
  }

  /** 进入应用后再预热 WSL：保活发行版并刷新 WSL 技能注册表 */
  async warmWsl(): Promise<void> {
    if (!this.wslSupported()) return;
    wslKeepAlive();
    await this.wslRegistry.refresh();
    await this.refreshProfileRegistries();
  }

  /** 按运行环境取对应注册表；remote 时按 connectionId 隔离 */
  registryFor(environment: WorkspaceEnvironment, connectionId?: string): SkillRegistry {
    if (environment === "remote") {
      return this.remoteContextFor(connectionId)?.registry ?? this.emptyRemoteRegistry();
    }
    return environment === "wsl" ? this.wslRegistry : this.registry;
  }

  /** 空远端注册表：无连接或连接尚未扫描时返回，不重复创建 */
  private readonly emptyRemote = new SkillRegistry({ roots: async () => [] });
  private emptyRemoteRegistry(): SkillRegistry {
    return this.emptyRemote;
  }

  /**
   * Bot 专属注册表：全局目录在前，专属目录追加在后。
   * 同名技能沿用 first-wins，保证受管 / 全局技能优先，Bot 目录只做补充。
   * remote 环境必须带 connectionId，专属目录才会落在对应连接的 fs 上。
   */
  registryForProfile(
    dirs: readonly string[],
    environment: WorkspaceEnvironment,
    connectionId?: string,
  ): SkillRegistry {
    if (dirs.length === 0) return this.registryFor(environment, connectionId);
    const key =
      environment === "remote"
        ? `remote\u0000${connectionId ?? ""}\u0000${dirs.join("\u0000")}`
        : `${environment}\u0000${dirs.join("\u0000")}`;
    const cached = this.profileRegistries.get(key);
    if (cached) return cached;
    const context = environment === "remote" ? this.remoteContextFor(connectionId) : undefined;
    const registry = new SkillRegistry({
      ...(context ? { fs: context.fs } : {}),
      roots: async () => {
        const base = await (() => {
          if (environment === "wsl") return this.wslRoots();
          if (environment === "remote") {
            return context ? context.roots : [];
          }
          return this.roots();
        })();
        const seen = new Set(base.map((root) => root.dir));
        const extra: SkillRoot[] = [];
        for (const dir of dirs) {
          const rootDir = environment === "wsl" ? wslLinuxToUnc(dir, wslDistro()) : dir;
          if (!rootDir || seen.has(rootDir)) continue;
          seen.add(rootDir);
          extra.push({ dir: rootDir, origin: "local" });
        }
        return [...base, ...extra];
      },
    });
    this.profileRegistries.set(key, registry);
    return registry;
  }

  /** 校验并归一化 Bot 专属扫描目录；输入必须全部合法 */
  async resolveBotSkillDirs(
    value: unknown,
    environment: WorkspaceEnvironment,
  ): Promise<string[]> {
    if (!Array.isArray(value)) {
      throw new SkillLibraryError("SKILL_SOURCE_INVALID", "skillDirs must be a string array");
    }
    const out: string[] = [];
    for (const item of value) {
      if (typeof item !== "string" || !item.trim()) {
        throw new SkillLibraryError("SKILL_SOURCE_INVALID", "skill dir must be a non-empty string");
      }
      const dir = normalizeSkillDirEntry(item, environment);
      if (!dir) {
        throw new SkillLibraryError(
          "SKILL_SOURCE_INVALID",
          environment === "wsl"
            ? "WSL skill dir must be an absolute Linux path"
            : "skill dir must be an absolute path",
        );
      }
      if (environment === "wsl") {
        if (!this.wslSupported()) {
          throw new SkillLibraryError("SKILL_SOURCE_INVALID", "当前宿主没有可用的 WSL");
        }
        if (!wslDirectoryExists(dir, wslDistro())) {
          throw new SkillLibraryError("SKILL_SOURCE_INVALID", `WSL 技能目录不存在：${dir}`);
        }
      } else if (!(await isDirectory(dir))) {
        throw new SkillLibraryError("SKILL_SOURCE_INVALID", `技能目录不存在：${dir}`);
      }
      if (!out.includes(dir)) out.push(dir);
    }
    return out;
  }

  /** 宿主是否可用 WSL；探测一次后缓存 */
  wslSupported(): boolean {
    if (this.wslSupportedCache === undefined) {
      this.wslSupportedCache = this.wslSupportedProbe();
    }
    return this.wslSupportedCache;
  }

  async init(): Promise<void> {
    await mkdir(this.installedRoot(), { recursive: true, mode: 0o700 });
    await mkdir(path.join(this.root, "local"), { recursive: true, mode: 0o700 });
    await mkdir(this.snapshotRoot(), { recursive: true, mode: 0o700 });
    const manifest = await this.loadManifest();
    if (await this.pruneMissing(manifest)) await this.saveManifest();
    // 启动只扫描 Windows 技能；WSL 等进入应用后再预热，避免启动等 WSL 冷启动
    await this.refreshWindowsRegistries();
  }

  async refresh(): Promise<SkillLibraryView> {
    const manifest = await this.loadManifest();
    const pruned = await this.pruneMissing(manifest);
    await this.refreshAllRegistries();
    this.scannedAt = this.now().toISOString();
    if (pruned) await this.saveManifest();
    return this.view(manifest);
  }

  /** 全局技能变更后同步刷新所有 Bot 专属注册表，避免它们看到旧菜单 */
  private async refreshProfileRegistries(): Promise<void> {
    await Promise.all([...this.profileRegistries.values()].map((registry) => registry.refresh()));
  }

  private async refreshWindowsRegistries(): Promise<void> {
    await this.registry.refresh();
    await this.refreshProfileRegistries();
  }

  private async refreshWslRegistries(): Promise<void> {
    await this.wslRegistry.refresh();
    await this.refreshProfileRegistries();
  }

  private async refreshAllRegistries(): Promise<void> {
    await Promise.all([
      this.registry.refresh(),
      this.wslRegistry.refresh(),
      ...[...this.profileRegistries.values()].map((registry) => registry.refresh()),
    ]);
  }

  async view(manifest?: SkillManifest): Promise<SkillLibraryView> {
    const data = manifest ?? (await this.loadManifest());
    return {
      skills: this.registry.list().map((meta) => this.summaryFor(meta, data)),
      localDirs: [...data.localDirs],
      warnings: this.registry.warningList(),
      scannedAt: this.scannedAt,
    };
  }

  /** WSL 侧视图：目录以 Linux 路径展示，技能一律只读 */
  async viewWsl(manifest?: SkillManifest): Promise<SkillLibraryView> {
    const data = manifest ?? (await this.loadManifest());
    return {
      skills: this.wslRegistry.list().map((meta) => this.summaryFor(meta, data)),
      localDirs: this.wslSupported() ? this.wslLocalDirs() : [...data.wslLocalDirs],
      warnings: this.wslRegistry.warningList(),
      scannedAt: this.scannedAt,
    };
  }

  /** remote 侧技能详情：经指定连接的远端 fs 读取 SKILL.md，只读 */
  async detailRemote(name: string, connectionId?: string): Promise<SkillView> {
    const context = this.remoteContextFor(connectionId);
    const meta = context?.registry.list().find((skill) => skill.name === name);
    if (!meta) throw new SkillLibraryError("SKILL_NOT_FOUND", `skill not found: ${name}`);
    if (!context) throw new SkillLibraryError("SKILL_NOT_FOUND", "remote is not configured");
    let content: string;
    try {
      content = await context.fs.readFile(meta.path, "utf8");
    } catch {
      throw new SkillLibraryError("SKILL_NOT_FOUND", `skill file is missing: ${name}`);
    }
    const parsed = parseSkillMarkdown(content);
    const body = parsed?.body ?? content;
    return {
      ...this.summaryFor(meta, await this.loadManifest()),
      content,
      body,
      dir: meta.dir,
    };
  }

  /** remote 侧视图：技能只读，目录为远端绝对路径；省略 connectionId 用默认连接 */
  async viewRemote(connectionId?: string): Promise<SkillLibraryView> {
    const context = this.remoteContextFor(connectionId);
    if (!context) {
      return { skills: [], localDirs: [], warnings: [], scannedAt: this.scannedAt };
    }
    const data = await this.loadManifest();
    return {
      skills: context.registry.list().map((meta) => this.summaryFor(meta, data)),
      localDirs: context.roots.map((root) => root.dir),
      warnings: context.registry.warningList(),
      scannedAt: this.scannedAt,
    };
  }

  /** WSL 侧技能详情：只读，目录转回 Linux 路径便于展示 */
  async detailWsl(name: string): Promise<SkillView> {
    const meta = this.wslRegistry.list().find((skill) => skill.name === name);
    if (!meta) throw new SkillLibraryError("SKILL_NOT_FOUND", `skill not found: ${name}`);
    let content: string;
    try {
      content = await readFile(meta.path, "utf8");
    } catch {
      throw new SkillLibraryError("SKILL_NOT_FOUND", `skill file is missing: ${name}`);
    }
    const parsed = parseSkillMarkdown(content);
    return {
      ...this.summaryFor(meta, await this.loadManifest()),
      content,
      body: parsed?.body ?? "",
      dir: wslUncToLinux(meta.dir) ?? meta.dir,
    };
  }

  async addWslLocalDir(input: string): Promise<SkillLibraryView> {
    const dir = this.resolveWslLocalDir(input, true);
    const manifest = await this.loadManifest();
    const current = this.wslLocalDirs();
    if (!current.includes(dir)) {
      // 首次改动时把懒计算的默认目录一起落盘，避免新增后默认目录丢失
      manifest.wslLocalDirs = [...current, dir];
      this.wslDirsConfigured = true;
      await this.saveManifest();
    }
    await this.refreshWslRegistries();
    return this.viewWsl(manifest);
  }

  async removeWslLocalDir(input: string): Promise<SkillLibraryView> {
    const dir = this.resolveWslLocalDir(input, false);
    const manifest = await this.loadManifest();
    const current = this.wslLocalDirs();
    const next = current.filter((entry) => entry !== dir);
    if (next.length !== current.length) {
      // 默认目录也要显式落盘为空/剩余项，否则重新计算时还会回来
      manifest.wslLocalDirs = next;
      this.wslDirsConfigured = true;
      await this.saveManifest();
    }
    await this.refreshWslRegistries();
    return this.viewWsl(manifest);
  }

  async detail(name: string): Promise<SkillView> {
    const meta = this.registry.list().find((skill) => skill.name === name);
    if (!meta) throw new SkillLibraryError("SKILL_NOT_FOUND", `skill not found: ${name}`);
    let content: string;
    try {
      content = await readFile(meta.path, "utf8");
    } catch {
      throw new SkillLibraryError("SKILL_NOT_FOUND", `skill file is missing: ${name}`);
    }
    const parsed = parseSkillMarkdown(content);
    return {
      ...this.summaryFor(meta, await this.loadManifest()),
      content,
      body: parsed?.body ?? "",
      dir: meta.dir,
    };
  }

  /** 预览：下载并解析，但不写入；confirm 后走 install */
  async install(input: {
    url: string;
    ref?: string;
    subdir?: string;
    confirm?: boolean;
  }): Promise<SkillInstallPreviewView | SkillInstallResultView> {
    const spec = parseSkillSource(input.url, input.ref, input.subdir);
    return await this.withCandidates(spec, async (candidates) => {
      if (!input.confirm) {
        return {
          skills: candidates.map((candidate) => this.candidateSummary(candidate, spec)),
          warnings: candidates.length === 0 ? ["no SKILL.md found in source"] : [],
        } satisfies SkillInstallPreviewView;
      }
      return await this.installCandidates(spec, candidates);
    });
  }

  async addLocalDir(input: string): Promise<SkillLibraryView> {
    const dir = await this.resolveLocalDir(input, true);
    const manifest = await this.loadManifest();
    if (!manifest.localDirs.includes(dir)) {
      manifest.localDirs.push(dir);
      await this.saveManifest();
    }
    await this.refreshWindowsRegistries();
    return this.view(manifest);
  }

  async removeLocalDir(input: string): Promise<SkillLibraryView> {
    const dir = await this.resolveLocalDir(input, false);
    const manifest = await this.loadManifest();
    const next = manifest.localDirs.filter((entry) => entry !== dir);
    if (next.length !== manifest.localDirs.length) {
      manifest.localDirs = next;
      await this.saveManifest();
    }
    await this.refreshWindowsRegistries();
    return this.view(manifest);
  }

  async checkUpdates(): Promise<SkillUpdateView[]> {
    const manifest = await this.loadManifest();
    const out: SkillUpdateView[] = [];
    for (const record of manifest.skills) {
      // 自建技能没有远端来源，不参与更新检查。
      if (record.source.kind === "authored") continue;
      try {
        const latest = await this.latestVersion(record);
        out.push({
          name: record.name,
          current: record.version,
          latest,
          changed: versionChanged(record.version, latest),
        });
      } catch (error) {
        out.push({
          name: record.name,
          current: record.version,
          changed: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    return out;
  }

  async update(name: string, force = false): Promise<SkillSummaryView> {
    const manifest = await this.loadManifest();
    const record = manifest.skills.find((entry) => entry.name === name);
    if (!record) throw new SkillLibraryError("SKILL_NOT_FOUND", `skill is not managed: ${name}`);
    if (record.source.kind === "authored") {
      throw new SkillLibraryError(
        "SKILL_READONLY",
        "self-authored skills are updated through skill_author, not a remote source",
      );
    }
    const localHash = await this.hashInstalled(name);
    if (!force && (record.userEdited || (localHash && localHash !== record.version.contentHash))) {
      throw new SkillLibraryError(
        "SKILL_LOCAL_CHANGES",
        "skill has local changes; confirm force to overwrite",
      );
    }
    const spec = parseSkillSource(record.source.url, record.source.ref, record.source.subdir);
    const updated = await this.withCandidates(spec, async (candidates) => {
      const candidate = candidates.find((entry) => entry.parsed.meta.name === name);
      if (!candidate) {
        throw new SkillLibraryError(
          "SKILL_UPDATE_FAILED",
          `skill "${name}" no longer exists in source`,
        );
      }
      await this.snapshot(manifest, record);
      const target = path.join(this.installedRoot(), name);
      const tmp = path.join(this.installedRoot(), `.tmp-${name}-${randomUUID()}`);
      const backup = path.join(this.installedRoot(), `.old-${name}-${randomUUID()}`);
      await cp(candidate.dir, tmp, { recursive: true });
      await sanitizeTree(tmp);
      const moved = await pathExists(target);
      if (moved) await rename(target, backup);
      try {
        await rename(tmp, target);
      } catch (error) {
        if (moved) await rename(backup, target).catch(() => undefined);
        await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
        throw new SkillLibraryError(
          "SKILL_UPDATE_FAILED",
          error instanceof Error ? error.message : String(error),
        );
      }
      await rm(backup, { recursive: true, force: true }).catch(() => undefined);
      record.description = candidate.parsed.meta.description;
      record.triggers = candidate.parsed.meta.triggers;
      record.userInvocable = candidate.parsed.meta.userInvocable;
      record.version = {
        commit: candidate.commit,
        contentHash: hashContent(candidate.raw),
      };
      record.updatedAt = this.now().toISOString();
      record.userEdited = false;
      return candidate.parsed.meta.name;
    });
    await this.saveManifest();
    await this.refreshWindowsRegistries();
    const meta = this.registry.list().find((entry) => entry.name === updated);
    if (!meta) throw new SkillLibraryError("SKILL_UPDATE_FAILED", `skill missing after update: ${name}`);
    return this.summaryFor(meta, manifest);
  }

  /** 技能快照数；设置页用于判断自建技能能否回滚。 */
  async snapshotCount(name: string): Promise<number> {
    const manifest = await this.loadManifest();
    return manifest.snapshots.filter((entry) => entry.name === name).length;
  }

  async rollback(name: string): Promise<SkillSummaryView> {
    const manifest = await this.loadManifest();
    const record = manifest.skills.find((entry) => entry.name === name);
    if (!record) throw new SkillLibraryError("SKILL_NOT_FOUND", `skill is not managed: ${name}`);
    const snapshots = manifest.snapshots
      .filter((entry) => entry.name === name)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const latest = snapshots[0];
    if (!latest) throw new SkillLibraryError("SKILL_UPDATE_FAILED", "no snapshot to roll back to");
    const source = path.join(this.root, latest.path);
    if (!(await isDirectory(source))) {
      throw new SkillLibraryError("SKILL_UPDATE_FAILED", "snapshot directory is missing");
    }
    const target = path.join(this.installedRoot(), name);
    const tmp = path.join(this.installedRoot(), `.tmp-${name}-${randomUUID()}`);
    const backup = path.join(this.installedRoot(), `.old-${name}-${randomUUID()}`);
    await cp(source, tmp, { recursive: true });
    await sanitizeTree(tmp);
    const moved = await pathExists(target);
    if (moved) await rename(target, backup);
    try {
      await rename(tmp, target);
    } catch (error) {
      if (moved) await rename(backup, target).catch(() => undefined);
      await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
      throw new SkillLibraryError(
        "SKILL_UPDATE_FAILED",
        error instanceof Error ? error.message : String(error),
      );
    }
    await rm(backup, { recursive: true, force: true }).catch(() => undefined);
    record.version = latest.version;
    record.updatedAt = this.now().toISOString();
    record.userEdited = false;
    await this.saveManifest();
    await this.refreshWindowsRegistries();
    const meta = this.registry.list().find((entry) => entry.name === name);
    if (!meta) throw new SkillLibraryError("SKILL_UPDATE_FAILED", `skill missing after rollback: ${name}`);
    return this.summaryFor(meta, manifest);
  }

  async uninstall(name: string): Promise<void> {
    const manifest = await this.loadManifest();
    const record = manifest.skills.find((entry) => entry.name === name);
    if (!record) {
      throw new SkillLibraryError("SKILL_READONLY", "only managed skills can be uninstalled");
    }
    await rm(path.join(this.installedRoot(), name), { recursive: true, force: true });
    manifest.skills = manifest.skills.filter((entry) => entry.name !== name);
    await this.saveManifest();
    await this.refreshWindowsRegistries();
  }

  async writeContent(name: string, content: string): Promise<SkillView> {
    const meta = this.registry.list().find((skill) => skill.name === name);
    if (!meta) throw new SkillLibraryError("SKILL_NOT_FOUND", `skill not found: ${name}`);
    if (meta.origin !== "managed") {
      throw new SkillLibraryError("SKILL_READONLY", "local skills are read-only");
    }
    if (!content.trim()) throw new SkillLibraryError("SKILL_INVALID", "content is empty");
    const parsed = parseSkillMarkdown(content);
    if (!parsed) throw new SkillLibraryError("SKILL_INVALID", "invalid SKILL.md frontmatter");
    if (parsed.meta.name !== name) {
      throw new SkillLibraryError("SKILL_INVALID", "frontmatter name must not change");
    }
    const manifest = await this.loadManifest();
    const record = manifest.skills.find((entry) => entry.name === name);
    // 自建技能的归属写在 frontmatter 里；页面编辑不能把它改丢，否则可见性会变化。
    if (record?.source.kind === "authored") {
      if (!record.authoredBy || parsed.meta.authoredBy !== record.authoredBy) {
        throw new SkillLibraryError(
          "SKILL_INVALID",
          "authored-by must stay unchanged for a self-authored skill",
        );
      }
      await this.snapshot(manifest, record);
    }
    await writeFile(meta.path, content, { mode: 0o600 });
    if (record) {
      record.description = parsed.meta.description;
      record.triggers = parsed.meta.triggers;
      record.userInvocable = parsed.meta.userInvocable;
      record.userEdited = true;
      record.updatedAt = this.now().toISOString();
      await this.saveManifest();
    }
    await this.refreshWindowsRegistries();
    return await this.detail(name);
  }

  /** 自建技能归属；过滤其他 Bot 的私有技能时用，读的是 frontmatter，不依赖 manifest。 */
  authoredByOf(name: string): string | undefined {
    return this.registry.list().find((skill) => skill.name === name)?.authoredBy;
  }

  async listAuthored(botId: string): Promise<SkillSummaryView[]> {
    await this.refreshWindowsRegistries();
    const manifest = await this.loadManifest();
    return this.registry
      .list()
      .filter((meta) => meta.authoredBy === botId)
      .map((meta) => this.summaryFor(meta, manifest))
      .map((view) => ({ ...view, enabledBots: 0 }));
  }

  /**
   * 创建一个受管的自建技能。与远程安装共用 installed 目录和 manifest，
   * 但来源是 authored，且 frontmatter 记录作者 Bot，默认只对作者可见。
   */
  async createAuthored(input: {
    botId: string;
    name: string;
    description: string;
    triggers: string[];
    body: string;
  }): Promise<SkillSummaryView> {
    const name = input.name.trim();
    return await this.serialWrite(name, async () => {
      await this.refreshWindowsRegistries();
      validateAuthored({
        name,
        description: input.description,
        triggers: input.triggers,
        body: input.body,
      });
      const manifest = await this.loadManifest();
      if (
        manifest.skills.some((entry) => entry.name === name) ||
        this.registry.list().some((meta) => meta.name === name)
      ) {
        throw new SkillLibraryError("SKILL_CONFLICT", `skill already exists: ${name}`);
      }
      const authored = manifest.skills.filter((entry) => entry.authoredBy === input.botId).length;
      if (authored >= MAX_AUTHORED_PER_BOT) {
        throw new SkillLibraryError(
          "SKILL_INVALID",
          `each bot can author at most ${MAX_AUTHORED_PER_BOT} skills`,
        );
      }
      const content = composeAuthoredMarkdown({ ...input, name });
      const dir = path.join(this.installedRoot(), name);
      const file = path.join(dir, "SKILL.md");
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeFile(file, content, { mode: 0o600 });
      const now = this.now().toISOString();
      manifest.skills.push({
        name,
        description: input.description.trim(),
        triggers: input.triggers.map((trigger) => trigger.trim()),
        userInvocable: true,
        source: { kind: "authored", url: "authored://" + input.botId + "/" + name },
        authoredBy: input.botId,
        version: { contentHash: hashContent(content) },
        installedAt: now,
        updatedAt: now,
        userEdited: false,
      });
      await this.saveManifest();
      await this.refreshWindowsRegistries();
      const meta = this.registry.list().find((entry) => entry.name === name);
      if (!meta) throw new SkillLibraryError("SKILL_UPDATE_FAILED", `skill missing after create: ${name}`);
      return this.summaryFor(meta, manifest);
    });
  }

  /** 改写自建技能；先快照再写，用户手动改过的正文不会被静默覆盖。 */
  async updateAuthored(input: {
    botId: string;
    name: string;
    description?: string;
    triggers?: string[];
    body?: string;
    force?: boolean;
  }): Promise<SkillSummaryView> {
    return await this.serialWrite(input.name, async () => {
      const manifest = await this.loadManifest();
      const record = manifest.skills.find((entry) => entry.name === input.name);
      if (!record) throw new SkillLibraryError("SKILL_NOT_FOUND", `skill not found: ${input.name}`);
      if (record.source.kind !== "authored") {
        throw new SkillLibraryError("SKILL_READONLY", "only self-authored skills can be rewritten");
      }
      if (record.authoredBy !== input.botId) {
        throw new SkillLibraryError("SKILL_READONLY", "skill belongs to another bot");
      }
      if (record.userEdited && input.force !== true) {
        throw new SkillLibraryError(
          "SKILL_LOCAL_CHANGES",
          "skill has user edits; confirm force to overwrite",
        );
      }
      const current = await this.detail(input.name);
      const description = input.description?.trim() || record.description;
      const triggers =
        input.triggers && input.triggers.length > 0 ? input.triggers : record.triggers;
      const body = input.body ?? current.body;
      const next = { botId: input.botId, name: input.name, description, triggers, body };
      validateAuthored(next);
      await this.snapshot(manifest, record);
      const content = composeAuthoredMarkdown(next);
      const file = path.join(this.installedRoot(), input.name, "SKILL.md");
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeFile(file, content, { mode: 0o600 });
      record.description = description;
      record.triggers = triggers.map((trigger) => trigger.trim());
      record.version = { contentHash: hashContent(content) };
      record.updatedAt = this.now().toISOString();
      record.userEdited = false;
      await this.saveManifest();
      await this.refreshWindowsRegistries();
      const meta = this.registry.list().find((entry) => entry.name === input.name);
      if (!meta) throw new SkillLibraryError("SKILL_UPDATE_FAILED", `skill missing after update: ${input.name}`);
      return this.summaryFor(meta, manifest);
    });
  }

  /** 只允许创建者删除自己创建、且未被用户手动改过的技能。 */
  async deleteAuthored(input: { botId: string; name: string }): Promise<void> {
    await this.serialWrite(input.name, async () => {
      const manifest = await this.loadManifest();
      const record = manifest.skills.find((entry) => entry.name === input.name);
      if (!record) throw new SkillLibraryError("SKILL_NOT_FOUND", `skill not found: ${input.name}`);
      if (record.source.kind !== "authored" || record.authoredBy !== input.botId) {
        throw new SkillLibraryError("SKILL_READONLY", "only your own self-authored skills can be deleted");
      }
      if (record.userEdited) {
        throw new SkillLibraryError("SKILL_LOCAL_CHANGES", "skill has user edits; delete it from the page");
      }
      await rm(path.join(this.installedRoot(), input.name), { recursive: true, force: true });
      manifest.skills = manifest.skills.filter((entry) => entry.name !== input.name);
      const stale = manifest.snapshots.filter((entry) => entry.name === input.name);
      for (const entry of stale) {
        await rm(path.join(this.root, entry.path), { recursive: true, force: true }).catch(
          () => undefined,
        );
      }
      manifest.snapshots = manifest.snapshots.filter((entry) => entry.name !== input.name);
      await this.saveManifest();
      await this.refreshWindowsRegistries();
    });
  }

  private serialWrite<T>(name: string, run: () => Promise<T>): Promise<T> {
    const previous = this.writeChains.get(name) ?? Promise.resolve();
    const task = previous.then(run, run);
    this.writeChains.set(name, task.catch(() => undefined));
    return task;
  }

  private installedRoot(): string {
    return path.join(this.root, "installed");
  }

  private snapshotRoot(): string {
    return path.join(this.root, ".snapshots");
  }

  private async roots(): Promise<SkillRoot[]> {
    // manifest 读取是异步的，但 registry 的 roots 需要同步返回；
    // 这里用已缓存的清单（init/refresh 前会先加载）。
    const manifest = this.manifest;
    const roots: SkillRoot[] = [{ dir: this.installedRoot(), origin: "managed" }];
    if (manifest) {
      for (const dir of manifest.localDirs) roots.push({ dir, origin: "local" });
    } else {
      for (const dir of this.initialLocalDirs) roots.push({ dir, origin: "local" });
    }
    return roots;
  }

  /** WSL 侧根目录：Linux 路径转成 UNC，交给宿主 fs 扫描；全部按只读本地来源处理 */
  private async wslRoots(): Promise<SkillRoot[]> {
    if (!this.wslSupported()) return [];
    const dirs = this.wslLocalDirs();
    const distro = wslDistro();
    return dirs.map((dir) => ({ dir: wslLinuxToUnc(dir, distro), origin: "local" as const }));
  }

  /**
   * 从模板包暂存目录导入一个技能（不执行任何脚本）。
   * 写入 installed/<name>，manifest 记录来源 imported（不参与远端更新检测）。
   */
  async importDirectory(input: {
    name: string;
    stagedDir: string;
    description?: string;
    triggers?: string[];
    userInvocable?: boolean;
    overwrite?: boolean;
  }): Promise<{ name: string; skipped?: string }> {
    const name = input.name.trim();
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/i.test(name)) return { name, skipped: "invalid skill name" };
    const raw = await readFile(path.join(input.stagedDir, "SKILL.md"), "utf8").catch(() => null);
    if (!raw) return { name, skipped: "missing SKILL.md" };
    const parsed = parseSkillMarkdown(raw);
    if (!parsed) return { name, skipped: "invalid SKILL.md" };
    const manifest = await this.loadManifest();
    const target = path.join(this.installedRoot(), name);
    if (manifest.skills.some((record) => record.name === name) || await pathExists(target)) {
      if (!input.overwrite) return { name, skipped: "already exists" };
      await this.snapshot(manifest, manifest.skills.find((record) => record.name === name) ?? {
        name, description: "", triggers: [], userInvocable: true,
        source: { kind: "imported", url: "template://imported/" + name },
        version: {}, installedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), userEdited: false,
      });
      await rm(target, { recursive: true, force: true });
    }
    const tmp = path.join(this.installedRoot(), ".tmp-" + name + "-" + randomUUID().slice(0, 8));
    await cp(input.stagedDir, tmp, { recursive: true });
    await sanitizeTree(tmp);
    await rename(tmp, target);
    const now = new Date().toISOString();
    const record: ManagedSkillRecord = {
      name,
      description: input.description ?? parsed.meta.description ?? "",
      triggers: input.triggers ?? parsed.meta.triggers ?? [],
      userInvocable: input.userInvocable ?? parsed.meta.userInvocable ?? true,
      source: { kind: "imported", url: "template://imported/" + name },
      version: { contentHash: hashContent(raw) },
      installedAt: now,
      updatedAt: now,
      userEdited: false,
    };
    const index = manifest.skills.findIndex((entry) => entry.name === name);
    if (index >= 0) manifest.skills[index] = record;
    else manifest.skills.push(record);
    await this.saveManifest();
    await this.refreshWindowsRegistries();
    return { name };
  }

  private async loadManifest(): Promise<SkillManifest> {
    if (this.manifest) return this.manifest;
    const base: SkillManifest = {
      schemaVersion: 1,
      skills: [],
      localDirs: [...this.initialLocalDirs],
      wslLocalDirs: this.initialWslLocalDirs ? [...this.initialWslLocalDirs] : [],
      snapshots: [],
    };
    try {
      const raw = JSON.parse(await readFile(this.manifestFile(), "utf8")) as unknown;
      this.wslDirsConfigured =
        Boolean(raw && typeof raw === "object") &&
        Array.isArray((raw as Partial<SkillManifest>).wslLocalDirs);
      this.manifest = normalizeManifest(raw, base);
    } catch {
      this.wslDirsConfigured = false;
      this.manifest = base;
    }
    return this.manifest;
  }

  private async saveManifest(): Promise<void> {
    const manifest = await this.loadManifest();
    await atomicWriteJson(this.manifestFile(), manifest);
  }

  private manifestFile(): string {
    return path.join(this.root, "manifest.json");
  }

  private async pruneMissing(manifest: SkillManifest): Promise<boolean> {
    const kept: ManagedSkillRecord[] = [];
    let changed = false;
    for (const record of manifest.skills) {
      const info = await stat(path.join(this.installedRoot(), record.name, "SKILL.md")).catch(
        () => null,
      );
      if (info?.isFile()) kept.push(record);
      else changed = true;
    }
    manifest.skills = kept;
    return changed;
  }

  private async resolveLocalDir(input: string, mustExist: boolean): Promise<string> {
    const expanded = expandHome(input.trim());
    if (!expanded) throw new SkillLibraryError("SKILL_SOURCE_INVALID", "path is required");
    if (!path.isAbsolute(expanded)) {
      throw new SkillLibraryError("SKILL_SOURCE_INVALID", "local dir must be an absolute path");
    }
    const resolved = path.resolve(expanded);
    if (mustExist && !(await isDirectory(resolved))) {
      throw new SkillLibraryError("SKILL_SOURCE_INVALID", "local dir does not exist");
    }
    return resolved;
  }

  /**
   * WSL 扫描目录：只接受发行版内的 Linux 绝对路径。
   * ~ 展开用发行版的 home，而不是宿主的 os.homedir()。
   */
  private resolveWslLocalDir(input: string, mustExist: boolean): string {
    const trimmed = input.trim();
    if (!trimmed) throw new SkillLibraryError("SKILL_SOURCE_INVALID", "path is required");
    if (!this.wslSupported()) {
      throw new SkillLibraryError("SKILL_SOURCE_INVALID", "当前宿主没有可用的 WSL");
    }
    const expanded =
      trimmed === "~" || trimmed.startsWith("~/")
        ? `${wslHome()}${trimmed === "~" ? "" : trimmed.slice(1)}`
        : trimmed;
    if (!expanded.startsWith("/")) {
      throw new SkillLibraryError(
        "SKILL_SOURCE_INVALID",
        "WSL 目录必须是 Linux 绝对路径，例如 /home/you/skills",
      );
    }
    const normalized = path.posix.normalize(expanded);
    if (mustExist && !wslDirectoryExists(normalized, wslDistro())) {
      throw new SkillLibraryError("SKILL_SOURCE_INVALID", "WSL 目录不存在");
    }
    return normalized;
  }

  private summaryFor(meta: SkillMeta, manifest: SkillManifest): SkillSummaryView {
    const record =
      meta.origin === "managed"
        ? manifest.skills.find((entry) => entry.name === meta.name)
        : undefined;
    return {
      name: meta.name,
      description: meta.description,
      triggers: meta.triggers,
      userInvocable: meta.userInvocable,
      whenToUse: meta.whenToUse,
      origin: meta.origin,
      source: record?.source,
      authoredBy: record?.authoredBy ?? meta.authoredBy,
      version: record?.version,
      installedAt: record?.installedAt,
      updatedAt: record?.updatedAt,
      userEdited: record?.userEdited ?? false,
      editable: meta.origin === "managed",
      removable: meta.origin === "managed",
      enabledBots: 0,
    };
  }

  private candidateSummary(candidate: Candidate, spec: SkillSourceSpec): SkillSummaryView {
    return {
      name: candidate.parsed.meta.name,
      description: candidate.parsed.meta.description,
      triggers: candidate.parsed.meta.triggers,
      userInvocable: candidate.parsed.meta.userInvocable,
      whenToUse: candidateWhenToUse(candidate.parsed.meta),
      origin: "managed",
      source: { kind: spec.kind, url: spec.displayUrl, ref: spec.ref, subdir: spec.subdir },
      version: { commit: candidate.commit, contentHash: hashContent(candidate.raw) },
      userEdited: false,
      editable: true,
      removable: true,
      enabledBots: 0,
    };
  }

  private async installCandidates(
    spec: SkillSourceSpec,
    candidates: Candidate[],
  ): Promise<SkillInstallResultView> {
    const manifest = await this.loadManifest();
    const installedNames: string[] = [];
    const skipped: Array<{ name: string; reason: string }> = [];
    const warnings: string[] = [];
    const seen = new Set<string>();
    for (const candidate of candidates) {
      const name = candidate.parsed.meta.name;
      if (seen.has(name)) {
        skipped.push({ name, reason: "源里存在重名技能" });
        continue;
      }
      seen.add(name);
      if (manifest.skills.some((record) => record.name === name)) {
        skipped.push({ name, reason: "已安装同名技能" });
        continue;
      }
      const target = path.join(this.installedRoot(), name);
      if (await pathExists(target)) {
        skipped.push({ name, reason: "目标目录已存在" });
        continue;
      }
      const tmp = path.join(this.installedRoot(), `.tmp-${name}-${randomUUID()}`);
      try {
        await cp(candidate.dir, tmp, { recursive: true });
        await sanitizeTree(tmp);
        await rename(tmp, target);
      } catch (error) {
        await rm(tmp, { recursive: true, force: true }).catch(() => undefined);
        warnings.push(
          `安装 ${name} 失败：${error instanceof Error ? error.message : String(error)}`,
        );
        continue;
      }
      const now = this.now().toISOString();
      manifest.skills.push({
        name,
        description: candidate.parsed.meta.description,
        triggers: candidate.parsed.meta.triggers,
        userInvocable: candidate.parsed.meta.userInvocable,
        source: { kind: spec.kind, url: spec.displayUrl, ref: spec.ref, subdir: spec.subdir },
        version: { commit: candidate.commit, contentHash: hashContent(candidate.raw) },
        installedAt: now,
        updatedAt: now,
        userEdited: false,
      });
      installedNames.push(name);
    }
    await this.saveManifest();
    await this.refreshWindowsRegistries();
    const installed = installedNames
      .map((name) => this.registry.list().find((meta) => meta.name === name))
      .filter((meta): meta is SkillMeta => meta !== undefined)
      .map((meta) => this.summaryFor(meta, manifest));
    return { installed, skipped, warnings };
  }

  private async withCandidates<T>(
    spec: SkillSourceSpec,
    fn: (candidates: Candidate[]) => Promise<T>,
  ): Promise<T> {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-skill-"));
    try {
      return await fn(await this.collectCandidates(spec, workspace));
    } finally {
      await rm(workspace, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async collectCandidates(
    spec: SkillSourceSpec,
    workspace: string,
  ): Promise<Candidate[]> {
    if (spec.kind === "file") {
      const file = path.join(workspace, "SKILL.md");
      await this.download(spec.url, file);
      const raw = await readFile(file, "utf8");
      const parsed = parseSkillMarkdown(raw);
      return parsed ? [{ dir: workspace, raw, parsed }] : [];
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
      const dirs = await findSkillDirs(repo, spec.subdir);
      return await this.readCandidates(dirs, await this.remoteCommit(spec.gitUrl, spec.ref));
    }

    const archive = path.join(
      workspace,
      spec.kind === "github" ? "source.tar.gz" : archiveName(spec.url),
    );
    await this.download(spec.url, archive);
    const stage = path.join(workspace, "stage");
    await mkdir(stage, { recursive: true, mode: 0o700 });
    await this.extract(archive, stage);
    const dirs = await findSkillDirs(stage, spec.subdir);
    return await this.readCandidates(dirs, await this.remoteCommit(spec.gitUrl, spec.ref));
  }

  private async readCandidates(dirs: string[], commit?: string): Promise<Candidate[]> {
    const out: Candidate[] = [];
    for (const dir of dirs) {
      if (out.length >= MAX_CANDIDATES) break;
      let raw: string;
      try {
        raw = await readFile(path.join(dir, "SKILL.md"), "utf8");
      } catch {
        continue;
      }
      const parsed = parseSkillMarkdown(raw);
      if (!parsed) continue;
      out.push({ dir, raw, parsed, commit });
    }
    return out;
  }

  private async download(url: string, dest: string): Promise<void> {
    let current = new URL(url);
    for (let hop = 0; hop < 5; hop += 1) {
      await assertAllowedUrl(current, this.allowPrivateNetwork);
      const response = await this.fetcher(current, {
        redirect: "manual",
        headers: { "user-agent": "hl-agents-skill-installer" },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location) {
          throw new SkillLibraryError("SKILL_SOURCE_INVALID", "redirect without location");
        }
        current = new URL(location, current);
        continue;
      }
      if (!response.ok) {
        throw new SkillLibraryError(
          "SKILL_SOURCE_INVALID",
          `download failed: HTTP ${response.status}`,
        );
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      if (buffer.byteLength > MAX_ARCHIVE_BYTES) {
        throw new SkillLibraryError("SKILL_SOURCE_INVALID", "archive exceeds 20MB");
      }
      await writeFile(dest, buffer, { mode: 0o600 });
      return;
    }
    throw new SkillLibraryError("SKILL_SOURCE_INVALID", "too many redirects");
  }

  private async extract(archive: string, dest: string): Promise<void> {
    // Git Bash 的 tar/unzip 会把 Windows 绝对路径里的 "C:" 当成远程主机；
    // 统一在归档所在目录执行，并传相对路径。
    const cwd = path.dirname(archive);
    const relativeArchive = path.basename(archive);
    const relativeDest = path.relative(cwd, dest).split(path.sep).join("/");
    try {
      if (/\.zip$/i.test(archive)) {
        await run("unzip", ["-q", relativeArchive, "-d", relativeDest], {
          cwd,
          timeout: this.timeoutMs,
        });
      } else {
        await run("tar", ["-xzf", relativeArchive, "-C", relativeDest], {
          cwd,
          timeout: this.timeoutMs,
        });
      }
    } catch (error) {
      throw new SkillLibraryError(
        "SKILL_SOURCE_INVALID",
        `extract failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await sanitizeTree(dest);
  }

  private async remoteCommit(gitUrl?: string, ref?: string): Promise<string | undefined> {
    if (!gitUrl) return undefined;
    try {
      const { stdout } = await run("git", ["ls-remote", gitUrl, ref ?? "HEAD"], {
        timeout: this.timeoutMs,
      });
      const line = stdout.split("\n").find(Boolean);
      return line?.split(/\s+/)[0];
    } catch {
      return undefined;
    }
  }

  private async latestVersion(record: ManagedSkillRecord): Promise<SkillVersionView> {
    const spec = parseSkillSource(record.source.url, record.source.ref, record.source.subdir);
    if (spec.gitUrl) {
      return { commit: await this.remoteCommit(spec.gitUrl, spec.ref) };
    }
    return await this.withCandidates(spec, async (candidates) => {
      const match = candidates.find((candidate) => candidate.parsed.meta.name === record.name);
      if (!match) {
        throw new SkillLibraryError(
          "SKILL_UPDATE_FAILED",
          `skill "${record.name}" no longer exists in source`,
        );
      }
      return { contentHash: hashContent(match.raw) };
    });
  }

  private async hashInstalled(name: string): Promise<string | undefined> {
    try {
      const raw = await readFile(path.join(this.installedRoot(), name, "SKILL.md"), "utf8");
      return hashContent(raw);
    } catch {
      return undefined;
    }
  }

  private async snapshot(manifest: SkillManifest, record: ManagedSkillRecord): Promise<void> {
    const dir = path.join(
      this.snapshotRoot(),
      `${record.name}-${this.now().getTime()}-${randomUUID().slice(0, 8)}`,
    );
    await cp(path.join(this.installedRoot(), record.name), dir, { recursive: true });
    await sanitizeTree(dir);
    manifest.snapshots.push({
      name: record.name,
      path: path.relative(this.root, dir),
      createdAt: this.now().toISOString(),
      version: { ...record.version },
    });
    const mine = manifest.snapshots
      .filter((entry) => entry.name === record.name)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const stale = mine.slice(MAX_SNAPSHOTS_PER_SKILL);
    for (const entry of stale) {
      await rm(path.join(this.root, entry.path), { recursive: true, force: true }).catch(
        () => undefined,
      );
    }
    const staleSet = new Set(stale);
    manifest.snapshots = manifest.snapshots.filter((entry) => !staleSet.has(entry));
  }
}

function archiveName(url: string): string {
  const pathname = new URL(url).pathname.toLowerCase();
  if (pathname.endsWith(".zip")) return "source.zip";
  return "source.tar.gz";
}
