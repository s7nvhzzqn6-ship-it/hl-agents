import type { HostEvent, VaultItemView, VaultKind, VaultProposalView } from "@hl/contracts";
import { CredentialVault, type VaultFieldInput } from "./vault.ts";
import { HttpError } from "@hl/contracts";

interface Ctx {
  vault: CredentialVault;
  broadcastHost(event: HostEvent): void;
  /** 可选：远端连接注册表，用于删除前检查凭证是否仍被引用 */
  remoteRegistry?(): { list(): Array<{ name: string; credentialRef?: string; passphraseRef?: string }> };
}

/** 保管库字段入参校验：只接受 { key, label?, value, secret? } */
function parseVaultFields(raw: unknown): VaultFieldInput[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) {
    throw new HttpError(422, "VAULT_INVALID", "fields must be an array");
  }
  return raw.map((entry, index) => {
    if (!entry || typeof entry !== "object") {
      throw new HttpError(422, "VAULT_INVALID", "fields[" + index + "] must be an object");
    }
    const item = entry as Record<string, unknown>;
    if (typeof item.key !== "string" || !item.key.trim()) {
      throw new HttpError(422, "VAULT_INVALID", "fields[" + index + "].key is required");
    }
    return {
      key: item.key,
      ...(typeof item.label === "string" ? { label: item.label } : {}),
      value: typeof item.value === "string" ? item.value : "",
      ...(item.secret === true || item.secret === false ? { secret: item.secret } : {}),
    };
  });
}

function vaultHttpError(error: unknown): HttpError {
  if (error instanceof HttpError) return error;
  return new HttpError(422, "VAULT_INVALID", error instanceof Error ? error.message : String(error));
}

