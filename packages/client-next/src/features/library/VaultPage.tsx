import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  Copy,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import type { VaultFieldView, VaultItemView, VaultKind } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  ConfirmDialog,
  EmptyState,
  ErrorState,
  Input,
  LoadingState,
  toast,
} from "../../ui/index.ts";
import { errorMessage, formatDateTime } from "./shared.tsx";
import {
  KINDS,
  KIND_LABEL,
  KIND_TONE,
  MASK,
  type VaultFormPayload,
} from "./vault/helpers.ts";
import { VaultFormModal } from "./vault/VaultFormModal.tsx";
import { VaultProposals } from "./vault/VaultProposals.tsx";

export function VaultPage() {
  const queryClient = useQueryClient();
  const [queryText, setQueryText] = useState("");
  const [kindFilter, setKindFilter] = useState<VaultKind | "all">("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<Record<string, string>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [formModal, setFormModal] = useState<{
    mode: "new" | "edit";
    kind: VaultKind;
    item?: VaultItemView;
  } | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<VaultItemView | null>(null);

  const vaultQuery = useQuery({
    queryKey: ["vault"],
    queryFn: () => api.vaultList(),
  });

  const proposalsQuery = useQuery({
    queryKey: ["vault-proposals"],
    queryFn: () => api.vaultProposals(),
    retry: false,
  });

  const invalidateVault = () => {
    void queryClient.invalidateQueries({ queryKey: ["vault"] });
    void queryClient.invalidateQueries({ queryKey: ["vault-proposals"] });
    void queryClient.invalidateQueries({ queryKey: ["library-count", "vault"] });
  };

  const saveMutation = useMutation({
    mutationFn: (payload: VaultFormPayload) => {
      if (payload.mode === "edit" && payload.id) {
        return api.vaultUpdate(payload.id, {
          title: payload.title,
          fields: payload.fields,
          removeFields: payload.removeFields,
          tags: payload.tags,
          allowedHosts: payload.allowedHosts,
        });
      }
      return api.vaultCreate({
        kind: payload.kind,
        title: payload.title,
        fields: payload.fields,
        tags: payload.tags,
        allowedHosts: payload.allowedHosts,
      });
    },
    onSuccess: (item, payload) => {
      toast.success(payload.mode === "edit" ? "保管库条目已更新" : "保管库条目已创建");
      setFormModal(null);
      setFormError(null);
      setSelectedId(item.id);
      setRevealed({});
      invalidateVault();
    },
    onError: (error) => {
      const message = errorMessage(error);
      setFormError(message);
      toast.error(message);
    },
  });

  const revealMutation = useMutation({
    mutationFn: ({ itemId, fieldKey }: { itemId: string; fieldKey: string }) =>
      api.vaultReveal(itemId, [fieldKey]),
    onSuccess: (result, variables) => {
      setRevealed((current) => ({
        ...current,
        [`${variables.itemId}:${variables.fieldKey}`]: result.values[variables.fieldKey] ?? "",
      }));
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const removeMutation = useMutation({
    mutationFn: (id: string) => api.vaultRemove(id),
    onSuccess: (_, id) => {
      toast.success("条目已删除");
      setDeleteTarget(null);
      if (selectedId === id) setSelectedId(null);
      setRevealed({});
      invalidateVault();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const acceptProposalMutation = useMutation({
    mutationFn: (id: string) => api.vaultAcceptProposal(id),
    onSuccess: (result) => {
      toast.success("已确认并保存到保管库");
      setSelectedId(result.item.id);
      setRevealed({});
      invalidateVault();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const rejectProposalMutation = useMutation({
    mutationFn: (id: string) => api.vaultRejectProposal(id),
    onSuccess: () => {
      toast.success("已忽略该建议");
      invalidateVault();
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const items = vaultQuery.data?.items ?? [];
  const proposals = proposalsQuery.data?.proposals ?? [];

  const filtered = useMemo(() => {
    const term = queryText.trim().toLowerCase();
    return items.filter((item) => {
      if (kindFilter !== "all" && item.kind !== kindFilter) return false;
      if (!term) return true;
      const visible = item.fields
        .filter((field) => !field.secret)
        .map((field) => field.value ?? "")
        .join(" ");
      return `${item.title} ${(item.tags ?? []).join(" ")} ${visible}`
        .toLowerCase()
        .includes(term);
    });
  }, [items, kindFilter, queryText]);

  const counts = useMemo(() => {
    const byKind: Record<VaultKind, number> = { login: 0, contact: 0, note: 0, secret: 0 };
    for (const item of items) byKind[item.kind] += 1;
    return byKind;
  }, [items]);

  const selected = items.find((item) => item.id === selectedId) ?? null;

  const openCreate = (kind: VaultKind = "login") => {
    setFormError(null);
    setFormModal({ mode: "new", kind });
  };

  const openEdit = (item: VaultItemView) => {
    setFormError(null);
    setFormModal({ mode: "edit", kind: item.kind, item });
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((current) => (current === key ? null : current)), 1500);
    } catch {
      toast.error("复制失败，请手动选中文本");
    }
  };

  const toggleReveal = (item: VaultItemView, field: VaultFieldView) => {
    const key = `${item.id}:${field.key}`;
    if (revealed[key] !== undefined) {
      setRevealed((current) => {
        const next = { ...current };
        delete next[key];
        return next;
      });
      return;
    }
    revealMutation.mutate({ itemId: item.id, fieldKey: field.key });
  };

  const copyField = async (item: VaultItemView, field: VaultFieldView) => {
    const key = `${item.id}:${field.key}`;
    let value = field.secret ? revealed[key] : field.value;
    if (value === undefined) {
      try {
        const result = await api.vaultReveal(item.id, [field.key]);
        value = result.values[field.key] ?? "";
        setRevealed((current) => ({ ...current, [key]: value! }));
      } catch (error) {
        toast.error(errorMessage(error));
        return;
      }
    }
    await copyText(key, value ?? "");
  };

  const selectItem = (id: string) => {
    if (selectedId !== id) {
      setSelectedId(id);
      setRevealed({});
    }
  };

  const header = (
    <PageHeader
      icon={<Lock size={16} />}
      title="保管库"
      subtitle="登录信息、联系人与密钥 · 敏感字段加密存储，默认打码；Bot 只拿到 vault:// 引用"
      actions={
        <>
          <Button
            variant="secondary"
            size="sm"
            onClick={() => void vaultQuery.refetch()}
            loading={vaultQuery.isFetching}
            icon={<RefreshCw size={12} />}
            aria-label="刷新"
            title="刷新"
          >
            <span className="hidden sm:inline">刷新</span>
          </Button>
          <Button
            variant="primary"
            size="sm"
            onClick={() => openCreate(kindFilter === "all" ? "login" : kindFilter)}
            icon={<Plus size={12} />}
            aria-label="新增"
            title="新增"
          >
            <span className="hidden sm:inline">新增</span>
          </Button>
        </>
      }
    />
  );

  return (
    <PageLayout header={header}>
      <div className="mb-3 flex flex-wrap items-center gap-1.5">
        <button
          type="button"
          onClick={() => setKindFilter("all")}
          className={
            "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] " +
            (kindFilter === "all"
              ? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_10%,var(--surface-1))] font-medium text-[var(--text-1)]"
              : "border-[var(--hairline)] text-[var(--text-2)] hover:bg-[var(--surface-2)]")
          }
        >
          全部
          <span className="tabular-nums text-[var(--text-3)]">{items.length}</span>
        </button>
        {KINDS.map((kind) => (
          <button
            key={kind}
            type="button"
            onClick={() => setKindFilter(kind)}
            className={
              "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] " +
              (kindFilter === kind
                ? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_10%,var(--surface-1))] font-medium text-[var(--text-1)]"
                : "border-[var(--hairline)] text-[var(--text-2)] hover:bg-[var(--surface-2)]")
            }
          >
            {KIND_LABEL[kind]}
            <span className="tabular-nums text-[var(--text-3)]">{counts[kind]}</span>
          </button>
        ))}
        <span className="ml-auto text-[11.5px] text-[var(--text-3)]">
          敏感字段需点「显示」才会解密
        </span>
      </div>

      <VaultProposals
        proposals={proposals}
        acceptingId={acceptProposalMutation.isPending ? acceptProposalMutation.variables ?? null : null}
        rejectingId={rejectProposalMutation.isPending ? rejectProposalMutation.variables ?? null : null}
        onAccept={(id) => acceptProposalMutation.mutate(id)}
        onReject={(id) => rejectProposalMutation.mutate(id)}
      />

      {vaultQuery.isLoading && !vaultQuery.data ? (
        <LoadingState label="正在加载保管库…" />
      ) : vaultQuery.isError && !vaultQuery.data ? (
        <ErrorState
          title="保管库加载失败"
          message={errorMessage(vaultQuery.error)}
          onRetry={() => void vaultQuery.refetch()}
        />
      ) : (
        <div className="grid gap-3 lg:grid-cols-[minmax(0,320px)_minmax(0,1fr)]">
          <Card className="flex min-h-[420px] flex-col overflow-hidden">
            <CardHeader className="flex-col items-stretch gap-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[13px] font-semibold text-[var(--text-1)]">条目</span>
                <span className="text-[11.5px] text-[var(--text-3)]">
                  {filtered.length} / {items.length}
                </span>
              </div>
              <div className="relative">
                <Search
                  size={12}
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
                />
                <Input
                  value={queryText}
                  onChange={(event) => setQueryText(event.target.value)}
                  placeholder="搜标题、标签、用户名…"
                  aria-label="搜索保管库"
                  className="h-8 pl-7 pr-7 text-[12px]"
                />
                {queryText ? (
                  <button
                    type="button"
                    onClick={() => setQueryText("")}
                    aria-label="清除搜索"
                    className="absolute right-2 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-[var(--text-3)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
                  >
                    <X size={11} />
                  </button>
                ) : null}
              </div>
            </CardHeader>
            <CardContent className="thin-scroll max-h-[65vh] flex-1 space-y-1 overflow-y-auto p-2">
              {filtered.length === 0 ? (
                <p className="px-2 py-8 text-center text-[12px] leading-5 text-[var(--text-3)]">
                  {items.length === 0
                    ? "还没有条目。点「新增」保存登录信息、联系人或密钥。"
                    : "没有匹配的条目，换个关键词或类型试试。"}
                </p>
              ) : (
                filtered.map((item) => {
                  const active = item.id === selectedId;
                  const visibleText = item.fields
                    .filter((field) => !field.secret && field.value)
                    .map((field) => field.value)
                    .join(" · ");
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => selectItem(item.id)}
                      className={
                        "block w-full rounded-xl border px-2.5 py-2 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] " +
                        (active
                          ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_7%,var(--surface-1))]"
                          : "border-transparent hover:bg-[var(--surface-2)]")
                      }
                    >
                      <div className="flex items-center gap-1.5">
                        <KeyRound size={12} className="shrink-0 text-[var(--text-3)]" />
                        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-[var(--text-1)]">
                          {item.title}
                        </span>
                        {item.createdBy === "bot" ? <Badge tone="outline">Bot</Badge> : null}
                      </div>
                      <div className="mt-1 flex items-center gap-1.5">
                        <Badge tone={KIND_TONE[item.kind]}>{KIND_LABEL[item.kind]}</Badge>
                        <span className="min-w-0 flex-1 truncate text-[10.5px] text-[var(--text-3)]">
                          {visibleText || (item.tags ?? []).join(" / ") || "已加密"}
                        </span>
                      </div>
                    </button>
                  );
                })
              )}
            </CardContent>
          </Card>

          <Card className="min-h-[420px] overflow-hidden">
            {!selected ? (
              <div className="flex min-h-[420px] items-center justify-center p-6">
                <EmptyState
                  icon={<Lock size={18} />}
                  title="选择一个条目"
                  description="登录信息、联系方式与密钥都放这里。敏感字段默认打码，点眼睛才解密；Bot 只能引用，不会拿到明文。"
                  action={
                    <div className="flex flex-wrap justify-center gap-1.5">
                      {KINDS.map((kind) => (
                        <Button
                          key={kind}
                          variant="secondary"
                          size="xs"
                          onClick={() => openCreate(kind)}
                          icon={<Plus size={10} />}
                        >
                          {KIND_LABEL[kind]}
                        </Button>
                      ))}
                    </div>
                  }
                />
              </div>
            ) : (
              <div className="flex h-full flex-col">
                <div className="flex flex-wrap items-start gap-2 border-b border-[var(--hairline)] px-4 py-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h2 className="break-words text-[15px] font-semibold text-[var(--text-1)]">
                        {selected.title}
                      </h2>
                      <Badge tone={KIND_TONE[selected.kind]}>{KIND_LABEL[selected.kind]}</Badge>
                      {selected.tags?.map((tag) => (
                        <span
                          key={tag}
                          className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 text-[10.5px] text-[var(--text-2)]"
                        >
                          #{tag}
                        </span>
                      ))}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-[var(--text-3)]">
                      <code className="break-all font-mono">{selected.id}</code>
                      <span>·</span>
                      <span>更新于 {formatDateTime(selected.updatedAt)}</span>
                      <span>·</span>
                      <span>{selected.createdBy === "bot" ? "Bot 创建" : "我创建"}</span>
                    </div>
                  </div>
                  <div className="flex w-full flex-wrap items-center gap-1.5 sm:w-auto sm:shrink-0">
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => openEdit(selected)}
                      icon={<Pencil size={12} />}
                    >
                      编辑
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => void copyText("ref", selected.ref)}
                      icon={copiedKey === "ref" ? <Check size={12} /> : <Copy size={12} />}
                    >
                      {copiedKey === "ref" ? "已复制" : "复制引用"}
                    </Button>
                    <Button
                      variant="danger-ghost"
                      size="sm"
                      onClick={() => setDeleteTarget(selected)}
                      icon={<Trash2 size={12} />}
                    >
                      删除
                    </Button>
                  </div>
                </div>

                <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-4 py-4">
                  <div className="space-y-1.5">
                    {selected.fields.map((field) => {
                      const key = `${selected.id}:${field.key}`;
                      const revealedValue = revealed[key];
                      const shown =
                        field.secret && revealedValue === undefined
                          ? MASK
                          : (revealedValue ?? field.value ?? "");
                      const pending =
                        revealMutation.isPending &&
                        revealMutation.variables?.itemId === selected.id &&
                        revealMutation.variables?.fieldKey === field.key;
                      return (
                        <div
                          key={field.key}
                          className="flex items-start gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2"
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1 text-[11.5px] text-[var(--text-3)]">
                              {field.secret ? <Lock size={10} /> : null}
                              {field.label}
                            </div>
                            <div className="mt-0.5 break-all font-mono text-[12.5px] text-[var(--text-1)]">
                              {shown || "—"}
                            </div>
                          </div>
                          {field.secret ? (
                            <Button
                              variant="ghost"
                              size="xs"
                              onClick={() => toggleReveal(selected, field)}
                              disabled={pending}
                              icon={
                                revealedValue === undefined ? <Eye size={12} /> : <EyeOff size={12} />
                              }
                            >
                              {revealedValue === undefined ? "显示" : "隐藏"}
                            </Button>
                          ) : null}
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() => void copyField(selected, field)}
                            icon={copiedKey === key ? <Check size={12} /> : <Copy size={12} />}
                          >
                            {copiedKey === key ? "已复制" : "复制"}
                          </Button>
                        </div>
                      );
                    })}
                  </div>

                  {selected.allowedHosts && selected.allowedHosts.length > 0 ? (
                    <div className="mt-4 flex flex-wrap items-center gap-1.5 border-t border-[var(--hairline)] pt-3">
                      <span className="text-[11.5px] text-[var(--text-3)]">可用目标域</span>
                      {selected.allowedHosts.map((host) => (
                        <code
                          key={host}
                          className="rounded bg-[var(--surface-2)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-2)]"
                        >
                          {host}
                        </code>
                      ))}
                    </div>
                  ) : null}

                  <div className="mt-4 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5">
                    <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-1)]">
                      <Sparkles size={11} className="text-[var(--text-3)]" />
                      在对话里怎么用
                    </div>
                    <p className="mt-1 text-[11.5px] leading-5 text-[var(--text-3)]">
                      直接说「用保管库里的『{selected.title}』登录」，Bot 会先用 vault_list
                      找到字段引用，再通过工具注入请求；它看不到明文，也不会把密码写进记忆。
                    </p>
                  </div>
                </div>
              </div>
            )}
          </Card>
        </div>
      )}

      <VaultFormModal
        open={formModal !== null}
        mode={formModal?.mode ?? "new"}
        item={formModal?.item}
        initialKind={formModal?.kind ?? "login"}
        busy={saveMutation.isPending}
        error={formError}
        onClose={() => {
          if (!saveMutation.isPending) {
            setFormModal(null);
            setFormError(null);
          }
        }}
        onSubmit={(payload) => saveMutation.mutate(payload)}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !removeMutation.isPending) setDeleteTarget(null);
        }}
        title="删除保管库条目？"
        description={
          deleteTarget
            ? `「${deleteTarget.title}」及其加密字段会被删除，引用该条目的站点账号和 Bot 将无法再使用它。`
            : undefined
        }
        confirmLabel="删除"
        destructive
        busy={removeMutation.isPending}
        onConfirm={() => {
          if (deleteTarget) removeMutation.mutate(deleteTarget.id);
        }}
      />
    </PageLayout>
  );
}
