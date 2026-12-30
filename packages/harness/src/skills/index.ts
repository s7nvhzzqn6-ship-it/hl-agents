import type { Tool, ToolResult } from "@hl/agent-core";
import { parse as parseYaml } from "yaml";
import { asObject, fail, InputError, optionalNumber, requiredString, truncateUtf8 } from "../tools/input.ts";
import { localWorkspaceFs, type FsDirent, type FsStats, type WorkspaceFs } from "../remote/index.ts";

/** 技能来源：受管安装 / 本地只读目录 / 内置预设（预留） */
export type SkillOrigin = "managed" | "local" | "builtin";

/** 扫描根目录；origin 决定页面上的来源标记与可编辑性 */
export interface SkillRoot {
  dir: string;
  origin: SkillOrigin;
}

export type SkillAssetKind = "script" | "template";

export interface SkillAsset {
  name: string;
  kind: SkillAssetKind;
  content: string;
}

export interface SkillMeta {
  /** 技能唯一名（frontmatter.name） */
  name: string;
  description: string;
  triggers: string[];
  /** 技能提供的封装命令/别名（frontmatter.commands）；菜单展示并用于运行时优先门禁 */
  commands: string[];
  /** 应避免重写的底层命令/脚本片段（frontmatter.avoid）；配合 commands 使用 */
  avoid: string[];
  userInvocable: boolean;
  /** 菜单里的一行触发说明（≤20 字） */
  whenToUse: string;
  origin: SkillOrigin;
  /** 自建技能的作者 Bot id；只有作者默认可见 */
  authoredBy?: string;
  /** 技能目录绝对路径 */
  dir: string;
  /** SKILL.md 绝对路径 */
  path: string;
  /** 附带资产名（assets/ 下的脚本与模板） */
  assetNames?: string[];
}

export interface SkillBody {
  name: string;
  origin: SkillOrigin;
  body: string;
  /** 正文超过上限被截断 */
  truncated: boolean;
  /** 技能目录 assets/ 下加载的脚本与模板 */
  assets?: SkillAsset[];
}

export interface ParsedSkillMeta {
  name: string;
  description: string;
  triggers: string[];
  commands: string[];
  avoid: string[];
  userInvocable: boolean;
  authoredBy?: string;
}

export interface ParsedSkill {
  meta: ParsedSkillMeta;
  body: string;
}

export interface SkillRegistryOptions {
  /** 每次刷新时重新取根目录；由宿主提供（受管安装目录 + 只读本地目录） */
  roots: () => Promise<SkillRoot[]>;
  /** 单次 load 返回的正文上限（字节） */
  maxBodyBytes?: number;
  /** 文件系统；缺省本地。remote 环境注入 SFTP fs */
  fs?: WorkspaceFs;
}

const NAME_RE = /^[a-z0-9][a-z0-9._-]*$/;
const MAX_NAME = 64;
const MAX_DESCRIPTION = 200;
const MAX_TRIGGERS = 64;
const MAX_MENU_ITEMS = 50;
const MAX_SKILLS = 500;
const MAX_SKILL_BYTES = 256 * 1024;
const DEFAULT_MAX_BODY_BYTES = 48 * 1024;
const MAX_WARNINGS = 50;
const MAX_SKILL_ASSETS = 5;
const MAX_ASSET_CHARS = 16 * 1024;
const MAX_ASSETS_TOTAL_CHARS = 32 * 1024;
const ASSET_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SCRIPT_ASSET_EXTENSIONS = new Set([".sh", ".bash", ".py", ".js", ".mjs", ".cjs", ".ts", ".ps1"]);
const TEMPLATE_ASSET_EXTENSIONS = new Set([
  ".md", ".txt", ".json", ".yaml", ".yml", ".template", ".tpl", ".csv",
]);

function assetExtension(name: string): string {
  const index = name.lastIndexOf(".");
  return index <= 0 ? "" : name.slice(index).toLowerCase();
}

