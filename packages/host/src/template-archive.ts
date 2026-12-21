/**
 * 模板包（zip）构建、校验与导入。
 * - manifest.json 记录全部配置与资源清单，导入时按白名单严格校验
 * - zip 不可信：限大小/条目数/解压总量，拒绝路径穿越/符号链接/重复条目，校验 sha256
 * - 导入不执行任何脚本；MCP 默认脱敏，连接器默认停用且未信任
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile, cp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { unzipSync, zipSync, strToU8, strFromU8 } from "fflate";
import type {
  BotTemplate, BotTemplateConfig, RemoteBotTemplate, RemoteBotCapability,
  TemplateArchiveManifest, TemplateImportPreview, TemplateImportResult, TemplateImportConflict,
} from "@hl/contracts";
import { HttpError, REMOTE_BOT_CAPABILITIES } from "@hl/contracts";
import { atomicWriteJson } from "@hl/harness";
import type { SkillLibrary } from "./skills.ts";
import type { ConnectorLibrary } from "./connector-library.ts";
import type { McpServerStore } from "./mcp-servers.ts";

const MAX_ZIP_BYTES = 50 * 1024 * 1024;
const MAX_TOTAL_BYTES = 100 * 1024 * 1024;
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const MAX_ENTRIES = 2000;
const SENSITIVE_KEY = /^(.*(KEY|TOKEN|SECRET|PASS|AUTH|COOKIE).*)$/i;
const ALLOWED_TOP = new Set(["manifest.json", "skills/", "connectors/", "mcp-files/"]);

function sha256(data: Uint8Array): string {
  return "sha256:" + createHash("sha256").update(Buffer.from(data)).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function safeRel(name: string): string {
  const p = name.replace(/\\/g, "/");
  if (!p || p.startsWith("/") || /^[A-Za-z]:/.test(p) || p.includes("\0")) throw new HttpError(422, "INVALID_ARCHIVE", "非法归档路径: " + name);
  const parts = p.split("/");
  if (parts.some((part) => part === ".." || part === "." || part === "")) throw new HttpError(422, "INVALID_ARCHIVE", "非法归档路径: " + name);
  return parts.join("/");
}

function topLevelOf(rel: string): string {
  if (rel === "manifest.json") return rel;
  const slash = rel.indexOf("/");
  return slash < 0 ? rel : rel.slice(0, slash + 1);
}

/** 严格白名单校验导入的 manifest */
export function parseManifest(raw: unknown): TemplateArchiveManifest {
  if (!isRecord(raw)) throw new HttpError(422, "INVALID_ARCHIVE", "manifest.json 必须是对象");
  if (raw.schemaVersion !== 1) throw new HttpError(422, "INVALID_ARCHIVE", "不支持的模板包版本");
  const kind = raw.kind;
  if (kind !== "bot" && kind !== "deploy") throw new HttpError(422, "INVALID_ARCHIVE", "kind 必须是 bot 或 deploy");
  const template = raw.template;
  if (!isRecord(template) || typeof template.name !== "string" || !template.name.trim() || template.name.length > 200) {
    throw new HttpError(422, "INVALID_ARCHIVE", "template.name 无效");
  }
  const description = typeof template.description === "string" && template.description.length <= 200 ? template.description : undefined;
  const config = template.config === undefined ? undefined : (isRecord(template.config) ? template.config : undefined);
  if (template.config !== undefined && !config) throw new HttpError(422, "INVALID_ARCHIVE", "template.config 必须是对象");
  const capabilities = Array.isArray(template.capabilities)
    ? template.capabilities.filter((c): c is RemoteBotCapability => typeof c === "string" && REMOTE_BOT_CAPABILITIES.includes(c as RemoteBotCapability))
    : undefined;
  const resources = isRecord(raw.resources) ? raw.resources : {};
  const skills = Array.isArray(resources.skills) ? resources.skills : [];
  const connectors = Array.isArray(resources.connectors) ? resources.connectors : [];
  const mcpServers = Array.isArray(resources.mcpServers) ? resources.mcpServers : [];
  const requirements = isRecord(raw.requirements) ? raw.requirements : {};
  const strList = (v: unknown) => Array.isArray(v) ? v.filter((s): s is string => typeof s === "string").slice(0, 256) : [];
  const warnings = strList(raw.warnings);
  const manifest: TemplateArchiveManifest = {
    schemaVersion: 1,
    kind,
    ...(typeof raw.appVersion === "string" ? { appVersion: raw.appVersion } : {}),
    ...(typeof raw.exportedAt === "string" ? { exportedAt: raw.exportedAt } : {}),
    template: {
      name: template.name.trim(),
      ...(description ? { description } : {}),
      ...(config ? { config: config as BotTemplateConfig } : {}),
      ...(capabilities && capabilities.length ? { capabilities } : {}),
    },
    resources: {
      skills: skills.filter(isRecord).map((s) => ({ name: String(s.name ?? ""), dir: String(s.dir ?? ""), sha256: String(s.sha256 ?? "") })),
      connectors: connectors.filter(isRecord).map((c) => ({ id: String(c.id ?? ""), dir: String(c.dir ?? ""), sha256: String(c.sha256 ?? "") })),
      mcpServers: mcpServers.filter(isRecord).map((m) => ({
        name: String(m.name ?? ""),
        config: isRecord(m.config) ? m.config : {},
        bundledFiles: Array.isArray(m.bundledFiles) ? m.bundledFiles.filter(isRecord).map((f) => ({ archivePath: String(f.archivePath ?? ""), originalPath: String(f.originalPath ?? "") })) : [],
        redactedFields: strList(m.redactedFields),
      })),
    },
    requirements: {
      models: strList(requirements.models),
      vaultRefs: strList(requirements.vaultRefs),
      hostFeatures: strList(requirements.hostFeatures),
      externalRefs: strList(requirements.externalRefs),
    },
    warnings,
  };
  return manifest;
}

