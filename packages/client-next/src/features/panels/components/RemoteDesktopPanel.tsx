import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import type { ComputerMouseButton } from "@hl/contracts";
import {
  AlertTriangle,
  Maximize2,
  Minimize2,
  Monitor,
  MousePointer2,
  RefreshCw,
  X,
} from "lucide-react";
import {
  Badge,
  Button,
  ErrorState,
  IconButton,
  LoadingState,
  Select,
  Spinner,
} from "../../../ui/kit/index.ts";
import {
  QUALITY_PRESETS,
  modeLabel,
  useRemoteDesktop,
  type ConnectionState,
  type QualityId,
} from "../hooks/use-remote-desktop.ts";
import { CODE_KEYS, MODIFIER_CODES, fallbackKeyName } from "../hooks/computer-input.ts";

function buttonOf(index: number): ComputerMouseButton | null {
  if (index === 0) return "left";
  if (index === 1) return "middle";
  if (index === 2) return "right";
  return null;
}

function isLoopbackHost(): boolean {
  try {
    const host = window.location.hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

function connLabel(state: ConnectionState): string {
  if (state === "streaming") return "实时";
  if (state === "error") return "连接异常";
  if (state === "reconnecting") return "重连中";
  if (state === "connecting") return "连接中";
  return "未连接";
}

function connTone(state: ConnectionState): "success" | "warning" | "danger" | "neutral" {
  if (state === "streaming") return "success";
  if (state === "error") return "danger";
  if (state === "connecting" || state === "reconnecting") return "warning";
  return "neutral";
}

/** 远程桌面面板：查看实时画面、快照兜底、接管并转发鼠标/键盘输入；卸载时释放接管与连接。 */
export function RemoteDesktopPanel({ botId, onClose }: { botId: string; onClose?: () => void }) {
  const controller = useRemoteDesktop(botId);
  const {
    capability,
    checking,
    checkError,
    connState,
    hasFrame,
    streamError,
    dismissError,
    stats,
    qualityId,
    setQualityId,
    snapshotMode,
    takeover,
    takeoverBusy,
    expiresAt,
    toggleTakeover,
    retry,
    canvasRef,
    metaRef,
    sendInput,
    queueMove,
  } = controller;

  const rootRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const pressedKeysRef = useRef<Map<string, string>>(new Map());
  const pressedButtonsRef = useRef<Set<ComputerMouseButton>>(new Set());
  const lastPointRef = useRef<{ x: number; y: number } | null>(null);
  const composingRef = useRef(false);
  const [inputFocused, setInputFocused] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  useEffect(() => {
    if (!takeover) {
      pressedKeysRef.current.clear();
      pressedButtonsRef.current.clear();
      lastPointRef.current = null;
      inputRef.current?.blur();
      setInputFocused(false);
    }
  }, [takeover]);

  useEffect(() => {
    const onChange = (): void => setIsFullscreen(document.fullscreenElement === rootRef.current);
    document.addEventListener("fullscreenchange", onChange);
    return () => document.removeEventListener("fullscreenchange", onChange);
  }, []);

  const focusInput = useCallback((): void => {
    if (!takeover) return;
    const input = inputRef.current;
    if (input && document.activeElement !== input) input.focus({ preventScroll: true });
  }, [takeover]);

  const pointFromClient = useCallback(
    (clientX: number, clientY: number, clamp = false): { x: number; y: number } | null => {
      const canvas = canvasRef.current;
      const meta = metaRef.current;
      if (!canvas || !meta || !meta.width || !meta.height) return null;
      const rect = canvas.getBoundingClientRect();
      if (!rect.width || !rect.height) return null;
      let rx = (clientX - rect.left) / rect.width;
      let ry = (clientY - rect.top) / rect.height;
      if (clamp) {
        rx = Math.min(1, Math.max(0, rx));
        ry = Math.min(1, Math.max(0, ry));
      } else if (rx < 0 || ry < 0 || rx > 1 || ry > 1) {
        return null;
      }
      return {
        x: Math.round(meta.virtualOffset[0] + (rx * meta.width) / meta.scale),
        y: Math.round(meta.virtualOffset[1] + (ry * meta.height) / meta.scale),
      };
    },
    [canvasRef, metaRef],
  );

  // 接管时拦截滚轮，避免页面一起滚动
  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport || !takeover) return;
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      const point = pointFromClient(event.clientX, event.clientY);
      if (!point) return;
      const unit = event.deltaMode === 1 ? 32 : event.deltaMode === 2 ? viewport.clientHeight || 400 : 1;
      const deltaX = event.deltaX * unit;
      const deltaY = event.deltaY * unit;
      if (deltaX === 0 && deltaY === 0) return;
      void sendInput({ type: "wheel", x: point.x, y: point.y, deltaX, deltaY });
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, [takeover, pointFromClient, sendInput]);

  function handlePointerDown(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!takeover) return;
    focusInput();
    const button = buttonOf(event.button);
    if (!button) return;
    const point = pointFromClient(event.clientX, event.clientY);
    if (!point) return;
    event.preventDefault();
    lastPointRef.current = point;
    pressedButtonsRef.current.add(button);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // 指针捕获不可用仍可依赖冒泡
    }
    void sendInput({ type: "down", x: point.x, y: point.y, button });
  }

  function handlePointerMove(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!takeover) return;
    const dragging = pressedButtonsRef.current.size > 0;
    const point = pointFromClient(event.clientX, event.clientY, dragging);
    if (!point) return;
    lastPointRef.current = point;
    queueMove(point.x, point.y);
  }

  function handlePointerUp(event: ReactPointerEvent<HTMLDivElement>): void {
    if (!takeover) return;
    const button = buttonOf(event.button);
    if (!button || !pressedButtonsRef.current.has(button)) return;
    pressedButtonsRef.current.delete(button);
    event.preventDefault();
    const point = pointFromClient(event.clientX, event.clientY, true) ?? lastPointRef.current;
    if (!point) return;
    lastPointRef.current = point;
    void sendInput({ type: "up", x: point.x, y: point.y, button });
  }

  function handlePointerCancel(): void {
    const point = lastPointRef.current;
    const buttons = [...pressedButtonsRef.current];
    pressedButtonsRef.current.clear();
    if (!takeover || !point) return;
    for (const button of buttons) {
      void sendInput({ type: "up", x: point.x, y: point.y, button });
    }
  }

  function handleKeyDown(event: ReactKeyboardEvent<HTMLTextAreaElement>): void {
    if (!takeover || composingRef.current || event.nativeEvent.isComposing) return;
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "v") return;
    const modifier = MODIFIER_CODES[event.code];
    if (modifier) {
      event.preventDefault();
      if (!event.repeat && !pressedKeysRef.current.has(event.code)) {
        pressedKeysRef.current.set(event.code, modifier);
        void sendInput({ type: "keydown", keys: [modifier] });
      }
      return;
    }
    const mapped = CODE_KEYS[event.code] ?? fallbackKeyName(event);
    if (!mapped) {
      if (event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
        event.preventDefault();
        void sendInput({ type: "text", text: event.key });
      }
      return;
    }
    event.preventDefault();
    if (pressedKeysRef.current.has(event.code)) return;
    pressedKeysRef.current.set(event.code, mapped);
    const printableAscii =
      event.key.length === 1 && event.key.charCodeAt(0) >= 0x20 && event.key.charCodeAt(0) <= 0x7e;
    if (!printableAscii && event.key.length === 1 && !event.ctrlKey && !event.altKey && !event.metaKey) {
      void sendInput({ type: "text", text: event.key });
      return;
    }
    void sendInput({ type: "keydown", keys: [mapped] });
  }

  function handleKeyUp(event: ReactKeyboardEvent<HTMLTextAreaElement>): void {
    if (!takeover) return;
    const modifier = MODIFIER_CODES[event.code];
    if (modifier) {
      event.preventDefault();
      if (pressedKeysRef.current.get(event.code) === modifier) {
        pressedKeysRef.current.delete(event.code);
        void sendInput({ type: "keyup", keys: [modifier] });
      }
      return;
    }
    const mapped = pressedKeysRef.current.get(event.code);
    if (!mapped) return;
    event.preventDefault();
    pressedKeysRef.current.delete(event.code);
    void sendInput({ type: "keyup", keys: [mapped] });
  }

  function handlePaste(event: ReactClipboardEvent<HTMLTextAreaElement>): void {
    if (!takeover) return;
    event.preventDefault();
    const text = event.clipboardData.getData("text/plain");
    if (text) void sendInput({ type: "text", text: text.replace(/\r\n?/g, "\n") });
    if (inputRef.current) inputRef.current.value = "";
  }

  function toggleFullscreen(): void {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void rootRef.current?.requestFullscreen?.().catch(() => undefined);
  }

  if (!botId) {
    return <ErrorState title="未选择 Bot" message="请先选择 Bot 后再查看远程桌面。" className="m-4" />;
  }

  if (checking) {
    return <LoadingState label="正在检测目标桌面环境…" className="h-full" />;
  }

  if (checkError && !capability) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-5 text-center">
        <ErrorState title="无法检测远程桌面" message={checkError} onRetry={retry} />
      </div>
    );
  }

  if (!capability || !capability.supported) {
    return (
      <div className="flex h-full min-h-0 flex-col overflow-y-auto p-5 text-[var(--text-1)]">
        <div className="mx-auto w-full max-w-[460px]">
          <div className="mb-3 flex items-center gap-2 text-[13.5px] font-semibold">
            <Monitor size={16} />
            远程桌面
          </div>
          <div
            role="status"
            className="rounded-xl border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-3 py-3 text-[12px] leading-5 text-[var(--text-1)]"
          >
            <div className="font-medium">当前环境不支持远程桌面</div>
            <div className="mt-1 break-words text-[var(--text-2)]">
              {checkError ?? capability?.reason ?? "未检测到支持的桌面后端。"}
            </div>
          </div>
          <p className="mt-3 text-[11.5px] leading-5 text-[var(--text-3)]">
            本机工作区需要 Windows / macOS / Linux 桌面；远端工作区需要已登录的图形会话与截图能力。
            启用前请到「设置 → 电脑操作」打开运行模式。
          </p>
          <div className="mt-4 flex items-center gap-2">
            <Button variant="secondary" icon={<RefreshCw size={13} />} onClick={retry}>
              重新检测
            </Button>
            {onClose ? (
              <Button variant="ghost" onClick={onClose}>
                关闭
              </Button>
            ) : null}
          </div>
        </div>
      </div>
    );
  }

  if (!capability.canView) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-5">
        <ErrorState
          title="桌面画面不可用"
          message={capability.reason ?? "当前模式不允许查看桌面画面。"}
          onRetry={retry}
        />
      </div>
    );
  }

  const selfDesktopView = (capability.target ?? "local") === "local" && isLoopbackHost();
  const takeoverBlockedReason = !capability.canInput
    ? capability.reason ?? "当前电脑操作模式不允许接管桌面。"
    : selfDesktopView
      ? "正在本机查看本机桌面：直接操作当前桌面即可；如需在面板内接管，请从另一台设备打开本页或切换到远端桌面。"
      : undefined;
  return (
    <div
      ref={rootRef}
      className={`flex flex-col bg-[var(--surface-1)] text-[var(--text-1)] ${
        isFullscreen ? "h-screen w-screen" : "h-full min-h-0 w-full"
      }`}
    >
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-[var(--hairline)] px-3 py-2">
        <Monitor size={14} className="shrink-0 text-[var(--text-3)]" />
        <span className="text-[12px] font-semibold">远程桌面</span>
        <Badge tone={connTone(connState)}>
          <span className="h-1.5 w-1.5 rounded-full bg-current" />
          {snapshotMode && connState === "streaming" ? "快照" : connLabel(connState)}
        </Badge>
        <span className="ml-auto flex items-center gap-1">
          <Select
            value={qualityId}
            aria-label="画面质量"
            title="画面质量"
            onChange={(event) => setQualityId(event.target.value as QualityId)}
            className="h-7 w-auto py-0 text-[11px]"
          >
            {QUALITY_PRESETS.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </Select>
          <IconButton
            label={isFullscreen ? "退出全屏" : "全屏显示"}
            size="sm"
            onClick={toggleFullscreen}
          >
            {isFullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </IconButton>
          <Button
            size="xs"
            variant={takeover ? "danger" : "primary"}
            loading={takeoverBusy}
            disabled={!capability.canInput || (selfDesktopView && !takeover)}
            title={takeoverBlockedReason}
            onClick={() => void toggleTakeover()}
          >
            {takeover ? "释放接管" : "接管桌面"}
          </Button>
          {onClose ? (
            <IconButton label="关闭远程桌面面板" size="sm" onClick={onClose}>
              <X size={14} />
            </IconButton>
          ) : null}
        </span>
      </div>

      <div className="flex shrink-0 flex-wrap items-center gap-x-2.5 gap-y-1 border-b border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-1.5 text-[11px] text-[var(--text-3)]">
        <span>
          {capability.targetLabel ?? "桌面"} · {modeLabel(capability.mode)}
        </span>
        {stats.width > 0 ? (
          <span className="tabular-nums">
            {stats.width}×{stats.height}
          </span>
        ) : null}
        {stats.fps > 0 ? <span>{stats.fps} fps</span> : null}
        {capability.stopped ? <Badge tone="danger">已急停</Badge> : null}
        {capability.sessionLocked ? <Badge tone="warning">会话已锁定</Badge> : null}
        <button
          type="button"
          onClick={retry}
          className="ml-auto inline-flex items-center gap-1 text-[11px] text-[var(--link)] hover:underline"
        >
          <RefreshCw size={11} />
          重新检测
        </button>
      </div>

      {!capability.canInput ? (
        <div
          role="status"
          className="flex shrink-0 items-start gap-2 border-b border-[var(--hairline)] bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-3 py-1.5 text-[11.5px] leading-4 text-[var(--text-1)]"
        >
          <AlertTriangle size={13} className="mt-0.5 shrink-0 text-[var(--warning)]" />
          <span className="break-words">
            桌面控制未授权：{capability.reason ?? "当前电脑操作模式为只读或已禁用，只能查看画面。"}
          </span>
        </div>
      ) : selfDesktopView ? (
        <div className="shrink-0 border-b border-[var(--hairline)] bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] px-3 py-1.5 text-[11.5px] leading-4 text-[var(--text-2)]">
          正在实时查看本机桌面；直接操作当前桌面即可。如需在面板中接管，请从另一台设备打开本页，或切换到远端桌面工作区。
        </div>
      ) : null}

      {takeover ? (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--hairline)] bg-[color-mix(in_srgb,var(--danger)_88%,var(--surface-1))] px-3 py-1.5 text-[11px] text-[var(--accent-text)]">
          <span>接管中 · 鼠标、键盘和滚轮输入会发送到目标桌面</span>
          <span className="shrink-0 opacity-80">
            {expiresAt
              ? new Date(expiresAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) + " 到期"
              : ""}
          </span>
        </div>
      ) : null}

      {streamError ? (
        <div
          role="alert"
          className="flex shrink-0 items-start justify-between gap-2 border-b border-[var(--hairline)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-1.5 text-[11.5px] leading-4 text-[var(--danger)]"
        >
          <span className="break-words">{streamError}</span>
          <IconButton label="关闭错误提示" size="sm" onClick={dismissError} className="-my-1">
            <X size={12} />
          </IconButton>
        </div>
      ) : null}

      <div
        ref={viewportRef}
        className={`relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-[var(--surface-2)] p-2 outline-none ${
          takeover ? "cursor-none" : ""
        }`}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onLostPointerCapture={handlePointerCancel}
        onContextMenu={(event) => event.preventDefault()}
      >
        <canvas
          ref={canvasRef}
          aria-label="目标桌面实时画面"
          className={`block max-h-full max-w-full select-none rounded-lg border border-[var(--hairline)] shadow-[var(--shadow-2)] ${
            hasFrame ? "" : "hidden"
          }`}
        />
        <textarea
          ref={inputRef}
          aria-label="远程桌面键盘输入"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          defaultValue=""
          onFocus={() => setInputFocused(true)}
          onBlur={() => setInputFocused(false)}
          onCompositionStart={() => {
            composingRef.current = true;
          }}
          onCompositionEnd={(event) => {
            composingRef.current = false;
            if (takeover && event.data) void sendInput({ type: "text", text: event.data });
            if (inputRef.current) inputRef.current.value = "";
          }}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onPaste={handlePaste}
          className="pointer-events-none absolute left-0 top-0 h-px w-px resize-none border-0 bg-transparent p-0 text-transparent opacity-0 outline-none"
        />

        {!hasFrame ? (
          <div className="pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-[12px] text-[var(--text-3)]">
            {connState === "error" ? (
              <span>画面连接失败，请查看上方错误信息或重新检测</span>
            ) : (
              <>
                <Spinner size={16} />
                <span>
                  {snapshotMode
                    ? "正在获取桌面快照…"
                    : connState === "reconnecting"
                      ? "连接已断开，正在重连…"
                      : "正在连接桌面…"}
                </span>
              </>
            )}
          </div>
        ) : connState === "reconnecting" ? (
          <div className="pointer-events-none absolute inset-x-0 top-3 flex justify-center">
            <Badge tone="warning">连接已断开，正在重连…</Badge>
          </div>
        ) : null}

        {takeover && !inputFocused ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-3 flex justify-center">
            <span className="inline-flex items-center gap-1 rounded-full border border-[var(--hairline)] bg-[var(--elevated)] px-2.5 py-1 text-[11px] text-[var(--text-2)] shadow-[var(--shadow-2)]">
              <MousePointer2 size={11} />
              点击画面启用键盘输入
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}


