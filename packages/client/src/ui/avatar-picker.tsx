import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  type BotAvatarColor,
  type BotAvatarShape,
} from "@hl/protocol";
import { BotAvatar } from "./bot-avatar.tsx";

/** 头像选择器：创建弹窗与 Bot 设置共用 */
export function AvatarPicker({
  name,
  shape,
  color,
  onShape,
  onColor,
}: {
  name: string;
  shape: BotAvatarShape;
  color: BotAvatarColor;
  onShape: (shape: BotAvatarShape) => void;
  onColor: (color: BotAvatarColor) => void;
}) {
  return (
    <>
      <div className="mb-2 flex items-center justify-between px-1">
        <span className="text-[12px] font-medium text-zinc-700">选择图形</span>
        <span className="text-[10.5px] text-zinc-400">{BOT_AVATAR_SHAPES.length} 种</span>
      </div>
      <div className="grid grid-cols-5 gap-1.5">
        {BOT_AVATAR_SHAPES.map((item) => (
          <button
            key={item}
            type="button"
            onClick={() => onShape(item)}
            aria-label={"头像形状 " + item}
            aria-pressed={shape === item}
            className={
              "flex h-12 items-center justify-center rounded-2xl transition " +
              (shape === item
                ? "bg-black/[0.06] ring-1 ring-black/[0.18]"
                : "hover:bg-black/[0.04]")
            }
          >
            <BotAvatar
              name={name || "新 Bot"}
              seed={"shape-" + item}
              avatar={{ shape: item, color }}
              size={38}
            />
          </button>
        ))}
      </div>
      <div className="mb-2 mt-4 flex items-center justify-between px-1">
        <span className="text-[12px] font-medium text-zinc-700">选择颜色</span>
        <span className="font-mono text-[10.5px] uppercase text-zinc-400">{color}</span>
      </div>
      <div className="grid grid-cols-6 justify-items-center gap-2.5">
        {BOT_AVATAR_COLORS.map((item) => (
          <button
            key={item}
            type="button"
            onClick={() => onColor(item)}
            aria-label={"头像颜色 " + item}
            aria-pressed={color === item}
            className={
              "h-7 w-7 rounded-full transition " +
              (color === item
                ? "ring-2 ring-zinc-400 ring-offset-2 ring-offset-[#fbfbfa]"
                : "ring-1 ring-black/10 hover:scale-105")
            }
            style={{ backgroundColor: item }}
          />
        ))}
      </div>
    </>
  );
}