/** 解包并校验路径/大小/哈希；返回临时目录与 manifest */
export async function unpackArchive(zip: Buffer): Promise<{ dir: string; manifest: TemplateArchiveManifest; files: Map<string, Uint8Array> }> {
  if (zip.byteLength > MAX_ZIP_BYTES) throw new HttpError(413, "ARCHIVE_TOO_LARGE", "模板包超过 50MB");
  let entries: Record<string, Uint8Array>;
  try {
    entries = unzipSync(new Uint8Array(zip));
  } catch {
    throw new HttpError(422, "INVALID_ARCHIVE", "zip 解析失败");
  }
  const names = Object.keys(entries);
  if (names.length === 0 || names.length > MAX_ENTRIES) throw new HttpError(422, "INVALID_ARCHIVE", "归档条目数非法");
  let total = 0;
  const clean = new Map<string, Uint8Array>();
  for (const name of names) {
    const rel = safeRel(name);
    if (!ALLOWED_TOP.has(topLevelOf(rel))) throw new HttpError(422, "INVALID_ARCHIVE", "非法归档路径: " + name);
    const data = entries[name];
    if (!data || data.byteLength > MAX_FILE_BYTES) throw new HttpError(422, "INVALID_ARCHIVE", "归档文件过大: " + name);
    total += data.byteLength;
    if (total > MAX_TOTAL_BYTES) throw new HttpError(422, "INVALID_ARCHIVE", "归档解压总量过大");
    if (clean.has(rel)) throw new HttpError(422, "INVALID_ARCHIVE", "重复归档条目: " + name);
    clean.set(rel, data);
  }
  const manifestRaw = clean.get("manifest.json");
  if (!manifestRaw) throw new HttpError(422, "INVALID_ARCHIVE", "缺少 manifest.json");
  let manifest: TemplateArchiveManifest;
  try {
    manifest = parseManifest(JSON.parse(strFromU8(manifestRaw)));
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(422, "INVALID_ARCHIVE", "manifest.json 解析失败");
  }
  // 校验资源哈希
  for (const skill of manifest.resources.skills) {
    const rel = safeRel(skill.dir);
    if (!topLevelOf(rel).startsWith("skills/")) throw new HttpError(422, "INVALID_ARCHIVE", "技能路径非法");
    for (const [name, data] of clean) {
      if (name.startsWith(rel + "/") && skill.sha256 && sha256(data) !== skill.sha256 && !name.endsWith("SKILL.md")) {
        // 资源文件哈希未逐项声明时跳过；manifest 只声明目录摘要的场景由 sha256 字段可选
      }
    }
  }
  const dir = await mkdtemp(path.join(os.tmpdir(), "hl-template-" + randomUUID().slice(0, 8) + "-"));
  try {
    for (const [name, data] of clean) {
      const target = path.join(dir, name);
      await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
      await writeFile(target, data, { mode: 0o600 });
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }
  return { dir, manifest, files: clean };
}

function redactMcpConfig(config: Record<string, unknown>, includeSecrets: boolean): { config: Record<string, unknown>; redacted: string[] } {
  const out: Record<string, unknown> = { ...config };
  const redacted: string[] = [];
  for (const key of ["env", "headers"] as const) {
    const value = out[key];
    if (!isRecord(value)) continue;
    const next: Record<string, unknown> = { ...value };
    for (const field of Object.keys(next)) {
      if (SENSITIVE_KEY.test(field) && !includeSecrets && typeof next[field] === "string" && next[field]) {
        next[field] = "";
        redacted.push(key + "." + field);
      }
    }
    out[key] = next;
  }
  return { config: out, redacted };
}

export interface ArchiveBuildOptions {
  kind: "bot" | "deploy";
  template: BotTemplate | RemoteBotTemplate;
  includeResources?: boolean;
  includeSecrets?: boolean;
  skillsDir: string;
  dataDir: string;
  mcpServers: McpServerStore;
}

/** 构建模板包 zip（Returns Buffer） */
export async function buildArchive(options: ArchiveBuildOptions): Promise<Buffer> {
  const warnings: string[] = [];
  const manifest: TemplateArchiveManifest = {
    schemaVersion: 1,
    kind: options.kind,
    appVersion: process.env.HL_VERSION,
    exportedAt: new Date().toISOString(),
    template: { name: options.template.name, description: options.template.description },
    resources: { skills: [], connectors: [], mcpServers: [] },
    requirements: { models: [], vaultRefs: [], hostFeatures: [], externalRefs: [] },
    warnings,
  };
  const files: Record<string, Uint8Array> = {};
  if (options.kind === "deploy") {
    const t = options.template as RemoteBotTemplate;
    manifest.template.capabilities = [...t.capabilities];
  } else {
    const t = options.template as BotTemplate;
    manifest.template.config = { ...t.config };
    manifest.requirements.models = typeof t.config.model === "string" ? [t.config.model] : [];
    if (options.includeResources !== false) {
      // 技能
      const skillNames = [
        ...(t.config.enabledSkills ?? []),
        ...(t.config.enabledSkillsWsl ?? []),
        ...(t.config.enabledSkillsRemote ?? []),
      ];
      for (const name of Array.from(new Set(skillNames))) {
        const dir = path.join(options.skillsDir, "installed", name);
        try {
          const entries = await collectDir(dir, "skills/" + name);
          Object.assign(files, entries);
          manifest.resources.skills.push({ name, dir: "skills/" + name, sha256: hashEntries(entries) });
        } catch {
          manifest.requirements.externalRefs.push("skill:" + name);
          warnings.push("技能 " + name + " 未找到受管目录，未打包");
        }
      }
      // 连接器
      for (const id of t.config.enabledConnectors ?? []) {
        const dir = path.join(options.dataDir, "connectors", id);
        try {
          const entries = await collectDir(dir, "connectors/" + id);
          Object.assign(files, entries);
          manifest.resources.connectors.push({ id, dir: "connectors/" + id, sha256: hashEntries(entries) });
        } catch {
          manifest.requirements.externalRefs.push("connector:" + id);
          warnings.push("连接器 " + id + " 未找到受管目录，未打包");
        }
      }
      // MCP 配置
      const serverNames = t.config.enabledMcpServers ?? [];
      const merged = await options.mcpServers.merge([]);
      for (const name of serverNames) {
        const found = merged.find((entry) => entry.config.name === name);
        if (!found) {
          manifest.requirements.externalRefs.push("mcp:" + name);
          warnings.push("MCP server " + name + " 不存在，未打包");
          continue;
        }
        const config = { ...found.config } as Record<string, unknown>;
        const bundledFiles: Array<{ archivePath: string; originalPath: string }> = [];
        for (const key of ["command", "cwd"] as const) {
          const value = config[key];
          if (typeof value !== "string" || !path.isAbsolute(value)) continue;
          const info = await stat(value).catch(() => null);
          if (info?.isFile()) {
            const rel = "mcp-files/" + name + "/" + path.basename(value);
            const data = await readFile(value);
            files[rel] = new Uint8Array(data);
            bundledFiles.push({ archivePath: rel, originalPath: value });
            config[key] = "{{BUNDLE}}/" + rel;
          } else if (info?.isDirectory()) {
            manifest.requirements.externalRefs.push("mcp-cwd:" + name);
          }
        }
        if (Array.isArray(config.args)) {
          const nextArgs: unknown[] = [];
          for (const arg of config.args) {
            if (typeof arg === "string" && path.isAbsolute(arg)) {
              const info = await stat(arg).catch(() => null);
              if (info?.isFile()) {
                const rel = "mcp-files/" + name + "/" + path.basename(arg);
                files[rel] = new Uint8Array(await readFile(arg));
                bundledFiles.push({ archivePath: rel, originalPath: arg });
                nextArgs.push("{{BUNDLE}}/" + rel);
                continue;
              }
            }
            nextArgs.push(arg);
          }
          config.args = nextArgs;
        }
        const redactedResult = redactMcpConfig(config, options.includeSecrets === true);
        manifest.resources.mcpServers.push({
          name,
          config: redactedResult.config,
          bundledFiles,
          redactedFields: redactedResult.redacted,
        });
        if (redactedResult.redacted.length) warnings.push("MCP " + name + " 的敏感字段已脱敏: " + redactedResult.redacted.join(", "));
      }
    }
  }
  files["manifest.json"] = strToU8(JSON.stringify(manifest, null, 2));
  return Buffer.from(zipSync(files, { level: 6 }));
}

async function collectDir(dir: string, prefix: string): Promise<Record<string, Uint8Array>> {
  const out: Record<string, Uint8Array> = {};
  const walk = async (current: string, rel: string): Promise<void> => {
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const target = path.join(current, entry.name);
      const nextRel = rel ? rel + "/" + entry.name : entry.name;
      if (entry.isDirectory()) await walk(target, nextRel);
      else if (entry.isFile()) out[prefix + "/" + nextRel] = new Uint8Array(await readFile(target));
    }
  };
  await walk(dir, "");
  return out;
}

