import type { BotSummary } from "@hl/contracts";
import { Button, FieldLabel, Input, Modal, Select } from "../../../ui/index.ts";
import type { AccountDraft } from "./helpers.ts";

export function SiteAccountModal({
  open,
  mode,
  draft,
  bots,
  activeBotId,
  error,
  busy,
  onChange,
  onClose,
  onSubmit,
}: {
  open: boolean;
  mode: "new" | "edit";
  draft: AccountDraft | null;
  bots: BotSummary[];
  activeBotId: string;
  error: string | null;
  busy: boolean;
  onChange: (patch: Partial<AccountDraft>) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  return (
    <Modal
      open={open && draft !== null}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={mode === "edit" ? "编辑站点账号" : "新增站点账号"}
      description={`归属 Bot：${draft?.botId || activeBotId} · 只保存 vault:// 引用，不保存明文密码`}
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button variant="primary" onClick={onSubmit} loading={busy}>
            保存账号
          </Button>
        </>
      }
    >
      {draft ? (
        <div className="space-y-3">
          {error ? (
            <div
              role="alert"
              className="rounded-lg border border-[var(--danger)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]"
            >
              {error}
            </div>
          ) : null}
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <FieldLabel htmlFor="site-bot">归属 Bot</FieldLabel>
              <Select
                id="site-bot"
                value={draft.botId}
                onChange={(event) => onChange({ botId: event.target.value })}
                disabled={mode === "edit"}
              >
                {bots.map((bot) => (
                  <option key={bot.id} value={bot.id}>
                    {bot.name}（{bot.id}）
                  </option>
                ))}
                {draft.botId && !bots.some((bot) => bot.id === draft.botId) ? (
                  <option value={draft.botId}>{draft.botId}</option>
                ) : null}
              </Select>
            </div>
            <div>
              <FieldLabel htmlFor="site-domain">域名</FieldLabel>
              <Input
                id="site-domain"
                value={draft.domain}
                onChange={(event) => onChange({ domain: event.target.value })}
                placeholder="example.com"
                autoFocus
                className="font-mono text-[12px]"
              />
            </div>
            <div>
              <FieldLabel htmlFor="site-name">站点名称</FieldLabel>
              <Input
                id="site-name"
                value={draft.siteName}
                onChange={(event) => onChange({ siteName: event.target.value })}
                placeholder="例如：医院预约"
              />
            </div>
            <div>
              <FieldLabel htmlFor="site-login-url">登录页 URL（可选）</FieldLabel>
              <Input
                id="site-login-url"
                value={draft.loginUrl}
                onChange={(event) => onChange({ loginUrl: event.target.value })}
                placeholder="https://example.com/login"
                className="font-mono text-[12px]"
              />
            </div>
            <div>
              <FieldLabel htmlFor="site-username">用户名（可选）</FieldLabel>
              <Input
                id="site-username"
                value={draft.username}
                onChange={(event) => onChange({ username: event.target.value })}
              />
            </div>
            <div>
              <FieldLabel htmlFor="site-password-ref">密码 Vault 引用（可选）</FieldLabel>
              <Input
                id="site-password-ref"
                value={draft.passwordRef}
                onChange={(event) => onChange({ passwordRef: event.target.value })}
                placeholder="vault://…"
                className="font-mono text-[12px]"
              />
            </div>
            <div>
              <FieldLabel htmlFor="site-totp-ref">TOTP Vault 引用（可选）</FieldLabel>
              <Input
                id="site-totp-ref"
                value={draft.totpRef}
                onChange={(event) => onChange({ totpRef: event.target.value })}
                placeholder="vault://…"
                className="font-mono text-[12px]"
              />
            </div>
            <div className="sm:col-span-2">
              <FieldLabel htmlFor="site-notes">备注（可选）</FieldLabel>
              <Input
                id="site-notes"
                value={draft.notes}
                onChange={(event) => onChange({ notes: event.target.value })}
              />
            </div>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