/** 资产名合法时返回推断的类型（脚本扩展名→script，其余模板→template），否则 null。 */
export function skillAssetKindOf(name: string): SkillAssetKind | null {
  if (!ASSET_NAME_RE.test(name)) return null;
  const ext = assetExtension(name);
  if (SCRIPT_ASSET_EXTENSIONS.has(ext)) return "script";
  if (TEMPLATE_ASSET_EXTENSIONS.has(ext)) return "template";
  return null;
}

function assetFenceLanguage(name: string): string {
  const ext = assetExtension(name);
  if (ext === ".sh" || ext === ".bash") return "bash";
  if (ext === ".py") return "python";
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") return "javascript";
  if (ext === ".ts") return "typescript";
  if (ext === ".ps1") return "powershell";
  if (ext === ".json") return "json";
  if (ext === ".yaml" || ext === ".yml") return "yaml";
  if (ext === ".md") return "markdown";
  if (ext === ".csv") return "csv";
  return "";
}

/** 选择不会被资产内容提前闭合的代码围栏。 */
function assetFence(content: string): string {
  let longest = 0;
  for (const match of content.matchAll(/`+/g)) longest = Math.max(longest, match[0].length);
  return "`".repeat(Math.max(3, longest + 1));
}
const COMMAND_TOKEN_RE = /^[A-Za-z][A-Za-z0-9_.-]{1,63}$/;
/** 出现在命令位置也不该触发技能预检的通用 shell 命令/词：它们只是碰巧和触发词同名。 */
const GENERIC_COMMAND_WORDS = new Set([
  "alias", "awk", "bash", "bg", "bind", "builtin", "cat", "cd", "chmod", "chown",
  "cp", "curl", "cut", "date", "declare", "df", "diff", "dirs", "disown", "docker",
  "du", "echo", "env", "eval", "exec", "exit", "export", "false", "fc", "fg",
  "file", "find", "ftp", "getopts", "git", "grep", "hash", "head", "help", "history",
  "hostname", "id", "jobs", "journalctl", "jq", "kill", "less", "let", "ln", "local",
  "ls", "make", "man", "mapfile", "mkdir", "more", "mount", "mv", "node", "npm",
  "npx", "openssl", "patch", "pnpm", "popd", "printf", "ps", "pushd", "pwd",
  "python", "python3", "read", "readarray", "reboot", "return", "rg", "rm", "rsync",
  "script", "sed", "service", "set", "sh", "shift", "shopt", "sleep", "sort", "source",
  "ssh", "stat", "stty", "sudo", "systemctl", "tail", "tar", "tee", "test", "time",
  "timeout", "touch", "tput", "tr", "trap", "true", "tty", "type", "ulimit", "umask",
  "unalias", "unset", "unzip", "wait", "wc", "wget", "which", "whoami", "xargs", "yq",
  "zip", "shell", "switchd", "packet", "bug",
]);

export class SkillError extends Error {
  readonly code: "SKILL_NOT_FOUND" | "SKILL_NOT_ENABLED" | "SKILL_INVALID";

  constructor(
    code: "SKILL_NOT_FOUND" | "SKILL_NOT_ENABLED" | "SKILL_INVALID",
    message: string,
  ) {
    super(message);
    this.name = "SkillError";
    this.code = code;
  }
}

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : flat.slice(0, Math.max(1, max - 1)) + "…";
}

function stringList(value: unknown, limit: number): string[] {
  const items = Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
  const out: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") continue;
    const text = item.trim();
    if (!text || out.includes(text)) continue;
    out.push(text.slice(0, 80));
    if (out.length >= limit) break;
  }
  return out;
}

/**
 * 解析 SKILL.md：YAML frontmatter + Markdown 正文。
 * 缺 name / name 非法 / YAML 损坏时返回 null（调用方记 warning 并跳过）。
 */
