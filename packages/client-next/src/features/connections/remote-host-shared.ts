import type { RemoteAuthMethod, RemoteConnection } from "@hl/contracts";

export type TestStatus = { ok: boolean; message?: string };

export const AUTH_OPTIONS: Array<{ value: RemoteAuthMethod; label: string }> = [
  { value: "password", label: "账号密码" },
  { value: "privateKey", label: "私钥" },
  { value: "agent", label: "ssh-agent（本机密钥代理）" },
];

export function emptyForm(): RemoteConnection {
  return {
    id: "",
    name: "",
    host: "",
    port: 22,
    user: "root",
    auth: "password",
    credentialRef: "",
    passphraseRef: "",
    timeoutSeconds: 15,
  };
}

export function newId(): string {
  return `remote-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

export function authLabel(auth: RemoteAuthMethod): string {
  return auth === "password" ? "密码" : auth === "privateKey" ? "私钥" : "agent";
}

export function authHint(auth: RemoteAuthMethod): string {
  if (auth === "password") {
    return "直接输入密码或选择保管库中的密码字段，保存时会加密存入保管库。";
  }
  if (auth === "privateKey") {
    return "选择保管库里的私钥或粘贴 PEM 私钥文本，适合免密登录。";
  }
  return "使用本机 SSH 密钥代理（ssh-agent）：先在终端 ssh-add 加载密钥，应用不接触私钥。";
}
