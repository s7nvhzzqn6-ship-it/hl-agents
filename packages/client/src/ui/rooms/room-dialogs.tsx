import { useEffect, useMemo, useState } from "react";
import type { RoomCandidateBot, RoomCreateInput, RoomReplyMode, RoomView } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { BotAvatar } from "../bot-avatar.tsx";
import { CheckIcon, PlusIcon, TrashIcon, XIcon } from "../icons.tsx";
import { RoomFaceTile } from "./room-face.tsx";

const MAX_NICK = 24;
const RESERVED = new Set(["所有人", "everyone", "all"]);

function validateNickname(raw: string, others: string[]): string | null {
  const value = raw.replace(/\s+/g, " ").trim();
  if (!value) return "群内称呼不能为空";
  if ([...value].length > MAX_NICK) return `群内称呼不能超过 ${MAX_NICK} 个字符`;
  if (value.includes("@")) return "群内称呼不能包含 @";
  if (RESERVED.has(value.toLowerCase())) return "该名称为保留词，请换一个";
  if (others.some((item) => item.toLowerCase() === value.toLowerCase())) return "群内称呼重复";
  return null;
}

function DialogShell({
  title,
  onClose,
  children,
  widthClass = "max-w-[600px]",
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
      className="fixed inset-0 z-[70] flex items-end justify-center bg-black/30 backdrop-blur-[2px] sm:items-center sm:p-6"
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

function CandidateRow({
  bot,
  selected,
  onClick,
}: {
  bot: RoomCandidateBot;
  selected: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      disabled={!bot.available && !selected}
      onClick={onClick}
      className={
        "flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left transition " +
        (selected ? "bg-[color-mix(in_srgb,var(--accent)_10%,transparent)]" : "hover:bg-black/[0.04]") +
        (!bot.available ? " opacity-50" : "")
      }
    >
      <BotAvatar name={bot.name} seed={bot.id} avatar={bot.avatar as never} size={28} />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className="truncate text-[13px] font-medium text-zinc-800">{bot.name}</span>
          {bot.primary ? (
            <span className="rounded-full bg-black/[0.06] px-1.5 py-px text-[10px] text-zinc-500">主 Bot</span>
          ) : null}
          {!bot.available ? (
            <span className="rounded-full bg-amber-500/10 px-1.5 py-px text-[10px] text-amber-700">
              {bot.status === "paused" ? "已暂停" : "不可用"}
            </span>
          ) : null}
        </span>
        <span className="mt-0.5 block truncate text-[11.5px] text-zinc-500">
          {bot.purpose || bot.group || "群成员"}
        </span>
      </span>
      <span
        className={
          "flex h-5 w-5 shrink-0 items-center justify-center rounded-md border " +
          (selected
            ? "border-[var(--accent)] bg-[var(--accent)] text-white"
            : "border-black/15 bg-white text-transparent")
        }
      >
        <CheckIcon size={11} />
      </span>
    </button>
  );
}

export function CreateRoomDialog({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (room: RoomView) => void;
}) {
  const [bots, setBots] = useState<RoomCandidateBot[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [name, setName] = useState("");
  const [members, setMembers] = useState<Array<{ botId: string; nickname: string }>>([]);
  const [replyKind, setReplyKind] = useState<"bot" | "mentions" | "all">("bot");
  const [defaultBotId, setDefaultBotId] = useState("");
  const [autoEnabled, setAutoEnabled] = useState(true);
  const [maxAuto, setMaxAuto] = useState<number | null>(3);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void api
      .roomCandidates()
      .then((result) => {
        if (!alive) return;
        setBots(result.bots);
      })
      .catch((caught) => {
        if (alive) setError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  const byId = useMemo(() => new Map(bots.map((bot) => [bot.id, bot])), [bots]);
  const filteredBots = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return bots;
    return bots.filter(
      (bot) =>
        bot.name.toLowerCase().includes(q) ||
        bot.id.toLowerCase().includes(q) ||
        (bot.purpose ?? "").toLowerCase().includes(q),
    );
  }, [bots, search]);

  const toggleMember = (bot: RoomCandidateBot): void => {
    setMembers((current) => {
      if (current.some((member) => member.botId === bot.id)) {
        const next = current.filter((member) => member.botId !== bot.id);
        if (defaultBotId === bot.id) setDefaultBotId(next[0]?.botId ?? "");
        return next;
      }
      if (current.length >= 32) return current;
      const next = [...current, { botId: bot.id, nickname: bot.name.slice(0, MAX_NICK) }];
      if (!defaultBotId) setDefaultBotId(bot.id);
      return next;
    });
  };

  const setNameFor = (botId: string, value: string): void => {
    setMembers((current) => current.map((member) => (member.botId === botId ? { ...member, nickname: value } : member)));
  };

  const nicknameError = useMemo(() => {
    for (let index = 0; index < members.length; index += 1) {
      const others = members.filter((_, i) => i !== index).map((member) => member.nickname);
      const problem = validateNickname(members[index]!.nickname, others);
      if (problem) return `${members[index]!.nickname || "成员"}：${problem}`;
    }
    return null;
  }, [members]);

  const canSubmit =
    !saving &&
    name.trim().length > 0 &&
    members.length >= 2 &&
    !nicknameError &&
    (replyKind !== "bot" || Boolean(defaultBotId) && members.some((member) => member.botId === defaultBotId));

  const submit = async (): Promise<void> => {
    if (!canSubmit) return;
    setSaving(true);
    setError(null);
    try {
      const replyMode: RoomReplyMode =
        replyKind === "bot"
          ? { kind: "bot", botId: defaultBotId }
          : replyKind === "mentions"
            ? { kind: "mentions" }
            : { kind: "all" };
      const input: RoomCreateInput = {
        name: name.trim(),
        members: members.map((member) => ({ botId: member.botId, nickname: member.nickname.replace(/\s+/g, " ").trim() })),
        replyMode,
        autoHandoff: { enabled: autoEnabled, maxAutoTurns: maxAuto },
      };
      const result = await api.createRoom(input);
      onCreated(result.room);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  };

  const selectedBots = members
    .map((member) => {
      const bot = byId.get(member.botId);
      return bot ? { botId: bot.id, nickname: member.nickname || bot.name, avatar: bot.avatar } : null;
    })
    .filter((item): item is { botId: string; nickname: string; avatar: unknown } => Boolean(item));

  return (
    <DialogShell title="新建群聊" onClose={onClose}>
      <div className="flex items-center gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5">
        <RoomFaceTile members={selectedBots} size={38} />
        <div className="min-w-0 flex-1">
          <input
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
            placeholder="群聊名称，例如：发布小组"
            maxLength={48}
            aria-label="群聊名称"
            className="h-8 w-full rounded-lg border border-transparent bg-transparent px-1 text-[14px] font-semibold text-zinc-900 placeholder:font-normal placeholder:text-zinc-400 focus:border-[var(--hairline-strong)] focus:bg-white focus:outline-none"
          />
          <div className="px-1 text-[11.5px] text-zinc-500">
            {members.length} 位成员 · 至少 2 位活跃 Bot
          </div>
        </div>
      </div>

      <div className="mt-4 grid min-h-0 gap-4 sm:grid-cols-[1fr_1fr]">
        <section className="flex min-h-0 flex-col">
          <div className="mb-1.5 text-[12px] font-medium text-zinc-600">选择成员</div>
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="搜索 Bot 名称或职责…"
            aria-label="搜索 Bot"
            className="field mb-1.5 h-8 w-full rounded-lg border border-[var(--hairline)] bg-white px-2.5 text-[12px] text-zinc-800 placeholder:text-zinc-400 focus:outline-none"
          />
          <div className="thin-scroll max-h-[220px] space-y-0.5 overflow-y-auto rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-1">
            {loading ? (
              <div className="px-2 py-3 text-[12px] text-zinc-500">正在加载 Bot…</div>
            ) : filteredBots.length === 0 ? (
              <div className="px-2 py-3 text-[12px] text-zinc-500">没有可选的 Bot</div>
            ) : (
              filteredBots.map((bot) => (
                <CandidateRow
                  key={bot.id}
                  bot={bot}
                  selected={members.some((member) => member.botId === bot.id)}
                  onClick={() => toggleMember(bot)}
                />
              ))
            )}
          </div>
        </section>

        <section className="flex min-h-0 flex-col">
          <div className="mb-1.5 text-[12px] font-medium text-zinc-600">已选成员与群内称呼</div>
          <div className="thin-scroll max-h-[252px] space-y-1.5 overflow-y-auto rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-1.5">
            {members.length === 0 ? (
              <div className="px-2 py-4 text-center text-[12px] text-zinc-500">从左侧选择至少 2 位 Bot</div>
            ) : (
              members.map((member) => {
                const bot = byId.get(member.botId);
                return (
                  <div key={member.botId} className="flex items-center gap-2 rounded-lg bg-white px-2 py-1.5 ring-1 ring-black/[0.05]">
                    <BotAvatar name={bot?.name ?? member.botId} seed={member.botId} avatar={bot?.avatar as never} size={24} />
                    <input
                      value={member.nickname}
                      onChange={(event) => setNameFor(member.botId, event.target.value)}
                      maxLength={MAX_NICK}
                      aria-label={`${member.botId} 的群内称呼`}
                      className="h-7 min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1.5 text-[12.5px] text-zinc-800 focus:border-[var(--hairline-strong)] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => toggleMember({ id: member.botId } as RoomCandidateBot)}
                      aria-label="移除成员"
                      className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 hover:bg-black/[0.05] hover:text-zinc-700"
                    >
                      <XIcon size={11} />
                    </button>
                  </div>
                );
              })
            )}
          </div>
          {nicknameError ? <div className="mt-1 text-[11.5px] text-rose-600">{nicknameError}</div> : null}
        </section>
      </div>

      <div className="mt-4 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-3">
        <div className="text-[12px] font-medium text-zinc-600">没人被 @ 时谁回答</div>
        <div className="mt-2 grid gap-1.5 sm:grid-cols-3">
          {(
            [
              { kind: "bot", label: "指定成员回答", hint: "没 @ 人时由默认成员回答" },
              { kind: "mentions", label: "仅被 @ 时回答", hint: "消息必须 @ 一位成员" },
              { kind: "all", label: "全部成员回答", hint: "每条消息唤醒所有人" },
            ] as const
          ).map((option) => {
            const active = replyKind === option.kind;
            return (
              <button
                key={option.kind}
                type="button"
                onClick={() => setReplyKind(option.kind)}
                className={
                  "rounded-lg border px-2.5 py-2 text-left transition " +
                  (active
                    ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_8%,var(--surface-1))]"
                    : "border-[var(--hairline)] hover:bg-[var(--surface-2)]")
                }
              >
                <div className="text-[12.5px] font-medium text-zinc-800">{option.label}</div>
                <div className="mt-0.5 text-[11px] leading-4 text-zinc-500">{option.hint}</div>
              </button>
            );
          })}
        </div>
        {replyKind === "bot" ? (
          <div className="mt-2 flex items-center gap-2">
            <label htmlFor="room-create-default-bot" className="text-[12px] text-zinc-500">默认回答者</label>
            <select
              id="room-create-default-bot"
              value={defaultBotId}
              onChange={(event) => setDefaultBotId(event.target.value)}
              className="h-8 rounded-lg border border-[var(--hairline)] bg-white px-2 text-[12.5px] text-zinc-800"
            >
              {members.map((member) => (
                <option key={member.botId} value={member.botId}>
                  {member.nickname || byId.get(member.botId)?.name || member.botId}
                </option>
              ))}
            </select>
          </div>
        ) : null}

        <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[var(--hairline)] pt-3">
          <button
            type="button"
            role="switch"
            aria-checked={autoEnabled}
            onClick={() => setAutoEnabled((value) => !value)}
            className={
              "relative h-5 w-9 rounded-full transition " +
              (autoEnabled ? "bg-[var(--accent)]" : "bg-black/15")
            }
          >
            <span
              className={
                "absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition " +
                (autoEnabled ? "left-[18px]" : "left-0.5")
              }
            />
          </button>
          <span className="text-[12.5px] font-medium text-zinc-700">允许成员互相 @（自动接龙）</span>
          <select
            value={maxAuto === null ? "null" : String(maxAuto)}
            onChange={(event) => setMaxAuto(event.target.value === "null" ? null : Number(event.target.value))}
            disabled={!autoEnabled}
            aria-label="自动接龙次数上限"
            className="ml-auto h-7 rounded-lg border border-[var(--hairline)] bg-white px-1.5 text-[11.5px] text-zinc-700 disabled:opacity-50"
          >
            <option value="2">每条最多 2 次</option>
            <option value="3">每条最多 3 次</option>
            <option value="5">每条最多 5 次</option>
            <option value="null">不限次数（每人一次）</option>
          </select>
          <div className="w-full text-[11px] leading-4 text-zinc-500">
            每个成员在同一条用户消息里最多被自动唤醒一次；达到上限后可在消息下方手动唤醒。
          </div>
        </div>
      </div>

      {error ? <div className="mt-3 rounded-lg bg-rose-50 px-3 py-2 text-[12px] text-rose-700">{error}</div> : null}
      <div className="mt-4 flex items-center justify-end gap-2">
        <button
          type="button"
          onClick={onClose}
          className="h-9 rounded-lg px-3 text-[12.5px] text-zinc-600 transition hover:bg-black/[0.05]"
        >
          取消
        </button>
        <button
          type="button"
          disabled={!canSubmit}
          onClick={() => void submit()}
          className="h-9 rounded-lg bg-[var(--accent)] px-4 text-[12.5px] font-medium text-[var(--accent-text)] transition hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-40"
        >
          {saving ? "正在创建…" : "创建群聊"}
        </button>
      </div>
    </DialogShell>
  );
}

export function RoomSettingsDialog({
  room,
  onClose,
  onSaved,
  onDeleted,
}: {
  room: RoomView;
  onClose: () => void;
  onSaved: (room: RoomView) => void;
  onDeleted: (roomId: string) => void;
}) {
  const [bots, setBots] = useState<RoomCandidateBot[]>([]);
  const [name, setName] = useState(room.name);
  const [members, setMembers] = useState(
    room.members.filter((member) => member.state === "active").map((member) => ({
      botId: member.botId,
      nickname: member.nickname,
      bot: member.bot,
    })),
  );
  const [replyKind, setReplyKind] = useState<RoomReplyMode["kind"]>(room.replyMode.kind);
  const [defaultBotId, setDefaultBotId] = useState(room.replyMode.kind === "bot" ? room.replyMode.botId : "");
  const [autoEnabled, setAutoEnabled] = useState(room.autoHandoff.enabled);
  const [maxAuto, setMaxAuto] = useState<number | null>(room.autoHandoff.maxAutoTurns);
  const [addBotId, setAddBotId] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);

  useEffect(() => {
    let alive = true;
    void api
      .roomCandidates()
      .then((result) => {
        if (alive) setBots(result.bots);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  const removableCandidates = bots.filter(
    (bot) => bot.available && !members.some((member) => member.botId === bot.id),
  );
  const nicknameError = useMemo(() => {
    for (let index = 0; index < members.length; index += 1) {
      const others = members.filter((_, i) => i !== index).map((member) => member.nickname);
      const problem = validateNickname(members[index]!.nickname, others);
      if (problem) return `${members[index]!.nickname || "成员"}：${problem}`;
    }
    return null;
  }, [members]);
  const canSave =
    !saving &&
    name.trim().length > 0 &&
    members.length >= 2 &&
    !nicknameError &&
    (replyKind !== "bot" || members.some((member) => member.botId === defaultBotId));

  const removeMember = (botId: string): void => {
    setMembers((current) => {
      const next = current.filter((member) => member.botId !== botId);
      if (defaultBotId === botId) setDefaultBotId(next[0]?.botId ?? "");
      return next;
    });
  };

  const addMember = (): void => {
    const bot = bots.find((item) => item.id === addBotId);
    if (!bot) return;
    setMembers((current) => [...current, { botId: bot.id, nickname: bot.name.slice(0, MAX_NICK), bot: { name: bot.name, purpose: bot.purpose, avatar: bot.avatar, available: true } }]);
    if (!defaultBotId) setDefaultBotId(bot.id);
    setAddBotId("");
  };

  const save = async (): Promise<void> => {
    if (!canSave) return;
    setSaving(true);
    setError(null);
    try {
      const replyMode: RoomReplyMode =
        replyKind === "bot"
          ? { kind: "bot", botId: defaultBotId }
          : replyKind === "mentions"
            ? { kind: "mentions" }
            : { kind: "all" };
      const result = await api.updateRoom(room.id, {
        revision: room.revision,
        name: name.trim(),
        members: members.map((member) => ({ botId: member.botId, nickname: member.nickname.replace(/\s+/g, " ").trim() })),
        replyMode,
        autoHandoff: { enabled: autoEnabled, maxAutoTurns: maxAuto },
      });
      onSaved(result.room);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  };

  const removeRoom = async (): Promise<void> => {
    setDeleting(true);
    setError(null);
    try {
      await api.deleteRoom(room.id);
      onDeleted(room.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      setDeleting(false);
    }
  };

  return (
    <DialogShell title="群设置" onClose={onClose} widthClass="max-w-[620px]">
      <div className="space-y-4">
        <section>
          <label className="mb-1.5 block text-[12px] font-medium text-zinc-600" htmlFor="room-settings-name">
            群聊名称
          </label>
          <input
            id="room-settings-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={48}
            className="h-9 w-full rounded-lg border border-[var(--hairline)] bg-white px-3 text-[13px] text-zinc-900 focus:border-[var(--hairline-strong)] focus:outline-none"
          />
        </section>

        <section className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-2">
          <div className="mb-1.5 px-1 text-[12px] font-medium text-zinc-600">成员 · {members.length}</div>
          <div className="space-y-1">
            {members.map((member) => (
              <div key={member.botId} className="flex items-center gap-2 rounded-lg bg-white px-2 py-1.5 ring-1 ring-black/[0.05]">
                <BotAvatar
                  name={member.bot?.name ?? member.botId}
                  seed={member.botId}
                  avatar={member.bot?.avatar as never}
                  size={24}
                />
                <span className="min-w-0 max-w-[120px] truncate text-[12px] text-zinc-500" title={member.bot?.name}>
                  {member.bot?.name ?? member.botId}
                </span>
                <input
                  value={member.nickname}
                  onChange={(event) =>
                    setMembers((current) =>
                      current.map((item) => (item.botId === member.botId ? { ...item, nickname: event.target.value } : item)),
                    )
                  }
                  maxLength={MAX_NICK}
                  aria-label={`${member.bot?.name ?? member.botId} 的群内称呼`}
                  className="h-7 min-w-0 flex-1 rounded-md border border-transparent bg-transparent px-1.5 text-[12.5px] text-zinc-800 focus:border-[var(--hairline-strong)] focus:outline-none"
                />
                {member.bot?.available === false ? (
                  <span className="rounded-full bg-amber-500/10 px-1.5 py-px text-[10px] text-amber-700">不可用</span>
                ) : null}
                <button
                  type="button"
                  disabled={members.length <= 2}
                  onClick={() => removeMember(member.botId)}
                  aria-label={`移除 ${member.nickname}`}
                  title={members.length <= 2 ? "群聊至少需要 2 位成员" : "移除成员"}
                  className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 hover:bg-rose-50 hover:text-rose-600 disabled:opacity-30"
                >
                  <TrashIcon size={12} />
                </button>
              </div>
            ))}
          </div>
          <div className="mt-2 flex items-center gap-2 px-1">
            <select
              value={addBotId}
              onChange={(event) => setAddBotId(event.target.value)}
              aria-label="选择要添加的 Bot"
              className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--hairline)] bg-white px-2 text-[12px] text-zinc-800"
            >
              <option value="">添加成员…</option>
              {removableCandidates.map((bot) => (
                <option key={bot.id} value={bot.id}>
                  {bot.name} · {bot.purpose || bot.group || "Bot"}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={!addBotId}
              onClick={addMember}
              className="flex h-8 items-center gap-1 rounded-lg border border-[var(--hairline)] bg-white px-2.5 text-[12px] text-zinc-700 transition hover:bg-[var(--surface-2)] disabled:opacity-40"
            >
              <PlusIcon size={11} />
              添加
            </button>
          </div>
          {nicknameError ? <div className="mt-1 px-1 text-[11.5px] text-rose-600">{nicknameError}</div> : null}
        </section>

        <section className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-3">
          <div className="text-[12px] font-medium text-zinc-600">没人被 @ 时谁回答</div>
          <div className="mt-2 flex flex-wrap gap-1.5">
            {(
              [
                ["bot", "指定成员回答"],
                ["mentions", "仅被 @ 时回答"],
                ["all", "全部成员回答"],
              ] as const
            ).map(([kind, label]) => (
              <button
                key={kind}
                type="button"
                onClick={() => setReplyKind(kind)}
                className={
                  "rounded-lg border px-2.5 py-1.5 text-[12px] transition " +
                  (replyKind === kind
                    ? "border-[color-mix(in_srgb,var(--accent)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_8%,var(--surface-1))] text-zinc-900"
                    : "border-[var(--hairline)] text-zinc-600 hover:bg-[var(--surface-2)]")
                }
              >
                {label}
              </button>
            ))}
          </div>
          {replyKind === "bot" ? (
            <div className="mt-2 flex items-center gap-2">
              <label htmlFor="room-settings-default-bot" className="text-[12px] text-zinc-500">默认回答者</label>
              <select
                id="room-settings-default-bot"
                value={defaultBotId}
                onChange={(event) => setDefaultBotId(event.target.value)}
                className="h-8 rounded-lg border border-[var(--hairline)] bg-white px-2 text-[12.5px] text-zinc-800"
              >
                {members
                  .filter((member) => member.bot?.available !== false)
                  .map((member) => (
                    <option key={member.botId} value={member.botId}>
                      {member.nickname}
                    </option>
                  ))}
              </select>
            </div>
          ) : null}
          <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-[var(--hairline)] pt-3">
            <button
              type="button"
              role="switch"
              aria-checked={autoEnabled}
              onClick={() => setAutoEnabled((value) => !value)}
              className={"relative h-5 w-9 rounded-full transition " + (autoEnabled ? "bg-[var(--accent)]" : "bg-black/15")}
            >
              <span
                className={
                  "absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition " +
                  (autoEnabled ? "left-[18px]" : "left-0.5")
                }
              />
            </button>
            <span className="text-[12.5px] text-zinc-700">允许成员互相 @（自动接龙）</span>
            <select
              value={maxAuto === null ? "null" : String(maxAuto)}
              onChange={(event) => setMaxAuto(event.target.value === "null" ? null : Number(event.target.value))}
              disabled={!autoEnabled}
              aria-label="自动接龙次数上限"
              className="ml-auto h-7 rounded-lg border border-[var(--hairline)] bg-white px-1.5 text-[11.5px] text-zinc-700 disabled:opacity-50"
            >
              <option value="2">每条最多 2 次</option>
              <option value="3">每条最多 3 次</option>
              <option value="5">每条最多 5 次</option>
              <option value="null">不限次数（每人一次）</option>
            </select>
          </div>
        </section>

        <section className="rounded-xl border border-rose-200 bg-rose-50/50 p-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-[12.5px] font-medium text-rose-700">删除群聊</div>
              <div className="mt-0.5 text-[11.5px] text-rose-600/80">删除群聊与聊天记录，不会删除 Bot、私聊或它们的记忆。</div>
            </div>
            {!confirmDelete ? (
              <button
                type="button"
                onClick={() => setConfirmDelete(true)}
                className="h-8 rounded-lg border border-rose-300 bg-white px-3 text-[12px] text-rose-700 transition hover:bg-rose-50"
              >
                删除…
              </button>
            ) : (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="h-8 rounded-lg px-2.5 text-[12px] text-zinc-600 hover:bg-white"
                >
                  取消
                </button>
                <button
                  type="button"
                  disabled={deleting}
                  onClick={() => void removeRoom()}
                  className="h-8 rounded-lg bg-rose-600 px-3 text-[12px] font-medium text-white transition hover:bg-rose-700 disabled:opacity-50"
                >
                  {deleting ? "正在删除…" : "确认删除群聊"}
                </button>
              </div>
            )}
          </div>
        </section>

        {error ? <div className="rounded-lg bg-rose-50 px-3 py-2 text-[12px] text-rose-700">{error}</div> : null}

        <div className="flex items-center justify-end gap-2">
          <button
            type="button"
            onClick={onClose}
            className="h-9 rounded-lg px-3 text-[12.5px] text-zinc-600 transition hover:bg-black/[0.05]"
          >
            取消
          </button>
          <button
            type="button"
            disabled={!canSave}
            onClick={() => void save()}
            className="h-9 rounded-lg bg-[var(--accent)] px-4 text-[12.5px] font-medium text-[var(--accent-text)] transition hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-40"
          >
            {saving ? "正在保存…" : "保存设置"}
          </button>
        </div>
      </div>
    </DialogShell>
  );
}

export { DialogShell };