export function parseSkillMarkdown(raw: string): ParsedSkill | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!match) return null;
  let data: unknown;
  try {
    data = parseYaml(match[1] ?? "");
  } catch {
    return null;
  }
  const meta = (data && typeof data === "object" ? data : {}) as Record<string, unknown>;
  const name = typeof meta.name === "string" ? meta.name.trim() : "";
  if (!name || name.length > MAX_NAME || !NAME_RE.test(name)) return null;
  const description =
    typeof meta.description === "string" ? meta.description.trim().slice(0, MAX_DESCRIPTION) : "";
  const triggers = stringList(meta.triggers, MAX_TRIGGERS);
  // 技能可声明“首选封装命令”和“应避免重写的底层写法”（例如 device：ndclish/ndopencli vs clish -x/device_exec.py）
  const commands = stringList(meta.commands ?? meta.wrappers ?? meta["preferred-commands"], 32);
  const avoid = stringList(
    meta.avoid ?? meta["avoid-commands"] ?? meta["raw-commands"],
    32,
  );
  const userInvocable = meta["user-invocable"] !== false && meta.userInvocable !== false;
  const authoredBy =
    typeof meta["authored-by"] === "string"
      ? meta["authored-by"].trim()
      : typeof meta.authoredBy === "string"
        ? meta.authoredBy.trim()
        : "";
  return {
    meta: {
      name,
      description,
      triggers,
      commands,
      avoid,
      userInvocable,
      ...(authoredBy ? { authoredBy } : {}),
    },
    body: (match[2] ?? "").trim(),
  };
}

function whenToUseOf(meta: ParsedSkillMeta): string {
  const cue = meta.triggers.slice(0, 3).join(" / ");
  return clip(cue || meta.description || meta.name, 20);
}

/**
 * 技能注册表：只读扫描根目录，解析 SKILL.md，提供菜单 / 正文 / 检索。
 * 不做安装、下载与版本管理（这些由宿主层负责）。
 */
export class SkillRegistry {
  private readonly options: SkillRegistryOptions;
  private readonly fs: WorkspaceFs;
  private skills = new Map<string, SkillMeta>();
  private warnings: string[] = [];

  constructor(options: SkillRegistryOptions) {
    this.options = options;
    this.fs = options.fs ?? localWorkspaceFs;
  }

  /** 重新扫描根目录；同名技能先到先得，重复项记 warning */
  async refresh(): Promise<void> {
    const next = new Map<string, SkillMeta>();
    const warnings: string[] = [];
    let roots: SkillRoot[] = [];
    try {
      roots = await this.options.roots();
    } catch (error) {
      warnings.push("list skill roots failed: " + (error instanceof Error ? error.message : String(error)));
    }
    for (const root of roots) {
      if (!root.dir) continue;
      await this.scanRoot(root, next, warnings);
      if (next.size > 0 && warnings.length >= MAX_WARNINGS) break;
    }
    this.skills = next;
    this.warnings = warnings.slice(0, MAX_WARNINGS);
  }

  list(): SkillMeta[] {
    return [...this.skills.values()].sort((a, b) => a.name.localeCompare(b.name));
  }

  size(): number {
    return this.skills.size;
  }

  /** 最近一次扫描的告警（坏 SKILL.md、同名冲突等），供页面展示 */
  warningList(): string[] {
    return [...this.warnings];
  }

  /** enabledIds 为 undefined / null 表示全部启用；空数组表示全部关闭 */
  menu(enabledIds?: string[] | null): SkillMeta[] {
    const enabled = this.enabledNames(enabledIds);
    const all = this.list();
    return enabled ? all.filter((skill) => enabled.has(skill.name)) : all;
  }

  /** 注入 system prompt 的菜单文本；超过 50 个只给检索入口（D18） */
  menuText(enabledIds?: string[] | null): string {
    const items = this.menu(enabledIds);
    if (items.length === 0) return "";
    if (items.length > MAX_MENU_ITEMS) {
      return `已启用 ${items.length} 个技能，菜单不逐条列出。先用 skill_search 检索，再用 skill_load 读取正文。`;
    }
    return items
      .map((skill) => {
        const commands = skill.commands.length
          ? `（命令：${skill.commands.slice(0, 8).join(" / ")}${skill.commands.length > 8 ? " …" : ""}）`
          : "";
        return `- ${skill.name}：${skill.whenToUse}${commands}`;
      })
      .join("\n");
  }

