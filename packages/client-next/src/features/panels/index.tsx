export { SidePanelHost } from "./components/SidePanelHost.tsx";
export {
  SidePanelProvider,
  useSidePanel,
  useOptionalSidePanel,
  type SidePanelContextValue,
} from "./hooks/use-side-panel.tsx";
export { WorkspacePanel } from "./components/WorkspacePanel.tsx";
export { ArtifactPanel } from "./components/ArtifactPanel.tsx";
export { BrowserPanel } from "./components/BrowserPanel.tsx";
export { TerminalPanel } from "./components/TerminalPanel.tsx";
export { RemoteDesktopPanel } from "./components/RemoteDesktopPanel.tsx";
export {
  SIDE_PANEL_KINDS,
  SIDE_PANEL_LABELS,
  SIDE_PANEL_MIN_WIDTH,
  SIDE_PANEL_MAX_WIDTH,
  NEW_PANEL_OPTIONS,
  panelWidthKey,
  readPanelWidth,
  writePanelWidth,
  defaultPanelWidth,
  type SidePanelKind,
  type SidePanelTabKind,
  type SidePanelTab,
  type SidePanelPayload,
  type ArtifactFileItem,
} from "./types.ts";
