import { createContext } from "react";

/**
 * OpenUI 流式标记 context。
 * 独立的 OpenUI 渲染器（@openuidev/react-lang + react-ui）体积很大，
 * 拆到 openui-showcase.tsx 里按需懒加载，首屏不再下载这几 MB 资源。
 */
export const OpenUIStreamingContext = createContext(false);
