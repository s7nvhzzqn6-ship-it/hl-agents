import { useCallback, useEffect, useMemo, useState } from "react";
import { Terminal } from "lucide-react";
import type {
  RemoteAuthMethod,
  RemoteConnection,
  RemoteConnectionView,
  VaultItemView,
} from "@hl/contracts";
import { api } from "../../core/index.ts";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  FieldLabel,
  Input,
  LoadingState,
  Select,
  Textarea,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import { errorMessage } from "./utils.ts";

type TestStatus = { ok: boolean; message?: string };

const AUTH_OPTIONS: Array<{ value: RemoteAuthMethod; label: string }> = [
  { value: "password", label: "账号密码" },
  { value: "privateKey", label: "私钥" },
  { value: "agent", label: "ssh-agent（本机密钥代理）" },
];

function emptyForm(): RemoteConnection {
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

function newId(): string {
  return `remote-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function authLabel(auth: RemoteAuthMethod): string {
  return auth === "password" ? "密码" : auth === "privateKey" ? "私钥" : "agent";
}

function authHint(auth: RemoteAuthMethod): string {
  if (auth === "password") {
    return "直接输入密码或选择保管库中的密码字段，保存时会加密存入保管库。";
  }
  if (auth === "privateKey") {
    return "选择保管库里的私钥或粘贴 PEM 私钥文本，适合免密登录。";
  }
  return "使用本机 SSH 密钥代理（ssh-agent）：先在终端 ssh-add 加载密钥，应用不接触私钥。";
}

export function RemoteHostsPage() {
  const [connections, setConnections] = useState<RemoteConnectionView[]>([]);
  const [vaultItems, setVaultItems] = useState<VaultItemView[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [testStatus, setTestStatus] = useState<Record<string, TestStatus>>({});
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editingHasCredential, setEditingHasCredential] = useState(false);
  const [originalAuth, setOriginalAuth] = useState<RemoteAuthMethod | null>(null);
  const [form, setForm] = useState<RemoteConnection>(emptyForm);
  const [secretInput, setSecretInput] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [formResult, setFormResult] = useState<TestStatus | null>(null);
  const [formBusy, setFormBusy] = useState<"save" | "test" | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<RemoteConnectionView | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [connResult, vaultResult] = await Promise.all([
        api.remoteConnections(),
        api.vaultList().catch(() => ({ items: [] as VaultItemView[] })),
      ]);
      setConnections(Array.isArray(connResult.connections) ? connResult.connections : []);
      setVaultItems(Array.isArray(vaultResult.items) ? vaultResult.items : []);
    } catch (caught) {
      setError(errorMessage(caught, "无法读取远端主机"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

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

  const startNew = (): void => {
    setEditing(false);
    setEditingHasCredential(false);
    setOriginalAuth(null);
    setForm(emptyForm());
    setSecretInput("");
    setFormError(null);
    setFormResult(null);
    setModalOpen(true);
  };

  const startEdit = (conn: RemoteConnectionView): void => {
    setEditing(true);
    setEditingHasCredential(conn.hasCredential);
    setOriginalAuth(conn.auth);
    setForm({
      id: conn.id,
      name: conn.name,
      host: conn.host,
      port: conn.port,
      user: conn.user,
      auth: conn.auth,
      credentialRef: conn.credentialRef ?? "",
      passphraseRef: conn.passphraseRef ?? "",
      timeoutSeconds: conn.timeoutSeconds ?? 15,
      hostFingerprint: conn.hostFingerprint ?? "",
    });
    setSecretInput("");
    setFormError(null);
    setFormResult(null);
    setModalOpen(true);
  };

  const closeModal = (): void => {
    if (formBusy) return;
    setModalOpen(false);
    setFormError(null);
    setFormResult(null);
    setSecretInput("");
  };

  const changeAuth = (auth: RemoteAuthMethod): void => {
    setForm((current) => ({ ...current, auth, credentialRef: "", passphraseRef: "" }));
    setSecretInput("");
    setEditingHasCredential(false);
    setOriginalAuth(null);
    setFormError(null);
    setFormResult(null);
  };

  const hasStoredCredential =
    editing && editingHasCredential && originalAuth === form.auth;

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
    let existing = currentRef
      ? vaultItems.find((item) => item.fields.some((field) => field.ref === currentRef))
      : undefined;
    if (!existing) {
      existing = vaultItems.find(
        (item) =>
          item.title === title ||
          item.label === title ||
          ((item.title === name || item.label === name) &&
            item.fields.some((field) => field.key === kind)),
      );
    }
    const fields = [{ key: kind, label, value, secret: true }];
    const tags = ["ssh", tag];
    const item = existing
      ? await api.vaultUpdate(existing.id, { title, fields, tags })
      : await api.vaultCreate({ kind: "secret", title, fields, tags });
    setVaultItems((current) => {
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
    let payload: RemoteConnection;
    try {
      payload = await preparePayload();
      await api.saveRemoteConnection(payload);
      setModalOpen(false);
      setSecretInput("");
      toast.success(`已保存「${payload.name}」`);
      await load();
    } catch (caught) {
      setFormError(errorMessage(caught, "保存失败"));
      setFormBusy(null);
      return;
    }
    setFormBusy(null);
    setBusy(`test-${payload.id}`);
    try {
      const result = await api.testRemoteConnection(payload);
      setTestStatus((status) => ({
        ...status,
        [payload.id]: { ok: result.ok, message: result.message },
      }));
      if (result.ok) {
        toast.success(`已连接：${result.platform ?? "unknown"} · ${result.home ?? "~"}`);
      } else {
        toast.warning(`已保存，但连接失败：${result.message ?? "未知错误"}`);
      }
    } catch (caught) {
      const message = errorMessage(caught, "未知错误");
      setTestStatus((status) => ({
        ...status,
        [payload.id]: { ok: false, message },
      }));
      toast.warning(`已保存，但连接失败：${message}`);
    } finally {
      setBusy(null);
    }
  };

  const testSaved = async (conn: RemoteConnectionView): Promise<void> => {
    if (busy) return;
    setBusy(`test-${conn.id}`);
    try {
      const result = await api.testRemoteConnection({
        id: conn.id,
        name: conn.name,
        host: conn.host,
        port: conn.port,
        user: conn.user,
        auth: conn.auth,
        ...(conn.credentialRef ? { credentialRef: conn.credentialRef } : {}),
        ...(conn.passphraseRef ? { passphraseRef: conn.passphraseRef } : {}),
        ...(conn.timeoutSeconds ? { timeoutSeconds: conn.timeoutSeconds } : {}),
        ...(conn.hostFingerprint ? { hostFingerprint: conn.hostFingerprint } : {}),
      });
      setTestStatus((status) => ({
        ...status,
        [conn.id]: { ok: result.ok, message: result.message },
      }));
      if (result.ok) {
        toast.success(
          `${conn.name} 已连接：${result.platform ?? "unknown"} · ${result.home ?? "~"}`,
        );
      } else {
        toast.warning(`${conn.name} 连接失败：${result.message ?? "未知错误"}`);
      }
    } catch (caught) {
      const message = errorMessage(caught, "未知错误");
      setTestStatus((status) => ({
        ...status,
        [conn.id]: { ok: false, message },
      }));
      toast.error(`${conn.name} 连接失败：${message}`);
    } finally {
      setBusy(null);
    }
  };

  const confirmDelete = async (): Promise<void> => {
    if (!deleteTarget || busy) return;
    const target = deleteTarget;
    setBusy(`delete-${target.id}`);
    try {
      await api.deleteRemoteConnection(target.id);
      setDeleteTarget(null);
      toast.success("已删除远端主机");
      await load();
    } catch (caught) {
      toast.error(errorMessage(caught, "删除失败"));
    } finally {
      setBusy(null);
    }
  };

  const header = (
    <PageHeader
      title="远端主机"
      subtitle="管理用于远程执行与远端 Bot 部署的 SSH 主机连接。"
      actions={
        <div className="flex items-center gap-1.5">
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void load()}
            disabled={loading || busy !== null}
          >
            刷新
          </Button>
          <Button variant="primary" size="sm" onClick={startNew} disabled={busy !== null}>
            新增远端
          </Button>
        </div>
      }
    />
  );

  let content;
  if (loading && connections.length === 0) {
    content = <LoadingState label="正在读取远端主机…" />;
  } else if (error && connections.length === 0) {
    content = (
      <ErrorState title="无法读取远端主机" message={error} onRetry={() => void load()} />
    );
  } else {
    content = (
      <div className="space-y-4">
        {error ? (
          <div className="rounded-xl border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]">
            {error}
          </div>
        ) : null}
        {connections.length === 0 ? (
          <EmptyState
            icon={<Terminal size={20} />}
            title="还没有远端主机"
            description="添加一个 SSH 目标后，Bot 的工作区、技能与执行手都可以放到远端运行。"
            action={
              <Button variant="primary" onClick={startNew}>
                新增远端主机
              </Button>
            }
          />
        ) : (
          <Card>
            <div className="divide-y divide-[var(--hairline)]">
              {connections.map((conn) => {
                const status = testStatus[conn.id];
                return (
                  <div key={conn.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                    <span
                      className={
                        "h-2.5 w-2.5 shrink-0 rounded-full " +
                        (status
                          ? status.ok
                            ? "bg-[var(--success)]"
                            : "bg-[var(--danger)]"
                          : "bg-[var(--surface-3)]")
                      }
                      title={status?.message ?? "尚未测试"}
                    />
                    <div className="min-w-[160px] flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium text-[var(--text-1)]">
                          {conn.name}
                        </span>
                        <Badge tone="neutral">{authLabel(conn.auth)}</Badge>
                        <Badge
                          tone={status ? (status.ok ? "success" : "danger") : "neutral"}
                        >
                          {status ? (status.ok ? "已连接" : "连接失败") : "未测试"}
                        </Badge>
                      </div>
                      <div className="truncate font-mono text-[11.5px] text-[var(--text-3)]">
                        {conn.user}@{conn.host}:{conn.port}
                      </div>
                      {status?.message ? (
                        <div
                          className={
                            "mt-0.5 break-words text-[11px] " +
                            (status.ok ? "text-[var(--text-3)]" : "text-[var(--danger)]")
                          }
                        >
                          {status.message}
                        </div>
                      ) : null}
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        variant="secondary"
                        size="xs"
                        loading={busy === `test-${conn.id}`}
                        disabled={busy !== null}
                        onClick={() => void testSaved(conn)}
                      >
                        测试
                      </Button>
                      <Button
                        variant="secondary"
                        size="xs"
                        disabled={busy !== null}
                        onClick={() => startEdit(conn)}
                      >
                        编辑
                      </Button>
                      <Button
                        variant="danger-ghost"
                        size="xs"
                        disabled={busy !== null}
                        onClick={() => setDeleteTarget(conn)}
                      >
                        删除
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </Card>
        )}
      </div>
    );
  }

  return (
    <PageLayout header={header}>
      {content}

      <Modal
        open={modalOpen}
        onOpenChange={(open) => {
          if (open) setModalOpen(true);
          else closeModal();
        }}
        title={editing ? "编辑远端主机" : "新增远端主机"}
        description="填写 SSH 目标与认证方式；密码/私钥可加密保存到保管库。"
        size="lg"
        footer={
          <>
            <Button variant="ghost" onClick={closeModal} disabled={formBusy !== null}>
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
            <p className="mt-1 text-[11px] leading-4 text-[var(--text-3)]">
              {authHint(form.auth)}
            </p>
          </label>

          {form.auth !== "agent" ? (
            <div className="space-y-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3">
              <label className="block">
                <FieldLabel htmlFor="remote-ref">保管库凭证</FieldLabel>
                <Select
                  id="remote-ref"
                  value={form.credentialRef ?? ""}
                  onChange={(event) =>
                    setForm({ ...form, credentialRef: event.target.value })
                  }
                  disabled={formBusy !== null}
                >
                  <option value="">不使用 / 直接输入下方凭证</option>
                  {form.credentialRef &&
                  !credentialOptions.some((option) => option.ref === form.credentialRef) ? (
                    <option value={form.credentialRef}>
                      当前凭证（{form.credentialRef}）
                    </option>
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
                      editing && editingHasCredential
                        ? "留空沿用已保存的密码"
                        : "输入 SSH 登录密码"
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
          {formError ? (
            <div className="rounded-lg bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] leading-5 text-[var(--danger)]">
              {formError}
            </div>
          ) : null}
        </div>
      </Modal>

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && busy === null) setDeleteTarget(null);
        }}
        title={`删除远端主机「${deleteTarget?.name ?? ""}」？`}
        description="删除后无法再使用该主机执行远端任务或部署 Bot；已绑定到它上面运行的实例不会自动移除。"
        confirmLabel="删除"
        destructive
        busy={deleteTarget ? busy === `delete-${deleteTarget.id}` : false}
        onConfirm={confirmDelete}
      />
    </PageLayout>
  );
}
