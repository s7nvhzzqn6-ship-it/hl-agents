import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";

export class PathFailure extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PathFailure";
    this.code = code;
  }
}

const DENIED_PATHS = new Set([".hl/config.yaml", ".hl/config.yml"]);

export async function resolveWorkspacePath(
  workspace: string,
  input: string,
  options: { forWrite?: boolean; extraRoots?: string[] } = {},
): Promise<{ absolute: string; relative: string }> {
  const workspaceAbs = path.resolve(workspace);
  const workspaceReal = await realpath(workspaceAbs).catch(() => workspaceAbs);
  // 用逻辑绝对路径做包含判断：macOS 的 /var 会 realpath 成 /private/var，
  // 若拿 workspaceReal 去 resolve 一个 /var 开头的绝对路径，会被误判成越界。
  const absolute = path.resolve(workspaceAbs, input);
  const relative = path.relative(workspaceAbs, absolute);

  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    // 允许宿主层显式授权的额外根目录（如 Bot 记忆目录）
    for (const root of options.extraRoots ?? []) {
      const rootAbs = path.resolve(root);
      const rel = path.relative(rootAbs, absolute);
      if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
        return { absolute, relative: rel.split(path.sep).join("/") };
      }
    }
    throw new PathFailure("PATH_OUTSIDE_WORKSPACE", `path escapes workspace: ${input}`);
  }

  const normalized = relative.split(path.sep).join("/");
  if (DENIED_PATHS.has(normalized) || path.posix.basename(normalized) === ".env") {
    throw new PathFailure("PERMISSION", `path is denied by policy: ${normalized}`);
  }

  if (options.forWrite) {
    await assertWritableTarget(workspaceReal, absolute);
  } else {
    await assertReadableTarget(workspaceReal, absolute);
  }

  return { absolute, relative: normalized };
}

async function assertReadableTarget(workspaceReal: string, absolute: string): Promise<void> {
  try {
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) {
      throw new PathFailure("PERMISSION", "symbolic links are not allowed");
    }
    const real = await realpath(absolute);
    assertInside(workspaceReal, real);
  } catch (error) {
    if (error instanceof PathFailure) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function assertWritableTarget(workspaceReal: string, absolute: string): Promise<void> {
  try {
    const info = await lstat(absolute);
    if (info.isSymbolicLink()) {
      throw new PathFailure("PERMISSION", "symbolic links are not allowed");
    }
    const real = await realpath(absolute);
    assertInside(workspaceReal, real);
    return;
  } catch (error) {
    if (error instanceof PathFailure) throw error;
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  let parent = path.dirname(absolute);
  while (!existsSync(parent)) {
    const next = path.dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  const parentReal = await realpath(parent);
  assertInside(workspaceReal, parentReal);
}

function assertInside(workspaceReal: string, target: string): void {
  const rel = path.relative(workspaceReal, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new PathFailure("PATH_OUTSIDE_WORKSPACE", "resolved path escapes workspace");
  }
}

export async function atomicWrite(
  absolute: string,
  content: string,
  mode?: number,
): Promise<void> {
  const dir = path.dirname(absolute);
  await mkdir(dir, { recursive: true });
  const temp = path.join(dir, `.${path.basename(absolute)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, content, { encoding: "utf8", mode: mode ?? 0o644 });
    if (mode !== undefined) await chmod(temp, mode);
    await rename(temp, absolute);
  } finally {
    await rm(temp, { force: true });
  }
}
