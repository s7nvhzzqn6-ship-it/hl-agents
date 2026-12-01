import { readFile } from "node:fs/promises";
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

  async appendRunLog(botId: string, taskId: string, text: string): Promise<void> {
    const file = path.join(this.botDir(botId), "runs", `${taskId}.log`);
    let previous = "";
    try {
      previous = await readFile(file, "utf8");
    } catch {
      previous = "";
    }
    await atomicWrite(file, previous + text, 0o600);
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
