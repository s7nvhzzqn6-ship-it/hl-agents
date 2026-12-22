/** 工作区标签的轻量类型/默认值：从 WorkspacePanel 拆出，避免首屏静态依赖面板及其重依赖 */
export type TabKind = "new" | "review" | "browser" | "files" | "terminal" | "desktop" | "tasks" | "file";

export interface WorkspaceTab {
  id: string;
  kind: TabKind;
  title: string;
  /** kind === "file" 时对应的产物路径 */
  path?: string;
}

export const INITIAL_WORKSPACE_TABS: WorkspaceTab[] = [
  { id: "new-1", kind: "new", title: "新建" },
];

export const WORKSPACE_TAB_KINDS: Array<{ kind: TabKind; title: string }> = [
  { kind: "review", title: "审阅" },
  { kind: "browser", title: "浏览器" },
  { kind: "files", title: "文件管理器" },
  { kind: "terminal", title: "终端" },
  { kind: "desktop", title: "远程桌面" },
  { kind: "tasks", title: "任务" },
];
