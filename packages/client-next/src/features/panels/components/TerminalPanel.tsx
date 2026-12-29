import { useCallback, useEffect, useRef, useState } from "react";
import { RotateCcw, Terminal as TerminalIcon } from "lucide-react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import type { ShellServerMessage, ShellSessionView } from "@hl/contracts";
import { openHostWebSocket } from "../../../core/index.ts";
import { Button, ErrorState } from "../../../ui/kit/index.ts";

const RECONNECT_DELAY_MS = 800;

function readToken(name: string): string {
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") return "";
  try {
    return window.getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  } catch {
    return "";
  }
}

function terminalTheme() {
  return {
    background: readToken("--surface-1"),
    foreground: readToken("--text-1"),
    cursor: readToken("--accent"),
    cursorAccent: readToken("--surface-1"),
    selectionBackground: readToken("--surface-3"),
  };
}

function envLabel(view: ShellSessionView | null): string {
  if (!view) return "正在连接";
  if (view.env === "remote") return "远端 SSH" + (view.connectionName ? " · " + view.connectionName : "");
  if (view.env === "wsl") return "WSL Linux";
  return "Windows";
}

/** 交互式终端面板：xterm.js + /api/shell/ws；关闭/卸载时清理 WebSocket 与终端实例。 */
export function TerminalPanel({ botId, onClose }: { botId: string; onClose?: () => void }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const readyRef = useRef(false);
  const closingRef = useRef(false);
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [view, setView] = useState<ShellSessionView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connected, setConnected] = useState(false);

  const connect = useCallback(() => {
    const term = termRef.current;
    if (!term || closingRef.current || !botId) return;
    if (reconnectTimerRef.current) {
      clearTimeout(reconnectTimerRef.current);
      reconnectTimerRef.current = null;
    }
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const url =
      protocol +
      "//" +
      window.location.host +
      "/api/shell/ws?botId=" +
      encodeURIComponent(botId) +
      "&cols=" +
      term.cols +
      "&rows=" +
      term.rows;
    let ws: WebSocket;
    try {
      ws = openHostWebSocket(url);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return;
    }
    wsRef.current = ws;
    readyRef.current = false;

    ws.onmessage = (event) => {
      let message: ShellServerMessage;
      try {
        message = JSON.parse(event.data as string) as ShellServerMessage;
      } catch {
        return;
      }
      const target = termRef.current;
      if (!target) return;
      if (message.type === "opened") {
        readyRef.current = true;
        setView(message.session);
        setError(null);
        setConnected(true);
        target.reset();
        if (message.replay) target.write(message.replay);
        if (!message.session.alive) {
          target.writeln("\r\n[终端会话已结束，点击「新建会话」重启]");
        }
      } else if (message.type === "data") {
        if (readyRef.current) target.write(message.data);
      } else if (message.type === "exited") {
        setView((current) => (current ? { ...current, alive: false } : current));
        setConnected(false);
        target.writeln(
          "\r\n[进程退出：code=" + (message.code ?? "?") + " signal=" + (message.signal ?? "-") + "]",
        );
        readyRef.current = false;
      } else if (message.type === "error") {
        setError(message.message);
        target.writeln("\r\n[终端错误] " + message.message);
      }
    };

    ws.onclose = () => {
      if (wsRef.current !== ws || closingRef.current) return;
      wsRef.current = null;
      readyRef.current = false;
      setConnected(false);
      reconnectTimerRef.current = setTimeout(connect, RECONNECT_DELAY_MS);
    };
    ws.onerror = () => {
      setError("终端连接中断，正在重连…");
    };
  }, [botId]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host || !botId) return;
    const term = new Terminal({
      fontFamily: readToken("--font-mono") || "monospace",
      fontSize: 12.5,
      lineHeight: 1.35,
      cursorBlink: true,
      cursorStyle: "bar",
      scrollback: 10000,
      convertEol: false,
      allowTransparency: false,
      theme: terminalTheme(),
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.attachCustomKeyEventHandler((event) => {
      if (event.code === "Space" && event.ctrlKey) return false;
      return true;
    });
    term.open(host);
    termRef.current = term;
    try {
      fit.fit();
    } catch {
      // 容器尚未有尺寸时忽略，ResizeObserver 会再次触发
    }

    const send = (data: string): void => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN && readyRef.current) {
        ws.send(JSON.stringify({ type: "data", data }));
      }
    };
    const dataSub = term.onData(send);
    const binarySub = term.onBinary(send);

    const resize = (): void => {
      try {
        fit.fit();
      } catch {
        return;
      }
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN && readyRef.current) {
        ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
      }
    };
    const observer = new ResizeObserver(resize);
    observer.observe(host);

    closingRef.current = false;
    setView(null);
    setError(null);
    setConnected(false);
    connect();

    return () => {
      closingRef.current = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      const ws = wsRef.current;
      if (ws) {
        ws.onmessage = null;
        ws.onclose = null;
        ws.onerror = null;
        ws.close();
      }
      wsRef.current = null;
      readyRef.current = false;
      observer.disconnect();
      dataSub.dispose();
      binarySub.dispose();
      term.dispose();
      termRef.current = null;
    };
  }, [botId, connect]);

  function restart(): void {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    readyRef.current = false;
    ws.send(JSON.stringify({ type: "restart" }));
  }

  if (!botId) {
    return <ErrorState title="未选择 Bot" message="请先选择 Bot 后再打开终端。" className="m-4" />;
  }

  return (
    <div className="flex h-full min-h-0 w-full flex-col bg-[var(--surface-1)] text-[var(--text-1)]">
      <div className="flex h-9 shrink-0 items-center gap-2 border-b border-[var(--hairline)] bg-[var(--surface-2)] px-3 text-[11px]">
        <TerminalIcon size={13} className="shrink-0 text-[var(--text-3)]" />
        <span className="flex items-center gap-1.5 font-medium text-[var(--text-1)]">
          <span
            className={`h-1.5 w-1.5 rounded-full ${
              view?.alive && connected
                ? "bg-[var(--success)]"
                : "bg-[var(--text-3)]"
            }`}
          />
          终端
        </span>
        <span className="text-[var(--text-3)]">·</span>
        <span className="shrink-0 text-[var(--text-2)]">{envLabel(view)}</span>
        {view?.cwd ? (
          <>
            <span className="text-[var(--text-3)]">·</span>
            <span className="min-w-0 truncate font-mono text-[var(--text-3)]" title={view.cwd}>
              {view.cwd}
            </span>
          </>
        ) : (
          <span className="min-w-0 truncate text-[var(--text-3)]">
            {connected ? "" : "连接中…"}
          </span>
        )}
        <span className="ml-auto flex shrink-0 items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            icon={<RotateCcw size={11} />}
            onClick={restart}
            disabled={!connected}
            title="新建会话（结束当前进程并重新打开）"
          >
            新建会话
          </Button>
          {onClose ? (
            <Button size="xs" variant="ghost" onClick={onClose} aria-label="关闭终端面板">
              关闭
            </Button>
          ) : null}
        </span>
      </div>
      <div
        ref={hostRef}
        data-testid="terminal-host"
        className="min-h-0 flex-1 overflow-hidden bg-[var(--surface-1)] px-2 py-1.5"
        onClick={() => termRef.current?.focus()}
      />
      {error ? (
        <div
          role="alert"
          className="shrink-0 border-t border-[var(--hairline)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-1.5 text-[11px] text-[var(--danger)]"
        >
          {error}
        </div>
      ) : null}
    </div>
  );
}
