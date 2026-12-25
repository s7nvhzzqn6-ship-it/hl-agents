import { useEffect, useState, type PointerEvent as ReactPointerEvent } from "react";
import {
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_KEY,
  clampSidebarWidth,
  readSidebarWidth,
} from "./sidebar-width.ts";

/** 侧栏宽度、折叠、搜索与分组展开。当前 Bot 与打开设置仍由 App 持有。 */
export function useSidebar() {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [sidebarWidth, setSidebarWidth] = useState(readSidebarWidth);
  const [sidebarResizing, setSidebarResizing] = useState(false);
  const [botSearch, setBotSearch] = useState("");
  const [otherCollapsed, setOtherCollapsed] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>([]);

  useEffect(() => {
    try {
      setOtherCollapsed(localStorage.getItem("hl.sidebar.otherCollapsed") === "1");
      const raw = localStorage.getItem("hl.sidebar.collapsedGroups");
      if (raw) {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          setCollapsedGroups(
            parsed.filter((item): item is string => typeof item === "string"),
          );
        }
      }
    } catch {
      // 存储不可用时使用默认展开
    }
  }, []);

  function toggleOtherCollapsed(): void {
    setOtherCollapsed((current) => {
      const next = !current;
      try {
        localStorage.setItem("hl.sidebar.otherCollapsed", next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  }

  function toggleGroup(name: string): void {
    setCollapsedGroups((current) => {
      const next = current.includes(name)
        ? current.filter((item) => item !== name)
        : [...current, name];
      try {
        localStorage.setItem("hl.sidebar.collapsedGroups", JSON.stringify(next));
      } catch {
        // ignore
      }
      return next;
    });
  }

  function persistSidebarWidth(value: number): void {
    try {
      localStorage.setItem(SIDEBAR_WIDTH_KEY, String(value));
    } catch {
      // 存储不可用时只在本次会话生效
    }
  }

  function startSidebarResize(event: ReactPointerEvent<HTMLDivElement>): void {
    if (event.button !== 0) return;
    event.preventDefault();
    // 捕获指针：拖到窗口外松手也能收到 pointerup，避免宽度/选中状态卡住
    event.currentTarget.setPointerCapture?.(event.pointerId);
    const startX = event.clientX;
    const startWidth = sidebarWidth;
    let next = startWidth;
    setSidebarResizing(true);
    const onMove = (moveEvent: PointerEvent): void => {
      next = clampSidebarWidth(startWidth + moveEvent.clientX - startX);
      setSidebarWidth(next);
    };
    const onUp = (): void => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      document.body.style.userSelect = "";
      setSidebarResizing(false);
      persistSidebarWidth(next);
    };
    document.body.style.userSelect = "none";
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function resetSidebarWidth(): void {
    setSidebarWidth(SIDEBAR_WIDTH_DEFAULT);
    persistSidebarWidth(SIDEBAR_WIDTH_DEFAULT);
  }

  function nudgeSidebarWidth(delta: number): void {
    const next = clampSidebarWidth(sidebarWidth + delta);
    setSidebarWidth(next);
    persistSidebarWidth(next);
  }

  function closeDrawer(): void {
    setDrawerOpen(false);
  }

  function openDrawer(): void {
    setDrawerOpen(true);
  }

  useEffect(() => {
    if (!drawerOpen) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [drawerOpen]);

  // 桌面端快捷键：Ctrl/⌘ + B 收起/展开侧栏（与主流工作台一致）。
  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      if (event.key.toLowerCase() !== "b") return;
      if (window.matchMedia("(max-width: 767px)").matches) return;
      const target = event.target;
      if (target instanceof HTMLElement && target.isContentEditable) return;
      event.preventDefault();
      setCollapsed((current) => !current);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 收缩仅作用于桌面侧栏；移动端抽屉打开时始终展开
  const rail = collapsed && !drawerOpen;

  return {
    drawerOpen,
    openDrawer,
    closeDrawer,
    collapsed,
    setCollapsed,
    sidebarWidth,
    sidebarResizing,
    botSearch,
    setBotSearch,
    otherCollapsed,
    collapsedGroups,
    toggleOtherCollapsed,
    toggleGroup,
    startSidebarResize,
    resetSidebarWidth,
    nudgeSidebarWidth,
    rail,
  };
}

export type SidebarController = ReturnType<typeof useSidebar>;
