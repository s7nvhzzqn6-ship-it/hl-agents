import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowLeft, Check, Inbox, LogIn, WifiOff, X } from "lucide-react";
import type { SharedRoomInviteView } from "@hl/contracts";
import { gatewayApi, useGatewayEvent } from "../../core/index.ts";
import { Avatar, Badge, Button, EmptyState, ErrorState, IconButton, LoadingState } from "../../ui/kit/index.ts";
import { toast } from "../../ui/overlays/index.ts";
import {
  classifyGatewayError,
  errorMessage,
  expiryLabel,
  type GatewayStatus,
} from "./utils.ts";
import { ResizeHandle, resizablePaneClass, useResizablePane } from "./resizable.tsx";

function inviteKindLabel(kind: SharedRoomInviteView["kind"]): string {
  return kind === "bot_request"
    ? "Bot 请求"
    : kind === "owner_transfer"
      ? "群主转交"
      : "群聊邀请";
}

function inviteKindTone(kind: SharedRoomInviteView["kind"]): "warning" | "info" | "neutral" {
  return kind === "owner_transfer" ? "warning" : kind === "bot_request" ? "info" : "neutral";
}

function inviteDescription(invite: SharedRoomInviteView): string {
  return invite.kind === "bot_request"
    ? `${invite.inviterName} 请你邀请自己的 Bot 加入群聊`
    : invite.kind === "owner_transfer"
      ? `${invite.inviterName} 想把「${invite.roomName}」的群主转交给你`
      : `${invite.inviterName} 邀请你加入群聊${invite.askBot ? "，并希望你能带一个 Bot" : ""}`;
}

function inviteAcceptLabel(invite: SharedRoomInviteView): string {
  return invite.kind === "bot_request"
    ? "去邀请我的 Bot"
    : invite.kind === "owner_transfer"
      ? "接受转交"
      : "接受邀请";
}

function outgoingDescription(invite: SharedRoomInviteView): string {
  return invite.kind === "bot_request"
    ? `请 ${invite.targetName ?? "成员"} 邀请 TA 的 Bot · 「${invite.roomName}」`
    : invite.kind === "owner_transfer"
      ? `转交「${invite.roomName}」群主给 ${invite.targetName ?? "成员"}`
      : `邀请 ${invite.targetName ?? "好友"} 加入「${invite.roomName}」`;
}

