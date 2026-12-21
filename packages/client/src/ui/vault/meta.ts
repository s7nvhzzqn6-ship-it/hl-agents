import type { VaultKind } from "@hl/contracts";

export const KINDS: VaultKind[] = ["login", "contact", "note", "secret"];

export const KIND_META: Record<VaultKind, { label: string; hint: string; dot: string; chip: string }> = {
  login: {
    label: "登录",
    hint: "站点账号与密码",
    dot: "bg-sky-400",
    chip: "bg-sky-500/10 text-sky-700",
  },
  contact: {
    label: "联系人",
    hint: "电话、邮箱与地址",
    dot: "bg-emerald-400",
    chip: "bg-emerald-500/10 text-emerald-700",
  },
  note: {
    label: "笔记",
    hint: "需要加密的短文本",
    dot: "bg-violet-400",
    chip: "bg-violet-500/10 text-violet-700",
  },
  secret: {
    label: "密钥",
    hint: "API key、令牌、口令",
    dot: "bg-amber-400",
    chip: "bg-amber-500/10 text-amber-700",
  },
};

export const KIND_FIELDS: Record<
  VaultKind,
  Array<{ key: string; label: string; secret: boolean }>
> = {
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
  existing: boolean;
  removed: boolean;
}
