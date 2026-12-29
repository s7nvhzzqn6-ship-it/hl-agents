import { useMemo, useState } from "react";
import type {
  RemoteAuthMethod,
  RemoteConnection,
  RemoteConnectionView,
  VaultItemView,
} from "@hl/contracts";
import { api } from "../../core/index.ts";
import { Button, ErrorState, FieldLabel, Input, Select, Textarea } from "../../ui/kit/index.ts";
import { Modal, toast } from "../../ui/overlays/index.ts";
import { AUTH_OPTIONS, authHint, emptyForm, newId, type TestStatus } from "./remote-host-shared.ts";
import { errorMessage } from "./utils.ts";

export function RemoteHostDialog({
  target,
  vaultItems,
  onVaultItemsChange,
  onClose,
  onSaved,
}: {
  target: RemoteConnectionView | "new";
  vaultItems: VaultItemView[];
  onVaultItemsChange: (updater: (current: VaultItemView[]) => VaultItemView[]) => void;
  onClose: () => void;
  onSaved: (
    payload: RemoteConnection,
    result: { ok: boolean; message?: string; platform?: string; home?: string } | null,
  ) => Promise<void> | void;
}) {
  const existing = target === "new" ? null : target;
  const editing = existing !== null;
  const [form, setForm] = useState<RemoteConnection>(() =>
    existing
      ? {
          id: existing.id,
          name: existing.name,
          host: existing.host,
          port: existing.port,
          user: existing.user,
          auth: existing.auth,
          credentialRef: existing.credentialRef ?? "",
          passphraseRef: existing.passphraseRef ?? "",
          timeoutSeconds: existing.timeoutSeconds ?? 15,
          hostFingerprint: existing.hostFingerprint ?? "",
        }
      : emptyForm(),
  );
  const [secretInput, setSecretInput] = useState("");
  const [editingHasCredential, setEditingHasCredential] = useState(
    existing?.hasCredential ?? false,
  );
  const [originalAuth, setOriginalAuth] = useState<RemoteAuthMethod | null>(
    existing?.auth ?? null,
  );
  const [formError, setFormError] = useState<string | null>(null);
  const [formResult, setFormResult] = useState<TestStatus | null>(null);
  const [formBusy, setFormBusy] = useState<"save" | "test" | null>(null);

  const credentialOptions = useMemo(() => {
    const options: Array<{ ref: string; label: string }> = [];
    for (const item of vaultItems) {
      for (const field of item.fields) {
        if (!field.ref) continue;
        options.push({
          ref: field.ref,
          label: `${item.title || item.label} · ${field.label || field.key}`,
        });
      }
    }
    return options;
  }, [vaultItems]);

  const changeAuth = (auth: RemoteAuthMethod): void => {
    setForm((current) => ({ ...current, auth, credentialRef: "", passphraseRef: "" }));
    setSecretInput("");
    setEditingHasCredential(false);
    setOriginalAuth(null);
    setFormError(null);
    setFormResult(null);
  };

  const hasStoredCredential = editing && editingHasCredential && originalAuth === form.auth;

  const validateForm = (): string | null => {
    if (!form.host.trim()) return "请填写主机 IP 或域名";
    if (!form.user.trim()) return "请填写用户名";
    const port = Number(form.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return "端口需在 1–65535 之间";
    if (form.auth === "password" || form.auth === "privateKey") {
      const hasSecret = Boolean(secretInput.trim());
      const hasRef = Boolean((form.credentialRef ?? "").trim());
      if (!hasSecret && !hasRef && !hasStoredCredential) {
        return form.auth === "password"
          ? "请输入 SSH 密码或选择保管库凭证"
          : "请粘贴私钥或选择保管库凭证";
      }
    }
    return null;
  };

  const buildPayload = (credentialOverride?: string): RemoteConnection => {
    const credentialRef = (credentialOverride ?? form.credentialRef ?? "").trim();
    return {
      id: form.id || newId(),
      name: form.name.trim() || `${form.user.trim()}@${form.host.trim()}`,
      host: form.host.trim(),
      port: Number(form.port) || 22,
      user: form.user.trim(),
      auth: form.auth,
      ...(form.timeoutSeconds ? { timeoutSeconds: Number(form.timeoutSeconds) } : {}),
      ...(form.hostFingerprint?.trim()
        ? { hostFingerprint: form.hostFingerprint.trim() }
        : {}),
      ...(credentialRef ? { credentialRef } : {}),
      ...(form.passphraseRef?.trim() ? { passphraseRef: form.passphraseRef.trim() } : {}),
    };
  };

  const storeSecret = async (value: string): Promise<string> => {
    const kind = form.auth === "privateKey" ? "privateKey" : "password";
    const label = kind === "password" ? "密码" : "私钥";
    const tag = kind === "password" ? "ssh-password" : "ssh-key";
    const name = form.name.trim() || form.host.trim() || "远端主机";
    const title = `${name} 的 SSH ${label}`;
    const currentRef = (form.credentialRef ?? "").trim();
    let matched = currentRef
      ? vaultItems.find((item) => item.fields.some((field) => field.ref === currentRef))
      : undefined;
    if (!matched) {
      matched = vaultItems.find(
        (item) =>
          item.title === title ||
          item.label === title ||
          ((item.title === name || item.label === name) &&
            item.fields.some((field) => field.key === kind)),
      );
    }
    const fields = [{ key: kind, label, value, secret: true }];
    const tags = ["ssh", tag];
    const item = matched
      ? await api.vaultUpdate(matched.id, { title, fields, tags })
      : await api.vaultCreate({ kind: "secret", title, fields, tags });
    onVaultItemsChange((current) => {
      const found = current.some((entry) => entry.id === item.id);
      return found
        ? current.map((entry) => (entry.id === item.id ? item : entry))
        : [item, ...current];
    });
    const field = item.fields.find((entry) => entry.key === kind) ?? item.fields[0];
    const ref = field?.ref ?? item.ref;
    if (!ref) throw new Error("保管库没有返回字段引用");
    return ref;
  };

  const preparePayload = async (): Promise<RemoteConnection> => {
    if (secretInput.trim() && (form.auth === "password" || form.auth === "privateKey")) {
      const ref = await storeSecret(secretInput.trim());
      setForm((current) => ({ ...current, credentialRef: ref }));
      setSecretInput("");
      return buildPayload(ref);
    }
    return buildPayload();
  };

  const testFromForm = async (): Promise<void> => {
    if (formBusy) return;
    const invalid = validateForm();
    if (invalid) {
      setFormError(invalid);
      return;
    }
    setFormBusy("test");
    setFormError(null);
    setFormResult(null);
    try {
      const payload = await preparePayload();
      const result = await api.testRemoteConnection(payload);
      const text = result.ok
        ? `连接成功：${result.platform ?? "unknown"} · ${result.home ?? "~"}`
        : `连接失败：${result.message ?? "未知错误"}`;
      setFormResult({ ok: result.ok, message: text });
      if (result.ok) toast.success(text);
      else toast.warning(text);
    } catch (caught) {
      setFormError(errorMessage(caught, "测试连接失败"));
    } finally {
      setFormBusy(null);
    }
  };

  const save = async (): Promise<void> => {
    if (formBusy) return;
    const invalid = validateForm();
    if (invalid) {
      setFormError(invalid);
      return;
    }
    setFormBusy("save");
    setFormError(null);
    setFormResult(null);
    try {
      const payload = await preparePayload();
      await api.saveRemoteConnection(payload);
      toast.success(`已保存「${payload.name}」`);
      let result: { ok: boolean; message?: string; platform?: string; home?: string } | null = null;
      try {
        const tested = await api.testRemoteConnection(payload);
        result = tested;
        if (tested.ok) {
          toast.success(`已连接：${tested.platform ?? "unknown"} · ${tested.home ?? "~"}`);
        } else {
          toast.warning(`已保存，但连接失败：${tested.message ?? "未知错误"}`);
        }
      } catch (caught) {
        const message = errorMessage(caught, "未知错误");
        result = { ok: false, message };
        toast.warning(`已保存，但连接失败：${message}`);
      }
      await onSaved(payload, result);
    } catch (caught) {
      setFormError(errorMessage(caught, "保存失败"));
    } finally {
      setFormBusy(null);
    }
  };

  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && formBusy === null) onClose();
      }}
      title={editing ? "编辑远端主机" : "新增远端主机"}
      description="填写 SSH 目标与认证方式；密码/私钥可加密保存到保管库。"
      size="lg"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={formBusy !== null}>
            取消
          </Button>
          <Button
            variant="secondary"
            onClick={() => void testFromForm()}
            loading={formBusy === "test"}
            disabled={formBusy !== null}
          >
            仅测试
          </Button>
          <Button
            variant="primary"
            onClick={() => void save()}
            loading={formBusy === "save"}
            disabled={formBusy !== null}
          >
            {editing ? "保存并连接" : "添加并连接"}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block">
            <FieldLabel htmlFor="remote-name">名称（可选）</FieldLabel>
            <Input
              id="remote-name"
              value={form.name}
              onChange={(event) => setForm({ ...form, name: event.target.value })}
              placeholder="生产服务器"
              disabled={formBusy !== null}
            />
          </label>
          <label className="block">
            <FieldLabel htmlFor="remote-user">用户名</FieldLabel>
            <Input
              id="remote-user"
              value={form.user}
              onChange={(event) => setForm({ ...form, user: event.target.value })}
              placeholder="root"
              spellCheck={false}
              disabled={formBusy !== null}
            />
          </label>
        </div>

        <div className="grid gap-3 sm:grid-cols-[1fr_120px]">
          <label className="block">
            <FieldLabel htmlFor="remote-host">主机 IP / 域名</FieldLabel>
            <Input
              id="remote-host"
              value={form.host}
              onChange={(event) => setForm({ ...form, host: event.target.value })}
              placeholder="192.168.1.10 或 server.example.com"
              spellCheck={false}
              disabled={formBusy !== null}
            />
          </label>
          <label className="block">
            <FieldLabel htmlFor="remote-port">端口</FieldLabel>
            <Input
              id="remote-port"
              type="number"
              min={1}
              max={65535}
              value={form.port}
              onChange={(event) =>
                setForm({ ...form, port: event.target.value === "" ? 0 : Number(event.target.value) })
              }
              disabled={formBusy !== null}
            />
          </label>
        </div>

        <label className="block">
          <FieldLabel htmlFor="remote-auth">认证方式</FieldLabel>
          <Select
            id="remote-auth"
            value={form.auth}
            onChange={(event) => changeAuth(event.target.value as RemoteAuthMethod)}
            disabled={formBusy !== null}
          >
            {AUTH_OPTIONS.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </Select>
          <p className="mt-1 text-[11px] leading-4 text-[var(--text-3)]">{authHint(form.auth)}</p>
        </label>

        {form.auth !== "agent" ? (
          <div className="space-y-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
            <label className="block">
              <FieldLabel htmlFor="remote-ref">保管库凭证</FieldLabel>
              <Select
                id="remote-ref"
                value={form.credentialRef ?? ""}
                onChange={(event) => setForm({ ...form, credentialRef: event.target.value })}
                disabled={formBusy !== null}
              >
                <option value="">不使用 / 直接输入下方凭证</option>
                {form.credentialRef &&
                !credentialOptions.some((option) => option.ref === form.credentialRef) ? (
                  <option value={form.credentialRef}>当前凭证（{form.credentialRef}）</option>
                ) : null}
                {credentialOptions.map((option) => (
                  <option key={option.ref} value={option.ref}>
                    {option.label}
                  </option>
                ))}
              </Select>
            </label>

            {form.auth === "privateKey" ? (
              <label className="block">
                <FieldLabel htmlFor="remote-secret">私钥 PEM 内容</FieldLabel>
                <Textarea
                  id="remote-secret"
                  value={secretInput}
                  onChange={(event) => setSecretInput(event.target.value)}
                  placeholder={
                    editing && editingHasCredential
                      ? "留空沿用已保存的凭证"
                      : "-----BEGIN ... PRIVATE KEY-----"
                  }
                  spellCheck={false}
                  disabled={formBusy !== null}
                  className="font-mono text-[11.5px]"
                />
              </label>
            ) : (
              <label className="block">
                <FieldLabel htmlFor="remote-secret">SSH 密码</FieldLabel>
                <Input
                  id="remote-secret"
                  type="password"
                  autoComplete="off"
                  value={secretInput}
                  onChange={(event) => setSecretInput(event.target.value)}
                  placeholder={
                    editing && editingHasCredential ? "留空沿用已保存的密码" : "输入 SSH 登录密码"
                  }
                  disabled={formBusy !== null}
                />
              </label>
            )}
            <p className="text-[11px] leading-4 text-[var(--text-3)]">
              直接输入的凭证会在保存或测试时加密写入保管库，并自动打上标签；同名条目会覆盖。
            </p>
          </div>
        ) : null}

        {form.auth === "privateKey" ? (
          <label className="block">
            <FieldLabel htmlFor="remote-passphrase">私钥口令引用（可选）</FieldLabel>
            <Input
              id="remote-passphrase"
              value={form.passphraseRef ?? ""}
              onChange={(event) => setForm({ ...form, passphraseRef: event.target.value })}
              placeholder="vault://... 或留空"
              spellCheck={false}
              disabled={formBusy !== null}
            />
          </label>
        ) : null}

        <details className="rounded-xl border border-[var(--hairline)] px-3 py-2">
          <summary className="cursor-pointer text-[12px] font-medium text-[var(--text-2)]">
            高级选项
          </summary>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <label className="block">
              <FieldLabel htmlFor="remote-timeout">连接超时（秒）</FieldLabel>
              <Input
                id="remote-timeout"
                type="number"
                min={1}
                value={form.timeoutSeconds ?? ""}
                onChange={(event) =>
                  setForm({
                    ...form,
                    timeoutSeconds: event.target.value ? Number(event.target.value) : undefined,
                  })
                }
                placeholder="15"
                disabled={formBusy !== null}
              />
            </label>
            <label className="block">
              <FieldLabel htmlFor="remote-fingerprint">主机公钥指纹（可选）</FieldLabel>
              <Input
                id="remote-fingerprint"
                value={form.hostFingerprint ?? ""}
                onChange={(event) => setForm({ ...form, hostFingerprint: event.target.value })}
                placeholder="SHA-256 指纹"
                spellCheck={false}
                disabled={formBusy !== null}
              />
            </label>
          </div>
        </details>

        {formResult ? (
          <div
            className={
              "rounded-lg px-3 py-2 text-[12px] leading-5 " +
              (formResult.ok
                ? "bg-[color-mix(in_srgb,var(--success)_8%,transparent)] text-[var(--success)]"
                : "bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] text-[var(--danger)]")
            }
          >
            {formResult.message}
          </div>
        ) : null}
        {formError ? <ErrorState title="操作失败" message={formError} /> : null}
      </div>
    </Modal>
  );
}
