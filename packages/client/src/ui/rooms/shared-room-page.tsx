import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  SharedBotCapability,
  SharedBotRespondTo,
  SharedMyBotOption,
  SharedRoomApprovalView,
  SharedRoomMemberView,
  SharedRoomSummary,
  SharedRoomTimelineView,
  SharedRoomTurnView,
} from "@hl/contracts";
import { gatewayApi } from "../../core/gateway-api.ts";
import { BotAvatar } from "../bot-avatar.tsx";
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  ClockIcon,
  LockIcon,
  MenuIcon,
  MoreIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PlusIcon,
  SettingsIcon,
  StopIcon,
  TrashIcon,
  XIcon,
} from "../icons.tsx";
import { MarkdownBody } from "../app/components.tsx";

function hhmm(ts: number): string {
  return new Date(ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function newId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  } catch {
    // ignore
  }
  return "sp-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}

function errorMessage(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

function RoleBadge({ role }: { role: "owner" | "member" }) {
  return role === "owner" ? (
    <span className="rounded-full bg-amber-500/15 px-1.5 py-px text-[10px] font-medium text-amber-700">群主</span>
  ) : null;
}

function SharedRoomAvatar({ room, size = 32 }: { room: SharedRoomTimelineView["room"]; size?: number }) {
  const names = room.members.slice(0, 2).map((member) => member.nickname.slice(0, 1));
  return (
    <span
      className="relative flex shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-sky-500 to-indigo-500 text-[11px] font-semibold text-white shadow-sm"
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      {names.join("") || "群"}
    </span>
  );
}

function MemberOnlineDot({ online }: { online: boolean }) {
  return (
    <span
      className={
        "inline-block h-2 w-2 rounded-full ring-2 ring-white " + (online ? "bg-emerald-500" : "bg-zinc-300")
      }
      title={online ? "在线" : "离线"}
    />
  );
}

function DialogShell({
  title,
  onClose,
  children,
  widthClass = "max-w-[560px]",
}: {
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  widthClass?: string;
}) {
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div
      className="fixed inset-0 z-[80] flex items-end justify-center bg-black/30 backdrop-blur-[2px] sm:items-center sm:p-6"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        className={
          "sheet-phone fade-in thin-scroll flex max-h-[92dvh] w-full flex-col overflow-y-auto px-5 pb-[max(20px,env(safe-area-inset-bottom))] pt-4 sm:px-6 sm:pb-6 sm:pt-5 " +
          widthClass
        }
      >
        <div className="mb-4 grid shrink-0 grid-cols-[32px_1fr_32px] items-center">
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="flex h-8 w-8 items-center justify-center rounded-full bg-black/[0.06] text-zinc-600 transition hover:bg-black/[0.1] hover:text-zinc-900"
          >
            <XIcon size={15} />
          </button>
          <h2 className="text-center text-[15px] font-semibold text-zinc-900">{title}</h2>
          <span />
        </div>
        {children}
      </div>
    </div>
  );
}

// ── 审批卡片（仅 Bot 主人可见工具细节） ─────────────────────────────────────

function SharedApprovalCard({
  approval,
  now,
  busy,
  onResolve,
}: {
  approval: SharedRoomApprovalView;
  now: number;
  busy: boolean;
  onResolve: (id: string, approved: boolean) => void;
}) {
  const left = Math.max(0, Math.ceil((approval.expiresAt - now) / 1000));
  return (
    <div className="mt-2 rounded-xl border border-amber-300 bg-amber-50/80 p-3 text-[12.5px] text-amber-900" data-shared-approval={approval.id}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="rounded-full bg-amber-500/20 px-2 py-0.5 text-[11px] font-semibold">等待你批准</span>
        <span className="min-w-0 flex-1 truncate font-medium">
          {approval.botName} 请求执行：{approval.tool}
        </span>
        <span className="inline-flex items-center gap-1 text-[11px] text-amber-700">
          <ClockIcon size={11} />
          {left}s
        </span>
      </div>
      {approval.risk ? <div className="mt-1 text-[11.5px] text-amber-700">风险：{approval.risk}</div> : null}
      <pre className="thin-scroll mt-2 max-h-32 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-amber-200 bg-white/80 p-2 text-[11.5px] leading-5 text-zinc-700">
        {approval.input}
      </pre>
      <div className="mt-2 flex items-center justify-end gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={() => onResolve(approval.id, false)}
          className="rounded-lg border border-amber-300 bg-white px-3 py-1.5 text-[12px] font-medium text-amber-800 transition hover:bg-amber-50 disabled:opacity-60"
        >
          拒绝
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => onResolve(approval.id, true)}
          className="inline-flex items-center gap-1 rounded-lg bg-amber-600 px-3 py-1.5 text-[12px] font-medium text-white transition hover:bg-amber-700 disabled:opacity-60"
        >
          <CheckIcon size={12} />
          批准
        </button>
      </div>
    </div>
  );
}

// ── 回合条目 ─────────────────────────────────────────────────────────────────

function triggerLabel(turn: SharedRoomTurnView): string {
  switch (turn.trigger) {
    case "mention":
      return "被 @ 提及";
    case "default":
      return "默认回答";
    case "all":
      return "全员唤醒";
    case "handoff": {
      return "由其他 Bot 移交";
    }
    default:
      return "";
  }
}

function SharedTurnItem({
  turn,
  approval,
  now,
  delta,
  approvalBusy,
  onResolveApproval,
  onStop,
  onRetry,
}: {
  turn: SharedRoomTurnView;
  approval?: SharedRoomApprovalView;
  now: number;
  delta?: string;
  approvalBusy: boolean;
  onResolveApproval: (id: string, approved: boolean) => void;
  onStop: (turnId: string) => void;
  onRetry: (turnId: string) => void;
}) {
  const liveText = turn.text || delta || "";
  const pendingApproval = turn.status === "waiting_approval" || Boolean(approval);
  const showBody = Boolean(liveText.trim());
  const ownerName = turn.ownerName || "Bot 主人";
  const statusLine = (() => {
    if (pendingApproval) {
      if (turn.isMine) return "等待你批准";
      return `等待${ownerName}批准`;
    }
    if (turn.status === "queued") return "排队中…";
    if (turn.status === "running") return liveText ? "正在回复…" : "正在思考…";
    if (turn.status === "skipped") return turn.skipReason === "offline" ? "已跳过：Bot 或主人电脑离线" : "已跳过";
    if (turn.status === "stopped") return turn.handoffStopped ? "已停止，不再自动接龙" : "已停止";
    if (turn.status === "failed" || turn.status === "interrupted") {
      return turn.isMine ? "执行失败" : "执行失败（详情仅 Bot 主人可见）";
    }
    return "";
  })();
  return (
    <div
      className={
        "mt-2 rounded-xl border px-3 py-2 " +
        (turn.isMine ? "border-[var(--hairline)] bg-[var(--surface-2)]/60" : "border-transparent bg-[var(--surface-2)]/35")
      }
      data-shared-turn={turn.id}
    >
      <div className="flex flex-wrap items-center gap-2">
        <BotAvatar name={turn.nickname} seed={turn.botId} size={20} />
        <span className="text-[12.5px] font-semibold text-zinc-800">{turn.nickname}</span>
        {turn.isMine ? (
          <span className="rounded-full bg-sky-500/10 px-1.5 py-px text-[10px] font-medium text-sky-700">我的 Bot</span>
        ) : (
          <span className="text-[11px] text-zinc-400">{ownerName} 的 Bot</span>
        )}
        <span className="text-[11px] text-zinc-400">{triggerLabel(turn)}</span>
        {turn.status === "running" || turn.status === "queued" ? (
          <span className="inline-flex items-center gap-1 text-[11px] text-zinc-500">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--accent)]" />
            {turn.status === "queued" ? "排队中" : "处理中"}
          </span>
        ) : null}
        <span className="ml-auto text-[11px] text-zinc-400">{hhmm(turn.createdAt)}</span>
        {turn.canStop ? (
          <button
            type="button"
            onClick={() => onStop(turn.id)}
            title="停止该回合"
            className="inline-flex h-6 items-center gap-1 rounded-md border border-[var(--hairline)] bg-[var(--surface-1)] px-2 text-[11px] text-zinc-600 transition hover:bg-rose-50 hover:text-rose-700"
          >
            <StopIcon size={10} />
            停止
          </button>
        ) : null}
        {turn.canRetry ? (
          <button
            type="button"
            onClick={() => onRetry(turn.id)}
            className="h-6 rounded-md border border-[var(--hairline)] bg-[var(--surface-1)] px-2 text-[11px] text-zinc-600 transition hover:bg-black/[0.04]"
          >
            重试
          </button>
        ) : null}
      </div>

      {statusLine ? (
        <div
          className={
            "mt-1 text-[11.5px] " +
            (pendingApproval && !turn.isMine
              ? "text-amber-700"
              : turn.status === "failed" || turn.status === "interrupted"
                ? "text-rose-700"
                : "text-zinc-500")
          }
        >
          {pendingApproval && !turn.isMine ? (
            <span className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5">
              <LockIcon size={10} />
              {statusLine}
            </span>
          ) : (
            statusLine
          )}
        </div>
      ) : null}

      {turn.isMine && turn.errorMessage && (turn.status === "failed" || turn.status === "interrupted") ? (
        <div className="mt-2 break-words rounded-lg border border-rose-200 bg-rose-50/70 px-2.5 py-2 text-[12px] text-rose-800">
          {turn.errorMessage}
        </div>
      ) : null}

      {approval ? (
        <SharedApprovalCard approval={approval} now={now} busy={approvalBusy} onResolve={onResolveApproval} />
      ) : null}

      {showBody ? (
        <div className="mt-1.5">
          <MarkdownBody
            text={liveText}
            botId={turn.botId}
            streaming={Boolean(delta && !turn.text && turn.status === "running")}
            className={
              "markdown break-words text-[13.5px] leading-6 text-zinc-900 " +
              (turn.status === "stopped" ? "opacity-70" : "")
            }
          />
        </div>
      ) : null}

      {turn.isMine && turn.status === "skipped" ? (
        <div className="mt-1 text-[11.5px] text-zinc-500">你的主电脑或 Bot 当前离线，可上线后点击重试。</div>
      ) : null}
    </div>
  );
}

