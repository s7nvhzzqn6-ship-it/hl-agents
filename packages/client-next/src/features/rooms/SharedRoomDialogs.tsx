import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  SharedBotCapability,
  SharedBotRespondTo,
  SharedMyBotOption,
  SharedRoomBotMemberView,
  SharedRoomReplyMode,
  SharedRoomUserMemberView,
  SharedRoomView,
} from "@hl/contracts";
import { Plus, Settings, Trash2, UserPlus } from "lucide-react";
import { gatewayApi } from "../../core/index.ts";
import {
  Avatar,
  Badge,
  Button,
  Checkbox,
  FieldLabel,
  Input,
  LoadingState,
  Select,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { errorMessage } from "./util.ts";

type BotMember = SharedRoomBotMemberView;
type UserMember = SharedRoomUserMemberView;

function OnlineDot({ online }: { online: boolean }) {
  return (
    <span
      className={
        "inline-block h-2 w-2 rounded-full ring-2 ring-[var(--surface-1)] " +
        (online ? "bg-emerald-500" : "bg-[var(--text-3)]/50")
      }
      title={online ? "在线" : "离线"}
    />
  );
}

function RoleBadge({ role }: { role: "owner" | "member" }) {
  return role === "owner" ? <Badge tone="warning">群主</Badge> : <Badge tone="neutral">成员</Badge>;
}

export function SharedMembersPanel({
  room,
  onOpenMyBots,
  onOpenSettings,
  onOpenInviteCenter,
  onRequestBot,
  onRemoveBot,
  onRemoveUser,
}: {
  room: SharedRoomView;
  onOpenMyBots: () => void;
  onOpenSettings: () => void;
  onOpenInviteCenter: () => void;
  onRequestBot: (userId: string, name: string) => void;
  onRemoveBot: (botMemberId: string, nickname: string) => void;
  onRemoveUser: (userId: string, nickname: string) => void;
}) {
  const users = room.members.filter((member): member is UserMember => member.kind === "user");
  const bots = room.members.filter((member): member is BotMember => member.kind === "bot");
  const grouped = new Map<string, BotMember[]>();
  for (const bot of bots) {
    const list = grouped.get(bot.ownerUserId) ?? [];
    list.push(bot);
    grouped.set(bot.ownerUserId, list);
  }
  const isRoomOwner = room.myRole === "owner";

  return (
    <div className="w-[min(320px,calc(100vw-2.5rem))] min-w-0">
      <div className="mb-1.5 flex min-w-0 flex-wrap items-center justify-between gap-1 px-1">
        <span className="text-[12px] font-semibold text-[var(--text-1)]">成员 · {room.members.length}</span>
        <div className="flex min-w-0 flex-wrap items-center gap-1">
          <button
            type="button"
            onClick={onOpenMyBots}
            className="rounded-md px-1.5 py-1 text-[11.5px] text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
          >
            我的 Bot
          </button>
          <button
            type="button"
            onClick={onOpenInviteCenter}
            className="rounded-md px-1.5 py-1 text-[11.5px] text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
          >
            邀请中心
          </button>
          {isRoomOwner ? (
            <button
              type="button"
              onClick={onOpenSettings}
              className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] text-[var(--text-2)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
            >
              <Settings size={11} />
              群设置
            </button>
          ) : null}
        </div>
      </div>

      <div className="thin-scroll max-h-[min(62dvh,calc(100dvh-11rem))] overflow-y-auto overflow-x-hidden pr-0.5">
        <div className="px-1 pb-1 pt-1 text-[11px] font-medium text-[var(--text-3)]">用户 · {users.length}</div>
        <div className="space-y-0.5">
          {users.map((user) => {
            const canRequestBot = user.userId !== room.ownerUserId && !user.isMe;
            const canRemove = isRoomOwner && user.userId !== room.ownerUserId && !user.isMe;
            return (
              <div key={user.id} className="flex items-center gap-2 rounded-lg px-1.5 py-1.5 hover:bg-[var(--surface-2)]">
                <span className="relative">
                  <Avatar name={user.nickname} seed={user.userId} size={28} />
                  <span className="absolute -bottom-0.5 -right-0.5">
                    <OnlineDot online={user.online} />
                  </span>
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex min-w-0 items-center gap-1 text-[12.5px] text-[var(--text-1)]">
                    <span className="min-w-0 truncate">{user.nickname}</span>
                    {user.isMe ? <span className="shrink-0 text-[10.5px] text-[var(--text-3)]">（我）</span> : null}
                    <RoleBadge role={user.role} />
                  </div>
                  <div className="text-[10.5px] text-[var(--text-3)]">{user.online ? "在线" : "离线"}</div>
                </div>
                <div className="flex shrink-0 items-center gap-0.5">
                  {canRequestBot ? (
                    <button
                      type="button"
                      onClick={() => onRequestBot(user.userId, user.nickname)}
                      title="请 TA 带一个 Bot 入群"
                      className="inline-flex shrink-0 items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-[var(--text-2)] hover:bg-[var(--surface-3)] hover:text-[var(--text-1)]"
                    >
                      <UserPlus size={11} />
                      请带 Bot
                    </button>
                  ) : null}
                  {canRemove ? (
                    <button
                      type="button"
                      onClick={() => onRemoveUser(user.userId, user.nickname)}
                      title="移出群聊"
                      aria-label={`移出 ${user.nickname}`}
                      className="rounded-md p-1 text-[var(--text-3)] hover:bg-rose-50 hover:text-rose-700"
                    >
                      <Trash2 size={11} />
                    </button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>

        <div className="mt-2 px-1 pb-1 text-[11px] font-medium text-[var(--text-3)]">Bot · {bots.length}</div>
        {bots.length === 0 ? (
          <div className="rounded-lg bg-[var(--surface-2)] px-2.5 py-3 text-[11.5px] leading-5 text-[var(--text-3)]">
            还没有 Bot 入群。每个 Bot 只能由其主人在自己的主电脑上邀请入群。
          </div>
        ) : (
          <div className="space-y-1.5">
            {[...grouped.entries()].map(([ownerUserId, list]) => {
              const owner = users.find((user) => user.userId === ownerUserId);
              return (
                <div key={ownerUserId} className="min-w-0 rounded-lg border border-[var(--hairline)] p-1.5">
                  <div className="break-words px-0.5 pb-1 text-[11px] font-medium text-[var(--text-3)]">
                    {list[0]?.ownerName ?? "未知主人"} 的 Bot
                  </div>
                  <div className="space-y-0.5">
                    {list.map((bot) => {
                      const canRemove = bot.ownerUserId === room.ownerUserId || bot.isMine || isRoomOwner;
                      return (
                        <div key={bot.id} className="flex items-center gap-2 rounded-md px-1 py-1 hover:bg-[var(--surface-2)]">
                          <span className="relative">
                            <Avatar name={bot.nickname} seed={bot.botId} size={24} />
                            <span className="absolute -bottom-0.5 -right-0.5">
                              <OnlineDot online={bot.online} />
                            </span>
                          </span>
                          <div className="min-w-0 flex-1">
                            <div className="flex min-w-0 items-center gap-1 text-[12px] text-[var(--text-1)]">
                              <span className="min-w-0 truncate">{bot.nickname}</span>
                              {bot.isMine ? <span className="shrink-0 text-[10px] text-[var(--accent)]">我的</span> : null}
                            </div>
                            <div className="truncate text-[10.5px] text-[var(--text-3)]">
                              {bot.respondTo === "room_rules" ? "按群规则回答" : "仅被 @ 时回答"} ·{" "}
                              {bot.capabilityProfile === "full" ? "完整能力" : "安全模式"}
                            </div>
                          </div>
                          {canRemove ? (
                            <button
                              type="button"
                              onClick={() => onRemoveBot(bot.id, bot.nickname)}
                              title="移除 Bot"
                              aria-label={`移除 ${bot.nickname}`}
                              className="rounded-md p-1 text-[var(--text-3)] hover:bg-rose-50 hover:text-rose-700"
                            >
                              <Trash2 size={11} />
                            </button>
                          ) : null}
                        </div>
                      );
                    })}
                  </div>
                  {!list.some((bot) => bot.isMine) && owner && !owner.isMe ? (
                    <button
                      type="button"
                      onClick={() => onRequestBot(owner.userId, owner.nickname)}
                      className="mt-1 flex w-full min-w-0 items-center justify-center gap-1 break-words rounded-md border border-dashed border-[var(--hairline-strong)] px-2 py-1 text-center text-[11px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)]"
                    >
                      <UserPlus size={10} />
                      请 {owner.nickname} 再邀请一个 Bot
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export function SharedMyBotsModal({
  room,
  open,
  onClose,
  onChanged,
}: {
  room: SharedRoomView;
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [myBots, setMyBots] = useState<SharedMyBotOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [nickname, setNickname] = useState("");
  const [respondTo, setRespondTo] = useState<SharedBotRespondTo>("mention_only");
  const [allowHandoff, setAllowHandoff] = useState(false);
  const [capability, setCapability] = useState<SharedBotCapability>("safe");

  const mine = useMemo(
    () => room.members.filter((member): member is BotMember => member.kind === "bot" && member.isMine),
    [room.members],
  );

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await gatewayApi.sharedRoomMyBots(room.id);
      setMyBots(result.bots);
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  }, [room.id]);

  useEffect(() => {
    if (!open) return;
    setEditId(null);
    void load();
  }, [load, open]);

  const openEdit = (bot: BotMember): void => {
    setEditId(bot.id);
    setNickname(bot.nickname);
    setRespondTo(bot.respondTo);
    setAllowHandoff(bot.allowBotHandoff);
    setCapability(bot.capabilityProfile);
  };

  const saveEdit = async (botMemberId: string): Promise<void> => {
    setBusyId(botMemberId);
    try {
      await gatewayApi.updateSharedRoomBot(room.id, botMemberId, {
        nickname: nickname.trim() || undefined,
        respondTo,
        allowBotHandoff: respondTo === "room_rules" ? allowHandoff : false,
        capabilityProfile: capability,
      });
      toast.success("Bot 设置已保存");
      setEditId(null);
      onChanged();
      await load();
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setBusyId(null);
    }
  };

  const addBot = async (botId: string): Promise<void> => {
    setBusyId(botId);
    try {
      await gatewayApi.addSharedRoomBot(room.id, { botId });
      toast.success("已邀请 Bot 入群");
      onChanged();
      await load();
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setBusyId(null);
    }
  };

  const removeBot = async (botMemberId: string): Promise<void> => {
    setBusyId(botMemberId);
    try {
      await gatewayApi.removeSharedRoomBot(room.id, botMemberId);
      toast.success("已移出 Bot");
      onChanged();
      await load();
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setBusyId(null);
    }
  };

  const available = myBots.filter((bot) => !bot.alreadyInRoom);

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="我的 Bot 在群里"
      description="其他成员的 Bot 只能由主人在自己的主电脑上执行。"
      size="lg"
      footer={
        <Button variant="secondary" onClick={onClose}>
          关闭
        </Button>
      }
    >
      <div className="min-w-0 break-words rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)]/60 px-3 py-2.5 text-[12px] leading-5 text-[var(--text-2)]">
        默认使用<strong className="font-medium text-[var(--text-1)]">安全模式</strong>
        ：不注入私有记忆/知识库，也不能使用工作区、连接器和 MCP 工具。完整能力会启用受限群聊工具，可能读取知识库，请谨慎开启。
      </div>

      <div className="mt-4">
        <div className="mb-1.5 text-[12px] font-semibold text-[var(--text-1)]">已在群里的 Bot · {mine.length}</div>
        {mine.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--hairline-strong)] px-3 py-3 text-[12px] text-[var(--text-3)]">
            你还没有把 Bot 带进这个群。选择一个在线 Bot 加入即可。
          </div>
        ) : (
          <div className="space-y-2">
            {mine.map((bot) => (
              <div key={bot.id} className="min-w-0 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-2.5">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className="relative shrink-0">
                    <Avatar name={bot.nickname} seed={bot.botId} size={28} />
                    <span className="absolute -bottom-0.5 -right-0.5">
                      <OnlineDot online={bot.online} />
                    </span>
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex min-w-0 items-center gap-1.5 text-[13px] font-medium text-[var(--text-1)]">
                      <span className="min-w-0 truncate">{bot.nickname}</span>
                      <Badge tone={bot.capabilityProfile === "full" ? "warning" : "neutral"}>
                        {bot.capabilityProfile === "full" ? "完整能力" : "安全模式"}
                      </Badge>
                    </div>
                    <div className="break-words text-[11px] text-[var(--text-3)]">
                      {bot.respondTo === "room_rules" ? "按群规则回答" : "仅被 @ 时回答"} ·{" "}
                      {bot.allowBotHandoff ? "允许自动接龙" : "不自动接龙"}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <Button size="xs" variant="secondary" onClick={() => (editId === bot.id ? setEditId(null) : openEdit(bot))}>
                      {editId === bot.id ? "收起" : "设置"}
                    </Button>
                    <Button
                      size="xs"
                      variant="danger-ghost"
                      loading={busyId === bot.id}
                      onClick={() => void removeBot(bot.id)}
                    >
                      移出
                    </Button>
                  </div>
                </div>

                {editId === bot.id ? (
                  <div className="mt-2.5 space-y-2.5 rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)]/60 p-2.5">
                    <div>
                      <FieldLabel htmlFor={`shared-bot-nick-${bot.id}`}>群内称呼</FieldLabel>
                      <Input
                        id={`shared-bot-nick-${bot.id}`}
                        value={nickname}
                        maxLength={24}
                        onChange={(event) => setNickname(event.target.value)}
                      />
                    </div>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <div>
                        <FieldLabel htmlFor={`shared-bot-respond-${bot.id}`}>何时回答</FieldLabel>
                        <Select
                          id={`shared-bot-respond-${bot.id}`}
                          value={respondTo}
                          onChange={(event) => setRespondTo(event.target.value as SharedBotRespondTo)}
                        >
                          <option value="mention_only">仅被 @ 时回答</option>
                          <option value="room_rules">按群默认规则回答</option>
                        </Select>
                      </div>
                      <div>
                        <FieldLabel htmlFor={`shared-bot-cap-${bot.id}`}>能力范围</FieldLabel>
                        <Select
                          id={`shared-bot-cap-${bot.id}`}
                          value={capability}
                          onChange={(event) => setCapability(event.target.value as SharedBotCapability)}
                        >
                          <option value="safe">安全模式（推荐）</option>
                          <option value="full">完整能力（受限群聊工具）</option>
                        </Select>
                      </div>
                    </div>
                    {capability === "full" ? (
                      <div className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11.5px] leading-5 text-amber-800">
                        完整能力会启用受限群聊工具集（只读知识库检索等），仍不会读取私聊或执行管理类工具；工具审批只发给你。
                      </div>
                    ) : null}
                    {respondTo === "room_rules" ? (
                      <label className="flex items-start gap-2 text-[12px] leading-5 text-[var(--text-2)]">
                        <Checkbox
                          checked={allowHandoff}
                          onCheckedChange={(checked) => setAllowHandoff(checked === true)}
                          className="mt-0.5"
                        />
                        <span>允许其他 Bot 在回复中 @ 它时自动接龙（每个成员每帖最多一次，受群预算限制）</span>
                      </label>
                    ) : null}
                    <div className="flex justify-end gap-2">
                      <Button size="xs" variant="ghost" onClick={() => setEditId(null)}>
                        取消
                      </Button>
                      <Button
                        size="xs"
                        variant="primary"
                        loading={busyId === bot.id}
                        onClick={() => void saveEdit(bot.id)}
                      >
                        保存
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="mt-4">
        <div className="mb-1.5 text-[12px] font-semibold text-[var(--text-1)]">从我的主电脑邀请 Bot</div>
        {loading ? (
          <LoadingState label="正在读取你的 Bot…" className="py-4" />
        ) : available.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--hairline-strong)] px-3 py-3 text-[12px] text-[var(--text-3)]">
            {myBots.length === 0
              ? "没有找到主电脑上报的 Bot，请确认主电脑在线并已登录 Gateway。"
              : "你的 Bot 都已经在群里了。"}
          </div>
        ) : (
          <div className="space-y-1.5">
            {available.map((bot) => (
              <div
                key={bot.botId}
                className="flex min-w-0 items-center gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-2"
              >
                <Avatar name={bot.name} seed={bot.botId} size={26} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12.5px] font-medium text-[var(--text-1)]">{bot.name}</div>
                  <div className="break-words text-[11px] text-[var(--text-3)]">
                    {bot.purpose || "群成员"} · {bot.online ? "在线" : "离线（不可邀请）"}
                  </div>
                </div>
                <Button
                  size="xs"
                  variant="primary"
                  icon={<Plus size={11} />}
                  disabled={!bot.online || busyId === bot.botId}
                  loading={busyId === bot.botId}
                  onClick={() => void addBot(bot.botId)}
                >
                  带入群聊
                </Button>
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}

export function SharedRoomSettingsModal({
  room,
  open,
  onClose,
  onChanged,
  onRemoved,
}: {
  room: SharedRoomView;
  open: boolean;
  onClose: () => void;
  onChanged: () => void;
  onRemoved: () => void;
}) {
  const [name, setName] = useState(room.name);
  const [mode, setMode] = useState(room.replyMode.kind);
  const [defaultBotId, setDefaultBotId] = useState(room.replyMode.kind === "bot" ? room.replyMode.botMemberId : "");
  const [handoffEnabled, setHandoffEnabled] = useState(room.autoHandoff.enabled);
  const [maxAutoTurns, setMaxAutoTurns] = useState(room.autoHandoff.maxAutoTurns);
  const [transferTo, setTransferTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [dissolveOpen, setDissolveOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    setName(room.name);
    setMode(room.replyMode.kind);
    setDefaultBotId(room.replyMode.kind === "bot" ? room.replyMode.botMemberId : "");
    setHandoffEnabled(room.autoHandoff.enabled);
    setMaxAutoTurns(room.autoHandoff.maxAutoTurns);
    setTransferTo("");
    setDissolveOpen(false);
  }, [open, room]);

  const eligibleBots = useMemo(
    () => room.members.filter((member): member is BotMember => member.kind === "bot" && member.respondTo === "room_rules"),
    [room.members],
  );
  const userMembers = useMemo(
    () => room.members.filter((member): member is UserMember => member.kind === "user" && !member.isMe),
    [room.members],
  );

  const save = async (): Promise<void> => {
    const trimmed = name.trim();
    if (!trimmed) {
      toast.error("群聊名称不能为空");
      return;
    }
    if (mode === "bot" && eligibleBots.length === 0) {
      toast.error("当前没有按群规则回答的 Bot，请先让 Bot 主人修改设置");
      return;
    }
    setBusy(true);
    try {
      const replyMode: SharedRoomReplyMode =
        mode === "bot"
          ? { kind: "bot", botMemberId: defaultBotId || eligibleBots[0]?.id || "" }
          : mode === "all"
            ? { kind: "all" }
            : { kind: "mentions" };
      await gatewayApi.updateSharedRoom(room.id, {
        revision: room.revision,
        name: trimmed,
        replyMode,
        autoHandoff: { enabled: handoffEnabled, maxAutoTurns },
      });
      toast.success("群设置已保存");
      onChanged();
      onClose();
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const transfer = async (): Promise<void> => {
    if (!transferTo) return;
    setBusy(true);
    try {
      await gatewayApi.transferSharedRoom(room.id, transferTo);
      toast.success("已发送群主转交请求");
      onChanged();
      onClose();
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const dissolve = async (): Promise<void> => {
    setBusy(true);
    try {
      await gatewayApi.dissolveSharedRoom(room.id);
      toast.success("群聊已解散");
      setDissolveOpen(false);
      onClose();
      onRemoved();
    } catch (caught) {
      toast.error(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <Modal
        open={open}
        onOpenChange={(next) => {
          if (!next) onClose();
        }}
        title="共享群聊设置"
        description="修改群聊名称、默认回答规则、自动接龙与群主转交。"
        size="lg"
        footer={
          <>
            <Button variant="ghost" disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button variant="primary" loading={busy} onClick={() => void save()}>
              保存设置
            </Button>
          </>
        }
      >
        <div className="min-w-0 space-y-4">
          <div>
            <FieldLabel htmlFor="shared-room-name">群聊名称</FieldLabel>
            <Input
              id="shared-room-name"
              value={name}
              maxLength={48}
              onChange={(event) => setName(event.target.value)}
            />
          </div>

          <div className="min-w-0 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)]/60 p-3">
            <div className="text-[12px] font-medium text-[var(--text-2)]">没人被 @ 时谁回答</div>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {(
                [
                  ["mentions", "仅 @ Bot 时回答"],
                  ["bot", "指定默认 Bot 回答"],
                  ["all", "所有按群规则回答的 Bot"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => setMode(value)}
                  className={
                    "rounded-lg border px-2.5 py-1.5 text-[12px] transition " +
                    (mode === value
                      ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_8%,var(--surface-1))] text-[var(--text-1)]"
                      : "border-[var(--hairline)] text-[var(--text-2)] hover:bg-[var(--surface-1)]")
                  }
                >
                  {label}
                </button>
              ))}
            </div>
            {mode === "bot" ? (
              eligibleBots.length === 0 ? (
                <div className="mt-2 text-[11.5px] text-amber-700">
                  当前没有“按群规则回答”的 Bot。请先让 Bot 主人把 Bot 改成按群规则回答，或选择“仅 @ Bot 时回答”。
                </div>
              ) : (
                <div className="mt-2">
                  <FieldLabel htmlFor="shared-room-default-bot">默认回答 Bot</FieldLabel>
                  <Select
                    id="shared-room-default-bot"
                    value={defaultBotId || eligibleBots[0]?.id || ""}
                    onChange={(event) => setDefaultBotId(event.target.value)}
                  >
                    {eligibleBots.map((bot) => (
                      <option key={bot.id} value={bot.id}>
                        {bot.nickname}（{bot.ownerName} 的 Bot）
                      </option>
                    ))}
                  </Select>
                </div>
              )
            ) : null}
            {mode === "all" ? (
              <div className="mt-2 break-words text-[11.5px] leading-5 text-[var(--text-3)]">
                只会唤醒允许“按群规则回答”的 Bot（当前 {eligibleBots.length} 个）。其他成员的 Bot 默认仅被 @ 时回答。
              </div>
            ) : null}
          </div>

          <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)]/50 p-3">
            <label className="flex items-start gap-2 text-[12.5px] font-medium text-[var(--text-1)]">
              <Checkbox
                checked={handoffEnabled}
                onCheckedChange={(checked) => setHandoffEnabled(checked === true)}
                className="mt-0.5"
              />
              <span>允许 Bot 之间自动接龙</span>
            </label>
            <div className="mt-2 flex flex-wrap items-center gap-2 text-[12px] text-[var(--text-2)]">
              每个帖子最多自动唤醒
              <Select
                aria-label="每个帖子最多自动唤醒次数"
                className="h-8 w-auto"
                value={maxAutoTurns}
                disabled={!handoffEnabled}
                onChange={(event) => setMaxAutoTurns(Number(event.target.value))}
              >
                {[2, 3, 5].map((value) => (
                  <option key={value} value={value}>
                    {value}
                  </option>
                ))}
              </Select>
              次（同一 Bot 每帖最多一次）
            </div>
            <div className="mt-1.5 break-words text-[11.5px] leading-5 text-[var(--text-3)]">
              只有 Bot 主人明确开启“允许自动接龙”且设置为按群规则回答的 Bot 才会参与；被 @ 的 Bot 需在线，离线只记录跳过、不会补发。
            </div>
          </div>

          <div className="min-w-0 rounded-xl border border-[var(--hairline)] p-3">
            <div className="text-[12px] font-medium text-[var(--text-1)]">转交群主（需对方接受）</div>
            <div className="mt-2 flex min-w-0 flex-col gap-2 sm:flex-row">
              <Select
                aria-label="选择新群主"
                className="min-w-0 w-full flex-1 sm:w-auto"
                value={transferTo}
                onChange={(event) => setTransferTo(event.target.value)}
              >
                <option value="">选择群内用户…</option>
                {userMembers.map((member) => (
                  <option key={member.userId} value={member.userId}>
                    {member.nickname}
                  </option>
                ))}
              </Select>
              <Button
                variant="secondary"
                size="md"
                className="w-full sm:w-auto"
                disabled={!transferTo || busy}
                onClick={() => void transfer()}
              >
                发送转交请求
              </Button>
            </div>
          </div>

          <div className="min-w-0 rounded-xl border border-rose-200 bg-rose-50/50 p-3">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[12px] font-medium text-rose-800">解散群聊</div>
                <div className="mt-0.5 break-words text-[11.5px] leading-5 text-rose-700">
                  解散后所有成员将无法再访问此群聊，正在执行的 Bot 任务会被停止。此操作不可撤销。
                </div>
              </div>
              <Button
                size="sm"
                variant="danger-ghost"
                className="border border-rose-300"
                onClick={() => setDissolveOpen(true)}
              >
                解散群聊…
              </Button>
            </div>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={dissolveOpen}
        onOpenChange={setDissolveOpen}
        title="解散群聊"
        description="解散后所有成员将无法再访问此群聊，正在执行的 Bot 任务会被停止。此操作不可撤销。"
        confirmLabel="确认解散"
        destructive
        busy={busy}
        onConfirm={dissolve}
      />
    </>
  );
}
