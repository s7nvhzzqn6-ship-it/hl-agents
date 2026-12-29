import { useCallback, useEffect, useState } from "react";
import type { FriendContactView, SharedMyBotOption, SharedRoomInviteView, SharedRoomView } from "@hl/contracts";
import { gatewayApi } from "../../core/gateway-api.ts";
import { BotAvatar } from "../bot-avatar.tsx";
import { CheckIcon, PlusIcon, XIcon } from "../icons.tsx";
import { DialogShell } from "./shared-room-page.tsx";

function errorMessage(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

/** 新建共享群聊：群名 + 可选自己的 Bot + 可选好友（可附带“请带 Bot”） */
export function CreateSharedRoomDialog({
  friends,
  onClose,
  onCreated,
}: {
  friends: FriendContactView[];
  onClose: () => void;
  onCreated: (room: SharedRoomView, options?: { openMyBots?: boolean }) => void;
}) {
  const [name, setName] = useState("");
  const [bots, setBots] = useState<SharedMyBotOption[]>([]);
  const [botIds, setBotIds] = useState<Set<string>>(() => new Set());
  const [replyMode, setReplyMode] = useState<"mentions" | "bot" | "all">("mentions");
  const [defaultBotId, setDefaultBotId] = useState("");
  const [friendIds, setFriendIds] = useState<Set<string>>(() => new Set());
  const [askBot, setAskBot] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadingBots, setLoadingBots] = useState(true);

  useEffect(() => {
    void gatewayApi
      .sharedRoomMyBots()
      .then((result) => setBots(result.bots))
      .catch(() => setBots([]))
      .finally(() => setLoadingBots(false));
  }, []);

  const toggleBot = (botId: string): void => {
    setBotIds((current) => {
      const next = new Set(current);
      if (next.has(botId)) next.delete(botId);
      else next.add(botId);
      return next;
    });
    setDefaultBotId((current) => (current === botId ? "" : current));
  };
  const toggleFriend = (userId: string): void => {
    setFriendIds((current) => {
      const next = new Set(current);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  };

  const selectedBots = bots.filter((bot) => botIds.has(bot.botId));
  const submit = async (): Promise<void> => {
    if (busy) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError("请输入群聊名称");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await gatewayApi.createSharedRoom({
        name: trimmed,
        ...(selectedBots.length > 0 ? { botIds: selectedBots.map((bot) => bot.botId) } : {}),
        replyMode,
        ...(replyMode === "bot" && (defaultBotId || selectedBots[0])
          ? { defaultBotId: defaultBotId || selectedBots[0]!.botId }
          : {}),
        ...(friendIds.size > 0 ? { memberUserIds: [...friendIds], askBotForInvitees: askBot ? [...friendIds] : [] } : {}),
      });
      onCreated(result.room);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DialogShell title="新建共享群聊" onClose={onClose} widthClass="max-w-[620px]">
      <div className="rounded-xl border border-sky-200 bg-sky-50/70 px-3 py-2.5 text-[12px] leading-5 text-sky-900">
        共享群聊可以邀请其他 Gateway 用户，每个人只能邀请自己在主电脑上的 Bot。其他成员的 Bot 默认
        <strong className="font-medium">安全模式、仅被 @ 时回答</strong>。
      </div>
      <div className="mt-3 space-y-3">
        <label className="block text-[12px] font-medium text-zinc-600">
          群聊名称
          <input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={48}
            placeholder="例如：产品讨论群"
            className="field mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-white px-3 text-[13px] text-zinc-800 focus:outline-none"
          />
        </label>

        <div>
          <div className="mb-1.5 text-[12px] font-medium text-zinc-600">带入我的 Bot（可选）</div>
          {loadingBots ? (
            <div className="px-1 text-[12px] text-zinc-400">正在读取主电脑上的 Bot…</div>
          ) : bots.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--hairline)] px-3 py-2.5 text-[11.5px] leading-5 text-zinc-500">
              没有找到主电脑上报的 Bot。你可以先建群，之后在主电脑在线时再在“我的 Bot 在群里”邀请。
            </div>
          ) : (
            <div className="thin-scroll max-h-36 space-y-1 overflow-y-auto pr-1">
              {bots.map((bot) => {
                const checked = botIds.has(bot.botId);
                return (
                  <button
                    key={bot.botId}
                    type="button"
                    disabled={!bot.online}
                    onClick={() => toggleBot(bot.botId)}
                    className={
                      "flex w-full items-center gap-2 rounded-xl border px-2.5 py-1.5 text-left transition disabled:opacity-45 " +
                      (checked
                        ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_8%,var(--surface-1))]"
                        : "border-[var(--hairline)] bg-[var(--surface-1)] hover:bg-[var(--surface-2)]")
                    }
                  >
                    <BotAvatar name={bot.name} seed={bot.botId} size={24} />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[12.5px] text-zinc-800">{bot.name}</span>
                      <span className="block truncate text-[10.5px] text-zinc-400">
                        {bot.purpose || "群成员"} · {bot.online ? "在线" : "离线"}
                      </span>
                    </span>
                    {checked ? <CheckIcon size={13} className="text-[var(--accent)]" /> : null}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {selectedBots.length > 0 ? (
          <div>
            <div className="mb-1.5 text-[12px] font-medium text-zinc-600">没人被 @ 时谁回答</div>
            <div className="grid gap-1.5 sm:grid-cols-3">
              {(
                [
                  { value: "mentions", title: "仅 @ Bot 才回答", hint: "默认，最安静" },
                  { value: "bot", title: "指定默认 Bot", hint: "由一个 Bot 回答" },
                  { value: "all", title: "所有按规则 Bot", hint: "你的 Bot 默认按规则" },
                ] as const
              ).map((option) => (
                <button
                  key={option.value}
                  type="button"
                  onClick={() => setReplyMode(option.value)}
                  className={
                    "rounded-xl border px-2.5 py-2 text-left transition " +
                    (replyMode === option.value
                      ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_8%,var(--surface-1))]"
                      : "border-[var(--hairline)] bg-[var(--surface-1)] hover:bg-[var(--surface-2)]")
                  }
                >
                  <span className="block text-[12px] font-medium text-zinc-800">{option.title}</span>
                  <span className="block text-[10.5px] text-zinc-400">{option.hint}</span>
                </button>
              ))}
            </div>
            {replyMode === "bot" ? (
              <select
                value={defaultBotId || selectedBots[0]?.botId || ""}
                onChange={(event) => setDefaultBotId(event.target.value)}
                className="field mt-1.5 h-8 w-full rounded-lg border border-[var(--hairline)] bg-white px-2 text-[12px] text-zinc-800 focus:outline-none"
              >
                {selectedBots.map((bot) => (
                  <option key={bot.botId} value={bot.botId}>
                    {bot.name}
                  </option>
                ))}
              </select>
            ) : null}
          </div>
        ) : null}

        <div>
          <div className="mb-1.5 text-[12px] font-medium text-zinc-600">邀请好友（可选）</div>
          {friends.length === 0 ? (
            <div className="rounded-xl border border-dashed border-[var(--hairline)] px-3 py-2.5 text-[11.5px] leading-5 text-zinc-500">
              还没有好友。建群后可在邀请中心或群设置里继续邀请。
            </div>
          ) : (
            <div className="thin-scroll max-h-44 space-y-1 overflow-y-auto pr-1">
              {friends.map((friend) => {
                const checked = friendIds.has(friend.user.id);
                const label = friend.remark || friend.user.name;
                return (
                  <button
                    key={friend.user.id}
                    type="button"
                    onClick={() => toggleFriend(friend.user.id)}
                    className={
                      "flex w-full items-center gap-2.5 rounded-xl border px-2.5 py-1.5 text-left transition " +
                      (checked
                        ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_8%,var(--surface-1))]"
                        : "border-[var(--hairline)] bg-[var(--surface-1)] hover:bg-[var(--surface-2)]")
                    }
                  >
                    <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--surface-3)] text-[11px] font-medium text-zinc-600">
                      {label.slice(0, 1)}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[12.5px] text-zinc-800">{label}</span>
                    {checked ? <CheckIcon size={13} className="text-[var(--accent)]" /> : null}
                  </button>
                );
              })}
            </div>
          )}
          {friendIds.size > 0 ? (
            <label className="mt-2 flex items-center gap-2 text-[12px] text-zinc-700">
              <input type="checkbox" checked={askBot} onChange={(event) => setAskBot(event.target.checked)} />
              顺便请对方带一个自己的 Bot 入群
            </label>
          ) : null}
        </div>

        {error ? <div className="rounded-lg bg-rose-50 px-3 py-2 text-[12px] text-rose-700">{error}</div> : null}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="h-9 rounded-lg px-3 text-[12.5px] text-zinc-600 hover:bg-black/[0.05]">
            取消
          </button>
          <button
            type="button"
            disabled={busy || !name.trim()}
            onClick={() => void submit()}
            className="h-9 rounded-lg bg-[var(--accent)] px-4 text-[12.5px] font-medium text-white transition disabled:opacity-50"
          >
            {busy ? "创建中…" : "创建群聊"}
          </button>
        </div>
      </div>
    </DialogShell>
  );
}

