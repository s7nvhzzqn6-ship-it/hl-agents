/**
 * 轻量 hash 路由（React 绑定层）。
 *
 * 设计取舍：
 *  - 用 hash（#?p=...）而非 path：Electron 场景无需服务端 fallback，且能兼容既有的
 *    ?overlay=desktop / ?workflowRun 查询参数与 workspace 文件下载 pathname 特判。
 *  - 路由只镜像「导航类」状态（能力页 / 弹窗 / 右侧面板），不接管会话数据、SSE、
 *    bots 快照——这些仍在内存，页面组件靠 visitedPages 常驻挂载，不因导航卸载。
 *  - 纯函数（parse/serialize）在 router-core.ts，便于单测。
 */
import { useEffect, useState } from "react";
import { parseHash, serializeRoute, type RouteView } from "./router-core.ts";

export * from "./router-core.ts";

function currentHash(): string {
  return typeof window === "undefined" ? "" : window.location.hash;
}

/** 订阅当前路由视图。hashchange（前进/后退/深链）触发重渲染。 */
export function useRoute(): RouteView {
  const [hash, setHash] = useState(currentHash);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onChange = () => setHash(window.location.hash);
    window.addEventListener("hashchange", onChange);
    // 挂载时同步一次（防止 SSR/初始 hash 与 state 不同步）
    onChange();
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  return parseHash(hash);
}

/** 导航到指定视图（写 hash，产生一条历史记录）。replace 可避免高频切换污染历史栈。 */
export function navigate(view: RouteView, replace = false): void {
  if (typeof window === "undefined") return;
  const next = serializeRoute(view);
  if (next === window.location.hash) return;
  if (replace) window.location.replace(window.location.pathname + window.location.search + next);
  else window.location.hash = next;
}