export function InvitesTab({
  refreshNonce,
  onPendingChange,
}: {
  refreshNonce: number;
  onPendingChange?: (count: number) => void;
}) {
  const navigate = useNavigate();
  const [status, setStatus] = useState<GatewayStatus>("loading");
  const [incoming, setIncoming] = useState<SharedRoomInviteView[]>([]);
  const [outgoing, setOutgoing] = useState<SharedRoomInviteView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [selected, setSelected] = useState<{
    kind: "incoming" | "outgoing";
    id: string;
  } | null>(null);
  const { containerRef, paneStyle, handleProps, dragging } = useResizablePane({
    storageKey: "hl.connections.invitesListWidth",
    defaultWidth: 360,
    minWidth: 280,
    maxWidth: 520,
    minDetailWidth: 360,
  });

  const load = useCallback(async () => {
    try {
      const result = await gatewayApi.sharedRoomInvites();
      setIncoming(Array.isArray(result.incoming) ? result.incoming : []);
      setOutgoing(Array.isArray(result.outgoing) ? result.outgoing : []);
      setStatus("ready");
      setError(null);
      setStatusMessage(null);
    } catch (caught) {
      const failure = classifyGatewayError(caught);
      if (failure) {
        setIncoming([]);
        setOutgoing([]);
        setStatus(failure.kind);
        setStatusMessage(failure.message);
        setError(null);
        return;
      }
      setError(errorMessage(caught, "无法读取共享群聊邀请"));
      setStatus((current) => (current === "ready" ? current : "error"));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load, refreshNonce]);

  useEffect(() => {
    const timer = window.setInterval(() => {
      void load();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [load]);

  useGatewayEvent("room.invite", () => {
    void load();
  });
  useGatewayEvent("room.changed", () => {
    void load();
  });

  useEffect(() => {
    onPendingChange?.(incoming.length);
  }, [incoming.length, onPendingChange]);

  const accept = async (invite: SharedRoomInviteView): Promise<void> => {
    if (busyKey) return;
    setBusyKey(`accept:${invite.id}`);
    try {
      const result = await gatewayApi.acceptSharedRoomInvite(invite.id);
      toast.success(
        invite.kind === "bot_request"
          ? "已接受请求，请邀请你的 Bot 入群"
          : invite.kind === "owner_transfer"
            ? "已接受群主转交"
            : "已加入共享群聊",
      );
      const roomId = result.room?.id ?? invite.roomId;
      void navigate(`/rooms/shared/${encodeURIComponent(roomId)}`);
    } catch (caught) {
      if (classifyGatewayError(caught)) await load();
      else toast.error(errorMessage(caught, "接受邀请失败"));
    } finally {
      setBusyKey(null);
    }
  };

  const decline = async (invite: SharedRoomInviteView): Promise<void> => {
    if (busyKey) return;
    setBusyKey(`decline:${invite.id}`);
    try {
      await gatewayApi.declineSharedRoomInvite(invite.id);
      toast.success("已拒绝邀请");
      await load();
    } catch (caught) {
      if (classifyGatewayError(caught)) await load();
      else toast.error(errorMessage(caught, "拒绝邀请失败"));
    } finally {
      setBusyKey(null);
    }
  };

  const revoke = async (invite: SharedRoomInviteView): Promise<void> => {
    if (busyKey) return;
    setBusyKey(`revoke:${invite.id}`);
    try {
      await gatewayApi.revokeSharedRoomInvite(invite.id);
      toast.success("已撤回邀请");
      await load();
    } catch (caught) {
      if (classifyGatewayError(caught)) await load();
      else toast.error(errorMessage(caught, "撤回邀请失败"));
    } finally {
      setBusyKey(null);
    }
  };

  const selectedInvite = useMemo(() => {
    if (!selected) return null;
    const source = selected.kind === "incoming" ? incoming : outgoing;
    return source.find((invite) => invite.id === selected.id) ?? null;
  }, [incoming, outgoing, selected]);

  if (status === "loading") {
    return <LoadingState label="正在读取群聊邀请…" className="flex-1" />;
  }
  if (status === "unconfigured" || status === "signed-out") {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <EmptyState
          icon={status === "unconfigured" ? <WifiOff size={20} /> : <LogIn size={20} />}
          title={status === "unconfigured" ? "尚未连接 Gateway" : "需要登录 Gateway 账号"}
          description={
            status === "unconfigured"
              ? statusMessage ?? "配置并登录 Gateway 后即可接收共享群聊邀请。"
              : "登录 Gateway 账号后即可查看和接受共享群聊邀请。"
          }
        />
      </div>
    );
  }
  if (status === "error") {
    return (
      <div className="flex flex-1 items-center justify-center p-4">
        <ErrorState
          title="读取邀请失败"
          message={error ?? "请稍后重试"}
          onRetry={() => void load()}
        />
      </div>
    );
  }

  const selectedKind = selectedInvite ? selected?.kind ?? null : null;

  return (
    <div
      ref={containerRef}
      style={paneStyle}
      className="flex min-h-0 flex-1 overflow-hidden max-md:flex-col"
    >
      <aside
        className={`${resizablePaneClass("flex min-h-0 min-w-0 shrink-0 flex-col bg-[var(--surface-1)]")} ${
          selected ? "max-md:hidden" : ""
        }`}
      >
        <div className="flex shrink-0 items-center gap-2 border-b border-[var(--hairline)] px-3 py-2.5">
          <div className="min-w-0 flex-1">
            <div className="truncate text-[13px] font-semibold text-[var(--text-1)]">
              邀请中心
            </div>
            <div className="truncate text-[11px] text-[var(--text-3)]">
              只有好友可以邀请你加入共享群聊
            </div>
          </div>
          <Badge tone={incoming.length > 0 ? "brand" : "neutral"}>{incoming.length}</Badge>
        </div>

        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
          {error ? (
            <div className="mx-3 mt-3 rounded-xl border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[11.5px] text-[var(--danger)]">
              {error}
            </div>
          ) : null}

          <section>
            <div className="sticky top-0 z-10 flex items-center justify-between border-b border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-1.5 text-[11px] font-medium text-[var(--text-3)]">
              <span>收到的邀请</span>
              <span className="tabular-nums">{incoming.length}</span>
            </div>
            {incoming.length === 0 ? (
              <div className="flex flex-col items-center gap-2 px-4 py-8 text-center">
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--text-3)]">
                  <Check size={18} />
                </div>
                <div className="text-[12.5px] font-medium text-[var(--text-1)]">暂无新的群聊邀请</div>
                <p className="text-[11.5px] leading-5 text-[var(--text-3)]">
                  收到新的共享群聊邀请时会显示在这里。
                </p>
              </div>
            ) : (
              <div className="divide-y divide-[var(--hairline)]">
                {incoming.map((invite) => {
                  const active =
                    selected?.kind === "incoming" && selected.id === invite.id;
                  return (
                    <div
                      key={invite.id}
                      className={`relative px-3 py-3 transition ${
                        active
                          ? "bg-[color-mix(in_srgb,var(--accent)_8%,transparent)]"
                          : "hover:bg-[var(--surface-2)]"
                      }`}
                    >
                      {active ? (
                        <span className="absolute left-0 top-1/2 h-6 w-0.5 -translate-y-1/2 rounded-r bg-[var(--accent)]" />
                      ) : null}
                      <button
                        type="button"
                        onClick={() => setSelected({ kind: "incoming", id: invite.id })}
                        className="flex w-full items-start gap-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
                      >
                        <Avatar
                          name={invite.roomName || "群"}
                          seed={invite.roomId}
                          size={38}
                          square
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-[13px] font-medium text-[var(--text-1)]">
                              {invite.roomName}
                            </span>
                            <Badge tone={inviteKindTone(invite.kind)}>
                              {inviteKindLabel(invite.kind)}
                            </Badge>
                          </div>
                          <div className="mt-0.5 break-words text-[11.5px] leading-4 text-[var(--text-2)]">
                            {inviteDescription(invite)}
                          </div>
                          {invite.note ? (
                            <div className="mt-1 break-words rounded-lg bg-[var(--surface-2)] px-2 py-1 text-[11px] leading-4 text-[var(--text-2)]">
                              “{invite.note}”
                            </div>
                          ) : null}
                          <div className="mt-1 text-[10.5px] text-[var(--text-3)]">
                            {expiryLabel(invite.expiresAt)}
                          </div>
                        </div>
                      </button>
                      <div className="mt-2 flex justify-end gap-1.5">
                        <Button
                          variant="ghost"
                          size="xs"
                          loading={busyKey === `decline:${invite.id}`}
                          disabled={busyKey !== null}
                          onClick={() => void decline(invite)}
                        >
                          拒绝
                        </Button>
                        <Button
                          variant="primary"
                          size="xs"
                          loading={busyKey === `accept:${invite.id}`}
                          disabled={busyKey !== null}
                          onClick={() => void accept(invite)}
                        >
                          {inviteAcceptLabel(invite)}
                        </Button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </section>

          <section className="border-t border-[var(--hairline)]">
            <div className="flex items-center justify-between px-3 py-1.5 text-[11px] font-medium text-[var(--text-3)]">
              <span>我发出的待处理邀请</span>
              <span className="tabular-nums">{outgoing.length}</span>
            </div>
            {outgoing.length === 0 ? (
              <div className="px-4 py-4 text-center text-[11.5px] text-[var(--text-3)]">
                没有待处理的邀请
              </div>
            ) : (
              <div className="divide-y divide-[var(--hairline)] border-t border-[var(--hairline)]">
                {outgoing.map((invite) => {
                  const active =
                    selected?.kind === "outgoing" && selected.id === invite.id;
                  return (
                    <div
                      key={invite.id}
                      className={`flex items-center gap-2 px-3 py-2.5 transition ${
                        active
                          ? "bg-[color-mix(in_srgb,var(--accent)_8%,transparent)]"
                          : "hover:bg-[var(--surface-2)]"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={() => setSelected({ kind: "outgoing", id: invite.id })}
                        className="min-w-0 flex-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
                      >
                        <div className="truncate text-[12px] text-[var(--text-1)]">
                          {outgoingDescription(invite)}
                        </div>
                        <div className="text-[10.5px] text-[var(--text-3)]">
                          {invite.askBot ? "附带请带 Bot · " : ""}
                          {expiryLabel(invite.expiresAt)}
                        </div>
                      </button>
                      <Button
                        variant="secondary"
                        size="xs"
                        loading={busyKey === `revoke:${invite.id}`}
                        disabled={busyKey !== null}
                        onClick={() => void revoke(invite)}
                        icon={<X size={11} />}
                      >
                        撤回
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}
          </section>
        </div>
      </aside>

      <ResizeHandle handleProps={handleProps} dragging={dragging} />

      <section
        className={`flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--surface-2)] ${
          !selected ? "max-md:hidden" : ""
        }`}
      >
        {selectedInvite ? (
          <>
            <header className="flex h-14 shrink-0 items-center gap-2 border-b border-[var(--hairline)] bg-[var(--surface-1)] px-3 sm:px-4">
              <IconButton
                label="返回邀请列表"
                size="sm"
                className="md:hidden"
                onClick={() => setSelected(null)}
              >
                <ArrowLeft size={16} />
              </IconButton>
              <Avatar name={selectedInvite.roomName || "群"} seed={selectedInvite.roomId} size={30} square />
              <div className="min-w-0 flex-1">
                <div className="truncate text-[13px] font-semibold text-[var(--text-1)]">
                  {selectedInvite.roomName}
                </div>
                <div className="text-[11px] text-[var(--text-3)]">
                  {selectedKind === "incoming" ? "收到的邀请" : "我发出的邀请"}
                </div>
              </div>
              <Badge tone={inviteKindTone(selectedInvite.kind)}>
                {inviteKindLabel(selectedInvite.kind)}
              </Badge>
            </header>
            <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-3 sm:p-4">
              <div className="mx-auto flex w-full max-w-[620px] flex-col gap-3">
                <div className="rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] p-4 shadow-[var(--shadow-1)]">
                  <div className="text-[13.5px] font-semibold text-[var(--text-1)]">
                    {selectedKind === "incoming"
                      ? inviteDescription(selectedInvite)
                      : outgoingDescription(selectedInvite)}
                  </div>
                  {selectedInvite.note ? (
                    <div className="mt-2 break-words rounded-xl bg-[var(--surface-2)] px-3 py-2 text-[12px] leading-5 text-[var(--text-2)]">
                      “{selectedInvite.note}”
                    </div>
                  ) : null}
                  <div className="mt-3 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-3)]">
                    <span>有效期：{expiryLabel(selectedInvite.expiresAt)}</span>
                    {selectedInvite.askBot ? <span>· 附带请带一个 Bot</span> : null}
                  </div>
                  <div className="mt-4 flex flex-wrap items-center gap-2">
                    {selectedKind === "incoming" ? (
                      <>
                        <Button
                          variant="primary"
                          loading={busyKey === `accept:${selectedInvite.id}`}
                          disabled={busyKey !== null}
                          onClick={() => void accept(selectedInvite)}
                        >
                          {inviteAcceptLabel(selectedInvite)}
                        </Button>
                        <Button
                          variant="secondary"
                          loading={busyKey === `decline:${selectedInvite.id}`}
                          disabled={busyKey !== null}
                          onClick={() => void decline(selectedInvite)}
                        >
                          拒绝
                        </Button>
                      </>
                    ) : (
                      <Button
                        variant="secondary"
                        loading={busyKey === `revoke:${selectedInvite.id}`}
                        disabled={busyKey !== null}
                        onClick={() => void revoke(selectedInvite)}
                      >
                        撤回邀请
                      </Button>
                    )}
                  </div>
                </div>
                <div className="rounded-xl border border-dashed border-[var(--hairline-strong)] px-4 py-3 text-[11.5px] leading-5 text-[var(--text-3)]">
                  接受邀请后你只会看到加入之后的新消息；每个 Bot 只能由主人在自己的主电脑上邀请入群。
                </div>
              </div>
            </div>
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center p-6">
            <EmptyState
              icon={<Inbox size={20} />}
              title="选择一条邀请查看详情"
              description="左侧可快速接受、拒绝或撤回邀请。"
            />
          </div>
        )}
      </section>
    </div>
  );
}