  async load(name: string, enabledIds?: string[] | null): Promise<SkillBody> {
    const normalized = name.trim();
    const enabled = this.enabledNames(enabledIds);
    if (enabled && !enabled.has(normalized)) {
      throw new SkillError("SKILL_NOT_ENABLED", `skill is not enabled for this bot: ${normalized}`);
    }
    const meta = this.skills.get(normalized);
    if (!meta) throw new SkillError("SKILL_NOT_FOUND", `skill not found: ${normalized}`);
    let raw: string;
    try {
      raw = await this.fs.readFile(meta.path, "utf8");
    } catch {
      throw new SkillError("SKILL_NOT_FOUND", `skill file is missing: ${meta.name}`);
    }
    const parsed = parseSkillMarkdown(raw);
    if (!parsed) throw new SkillError("SKILL_INVALID", `invalid SKILL.md: ${meta.path}`);
    const clipped = truncateUtf8(
      parsed.body,
      this.options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES,
    );
    const assets = await this.loadAssets(meta.dir);
    return {
      name: meta.name,
      origin: meta.origin,
      body: clipped.text,
      truncated: clipped.truncated,
      ...(assets.length > 0 ? { assets } : {}),
    };
  }

  /** 读取技能目录 assets/ 下的脚本与模板；目录缺失视为没有资产。 */
  private async loadAssets(dir: string): Promise<SkillAsset[]> {
    const assetsDir = this.fs.path.join(dir, "assets");
    let entries: FsDirent[];
    try {
      entries = await this.fs.readdir(assetsDir, { withFileTypes: true });
    } catch {
      return [];
    }
    const candidates = entries
      .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
      .map((entry) => ({ entry, kind: skillAssetKindOf(entry.name) }))
      .filter((item): item is { entry: FsDirent; kind: SkillAssetKind } => item.kind !== null)
      .sort((a, b) => a.entry.name.localeCompare(b.entry.name))
      .slice(0, MAX_SKILL_ASSETS);
    const assets: SkillAsset[] = [];
    let total = 0;
    for (const { entry, kind } of candidates) {
      let content: string;
      try {
        content = await this.fs.readFile(this.fs.path.join(assetsDir, entry.name), "utf8");
      } catch {
        continue;
      }
      if (content.length > MAX_ASSET_CHARS) continue;
      if (total + content.length > MAX_ASSETS_TOTAL_CHARS) continue;
      total += content.length;
      assets.push({ name: entry.name, kind, content });
    }
    return assets.sort((a, b) => a.name.localeCompare(b.name));
  }

  /** 仅列资产名（扫描元数据用），不读取内容。 */
  private async listAssetNames(dir: string): Promise<string[]> {
    const assetsDir = this.fs.path.join(dir, "assets");
    try {
      const entries = await this.fs.readdir(assetsDir, { withFileTypes: true });
      return entries
        .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
        .map((entry) => entry.name)
        .filter((name) => skillAssetKindOf(name) !== null)
        .sort((a, b) => a.localeCompare(b))
        .slice(0, MAX_SKILL_ASSETS);
    } catch {
      return [];
    }
  }

  /**
   * 按技能名 / 触发词匹配文本（用于运行时预检：命令命中技能时先要求 skill_load）。
   * 忽略连字符/下划线/空格差异，例如 md-run 可匹配 `mdrun`。
   */
  match(text: string, enabledIds?: string[] | null): SkillMeta[] {
    const raw = text.toLowerCase();
    if (!raw.trim()) return [];
    const compact = raw.replace(/[\s_-]+/g, "");
    return this.menu(enabledIds).filter((skill) => {
      const name = skill.name.toLowerCase();
      if (raw.includes(name) || compact.includes(name.replace(/[\s_-]+/g, ""))) return true;
      return skill.triggers.some((trigger) => {
        const term = trigger.trim().toLowerCase();
        if (!term) return false;
        if (raw.includes(term)) return true;
        const compactTerm = term.replace(/[\s_-]+/g, "");
        return compactTerm.length >= 4 && compact.includes(compactTerm);
      });
    });
  }

