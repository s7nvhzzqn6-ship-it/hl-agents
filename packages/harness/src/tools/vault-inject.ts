import type { VaultBinding, VaultResolveResult, VaultResolver } from "./bash.ts";
import { InputError } from "./input.ts";
import { redactSecrets } from "./redact.ts";

/**
 * 通用凭据注入助手（声明式）。
 *
 * 背景：vaultRefs 的解析/注入/脱敏此前在 bash、http、browser、MCP 各写一遍。
 * 本模块把共性收敛为三段可复用原语：
 *   1. withVaultSchema  —— 给工具 inputSchema 追加 vaultRefs 字段声明；
 *   2. resolveBindings  —— 解析调用方传入的 vaultRefs 并逐个经 resolver 取明文；
 *   3. scrub            —— 用取到的明文对输出做脱敏。
 *
 * 插件只声明"需要哪些 vault 引用"，由宿主在执行工具前后调用本模块完成注入与脱敏，
 * 插件本身永远接触不到明文。现有内置工具的行为不变，本模块供后续统一与插件使用。
 */

export { redactSecrets } from "./redact.ts";
export type { VaultBinding, VaultResolveResult, VaultResolver } from "./bash.ts";

export interface VaultInjectInput {
  vaultRefs?: unknown;
  [key: string]: unknown;
}

const MAX_VAULT_REFS = 4;
const REF_PATTERN = /^vault:\/\/[^\s]+$/;

/** 给 JSON Schema 追加统一的 vaultRefs 字段；返回新对象，不修改入参 */
export function withVaultSchema(
  schema: Record<string, unknown> | undefined,
  description = "Inject credentials by vault:// reference. The secret never appears in model context.",
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...(schema ?? {}) };
  const properties: Record<string, unknown> = {
    ...((result.properties as Record<string, unknown> | undefined) ?? {}),
  };
  if (!properties.vaultRefs) {
    properties.vaultRefs = {
      type: "array",
      description,
      items: {
        type: "object",
        properties: { ref: { type: "string", description: "vault://<id>" } },
        required: ["ref"],
      },
    };
  }
  result.properties = properties;
  return result;
}

/** 解析调用方传入的 vaultRefs 为绑定数组；非法输入抛 InputError */
export function parseVaultRefs(raw: unknown): VaultBinding[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new InputError("vaultRefs must be an array");
  if (raw.length > MAX_VAULT_REFS) {
    throw new InputError("vaultRefs supports at most " + MAX_VAULT_REFS + " entries");
  }
  const bindings: VaultBinding[] = [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
      throw new InputError("vaultRefs entries must be objects");
    }
    const value = entry as Record<string, unknown>;
    if (typeof value.ref !== "string" || !REF_PATTERN.test(value.ref)) {
      throw new InputError("vaultRefs[].ref must be vault://<id>");
    }
    if (seen.has(value.ref)) throw new InputError("duplicate vault ref: " + value.ref);
    seen.add(value.ref);
    const binding: VaultBinding = { ref: value.ref };
    if (typeof value.env === "string") binding.env = value.env;
    if (typeof value.header === "string") binding.header = value.header;
    if (typeof value.arg === "string") binding.arg = value.arg;
    bindings.push(binding);
  }
  return bindings;
}

export interface ResolvedVault {
  /** 按调用顺序对应 bindings 的明文值 */
  values: string[];
  /** resolver 的失败结果（如有），调用方据此返回 VAULT_* 错误 */
  failure?: VaultResolveResult & { ok: false };
}

/** 逐个解析绑定；无 resolver 时返回 failure，不接触明文 */
export async function resolveBindings(
  bindings: readonly VaultBinding[],
  resolver: VaultResolver | undefined,
  resolveContext: (binding: VaultBinding) => { purpose: "bash" | "http" | "browser" | "browserUrl" | "mcp"; target: string },
): Promise<ResolvedVault> {
  if (bindings.length === 0) return { values: [] };
  if (!resolver) {
    return { values: [], failure: { ok: false, code: "VAULT_UNAVAILABLE", message: "credential vault is not available in this runtime" } };
  }
  const values: string[] = [];
  for (const binding of bindings) {
    const resolved = await resolver(binding, resolveContext(binding));
    if (!resolved.ok) return { values, failure: resolved };
    if (!resolved.value) {
      return { values, failure: { ok: false, code: "VAULT_EMPTY", message: "vault item resolved to an empty secret" } };
    }
    values.push(resolved.value);
  }
  return { values };
}

/** 用已解析的明文对文本脱敏（覆盖 URL 编码与 base64 变体） */
export function scrub(text: string, secrets: readonly string[]): string {
  return redactSecrets(text, secrets);
}

/** 从工具参数里剥离 vaultRefs，返回干净参数与未解析的绑定 */
export function takeVaultArgs(input: unknown): { args: Record<string, unknown>; bindings: VaultBinding[] } {
  const raw = (input ?? {}) as VaultInjectInput;
  if (typeof raw !== "object" || Array.isArray(raw)) throw new InputError("arguments must be an object");
  const { vaultRefs, ...args } = raw;
  return { args, bindings: parseVaultRefs(vaultRefs) };
}