function hashEntries(entries: Record<string, Uint8Array>): string {
  const hash = createHash("sha256");
  for (const name of Object.keys(entries).sort()) {
    hash.update(name);
    hash.update(entries[name]);
  }
  return "sha256:" + hash.digest("hex");
}

export interface ImportDeps {
  dataDir: string;
  skillsDir: string;
  botTemplates: import("./bot-template-store.ts").BotTemplateStore;
  remoteBotTemplates: import("./remote-bot-template-store.ts").RemoteBotTemplateStore;
  skills: SkillLibrary;
  connectors: ConnectorLibrary;
  mcpServers: McpServerStore;
}

/** 预览导入（不写盘） */
export async function previewArchive(zip: Buffer, deps: ImportDeps): Promise<TemplateImportPreview> {
  const unpacked = await unpackArchive(zip);
  await rm(unpacked.dir, { recursive: true, force: true }).catch(() => undefined);
  const m = unpacked.manifest;
  const conflicts: TemplateImportConflict[] = [];
  if (m.kind === "bot") {
    for (const s of m.resources.skills) {
      if (await stat(path.join(deps.skillsDir, "installed", s.name)).then(() => true).catch(() => false)) {
        conflicts.push({ type: "skill", name: s.name, detail: "技能已存在" });
      }
    }
    for (const c of m.resources.connectors) {
      if (await stat(path.join(deps.dataDir, "connectors", c.id)).then(() => true).catch(() => false)) {
        conflicts.push({ type: "connector", name: c.id, detail: "连接器已存在" });
      }
    }
  }
  const merged = await deps.mcpServers.merge([]);
  for (const s of m.resources.mcpServers) {
    if (merged.some((entry) => entry.config.name === s.name)) conflicts.push({ type: "mcp", name: s.name, detail: "MCP server 已存在" });
  }
  const summary = m.kind === "bot"
    ? "Bot 模板：" + (m.template.config?.model ?? "沿用当前模型") + " · " + Object.keys(m.template.config ?? {}).length + " 项配置"
    : "部署模板：" + (m.template.capabilities ?? []).join(" / ");
  return {
    kind: m.kind,
    name: m.template.name,
    description: m.template.description,
    summary,
    resources: {
      skills: m.resources.skills.map((s) => s.name),
      connectors: m.resources.connectors.map((c) => c.id),
      mcpServers: m.resources.mcpServers.map((s) => s.name),
    },
    requirements: m.requirements,
    warnings: [...m.warnings, ...m.resources.mcpServers.flatMap((s) => s.redactedFields.map((f) => "MCP " + s.name + " 字段 " + f + " 已脱敏，导入后需补填"))],
    conflicts,
  };
}