  /**
   * bash 命令预检专用：只把“真正作为命令调用”的技能命令/触发词算命中。
   * 不能直接复用用户文本 match()——文件路径里的项目名（如 liuliangshaixuan）、
   * 文件名里的 hzbs、参数/注释里的普通词，以及 tail/make/shell 这类通用 shell 命令
   * 都不该触发技能门禁，否则 ls/sed/查看文件都会被误拦成 SKILL_PREFLIGHT_REQUIRED。
   */
  matchCommand(command: string, enabledIds?: string[] | null): SkillMeta[] {
    const text = command ?? "";
    if (!text.trim()) return [];
    const views: string[] = [stripShellQuotedText(text)];
    let pending = embeddedShellCommands(text);
    for (let depth = 0; depth < 3 && pending.length > 0; depth += 1) {
      const next: string[] = [];
      for (const inner of pending) {
        views.push(stripShellQuotedText(inner));
        next.push(...embeddedShellCommands(inner));
      }
      pending = next;
    }
    const atCommandPosition = (token: string): boolean => {
      const escaped = token.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(
        `(?:^|[\\n;&|(])\\s*(?:(?:sudo|env|time|nohup|timeout\\s+\\S+)\\s+)*` +
          `${escaped}(?=$|[\\s;&|)])`,
        "i",
      );
      return views.some((view) => re.test(view));
    };
    return this.menu(enabledIds).filter((skill) => {
      const tokens = new Set<string>();
      for (const commandName of skill.commands) {
        const first = commandName.trim().split(/\s+/)[0] ?? "";
        if (COMMAND_TOKEN_RE.test(first)) tokens.add(first.toLowerCase());
      }
      if (COMMAND_TOKEN_RE.test(skill.name)) tokens.add(skill.name.toLowerCase());
      for (const trigger of skill.triggers) {
        const token = trigger.trim();
        if (!COMMAND_TOKEN_RE.test(token)) continue;
        const lower = token.toLowerCase();
        if (lower.length < 2 || GENERIC_COMMAND_WORDS.has(lower)) continue;
        tokens.add(lower);
      }
      return [...tokens].some((token) => atCommandPosition(token));
    });
  }

  search(query: string, limit = 8, enabledIds?: string[] | null): SkillMeta[] {
    const pool = this.menu(enabledIds);
    const raw = query.trim();
    // "*" 或空查询表示“列出当前启用的全部技能”，不能当成普通关键词，
    // 否则模型问“我有几个技能”时会得到 NOT_FOUND，误以为一个都没有。
    const terms = raw
      .toLowerCase()
      .split(/\s+/)
      .filter((term) => term && term !== "*");
    if (terms.length === 0) return pool.slice(0, Math.max(1, limit));
    return pool
      .map((skill) => ({ skill, score: scoreSkill(skill, terms) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name))
      .slice(0, Math.max(1, limit))
      .map((entry) => entry.skill);
  }

  private enabledNames(enabledIds?: string[] | null): Set<string> | null {
    if (enabledIds === undefined || enabledIds === null) return null;
    return new Set(enabledIds);
  }

  private async scanRoot(
    root: SkillRoot,
    out: Map<string, SkillMeta>,
    warnings: string[],
  ): Promise<void> {
    let entries: FsDirent[];
    try {
      entries = await this.fs.readdir(root.dir, { withFileTypes: true });
    } catch {
      return;
    }
    // 根目录本身就是一个技能目录
    if (entries.some((entry) => entry.isFile() && entry.name === "SKILL.md")) {
      await this.addSkill(root.dir, root.origin, out, warnings);
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      await this.addSkill(this.fs.path.join(root.dir, entry.name), root.origin, out, warnings);
      if (out.size >= MAX_SKILLS) return;
    }
  }

  private async addSkill(
    dir: string,
    origin: SkillOrigin,
    out: Map<string, SkillMeta>,
    warnings: string[],
  ): Promise<void> {
    const file = this.fs.path.join(dir, "SKILL.md");
    let info: FsStats;
    try {
      info = await this.fs.stat(file);
    } catch (error) {
      // 目录里没有 SKILL.md 属于正常情况，不刷告警
      if ((error as NodeJS.ErrnoException).code === "ENOENT" || /ENOENT|no such file/i.test(String(error))) return;
      warnings.push("stat skill failed: " + file);
      return;
    }
    if (!info.isFile()) return;
    if (info.size > MAX_SKILL_BYTES) {
      warnings.push(`skill too large (${info.size} bytes): ${file}`);
      return;
    }
    let raw: string;
    try {
      raw = await this.fs.readFile(file, "utf8");
    } catch {
      warnings.push("read skill failed: " + file);
      return;
    }
    const parsed = parseSkillMarkdown(raw);
    if (!parsed) {
      warnings.push("skip invalid SKILL.md: " + file);
      return;
    }
    const existing = out.get(parsed.meta.name);
    if (existing) {
      warnings.push(
        `duplicate skill name "${parsed.meta.name}": keep ${existing.path}, skip ${file}`,
      );
      return;
    }
    const assetNames = await this.listAssetNames(dir);
    out.set(parsed.meta.name, {
      ...parsed.meta,
      whenToUse: whenToUseOf(parsed.meta),
      origin,
      dir,
      path: file,
      ...(assetNames.length > 0 ? { assetNames } : {}),
    });
  }
}

/** 去掉 shell 引号内的参数/记录文本，只留下真正的命令行骨架；换行保留用于分行判断。 */
function stripShellQuotedText(command: string): string {
  let out = "";
  let quote: "'" | '"' | null = null;
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index]!;
    if (quote) {
      if (ch === "\\" && quote === '"' && index + 1 < command.length) {
        out += "  ";
        index += 1;
        continue;
      }
      if (ch === quote) {
        out += " ";
        quote = null;
        continue;
      }
      out += ch === "\n" ? "\n" : " ";
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      out += " ";
      continue;
    }
    if (ch === "\\" && index + 1 < command.length) {
      out += "  ";
      index += 1;
      continue;
    }
    out += ch;
  }
  return out;
}

