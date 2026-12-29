import { Button, FieldLabel, Input, Modal, Select, Textarea } from "../../../ui/index.ts";
import type { PlaybookDraft, PlaybookLoginType } from "./helpers.ts";

export function SitePlaybookModal({
  open,
  mode,
  draft,
  error,
  busy,
  onChange,
  onClose,
  onSubmit,
}: {
  open: boolean;
  mode: "new" | "edit";
  draft: PlaybookDraft | null;
  error: string | null;
  busy: boolean;
  onChange: (patch: Partial<PlaybookDraft>) => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  return (
    <Modal
      open={open && draft !== null}
      onOpenChange={(next) => {
        if (!next && !busy) onClose();
      }}
      title={mode === "edit" ? "编辑站点手册" : "新增站点手册"}
      description="步骤每行一条：标题 | 说明 | 选择器，后两项可选。"
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            取消
          </Button>
          <Button variant="primary" onClick={onSubmit} loading={busy}>
            保存手册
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
              <FieldLabel htmlFor="playbook-domain">域名</FieldLabel>
              <Input
                id="playbook-domain"
                value={draft.domain}
                onChange={(event) => onChange({ domain: event.target.value })}
                placeholder="example.com"
                autoFocus
                className="font-mono text-[12px]"
              />
            </div>
            <div>
              <FieldLabel htmlFor="playbook-name">手册名称</FieldLabel>
              <Input
                id="playbook-name"
                value={draft.name}
                onChange={(event) => onChange({ name: event.target.value })}
                placeholder="例如：预约挂号流程"
              />
            </div>
            <div>
              <FieldLabel htmlFor="playbook-login">登录方式</FieldLabel>
              <Select
                id="playbook-login"
                value={draft.loginType}
                onChange={(event) =>
                  onChange({ loginType: event.target.value as PlaybookLoginType })
                }
              >
                <option value="">未知</option>
                <option value="password">密码</option>
                <option value="sms">短信验证码</option>
                <option value="email">邮箱验证码</option>
                <option value="totp">TOTP 验证器</option>
                <option value="qr">扫码登录</option>
                <option value="unknown">其他</option>
              </Select>
            </div>
            <div>
              <FieldLabel htmlFor="playbook-risk">风险等级</FieldLabel>
              <Select
                id="playbook-risk"
                value={draft.risk}
                onChange={(event) =>
                  onChange({ risk: event.target.value as PlaybookDraft["risk"] })
                }
              >
                <option value="read">只读</option>
                <option value="write">写入/提交</option>
                <option value="admin">管理操作</option>
              </Select>
            </div>
            <div className="sm:col-span-2">
              <FieldLabel htmlFor="playbook-notes">备注（可选）</FieldLabel>
              <Input
                id="playbook-notes"
                value={draft.notes}
                onChange={(event) => onChange({ notes: event.target.value })}
              />
            </div>
            <div className="sm:col-span-2">
              <FieldLabel htmlFor="playbook-steps">步骤</FieldLabel>
              <Textarea
                id="playbook-steps"
                value={draft.stepsText}
                onChange={(event) => onChange({ stepsText: event.target.value })}
                rows={5}
                placeholder={"打开登录页 | https://example.com/login\n输入用户名密码 | 使用 Vault 引用"}
                className="thin-scroll min-h-[120px] font-mono text-[12px] leading-5"
              />
            </div>
          </div>
        </div>
      ) : null}
    </Modal>
  );
}