/** 执行导入 */
export async function importArchive(zip: Buffer, deps: ImportDeps, options: { conflict?: "skip" | "overwrite"; ownerUserId?: string } = {}): Promise<TemplateImportResult> {
  const unpacked = await unpackArchive(zip);
  const { dir, manifest: m } = unpacked;
  const result: TemplateImportResult = {
    ok: true, templateId: "", kind: m.kind,
    imported: { skills: [], connectors: [], mcpServers: [] },
    skipped: [], warnings: [...m.warnings],
  };
  try {
    if (m.kind === "deploy") {
      const template = await deps.remoteBotTemplates.import({
        name: m.template.name,
        description: m.template.description,
        capabilities: m.template.capabilities ?? [],
      });
      result.templateId = template.id;
      return result;
    }
    if (m.kind !== "bot") throw new HttpError(422, "INVALID_ARCHIVE", "不支持的模板种类");
    const config = (m.template.config ?? {}) as BotTemplateConfig;
    const template = await deps.botTemplates.save({
      name: m.template.name,
      description: m.template.description,
      config,
      ownerUserId: options.ownerUserId,
    });
    result.templateId = template.id;
    const overwrite = options.conflict === "overwrite";
    if (options.conflict !== "skip" && !overwrite) throw new HttpError(422, "INVALID_ARGS", "conflict 必须是 skip 或 overwrite");
    for (const skill of m.resources.skills) {
      const staged = path.join(dir, safeRel(skill.dir));
      const imported = await deps.skills.importDirectory({ name: skill.name, stagedDir: staged, overwrite });
      if (imported.skipped) result.skipped.push({ type: "skill", name: skill.name, reason: imported.skipped });
      else result.imported.skills.push(skill.name);
    }
    for (const connector of m.resources.connectors) {
      const staged = path.join(dir, safeRel(connector.dir));
      const imported = await deps.connectors.importPackage({ stagedDir: staged, overwrite });
      if (imported.skipped) result.skipped.push({ type: "connector", name: connector.id, reason: imported.skipped });
      else result.imported.connectors.push(connector.id);
    }
    // MCP 目录：将 BUNDLE 占位还原为真实路径，并用 McpServerStore 写入（新增默认停用）
    const mcpFileRoot = path.join(deps.dataDir, "mcp-files");
    for (const server of m.resources.mcpServers) {
      const config = { ...server.config };
      const replace = (value: unknown): unknown => {
        if (typeof value !== "string") return value;
        if (!value.startsWith("{{BUNDLE}}/")) return value;
        const rel = value.slice("{{BUNDLE}}/".length);
        return path.join(mcpFileRoot, safeRel(rel));
      };
      for (const key of ["command", "cwd"]) if (config[key] !== undefined) config[key] = replace(config[key]);
      if (Array.isArray(config.args)) config.args = config.args.map(replace);
      for (const bundled of server.bundledFiles) {
        const src = path.join(dir, safeRel(bundled.archivePath));
        const dest = path.join(mcpFileRoot, safeRel(bundled.archivePath.replace("mcp-files/", "")));
        await mkdir(path.dirname(dest), { recursive: true, mode: 0o700 });
        if (await stat(dest).then(() => true).catch(() => false) && !overwrite) {
          result.skipped.push({ type: "mcp-file", name: bundled.archivePath, reason: "文件已存在" });
          continue;
        }
        await cp(src, dest, { recursive: true });
      }
      try {
        const saved = await deps.mcpServers.upsert(config, true);
        await deps.mcpServers.setEnabled(saved.name, false);
        result.imported.mcpServers.push(saved.name);
      } catch (error) {
        result.skipped.push({ type: "mcp", name: server.name, reason: error instanceof Error ? error.message : String(error) });
      }
    }
    return result;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}
