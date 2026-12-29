import type { VaultKind } from "@hl/contracts";

export const KINDS: VaultKind[] = ["login", "contact", "note", "secret"];

export const KIND_LABEL: Record<VaultKind, string> = {
  login: "登录",
  contact: "联系人",
  note: "笔记",
  secret: "密钥",
};

export const KIND_TONE: Record<VaultKind, "info" | "success" | "brand" | "warning"> = {
  login: "info",
  contact: "success",
  note: "brand",
  secret: "warning",
};

export const KIND_FIELDS: Record<VaultKind, Array<{ key: string; label: string; secret: boolean }>> = {
  login: [
    { key: "username", label: "用户名", secret: false },
    { key: "password", label: "密码", secret: true },
  ],
  contact: [
    { key: "phone", label: "电话", secret: true },
    { key: "email", label: "邮箱", secret: true },
    { key: "address", label: "地址", secret: true },
  ],
  note: [{ key: "note", label: "内容", secret: true }],
  secret: [{ key: "secret", label: "密钥", secret: true }],
};

export interface FieldDraft {
  key: string;
  label: string;
  value: string;
  secret: boolean;
  existing?: boolean;
  removed?: boolean;
}

export function defaultFields(kind: VaultKind): FieldDraft[] {
  return KIND_FIELDS[kind].map((field) => ({
    key: field.key,
    label: field.label,
    value: "",
    secret: field.secret,
  }));
}

export function normalizeHost(raw: string): string {
  let host = raw.trim().toLowerCase();
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  host = host.split("/")[0] ?? host;
  host = host.split("@").pop() ?? host;
  host = host.split(":")[0] ?? host;
  return host;
}

export const MASK = "••••••••";

export interface VaultFormPayload {
  mode: "new" | "edit";
  id?: string;
  kind: VaultKind;
  title: string;
  tags: string[];
  allowedHosts: string[];
  fields: Array<{ key: string; label?: string; value: string; secret?: boolean }>;
  removeFields: string[];
}
