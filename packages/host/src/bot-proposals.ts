/** Bot 创建提案：主助理可以建议新增助理，但必须由用户接受后才真正创建。 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { atomicWriteJson, loadJsonState } from "@hl/harness";
import { HttpError } from "@hl/contracts";
import type { BotAutonomyLevel } from "@hl/contracts";

export interface BotProposalRecord {
  id: string;
  proposerBotId: string;
  ownerUserId?: string;
  name: string;
  purpose: string;
  reason?: string;
  examples: string[];
  notFor: string[];
  autonomy: BotAutonomyLevel;
  proactive: { lookAround: boolean; followUps: boolean };
  status: "pending" | "accepted" | "declined";
  createdAt: number;
  decidedAt?: number;
  createdBotId?: string;
  importMode?: "manual" | "proposal";
}

export interface BotProposalView extends BotProposalRecord {
  proposerName?: string;
}

interface ProposalState {
  proposals: BotProposalRecord[];
}

const MAX_PROPOSALS = 100;
const MAX_PENDING_PER_OWNER = 3;

function lines(value: unknown, max: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    if (typeof item !== "string") continue;
    const text = item.trim().replace(/\s+/g, " ").slice(0, 80);
    if (!text) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
    if (out.length >= max) break;
  }
  return out;
}

function normalizeProposal(raw: unknown): BotProposalRecord | null {
  if (!raw || typeof raw !== "object") return null;
  const source = raw as Partial<BotProposalRecord>;
  if (typeof source.id !== "string" || typeof source.name !== "string" || typeof source.purpose !== "string") return null;
  const proactiveRaw: { lookAround?: unknown; followUps?: unknown } =
    source.proactive && typeof source.proactive === "object" ? source.proactive : {};
  return {
    id: source.id,
    proposerBotId: typeof source.proposerBotId === "string" ? source.proposerBotId : "main",
    ...(typeof source.ownerUserId === "string" && source.ownerUserId ? { ownerUserId: source.ownerUserId } : {}),
    name: source.name.trim().slice(0, 40),
    purpose: source.purpose.trim().slice(0, 200),
    ...(typeof source.reason === "string" && source.reason.trim() ? { reason: source.reason.trim().slice(0, 500) } : {}),
    examples: lines(source.examples, 5),
    notFor: lines(source.notFor, 5),
    autonomy: source.autonomy === "cautious" ? "cautious" : "standard",
    proactive: {
      lookAround: proactiveRaw.lookAround !== false,
      followUps: proactiveRaw.followUps !== false,
    },
    status: source.status === "accepted" || source.status === "declined" ? source.status : "pending",
    createdAt: typeof source.createdAt === "number" ? source.createdAt : Date.now(),
    ...(typeof source.decidedAt === "number" ? { decidedAt: source.decidedAt } : {}),
    ...(typeof source.createdBotId === "string" ? { createdBotId: source.createdBotId } : {}),
    ...(source.importMode === "manual" || source.importMode === "proposal" ? { importMode: source.importMode } : {}),
  };
}

export class BotProposalStore {
  private readonly file: string;
  private proposals: BotProposalRecord[] = [];
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "bot-proposals.json");
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const loaded = await loadJsonState<Partial<ProposalState>>(
      this.file,
      (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<ProposalState>) : null),
    );
    this.proposals = Array.isArray(loaded.data?.proposals)
      ? loaded.data!.proposals.map(normalizeProposal).filter((entry): entry is BotProposalRecord => Boolean(entry))
      : [];
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private async persist(): Promise<void> {
    await atomicWriteJson(this.file, { proposals: this.proposals.slice(0, MAX_PROPOSALS) });
  }

  list(filter: { status?: BotProposalRecord["status"]; limit?: number } = {}): BotProposalRecord[] {
    return this.proposals
      .filter((proposal) => !filter.status || proposal.status === filter.status)
      .slice()
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, Math.max(1, Math.min(filter.limit ?? 50, 100)))
      .map((proposal) => ({ ...proposal }));
  }

  get(id: string): BotProposalRecord | null {
    const proposal = this.proposals.find((entry) => entry.id === id);
    return proposal ? { ...proposal } : null;
  }

  async create(input: {
    proposerBotId: string;
    ownerUserId?: string;
    name: string;
    purpose: string;
    reason?: string;
    examples?: unknown;
    notFor?: unknown;
    autonomy?: unknown;
    proactive?: { lookAround?: unknown; followUps?: unknown };
    importMode?: "manual" | "proposal";
  }): Promise<BotProposalRecord> {
    await this.load();
    return await this.enqueue(async () => {
      const name = input.name.trim().slice(0, 40);
      const purpose = input.purpose.trim().slice(0, 200);
      if (!name) throw new HttpError(422, "INVALID_INPUT", "助理名称不能为空");
      if (!purpose) throw new HttpError(422, "INVALID_INPUT", "请用一句话说明这位助理能帮你什么");
      const ownerKey = input.ownerUserId ?? "";
      const pending = this.proposals.filter(
        (proposal) => proposal.status === "pending" && (proposal.ownerUserId ?? "") === ownerKey,
      );
      const duplicate = pending.find(
        (proposal) => proposal.name.toLowerCase() === name.toLowerCase(),
      );
      if (duplicate) return { ...duplicate };
      if (pending.length >= MAX_PENDING_PER_OWNER) {
        throw new HttpError(429, "TOO_MANY_PROPOSALS", "待确认的助理创建建议太多，请先处理已有建议");
      }
      const proactiveRaw = input.proactive && typeof input.proactive === "object" ? input.proactive : {};
      const proposal: BotProposalRecord = {
        id: "proposal-" + randomUUID(),
        proposerBotId: input.proposerBotId,
        ...(input.ownerUserId ? { ownerUserId: input.ownerUserId } : {}),
        name,
        purpose,
        ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 500) } : {}),
        examples: lines(input.examples, 5),
        notFor: lines(input.notFor, 5),
        autonomy: input.autonomy === "cautious" ? "cautious" : "standard",
        proactive: {
          lookAround: proactiveRaw.lookAround !== false,
          followUps: proactiveRaw.followUps !== false,
        },
        status: "pending",
        createdAt: Date.now(),
        importMode: input.importMode ?? "proposal",
      };
      this.proposals.unshift(proposal);
      if (this.proposals.length > MAX_PROPOSALS) this.proposals.length = MAX_PROPOSALS;
      await this.persist();
      return { ...proposal };
    });
  }

  async decide(id: string, status: "accepted" | "declined", createdBotId?: string): Promise<BotProposalRecord> {
    await this.load();
    return await this.enqueue(async () => {
      const proposal = this.proposals.find((entry) => entry.id === id);
      if (!proposal) throw new HttpError(404, "PROPOSAL_NOT_FOUND", "创建建议不存在");
      if (proposal.status !== "pending") {
        if (proposal.status === status) return { ...proposal };
        throw new HttpError(409, "PROPOSAL_RESOLVED", "该创建建议已处理");
      }
      proposal.status = status;
      proposal.decidedAt = Date.now();
      if (createdBotId) proposal.createdBotId = createdBotId;
      await this.persist();
      return { ...proposal };
    });
  }
}
