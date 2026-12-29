import type {
  BrowserSiteAccountView,
  SitePlaybookStep,
  SitePlaybookView,
} from "@hl/contracts";

export type PlaybookLoginType = NonNullable<SitePlaybookView["loginType"]> | "";

export interface AccountDraft {
  botId: string;
  domain: string;
  siteName: string;
  loginUrl: string;
  username: string;
  passwordRef: string;
  totpRef: string;
  notes: string;
}

export interface PlaybookDraft {
  domain: string;
  name: string;
  loginType: PlaybookLoginType;
  risk: SitePlaybookView["risk"];
  notes: string;
  stepsText: string;
}

export const RISK_LABEL: Record<SitePlaybookView["risk"], string> = {
  read: "只读",
  write: "写入/提交",
  admin: "管理操作",
};

export const LOGIN_LABEL: Record<Exclude<PlaybookLoginType, "">, string> = {
  password: "密码",
  sms: "短信验证码",
  email: "邮箱验证码",
  totp: "TOTP 验证器",
  qr: "扫码登录",
  unknown: "其他",
};

export function emptyAccount(botId: string): AccountDraft {
  return {
    botId,
    domain: "",
    siteName: "",
    loginUrl: "",
    username: "",
    passwordRef: "",
    totpRef: "",
    notes: "",
  };
}

export function emptyPlaybook(): PlaybookDraft {
  return { domain: "", name: "", loginType: "password", risk: "read", notes: "", stepsText: "" };
}

export function accountToDraft(account: BrowserSiteAccountView): AccountDraft {
  return {
    botId: account.botId,
    domain: account.domain,
    siteName: account.siteName,
    loginUrl: account.loginUrl ?? "",
    username: account.username ?? "",
    passwordRef: account.passwordRef ?? "",
    totpRef: account.totpRef ?? "",
    notes: account.notes ?? "",
  };
}

export function playbookToDraft(playbook: SitePlaybookView): PlaybookDraft {
  return {
    domain: playbook.domain,
    name: playbook.name,
    loginType: playbook.loginType ?? "",
    risk: playbook.risk,
    notes: playbook.notes ?? "",
    stepsText: playbook.steps
      .map((step) =>
        [step.title, step.detail ?? "", step.selector ?? ""]
          .join(" | ")
          .replace(/\s*\|\s*$/, ""),
      )
      .join("\n"),
  };
}

export function parsePlaybookSteps(raw: string): SitePlaybookStep[] {
  return raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 50)
    .map((line) => {
      const [title = "", detail = "", selector = ""] = line
        .split("|")
        .map((part) => part.trim());
      return {
        title,
        ...(detail ? { detail } : {}),
        ...(selector ? { selector } : {}),
      };
    })
    .filter((step) => step.title);
}
