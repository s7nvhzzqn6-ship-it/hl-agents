/**
 * 共享个人档案：基础偏好所有助理可读；健康/财务等敏感分区默认仅主助理可读。
 * 专长助理只能提交提案，由用户或主助理确认后写入。
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import { atomicWriteJson, loadJsonState } from "@hl/harness";
import { HttpError } from "@hl/contracts";
import type {
  ProfileProposalView,
  ProfileSectionView,
  ProfileSensitivity,
  ProfileView,
} from "@hl/contracts";

interface OwnerProfileState {
  sections: ProfileSectionView[];
  proposals: ProfileProposalView[];
}

interface ProfileFileState {
  owners: Record<string, OwnerProfileState>;
}

const MAX_SECTIONS = 60;
const MAX_PROPOSALS = 100;
const TITLE_MAX = 80;
const CONTENT_MAX = 8_000;

function normalizeSensitivity(value: unknown): ProfileSensitivity {
  return value === "sensitive" ? "sensitive" : "basic";
}

function normalizeSection(raw: unknown): ProfileSectionView | null {
  if (!raw || typeof raw !== "object") return null;
  const entry = raw as Partial<ProfileSectionView>;
  if (typeof entry.id !== "string" || typeof entry.title !== "string" || typeof entry.content !== "string") return null;
  return {
    id: entry.id,
    title: entry.title.trim().slice(0, TITLE_MAX),
    category: typeof entry.category === "string" && entry.category.trim() ? entry.category.trim().slice(0, 40) : "通用",
    sensitivity: normalizeSensitivity(entry.sensitivity),
    content: entry.content.trim().slice(0, CONTENT_MAX),
    updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : Date.now(),
    ...(typeof entry.updatedBy === "string" ? { updatedBy: entry.updatedBy } : {}),
  };
}

function normalizeProposal(raw: unknown): ProfileProposalView | null {
  if (!raw || typeof raw !== "object") return null;
  const entry = raw as Partial<ProfileProposalView>;
  if (typeof entry.id !== "string" || typeof entry.botId !== "string" || typeof entry.title !== "string") return null;
  return {
    id: entry.id,
    botId: entry.botId,
    ...(typeof entry.botName === "string" ? { botName: entry.botName } : {}),
    title: entry.title.trim().slice(0, TITLE_MAX),
    category: typeof entry.category === "string" && entry.category.trim() ? entry.category.trim().slice(0, 40) : "通用",
    sensitivity: normalizeSensitivity(entry.sensitivity),
    content: typeof entry.content === "string" ? entry.content.trim().slice(0, CONTENT_MAX) : "",
    ...(typeof entry.reason === "string" && entry.reason.trim() ? { reason: entry.reason.trim().slice(0, 300) } : {}),
    status: entry.status === "accepted" || entry.status === "declined" ? entry.status : "pending",
    createdAt: typeof entry.createdAt === "number" ? entry.createdAt : Date.now(),
    ...(typeof entry.decidedAt === "number" ? { decidedAt: entry.decidedAt } : {}),
  };
}

export class ProfileStore {
  private readonly file: string;
  private state: ProfileFileState = { owners: {} };
  private loaded = false;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "profiles.json");
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const loaded = await loadJsonState<Partial<ProfileFileState>>(
      this.file,
      (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<ProfileFileState>) : null),
    );
    const owners: Record<string, OwnerProfileState> = {};
    if (loaded.data?.owners && typeof loaded.data.owners === "object") {
      for (const [key, value] of Object.entries(loaded.data.owners)) {
        if (!value || typeof value !== "object") continue;
        const raw = value as Partial<OwnerProfileState>;
        owners[key] = {
          sections: Array.isArray(raw.sections)
            ? raw.sections.map(normalizeSection).filter((s): s is ProfileSectionView => Boolean(s))
            : [],
          proposals: Array.isArray(raw.proposals)
            ? raw.proposals.map(normalizeProposal).filter((p): p is ProfileProposalView => Boolean(p))
            : [],
        };
      }
    }
    this.state = { owners };
  }

  private enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private owner(ownerKey: string): OwnerProfileState {
    if (!this.state.owners[ownerKey]) this.state.owners[ownerKey] = { sections: [], proposals: [] };
    return this.state.owners[ownerKey];
  }

  private async persist(): Promise<void> {
    await atomicWriteJson(this.file, this.state);
  }

  get(ownerKey: string): ProfileView {
    const owner = this.state.owners[ownerKey] ?? { sections: [], proposals: [] };
    return {
      sections: owner.sections.map((section) => ({ ...section })),
      proposals: owner.proposals.slice().sort((a, b) => b.createdAt - a.createdAt).map((proposal) => ({ ...proposal })),
    };
  }

  async upsertSection(
    ownerKey: string,
    input: { id?: string; title: string; category?: string; sensitivity?: unknown; content: string },
    updatedBy: string,
  ): Promise<ProfileSectionView> {
    await this.load();
    return await this.enqueue(async () => {
      const title = input.title.trim().slice(0, TITLE_MAX);
      const content = input.content.trim().slice(0, CONTENT_MAX);
      if (!title || !content) throw new HttpError(422, "INVALID_INPUT", "档案标题和内容不能为空");
      const owner = this.owner(ownerKey);
      const now = Date.now();
      const existing = input.id
        ? owner.sections.find((section) => section.id === input.id)
        : owner.sections.find((section) => section.title === title);
      if (existing) {
        existing.title = title;
        existing.category = input.category?.trim().slice(0, 40) || existing.category;
        existing.sensitivity = input.sensitivity !== undefined ? normalizeSensitivity(input.sensitivity) : existing.sensitivity;
        existing.content = content;
        existing.updatedAt = now;
        existing.updatedBy = updatedBy;
        await this.persist();
        return { ...existing };
      }
      if (owner.sections.length >= MAX_SECTIONS) throw new HttpError(429, "TOO_MANY_SECTIONS", "个人档案分区过多");
      const section: ProfileSectionView = {
        id: "profile-" + randomUUID(),
        title,
        category: input.category?.trim().slice(0, 40) || "通用",
        sensitivity: normalizeSensitivity(input.sensitivity),
        content,
        updatedAt: now,
        updatedBy,
      };
      owner.sections.push(section);
      await this.persist();
      return { ...section };
    });
  }

  async deleteSection(ownerKey: string, id: string): Promise<boolean> {
    await this.load();
    return await this.enqueue(async () => {
      const owner = this.owner(ownerKey);
      const index = owner.sections.findIndex((section) => section.id === id);
      if (index < 0) return false;
      owner.sections.splice(index, 1);
      await this.persist();
      return true;
    });
  }

  async createProposal(
    ownerKey: string,
    input: { botId: string; botName?: string; title: string; category?: string; sensitivity?: unknown; content: string; reason?: string },
  ): Promise<ProfileProposalView> {
    await this.load();
    return await this.enqueue(async () => {
      const title = input.title.trim().slice(0, TITLE_MAX);
      const content = input.content.trim().slice(0, CONTENT_MAX);
      if (!title || !content) throw new HttpError(422, "INVALID_INPUT", "建议记住的标题和内容不能为空");
      const owner = this.owner(ownerKey);
      const duplicate = owner.proposals.find(
        (proposal) => proposal.status === "pending" && proposal.botId === input.botId && proposal.title === title && proposal.content === content,
      );
      if (duplicate) return { ...duplicate };
      const proposal: ProfileProposalView = {
        id: "profile-prop-" + randomUUID(),
        botId: input.botId,
        ...(input.botName ? { botName: input.botName } : {}),
        title,
        category: input.category?.trim().slice(0, 40) || "通用",
        sensitivity: normalizeSensitivity(input.sensitivity),
        content,
        ...(input.reason?.trim() ? { reason: input.reason.trim().slice(0, 300) } : {}),
        status: "pending",
        createdAt: Date.now(),
      };
      owner.proposals.unshift(proposal);
      if (owner.proposals.length > MAX_PROPOSALS) owner.proposals.length = MAX_PROPOSALS;
      await this.persist();
      return { ...proposal };
    });
  }

  async decideProposal(ownerKey: string, id: string, accept: boolean, acceptedBy = "owner"): Promise<ProfileProposalView> {
    await this.load();
    return await this.enqueue(async () => {
      // 分区始终写入调用方（决策者）的 ownerKey；proposal 本身可能由其他 scope 写入
      // （例如 Bot 无 ownerUserId 时提案落在 "local" scope），proposal id 是 uuid 全局唯一，故跨 scope 回查。
      const owner = this.owner(ownerKey);
      let proposal = owner.proposals.find((entry) => entry.id === id);
      if (!proposal) {
        for (const [key, candidate] of Object.entries(this.state.owners)) {
          if (key === ownerKey) continue;
          const found = candidate.proposals.find((entry) => entry.id === id);
          if (found) {
            proposal = found;
            break;
          }
        }
      }
      if (!proposal) throw new HttpError(404, "PROFILE_PROPOSAL_NOT_FOUND", "档案建议不存在");
      if (proposal.status !== "pending") return { ...proposal };
      proposal.status = accept ? "accepted" : "declined";
      proposal.decidedAt = Date.now();
      if (accept) {
        const now = Date.now();
        const existing = owner.sections.find((section) => section.title === proposal.title);
        if (existing) {
          existing.content = proposal.content;
          existing.sensitivity = proposal.sensitivity;
          existing.category = proposal.category;
          existing.updatedAt = now;
          existing.updatedBy = acceptedBy;
        } else if (owner.sections.length < MAX_SECTIONS) {
          owner.sections.push({
            id: "profile-" + randomUUID(),
            title: proposal.title,
            category: proposal.category,
            sensitivity: proposal.sensitivity,
            content: proposal.content,
            updatedAt: now,
            updatedBy: acceptedBy,
          });
        }
      }
      await this.persist();
      return { ...proposal };
    });
  }
}
