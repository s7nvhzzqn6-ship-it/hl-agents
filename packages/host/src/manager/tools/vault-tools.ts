import type { VaultProposalView } from "@hl/protocol";
import type { Tool, ToolResult } from "@hl/agent-core";
import type { CredentialVault } from "../../vault.ts";
import { HttpError } from "../errors.ts";

interface Ctx {
  vault: CredentialVault;
  vaultPropose(input: {
    botId: string;
    turnId?: string;
    kind?: unknown;
    title?: unknown;
    fields?: unknown;
    tags?: unknown;
    allowedHosts?: unknown;
  }): Promise<VaultProposalView>;
}

/** 保管库工具：只回引用与元数据，写入先生成待确认条目。 */
export const vaultTools = {
  buildVaultTools(this: Ctx, botId: string): Tool[] {
    const ok = (content: string): ToolResult => ({ ok: true, content });
    const toolError = (code: string, message: string): ToolResult => ({
      ok: false,
      content: message,
      error: { code, message, retryable: false },
    });
    return [
      {
        name: "vault_list",
        description:
          "List saved credentials and contacts in the user's vault. Returns metadata and field references " +
          "(vault://<id>/<key>) only; secret values never appear. Pass a field reference to http_request " +
          "vaultRefs instead of asking the user for the password.",
        risk: "read",
        idempotent: true,
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            kind: { type: "string", enum: ["login", "contact", "note", "secret"] },
            limit: { type: "number" },
          },
          additionalProperties: false,
        },
        run: async (raw) => {
          const input = raw as { query?: unknown; kind?: unknown; limit?: unknown };
          const term = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
          const limit =
            typeof input.limit === "number" && Number.isFinite(input.limit)
              ? Math.max(1, Math.min(Math.floor(input.limit), 50))
              : 20;
          const items = await this.vault.list();
          const matched = items.filter((item) => {
            if (typeof input.kind === "string" && item.kind !== input.kind) return false;
            if (!term) return true;
            const visible = item.fields
              .filter((field) => !field.secret)
              .map((field) => field.value ?? "")
              .join(" ");
            return (item.title + " " + (item.tags ?? []).join(" ") + " " + visible)
              .toLowerCase()
              .includes(term);
          });
          return ok(
            JSON.stringify(
              matched.slice(0, limit).map((item) => ({
                id: item.id,
                ref: item.ref,
                kind: item.kind,
                title: item.title,
                tags: item.tags ?? [],
                fields: item.fields.map((field) => ({
                  key: field.key,
                  label: field.label,
                  secret: field.secret,
                  ref: item.ref + "/" + field.key,
                })),
                allowedHosts: item.allowedHosts ?? [],
                updatedAt: item.updatedAt,
              })),
              null,
              2,
            ),
          );
        },
      },
      {
        name: "vault_propose",
        description:
          "Propose a vault entry for the user to confirm. Use when the user shares a password, token, ID number " +
          "or contact details. The entry is NOT saved until the user approves it in the vault, and secret values " +
          "must never be repeated in chat, memory, knowledge or notes.",
        risk: "write",
        idempotent: false,
        inputSchema: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["login", "contact", "note", "secret"] },
            title: { type: "string", description: "e.g. 'GitHub 登录' or '张三 联系方式'" },
            fields: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  key: { type: "string", description: "lowercase identifier, e.g. username/password/phone" },
                  label: { type: "string" },
                  value: { type: "string" },
                  secret: { type: "boolean" },
                },
                required: ["key", "value"],
                additionalProperties: false,
              },
            },
            tags: { type: "array", items: { type: "string" } },
            allowedHosts: {
              type: "array",
              items: { type: "string" },
              description: "Optional host allowlist, e.g. ['github.com']; restricts where the entry can be used.",
            },
          },
          required: ["kind", "title", "fields"],
          additionalProperties: false,
        },
        run: async (raw, ctx) => {
          try {
            const input = raw as {
              kind?: unknown;
              title?: unknown;
              fields?: unknown;
              tags?: unknown;
              allowedHosts?: unknown;
            };
            const proposal = await this.vaultPropose({
              botId,
              turnId: ctx.turnId,
              kind: input.kind,
              title: input.title,
              fields: input.fields,
              tags: input.tags,
              allowedHosts: input.allowedHosts,
            });
            return ok(
              JSON.stringify(
                {
                  id: proposal.id,
                  title: proposal.title,
                  status: "pending",
                  fields: proposal.fields.map((field) => ({
                    key: field.key,
                    label: field.label,
                    secret: field.secret,
                  })),
                  note: "等待用户在保管库确认后才会保存；不要重复提交，也不要在回复里复述字段值。",
                },
                null,
                2,
              ),
            );
          } catch (error) {
            return toolError(
              "VAULT_INVALID",
              error instanceof HttpError
                ? error.message
                : error instanceof Error
                  ? error.message
                  : String(error),
            );
          }
        },
      },
    ];
  },

  /** 专助手工具：只允许给当前 Turn 绑定的任务写入 TaskResult */
};

export type VaultTools = {
  [K in keyof typeof vaultTools]: (...args: Parameters<(typeof vaultTools)[K]>) => ReturnType<(typeof vaultTools)[K]>;
};
