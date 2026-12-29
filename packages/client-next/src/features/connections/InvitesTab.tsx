import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Check, LogIn, WifiOff, X } from "lucide-react";
import type { SharedRoomInviteView } from "@hl/contracts";
import { gatewayApi, useGatewayEvent } from "../../core/index.ts";
import {
  Avatar,
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  LoadingState,
} from "../../ui/kit/index.ts";
import { toast } from "../../ui/overlays/index.ts";
import {
  classifyGatewayError,
  errorMessage,
  expiryLabel,
  type GatewayStatus,
} from "./utils.ts";

export function InvitesTab({ refreshNonce }: { refreshNonce: number }) {
  const navigate = useNavigate();
  const [status, setStatus] = useState<GatewayStatus>("loading");
  const [incoming, setIncoming] = useState<SharedRoomInviteView[]>([]);
  const [outgoing, setOutgoing] = useState<SharedRoomInviteView[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);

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
      navigate(`/rooms/shared/${encodeURIComponent(roomId)}`);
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

  if (status === "loading") {
    return <LoadingState label="正在读取群聊邀请…" />;
  }
  if (status === "unconfigured" || status === "signed-out") {
    return (
      <EmptyState
        icon={status === "unconfigured" ? <WifiOff size={20} /> : <LogIn size={20} />}
        title={status === "unconfigured" ? "尚未连接 Gateway" : "需要登录 Gateway 账号"}
        description={
          status === "unconfigured"
            ? statusMessage ?? "配置并登录 Gateway 后即可接收共享群聊邀请。"
            : "登录 Gateway 账号后即可查看和接受共享群聊邀请。"
        }
      />
    );
  }
  if (status === "error") {
    return (
      <ErrorState
        title="读取邀请失败"
        message={error ?? "请稍后重试"}
        onRetry={() => void load()}
      />
    );
  }

  return (
    <div className="space-y-4">
      <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5 text-[12px] leading-5 text-[var(--text-2)]">
        只有好友可以邀请你加入共享群聊。接受邀请后你只会看到加入之后的新消息；每个 Bot
        只能由主人在自己的主电脑上邀请入群。
      </div>
      {error ? (
        <div className="rounded-xl border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]">
          {error}
        </div>
      ) : null}

      <Card>
        <CardHeader>
          <div>
            <CardTitle>收到的邀请</CardTitle>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
              接受后即可进入对应共享群聊
            </p>
          </div>
          <Badge tone={incoming.length > 0 ? "brand" : "neutral"}>{incoming.length}</Badge>
        </CardHeader>
        <CardContent className="space-y-2">
          {incoming.length === 0 ? (
            <EmptyState
              icon={<Check size={18} />}
              title="暂无新的群聊邀请"
              description="收到新的共享群聊邀请时会显示在这里。"
            />
          ) : (
            incoming.map((invite) => {
              const kindLabel =
                invite.kind === "bot_request"
                  ? "Bot 请求"
                  : invite.kind === "owner_transfer"
                    ? "群主转交"
                    : "群聊邀请";
              const description =
                invite.kind === "bot_request"
                  ? `${invite.inviterName} 请你邀请自己的 Bot 加入群聊`
                  : invite.kind === "owner_transfer"
                    ? `${invite.inviterName} 想把「${invite.roomName}」的群主转交给你`
                    : `${invite.inviterName} 邀请你加入群聊${invite.askBot ? "，并希望你能带一个 Bot" : ""}`;
              const acceptLabel =
                invite.kind === "bot_request"
                  ? "去邀请我的 Bot"
                  : invite.kind === "owner_transfer"
                    ? "接受转交"
                    : "接受邀请";
              return (
                <div
                  key={invite.id}
                  className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-3"
                >
                  <div className="flex items-start gap-2.5">
                    <Avatar
                      name={invite.roomName || "群"}
                      seed={invite.roomId}
                      size={36}
                      square
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium text-[var(--text-1)]">
                          {invite.roomName}
                        </span>
                        <Badge
                          tone={
                            invite.kind === "owner_transfer"
                              ? "warning"
                              : invite.kind === "bot_request"
                                ? "info"
                                : "neutral"
                          }
                        >
                          {kindLabel}
                        </Badge>
                      </div>
                      <div className="mt-0.5 break-words text-[11.5px] leading-5 text-[var(--text-2)]">
                        {description}
                      </div>
                      {invite.note ? (
                        <div className="mt-1 break-words rounded-lg bg-[var(--surface-2)] px-2 py-1 text-[11.5px] text-[var(--text-2)]">
                          “{invite.note}”
                        </div>
                      ) : null}
                      <div className="mt-1 text-[10.5px] text-[var(--text-3)]">
                        {expiryLabel(invite.expiresAt)}
                      </div>
                    </div>
                  </div>
                  <div className="mt-2 flex justify-end gap-2">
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
                      {acceptLabel}
                    </Button>
                  </div>
                </div>
              );
            })
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>我发出的待处理邀请</CardTitle>
            <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">
              等待对方处理的共享群聊邀请
            </p>
          </div>
          <Badge tone="neutral">{outgoing.length}</Badge>
        </CardHeader>
        <CardContent className="space-y-2">
          {outgoing.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--hairline-strong)] px-3 py-4 text-center text-[12px] text-[var(--text-3)]">
              没有待处理的邀请
            </div>
          ) : (
            outgoing.map((invite) => (
              <div
                key={invite.id}
                className="flex items-center gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-2"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12.5px] text-[var(--text-1)]">
                    {invite.kind === "bot_request"
                      ? `请 ${invite.targetName ?? "成员"} 邀请 TA 的 Bot · 「${invite.roomName}」`
                      : invite.kind === "owner_transfer"
                        ? `转交「${invite.roomName}」群主给 ${invite.targetName ?? "成员"}`
                        : `邀请 ${invite.targetName ?? "好友"} 加入「${invite.roomName}」`}
                  </div>
                  <div className="text-[10.5px] text-[var(--text-3)]">
                    {invite.askBot ? "附带请带 Bot · " : ""}
                    {expiryLabel(invite.expiresAt)}
                  </div>
                </div>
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
            ))
          )}
        </CardContent>
      </Card>
    </div>
  );
}
