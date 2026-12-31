import { lazy, type ComponentType, type LazyExoticComponent } from "react";

/** 内置插件界面注册表：插件 id → 懒加载 React 组件（无 props，使用 Bridge hooks）。 */
const BUILTIN_PLUGIN_UIS: Record<string, LazyExoticComponent<ComponentType>> = {
  "smart-home": lazy(() => import("./smart-home/index.tsx")),
};

export function getBuiltinPluginUi(id: string): LazyExoticComponent<ComponentType> | undefined {
  return BUILTIN_PLUGIN_UIS[id];
}
