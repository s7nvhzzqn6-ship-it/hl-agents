/**
 * 委派账本（阶段 3）：持久化 bot_delegate 的委派记录，保证重启后可恢复回填。
 *
 * 与 delegation-backfill 的内存 pending 并行：账本负责"先登记后启动 + 重启恢复 + deadline 扫描"，
 * 内存 pending 负责运行时 timer/回填上下文。两条记录以 targetTurnId 关联。
 */
import { atomicWriteJson } from "@hl/harness";
import path from "node:path";
import { readFile } from "node:fs/promises";
import type {
  TaskContract,
  TaskEvidenceResult,
  TaskLifecycleState,
} from "./execution-policy.ts";

export type DelegationStatus = "pending" | "done" | "failed" | "interrupted" | "cancelled";

export interface DelegationRecord {
  id: string;
  kind: "mention" | "tool";
  fromBotId: string;
  fromTurnId?: string;
  targetBotId: string;
  targetTurnId: string;
  targetName: string;
  task: string;
  status: DelegationStatus;
  createdAt: number;
  deadlineAt: number;
  edge?: string;
  /** 任务契约（必需能力/验收标准/重试上限）；旧记录可能没有 */
  contract?: TaskContract;
  /** 任务生命周期状态 */
  state?: TaskLifecycleState;
  /** 已进行的验收退回次数 */
  attempts?: number;
  /** 最近一次宿主验收证据 */
  evidence?: TaskEvidenceResult;
  failureReason?: string;
  /** 承载这次委派的事项（用于把结果写回事项并由来源助理汇总） */
  matterId?: string;
}

const FILE = "delegations.json";
const MAX_RECORDS = 500;

export class DelegationLedger {
  private readonly file: string;
  private records: DelegationRecord[] = [];
  private loaded = false;

  constructor(root: string) {
    this.file = path.join(root, FILE);
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    try {
      const parsed = JSON.parse(await readFile(this.file, "utf8")) as DelegationRecord[];
      if (Array.isArray(parsed)) {
        this.records = parsed.filter(
          (r) => r && typeof r.id === "string" && typeof r.targetTurnId === "string" && typeof r.fromBotId === "string",
        );
      }
    } catch {
      this.records = [];
    }
  }

  private async persist(): Promise<void> {
    await atomicWriteJson(this.file, this.records.slice(0, MAX_RECORDS));
  }

  /** 先登记后启动：在 startTurn 之前落盘 pending 记录。 */
  async create(record: DelegationRecord): Promise<void> {
    await this.load();
    this.records = [record, ...this.records.filter((r) => r.id !== record.id)].slice(0, MAX_RECORDS);
    await this.persist();
  }

  /** 委派启动后绑定真实的 targetTurnId（先登记后启动）。 */
  async updateTarget(id: string, targetTurnId: string): Promise<void> {
    await this.load();
    const record = this.records.find((r) => r.id === id);
    if (!record) return;
    record.targetTurnId = targetTurnId;
    await this.persist();
  }

  /** 按 delegation id 或 targetTurnId 标记终态。 */
  async mark(idOrTurnId: string, status: DelegationStatus): Promise<DelegationRecord | null> {
    await this.load();
    const record = this.records.find((r) => r.id === idOrTurnId || r.targetTurnId === idOrTurnId);
    if (!record) return null;
    record.status = status;
    record.state =
      status === "done"
        ? "verified"
        : status === "failed"
          ? "failed"
          : status === "cancelled" || status === "interrupted"
            ? "blocked"
            : record.state;
    await this.persist();
    return record;
  }

  /** 记录态更新（执行中/等待/受阻等）与验收证据 */
  async updateState(
    idOrTurnId: string,
    patch: Partial<
      Pick<
        DelegationRecord,
        "state" | "attempts" | "evidence" | "failureReason" | "targetTurnId" | "deadlineAt"
      >
    >,
  ): Promise<DelegationRecord | null> {
    await this.load();
    const record = this.records.find((r) => r.id === idOrTurnId || r.targetTurnId === idOrTurnId);
    if (!record) return null;
    Object.assign(record, patch);
    await this.persist();
    return record;
  }

  async get(idOrTurnId: string): Promise<DelegationRecord | null> {
    await this.load();
    return this.records.find((r) => r.id === idOrTurnId || r.targetTurnId === idOrTurnId) ?? null;
  }

  /** 未完成（pending）记录，供启动时恢复与 deadline 扫描。 */
  async pending(now = Date.now()): Promise<DelegationRecord[]> {
    await this.load();
    return this.records.filter((r) => r.status === "pending" && r.deadlineAt > now);
  }

  /** 已过期仍未完成的记录（deadline 已过）。 */
  async expired(now = Date.now()): Promise<DelegationRecord[]> {
    await this.load();
    return this.records.filter((r) => r.status === "pending" && r.deadlineAt <= now);
  }

  /** 沿委派链检测环：从 fromBotId 向上追溯祖先，返回是否形成环。 */
  async wouldCycle(fromBotId: string, targetBotId: string): Promise<boolean> {
    await this.load();
    if (fromBotId === targetBotId) return true;
    const visited = new Set<string>([fromBotId]);
    let current = fromBotId;
    // 沿「当前 bot 作为目标」的记录回溯其来源，检查是否遇到 targetBotId。
    for (let depth = 0; depth < 16; depth += 1) {
      const incoming = this.records.find(
        (r) => r.targetBotId === current && r.status === "pending" && !visited.has(r.fromBotId),
      );
      if (!incoming) return false;
      if (incoming.fromBotId === targetBotId) return true;
      visited.add(incoming.fromBotId);
      current = incoming.fromBotId;
    }
    return false;
  }

  /** 统计某来源在途委派数（并发上限）。 */
  async pendingCount(fromBotId: string): Promise<number> {
    await this.load();
    return this.records.filter((r) => r.fromBotId === fromBotId && r.status === "pending").length;
  }

  /** 启动恢复：返回所有 pending 记录，由调用方核对目标 Turn 终态后回填或标记失败。 */
  async recoverable(): Promise<DelegationRecord[]> {
    await this.load();
    return this.records.filter((r) => r.status === "pending");
  }
}
