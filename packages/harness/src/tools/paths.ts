import { randomUUID } from "node:crypto";
import { localWorkspaceFs } from "../remote/local.ts";
import type { WorkspaceFs } from "../remote/types.ts";

export class PathFailure extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "PathFailure";
    this.code = code;
  }
}

const DENIED_PATHS = new Set([".hl/config.yaml", ".hl/config.yml"]);

/**
 * 把 WSL 里常用的 Linux 路径写法映射成 Windows 宿主可直接访问的路径：
 * - /mnt/c/Users/... → C:\Users\...（与宿主侧 extraRoots 如 Bot 记忆/知识库目录对齐）
 * - 工作区是 \\wsl$\<distro>\... 时，/root/... 映射回同一 UNC 路径
 * 非 Windows 宿主或普通相对路径保持原样。
 */
function normalizeLocalInputPath(fs: WorkspaceFs, workspaceAbs: string, input: string): string {
  if (fs.kind !== "local" || fs.path.sep !== "\\") return input;
  const drive = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/.exec(input);
  if (drive) {
    const tail = (drive[2] ?? "").replace(/\//g, "\\");
    return `${drive[1]!.toUpperCase()}:\\${tail}`;
  }
  const unc = /^(\\\\wsl(?:\$|\.localhost)\\[^\\]+)/i.exec(workspaceAbs);
  if (unc && input.startsWith("/")) {
    return unc[1] + input.replace(/\//g, "\\");
  }
  return input;
}

export async function resolveWorkspacePath(
  workspace: string,
  input: string,
  options: {
    forWrite?: boolean;
    extraRoots?: string[];
    /** 文件系统；缺省本地（保持既有调用点不变） */
    fs?: WorkspaceFs;
  } = {},
): Promise<{ absolute: string; relative: string }> {
  const fs = options.fs ?? localWorkspaceFs;
  const p = fs.path;
  const workspaceAbs = p.resolve(workspace);
  const workspaceReal = await fs.realpath(workspaceAbs).catch(() => workspaceAbs);
  // 用逻辑绝对路径做包含判断：macOS 的 /var 会 realpath 成 /private/var，
  // 若拿 workspaceReal 去 resolve 一个 /var 开头的绝对路径，会被误判成越界。
  const absolute = p.resolve(workspaceAbs, normalizeLocalInputPath(fs, workspaceAbs, input));
  const relative = p.relative(workspaceAbs, absolute);

  if (relative.startsWith("..") || p.isAbsolute(relative)) {
    // 允许宿主层显式授权的额外根目录（如 Bot 记忆目录）
    for (const root of options.extraRoots ?? []) {
      const rootAbs = p.resolve(root);
      const rel = p.relative(rootAbs, absolute);
      if (!rel.startsWith("..") && !p.isAbsolute(rel)) {
        return { absolute, relative: rel.split(p.sep).join("/") };
      }
    }
    throw new PathFailure("PATH_OUTSIDE_WORKSPACE", `path escapes workspace: ${input}`);
  }

  const normalized = relative.split(p.sep).join("/");
  if (DENIED_PATHS.has(normalized) || p.posix.basename(normalized) === ".env") {
    throw new PathFailure("PERMISSION", `path is denied by policy: ${normalized}`);
  }

  if (options.forWrite) {
    await assertWritableTarget(fs, workspaceReal, absolute);
  } else {
    await assertReadableTarget(fs, workspaceReal, absolute);
  }

  return { absolute, relative: normalized };
}

async function assertReadableTarget(
  fs: WorkspaceFs,
  workspaceReal: string,
  absolute: string,
): Promise<void> {
  try {
    const info = await fs.lstat(absolute);
    if (info.isSymbolicLink()) {
      throw new PathFailure("PERMISSION", "symbolic links are not allowed");
    }
    const real = await fs.realpath(absolute);
    assertInside(fs, workspaceReal, real);
  } catch (error) {
    if (error instanceof PathFailure) throw error;
    if (isNotFound(error)) return;
    throw error;
  }
}

async function assertWritableTarget(
  fs: WorkspaceFs,
  workspaceReal: string,
  absolute: string,
): Promise<void> {
  try {
    const info = await fs.lstat(absolute);
    if (info.isSymbolicLink()) {
      throw new PathFailure("PERMISSION", "symbolic links are not allowed");
    }
    const real = await fs.realpath(absolute);
    assertInside(fs, workspaceReal, real);
    return;
  } catch (error) {
    if (error instanceof PathFailure) throw error;
    if (!isNotFound(error)) throw error;
  }

  let parent = fs.path.dirname(absolute);
  while (!(await fs.isDirectory(parent))) {
    const next = fs.path.dirname(parent);
    if (next === parent) break;
    parent = next;
  }
  const parentReal = await fs.realpath(parent);
  assertInside(fs, workspaceReal, parentReal);
}

function assertInside(fs: WorkspaceFs, workspaceReal: string, target: string): void {
  const rel = fs.path.relative(workspaceReal, target);
  if (rel.startsWith("..") || fs.path.isAbsolute(rel)) {
    throw new PathFailure("PATH_OUTSIDE_WORKSPACE", "resolved path escapes workspace");
  }
}

function isNotFound(error: unknown): boolean {
  return (
    error instanceof Error &&
    ((error as NodeJS.ErrnoException).code === "ENOENT" || /ENOENT|no such file/i.test(error.message))
  );
}

export async function atomicWrite(
  absolute: string,
  content: string,
  mode?: number,
  fs: WorkspaceFs = localWorkspaceFs,
): Promise<void> {
  const dir = fs.path.dirname(absolute);
  await fs.mkdir(dir, { recursive: true });
  const temp = fs.path.join(dir, `.${fs.path.basename(absolute)}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temp, content, { mode: mode ?? 0o644 });
    if (mode !== undefined) await fs.chmod(temp, mode);
    await fs.rename(temp, absolute);
  } finally {
    await fs.rm(temp, { force: true });
  }
}