/** 邀请中心：收到/发出的共享群聊邀请 */
export function SharedInviteCenterDialog({
  onClose,
  onOpenRoom,
  onChanged,
}: {
  onClose: () => void;
  onOpenRoom: (roomId: string, options?: { openMyBots?: boolean }) => void;
  onChanged?: () => void;
}) {
  const [incoming, setIncoming] = useState<SharedRoomInviteView[]>([]);
  const [outgoing, setOutgoing] = useState<SharedRoomInviteView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await gatewayApi.sharedRoomInvites();
      setIncoming(result.incoming);
      setOutgoing(result.outgoing);
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const accept = async (invite: SharedRoomInviteView): Promise<void> => {
    setBusyId(invite.id);
    setError(null);
    try {
      if (invite.kind === "bot_request") {
        await gatewayApi.acceptSharedRoomInvite(invite.id);
        onChanged?.();
        onClose();
        onOpenRoom(invite.roomId, { openMyBots: true });
        return;
      }
      const result = await gatewayApi.acceptSharedRoomInvite(invite.id);
      await load();
      onChanged?.();
      onClose();
      const needBot = Boolean(result.botRequest) || invite.askBot === true;
      onOpenRoom(result.room?.id ?? invite.roomId, { openMyBots: needBot });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusyId(null);
    }
  };

  const decline = async (invite: SharedRoomInviteView): Promise<void> => {
    setBusyId(invite.id);
    setError(null);
    try {
      await gatewayApi.declineSharedRoomInvite(invite.id);
      await load();
      onChanged?.();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusyId(null);
    }
  };

  const revoke = async (invite: SharedRoomInviteView): Promise<void> => {
    setBusyId(invite.id);
    setError(null);
    try {
      await gatewayApi.revokeSharedRoomInvite(invite.id);
      await load();
      onChanged?.();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusyId(null);
    }
  };

  const expiryLabel = (at: number): string => {
    const days = Math.max(0, Math.ceil((at - Date.now()) / (24 * 3600_000)));
    return days <= 0 ? "即将过期" : `${days} 天后过期`;
  };

  return (
    <DialogShell title="共享群聊邀请中心" onClose={onClose} widthClass="max-w-[560px]">
      <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)]/60 px-3 py-2.5 text-[12px] leading-5 text-zinc-600">
        只有好友可以邀请你加入共享群聊。接受邀请后你只会看到加入之后的新消息；每个 Bot 只能由主人在自己的主电脑上邀请入群。
      </div>
      {loading ? (
        <div className="py-6 text-center text-[12px] text-zinc-400">正在加载邀请…</div>
      ) : (
        <div className="mt-3 space-y-4">
          <div>
            <div className="mb-1.5 flex items-center gap-2 text-[12px] font-semibold text-zinc-700">
              收到的邀请
              {incoming.length > 0 ? (
                <span className="inline-flex min-w-[1.15rem] items-center justify-center rounded-full bg-[var(--accent)] px-1 text-[10.5px] font-semibold leading-4 text-white">
                  {incoming.length}
                </span>
              ) : null}
            </div>
            {incoming.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--hairline)] px-3 py-3 text-[12px] text-zinc-500">
                暂时没有新的群聊邀请。
              </div>
            ) : (
              <div className="space-y-1.5">
                {incoming.map((invite) => (
                  <div key={invite.id} className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-2.5">
                    <div className="flex items-start gap-2">
                      <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-sky-500 to-indigo-500 text-[11px] font-semibold text-white">
                        {(invite.roomName || "群").slice(0, 1)}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[13px] font-medium text-zinc-800">{invite.roomName}</div>
                        <div className="mt-0.5 text-[11.5px] leading-5 text-zinc-500">
                          {invite.kind === "bot_request"
                            ? `${invite.inviterName} 请你邀请自己的 Bot 加入群聊`
                            : invite.kind === "owner_transfer"
                              ? `${invite.inviterName} 想把「${invite.roomName}」的群主转交给你`
                              : `${invite.inviterName} 邀请你加入群聊${invite.askBot ? "，并希望你能带一个 Bot" : ""}`}
                        </div>
                        {invite.note ? (
                          <div className="mt-1 rounded-lg bg-[var(--surface-2)] px-2 py-1 text-[11.5px] text-zinc-600">
                            “{invite.note}”
                          </div>
                        ) : null}
                        <div className="mt-1 text-[10.5px] text-zinc-400">{expiryLabel(invite.expiresAt)}</div>
                      </div>
                    </div>
                    <div className="mt-2 flex justify-end gap-2">
                      <button
                        type="button"
                        disabled={busyId === invite.id}
                        onClick={() => void decline(invite)}
                        className="h-8 rounded-lg px-3 text-[12px] text-zinc-600 hover:bg-black/[0.05] disabled:opacity-50"
                      >
                        拒绝
                      </button>
                      <button
                        type="button"
                        disabled={busyId === invite.id}
                        onClick={() => void accept(invite)}
                        className="inline-flex h-8 items-center gap-1 rounded-lg bg-[var(--accent)] px-3 text-[12px] font-medium text-white transition disabled:opacity-50"
                      >
                        {invite.kind === "bot_request" ? (
                          <>
                            <PlusIcon size={11} />
                            去邀请我的 Bot
                          </>
                        ) : invite.kind === "owner_transfer" ? (
                          <>
                            <CheckIcon size={12} />
                            接受转交
                          </>
                        ) : (
                          <>
                            <CheckIcon size={12} />
                            接受邀请
                          </>
                        )}
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div>
            <div className="mb-1.5 text-[12px] font-semibold text-zinc-700">我发出的待处理邀请 · {outgoing.length}</div>
            {outgoing.length === 0 ? (
              <div className="rounded-xl border border-dashed border-[var(--hairline)] px-3 py-3 text-[12px] text-zinc-500">
                没有待处理的邀请。
              </div>
            ) : (
              <div className="space-y-1.5">
                {outgoing.map((invite) => (
                  <div
                    key={invite.id}
                    className="flex items-center gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[12.5px] text-zinc-800">
                        {invite.kind === "bot_request"
                          ? `请 ${invite.targetName ?? "成员"} 邀请 TA 的 Bot · 「${invite.roomName}」`
                          : invite.kind === "owner_transfer"
                            ? `转交「${invite.roomName}」群主给 ${invite.targetName ?? "成员"}`
                            : `邀请 ${invite.targetName ?? "好友"} 加入「${invite.roomName}」`}
                      </div>
                      <div className="text-[10.5px] text-zinc-400">
                        {invite.askBot ? "附带请带 Bot · " : ""}
                        {expiryLabel(invite.expiresAt)}
                      </div>
                    </div>
                    <button
                      type="button"
                      disabled={busyId === invite.id}
                      onClick={() => void revoke(invite)}
                      className="inline-flex h-7 items-center gap-1 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2 text-[11.5px] text-zinc-600 transition hover:bg-rose-50 hover:text-rose-700 disabled:opacity-50"
                    >
                      <XIcon size={10} />
                      撤回
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      {error ? <div className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-[12px] text-rose-700">{error}</div> : null}
    </DialogShell>
  );
}
