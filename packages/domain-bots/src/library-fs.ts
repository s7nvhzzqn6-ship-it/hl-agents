import { execFile } from "node:child_process";
import { lstat, readdir, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { assertAllowedUrl } from "@hl/harness";
import { expandHome } from "./settings.ts";

const run = promisify(execFile);
export const MAX_ARCHIVE_BYTES = 20 * 1024 * 1024;
const MAX_EXTRACTED_BYTES = 50 * 1024 * 1024;
const MAX_EXTRACTED_FILES = 2_000;

export type ErrorFactory = (message: string) => never;

export function decodeUrlPart(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function normalizeRelativeSubdir(value: string | undefined, fail: ErrorFactory): string | undefined {
  if (!value) return undefined;
  const parts = value.replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.some((part) => part === "..")) fail("subdir must not contain ..");
  return parts.join("/") || undefined;
}

export async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

export async function isDirectory(target: string): Promise<boolean> {
  const info = await stat(target).catch(() => null);
  return info?.isDirectory() === true;
}

/** 解压后清理非普通文件（符号链接、设备文件），并限制体积与数量 */
export async function sanitizeTree(root: string, fail: ErrorFactory): Promise<void> {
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
      if (files > MAX_EXTRACTED_FILES || bytes > MAX_EXTRACTED_BYTES) fail("archive is too large after extraction");
    }
  };
  await walk(root);
}
/** 递归找含指定 manifest 的目录；找到后不再向下，限制深度与数量 */
export async function findManifestDirs(
  root: string,
  manifestName: string,
  subdir: string | undefined,
  maxDepth: number,
  maxCandidates: number,
): Promise<string[]> {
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
    const hasManifest = entries.some((entry) => entry.isFile() && entry.name === manifestName);
    const dirs = entries.filter((entry) => entry.isDirectory() && !entry.name.startsWith("."));
    if (!hasManifest && dirs.length === 1) base = path.join(root, dirs[0]!.name);
  }
  const found: string[] = [];
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth || found.length >= maxCandidates) return;
    const info = await stat(path.join(dir, manifestName)).catch(() => null);
    if (info?.isFile()) {
      found.push(dir);
      return;
    }
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === "node_modules" || entry.name === ".git" || entry.name.startsWith(".")) continue;
      await walk(path.join(dir, entry.name), depth + 1);
    }
  };
  await walk(base, 0);
  return found;
}

export interface ParsedLibrarySource {
  kind: "github" | "git" | "archive" | "file";
  displayUrl: string;
  url: string;
  gitUrl?: string;
  ref?: string;
  subdir?: string;
}

export function parseLibrarySource(
  input: string,
  refOverride: string | undefined,
  subdirOverride: string | undefined,
  fileSuffix: ".md" | ".json",
  linkLabel: string,
  fail: ErrorFactory,
): ParsedLibrarySource {
  const trimmed = input.trim();
  if (!trimmed) fail("url is required");
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    fail("url must be an absolute http(s) url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") fail("url must use http or https");
  if (url.hostname === "github.com" || url.hostname === "www.github.com") {
    const segments = url.pathname.split("/").filter(Boolean);
    const owner = segments[0];
    const repo = segments[1]?.replace(/\.git$/i, "");
    if (!owner || !repo) fail("github url must be /owner/repo");
    let ref = refOverride;
    let subdir = subdirOverride;
    if (segments[2] === "tree" && segments[3]) {
      ref = refOverride ?? decodeUrlPart(segments[3]);
      subdir = subdirOverride ?? segments.slice(4).map(decodeUrlPart).join("/");
    } else if (segments[2] === "blob" && segments[3]) {
      ref = refOverride ?? decodeUrlPart(segments[3]);
      const rest = segments.slice(4).map(decodeUrlPart);
      if (rest[rest.length - 1]?.toLowerCase() === fileSuffix.slice(1)) rest.pop();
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
      subdir: normalizeRelativeSubdir(subdir, fail),
    };
  }
  if (/\.git$/i.test(url.pathname)) {
    return {
      kind: "git",
      displayUrl: trimmed,
      url: trimmed,
      gitUrl: trimmed,
      subdir: normalizeRelativeSubdir(subdirOverride, fail),
    };
  }
  const pathname = url.pathname.toLowerCase();
  if (pathname.endsWith(fileSuffix)) return { kind: "file", displayUrl: trimmed, url: trimmed };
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
      subdir: normalizeRelativeSubdir(subdirOverride, fail),
    };
  }
  fail(`unsupported url: use github repo, git url, zip/tar.gz archive or a ${linkLabel} link`);
}

export async function downloadArchive(
  source: string,
  dest: string,
  options: {
    fetcher: typeof fetch;
    timeoutMs: number;
    allowPrivateNetwork: boolean;
    userAgent: string;
    fail: ErrorFactory;
  },
): Promise<void> {
  let current = new URL(source);
  for (let hop = 0; hop < 5; hop += 1) {
    await assertAllowedUrl(current, options.allowPrivateNetwork);
    const response = await options.fetcher(current, {
      redirect: "manual",
      headers: { "user-agent": options.userAgent },
      signal: AbortSignal.timeout(options.timeoutMs),
    });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) options.fail("redirect without location");
      current = new URL(location!, current);
      continue;
    }
    if (!response.ok) options.fail(`download failed: HTTP ${response.status}`);
    const buffer = Buffer.from(await response.arrayBuffer());
    if (buffer.byteLength > MAX_ARCHIVE_BYTES) options.fail("archive exceeds 20MB");
    await writeFile(dest, buffer, { mode: 0o600 });
    return;
  }
  options.fail("too many redirects");
}

export async function extractArchive(
  archive: string,
  dest: string,
  timeoutMs: number,
  fail: ErrorFactory,
): Promise<void> {
  // Git Bash 的 tar/unzip 会把 Windows 绝对路径里的 "C:" 当成远程主机；统一在归档目录执行并传相对路径。
  const cwd = path.dirname(archive);
  const relativeArchive = path.basename(archive);
  const relativeDest = path.relative(cwd, dest).split(path.sep).join("/");
  try {
    if (/\.zip$/i.test(archive)) {
      await run("unzip", ["-q", relativeArchive, "-d", relativeDest], { cwd, timeout: timeoutMs });
    } else {
      await run("tar", ["-xzf", relativeArchive, "-C", relativeDest], { cwd, timeout: timeoutMs });
    }
  } catch (error) {
    fail(`extract failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export async function resolveLocalDir(input: string, mustExist: boolean, fail: ErrorFactory): Promise<string> {
  const expanded = expandHome(input.trim());
  if (!expanded) fail("path is required");
  if (!path.isAbsolute(expanded)) fail("local dir must be an absolute path");
  const resolved = path.resolve(expanded);
  if (mustExist && !(await isDirectory(resolved))) fail("local dir does not exist");
  return resolved;
}