/** 嵌套 `bash -c '...'` / `sh -c '...'` 的脚本内容按命令文本继续检查。 */
function embeddedShellCommands(command: string): string[] {
  const found: string[] = [];
  const re = /(?:^|[\s;&|(])(?:bash|sh|zsh)\s+(?:-[A-Za-z]+\s+)*-c\s*(['"])([\s\S]*?)\1/g;
  for (let match = re.exec(command); match; match = re.exec(command)) {
    if (match[2]) found.push(match[2]);
  }
  return found;
}

function scoreSkill(skill: SkillMeta, terms: string[]): number {
  const name = skill.name.toLowerCase();
  const description = skill.description.toLowerCase();
  const triggers = skill.triggers.map((trigger) => trigger.toLowerCase()).join(" ");
  let score = 0;
  for (const term of terms) {
    if (name.includes(term)) score += 4;
    if (triggers.includes(term)) score += 3;
    if (description.includes(term)) score += 1;
  }
  return score;
}

export interface SkillAuthorInput {
  action: "create" | "update" | "delete" | "list";
  name?: string;
  description?: string;
  triggers?: string[];
  body?: string;
  /** 技能资产；update 时提供则整体替换现有 assets，省略则保留原有资产 */
  assets?: Array<{ name: string; kind?: SkillAssetKind; content: string }>;
}

export interface SkillAuthorResult {
  ok: boolean;
  message: string;
  name?: string;
  skills?: Array<{ name: string; description?: string }>;
}

export type SkillAuthor = (input: SkillAuthorInput) => Promise<SkillAuthorResult>;

export interface SkillToolsOptions {
  /** 当前 Bot 启用的技能名；undefined / null 表示全部 */
  enabledIds?: string[] | null;
  /** 宿主注入的自建技能写入能力；省略时不注册 skill_author */
  author?: SkillAuthor;
}

function skillToolFailure(error: unknown): ToolResult {
  if (error instanceof SkillError) return fail(error.code, error.message);
  if (error instanceof InputError) return fail("INVALID_ARGS", error.message);
  return fail("INTERNAL", error instanceof Error ? error.message : String(error));
}

/** skill_load / skill_search：按 Bot 的启用集限制可见范围 */
export function createSkillTools(
  registry: SkillRegistry,
  options: SkillToolsOptions = {},
): Tool[] {
  const enabledIds = options.enabledIds ?? null;
  const loadTool: Tool = {
    name: "skill_load",
    description:
      "Load the full text of an enabled skill by name. Follow the skill's workflow and use the wrapper commands/aliases it provides instead of reinventing low-level commands or driver scripts; write your own script only when the skill genuinely doesn't cover the need.",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Skill name shown in the skill menu" },
      },
      required: ["name"],
      additionalProperties: false,
    },
    async run(raw): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const name = requiredString(input, "name").trim();
        const skill = await registry.load(name, enabledIds);
        const origin =
          skill.origin === "managed" ? "已安装" : skill.origin === "local" ? "本地只读" : "内置";
        const commands = registry.menu(enabledIds).find((item) => item.name === skill.name)?.commands ?? [];
        const commandHint = commands.length
          ? `本技能提供的封装命令/别名：${commands.slice(0, 12).join(" / ")}。\n` +
            "优先使用这些封装命令完成对应操作，不要用底层裸命令、其它临时别名或自写驱动脚本替代。\n"
          : "";
        const assets = skill.assets ?? [];
        const assetSection = assets.length
          ? "\n\n## 技能资产（assets）\n\n" +
            "将资产写入工作区 scripts/ 后执行；需要复用可加一行 `# skill-asset: <skill>/<name>` 标记。\n\n" +
            assets
              .map((asset) => {
                const fence = assetFence(asset.content);
                const lang = assetFenceLanguage(asset.name);
                const body = asset.content.endsWith("\n") ? asset.content.slice(0, -1) : asset.content;
                return `### ${asset.name} (${asset.kind})\n\n${fence}${lang}\n${body}\n${fence}`;
              })
              .join("\n\n")
          : "";
        const assetMeta = assets.length
          ? assets.map((asset) => ({
              name: asset.name,
              kind: asset.kind,
              bytes: Buffer.byteLength(asset.content, "utf8"),
            }))
          : undefined;
        return {
          ok: true,
          content:
            `技能：${skill.name}（来源：${origin}）\n` +
            "以下是该技能的流程与命令依据：优先按正文步骤执行；若与用户当前消息或安全规则冲突，以用户消息和安全规则为准。\n" +
            commandHint +
            "---\n" +
            skill.body +
            assetSection,
          truncated: skill.truncated,
          meta: {
            skill: skill.name,
            origin: skill.origin,
            ...(assetMeta ? { assets: assetMeta } : {}),
          },
        };
      } catch (error) {
        return skillToolFailure(error);
      }
    },
  };

  const searchTool: Tool = {
    name: "skill_search",
    description:
      "Search enabled skills by keyword. Returns name, trigger and description only; use skill_load to read the body. Use \"*\" to list every enabled skill.",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Keyword or task description; \"*\" lists all enabled skills",
        },
        limit: { type: "number", description: "Maximum results (1-50, default 8)" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async run(raw): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const query = requiredString(input, "query");
        const limit = Math.max(1, Math.min(50, Math.floor(optionalNumber(input, "limit") ?? 8)));
        const results = registry.search(query, limit, enabledIds);
        if (results.length === 0) return fail("NOT_FOUND", "no matching skills");
        return {
          ok: true,
          content: results
            .map((skill) => `- ${skill.name}（${skill.whenToUse}）：${skill.description}`)
            .join("\n"),
          meta: { count: results.length },
        };
      } catch (error) {
        return skillToolFailure(error);
      }
    },
  };

  const authorTool: Tool | null = options.author
    ? {
        name: "skill_author",
        description:
          "Create, rewrite or remove a self-authored skill. Only skills authored by this bot can be changed; user-installed skills are read-only. Body must include sections: 触发条件 / 前置检查 / 步骤 / 验证 / 已知坑. Optional assets (scripts/templates) can be attached; on update, providing assets replaces the whole asset set, omitting assets keeps the existing ones.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["create", "update", "delete", "list"],
              description: "create/update/delete a self-authored skill, or list them",
            },
            name: { type: "string", description: "Skill name (a-z, 0-9, dot, underscore, hyphen)" },
            description: { type: "string", description: "One-line purpose (≤200 chars)" },
            triggers: {
              type: "array",
              items: { type: "string" },
              description: "When to use this skill (1-8 short phrases)",
            },
            body: {
              type: "string",
              description:
                "Markdown body with 触发条件 / 前置检查 / 步骤 / 验证 / 已知坑 sections",
            },
            assets: {
              type: "array",
              description:
                "Optional attached assets (max 5; script/template files). Allowed script extensions: .sh .bash .py .js .mjs .cjs .ts .ps1; template/other: .md .txt .json .yaml .yml .template .tpl .csv. Each ≤16KB chars, total ≤32KB. On update, providing assets replaces the existing asset set; omitting keeps existing assets.",
              items: {
                type: "object",
                properties: {
                  name: {
                    type: "string",
                    description: "File name only (no path separators), e.g. run.sh or report.md",
                  },
                  kind: {
                    type: "string",
                    enum: ["script", "template"],
                    description: "Optional; inferred from the file extension when omitted",
                  },
                  content: { type: "string", description: "File content (≤16KB chars)" },
                },
                required: ["name", "content"],
                additionalProperties: false,
              },
            },
          },
          required: ["action"],
          additionalProperties: false,
        },
        async run(raw): Promise<ToolResult> {
          try {
            const input = asObject(raw);
            const action = requiredString(input, "action").trim();
            if (!["create", "update", "delete", "list"].includes(action)) {
              return fail("INVALID_ARGS", "action must be create, update, delete or list");
            }
            if (action === "list") {
              const result = await options.author!({ action: "list" });
              return {
                ok: result.ok,
                content: result.message,
                ...(result.ok ? {} : { error: { code: "SKILL_AUTHOR_FAILED", message: result.message, retryable: false } }),
                meta: result.skills ? { skills: result.skills } : undefined,
              };
            }
            const name = requiredString(input, "name").trim();
            const description =
              typeof input.description === "string" ? input.description.trim() : undefined;
            const body = typeof input.body === "string" ? input.body : undefined;
            const triggers = Array.isArray(input.triggers)
              ? input.triggers
                  .filter((item): item is string => typeof item === "string")
                  .map((item) => item.trim())
                  .filter(Boolean)
                  .slice(0, 8)
              : undefined;
            const assets = Array.isArray(input.assets)
              ? input.assets
                  .filter((item): item is Record<string, unknown> =>
                    typeof item === "object" && item !== null && !Array.isArray(item),
                  )
                  .map((item) => {
                    const assetKind: SkillAssetKind | undefined =
                      item.kind === "script" || item.kind === "template" ? item.kind : undefined;
                    return {
                      name: typeof item.name === "string" ? item.name.trim() : "",
                      ...(assetKind ? { kind: assetKind } : {}),
                      content: typeof item.content === "string" ? item.content : "",
                    };
                  })
              : undefined;
            if (action === "create") {
              if (!description) return fail("INVALID_ARGS", "description is required for create");
              if (!body) return fail("INVALID_ARGS", "body is required for create");
              if (!triggers || triggers.length === 0) {
                return fail("INVALID_ARGS", "triggers is required for create");
              }
            }
            if (
              action === "update" &&
              !description &&
              !triggers &&
              !body &&
              assets === undefined
            ) {
              return fail("INVALID_ARGS", "update needs description, triggers, body or assets");
            }
            const result = await options.author!({
              action: action as "create" | "update" | "delete",
              name,
              description,
              triggers,
              body,
              ...(assets !== undefined ? { assets } : {}),
            });
            return {
              ok: result.ok,
              content: result.message,
              ...(result.ok
                ? {}
                : {
                    error: {
                      code: "SKILL_AUTHOR_FAILED",
                      message: result.message,
                      retryable: false,
                    },
                  }),
              meta: result.name ? { skill: result.name } : undefined,
            };
          } catch (error) {
            return skillToolFailure(error);
          }
        },
      }
    : null;

  return authorTool ? [loadTool, searchTool, authorTool] : [loadTool, searchTool];
}
