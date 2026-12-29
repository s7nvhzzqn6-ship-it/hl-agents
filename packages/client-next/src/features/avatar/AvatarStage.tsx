import placeholderArt from "./assets/yueyue-placeholder.png";
import type { AvatarVisualState } from "./types.ts";

/**
 * 悦悦的临时占位立绘（CC0 开源素材，见 assets/CREDITS.md）。
 * 保留透明底、星夜光晕与呼吸/口型动效；正式 2.5D 分层立绘接入后可直接替换图片资源或本组件。
 */
export function AvatarStage({
  state,
  speaking = false,
}: {
  state: AvatarVisualState;
  speaking?: boolean;
}) {
  return (
    <div
      className="avatar-stage relative flex aspect-[3/4] h-full max-h-[290px] w-full max-w-[230px] items-end justify-center"
      data-state={state}
      data-speaking={speaking ? "true" : "false"}
      aria-hidden="true"
    >
      <div className="avatar-aura pointer-events-none absolute inset-x-[-12%] bottom-[6%] top-[-6%] rounded-full" />
      <div className="avatar-stars pointer-events-none absolute inset-0">
        <span className="avatar-star avatar-star-1" />
        <span className="avatar-star avatar-star-2" />
        <span className="avatar-star avatar-star-3" />
        <span className="avatar-star avatar-star-4" />
      </div>
      <img
        src={placeholderArt}
        alt=""
        draggable={false}
        className="avatar-rig relative z-[1] h-full w-full object-contain object-bottom select-none"
      />
    </div>
  );
}
