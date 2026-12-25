import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "../../core/index.ts";
import { LabeledInput, Segmented, SelectInput, TextInput } from "../app/ui/controls.tsx";
import type {
  RemoteAuthMethod,
  RemoteConnection,
  RemoteConnectionView,
  VaultItemView,
} from "@hl/contracts";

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

const AUTH_OPTIONS: Array<{ value: RemoteAuthMethod; label: string; hint: string }> = [
  { value: "password", label: "账号密码", hint: "直接输入密码，保存时加密存入保管库" },
  { value: "privateKey", label: "私钥", hint: "从保管库选一把私钥，适合免密登录" },
  { value: "agent", label: "ssh-agent（高级）", hint: "用本机 SSH 密钥代理：先在终端 ssh-add 加载密钥，应用不接触私钥" },
];

const KIND_LABEL: Record<string, string> = {
  login: "登录",
  secret: "密钥",
  note: "笔记",
  contact: "联系人",
};

interface CredentialOption {
  ref: string;
  label: string;
  fieldKey: string;
  kind: string;
  tags: string[];
  search: string;
}

/** 保存凭证时自动打的标签，下拉据此天然分类 */
const KEY_TAG = "ssh-key";
const PASSWORD_TAG = "ssh-password";

/** 全局设置 → 远端主机 (SSH)：像会话列表一样管理服务器，新增只需 SSH 目标 + 认证 */
export function RemoteConnectionsSection() {
  const [connections, setConnections] = useState<RemoteConnectionView[]>([]);
  const [showForm, setShowForm] = useState(false);
  const [editing, setEditing] = useState(false);
  const [form, setForm] = useState<RemoteConnection>(emptyForm);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [vaultItems, setVaultItems] = useState<VaultItemView[]>([]);
  const [keyQuery, setKeyQuery] = useState("");
  const [passwordQuery, setPasswordQuery] = useState("");
  const [showAllCredentials, setShowAllCredentials] = useState(false);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [passwordInput, setPasswordInput] = useState("");
  const [passwordSource, setPasswordSource] = useState<"input" | "vault">("input");
  // 私钥：默认直接选本地文件，读出 PEM 文本后自动加密存保管库
  const [keySource, setKeySource] = useState<"file" | "vault">("file");
  const [privateKeyInput, setPrivateKeyInput] = useState("");
  const [privateKeyName, setPrivateKeyName] = useState("");
  const [testStatus, setTestStatus] = useState<Record<string, { ok: boolean; message?: string }>>({});

  function clearCredentialDrafts(): void {
    setPasswordInput("");
    setPasswordSource("input");
    setPasswordQuery("");
    setPrivateKeyInput("");
    setPrivateKeyName("");
    setKeyQuery("");
    setShowAllCredentials(false);
  }

  const load = useCallback(async () => {
    setError(null);
    try {
      const [connResult, vaultResult] = await Promise.all([
        api.remoteConnections(),
        api.vaultList().catch(() => ({ items: [] as VaultItemView[] })),
      ]);
      setConnections(connResult.connections);
      setVaultItems(vaultResult.items);
      if (connResult.connections.length === 0) setShowForm(true);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const allOptions = useMemo<CredentialOption[]>(() => {
    const options: CredentialOption[] = [];
    for (const item of vaultItems) {
      for (const field of item.fields) {
        if (!field.ref) continue;
        const itemTitle = item.title || item.label;
        const fieldLabel = field.label || field.key;
        options.push({
          ref: field.ref,
          fieldKey: field.key,
          kind: item.kind,
          tags: (item.tags ?? []).map((tag) => tag.toLowerCase()),
          label: `${itemTitle} · ${fieldLabel}`,
          search: `${itemTitle} ${fieldLabel} ${field.key} ${item.kind} ${(item.tags ?? []).join(" ")}`.toLowerCase(),
        });
      }
    }
    return options;
  }, [vaultItems]);

  /** 按标签取凭证：私钥/密码天然分开，不用用户手动勾选筛选 */
  const optionsForTag = useCallback(
    (tag: string, query: string): CredentialOption[] => {
      const q = query.trim().toLowerCase();
      return allOptions.filter((option) => {
        if (!showAllCredentials && !option.tags.includes(tag)) return false;
        return !q || option.search.includes(q);
      });
    },
    [allOptions, showAllCredentials],
  );

  /** 编辑时若当前引用被过滤掉，仍把它放在首位，保证能回填 */
  function withCurrent(options: CredentialOption[]): CredentialOption[] {
    if (!form.credentialRef || options.some((o) => o.ref === form.credentialRef)) return options;
    const current = allOptions.find((o) => o.ref === form.credentialRef);
    return current ? [current, ...options] : options;
  }

  function startNew(): void {
    setEditing(false);
    setShowForm(true);
    setNotice(null);
    setError(null);
    setForm(emptyForm());
    setKeySource("file");
    clearCredentialDrafts();
    setShowAdvanced(false);
  }

  function edit(conn: RemoteConnectionView): void {
    setEditing(true);
    setShowForm(true);
    setNotice(null);
    setError(null);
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
    });
    setKeySource("file");
    clearCredentialDrafts();
    setShowAdvanced(Boolean(conn.passphraseRef));
  }

  function closeForm(): void {
    setShowForm(false);
    setEditing(false);
    clearCredentialDrafts();
    setError(null);
  }

  /** 读取本地私钥文件；只保留 PEM 文本，保存时才加密写入保管库 */
  async function pickPrivateKey(file: File | undefined): Promise<void> {
    if (!file) return;
    setError(null);
    try {
      const text = await file.text();
      if (!/PRIVATE KEY/.test(text)) {
        setError("这个文件看起来不是私钥（缺少 PRIVATE KEY 标记）");
        return;
      }
      if (text.length > 4096) {
        setError("私钥超过 4096 字符，保管库存不下；可精简注释后重试，或改用 ssh-agent");
        return;
      }
      setPrivateKeyInput(text);
      setPrivateKeyName(file.name);
      setNotice(`已读取 ${file.name}，保存时会加密存入保管库`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  /** 明文凭证写保管库：同名条目已存在就更新，避免每次测试/保存都新建一条 */
  async function storeCredential(value: string, kind: "password" | "privateKey"): Promise<string> {
    const label = kind === "password" ? "密码" : "私钥";
    const tag = kind === "password" ? PASSWORD_TAG : KEY_TAG;
    const name = form.name.trim() || form.host.trim() || "远端主机";
    const title = `${name} 的 SSH ${label}`;
    const currentRef = (form.credentialRef ?? "").trim();

    // 优先复用当前连接已引用的条目（改密码时覆盖它，而不是再建一条）
    let existing = currentRef
      ? vaultItems.find((item) => item.fields.some((field) => field.ref === currentRef))
      : undefined;
    // 其次按标题找：包括这里生成的标题，和用户手动建的「京东云」这类同名条目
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
    // 更新保管库列表缓存，后续去重能立刻看到刚写入的条目
    await load();
    const field = item.fields.find((fieldItem) => fieldItem.key === kind);
    const ref = field?.ref ?? item.ref;
    if (!ref) throw new Error("保管库没有返回字段引用");
    return ref;
  }

  /** 主机/用户名/端口的校验，返回错误文案或 null */
  function targetError(): string | null {
    if (!form.host.trim()) return "请填写主机 IP 或域名";
    if (!form.user.trim()) return "请填写用户名";
    const port = Number(form.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return "端口需在 1–65535 之间";
    return null;
  }

  function changeAuth(auth: RemoteAuthMethod): void {
    setForm({ ...form, auth, credentialRef: "", passphraseRef: "" });
    clearCredentialDrafts();
    setError(null);
  }

  function validateForm(): string | null {
    const invalid = targetError();
    if (invalid) return invalid;
    if (form.auth === "password" && passwordSource === "input" && !editing && !passwordInput.trim()) {
      return "请输入 SSH 密码";
    }
    if (form.auth === "password" && passwordSource === "vault" && !form.credentialRef) {
      return "请从保管库选择一个密码条目";
    }
    if (form.auth === "privateKey" && keySource === "file" && !editing && !privateKeyInput.trim()) {
      return "请选择本地私钥文件";
    }
    if (form.auth === "privateKey" && keySource === "vault" && !form.credentialRef) {
      return "请从保管库选择一把私钥";
    }
    return null;
  }

  /** 由表单构造落盘 payload；credentialOverride 用于刚输入的凭证先存保管库后回填 */
  function buildPayload(credentialOverride?: string): RemoteConnection {
    const ref = (credentialOverride ?? form.credentialRef ?? "").trim();
    return {
      id: form.id || newId(),
      name: form.name.trim() || `${form.user.trim()}@${form.host.trim()}`,
      host: form.host.trim(),
      port: Number(form.port) || 22,
      user: form.user.trim(),
      auth: form.auth,
      ...(form.timeoutSeconds ? { timeoutSeconds: form.timeoutSeconds } : {}),
      ...(ref ? { credentialRef: ref } : {}),
      ...(form.passphraseRef ? { passphraseRef: form.passphraseRef } : {}),
    };
  }

  async function save(): Promise<void> {
    const invalid = validateForm();
    if (invalid) {
      setError(invalid);
      return;
    }
    setBusy("save");
    setError(null);
    setNotice(null);
    try {
      const credential = form.auth === "password" && passwordInput.trim()
        ? await storeCredential(passwordInput.trim(), "password")
        : form.auth === "privateKey" && privateKeyInput.trim()
          ? await storeCredential(privateKeyInput.trim(), "privateKey")
          : undefined;
      const payload = buildPayload(credential);
      await api.saveRemoteConnection(payload);
      closeForm();
      await load();
      setNotice(`已添加「${payload.name}」，正在测试连接…`);
      // 保存即连接：像 pi desktop 创建会话那样，立刻给出能否连通的反馈
      const result = await api.testRemoteConnection(payload);
      setTestStatus((status) => ({
        ...status,
        [payload.id]: { ok: result.ok, message: result.message },
      }));
      setNotice(
        result.ok
          ? `已连接：${result.platform ?? "unknown"} · ${result.home ?? "~"}`
          : `已保存，但连接失败：${result.message ?? "未知错误"}（稍后可在列表中点「测试」重试）`,
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  /** 不保存的预检：密码方式若刚输入明文，先存保管库并回填，避免随后保存重复建条目 */
  async function test(): Promise<void> {
    const invalid = validateForm();
    if (invalid) {
      setError(invalid);
      return;
    }
    setBusy("test");
    setError(null);
    setNotice(null);
    try {
      let payload = buildPayload();
      if (form.auth === "password" && passwordInput.trim()) {
        const ref = await storeCredential(passwordInput.trim(), "password");
        setForm((current) => ({ ...current, credentialRef: ref }));
        setPasswordInput("");
        payload = buildPayload(ref);
      } else if (form.auth === "privateKey" && privateKeyInput.trim()) {
        const ref = await storeCredential(privateKeyInput.trim(), "privateKey");
        setForm((current) => ({ ...current, credentialRef: ref }));
        setPrivateKeyInput("");
        setPrivateKeyName("");
        payload = buildPayload(ref);
      }
      const result = await api.testRemoteConnection(payload);
      setNotice(
        result.ok
          ? `连接成功：${result.platform ?? "unknown"} · ${result.home ?? "~"}`
          : `连接失败：${result.message ?? "未知错误"}`,
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  /** 列表项的「测试」：pi desktop 的 Reconnect 对应物 */
  async function testSaved(conn: RemoteConnectionView): Promise<void> {
    setBusy("test-" + conn.id);
    setError(null);
    setNotice(null);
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
      });
      setTestStatus((status) => ({
        ...status,
        [conn.id]: { ok: result.ok, message: result.message },
      }));
      setNotice(
        result.ok
          ? `${conn.name} 已连接：${result.platform ?? "unknown"} · ${result.home ?? "~"}`
          : `${conn.name} 连接失败：${result.message ?? "未知错误"}`,
      );
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  async function remove(id: string): Promise<void> {
    setBusy("delete-" + id);
    setError(null);
    try {
      await api.deleteRemoteConnection(id);
      setTestStatus((status) => {
        const next = { ...status };
        delete next[id];
        return next;
      });
      await load();
      setNotice("已删除远端连接");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(null);
    }
  }

  const input =
    "h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none";
  const label = "text-[12px] font-medium text-zinc-600";
  const smallBtn =
    "rounded-lg border border-black/10 px-2 py-1 text-[11px] text-zinc-600 transition hover:bg-black/[0.05] disabled:opacity-40";

  /** 凭证下拉：按标签天然分类，用户不用手动勾选筛选 */
  function credentialPicker(
    tag: string,
    query: string,
    setQuery: (value: string) => void,
    emptyHint: string,
  ) {
    const name = tag === KEY_TAG ? "私钥" : "密码";
    if (allOptions.length === 0) {
      return (
        <p className="rounded-lg bg-amber-500/10 px-2.5 py-2 text-[12px] text-amber-700">
          {emptyHint}
        </p>
      );
    }
    const options = withCurrent(optionsForTag(tag, query));
    const taggedCount = allOptions.filter((option) => option.tags.includes(tag)).length;
    if (options.length === 0 && !showAllCredentials) {
      return (
        <div className="space-y-1.5 rounded-lg bg-black/[0.03] px-2.5 py-2">
          <p className="text-[12px] text-zinc-600">
            保管库里没有带 <code className="rounded bg-white px-1">{tag}</code> 标签的条目。
          </p>
          <button
            type="button"
            onClick={() => setShowAllCredentials(true)}
            className="text-[12px] text-zinc-500 underline hover:text-zinc-800"
          >
            显示全部字段（建议在保管库里给条目加这个标签）
          </button>
        </div>
      );
    }
    return (
      <div className="space-y-1.5">
        <TextInput className={input} value={query} onChange={setQuery} placeholder="搜索标题 / 字段 / 标签…" />
        <SelectInput
          className={input}
          value={form.credentialRef ?? ""}
          onChange={(value) => setForm({ ...form, credentialRef: value })}
          options={[
            { value: "", label: `选择${name}字段…` },
            ...options.map((option) => ({
              value: option.ref,
              label: `[${KIND_LABEL[option.kind] ?? option.kind}] ${option.label}`,
            })),
          ]}
        />
        <div className="flex items-center justify-between text-[11px] text-zinc-400">
          <span>
            {showAllCredentials ? "显示全部字段" : `带 ${tag} 标签：${taggedCount} 个`} · 当前 {options.length}
          </span>
          {showAllCredentials ? (
            <button
              type="button"
              onClick={() => setShowAllCredentials(false)}
              className="underline hover:text-zinc-800"
            >
              按标签筛选
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="text-[15px] font-medium text-zinc-900">远端主机 (SSH)</div>
          <p className="mt-1 text-[12px] leading-5 text-zinc-500">
            添加服务器后，Bot 的工作区、技能与执行手都能放到远端运行，用起来和本地一样。
          </p>
        </div>
        <button
          type="button"
          onClick={() => (showForm ? closeForm() : startNew())}
          className="h-9 shrink-0 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white hover:bg-zinc-700"
        >
          {showForm ? "收起" : "+ 新增远端"}
        </button>
      </div>

      {connections.length > 0 ? (
        <section className="space-y-2">
          {connections.map((conn) => {
            const status = testStatus[conn.id];
            return (
              <div
                key={conn.id}
                className="flex items-center gap-2.5 rounded-xl border border-black/[0.06] bg-white px-3 py-2.5"
              >
                <span
                  title={status?.message ?? "尚未测试"}
                  className={`h-2 w-2 shrink-0 rounded-full ${
                    status ? (status.ok ? "bg-emerald-500" : "bg-rose-500") : "bg-zinc-300"
                  }`}
                />
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2">
                    <span className="truncate text-[13px] font-medium text-zinc-900">{conn.name}</span>
                    <span className="shrink-0 rounded-full bg-black/[0.04] px-1.5 py-0.5 text-[10px] text-zinc-500">
                      {conn.auth === "password" ? "密码" : conn.auth === "privateKey" ? "私钥" : "agent"}
                    </span>
                    <span className="shrink-0 text-[11px] text-zinc-400">
                      {status ? (status.ok ? "已连接" : "连接失败") : "未测试"}
                    </span>
                  </div>
                  <div className="truncate font-mono text-[11px] text-zinc-500">
                    {conn.user}@{conn.host}:{conn.port}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void testSaved(conn)}
                  className={smallBtn}
                >
                  {busy === "test-" + conn.id ? "…" : "测试"}
                </button>
                <button type="button" onClick={() => edit(conn)} className={smallBtn}>
                  编辑
                </button>
                <button
                  type="button"
                  disabled={busy !== null}
                  onClick={() => void remove(conn.id)}
                  className="rounded-lg px-2 py-1 text-[11px] text-rose-600 transition hover:bg-rose-500/10 disabled:opacity-40"
                >
                  删除
                </button>
              </div>
            );
          })}
        </section>
      ) : (
        <p className="rounded-xl bg-black/[0.03] px-3 py-5 text-center text-[12px] text-zinc-500">
          还没有远端主机。点右上角「新增远端」，填一个 SSH 目标就能开始。
        </p>
      )}

      {showForm ? (
        <section className="space-y-3 rounded-xl border border-black/[0.06] bg-white p-3">
          <div className="text-[13px] font-medium text-zinc-900">
            {editing ? "编辑远端主机" : "新增远端主机"}
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <LabeledInput label="用户名" value={form.user} onChange={(value) => setForm({ ...form, user: value })} placeholder="root" spellCheck={false} />
            <LabeledInput className="sm:col-span-2" label="主机 IP / 域名" mono value={form.host} onChange={(value) => setForm({ ...form, host: value })} placeholder="192.168.1.10 或 server.example.com" spellCheck={false} />
          </div>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <LabeledInput label="端口" type="number" min={1} max={65535} value={form.port} onChange={(value) => setForm({ ...form, port: Number(value) })} />
            <LabeledInput
              className="sm:col-span-2"
              label={<>名称 <span className="font-normal text-zinc-400">（可选，默认用 用户名@主机）</span></>}
              value={form.name}
              onChange={(value) => setForm({ ...form, name: value })}
              placeholder="生产服务器"
            />
          </div>

          <div className="space-y-1">
            <span className={label}>认证方式</span>
            <Segmented value={form.auth} ariaLabel="认证方式" options={AUTH_OPTIONS.map((option) => ({ value: option.value, label: option.label, title: option.hint }))} onChange={changeAuth} />
            <p className="text-[11px] text-zinc-400">
              {AUTH_OPTIONS.find((option) => option.value === form.auth)?.hint}
            </p>
          </div>

          {form.auth === "password" ? (
            <div className="space-y-2">
              <Segmented value={passwordSource} ariaLabel="密码来源" options={[ { value: "input", label: "直接输入" }, { value: "vault", label: "从保管库选" }, ]} onChange={setPasswordSource} />
              {passwordSource === "input" ? (
                <LabeledInput
                  label="密码"
                  type="password"
                  autoComplete="off"
                  value={passwordInput}
                  onChange={setPasswordInput}
                  placeholder={editing && form.credentialRef ? "留空表示沿用已保存的密码" : "输入 SSH 登录密码"}
                  hint="保存时加密写入保管库并打上 ssh-password 标签；同名条目直接覆盖，不会重复创建。"
                />
              ) : credentialPicker(
                  PASSWORD_TAG,
                  passwordQuery,
                  setPasswordQuery,
                  "保管库里还没有条目，可切回「直接输入」。",
                )}
            </div>
          ) : null}

          {form.auth === "privateKey" ? (
            <div className="space-y-2">
              <Segmented value={keySource} ariaLabel="私钥来源" options={[ { value: "file", label: "本地私钥文件" }, { value: "vault", label: "从保管库选" }, ]} onChange={setKeySource} />

              {keySource === "file" ? (
                <label className="block space-y-1">
                  <span className={label}>选择私钥文件</span>
                  <input
                    type="file"
                    accept=".pem,.key,.ppk,text/plain"
                    onChange={(e) => void pickPrivateKey(e.target.files?.[0])}
                    className="h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 py-1.5 text-[11px] text-zinc-500 file:mr-2 file:rounded-md file:border-0 file:bg-black/[0.06] file:px-2 file:py-1 file:text-[12px] file:text-zinc-700 hover:file:bg-black/[0.1]"
                  />
                  <span className="text-[11px] text-zinc-400">
                    {privateKeyName
                      ? `已读取 ${privateKeyName}，保存时加密存入保管库（同名条目会覆盖）`
                      : editing && form.credentialRef
                        ? "已保存私钥，不选文件表示沿用原密钥"
                        : "支持 OpenSSH / PEM 私钥，内容不超过 4096 字符"}
                  </span>
                </label>
              ) : credentialPicker(
                  KEY_TAG,
                  keyQuery,
                  setKeyQuery,
                  "保管库里还没有条目。可切回「本地私钥文件」。",
                )}
            </div>
          ) : null}

          <div className="border-t border-black/[0.06] pt-2">
            <button
              type="button"
              onClick={() => setShowAdvanced((value) => !value)}
              className="text-[12px] text-zinc-500 hover:text-zinc-800"
            >
              {showAdvanced ? "▾ 高级选项" : "▸ 高级选项"}
            </button>
            {showAdvanced ? (
              <div className="mt-2 grid grid-cols-1 gap-3 sm:grid-cols-2">
                <LabeledInput label="超时（秒）" type="number" value={form.timeoutSeconds ?? 15} onChange={(value) => setForm({ ...form, timeoutSeconds: Number(value) })} />
                {form.auth === "privateKey" ? (
                  <label className="space-y-1">
                    <span className={label}>私钥口令（仅加密私钥需要）</span>
                    <select
                      className={input}
                      value={form.passphraseRef ?? ""}
                      onChange={(e) => setForm({ ...form, passphraseRef: e.target.value })}
                    >
                      <option value="">无口令</option>
                      {allOptions.map((option) => (
                        <option key={option.ref} value={option.ref}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                ) : null}
              </div>
            ) : null}
          </div>

          <div className="flex items-center gap-2 border-t border-black/[0.06] pt-3">
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void save()}
              className="h-9 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white hover:bg-zinc-700 disabled:opacity-40"
            >
              {busy === "save"
                ? "处理中…"
                : editing
                  ? "保存并连接"
                  : "添加并连接"}
            </button>
            <button
              type="button"
              disabled={busy !== null}
              onClick={() => void test()}
              className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 hover:bg-black/[0.05] disabled:opacity-40"
            >
              {busy === "test" ? "测试中…" : "仅测试"}
            </button>
            <button
              type="button"
              onClick={closeForm}
              className="h-9 rounded-lg px-3 text-[12px] text-zinc-500 hover:bg-black/[0.05]"
            >
              取消
            </button>
          </div>
          {notice ? <p className="text-[12px] text-emerald-700">{notice}</p> : null}
          {error ? <p className="text-[12px] text-rose-600">{error}</p> : null}
        </section>
      ) : null}
    </div>
  );
}
