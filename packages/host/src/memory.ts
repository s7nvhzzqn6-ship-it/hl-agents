import { execFile } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
const MAX_DIFF_CHARS = 16_000;
const MAX_LOG_COMMITS = 100;

export interface MemoryCommit {
  hash: string;
  subject: string;
  date: string;
}

/**
 * 每 Bot 的记忆 Git 仓库：~/.hl/bots/<id>/memory/（含 MEMORY.md）。
 * 一次 Turn 内的多次记忆修改合并为一个 commit。
 */
export class MemoryStore {
  private readonly registryRoot: string;
  private readonly inFlight = new Map<string, Promise<boolean>>();

  constructor(registryRoot: string) {
    this.registryRoot = registryRoot;
  }

  private dir(botId: string): string {
    return path.join(this.registryRoot, botId, "memory");
  }

  private async git(botId: string, args: string[]): Promise<string> {
    const result = await exec("git", ["-C", this.dir(botId), ...args], {
      timeout: 10_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    return result.stdout;
  }

  /** 确保仓库已初始化（幂等）：建立 MEMORY.md 基线 commit */
  async ensure(botId: string): Promise<void> {
    await this.initIfMissing(botId);
  }

  /** 仓库缺失时初始化（git init + 初始 commit）；不走提交队列，避免递归死锁 */
  private async initIfMissing(botId: string): Promise<void> {
    const dir = this.dir(botId);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const memoryFile = path.join(dir, "MEMORY.md");
    try {
      await readFile(memoryFile, "utf8");
    } catch {
      await writeFile(memoryFile, "# 核心记忆\n\n", { mode: 0o600 });
    }
    try {
      await this.git(botId, ["rev-parse", "--is-inside-work-tree"]);
      return;
    } catch {
      await exec("git", ["init", "--quiet"], { cwd: dir, timeout: 10_000 });
    }
    await this.git(botId, ["add", "-A"]);
    await this.git(botId, [
      "-c",
      "user.name=hl",
      "-c",
      "user.email=hl@local",
      "commit",
      "--quiet",
      "-m",
      "Initialize memory repository",
    ]);
  }

  /** 有变更才提交；返回是否产生了 commit */
  async commit(botId: string, message: string): Promise<boolean> {
    // 串行化同一 Bot 的提交
    const previous = this.inFlight.get(botId) ?? Promise.resolve();
    const task = previous
      .then(async () => {
        await this.initIfMissing(botId);
        await this.git(botId, ["add", "-A"]);
        const status = await this.git(botId, ["status", "--porcelain"]);
        if (!status.trim()) return false;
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
        return true;
      })
      .catch(() => false);
    this.inFlight.set(botId, task);
    return await task;
  }

  async log(botId: string, limit = 30): Promise<MemoryCommit[]> {
    try {
      const out = await this.git(botId, [
        "log",
        "--max-count=" + Math.max(1, Math.min(limit, MAX_LOG_COMMITS)),
        "--pretty=format:%H%x1f%ad%x1f%s",
        "--date=iso-strict",
      ]);
      return out
        .split("\n")
        .filter(Boolean)
        .map((line) => {
          const [hash, date, subject] = line.split("\x1f");
          return { hash, date, subject: subject ?? "" };
        });
    } catch {
      return [];
    }
  }

  async show(botId: string, hash: string): Promise<string> {
    if (!/^[0-9a-f]{7,40}$/i.test(hash)) throw new Error("invalid commit hash");
    try {
      const diff = await this.git(botId, ["show", "--stat", "--patch", hash, "--"]);
      return diff.slice(0, MAX_DIFF_CHARS);
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : String(error));
    }
  }
}
