import type { BotAvatarStyle } from "@hl/contracts";
import { BotAvatar } from "../bot-avatar.tsx";

export interface RoomFaceMember {
  botId: string;
  nickname: string;
  avatar?: unknown;
}

function asAvatar(value: unknown): BotAvatarStyle | undefined {
  return value && typeof value === "object" ? (value as BotAvatarStyle) : undefined;
}

/** 群聊成员拼图：2–4 位成员用 2×2 迷你头像格；5 位以上显示前 3 位 + 剩余数量。 */
export function RoomFaceTile({
  members,
  size = 32,
  className = "",
}: {
  members: readonly RoomFaceMember[];
  size?: number;
  className?: string;
}) {
  const cell = Math.max(8, Math.floor((size - 4) / 2));
  const shown = members.slice(0, 4);
  const extra = members.length - 4;
  const cells: Array<{ key: string; node: React.ReactNode }> = shown.slice(0, extra > 0 ? 3 : 4).map((member, index) => ({
    key: member.botId + index,
    node: (
      <BotAvatar
        name={member.nickname}
        seed={member.botId}
        avatar={asAvatar(member.avatar)}
        size={cell}
      />
    ),
  }));
  if (extra > 0) {
    cells.push({
      key: "__extra",
      node: (
        <span
          className="flex items-center justify-center rounded-full bg-[var(--surface-3)] font-semibold text-[var(--text-2)]"
          style={{ width: cell, height: cell, fontSize: Math.max(8, Math.floor(cell * 0.5)) }}
        >
          +{extra}
        </span>
      ),
    });
  }
  return (
    <span
      aria-hidden="true"
      className={
        "grid shrink-0 place-items-center rounded-full border border-[var(--hairline)] bg-[var(--surface-2)] " +
        className
      }
      style={{ width: size, height: size, gridTemplateColumns: "1fr 1fr", gap: 1, padding: 2 }}
    >
      {cells.map((cellEntry) => (
        <span key={cellEntry.key} className="flex items-center justify-center overflow-hidden rounded-full">
          {cellEntry.node}
        </span>
      ))}
    </span>
  );
}