export const vaultApi = {
  async vaultCreate(
    this: Ctx,
    input: {
      kind?: unknown;
      title?: unknown;
      label?: unknown;
      fields?: unknown;
      tags?: unknown;
      ownerBotId?: unknown;
      allowedHosts?: unknown;
    },
  ): Promise<VaultItemView> {
    try {
      const view = await this.vault.create({
        kind: typeof input.kind === "string" ? (input.kind as VaultKind) : undefined,
        title: typeof input.title === "string" ? input.title : "",
        fields: parseVaultFields(input.fields),
        tags: input.tags,
        ownerBotId: typeof input.ownerBotId === "string" ? input.ownerBotId : undefined,
        allowedHosts: input.allowedHosts,
        createdBy: "user",
      });
      this.broadcastHost({ type: "vault.changed", id: view.id, action: "created" });
      return view;
    } catch (error) {
      throw vaultHttpError(error);
    }
  },

  async vaultUpdate(
    this: Ctx,
    id: string,
    input: {
      kind?: unknown;
      title?: unknown;
      fields?: unknown;
      removeFields?: unknown;
      tags?: unknown;
      ownerBotId?: unknown;
      allowedHosts?: unknown;
    },
  ): Promise<VaultItemView> {
    try {
      const view = await this.vault.update(id, {
        kind: typeof input.kind === "string" ? (input.kind as VaultKind) : undefined,
        title: typeof input.title === "string" ? input.title : undefined,
        fields: input.fields === undefined ? undefined : parseVaultFields(input.fields),
        removeFields: Array.isArray(input.removeFields)
          ? input.removeFields.filter((key): key is string => typeof key === "string")
          : undefined,
        tags: input.tags,
        ownerBotId: typeof input.ownerBotId === "string" ? input.ownerBotId : undefined,
        allowedHosts: input.allowedHosts,
        createdBy: "user",
      });
      if (!view) throw new HttpError(404, "VAULT_NOT_FOUND", "vault item not found");
      this.broadcastHost({ type: "vault.changed", id: view.id, action: "updated" });
      return view;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw vaultHttpError(error);
    }
  },

  async vaultGet(this: Ctx, id: string): Promise<VaultItemView> {
    const item = await this.vault.get(id);
    if (!item) throw new HttpError(404, "VAULT_NOT_FOUND", "vault item not found");
    return item;
  },

  async vaultList(this: Ctx): Promise<{ items: VaultItemView[] }> {
    return { items: await this.vault.list() };
  },

  /** 用户显式「显示」：返回明文，CredentialVault 内部已记审计 */
  async vaultReveal(
    this: Ctx,
    id: string,
    keys?: string[],
  ): Promise<{ itemId: string; values: Record<string, string> }> {
    const values = await this.vault.reveal(id, keys);
    if (!values) throw new HttpError(404, "VAULT_NOT_FOUND", "vault item not found");
    return { itemId: id, values };
  },

  async vaultRemove(this: Ctx, id: string): Promise<{ removed: true }> {
    // 防止删掉仍被远端连接引用的凭证——否则连接会在解析时报 credential not found
    const refs = [`vault://${id}`];
    const connections = this.remoteRegistry?.().list() ?? [];
    const usedBy = connections.filter((conn) =>
      [conn.credentialRef, conn.passphraseRef].some(
        (ref) =>
          typeof ref === "string" &&
          refs.some((prefix) => ref === prefix || ref.startsWith(prefix + "/")),
      ),
    );
    if (usedBy.length > 0) {
      const names = usedBy.map((conn) => conn.name).join("、");
      throw new HttpError(
        409,
        "VAULT_IN_USE",
        `该凭证仍被远端连接「${names}」使用，请先在「全局设置 → 远端主机 (SSH)」修改或删除该连接`,
      );
    }
    const removed = await this.vault.remove(id);
    if (!removed) throw new HttpError(404, "VAULT_NOT_FOUND", "vault item not found");
    this.broadcastHost({ type: "vault.changed", id, action: "deleted" });
    return { removed: true };
  },

  async vaultProposals(this: Ctx): Promise<{ proposals: VaultProposalView[] }> {
    return { proposals: await this.vault.listProposals("pending") };
  },

  async vaultAcceptProposal(this: Ctx, id: string): Promise<VaultItemView> {
    const item = await this.vault.acceptProposal(id);
    if (!item) throw new HttpError(404, "VAULT_PROPOSAL_NOT_FOUND", "vault proposal not found");
    this.broadcastHost({ type: "vault.changed", id: item.id, action: "accepted" });
    return item;
  },

  async vaultRejectProposal(this: Ctx, id: string): Promise<{ rejected: true }> {
    const rejected = await this.vault.rejectProposal(id);
    if (!rejected) throw new HttpError(404, "VAULT_PROPOSAL_NOT_FOUND", "vault proposal not found");
    this.broadcastHost({ type: "vault.changed", action: "rejected" });
    return { rejected: true };
  },

  /** Bot 生成的待确认条目：只在用户接受后才落库 */
  async vaultPropose(
    this: Ctx,
    input: {
      botId: string;
      turnId?: string;
      kind?: unknown;
      title?: unknown;
      fields?: unknown;
      tags?: unknown;
      allowedHosts?: unknown;
    },
  ): Promise<VaultProposalView> {
    try {
      const proposal = await this.vault.propose({
        botId: input.botId,
        ...(input.turnId ? { turnId: input.turnId } : {}),
        kind: typeof input.kind === "string" ? (input.kind as VaultKind) : undefined,
        title: typeof input.title === "string" ? input.title : "",
        fields: parseVaultFields(input.fields),
        tags: input.tags,
        allowedHosts: input.allowedHosts,
      });
      this.broadcastHost({ type: "vault.changed", id: proposal.id, action: "proposed" });
      return proposal;
    } catch (error) {
      throw vaultHttpError(error);
    }
  },
};

export type VaultApi = {
  [K in keyof typeof vaultApi]: (...args: Parameters<(typeof vaultApi)[K]>) => ReturnType<(typeof vaultApi)[K]>;
};
