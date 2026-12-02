import { useCallback, useEffect, useMemo, useState } from "react";
import type { VaultFieldView, VaultItemView, VaultKind, VaultProposalView } from "@hl/protocol";
import { api } from "../core/index.ts";
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  EyeIcon,
  EyeOffIcon,
  FileTextIcon,
  KeyIcon,
  LockIcon,
  MessageSquareIcon,
  PlusIcon,
  SearchIcon,
  SparkleIcon,
  TrashIcon,
  XIcon,
} from "./icons.tsx";

const KINDS: VaultKind[] = ["login", "contact", "note", "secret"];

const KIND_META: Record<VaultKind, { label: string; hint: string; dot: string; chip: string }> = {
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

const KIND_FIELDS: Record<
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

interface FieldDraft {
  key: string;
  label: string;
  value: string;
  secret: boolean;
  existing: boolean;
  removed: boolean;
}

function KindIcon({
  kind,
  size = 12,
  className,
}: {
  kind: VaultKind;
  size?: number;
  className?: string;
}) {
  if (kind === "login") return <KeyIcon size={size} className={className} />;
  if (kind === "contact") return <MessageSquareIcon size={size} className={className} />;
  if (kind === "note") return <FileTextIcon size={size} className={className} />;
  return <LockIcon size={size} className={className} />;
}

function slugify(value: string): string {
  const ascii = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return ascii.slice(0, 40);
}

function formatFull(value?: string): string {
  if (!value) return "未知";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

const HOST_PATTERN = /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** 允许用户直接粘贴 URL，自动收敛成 host */
function normalizeHost(value: string): string {
  let host = value.trim().toLowerCase();
  host = host.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  host = host.split("/")[0] ?? host;
  host = host.split("@").pop() ?? host;
  host = host.split(":")[0] ?? host;
  return host;
}

function splitList(value: string): string[] {
  return value
    .split(/[,，\n]/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/** 把后端校验错误翻译成可操作的中文提示 */
function friendlyVaultError(message: string): string {
  if (/contains a [a-z_]+ secret/i.test(message)) {
    return "检测到密码或密钥类内容。请把敏感值放进勾选「加密」的字段；标题和普通字段不要写密码。";
  }
  if (message.includes("hostname")) {
    return "可用目标域只填域名，例如 github.com 或 *.example.com";
  }
  if (message.includes("tag is too long")) return "单个标签最多 32 字";
  if (message.includes("at most 10") && message.includes("tag")) return "最多 10 个标签";
  if (message.includes("label must be")) return "字段名最多 40 字";
  if (message.includes("exceeds")) return "字段内容过长，请精简后再保存";
  if (message.includes("at least one field")) return "至少保留一个字段";
  return message;
}

function mask(): string {
  return "••••••••";
}

/**
 * 保管库：登录信息、联系人与密钥。
 * 列表只返回元数据与非敏感字段；敏感字段点「显示」才解密，并会留审计记录。
 */
export function VaultPage({
  onClose,
  onError,
  refreshToken = 0,
}: {
  onClose: () => void;
  onError: (message: string) => void;
  refreshToken?: number;
}) {
  const [items, setItems] = useState<VaultItemView[]>([]);
  const [proposals, setProposals] = useState<VaultProposalView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [kindFilter, setKindFilter] = useState<VaultKind | "all">("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mode, setMode] = useState<"read" | "new" | "edit">("read");
  const [mobilePane, setMobilePane] = useState<"list" | "detail">("list");
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [copied, setCopied] = useState<string | null>(null);
  const [proposalsOpen, setProposalsOpen] = useState(true);

  const [fKind, setFKind] = useState<VaultKind>("login");
  const [fTitle, setFTitle] = useState("");
  const [fTags, setFTags] = useState("");
  const [fHosts, setFHosts] = useState("");
  const [fFields, setFFields] = useState<FieldDraft[]>([]);
  const [formError, setFormError] = useState<string | null>(null);

  const fail = useCallback(
    (error: unknown) => onError(error instanceof Error ? error.message : String(error)),
    [onError],
  );

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const [list, pending] = await Promise.all([api.vaultList(), api.vaultProposals()]);
      setItems(list.items);
      setProposals(pending.proposals);
      // 数据可能已被其它入口改写，旧的明文缓存不能继续显示
      setRevealed({});
    } catch (error) {
      fail(error);
    } finally {
      setLoading(false);
    }
  }, [fail]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  const selected = items.find((item) => item.id === selectedId) ?? null;

  function hasDraftChanges(): boolean {
    if (mode === "new") {
      return (
        Boolean(fTitle.trim()) ||
        fFields.some((field) => Boolean(field.value.trim() || field.label.trim()))
      );
    }
    if (mode !== "edit" || !selected) return false;
    if (
      fTitle !== selected.title ||
      fTags !== (selected.tags ?? []).join(", ") ||
      fHosts !== (selected.allowedHosts ?? []).join(", ")
    ) {
      return true;
    }
    return fFields.some((field) => {
      if (field.removed) return true;
      const original = selected.fields.find((entry) => entry.key === field.key);
      if (!original) return Boolean(field.label.trim() || field.value.trim());
      return field.value !== "" || field.label !== original.label;
    });
  }

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    return items.filter((item) => {
      if (kindFilter !== "all" && item.kind !== kindFilter) return false;
      if (!term) return true;
      const visible = item.fields.map((field) => field.value ?? "").join(" ");
      return (
        item.title +
        " " +
        (item.tags ?? []).join(" ") +
        " " +
        visible
      )
        .toLowerCase()
        .includes(term);
    });
  }, [items, kindFilter, query]);

  const revealKey = (itemId: string, fieldKey: string): string => itemId + ":" + fieldKey;

  function startNew(kind: VaultKind): void {
    setFKind(kind);
    setFTitle("");
    setFTags("");
    setFHosts("");
    setFFields(
      KIND_FIELDS[kind].map((field) => ({
        key: field.key,
        label: field.label,
        value: "",
        secret: field.secret,
        existing: false,
        removed: false,
      })),
    );
    setSelectedId(null);
    setMode("new");
    setMobilePane("detail");
    setRevealed({});
    setFormError(null);
  }

  function startEdit(): void {
    if (!selected) return;
    setFKind(selected.kind);
    setFTitle(selected.title);
    setFTags((selected.tags ?? []).join(", "));
    setFHosts((selected.allowedHosts ?? []).join(", "));
    setFFields(
      selected.fields.map((field) => ({
        key: field.key,
        label: field.label,
        value: field.secret ? "" : field.value ?? "",
        secret: field.secret,
        existing: true,
        removed: false,
      })),
    );
    setMode("edit");
    setMobilePane("detail");
    setFormError(null);
  }

  function cancelForm(): void {
    setFormError(null);
    setMode("read");
    if (!selected) {
      setSelectedId(null);
      setMobilePane("list");
    }
  }

  function changeKind(kind: VaultKind): void {
    if (mode !== "new") return;
    setFKind(kind);
    setFFields(
      KIND_FIELDS[kind].map((field) => ({
        key: field.key,
        label: field.label,
        value: "",
        secret: field.secret,
        existing: false,
        removed: false,
      })),
    );
  }

  function addDraft(): void {
    const used = new Set(fFields.map((field) => field.key));
    let index = fFields.length + 1;
    let key = "field_" + index;
    while (used.has(key)) {
      index += 1;
      key = "field_" + index;
    }
    setFFields((prev) => [
      ...prev,
      { key, label: "", value: "", secret: true, existing: false, removed: false },
    ]);
  }

  function removeDraft(index: number): void {
    setFFields((prev) =>
      prev.map((field, position) =>
        position === index ? { ...field, removed: true } : field,
      ),
    );
  }

  const save = useCallback(async () => {
    setFormError(null);
    const title = fTitle.trim();
    if (!title) {
      setFormError("标题不能为空");
      return;
    }
    if (title.length > 200) {
      setFormError("标题最多 200 字");
      return;
    }
    const tags = splitList(fTags).map((tag) => tag.toLowerCase());
    if (tags.length > 10) {
      setFormError("最多 10 个标签");
      return;
    }
    const longTag = tags.find((tag) => tag.length > 32);
    if (longTag) {
      setFormError("单个标签最多 32 字：" + longTag);
      return;
    }
    const allowedHosts: string[] = [];
    for (const raw of splitList(fHosts)) {
      const host = normalizeHost(raw);
      if (!HOST_PATTERN.test(host) || host.length > 253) {
        setFormError("可用目标域只填域名，例如 github.com 或 *.example.com：" + raw);
        return;
      }
      if (!allowedHosts.includes(host)) allowedHosts.push(host);
    }
    const fields: Array<{ key: string; label: string; value: string; secret: boolean }> = [];
    const removeFields: string[] = [];
    const used = new Set<string>();
    for (const [index, draft] of fFields.entries()) {
      if (draft.removed) {
        if (draft.existing) removeFields.push(draft.key);
        continue;
      }
      const value = draft.value;
      if (!value) {
        if (draft.existing && !draft.secret) removeFields.push(draft.key);
        continue;
      }
      let key = draft.key || slugify(draft.label) || "field_" + (index + 1);
      while (used.has(key)) key = key + "_2";
      used.add(key);
      fields.push({
        key,
        label: draft.label.trim() || key,
        value,
        secret: draft.secret,
      });
    }
    if (fields.length === 0 && mode === "new") {
      setFormError("至少填写一个字段");
      return;
    }
    setBusy(true);
    try {
      const doc =
        mode === "new"
          ? await api.vaultCreate({ kind: fKind, title, fields, tags, allowedHosts })
          : await api.vaultUpdate(selectedId!, {
              title,
              fields,
              removeFields,
              tags,
              allowedHosts,
            });
      await load();
      setSelectedId(doc.id);
      setMode("read");
      setMobilePane("detail");
      setRevealed({});
    } catch (error) {
      const message = friendlyVaultError(
        error instanceof Error ? error.message : String(error),
      );
      setFormError(message);
      fail(error);
    } finally {
      setBusy(false);
    }
  }, [
    fFields,
    fHosts,
    fKind,
    fTags,
    fTitle,
    fail,
    load,
    mode,
    onError,
    selectedId,
  ]);

  const remove = useCallback(async () => {
    if (!selected || busy) return;
    if (!window.confirm("删除「" + selected.title + "」？删除后无法从界面恢复。")) return;
    setBusy(true);
    try {
      await api.vaultRemove(selected.id);
      await load();
      setSelectedId(null);
      setMode("read");
      setMobilePane("list");
      setRevealed({});
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }, [busy, fail, load, selected]);

  const toggleReveal = useCallback(
    async (item: VaultItemView, field: VaultFieldView) => {
      const cacheKey = revealKey(item.id, field.key);
      if (revealed[cacheKey] !== undefined) {
        setRevealed((prev) => {
          const next = { ...prev };
          delete next[cacheKey];
          return next;
        });
        return;
      }
      setBusy(true);
      try {
        const result = await api.vaultReveal(item.id, [field.key]);
        setRevealed((prev) => ({ ...prev, [cacheKey]: result.values[field.key] ?? "" }));
      } catch (error) {
        fail(error);
      } finally {
        setBusy(false);
      }
    },
    [fail, revealed],
  );

  const copy = useCallback(
    async (key: string, text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        setCopied(key);
        window.setTimeout(() => setCopied(null), 1500);
      } catch {
        onError("复制失败，请手动选中文本");
      }
    },
    [onError],
  );

  const copyField = useCallback(
    async (item: VaultItemView, field: VaultFieldView) => {
      const cacheKey = revealKey(item.id, field.key);
      let value = field.secret ? revealed[cacheKey] : field.value;
      if (value === undefined) {
        try {
          const result = await api.vaultReveal(item.id, [field.key]);
          value = result.values[field.key] ?? "";
          setRevealed((prev) => ({ ...prev, [cacheKey]: value! }));
        } catch (error) {
          fail(error);
          return;
        }
      }
      await copy(cacheKey, value ?? "");
    },
    [copy, fail, revealed],
  );

  const acceptProposal = useCallback(
    async (id: string) => {
      setBusy(true);
      try {
        const result = await api.vaultAcceptProposal(id);
        await load();
        setSelectedId(result.item.id);
        setMode("read");
        setMobilePane("detail");
      } catch (error) {
        fail(error);
      } finally {
        setBusy(false);
      }
    },
    [fail, load],
  );

  const rejectProposal = useCallback(
    async (id: string) => {
      setBusy(true);
      try {
        await api.vaultRejectProposal(id);
        await load();
      } catch (error) {
        fail(error);
      } finally {
        setBusy(false);
      }
    },
    [fail, load],
  );

  const counts = useMemo(() => {
    const byKind: Record<VaultKind, number> = { login: 0, contact: 0, note: 0, secret: 0 };
    for (const item of items) byKind[item.kind] += 1;
    return byKind;
  }, [items]);

  const visibleDrafts = fFields.filter((field) => !field.removed);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-white" data-testid="vault-page">
      <header className="shrink-0 border-b border-black/[0.06] px-3 pb-3 pt-3 sm:px-6 sm:pt-4">
        <div className="mx-auto w-full max-w-6xl 2xl:max-w-[1400px]">
          <div className="flex flex-wrap items-start gap-2">
            <button
              type="button"
              onClick={onClose}
              className="flex h-8 shrink-0 items-center gap-1 rounded-lg border border-black/10 px-2 text-[12px] text-zinc-600 transition hover:bg-black/[0.04]"
            >
              <ChevronDownIcon size={12} className="rotate-90" />
              对话
            </button>
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-zinc-900 text-white">
              <LockIcon size={15} />
            </span>
            <div className="min-w-0 flex-1 basis-full sm:basis-auto">
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-[18px] font-semibold tracking-tight text-zinc-900">保管库</h1>
                <span className="rounded-full bg-black/[0.05] px-2 py-0.5 text-[11px] text-zinc-600">
                  {items.length} 条
                </span>
                {proposals.length > 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      setProposalsOpen(true);
                      setMode("read");
                      setSelectedId(null);
                      setMobilePane("list");
                    }}
                    className="rounded-full bg-amber-500/10 px-2 py-0.5 text-[11px] text-amber-700 transition hover:bg-amber-500/15"
                  >
                    {proposals.length} 条待确认
                  </button>
                ) : null}
              </div>
              <p className="mt-0.5 text-[11.5px] text-zinc-500">
                登录信息、联系人与密钥 · 敏感字段加密存储，Bot 只拿到引用
              </p>
            </div>
            <div className="ml-auto flex shrink-0 items-center gap-1.5">
              <button
                type="button"
                onClick={() => void load()}
                disabled={loading}
                className="h-8 rounded-lg border border-black/10 px-2.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
              >
                {loading ? "刷新中" : "刷新"}
              </button>
              <button
                type="button"
                onClick={() => startNew(kindFilter === "all" ? "login" : kindFilter)}
                className="flex h-8 items-center gap-1 rounded-lg bg-zinc-900 px-2.5 text-[12px] font-medium text-white transition hover:bg-zinc-700"
              >
                <PlusIcon size={12} />
                新增
              </button>
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setKindFilter("all")}
              className={
                "rounded-full border px-2.5 py-1 text-[11px] transition " +
                (kindFilter === "all"
                  ? "border-black/15 bg-black/[0.07] font-medium text-zinc-900"
                  : "border-black/[0.07] text-zinc-600 hover:bg-black/[0.03]")
              }
            >
              全部 <span className="tabular-nums opacity-60">{items.length}</span>
            </button>
            {KINDS.map((kind) => (
              <button
                key={kind}
                type="button"
                title={KIND_META[kind].hint}
                onClick={() => setKindFilter(kind)}
                className={
                  "flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] transition " +
                  (kindFilter === kind
                    ? "border-black/15 bg-black/[0.07] font-medium text-zinc-900"
                    : "border-black/[0.07] text-zinc-600 hover:bg-black/[0.03]")
                }
              >
                <span className={"h-1.5 w-1.5 rounded-full " + KIND_META[kind].dot} />
                {KIND_META[kind].label}
                <span className="tabular-nums opacity-60">{counts[kind]}</span>
              </button>
            ))}
            <span className="ml-auto text-[11px] text-zinc-500">
              敏感字段需点「显示」才会解密，取用会记审计
            </span>
          </div>
        </div>
      </header>

      <div className="thin-scroll min-h-0 flex-1 overflow-y-auto lg:overflow-hidden">
        <div className="mx-auto flex h-full w-full max-w-6xl 2xl:max-w-[1400px] flex-col px-3 py-3 sm:px-6 sm:py-4">
          <div className="grid min-h-0 flex-1 gap-2 lg:grid-cols-[300px_minmax(0,1fr)]">
            <aside
              className={
                "min-h-0 flex-col overflow-hidden rounded-xl border border-black/[0.07] bg-[#fbfbfa] " +
                (mobilePane === "detail" ? "hidden lg:flex" : "flex")
              }
            >
              <div className="shrink-0 space-y-2 border-b border-black/[0.06] p-2.5">
                <div className="relative">
                  <SearchIcon
                    size={13}
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400"
                  />
                  <input
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    placeholder="搜标题、标签、用户名…"
                    aria-label="搜索保管库"
                    className="h-8 w-full rounded-lg border border-black/[0.08] bg-white pl-7 pr-7 text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:outline-none"
                  />
                  {query ? (
                    <button
                      type="button"
                      onClick={() => setQuery("")}
                      aria-label="清除搜索"
                      className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-zinc-400 hover:bg-black/[0.05] hover:text-zinc-700"
                    >
                      <XIcon size={10} />
                    </button>
                  ) : null}
                </div>
                <label className="flex items-center gap-1.5 text-[10.5px] text-zinc-500">
                  共 {filtered.length} 条
                  {kindFilter === "all" ? "" : " · " + KIND_META[kindFilter].label}
                </label>
              </div>

              {proposals.length > 0 ? (
                <div className="shrink-0 border-b border-amber-200/60 bg-amber-50/60 p-2">
                  <button
                    type="button"
                    onClick={() => setProposalsOpen((open) => !open)}
                    className="flex w-full items-center gap-1.5 text-left"
                  >
                    <SparkleIcon size={12} className="shrink-0 text-amber-600" />
                    <span className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-amber-900">
                      Bot 待你确认 {proposals.length} 条
                    </span>
                    <ChevronDownIcon
                      size={11}
                      className={"shrink-0 text-amber-700 " + (proposalsOpen ? "" : "-rotate-90")}
                    />
                  </button>
                  {proposalsOpen ? (
                    <div className="mt-2 space-y-1.5">
                      {proposals.map((proposal) => (
                        <div
                          key={proposal.id}
                          className="rounded-lg bg-white/90 p-2 ring-1 ring-amber-200/70"
                        >
                          <div className="flex items-center gap-1.5">
                            <KindIcon
                              kind={proposal.kind}
                              size={11}
                              className="shrink-0 text-amber-700"
                            />
                            <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-zinc-900">
                              {proposal.title}
                            </span>
                            <span className="shrink-0 text-[10px] text-zinc-400">
                              {KIND_META[proposal.kind].label}
                            </span>
                          </div>
                          <div className="mt-1 space-y-0.5">
                            {proposal.fields.map((field) => (
                              <div key={field.key} className="flex gap-1.5 text-[10.5px]">
                                <span className="w-14 shrink-0 truncate text-zinc-400">
                                  {field.label}
                                </span>
                                <span className="min-w-0 flex-1 truncate text-zinc-600">
                                  {field.secret ? mask() : field.value}
                                </span>
                              </div>
                            ))}
                          </div>
                          <div className="mt-1.5 flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => void acceptProposal(proposal.id)}
                              disabled={busy}
                              className="flex h-7 flex-1 items-center justify-center gap-1 rounded-md bg-zinc-900 text-[11px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                            >
                              <CheckIcon size={11} />
                              确认保存
                            </button>
                            <button
                              type="button"
                              onClick={() => void rejectProposal(proposal.id)}
                              disabled={busy}
                              className="h-7 rounded-md border border-black/10 bg-white px-2 text-[11px] text-zinc-600 transition hover:bg-black/[0.04] disabled:opacity-40"
                            >
                              忽略
                            </button>
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-1.5">
                {filtered.length === 0 ? (
                  <p className="px-3 py-8 text-center text-[11.5px] leading-5 text-zinc-500">
                    {items.length === 0
                      ? "还没有条目。点「新增」保存登录信息、联系人或密钥。"
                      : "没有匹配的条目，换个关键词试试。"}
                  </p>
                ) : null}
                {filtered.map((item) => {
                  const active = item.id === selectedId;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => {
                        if (item.id !== selectedId && hasDraftChanges()) {
                          if (!window.confirm("当前表单有未保存的修改，放弃并切换？")) return;
                        }
                        setSelectedId(item.id);
                        setMode("read");
                        setMobilePane("detail");
                        setRevealed({});
                      }}
                      className={
                        "block w-full rounded-xl px-2.5 py-2 text-left transition " +
                        (active ? "bg-white shadow-sm ring-1 ring-black/[0.06]" : "hover:bg-black/[0.035]")
                      }
                    >
                      <div className="flex items-center gap-1.5">
                        <KindIcon
                          kind={item.kind}
                          size={11}
                          className="shrink-0 text-zinc-400"
                        />
                        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-zinc-900">
                          {item.title}
                        </span>
                        {item.createdBy === "bot" ? (
                          <span className="shrink-0 rounded bg-black/[0.05] px-1 py-px text-[9px] text-zinc-500">
                            Bot
                          </span>
                        ) : null}
                      </div>
                      <div className="mt-1 flex items-center gap-1.5">
                        <span
                          className={
                            "rounded-full px-1.5 py-px text-[10px] " + KIND_META[item.kind].chip
                          }
                        >
                          {KIND_META[item.kind].label}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-[10px] text-zinc-500">
                          {item.fields
                            .filter((field) => !field.secret && field.value)
                            .map((field) => field.value)
                            .join(" · ") || (item.tags ?? []).join(" / ") || "已加密"}
                        </span>
                      </div>
                    </button>
                  );
                })}
              </div>
            </aside>

            <section
              className={
                "min-h-0 flex-col overflow-hidden rounded-xl border border-black/[0.07] bg-white " +
                (mobilePane === "list" ? "hidden lg:flex" : "flex")
              }
            >
              {mode === "new" || mode === "edit" ? (
                <>
                  <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-black/[0.06] px-3 py-2">
                    <button
                      type="button"
                      onClick={cancelForm}
                      aria-label="返回条目"
                      className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.04] lg:hidden"
                    >
                      <ChevronDownIcon size={13} className="rotate-90" />
                    </button>
                    <span className="text-[12.5px] font-medium text-zinc-900">
                      {mode === "new" ? "新增条目" : "编辑条目"}
                    </span>
                    {selected ? (
                      <span className="rounded-full bg-black/[0.04] px-2 py-0.5 font-mono text-[10px] text-zinc-500">
                        {selected.id}
                      </span>
                    ) : null}
                    <div className="ml-auto flex items-center gap-1">
                      <button
                        type="button"
                        onClick={cancelForm}
                        className="h-7 rounded-lg px-2 text-[11px] text-zinc-500 transition hover:bg-black/[0.04] hover:text-zinc-800"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        onClick={() => void save()}
                        disabled={busy || !fTitle.trim()}
                        className="h-7 rounded-lg bg-zinc-900 px-2.5 text-[11px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                      >
                        {busy ? "保存中…" : mode === "new" ? "创建" : "保存"}
                      </button>
                    </div>
                  </div>

                  <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
                    <div className="mx-auto w-full max-w-[680px] space-y-4 px-4 py-4 sm:px-6">
                      {formError ? (
                        <div className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-2.5 py-2 text-[11.5px] leading-5 text-rose-700">
                          {formError}
                        </div>
                      ) : null}
                      <div className="grid gap-2.5 sm:grid-cols-2">
                        <label className="block sm:col-span-2">
                          <span className="text-[11px] text-zinc-500">标题</span>
                          <input
                            value={fTitle}
                            maxLength={200}
                            onChange={(event) => setFTitle(event.target.value)}
                            placeholder={
                              fKind === "login"
                                ? "例如 GitHub 登录"
                                : fKind === "contact"
                                  ? "例如 张三 联系方式"
                                  : "一句话说明这条内容"
                            }
                            className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] px-2.5 text-[12.5px] focus:outline-none"
                          />
                        </label>
                        <label className="block">
                          <span className="text-[11px] text-zinc-500">类型</span>
                          <select
                            value={fKind}
                            onChange={(event) => changeKind(event.target.value as VaultKind)}
                            disabled={mode === "edit"}
                            className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12.5px] focus:outline-none disabled:bg-black/[0.02]"
                          >
                            {KINDS.map((kind) => (
                              <option key={kind} value={kind}>
                                {KIND_META[kind].label} — {KIND_META[kind].hint}
                              </option>
                            ))}
                          </select>
                        </label>
                        <label className="block">
                          <span className="text-[11px] text-zinc-500">标签（逗号分隔）</span>
                          <input
                            value={fTags}
                            onChange={(event) => setFTags(event.target.value)}
                            placeholder="work, personal"
                            className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] px-2.5 text-[12.5px] focus:outline-none"
                          />
                        </label>
                      </div>

                      <div>
                        <div className="mb-1.5 flex items-center justify-between">
                          <span className="text-[11px] text-zinc-500">字段</span>
                          <button
                            type="button"
                            onClick={addDraft}
                            className="flex items-center gap-1 text-[11px] text-zinc-500 transition hover:text-zinc-800"
                          >
                            <PlusIcon size={11} />
                            添加字段
                          </button>
                        </div>
                        <div className="space-y-2">
                          {visibleDrafts.map((draft) => {
                            const index = fFields.indexOf(draft);
                            return (
                              <div
                                key={index}
                                className="rounded-xl border border-black/[0.07] bg-[#fcfcfc] p-2.5"
                              >
                                <div className="flex items-center gap-1.5">
                                  <input
                                    value={draft.label}
                                    maxLength={40}
                                    onChange={(event) =>
                                      setFFields((prev) =>
                                        prev.map((field, position) =>
                                          position === index
                                            ? { ...field, label: event.target.value }
                                            : field,
                                        ),
                                      )
                                    }
                                    placeholder="字段名，如 用户名"
                                    className="h-8 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] focus:outline-none"
                                  />
                                  <label className="flex shrink-0 items-center gap-1 text-[10.5px] text-zinc-500">
                                    <input
                                      type="checkbox"
                                      checked={draft.secret}
                                      onChange={(event) =>
                                        setFFields((prev) =>
                                          prev.map((field, position) =>
                                            position === index
                                              ? { ...field, secret: event.target.checked }
                                              : field,
                                          ),
                                        )
                                      }
                                    />
                                    加密
                                  </label>
                                  <button
                                    type="button"
                                    onClick={() => removeDraft(index)}
                                    aria-label="删除字段"
                                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-400 transition hover:bg-rose-500/10 hover:text-rose-600"
                                  >
                                    <TrashIcon size={11} />
                                  </button>
                                </div>
                                <input
                                  value={draft.value}
                                  onChange={(event) =>
                                    setFFields((prev) =>
                                      prev.map((field, position) =>
                                        position === index
                                          ? { ...field, value: event.target.value }
                                          : field,
                                      ),
                                    )
                                  }
                                  type={draft.secret ? "password" : "text"}
                                  autoComplete={draft.secret ? "new-password" : "off"}
                                  placeholder={
                                    draft.existing && draft.secret
                                      ? "已保存 · 留空表示不修改"
                                      : "填写内容"
                                  }
                                  className="mt-1.5 h-8 w-full rounded-lg border border-black/[0.08] bg-white px-2 font-mono text-[12px] focus:outline-none"
                                />
                              </div>
                            );
                          })}
                          {visibleDrafts.length === 0 ? (
                            <p className="rounded-lg bg-black/[0.03] px-3 py-4 text-center text-[11px] text-zinc-500">
                              至少添加一个字段
                            </p>
                          ) : null}
                        </div>
                      </div>

                      <label className="block">
                        <span className="text-[11px] text-zinc-500">
                          可用目标域（可选，逗号分隔）
                        </span>
                        <input
                          value={fHosts}
                          onChange={(event) => setFHosts(event.target.value)}
                          placeholder="github.com, *.example.com"
                          className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] px-2.5 font-mono text-[12px] focus:outline-none"
                        />
                        <span className="mt-1 block text-[10.5px] leading-4 text-zinc-400">
                          设置后只有命中这些域名的 http/browser 请求能用它；bash 与 MCP 将无法取用。
                        </span>
                      </label>
                      <p className="text-[10.5px] leading-4 text-zinc-400">
                        「加密」字段以 AES-256-GCM 落盘，Bot 只能拿到 vault:// 引用；保存与取用都会写审计。
                      </p>
                    </div>
                  </div>
                </>
              ) : selected ? (
                <>
                  <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-black/[0.06] px-3 py-2">
                    <button
                      type="button"
                      onClick={() => setMobilePane("list")}
                      aria-label="返回条目"
                      className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.04] lg:hidden"
                    >
                      <ChevronDownIcon size={13} className="rotate-90" />
                    </button>
                    <span
                      className={
                        "flex items-center gap-1 rounded-full px-1.5 py-px text-[10px] " +
                        KIND_META[selected.kind].chip
                      }
                    >
                      <KindIcon kind={selected.kind} size={9} />
                      {KIND_META[selected.kind].label}
                    </span>
                    {selected.tags?.map((tag) => (
                      <span
                        key={tag}
                        className="rounded-md bg-black/[0.04] px-1.5 py-0.5 text-[10.5px] text-zinc-600"
                      >
                        # {tag}
                      </span>
                    ))}
                    <div className="ml-auto flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => void copy("ref", selected.ref)}
                        className="h-7 rounded-lg border border-black/10 px-2 text-[11px] text-zinc-700 transition hover:bg-black/[0.04]"
                      >
                        {copied === "ref" ? "已复制" : "复制引用"}
                      </button>
                      <button
                        type="button"
                        onClick={startEdit}
                        className="h-7 rounded-lg border border-black/10 px-2 text-[11px] text-zinc-700 transition hover:bg-black/[0.04]"
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        onClick={() => void remove()}
                        disabled={busy}
                        className="h-7 rounded-lg border border-black/10 px-2 text-[11px] text-rose-600 transition hover:bg-rose-500/10 disabled:opacity-40"
                      >
                        删除
                      </button>
                    </div>
                  </div>

                  <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
                    <article className="mx-auto w-full max-w-[680px] px-4 py-5 sm:px-6">
                      <h2 className="text-[20px] font-semibold tracking-tight text-zinc-900">
                        {selected.title}
                      </h2>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px] text-zinc-500">
                        <code className="font-mono">{selected.id}</code>
                        <span>·</span>
                        <span>{formatFull(selected.updatedAt)} 更新</span>
                        <span>·</span>
                        <span>{selected.createdBy === "bot" ? "Bot 创建" : "我创建"}</span>
                      </div>

                      <div className="mt-4 space-y-1.5">
                        {selected.fields.map((field) => {
                          const cacheKey = revealKey(selected.id, field.key);
                          const revealedValue = revealed[cacheKey];
                          const shown =
                            field.secret && revealedValue === undefined
                              ? mask()
                              : (revealedValue ?? field.value ?? "");
                          return (
                            <div
                              key={field.key}
                              className="flex items-start gap-2 rounded-xl bg-black/[0.025] px-3 py-2"
                            >
                              <div className="min-w-0 flex-1">
                                <div className="flex items-center gap-1 text-[10.5px] text-zinc-400">
                                  {field.secret ? <LockIcon size={9} /> : null}
                                  {field.label}
                                </div>
                                <div className="mt-0.5 break-all font-mono text-[12.5px] text-zinc-800">
                                  {shown || "—"}
                                </div>
                              </div>
                              {field.secret ? (
                                <button
                                  type="button"
                                  onClick={() => void toggleReveal(selected, field)}
                                  disabled={busy}
                                  aria-label={revealedValue === undefined ? "显示" : "隐藏"}
                                  title={revealedValue === undefined ? "显示明文" : "隐藏"}
                                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-400 transition hover:bg-black/[0.05] hover:text-zinc-700 disabled:opacity-40"
                                >
                                  {revealedValue === undefined ? (
                                    <EyeIcon size={13} />
                                  ) : (
                                    <EyeOffIcon size={13} />
                                  )}
                                </button>
                              ) : null}
                              <button
                                type="button"
                                onClick={() => void copyField(selected, field)}
                                aria-label={"复制" + field.label}
                                className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-zinc-400 transition hover:bg-black/[0.05] hover:text-zinc-700"
                              >
                                {copied === cacheKey ? (
                                  <CheckIcon size={13} />
                                ) : (
                                  <CopyIcon size={13} />
                                )}
                              </button>
                            </div>
                          );
                        })}
                      </div>

                      {selected.allowedHosts?.length ? (
                        <div className="mt-4 flex flex-wrap items-center gap-1.5 border-t border-black/[0.06] pt-3">
                          <span className="text-[10.5px] text-zinc-400">可用目标域</span>
                          {selected.allowedHosts.map((host) => (
                            <code
                              key={host}
                              className="rounded bg-black/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-zinc-600"
                            >
                              {host}
                            </code>
                          ))}
                        </div>
                      ) : null}

                      <div className="mt-4 rounded-xl border border-black/[0.06] bg-black/[0.02] px-3 py-2.5">
                        <div className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-700">
                          <SparkleIcon size={11} className="text-zinc-500" />
                          在对话里怎么用
                        </div>
                        <p className="mt-1 text-[10.5px] leading-4 text-zinc-500">
                          直接说「用保管库里的『{selected.title}』登录」，Bot 会先用 vault_list 找到字段引用，
                          再用 http_request 注入 header/body/query；它看不到明文，也不会把密码写进记忆。
                        </p>
                      </div>
                    </article>
                  </div>
                </>
              ) : (
                <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-10 text-center">
                  <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-black/[0.04] text-zinc-400">
                    <LockIcon size={20} />
                  </span>
                  <p className="mt-3 text-[14px] font-medium text-zinc-700">选择一个条目</p>
                  <p className="mt-1 max-w-sm text-[11.5px] leading-5 text-zinc-500">
                    登录信息、联系方式与密钥都放这里。敏感字段默认打码，点眼睛才解密；Bot 只能引用，不会拿到明文。
                  </p>
                  <div className="mt-4 flex flex-wrap justify-center gap-1.5">
                    {KINDS.map((kind) => (
                      <button
                        key={kind}
                        type="button"
                        onClick={() => startNew(kind)}
                        className="flex items-center gap-1 rounded-full border border-black/10 px-2.5 py-1 text-[11px] text-zinc-600 transition hover:bg-black/[0.04]"
                      >
                        <PlusIcon size={10} />
                        {KIND_META[kind].label}
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </section>
          </div>
        </div>
      </div>
    </div>
  );
}
