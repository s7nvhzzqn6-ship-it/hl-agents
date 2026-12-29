export type MediaAccessKind = "microphone" | "camera" | "screen";

interface DesktopMediaBridge {
  status?: (kind: MediaAccessKind) => Promise<{ ok: boolean; status?: string }>;
  requestAccess?: (
    kind: "microphone" | "camera",
  ) => Promise<{ ok: boolean; granted?: boolean; status?: string }>;
  openSystemSettings?: (
    kind: MediaAccessKind,
  ) => Promise<{ ok: boolean; message?: string }>;
}

function mediaBridge(): DesktopMediaBridge | undefined {
  if (typeof window === "undefined") return undefined;
  return (window as Window & { hlDesktop?: { media?: DesktopMediaBridge } }).hlDesktop?.media;
}

export function hasDesktopMediaBridge(): boolean {
  return Boolean(mediaBridge()?.requestAccess || mediaBridge()?.openSystemSettings);
}

export async function requestMediaAccess(
  kind: MediaAccessKind,
): Promise<{ granted: boolean; status?: string }> {
  const bridge = mediaBridge();
  if (!bridge?.requestAccess) return { granted: true };
  try {
    if (kind === "screen") {
      const res = await bridge.status?.(kind);
      return { granted: true, status: res?.status };
    }
    const res = await bridge.requestAccess(kind);
    if (!res?.ok) return { granted: true };
    if (res.granted === false) return { granted: false, status: res.status };
    return { granted: true, status: res.status };
  } catch {
    return { granted: true };
  }
}

export async function openSystemMediaSettings(kind: MediaAccessKind): Promise<boolean> {
  const bridge = mediaBridge();
  if (!bridge?.openSystemSettings) return false;
  try {
    const res = await bridge.openSystemSettings(kind);
    return Boolean(res?.ok);
  } catch {
    return false;
  }
}

export interface MediaAccessErrorInfo {
  code: string;
  message: string;
  canOpenSettings: boolean;
}

function kindPrefix(kind: MediaAccessKind): string {
  return kind === "microphone" ? "MIC" : kind === "camera" ? "CAMERA" : "SCREEN";
}

function kindLabel(kind: MediaAccessKind): string {
  return kind === "microphone" ? "麦克风" : kind === "camera" ? "摄像头" : "屏幕";
}

export function mediaPermissionError(
  kind: MediaAccessKind,
  systemDenied: boolean,
): MediaAccessErrorInfo {
  const desktop = hasDesktopMediaBridge();
  const label = kindLabel(kind);
  if (systemDenied) {
    return {
      code: `${kindPrefix(kind)}_SYSTEM_PERMISSION_DENIED`,
      message: desktop
        ? `${label}权限被系统隐私设置拦截。请打开系统设置，允许 HL Agents / 桌面应用使用${label}，然后点击重试。`
        : `浏览器或系统拒绝了${label}权限，请在系统/站点权限中允许${label}后重试。`,
      canOpenSettings: desktop,
    };
  }
  return {
    code: `${kindPrefix(kind)}_PERMISSION_DENIED`,
    message: desktop
      ? `${label}权限未授权。请在系统隐私设置中允许 HL Agents 使用${label}，然后点击重试。`
      : `${label}权限被拒绝，请在浏览器地址栏的站点权限中允许${label}后重试。`,
    canOpenSettings: desktop,
  };
}

export function describeMediaAccessError(
  cause: unknown,
  kind: MediaAccessKind,
): MediaAccessErrorInfo {
  const label = kindLabel(kind);
  const desktop = hasDesktopMediaBridge();
  const name =
    typeof DOMException !== "undefined" && cause instanceof DOMException
      ? cause.name
      : cause && typeof cause === "object" && "name" in cause
        ? String((cause as { name?: unknown }).name ?? "")
        : "";
  const raw = cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";
  if (/permission denied by system/i.test(raw)) {
    return mediaPermissionError(kind, true);
  }
  if (name === "NotAllowedError" || name === "SecurityError" || /permission denied/i.test(raw)) {
    return mediaPermissionError(kind, false);
  }
  if (
    name === "NotFoundError" ||
    name === "DevicesNotFoundError" ||
    name === "OverconstrainedError"
  ) {
    return {
      code: `${kindPrefix(kind)}_NOT_FOUND`,
      message:
        kind === "microphone"
          ? "未检测到可用的麦克风，请检查设备连接后重试。"
          : `未检测到可用的${label}，请检查设备连接后重试。`,
      canOpenSettings: false,
    };
  }
  if (name === "NotReadableError" || name === "TrackStartError" || name === "AbortError") {
    return {
      code: `${kindPrefix(kind)}_BUSY`,
      message: `${label}暂时无法使用，可能被其他应用占用，请关闭占用程序后重试。`,
      canOpenSettings: false,
    };
  }
  return {
    code: `${kindPrefix(kind)}_ERROR`,
    message: raw || `无法使用${label}`,
    canOpenSettings: desktop,
  };
}
