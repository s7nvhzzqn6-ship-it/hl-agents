import { lazy, Suspense } from "react";
import type { Library } from "@openuidev/react-lang";
import type { ToolDataView } from "@hl/contracts";

/**
 * 聊天里只有出现 ```openui 代码块或工具数据列表时才真正下载 OpenUI 渲染器。
 * 首屏 / 普通对话不承担 @openuidev 的几 MB JS 与 CSS。
 */
const OpenUIBlockImpl = lazy(() =>
  import("./openui-showcase.tsx").then((module) => ({ default: module.OpenUIBlock })),
);

const ToolDataBlockImpl = lazy(() =>
  import("./openui-showcase.tsx").then((module) => ({ default: module.ToolDataBlock })),
);

export function OpenUIBlock(props: { code: string; library?: Library; label?: string }) {
  return (
    <Suspense
      fallback={
        <div className="hl-openui my-3 rounded-xl border border-black/[0.06] bg-black/[0.02] px-3.5 py-3 text-[12px] text-zinc-400">
          可视化界面加载中…
        </div>
      }
    >
      <OpenUIBlockImpl {...props} />
    </Suspense>
  );
}

export function ToolDataBlock(props: { title: string; data: ToolDataView }) {
  return (
    <Suspense fallback={null}>
      <ToolDataBlockImpl {...props} />
    </Suspense>
  );
}
