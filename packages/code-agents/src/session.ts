import { readFile, readdir, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { atomicWrite } from "@hl/harness";
import type { CodeAgentProvider } from "@hl/protocol";

export interface StoredUsage {
  used: number;
  size: number;
}

export interface StoredSession {
  provider: CodeAgentProvider;
  sessionId: string;
  workspace: string;
  updatedAt: number;
  usage?: StoredUsage;
  summary?: string;
  /** 上下文接近阈值后置位：下一次任务不再续用这条 session，只注入 summary */
  resumeDisabled?: boolean;
  /** 创建时的全局配置版本；配置变更后不续聊，避免新旧配置混用 */
  configRevision?: number;
  /** 创建时实际使用的模型；模型变了不再续聊，否则执行手会沿用旧 session 的模型 */
  model?: string;
}

/**
 * 执行手的 per-bot 持久化。
 *
 * 会话文件与 run 日志分开放：会话用于续聊，日志用于事后排查，互不影响。
 */
export class CodeAgentSessionStore {
  private readonly root: string;

  constructor(root: string) {
    this.root = root;
  }

  private botDir(botId: string): string {
    return path.join(this.root, botId);
  }

  private sessionFile(botId: string): string {
    return path.join(this.botDir(botId), "session.json");
  }

  async read(botId: string): Promise<StoredSession | null> {
    try {
      const raw = await readFile(this.sessionFile(botId), "utf8");
      const parsed = JSON.parse(raw) as StoredSession;
      if (!parsed?.sessionId || !parsed?.provider) return null;
      return parsed;
    } catch {
      return null;
    }
  }

  async write(botId: string, session: StoredSession): Promise<void> {
    await atomicWrite(this.sessionFile(botId), `${JSON.stringify(session, null, 2)}\n`, 0o600);
  }

  async clear(botId: string): Promise<void> {
    await atomicWrite(this.sessionFile(botId), "", 0o600);
  }

  /**
   * 追加执行日志。按 provider 存一个文件——同一个会话的多次派活写在一起，
   * 界面看到的一条记录=一个会话，而不是一次任务。taskId 参数保留给审计文件名，
   * 日志本身不再按任务拆分。
   */
  async appendRunLog(
    botId: string,
    _taskId: string,
    text: string,
    provider?: CodeAgentProvider,
  ): Promise<void> {
    const name = provider ?? "unknown";
    const file = path.join(this.botDir(botId), "runs", `${name}.log`);
    let previous = "";
    try {
      previous = await readFile(file, "utf8");
    } catch {
      previous = "";
    }
    await atomicWrite(file, previous + text, 0o600);
  }

  /** 从日志内容推断 provider：新日志读首行标记，旧日志按 ACP _meta 探测 */
  private async providerOf(file: string): Promise<CodeAgentProvider | undefined> {
    try {
      const raw = await readFile(file, "utf8");
      const head = raw.slice(0, 2000);
      const marked = head.match(/^# provider=(\w+)/);
      if (marked?.[1] === "pi" || marked?.[1] === "codebuddy") return marked[1];
      if (head.includes('"piAcp"')) return "pi";
      if (head.includes('"codebuddy"') || head.includes('"codebuddy.ai"')) return "codebuddy";
    } catch {
      // 读不到就归为未知
    }
    return undefined;
  }

  /**
   * 把旧格式 runs/<taskId>.log 合并进 runs/<provider>.log，再删掉旧文件。
   * 只在 listRuns 时做一次，用户无感；合并后同一会话的历史就是一条记录。
   */
  private async migrateLegacyRuns(botId: string): Promise<void> {
    const dir = path.join(this.botDir(botId), "runs");
    let names: string[];
    try {
      names = await readdir(dir);
    } catch {
      return;
    }
    const legacy = names.filter(
      (name) => name.endsWith(".log") && name !== "pi.log" && name !== "codebuddy.log",
    );
    if (legacy.length === 0) return;
    // 按修改时间正序，保证合并后的时间线正确
    const sorted = await Promise.all(
      legacy.map(async (name) => ({
        name,
        mtime: (await stat(path.join(dir, name)).catch(() => null))?.mtimeMs ?? 0,
      })),
    );
    sorted.sort((a, b) => a.mtime - b.mtime);
    for (const { name } of sorted) {
      const file = path.join(dir, name);
      const provider = await this.providerOf(file);
      if (!provider) continue;
      const target = path.join(dir, `${provider}.log`);
      const oldRaw = await readFile(file, "utf8").catch(() => "");
      const targetRaw = await readFile(target, "utf8").catch(() => "");
      // 去掉旧首行的 provider 标记，避免合并后中间夹标记
      const body = oldRaw.replace(/^# provider=\w+\n/, "");
      await atomicWrite(target, targetRaw + body, 0o600);
      await unlink(file).catch(() => undefined);
    }
  }

  /** 列出该 Bot 的执行记录，按时间倒序；传 provider 时只看对应执行手 */
  async listRuns(
    botId: string,
    provider?: CodeAgentProvider,
  ): Promise<Array<{ taskId: string; updatedAt: number; bytes: number; provider?: CodeAgentProvider }>> {
    const dir = path.join(this.botDir(botId), "runs");
    await this.migrateLegacyRuns(botId);
    let names: string[];
    try {
      names = (await readdir(dir)).filter((name) => name.endsWith(".log"));
    } catch {
      return [];
    }
    const rows = await Promise.all(
      names.map(async (name) => {
        const file = path.join(dir, name);
        const info = await stat(file).catch(() => null);
        const stem = name.slice(0, -4);
        // 新格式：文件名就是 provider（pi.log / codebuddy.log）
        const direct: CodeAgentProvider | undefined =
          stem === "pi" || stem === "codebuddy" ? stem : undefined;
        return {
          taskId: stem,
          updatedAt: info?.mtimeMs ?? 0,
          bytes: info?.size ?? 0,
          provider: direct ?? (await this.providerOf(file)),
        };
      }),
    );
    const filtered = provider ? rows.filter((row) => row.provider === provider) : rows;
    return filtered.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  /** 读取一条会话的完整日志（JSONL 的 session/update + stderr + 结束标记） */
  async readRun(botId: string, taskId: string): Promise<string | null> {
    // 防目录穿越：只允许 provider 名或 code-xxxxxxxx 形式
    if (!/^[A-Za-z0-9_-]+$/.test(taskId)) return null;
    try {
      const raw = await readFile(path.join(this.botDir(botId), "runs", `${taskId}.log`), "utf8");
      return raw.replace(/^# provider=\w+\n/, "");
    } catch {
      return null;
    }
  }

  async appendApproval(botId: string, taskId: string, entry: Record<string, unknown>): Promise<void> {
    const file = path.join(this.botDir(botId), "approvals", `${taskId}.jsonl`);
    let previous = "";
    try {
      previous = await readFile(file, "utf8");
    } catch {
      previous = "";
    }
    await atomicWrite(file, `${previous}${JSON.stringify(entry)}\n`, 0o600);
  }
}
