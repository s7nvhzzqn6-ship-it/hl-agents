/** 桌面虚拟形象窗口专用桥接（仅 Electron 的 avatar.html 注入；浏览器预览时为 undefined）。 */
export interface AvatarBridgePreferences {
  avatarEnabled: boolean;
  avatarAlwaysOnTop: boolean;
  avatarClickThrough: boolean;
  avatarSize: "sm" | "md" | "lg";
}

export interface AvatarBridge {
  getState: () => Promise<{ preferences: AvatarBridgePreferences } | null>;
  dragStart: () => void;
  dragEnd: () => void;
  setInteractive: (interactive: boolean) => void;
  showContextMenu: () => void;
  hide: () => void;
  openMain: () => void;
  onVoiceToggle: (callback: () => void) => () => void;
  onPreferences: (callback: (preferences: AvatarBridgePreferences) => void) => () => void;
}

export function avatarBridge(): AvatarBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as unknown as { hlAvatar?: AvatarBridge }).hlAvatar;
}