// ── 成员分组弹层 ─────────────────────────────────────────────────────────────

function MembersPopover({
  room,
  onClose,
  onOpenSettings,
  onOpenMyBots,
  onRemoveBot,
  onRemoveUser,
  onRequestBot,
}: {
  room: SharedRoomTimelineView["room"];
  onClose: () => void;
  onOpenSettings: () => void;
  onOpenMyBots: () => void;
  onRemoveBot: (botMemberId: string) => void;
  onRemoveUser: (userId: string) => void;
  onRequestBot: (userId: string) => void;
}) {
  const users = room.members.filter((m): m is Extract<SharedRoomMemberView, { kind: "user" }> => m.kind === "user");
  const bots = room.members.filter((m): m is Extract<SharedRoomMemberView, { kind: "bot" }> => m.kind === "bot");
  const grouped = new Map<string, typeof bots>();
  for (const bot of bots) {
    const list = grouped.get(bot.ownerUserId) ?? [];
    list.push(bot);
    grouped.set(bot.ownerUserId, list);
  }
  const isRoomOwner = room.myRole === "owner";
  return (
    <div className="menu-popover absolute right-0 top-full z-50 mt-1 max-h-[70dvh] w-[320px] overflow-y-auto p-2.5" role="dialog" aria-label="群成员">
      <div className="mb-1.5 flex items-center justify-between px-1">
        <span className="text-[12px] font-semibold text-zinc-700">成员 · {room.members.length}</span>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              onClose();
              onOpenMyBots();
            }}
            className="rounded-md px-1.5 py-1 text-[11.5px] text-zinc-600 hover:bg-black/[0.05]"
          >
            我的 Bot
          </button>
          {isRoomOwner ? (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenSettings();
              }}
              className="rounded-md px-1.5 py-1 text-[11.5px] text-zinc-600 hover:bg-black/[0.05]"
            >
              群设置
            </button>
          ) : null}
        </div>
      </div>
      <div className="px-1 pb-1 text-[11px] font-medium text-zinc-400">用户 · {users.length}</div>
      <div className="space-y-0.5">
        {users.map((user) => (
          <div key={user.id} className="group flex items-center gap-2 rounded-lg px-1.5 py-1.5 hover:bg-black/[0.03]">
            <span className="relative flex h-7 w-7 items-center justify-center rounded-full bg-[var(--surface-3)] text-[11px] font-medium text-zinc-600">
              {user.nickname.slice(0, 1)}
              <span className="absolute -bottom-0.5 -right-0.5">
                <MemberOnlineDot online={user.online} />
              </span>
            </span>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1 truncate text-[12.5px] text-zinc-800">
                <span className="truncate">{user.nickname}</span>
                {user.isMe ? <span className="text-[10.5px] text-zinc-400">（我）</span> : null}
                <RoleBadge role={user.role} />
              </div>
              <div className="text-[10.5px] text-zinc-400">{user.online ? "在线" : "离线"}</div>
            </div>
            {user.userId !== room.ownerUserId ? (
              <>
                {!user.isMe ? (
                  <button
                    type="button"
                    onClick={() => onRequestBot(user.userId)}
                    title="请 TA 带一个 Bot 入群"
                    className="rounded-md px-1.5 py-1 text-[11px] text-zinc-500 opacity-0 transition hover:bg-black/[0.05] group-hover:opacity-100"
                  >
                    请带 Bot
                  </button>
                ) : null}
                {isRoomOwner && !user.isMe ? (
                  <button
                    type="button"
                    onClick={() => onRemoveUser(user.userId)}
                    title="移出群聊"
                    className="rounded-md p-1 text-zinc-400 opacity-0 transition hover:bg-rose-50 hover:text-rose-700 group-hover:opacity-100"
                  >
                    <XIcon size={11} />
                  </button>
                ) : null}
              </>
            ) : null}
          </div>
        ))}
      </div>

      <div className="mt-2 px-1 pb-1 text-[11px] font-medium text-zinc-400">Bot · {bots.length}</div>
      {bots.length === 0 ? (
        <div className="rounded-lg bg-[var(--surface-2)] px-2.5 py-3 text-[11.5px] leading-5 text-zinc-500">
          还没有 Bot 入群。每个 Bot 只能由其主人在自己的主电脑上邀请入群。
        </div>
      ) : (
        <div className="space-y-1.5">
          {[...grouped.entries()].map(([ownerUserId, list]) => {
            const owner = users.find((u) => u.userId === ownerUserId);
            return (
              <div key={ownerUserId} className="rounded-lg border border-[var(--hairline)] p-1.5">
                <div className="px-0.5 pb-1 text-[11px] font-medium text-zinc-500">
                  {list[0]?.ownerName ?? "未知主人"} 的 Bot
                </div>
                <div className="space-y-0.5">
                  {list.map((bot) => (
                    <div key={bot.id} className="group flex items-center gap-2 rounded-md px-1 py-1 hover:bg-black/[0.03]">
                      <span className="relative">
                        <BotAvatar name={bot.nickname} seed={bot.botId} size={24} />
                        <span className="absolute -bottom-0.5 -right-0.5">
                          <MemberOnlineDot online={bot.online} />
                        </span>
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-center gap-1 truncate text-[12px] text-zinc-800">
                          <span className="truncate">{bot.nickname}</span>
                          {bot.isMine ? <span className="text-[10px] text-sky-600">我的</span> : null}
                        </div>
                        <div className="truncate text-[10.5px] text-zinc-400">
                          {bot.respondTo === "room_rules" ? "按群规则回答" : "仅被 @ 时回答"}
                          {" · "}
                          {bot.capabilityProfile === "full" ? "完整能力" : "安全模式"}
                        </div>
                      </div>
                      {bot.ownerUserId === room.ownerUserId || bot.isMine || isRoomOwner ? (
                        <button
                          type="button"
                          onClick={() => onRemoveBot(bot.id)}
                          title="移除 Bot"
                          className="rounded-md p-1 text-zinc-400 opacity-0 transition hover:bg-rose-50 hover:text-rose-700 group-hover:opacity-100"
                        >
                          <TrashIcon size={11} />
                        </button>
                      ) : null}
                    </div>
                  ))}
                </div>
                {!list.some((bot) => bot.isMine) && owner && !owner.isMe ? (
                  <button
                    type="button"
                    onClick={() => onRequestBot(owner.userId)}
                    className="mt-1 w-full rounded-md border border-dashed border-[var(--hairline)] px-2 py-1 text-[11px] text-zinc-500 transition hover:bg-black/[0.03]"
                  >
                    请 {owner.nickname} 再邀请一个 Bot
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ── 弹窗：邀请好友 ───────────────────────────────────────────────────────────

function InviteFriendsDialog({
  room,
  friends,
  onClose,
  onDone,
}: {
  room: SharedRoomTimelineView["room"];
  friends: Array<{ user: { id: string; name: string }; remark?: string }>;
  onClose: () => void;
  onDone: () => void;
}) {
  const existingUserIds = new Set(room.members.filter((m) => m.kind === "user").map((m) => (m as { userId: string }).userId));
  const candidates = friends.filter((friend) => !existingUserIds.has(friend.user.id));
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [askBot, setAskBot] = useState(true);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toggle = (id: string): void => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };
  const submit = async (): Promise<void> => {
    if (selected.size === 0 || busy) return;
    setBusy(true);
    setError(null);
    try {
      await gatewayApi.inviteToSharedRoom(room.id, [...selected], askBot, note.trim() || undefined);
      onDone();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };
  return (
    <DialogShell title="邀请好友加入群聊" onClose={onClose}>
      <div className="text-[12px] leading-5 text-zinc-500">
        邀请好友加入「{room.name}」。好友接受后才会成为成员，并且只能看到加入之后的新消息；对方可以自行决定是否带入自己的 Bot。
      </div>
      {candidates.length === 0 ? (
        <div className="mt-4 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-4 text-center text-[12.5px] text-zinc-500">
          你的好友都已经在群里，或还没有可邀请的好友。
        </div>
      ) : (
        <div className="thin-scroll mt-3 max-h-64 space-y-1 overflow-y-auto pr-1">
          {candidates.map((friend) => {
            const checked = selected.has(friend.user.id);
            return (
              <button
                key={friend.user.id}
                type="button"
                onClick={() => toggle(friend.user.id)}
                className={
                  "flex w-full items-center gap-2.5 rounded-xl border px-3 py-2 text-left transition " +
                  (checked
                    ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_8%,var(--surface-1))]"
                    : "border-[var(--hairline)] bg-[var(--surface-1)] hover:bg-[var(--surface-2)]")
                }
              >
                <span className="flex h-8 w-8 items-center justify-center rounded-full bg-[var(--surface-3)] text-[12px] font-medium text-zinc-600">
                  {(friend.remark || friend.user.name).slice(0, 1)}
                </span>
                <span className="min-w-0 flex-1 truncate text-[13px] text-zinc-800">
                  {friend.remark || friend.user.name}
                </span>
                {checked ? <CheckIcon size={13} className="text-[var(--accent)]" /> : null}
              </button>
            );
          })}
        </div>
      )}
      <label className="mt-3 flex items-center gap-2 text-[12.5px] text-zinc-700">
        <input type="checkbox" checked={askBot} onChange={(event) => setAskBot(event.target.checked)} />
        顺便请对方带一个自己的 Bot 入群
      </label>
      <input
        value={note}
        onChange={(event) => setNote(event.target.value)}
        placeholder="附言（可选）"
        className="field mt-2 h-9 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-3 text-[12.5px] text-zinc-800 focus:outline-none"
      />
      {error ? <div className="mt-2 rounded-lg bg-rose-50 px-3 py-2 text-[12px] text-rose-700">{error}</div> : null}
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" onClick={onClose} className="h-9 rounded-lg px-3 text-[12.5px] text-zinc-600 hover:bg-black/[0.05]">
          取消
        </button>
        <button
          type="button"
          disabled={selected.size === 0 || busy}
          onClick={() => void submit()}
          className="h-9 rounded-lg bg-[var(--accent)] px-4 text-[12.5px] font-medium text-white transition disabled:opacity-50"
        >
          {busy ? "发送中…" : `发送邀请${selected.size ? `（${selected.size}）` : ""}`}
        </button>
      </div>
    </DialogShell>
  );
}

// ── 弹窗：我的 Bot 在群里 ────────────────────────────────────────────────────

function MyBotsDialog({
  room,
  onClose,
  onChanged,
}: {
  room: SharedRoomTimelineView["room"];
  onClose: () => void;
  onChanged: () => void;
}) {
  const [myBots, setMyBots] = useState<SharedMyBotOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [editId, setEditId] = useState<string | null>(null);
  const [nickname, setNickname] = useState("");
  const [respondTo, setRespondTo] = useState<SharedBotRespondTo>("mention_only");
  const [allowHandoff, setAllowHandoff] = useState(false);
  const [capability, setCapability] = useState<SharedBotCapability>("safe");
  const mine = room.members.filter(
    (m): m is Extract<SharedRoomMemberView, { kind: "bot" }> => m.kind === "bot" && m.isMine,
  );
  const load = useCallback(async () => {
    try {
      const result = await gatewayApi.sharedRoomMyBots(room.id);
      setMyBots(result.bots);
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  }, [room.id]);
  useEffect(() => {
    void load();
  }, [load]);

  const openEdit = (bot: Extract<SharedRoomMemberView, { kind: "bot" }>): void => {
    setEditId(bot.id);
    setNickname(bot.nickname);
    setRespondTo(bot.respondTo);
    setAllowHandoff(bot.allowBotHandoff);
    setCapability(bot.capabilityProfile);
  };

  const saveEdit = async (botMemberId: string): Promise<void> => {
    setBusyId(botMemberId);
    setError(null);
    try {
      await gatewayApi.updateSharedRoomBot(room.id, botMemberId, {
        nickname: nickname.trim() || undefined,
        respondTo,
        allowBotHandoff: respondTo === "room_rules" ? allowHandoff : false,
        capabilityProfile: capability,
      });
      setEditId(null);
      onChanged();
      await load();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusyId(null);
    }
  };

  const addBot = async (botId: string): Promise<void> => {
    setBusyId(botId);
    setError(null);
    try {
      await gatewayApi.addSharedRoomBot(room.id, { botId });
      onChanged();
      await load();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusyId(null);
    }
  };

  const removeBot = async (botMemberId: string): Promise<void> => {
    setBusyId(botMemberId);
    setError(null);
    try {
      await gatewayApi.removeSharedRoomBot(room.id, botMemberId);
      onChanged();
      await load();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusyId(null);
    }
  };

  const available = myBots.filter((bot) => !bot.alreadyInRoom);
  return (
    <DialogShell title="我的 Bot 在群里" onClose={onClose} widthClass="max-w-[620px]">
      <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)]/60 px-3 py-2.5 text-[12px] leading-5 text-zinc-600">
        其他成员的 Bot 只能由主人在自己的主电脑上执行。默认使用<strong className="font-medium text-zinc-800">安全模式</strong>
        ：不注入私有记忆/知识库，也不能使用工作区、连接器和 MCP 工具。
      </div>

      <div className="mt-3">
        <div className="mb-1.5 text-[12px] font-semibold text-zinc-700">已在群里的 Bot · {mine.length}</div>
        {mine.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--hairline)] px-3 py-3 text-[12px] text-zinc-500">
            你还没有把 Bot 带进这个群。选择一个在线 Bot 加入即可。
          </div>
        ) : (
          <div className="space-y-2">
            {mine.map((bot) => (
              <div key={bot.id} className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-2.5">
                <div className="flex items-center gap-2">
                  <span className="relative">
                    <BotAvatar name={bot.nickname} seed={bot.botId} size={28} />
                    <span className="absolute -bottom-0.5 -right-0.5">
                      <MemberOnlineDot online={bot.online} />
                    </span>
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-1.5 truncate text-[13px] font-medium text-zinc-800">
                      <span className="truncate">{bot.nickname}</span>
                      <span className="rounded-full bg-[var(--surface-3)] px-1.5 py-px text-[10px] text-zinc-500">
                        {bot.capabilityProfile === "full" ? "完整能力" : "安全模式"}
                      </span>
                    </div>
                    <div className="text-[11px] text-zinc-500">
                      {bot.respondTo === "room_rules" ? "按群规则回答" : "仅被 @ 时回答"}
                      {" · "}
                      {bot.allowBotHandoff ? "允许自动接龙" : "不自动接龙"}
                    </div>
                  </div>
                  <button
                    type="button"
                    onClick={() => (editId === bot.id ? setEditId(null) : openEdit(bot))}
                    className="rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-1 text-[11.5px] text-zinc-600 transition hover:bg-[var(--surface-2)]"
                  >
                    {editId === bot.id ? "收起" : "设置"}
                  </button>
                  <button
                    type="button"
                    disabled={busyId === bot.id}
                    onClick={() => void removeBot(bot.id)}
                    className="rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-1 text-[11.5px] text-rose-600 transition hover:bg-rose-50 disabled:opacity-50"
                  >
                    移出
                  </button>
                </div>
                {editId === bot.id ? (
                  <div className="mt-2.5 space-y-2.5 rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)]/60 p-2.5">
                    <label className="block text-[11.5px] text-zinc-500">
                      群内称呼
                      <input
                        value={nickname}
                        onChange={(event) => setNickname(event.target.value)}
                        className="field mt-1 h-8 w-full rounded-lg border border-[var(--hairline)] bg-white px-2.5 text-[12.5px] text-zinc-800 focus:outline-none"
                      />
                    </label>
                    <div className="grid gap-2 sm:grid-cols-2">
                      <label className="block text-[11.5px] text-zinc-500">
                        何时回答
                        <select
                          value={respondTo}
                          onChange={(event) => setRespondTo(event.target.value as SharedBotRespondTo)}
                          className="field mt-1 h-8 w-full rounded-lg border border-[var(--hairline)] bg-white px-2 text-[12.5px] text-zinc-800 focus:outline-none"
                        >
                          <option value="mention_only">仅被 @ 时回答</option>
                          <option value="room_rules">按群默认规则回答</option>
                        </select>
                      </label>
                      <label className="block text-[11.5px] text-zinc-500">
                        能力范围
                        <select
                          value={capability}
                          onChange={(event) => setCapability(event.target.value as SharedBotCapability)}
                          className="field mt-1 h-8 w-full rounded-lg border border-[var(--hairline)] bg-white px-2 text-[12.5px] text-zinc-800 focus:outline-none"
                        >
                          <option value="safe">安全模式（推荐，无私人记忆/外部工具）</option>
                          <option value="full">完整能力（受限群聊工具，可能读取知识库）</option>
                        </select>
                      </label>
                    </div>
                    {capability === "full" ? (
                      <div className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-2 text-[11.5px] leading-5 text-amber-800">
                        完整能力会启用受限群聊工具集（只读知识库检索等），仍不会读取私聊或执行管理类工具；工具审批只发给你。
                      </div>
                    ) : null}
                    {respondTo === "room_rules" ? (
                      <label className="flex items-center gap-2 text-[12px] text-zinc-700">
                        <input type="checkbox" checked={allowHandoff} onChange={(event) => setAllowHandoff(event.target.checked)} />
                        允许其他 Bot 在回复中 @ 它时自动接龙（每个成员每帖最多一次，受群预算限制）
                      </label>
                    ) : null}
                    <div className="flex justify-end gap-2">
                      <button
                        type="button"
                        onClick={() => setEditId(null)}
                        className="h-8 rounded-lg px-3 text-[12px] text-zinc-600 hover:bg-black/[0.05]"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={busyId === bot.id}
                        onClick={() => void saveEdit(bot.id)}
                        className="h-8 rounded-lg bg-[var(--accent)] px-3 text-[12px] font-medium text-white disabled:opacity-50"
                      >
                        保存
                      </button>
                    </div>
                  </div>
                ) : null}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="mt-4">
        <div className="mb-1.5 text-[12px] font-semibold text-zinc-700">从我的主电脑邀请 Bot</div>
        {loading ? (
          <div className="px-1 py-2 text-[12px] text-zinc-400">正在读取你的 Bot…</div>
        ) : available.length === 0 ? (
          <div className="rounded-xl border border-dashed border-[var(--hairline)] px-3 py-3 text-[12px] text-zinc-500">
            {myBots.length === 0
              ? "没有找到主电脑上报的 Bot，请确认主电脑在线并已登录 Gateway。"
              : "你的 Bot 都已经在群里了。"}
          </div>
        ) : (
          <div className="space-y-1.5">
            {available.map((bot) => (
              <div key={bot.botId} className="flex items-center gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-2">
                <BotAvatar name={bot.name} seed={bot.botId} size={26} />
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[12.5px] font-medium text-zinc-800">{bot.name}</div>
                  <div className="truncate text-[11px] text-zinc-400">
                    {bot.purpose || "群成员"} · {bot.online ? "在线" : "离线（不可邀请）"}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={!bot.online || busyId === bot.botId}
                  onClick={() => void addBot(bot.botId)}
                  className="inline-flex items-center gap-1 rounded-lg bg-[var(--accent)] px-2.5 py-1.5 text-[11.5px] font-medium text-white transition disabled:opacity-40"
                >
                  <PlusIcon size={11} />
                  {busyId === bot.botId ? "邀请中…" : "带入群聊"}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {error ? <div className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-[12px] text-rose-700">{error}</div> : null}
    </DialogShell>
  );
}

// ── 弹窗：群设置 ─────────────────────────────────────────────────────────────

function RoomSettingsDialog({
  room,
  onClose,
  onChanged,
  onRemoved,
}: {
  room: SharedRoomTimelineView["room"];
  onClose: () => void;
  onChanged: () => void;
  onRemoved: () => void;
}) {
  const [name, setName] = useState(room.name);
  const [mode, setMode] = useState(room.replyMode.kind);
  const [defaultBotId, setDefaultBotId] = useState(
    room.replyMode.kind === "bot" ? room.replyMode.botMemberId : "",
  );
  const [handoffEnabled, setHandoffEnabled] = useState(room.autoHandoff.enabled);
  const [maxAutoTurns, setMaxAutoTurns] = useState(room.autoHandoff.maxAutoTurns);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const eligibleBots = room.members.filter(
    (m): m is Extract<SharedRoomMemberView, { kind: "bot" }> => m.kind === "bot" && m.respondTo === "room_rules",
  );
  const userMembers = room.members.filter(
    (m): m is Extract<SharedRoomMemberView, { kind: "user" }> => m.kind === "user" && !m.isMe,
  );
  const [transferTo, setTransferTo] = useState("");
  const [confirmDissolve, setConfirmDissolve] = useState(false);

  const save = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      const replyMode =
        mode === "bot"
          ? ({ kind: "bot", botMemberId: defaultBotId || eligibleBots[0]?.id || "" } as const)
          : mode === "all"
            ? ({ kind: "all" } as const)
            : ({ kind: "mentions" } as const);
      await gatewayApi.updateSharedRoom(room.id, {
        revision: room.revision,
        name: name.trim(),
        replyMode,
        autoHandoff: { enabled: handoffEnabled, maxAutoTurns },
      });
      onChanged();
      onClose();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const transfer = async (): Promise<void> => {
    if (!transferTo) return;
    setBusy(true);
    setError(null);
    try {
      await gatewayApi.transferSharedRoom(room.id, transferTo);
      onChanged();
      onClose();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  const dissolve = async (): Promise<void> => {
    setBusy(true);
    setError(null);
    try {
      await gatewayApi.dissolveSharedRoom(room.id);
      onRemoved();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DialogShell title="共享群聊设置" onClose={onClose}>
      <div className="space-y-4">
        <label className="block text-[12px] font-medium text-zinc-600">
          群聊名称
          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={48}
            className="field mt-1 h-9 w-full rounded-lg border border-[var(--hairline)] bg-white px-3 text-[13px] text-zinc-800 focus:outline-none"
          />
        </label>
        <div>
          <div className="text-[12px] font-medium text-zinc-600">没人被 @ 时谁回答</div>
          <div className="mt-1.5 space-y-1">
            {(
              [
                { value: "mentions", title: "仅 @ Bot 时才回答", hint: "@所有人 只提醒用户，不唤醒任何 Bot" },
                { value: "bot", title: "指定一个默认回答的 Bot", hint: "只有设置为“按群规则回答”的 Bot 可被选中" },
                { value: "all", title: "所有按群规则回答的 Bot", hint: "其他成员的 Bot 默认仅被 @ 时回答，不会被打扰" },
              ] as const
            ).map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => setMode(option.value)}
                className={
                  "flex w-full items-start gap-2 rounded-xl border px-3 py-2 text-left transition " +
                  (mode === option.value
                    ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_8%,var(--surface-1))]"
                    : "border-[var(--hairline)] bg-[var(--surface-1)] hover:bg-[var(--surface-2)]")
                }
              >
                <span
                  className={
                    "mt-1 h-3 w-3 shrink-0 rounded-full border " +
                    (mode === option.value ? "border-[var(--accent)] bg-[var(--accent)]" : "border-zinc-300 bg-white")
                  }
                />
                <span className="min-w-0">
                  <span className="block text-[12.5px] font-medium text-zinc-800">{option.title}</span>
                  <span className="block text-[11.5px] leading-5 text-zinc-500">{option.hint}</span>
                </span>
              </button>
            ))}
          </div>
          {mode === "bot" ? (
            eligibleBots.length === 0 ? (
              <div className="mt-2 text-[11.5px] text-amber-700">
                当前没有“按群规则回答”的 Bot。请先让 Bot 主人把 Bot 改成按群规则回答，或选择“仅 @ Bot 时才回答”。
              </div>
            ) : (
              <select
                value={defaultBotId || eligibleBots[0]?.id || ""}
                onChange={(event) => setDefaultBotId(event.target.value)}
                className="field mt-2 h-9 w-full rounded-lg border border-[var(--hairline)] bg-white px-2.5 text-[12.5px] text-zinc-800 focus:outline-none"
              >
                {eligibleBots.map((bot) => (
                  <option key={bot.id} value={bot.id}>
                    {bot.nickname}
                    {bot.ownerName ? `（${bot.ownerName} 的 Bot）` : ""}
                  </option>
                ))}
              </select>
            )
          ) : null}
          {mode === "all" ? (
            <div className="mt-2 text-[11.5px] leading-5 text-zinc-500">
              只会唤醒允许“按群规则回答”的 Bot（当前 {eligibleBots.length} 个）。其他成员的 Bot 默认仅被 @ 时回答。
            </div>
          ) : null}
        </div>

        <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)]/50 p-3">
          <label className="flex items-center gap-2 text-[12.5px] font-medium text-zinc-700">
            <input type="checkbox" checked={handoffEnabled} onChange={(event) => setHandoffEnabled(event.target.checked)} />
            允许 Bot 之间自动接龙
          </label>
          <div className="mt-2 flex items-center gap-2 text-[12px] text-zinc-600">
            每个帖子最多自动唤醒
            <select
              value={maxAutoTurns}
              disabled={!handoffEnabled}
              onChange={(event) => setMaxAutoTurns(Number(event.target.value))}
              className="field h-8 rounded-lg border border-[var(--hairline)] bg-white px-2 text-[12px] text-zinc-800 disabled:opacity-50"
            >
              {[2, 3, 5].map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
            次（同一 Bot 每帖最多一次）
          </div>
          <div className="mt-1.5 text-[11.5px] leading-5 text-zinc-500">
            只有 Bot 主人明确开启“允许自动接龙”且设置为按群规则回答的 Bot 才会参与；被 @ 的 Bot 需在线，离线只记录跳过、不会补发。
          </div>
        </div>

        <div className="rounded-xl border border-[var(--hairline)] p-3">
          <div className="text-[12px] font-medium text-zinc-700">转交群主（需对方接受）</div>
          <div className="mt-2 flex gap-2">
            <select
              value={transferTo}
              onChange={(event) => setTransferTo(event.target.value)}
              className="field h-9 min-w-0 flex-1 rounded-lg border border-[var(--hairline)] bg-white px-2.5 text-[12.5px] text-zinc-800 focus:outline-none"
            >
              <option value="">选择群内用户…</option>
              {userMembers.map((member) => (
                <option key={member.userId} value={member.userId}>
                  {member.nickname}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={!transferTo || busy}
              onClick={() => void transfer()}
              className="h-9 shrink-0 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-3 text-[12px] text-zinc-700 transition hover:bg-[var(--surface-2)] disabled:opacity-50"
            >
              {busy ? "发送中…" : "发送转交请求"}
            </button>
          </div>
        </div>

        <div className="rounded-xl border border-rose-200 bg-rose-50/50 p-3">
          <div className="text-[12px] font-medium text-rose-800">解散群聊</div>
          <div className="mt-1 text-[11.5px] leading-5 text-rose-700">
            解散后所有成员将无法再访问此群聊，正在执行的 Bot 任务会被停止。此操作不可撤销。
          </div>
          {confirmDissolve ? (
            <div className="mt-2 flex items-center gap-2">
              <button
                type="button"
                disabled={busy}
                onClick={() => void dissolve()}
                className="h-8 rounded-lg bg-rose-600 px-3 text-[12px] font-medium text-white disabled:opacity-50"
              >
                确认解散
              </button>
              <button
                type="button"
                onClick={() => setConfirmDissolve(false)}
                className="h-8 rounded-lg px-3 text-[12px] text-rose-700 hover:bg-rose-100"
              >
                取消
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmDissolve(true)}
              className="mt-2 h-8 rounded-lg border border-rose-300 bg-white px-3 text-[12px] font-medium text-rose-700 transition hover:bg-rose-50"
            >
              解散群聊…
            </button>
          )}
        </div>

        {error ? <div className="rounded-lg bg-rose-50 px-3 py-2 text-[12px] text-rose-700">{error}</div> : null}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="h-9 rounded-lg px-3 text-[12.5px] text-zinc-600 hover:bg-black/[0.05]">
            取消
          </button>
          <button
            type="button"
            disabled={busy || !name.trim()}
            onClick={() => void save()}
            className="h-9 rounded-lg bg-[var(--accent)] px-4 text-[12.5px] font-medium text-white transition disabled:opacity-50"
          >
            {busy ? "保存中…" : "保存设置"}
          </button>
        </div>
      </div>
    </DialogShell>
  );
}

export { MyBotsDialog, InviteFriendsDialog, RoomSettingsDialog, DialogShell };

// ── 共享群聊页面 ─────────────────────────────────────────────────────────────

export function SharedRoomPage({
  roomId,
  friends,
  initialAddBotOpen = false,
  onAddBotOpened,
  onClose,
  onOpenSidebar,
  sidebarCollapsed = false,
  onToggleSidebar,
  onRemoved,
  onOpenInviteCenter,
}: {
  roomId: string;
  friends?: Array<{ user: { id: string; name: string }; remark?: string }>;
  initialAddBotOpen?: boolean;
  onAddBotOpened?: () => void;
  onClose: () => void;
  onOpenSidebar?: () => void;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  onRemoved: () => void;
  onOpenInviteCenter?: () => void;
}) {
  const [view, setView] = useState<SharedRoomTimelineView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [text, setText] = useState("");
  const [sending, setSending] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [deltas, setDeltas] = useState<Record<string, string>>({});
  const [membersOpen, setMembersOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [inviteOpen, setInviteOpen] = useState(false);
  const [myBotsOpen, setMyBotsOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [mentionStart, setMentionStart] = useState<number | null>(null);
  const [mentionQuery, setMentionQuery] = useState("");
  const [mentionIndex, setMentionIndex] = useState(0);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pinnedRef = useRef(true);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewRef = useRef<SharedRoomTimelineView | null>(null);
  viewRef.current = view;
  const lastReadRef = useRef(0);
  const onRemovedRef = useRef(onRemoved);
  onRemovedRef.current = onRemoved;

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void (async () => {
        try {
          const next = await gatewayApi.sharedRoomTimeline(roomId, undefined, 60);
          const current = viewRef.current;
          if (current) {
            // 保留已加载的更早历史，只合并最新页
            const older = current.items.filter((item) => {
              const seq = item.kind === "post" ? item.post.seq : item.notice.seq;
              const oldestNew = next.items.length > 0 ? (next.items[0]!.kind === "post" ? next.items[0]!.post.seq : next.items[0]!.notice.seq) : Infinity;
              return seq < oldestNew;
            });
            const merged = [...older, ...next.items];
            setView({ ...next, items: merged, hasMore: older.length > 0 ? current.hasMore : next.hasMore });
          } else {
            setView(next);
          }
          setError(null);
        } catch (caught) {
          setError(errorMessage(caught));
        }
      })();
    }, 80);
  }, [roomId]);

  const fetchInitial = useCallback(async () => {
    try {
      const next = await gatewayApi.sharedRoomTimeline(roomId, undefined, 60);
      setView(next);
      setError(null);
      lastReadRef.current = 0;
      requestAnimationFrame(() => {
        const el = scrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoading(false);
    }
  }, [roomId]);

  useEffect(() => {
    void fetchInitial();
    return () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
    };
  }, [fetchInitial]);

  // 用户级 SSE：只处理当前群聊相关事件
  useEffect(() => {
    const source = new EventSource("/gateway-api/api/events");
    const onTimeline = (event: MessageEvent): void => {
      try {
        const data = JSON.parse(String(event.data)) as { roomId?: string };
        if (data.roomId === roomId) scheduleRefresh();
      } catch {
        scheduleRefresh();
      }
    };
    const onTurnDelta = (event: MessageEvent): void => {
      try {
        const data = JSON.parse(String(event.data)) as { roomId?: string; turnId?: string; delta?: string };
        if (data.roomId !== roomId || !data.turnId || !data.delta) return;
        const turnId = data.turnId;
        const delta = data.delta;
        setDeltas((current) => ({ ...current, [turnId]: (current[turnId] ?? "") + delta }));
      } catch {
        // ignore
      }
    };
    const onTurn = (event: MessageEvent): void => {
      try {
        const data = JSON.parse(String(event.data)) as { roomId?: string; turn?: { id: string; status?: string; text?: string } };
        if (data.roomId !== roomId) return;
        if (data.turn && (data.turn.status === "done" || data.turn.status === "failed" || data.turn.status === "stopped" || data.turn.status === "interrupted")) {
          const turnId = data.turn.id;
          setDeltas((current) => {
            if (!(turnId in current)) return current;
            const next = { ...current };
            delete next[turnId];
            return next;
          });
        }
        scheduleRefresh();
      } catch {
        scheduleRefresh();
      }
    };
    const onChanged = (event: MessageEvent): void => {
      try {
        const data = JSON.parse(String(event.data)) as { roomId?: string; removed?: boolean };
        if (data.roomId !== roomId) return;
        if (data.removed === true) {
          onRemovedRef.current();
          return;
        }
        scheduleRefresh();
      } catch {
        scheduleRefresh();
      }
    };
    const onInvite = (): void => {
      scheduleRefresh();
    };
    source.addEventListener("room.timeline", onTimeline);
    source.addEventListener("room.turn.delta", onTurnDelta);
    source.addEventListener("room.turn", onTurn);
    source.addEventListener("room.changed", onChanged);
    source.addEventListener("room.approval", onTimeline);
    source.addEventListener("room.invite", onInvite);
    return () => {
      source.removeEventListener("room.timeline", onTimeline);
      source.removeEventListener("room.turn.delta", onTurnDelta);
      source.removeEventListener("room.turn", onTurn);
      source.removeEventListener("room.changed", onChanged);
      source.removeEventListener("room.approval", onTimeline);
      source.removeEventListener("room.invite", onInvite);
      source.close();
    };
  }, [roomId, scheduleRefresh]);

  // 新消息到达且用户停在底部时自动跟随
  useEffect(() => {
    if (!view || !pinnedRef.current) return;
    requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
  }, [view?.lastSeq]);

  const hasPendingApproval = (view?.approvalsForMe?.length ?? 0) > 0;
  const hasActiveWork = useMemo(() => {
    if (!view) return false;
    return view.items.some(
      (item) =>
        item.kind === "post" &&
        item.post.turns.some(
          (turn) => turn.status === "running" || turn.status === "queued" || turn.status === "waiting_approval",
        ),
    );
  }, [view]);
  useEffect(() => {
    if (!hasActiveWork && !hasPendingApproval) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveWork, hasPendingApproval]);

  // 初始或新消息到达时，若停留在底部则标记已读
  useEffect(() => {
    if (!view) return;
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (nearBottom || pinnedRef.current) {
      pinnedRef.current = true;
      const through = view.lastSeq;
      if (through > lastReadRef.current) {
        lastReadRef.current = through;
        void gatewayApi.markSharedRoomRead(roomId, through).catch(() => undefined);
      }
    }
  }, [view, roomId]);

  // 首次打开自动弹出“我的 Bot”弹窗（邀请中心接受带 Bot 的邀请后）
  useEffect(() => {
    if (!initialAddBotOpen || !view) return;
    setMyBotsOpen(true);
    onAddBotOpened?.();
  }, [initialAddBotOpen, view, onAddBotOpened]);

  useEffect(() => {
    if (!membersOpen && !moreOpen) return;
    const close = (event: MouseEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-shared-popover]")) return;
      setMembersOpen(false);
      setMoreOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [membersOpen, moreOpen]);

  const room = view?.room ?? null;
  const users = room ? room.members.filter((m) => m.kind === "user") : [];
  const bots = room ? room.members.filter((m) => m.kind === "bot") : [];
  const myBotsCount = bots.filter((m) => m.isMine).length;

  const mentionCandidates = useMemo(() => {
    if (mentionStart === null || !room) return [];
    const query = mentionQuery.toLowerCase();
    const entries: Array<{ nickname: string; key: string; subtitle: string }> = [];
    if (query === "" || "所有人".includes(query) || "everyone".includes(query)) {
      entries.push({ nickname: "所有人", key: "__all", subtitle: "提醒群成员（不唤醒 Bot）" });
    }
    for (const member of room.members) {
      if (!member.nickname.toLowerCase().includes(query)) continue;
      entries.push({
        nickname: member.nickname,
        key: member.id,
        subtitle: member.kind === "bot" ? `${member.ownerName} 的 Bot` : member.isMe ? "我" : "群成员",
      });
    }
    return entries.slice(0, 12);
  }, [mentionStart, mentionQuery, room]);

  const updateMention = (value: string, cursor: number): void => {
    const before = value.slice(0, cursor);
    const match = /(^|[\s\n])@([^\s@]{0,24})$/.exec(before);
    if (!match) {
      setMentionStart(null);
      setMentionQuery("");
      return;
    }
    setMentionStart(cursor - match[2]!.length - 1);
    setMentionQuery(match[2]!);
    setMentionIndex(0);
  };

  const applyMention = (nickname: string): void => {
    if (mentionStart === null) return;
    const el = textareaRef.current;
    const cursor = el?.selectionStart ?? text.length;
    const next = text.slice(0, mentionStart) + "@" + nickname + " " + text.slice(cursor);
    setText(next);
    setMentionStart(null);
    setMentionQuery("");
    requestAnimationFrame(() => {
      const pos = mentionStart + nickname.length + 2;
      el?.focus();
      el?.setSelectionRange(pos, pos);
    });
  };

  const submit = async (): Promise<void> => {
    const body = text.trim();
    if (!body || sending || !room) return;
    setSending(true);
    setComposerError(null);
    setText("");
    setMentionStart(null);
    setMentionQuery("");
    if (textareaRef.current) textareaRef.current.style.height = "auto";
    try {
      await gatewayApi.postSharedRoomMessage(roomId, body, newId());
      pinnedRef.current = true;
      scheduleRefresh();
    } catch (caught) {
      setText(body);
      setComposerError(errorMessage(caught));
    } finally {
      setSending(false);
    }
  };

  const loadEarlier = async (): Promise<void> => {
    if (!view?.oldestSeq || loadingEarlier) return;
    setLoadingEarlier(true);
    try {
      const el = scrollRef.current;
      const prevHeight = el?.scrollHeight ?? 0;
      const previousTop = el?.scrollTop ?? 0;
      const older = await gatewayApi.sharedRoomTimeline(roomId, view.oldestSeq, 30);
      setView((current) => {
        if (!current) return current;
        const seen = new Set(current.items.map((item) => (item.kind === "post" ? `p:${item.post.id}` : `n:${item.notice.id}`)));
        const extra = older.items.filter((item) =>
          item.kind === "post" ? !seen.has(`p:${item.post.id}`) : !seen.has(`n:${item.notice.id}`),
        );
        return { ...current, items: [...extra, ...current.items], hasMore: older.hasMore, oldestSeq: older.oldestSeq };
      });
      requestAnimationFrame(() => {
        if (!el) return;
        el.scrollTop = el.scrollHeight - prevHeight + previousTop;
      });
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setLoadingEarlier(false);
    }
  };

  const resolveApproval = async (id: string, approved: boolean): Promise<void> => {
    setApprovalBusy(true);
    try {
      await gatewayApi.resolveSharedRoomApproval(id, approved);
      scheduleRefresh();
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setApprovalBusy(false);
    }
  };

  const stopTurn = async (turnId: string): Promise<void> => {
    try {
      await gatewayApi.stopSharedRoomTurn(roomId, turnId);
      scheduleRefresh();
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  const retryTurn = async (turnId: string): Promise<void> => {
    try {
      await gatewayApi.retrySharedRoomTurn(roomId, turnId);
      scheduleRefresh();
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  const leaveRoom = async (): Promise<void> => {
    try {
      await gatewayApi.leaveSharedRoom(roomId);
      onRemoved();
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  const stopAll = async (): Promise<void> => {
    if (!view) return;
    const turnIds: string[] = [];
    for (const item of view.items) {
      if (item.kind !== "post") continue;
      for (const turn of item.post.turns) {
        if (turn.canStop) turnIds.push(turn.id);
      }
    }
    if (turnIds.length === 0) return;
    try {
      for (const turnId of turnIds) {
        await gatewayApi.stopSharedRoomTurn(roomId, turnId).catch(() => undefined);
      }
      scheduleRefresh();
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  const removeBot = async (botMemberId: string): Promise<void> => {
    try {
      await gatewayApi.removeSharedRoomBot(roomId, botMemberId);
      scheduleRefresh();
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  const removeUser = async (userId: string): Promise<void> => {
    try {
      await gatewayApi.removeSharedRoomMember(roomId, userId);
      scheduleRefresh();
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  const requestBot = async (userId: string): Promise<void> => {
    try {
      await gatewayApi.requestSharedBotInvite(roomId, userId);
      setError(null);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  };

  const headerSummary = (() => {
    if (!room) return "正在加载…";
    const pendingMine = view?.approvalsForMe?.length ?? 0;
    const pendingOther = view?.items.some(
      (item) => item.kind === "post" && item.post.turns.some((turn) => turn.status === "waiting_approval" && !turn.isMine),
    );
    const running = view?.items.some(
      (item) => item.kind === "post" && item.post.turns.some((turn) => turn.status === "running" || turn.status === "queued"),
    );
    if (pendingMine > 0) return `共享群聊 · 等待你批准（${pendingMine}）`;
    if (pendingOther) return "共享群聊 · 等待其他 Bot 主人批准";
    if (running) return "共享群聊 · Bot 处理中…";
    return `共享群聊 · ${users.length} 位用户 · ${bots.length} 个 Bot`;
  })();

  return (
    <div
      className="absolute inset-0 z-20 flex min-h-0 min-w-0 flex-col bg-[var(--canvas)] text-zinc-900"
      data-testid="shared-room-page"
    >
      <header className="titlebar desktop-drag relative z-30 flex shrink-0 flex-col border-b border-[var(--hairline)] bg-[var(--canvas)]/95 px-3 backdrop-blur sm:px-5">
        <div className="mx-auto flex min-h-[54px] w-full max-w-[1000px] items-center gap-2.5 py-2">
          <button
            type="button"
            onClick={() => (onToggleSidebar ? onToggleSidebar() : onOpenSidebar?.())}
            aria-label={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
            title={sidebarCollapsed ? "展开侧栏（Ctrl/⌘+B）" : "收起侧栏（Ctrl/⌘+B）"}
            className="desktop-no-drag flex h-8 w-8 items-center justify-center rounded-lg text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-900"
          >
            <span className="md:hidden">
              <MenuIcon size={16} />
            </span>
            <span className="hidden md:inline-flex">
              {sidebarCollapsed ? <PanelLeftOpenIcon size={16} /> : <PanelLeftCloseIcon size={16} />}
            </span>
          </button>
          {room ? <SharedRoomAvatar room={room} size={32} /> : <span className="h-8 w-8 rounded-xl bg-[var(--surface-3)]" />}
          <div className="min-w-0 flex-1">
            <button
              type="button"
              onClick={onClose}
              title="返回私聊（也可在侧栏选择）"
              className="desktop-no-drag flex max-w-full items-center gap-1.5 text-left text-[14.5px] font-semibold tracking-tight text-zinc-900 hover:text-zinc-600"
            >
              <span className="truncate">{room?.name ?? "共享群聊"}</span>
              <span className="shrink-0 rounded-full bg-sky-500/10 px-1.5 py-px text-[10px] font-medium text-sky-700">
                共享
              </span>
            </button>
            <div className="truncate text-[11.5px] leading-4 text-zinc-500">{headerSummary}</div>
          </div>
          {room ? (
            <div className="desktop-no-drag relative flex items-center gap-1" data-shared-popover>
              {room.myRole === "owner" && hasActiveWork ? (
                <button
                  type="button"
                  onClick={() => void stopAll()}
                  className="hidden h-8 items-center gap-1 rounded-lg px-2 text-[12px] text-zinc-600 transition hover:bg-rose-50 hover:text-rose-700 sm:flex"
                >
                  <StopIcon size={11} />
                  停止全部
                </button>
              ) : null}
              {room.myRole === "owner" ? (
                <button
                  type="button"
                  onClick={() => {
                    setInviteOpen(true);
                    setMembersOpen(false);
                    setMoreOpen(false);
                  }}
                  className="hidden h-8 items-center gap-1 rounded-lg px-2.5 text-[12px] text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-800 sm:flex"
                >
                  <PlusIcon size={12} />
                  邀请
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => {
                  setMembersOpen((value) => !value);
                  setMoreOpen(false);
                }}
                aria-label="群成员"
                aria-expanded={membersOpen}
                className="flex h-8 items-center gap-1 rounded-full border border-[var(--hairline)] bg-[var(--surface-1)] px-2 transition hover:bg-[var(--surface-2)]"
              >
                <span className="flex -space-x-1.5">
                  {room.members.slice(0, 3).map((member) => (
                    <span
                      key={member.id}
                      className="flex h-[22px] w-[22px] items-center justify-center rounded-full bg-[var(--surface-3)] text-[10px] font-medium text-zinc-600 ring-2 ring-[var(--surface-1)]"
                    >
                      {member.nickname.slice(0, 1)}
                    </span>
                  ))}
                </span>
                <span className="pr-0.5 text-[10.5px] text-zinc-500">{room.members.length}</span>
                <ChevronDownIcon size={10} className="text-zinc-400" />
              </button>
              <button
                type="button"
                onClick={() => {
                  setMoreOpen((value) => !value);
                  setMembersOpen(false);
                }}
                aria-label="更多"
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
              >
                <MoreIcon size={15} />
              </button>
              {membersOpen ? (
                <MembersPopover
                  room={room}
                  onClose={() => setMembersOpen(false)}
                  onOpenSettings={() => setSettingsOpen(true)}
                  onOpenMyBots={() => setMyBotsOpen(true)}
                  onRemoveBot={(id) => void removeBot(id)}
                  onRemoveUser={(id) => void removeUser(id)}
                  onRequestBot={(id) => void requestBot(id)}
                />
              ) : null}
              {moreOpen ? (
                <div className="menu-popover absolute right-0 top-full z-50 mt-1 w-[210px] p-1.5" role="menu">
                  <button
                    type="button"
                    onClick={() => {
                      setMoreOpen(false);
                      setMyBotsOpen(true);
                    }}
                    className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-zinc-700 hover:bg-black/[0.04]"
                  >
                    <SettingsIcon size={13} />
                    我的 Bot 在群里{myBotsCount > 0 ? `（${myBotsCount}）` : ""}
                  </button>
                  {onOpenInviteCenter ? (
                    <button
                      type="button"
                      onClick={() => {
                        setMoreOpen(false);
                        onOpenInviteCenter();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-zinc-700 hover:bg-black/[0.04]"
                    >
                      <PlusIcon size={13} />
                      邀请中心
                    </button>
                  ) : null}
                  {room.myRole === "owner" ? (
                    <>
                      <button
                        type="button"
                        onClick={() => {
                          setMoreOpen(false);
                          setInviteOpen(true);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-zinc-700 hover:bg-black/[0.04]"
                      >
                        <PlusIcon size={13} />
                        邀请好友入群
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setMoreOpen(false);
                          setSettingsOpen(true);
                        }}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-zinc-700 hover:bg-black/[0.04]"
                      >
                        <SettingsIcon size={13} />
                        群聊设置
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        setMoreOpen(false);
                        void leaveRoom();
                      }}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-rose-600 hover:bg-rose-50"
                    >
                      <XIcon size={13} />
                      退出群聊
                    </button>
                  )}
                </div>
              ) : null}
            </div>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭群聊"
            title="关闭群聊"
            className="desktop-no-drag flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
          >
            <XIcon size={16} />
          </button>
        </div>
      </header>

      {/* 时间线 */}
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-y-auto px-3 py-4 sm:px-5"
        onScroll={(event) => {
          const el = event.currentTarget;
          pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
        }}
      >
        <div className="mx-auto w-full max-w-[1000px]">
          {loading ? (
            <div className="py-10 text-center text-[12.5px] text-zinc-400">正在加载群聊…</div>
          ) : error && !view ? (
            <div className="mx-auto mt-8 max-w-md rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-center text-[12.5px] text-rose-700">
              {error}
            </div>
          ) : view && room ? (
            <>
              {view.hasMore ? (
                <div className="mb-3 text-center">
                  <button
                    type="button"
                    disabled={loadingEarlier}
                    onClick={() => void loadEarlier()}
                    className="rounded-full border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-1 text-[11.5px] text-zinc-500 transition hover:bg-[var(--surface-2)] disabled:opacity-50"
                  >
                    {loadingEarlier ? "加载中…" : "加载更早消息"}
                  </button>
                </div>
              ) : null}
              {room.myJoinedSeq > 0 ? (
                <div className="mb-3 flex items-center justify-center gap-2 text-[11px] text-zinc-400">
                  <span className="h-px flex-1 bg-[var(--hairline)]" />
                  <span className="inline-flex items-center gap-1 rounded-full bg-[var(--surface-2)] px-2.5 py-1">
                    <LockIcon size={10} />
                    仅显示你加入群聊（#{room.myJoinedSeq}）之后的消息
                  </span>
                  <span className="h-px flex-1 bg-[var(--hairline)]" />
                </div>
              ) : null}
              {view.items.length === 0 ? (
                <div className="mx-auto mt-12 max-w-md rounded-2xl border border-dashed border-[var(--hairline)] px-4 py-6 text-center">
                  <div className="text-[13px] font-medium text-zinc-700">还没有消息</div>
                  <div className="mt-1 text-[12px] leading-5 text-zinc-500">
                    这是共享群聊：可以邀请好友和各自的 Bot。直接发消息即可开始群聊；@Bot 明确唤醒它，@所有人 只提醒成员、不唤醒 Bot。
                  </div>
                </div>
              ) : null}
              <div className="space-y-3">
                {view.items.map((item) => {
                  if (item.kind === "notice") {
                    return (
                      <div key={`notice:${item.notice.id}`} className="flex items-center justify-center">
                        <span className="rounded-full bg-[var(--surface-2)] px-2.5 py-0.5 text-[11px] text-zinc-500">
                          {item.notice.text}
                        </span>
                      </div>
                    );
                  }
                  const post = item.post;
                  return (
                    <div
                      key={`post:${post.id}`}
                      className="rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5 shadow-[0_1px_2px_rgba(0,0,0,0.02)]"
                      data-shared-post={post.id}
                    >
                      <div className="flex items-center gap-2">
                        {post.author.kind === "user" ? (
                          <span className="flex h-7 w-7 items-center justify-center rounded-full bg-[var(--surface-3)] text-[11px] font-medium text-zinc-600">
                            {post.author.name.slice(0, 1)}
                          </span>
                        ) : (
                          <BotAvatar name={post.author.botName} seed={post.author.botId} size={26} />
                        )}
                        <span className="text-[12.5px] font-semibold text-zinc-800">
                          {post.author.kind === "user" ? post.author.name : post.author.botName}
                        </span>
                        {post.author.kind === "user" && post.author.isOwner ? (
                          <span className="rounded-full bg-amber-500/15 px-1.5 py-px text-[10px] font-medium text-amber-700">群主</span>
                        ) : null}
                        {post.author.kind === "user" && post.author.isMe ? (
                          <span className="text-[11px] text-zinc-400">我</span>
                        ) : null}
                        <span className="ml-auto text-[11px] text-zinc-400">{hhmm(post.createdAt)}</span>
                      </div>
                      <div className="mt-1.5 pl-0 sm:pl-9">
                        <MarkdownBody
                          text={post.text}
                          botId={post.author.kind === "bot" ? post.author.botId : "shared-room"}
                          streaming={false}
                          className="markdown break-words text-[14px] leading-7 text-zinc-900"
                        />
                        {post.turns.map((turn) => {
                          const approval = view.approvalsForMe?.find((entry) => entry.turnId === turn.id);
                          return (
                            <SharedTurnItem
                              key={turn.id}
                              turn={turn}
                              approval={approval}
                              now={now}
                              delta={deltas[turn.id]}
                              approvalBusy={approvalBusy}
                              onResolveApproval={(id, approved) => void resolveApproval(id, approved)}
                              onStop={(id) => void stopTurn(id)}
                              onRetry={(id) => void retryTurn(id)}
                            />
                          );
                        })}
                      </div>
                    </div>
                  );
                })}
              </div>
              {error ? (
                <div className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-[12px] text-rose-700">{error}</div>
              ) : null}
            </>
          ) : null}
        </div>
      </div>

      {/* 输入区 */}
      {room && view ? (
        <div className="shrink-0 border-t border-[var(--hairline)] bg-[var(--canvas)]/95 px-3 pb-[max(12px,env(safe-area-inset-bottom))] pt-3 backdrop-blur sm:px-5">
          <div className="mx-auto w-full max-w-[1000px]">
            <div className="relative rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] p-2 shadow-sm">
              {mentionCandidates.length > 0 ? (
                <div className="menu-popover absolute bottom-full left-0 z-50 mb-2 max-h-56 w-[260px] overflow-y-auto p-1.5">
                  {mentionCandidates.map((candidate, index) => (
                    <button
                      key={candidate.key}
                      type="button"
                      onMouseDown={(event) => {
                        event.preventDefault();
                        applyMention(candidate.nickname);
                      }}
                      className={
                        "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left " +
                        (index === mentionIndex ? "bg-black/[0.05]" : "hover:bg-black/[0.04]")
                      }
                    >
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[var(--surface-3)] text-[10.5px] font-medium text-zinc-600">
                        {candidate.nickname.slice(0, 1)}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[12px] text-zinc-800">@{candidate.nickname}</span>
                        <span className="block truncate text-[10.5px] text-zinc-400">{candidate.subtitle}</span>
                      </span>
                    </button>
                  ))}
                </div>
              ) : null}
              <textarea
                ref={textareaRef}
                value={text}
                rows={1}
                onChange={(event) => {
                  const value = event.target.value;
                  setText(value);
                  setComposerError(null);
                  const el = event.target;
                  el.style.height = "auto";
                  el.style.height = Math.min(200, el.scrollHeight) + "px";
                  updateMention(value, el.selectionStart ?? value.length);
                }}
                onClick={(event) => {
                  const el = event.currentTarget;
                  updateMention(text, el.selectionStart ?? text.length);
                }}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (mentionCandidates.length > 0) {
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      setMentionIndex((current) => (current + 1) % mentionCandidates.length);
                      return;
                    }
                    if (event.key === "ArrowUp") {
                      event.preventDefault();
                      setMentionIndex((current) => (current - 1 + mentionCandidates.length) % mentionCandidates.length);
                      return;
                    }
                    if (event.key === "Enter" || event.key === "Tab") {
                      event.preventDefault();
                      const candidate = mentionCandidates[Math.min(mentionIndex, mentionCandidates.length - 1)];
                      if (candidate) applyMention(candidate.nickname);
                      return;
                    }
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setMentionStart(null);
                      setMentionQuery("");
                      return;
                    }
                  }
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    void submit();
                  }
                }}
                placeholder="发消息… 输入 @ 提及成员或 Bot（@所有人 只提醒不唤醒 Bot）"
                aria-label="共享群聊输入框"
                className="block max-h-48 min-h-[28px] w-full resize-none bg-transparent px-1.5 py-1 text-[14px] leading-6 text-zinc-900 placeholder:text-zinc-400 focus:outline-none"
              />
              <div className="mt-1 flex items-center gap-2">
                <span className="min-w-0 flex-1 truncate pl-1 text-[11px] text-zinc-400">
                  仅支持文字消息 · 其他成员的 Bot 默认安全模式、仅被 @ 时回答
                </span>
                <button
                  type="button"
                  disabled={!text.trim() || sending}
                  onClick={() => void submit()}
                  aria-label="发送"
                  className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--accent)] text-white transition hover:opacity-90 disabled:opacity-40"
                >
                  <ArrowUpIcon size={14} />
                </button>
              </div>
            </div>
            {composerError ? (
              <div className="mt-1.5 px-1 text-[11.5px] text-rose-600">{composerError}</div>
            ) : null}
          </div>
        </div>
      ) : null}

      {room && inviteOpen ? (
        <InviteFriendsDialog
          room={room}
          friends={friends ?? []}
          onClose={() => setInviteOpen(false)}
          onDone={() => {
            setInviteOpen(false);
            scheduleRefresh();
          }}
        />
      ) : null}
      {room && myBotsOpen ? (
        <MyBotsDialog room={room} onClose={() => setMyBotsOpen(false)} onChanged={scheduleRefresh} />
      ) : null}
      {room && settingsOpen ? (
        <RoomSettingsDialog
          room={room}
          onClose={() => setSettingsOpen(false)}
          onChanged={scheduleRefresh}
          onRemoved={() => {
            setSettingsOpen(false);
            onRemoved();
          }}
        />
      ) : null}
    </div>
  );
}

export type { SharedRoomSummary };
