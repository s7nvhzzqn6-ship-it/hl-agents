import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import type { ShellServerMessage, ShellSessionView } from "@hl/contracts";

/**
 * 工作区交互式终端面板。
 * 渲染用 xterm.js，输入/输出全部走 WebSocket（/api/shell/ws?botId=xxx）：
 * 服务端先发 opened（含回放），随后双向 data；resize 同步到 PTY。
 *
 * 每个 Bot 一个后端会话；切换/关闭 Tab 只是断开 WS，不销毁会话，
 * 重连时由服务端回放缓存输出，进程与 cwd 都还在。
 */
const RECONNECT_DELAY_MS = 800;

export function TerminalPanel({ botId }: { botId: string }) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  /** 是否已收到 opened（之后的 data 才能安全写入） */
  const readyRef = useRef(false);
  /** 重连定时器；组件卸载时清除 */
  const reconnectTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 主动关闭标记：卸载或 restart 时不触发自动重连 */
  const closingRef = useRef(false);
  const [view, setView] = useState<ShellSessionView | null>(null);
  const [error, setError] = useState<string | null>(null);

  /** 建立 WebSocket；失败/断开自动重连 */
  const connect = useCallback(() => {
    const term = termRef.current;
    if (!term || closingRef.current) return;
    // 只有一个待触发的重连：清掉旧的，避免多次 onclose 堆积出多个连接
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
    const ws = new WebSocket(url);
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
        target.reset();
        if (message.replay) target.write(message.replay);
        if (!message.session.alive) {
          target.writeln("\r\n\x1b[33m[终端会话已结束，点击「新建会话」重启]\x1b[0m");
        }
      } else if (message.type === "data") {
        if (readyRef.current) target.write(message.data);
      } else if (message.type === "exited") {
        setView((current) => (current ? { ...current, alive: false } : current));
        target.writeln(
          "\r\n\x1b[33m[进程退出：code=" +
            (message.code ?? "?") +
            " signal=" +
            (message.signal ?? "-") +
            "]\x1b[0m",
        );
        readyRef.current = false;
      } else if (message.type === "error") {
        setError(message.message);
        target.writeln("\r\n\x1b[31m[终端错误] " + message.message + "\x1b[0m");
      }
    };

    ws.onclose = () => {
      // 已被更新连接取代 / 组件正在卸载：不要重连，避免连接到旧会话或堆积连接
      if (wsRef.current !== ws || closingRef.current) return;
      wsRef.current = null;
      readyRef.current = false;
      reconnectTimerRef.current = setTimeout(connect, RECONNECT_DELAY_MS);
    };
    ws.onerror = () => {
      // onclose 会紧随其后触发重连，这里只清状态
      setError("终端连接中断，正在重连…");
    };
  }, [botId]);

  // 初始化 xterm：宿主 DOM 挂载后创建实例，保留 Ctrl+Space 给输入法
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
      fontSize: 12.5,
      lineHeight: 1.35,
      cursorBlink: true,
      cursorStyle: "bar",
      scrollback: 10000,
      convertEol: false,
      allowTransparency: false,
      theme: {
        background: "#18181b",
        foreground: "#e4e4e7",
        cursor: "#e4e4e7",
        selectionBackground: "#3f3f4666",
        black: "#27272a",
        red: "#f87171",
        green: "#4ade80",
        yellow: "#facc15",
        blue: "#60a5fa",
        magenta: "#c084fc",
        cyan: "#22d3ee",
        white: "#e4e4e7",
        brightBlack: "#a1a1aa",
        brightRed: "#fca5a5",
        brightGreen: "#86efac",
        brightYellow: "#fde047",
        brightBlue: "#93c5fd",
        brightMagenta: "#d8b4fe",
        brightCyan: "#67e8f9",
        brightWhite: "#fafafa",
      },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    // Ctrl+Space 留给输入法切换，不被终端吞掉
    term.attachCustomKeyEventHandler((event) => {
      if (event.code === "Space" && event.ctrlKey) return false;
      return true;
    });
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    try {
      fit.fit();
    } catch {
      // 容器尚未有尺寸时忽略，ResizeObserver 会再次触发
    }

    const send = (data: string): void => {
      const ws = wsRef.current;
      if (ws && ws.readyState === WebSocket.OPEN && readyRef.current) ws.send(JSON.stringify({ type: "data", data }));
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
    connect();

    return () => {
      closingRef.current = true;
      if (reconnectTimerRef.current) {
        clearTimeout(reconnectTimerRef.current);
        reconnectTimerRef.current = null;
      }
      const ws = wsRef.current;
      if (ws) {
        ws.onclose = null;
        ws.close();
      }
      wsRef.current = null;
      observer.disconnect();
      dataSub.dispose();
      binarySub.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [botId, connect]);

  const restart = (): void => {
    const ws = wsRef.current;
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    readyRef.current = false;
    ws.send(JSON.stringify({ type: "restart" }));
  };

  const envLabel =
    view?.env === "remote"
      ? "远端 SSH" + (view.connectionName ? " · " + view.connectionName : "")
      : view?.env === "wsl"
        ? "WSL Linux"
        : "Windows";

  // 终端用自带深色配色；不复用 Tailwind 的 bg-zinc-900（全局样式会把该类染成品牌橙）
  const BG = "#18181b";
  const FG = "#a1a1aa";
  return (
    <div className="flex h-full w-full flex-col" style={{ backgroundColor: BG }}>
      <div
        className="flex h-9 shrink-0 items-center gap-2 border-b px-3 text-[11px]"
        style={{ backgroundColor: BG, borderColor: "rgba(255,255,255,0.1)", color: FG }}
      >
        <span className="flex items-center gap-1.5">
          <span
            className="h-1.5 w-1.5 rounded-full"
            style={{ backgroundColor: view?.alive ? "#4ade80" : "#71717a" }}
          />
          <span className="font-medium" style={{ color: "#e4e4e7" }}>终端</span>
        </span>
        <span style={{ color: "#71717a" }}>·</span>
        <span>{envLabel}</span>
        {view?.cwd ? (
          <>
            <span style={{ color: "#71717a" }}>·</span>
            <span className="min-w-0 truncate font-mono" title={view.cwd}>
              {view.cwd}
            </span>
          </>
        ) : null}
        <button
          type="button"
          title="新建会话（结束当前进程并重新打开）"
          aria-label="新建终端会话"
          onClick={restart}
          className="ml-auto shrink-0 rounded px-2 py-0.5 transition hover:bg-white/10"
          style={{ color: FG }}
        >
          新建会话
        </button>
      </div>
      <div
        ref={hostRef}
        data-testid="terminal-host"
        className="min-h-0 flex-1 overflow-hidden px-2 py-1.5"
        style={{ backgroundColor: BG }}
        onClick={() => termRef.current?.focus()}
      />
      {error ? (
        <div
          className="shrink-0 border-t px-3 py-1.5 text-[11px]"
          style={{ borderColor: "rgba(248,113,113,0.3)", backgroundColor: "rgba(248,113,113,0.1)", color: "#fca5a5" }}
        >
          {error}
        </div>
      ) : null}
    </div>
  );
}
