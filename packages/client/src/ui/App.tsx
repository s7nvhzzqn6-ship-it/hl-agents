import { useCallback, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
  BotSummary,
  SessionMeta,
  SessionSnapshot,
  ServerEvent,
  ToolView,
  TurnView,
  WebMeta,
} from "@hl/web/protocol";
import { api, ApiError, openSessionStream } from "../core/index.ts";

type Connection = "connecting" | "open" | "reconnecting";

type RunPayload = Extract<ServerEvent, { type: "run" }>["event"];
type PendingSend = { clientTurnId: string; input: string };

export function App() {
  const [meta, setMeta] = useState<WebMeta | null>(null);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [sessions, setSessions] = useState<SessionMeta[]>([]);
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<SessionSnapshot | null>(null);
  const [active, setActive] = useState<TurnView | null>(null);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState(false);
  const [connection, setConnection] = useState<Connection>("connecting");
  const [pinned, setPinned] = useState(true);
  const pendingRef = useRef<PendingSend | null>(null);
  const lastSeqRef = useRef(0);
  const epochRef = useRef("");
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const applySnapshot = useCallback((snap: SessionSnapshot) => {
    setSnapshot(snap);
    setActive(snap.activeTurn);
    lastSeqRef.current = snap.lastSeq;
    epochRef.current = snap.epoch;
  }, []);

  const refreshSnapshot = useCallback(
    async (id: string) => {
      try {
        const snap = await api.session(id, 50);
        applySnapshot(snap);
        const list = await api.sessions("main");
        setSessions(list);
      } catch (caught) {
        if (caught instanceof ApiError && caught.status === 401) {
          setAuthRequired(true);
        } else {
          setError(caught instanceof Error ? caught.message : String(caught));
        }
      }
    },
    [applySnapshot],
  );

  const loadInitial = useCallback(async () => {
    setError(null);
    try {
      const [nextMeta, nextBots, list] = await Promise.all([
        api.meta(),
        api.bots(),
        api.sessions("main"),
      ]);
      setMeta(nextMeta);
      setBots(nextBots);
      let available = list;
      if (available.length === 0) {
        const created = await api.createSession("main", "New chat");
        available = [created];
      }
      setSessions(available);
      setSessionId(available[0].id);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        setAuthRequired(true);
      } else {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    }
  }, []);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  useEffect(() => {
    if (!sessionId || authRequired) return;
    let cancelled = false;
    let stop: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;

    function scheduleResync(): void {
      if (cancelled) return;
      setConnection("reconnecting");
      stop?.();
      stop = null;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        void resync();
      }, 1200);
    }

    function connect(): void {
      stop?.();
      stop = openSessionStream(sessionId as string, lastSeqRef.current, {
        onOpen: () => {
          if (!cancelled) setConnection("open");
        },
        onEvent: (event) => {
          if (!cancelled) handleEvent(event);
        },
        onError: () => {
          scheduleResync();
        },
      });
    }

    async function resync(): Promise<void> {
      if (cancelled) return;
      try {
        const snap = await api.session(sessionId as string, 50);
        if (cancelled) return;
        applySnapshot(snap);
        connect();
      } catch (caught) {
        if (caught instanceof ApiError && caught.status === 401) {
          setAuthRequired(true);
          return;
        }
        scheduleResync();
      }
    }

    function handleEvent(event: ServerEvent): void {
      if (event.type === "session") {
        if (epochRef.current && event.epoch !== epochRef.current) {
          void resync();
          return;
        }
        epochRef.current = event.epoch;
        lastSeqRef.current = Math.max(lastSeqRef.current, event.lastSeq);
        setSnapshot((current) =>
          current
            ? {
                ...current,
                session: event.session,
                activeTurn: event.activeTurn,
                lastSeq: event.lastSeq,
                epoch: event.epoch,
              }
            : current,
        );
        setActive(event.activeTurn);
        if (event.activeTurn) {
          pendingRef.current = null;
          setSending(false);
        }
        return;
      }

      if (event.type === "turn.start") {
        pendingRef.current = null;
        setSending(false);
        setActive((current) => {
          if (current && current.id === event.turnId) return current;
          return {
            id: event.turnId,
            botId: "main",
            clientTurnId: event.clientTurnId,
            status: "running",
            startedAt: event.ts,
            user: {
              id: "user-" + event.turnId,
              role: "user",
              content: event.userContent,
              createdAt: event.ts,
            },
            assistant: {
              id: "assistant-" + event.turnId,
              role: "assistant",
              content: "",
              thinking: "",
              deliveryStatus: "streaming",
              createdAt: event.ts,
            },
            tools: [],
          };
        });
        return;
      }

      if (event.type === "run") {
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        setActive((current) => (current ? applyRun(current, event.event) : current));
        return;
      }

      if (event.type === "turn.end") {
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        setActive(null);
        setSending(false);
        setStopping(false);
        pendingRef.current = null;
        void refreshSnapshot(sessionId as string);
      }
    }

    setConnection("connecting");
    setSnapshot(null);
    setActive(null);
    setPinned(true);
    void resync();

    return () => {
      cancelled = true;
      stop?.();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [sessionId, authRequired, applySnapshot, refreshSnapshot]);

  useEffect(() => {
    if (!pinned) return;
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [pinned, active?.assistant?.content, snapshot?.turns.length, active?.tools.length]);

  function scrollToBottom(): void {
    const node = scrollRef.current;
    if (node) node.scrollTop = node.scrollHeight;
    setPinned(true);
  }

  useEffect(() => {
    if (authRequired) return;
    const onFocus = (): void => {
      void api
        .sessions("main")
        .then(setSessions)
        .catch(() => undefined);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [authRequired]);

  async function postTurn(pending: PendingSend): Promise<void> {
    if (!sessionId) return;
    setSending(true);
    setError(null);
    try {
      await api.startTurn(sessionId, pending.input, pending.clientTurnId);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        setAuthRequired(true);
        return;
      }
      if (
        caught instanceof ApiError &&
        (caught.code === "TURN_INTERRUPTED" || caught.code === "TURN_FAILED")
      ) {
        pendingRef.current = null;
        setActive(null);
        setSending(false);
        setInput(pending.input);
        setError(caught.message);
        return;
      }
      if (caught instanceof ApiError && caught.code === "TURN_BUSY") {
        pendingRef.current = null;
        setActive(null);
        setSending(false);
        setError("Bot 正在处理上一条消息");
        return;
      }
      setSending(false);
      setError("发送失败，可点击重试（会复用同一个 clientTurnId）");
    }
  }

  async function send(): Promise<void> {
    const text = input.trim();
    if (!text || !sessionId || active || sending) return;
    const clientTurnId = newClientTurnId();
    const pending: PendingSend = { clientTurnId, input: text };
    pendingRef.current = pending;
    setInput("");
    setActive(pendingTurn(clientTurnId, text));
    await postTurn(pending);
  }

  async function retry(): Promise<void> {
    const pending = pendingRef.current;
    if (!pending || !sessionId) return;
    setActive(pendingTurn(pending.clientTurnId, pending.input));
    await postTurn(pending);
  }

  async function stop(): Promise<void> {
    if (!sessionId || !active || stopping) return;
    setStopping(true);
    try {
      await api.cancel(sessionId);
    } catch (caught) {
      setStopping(false);
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  async function newSession(): Promise<void> {
    try {
      const created = await api.createSession("main", "New chat");
      setSessions((current) => [created, ...current]);
      setSessionId(created.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  async function deleteSession(id: string): Promise<void> {
    if (!window.confirm("删除这个会话？")) return;
    try {
      await api.remove(id);
      const next = sessions.filter((session) => session.id !== id);
      setSessions(next);
      if (sessionId === id) {
        setSessionId(next[0]?.id ?? null);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  async function renameSession(session: SessionMeta): Promise<void> {
    const title = window.prompt("会话标题", session.title);
    if (!title || title.trim() === session.title) return;
    try {
      const updated = await api.rename(session.id, title.trim());
      setSessions((current) => current.map((item) => (item.id === updated.id ? updated : item)));
      if (sessionId === updated.id && snapshot) {
        setSnapshot({ ...snapshot, session: updated });
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  async function logout(): Promise<void> {
    await api.logout().catch(() => undefined);
    setAuthRequired(true);
  }

  if (authRequired) {
    return <AuthRequired onRetry={() => { setAuthRequired(false); void loadInitial(); }} />;
  }

  if (!meta || bots.length === 0) {
    return (
      <div className="flex h-screen items-center justify-center bg-zinc-950 text-zinc-400">
        <div className="flex items-center gap-3 text-sm">
          <span className="h-2 w-2 animate-pulse rounded-full bg-sky-400" />
          正在连接 hl host...
        </div>
      </div>
    );
  }

  const bot = bots[0];
  const currentSession = sessions.find((session) => session.id === sessionId) ?? snapshot?.session;
  const turns = snapshot?.turns ?? [];

  return (
    <div className="flex h-screen overflow-hidden bg-zinc-950 text-zinc-100">
      <aside className="hidden w-72 shrink-0 flex-col border-r border-zinc-800 bg-zinc-900/50 md:flex">
        <div className="flex items-center gap-3 px-5 py-5">
          <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-sky-500/15 text-sm font-semibold text-sky-300">
            hl
          </div>
          <div className="min-w-0">
            <div className="text-sm font-semibold tracking-tight">hl</div>
            <div className="truncate text-xs text-zinc-500">Bot workspace</div>
          </div>
        </div>

        <div className="px-3">
          <div className="mb-2 flex items-center justify-between px-2 text-[11px] uppercase tracking-wider text-zinc-500">
            <span>Bots</span>
            <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-[10px] text-zinc-400">
              {bots.length}
            </span>
          </div>
          {bots.map((item) => (
            <div
              key={item.id}
              aria-current={item.kind === "main" ? "true" : undefined}
              className={
                "mb-1 rounded-lg border px-3 py-2.5 " +
                (item.kind === "main"
                  ? "border-sky-500/30 bg-sky-500/5"
                  : "border-zinc-800 bg-zinc-900/80")
              }
            >
              <div className="flex items-center gap-2">
                <span className={"h-2 w-2 rounded-full " + runtimeDot(item.runtime)} />
                <span className="truncate text-sm font-medium">{item.name}</span>
                <span className="ml-auto text-[10px] uppercase tracking-wide text-zinc-500">
                  {item.kind}
                </span>
              </div>
              <div className="mt-1 truncate text-xs text-zinc-500">
                {item.purpose ?? item.roleId}
              </div>
            </div>
          ))}
        </div>

        <div className="mt-5 flex min-h-0 flex-1 flex-col px-3">
          <div className="mb-2 flex items-center justify-between px-2 text-[11px] uppercase tracking-wider text-zinc-500">
            <span>Chats</span>
            <button
              type="button"
              onClick={() => void newSession()}
              className="rounded px-1.5 py-0.5 text-lg leading-none text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
              aria-label="新建会话"
            >
              +
            </button>
          </div>
          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto pb-3">
            {sessions.length === 0 ? (
              <button
                type="button"
                onClick={() => void newSession()}
                className="w-full rounded-lg border border-dashed border-zinc-800 px-3 py-6 text-xs text-zinc-500 hover:border-zinc-700 hover:text-zinc-300"
              >
                新建第一个会话
              </button>
            ) : (
              sessions.map((session) => (
                <div
                  key={session.id}
                  className={
                    "group flex items-center gap-2 rounded-lg px-2 py-2 text-sm " +
                    (session.id === sessionId
                      ? "bg-zinc-800 text-zinc-100"
                      : "text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200")
                  }
                >
                  <button
                    type="button"
                    onClick={() => setSessionId(session.id)}
                    onDoubleClick={() => void renameSession(session)}
                    className="min-w-0 flex-1 truncate text-left"
                  >
                    <span className="block truncate">{session.title}</span>
                    <span className="mt-0.5 block text-[10px] text-zinc-600">
                      {formatTime(session.updatedAt)}
                    </span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void deleteSession(session.id)}
                    className="hidden rounded px-1 text-xs text-zinc-600 hover:text-rose-400 group-hover:block"
                    aria-label="删除会话"
                  >
                    ×
                  </button>
                </div>
              ))
            )}
          </div>
        </div>

        <div className="border-t border-zinc-800 px-5 py-3 text-[11px] leading-5 text-zinc-600">
          <div className="flex items-center justify-between">
            <span>{meta.model}</span>
            <button type="button" onClick={() => void logout()} className="hover:text-zinc-300">
              退出
            </button>
          </div>
          <div>Prompt 与工具结果会发送给模型供应商</div>
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-3 border-b border-zinc-800 px-4 md:px-6">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-sky-500/15 text-xs font-semibold text-sky-300">
            {bot.name.slice(0, 2)}
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-semibold">{bot.name}</span>
              <span className={"h-1.5 w-1.5 rounded-full " + runtimeDot(bot.runtime)} />
              <span className="text-[11px] text-zinc-500">{runtimeLabel(bot.runtime)}</span>
            </div>
            <div className="truncate text-[11px] text-zinc-500">
              {currentSession?.title ?? "New chat"} · {meta.model}
            </div>
          </div>
          <div className="ml-auto flex items-center gap-2">
            <select
              className="max-w-40 rounded-md border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs text-zinc-300 md:hidden"
              value={sessionId ?? ""}
              onChange={(event) => setSessionId(event.target.value)}
            >
              {sessions.map((session) => (
                <option key={session.id} value={session.id}>
                  {session.title}
                </option>
              ))}
            </select>
            <span className="hidden items-center gap-1.5 text-[11px] text-zinc-500 sm:flex">
              <span className={"h-1.5 w-1.5 rounded-full " + connectionDot(connection)} />
              {connection === "open" ? "connected" : connection}
            </span>
            <button
              type="button"
              onClick={() => void newSession()}
              className="rounded-md border border-zinc-800 px-2.5 py-1.5 text-xs text-zinc-300 hover:border-zinc-700 hover:bg-zinc-900"
            >
              新会话
            </button>
          </div>
        </header>

        {error ? (
          <div className="flex items-center gap-3 border-b border-rose-500/20 bg-rose-500/10 px-4 py-2 text-xs text-rose-200 md:px-6">
            <span className="min-w-0 flex-1 truncate">{error}</span>
            {pendingRef.current ? (
              <button
                type="button"
                onClick={() => void retry()}
                className="rounded border border-rose-300/30 px-2 py-1 hover:bg-rose-500/10"
              >
                重试发送
              </button>
            ) : (
              <button
                type="button"
                onClick={() => setError(null)}
                className="rounded border border-rose-300/30 px-2 py-1 hover:bg-rose-500/10"
              >
                关闭
              </button>
            )}
          </div>
        ) : null}

        <div className="relative min-h-0 flex-1">
          <div
            ref={scrollRef}
            onScroll={(event) => {
              const el = event.currentTarget;
              setPinned(el.scrollHeight - el.scrollTop - el.clientHeight < 80);
            }}
            className="h-full overflow-y-auto"
          >
            <div className="mx-auto flex w-full max-w-4xl flex-col gap-5 px-4 py-6 md:px-8">
              {turns.length === 0 && !active ? (
                <EmptyState bot={bot} onPrompt={(text) => setInput(text)} />
              ) : null}
              {turns.map((turn) => (
                <TurnBlock key={turn.id} turn={turn} sessionId={sessionId ?? ""} />
              ))}
              {active ? (
                <TurnBlock turn={active} sessionId={sessionId ?? ""} active onStop={() => void stop()} />
              ) : null}
            </div>
          </div>
          {!pinned ? (
            <button
              type="button"
              onClick={scrollToBottom}
              className="absolute bottom-4 left-1/2 -translate-x-1/2 rounded-full border border-zinc-700 bg-zinc-900/95 px-3 py-1.5 text-xs text-zinc-300 shadow-lg hover:bg-zinc-800"
            >
              回到底部
            </button>
          ) : null}
        </div>

        <div className="shrink-0 border-t border-zinc-800 bg-zinc-950/95 px-4 py-3 md:px-6">
          <div className="mx-auto flex max-w-4xl items-end gap-2 rounded-xl border border-zinc-800 bg-zinc-900/80 p-2 focus-within:border-zinc-700">
            <textarea
              value={input}
              onChange={(event) => setInput(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  void send();
                }
              }}
              rows={2}
              placeholder={"给 " + bot.name + " 发消息..."}
              className="max-h-40 min-h-[44px] flex-1 resize-none bg-transparent px-2 py-1.5 text-sm text-zinc-100 placeholder:text-zinc-600 focus:outline-none"
            />
            {active ? (
              <button
                type="button"
                onClick={() => void stop()}
                disabled={stopping}
                className="rounded-lg border border-zinc-700 px-3 py-2 text-xs text-zinc-300 hover:bg-zinc-800 disabled:opacity-50"
              >
                {stopping ? "停止中" : "停止"}
              </button>
            ) : (
              <button
                type="button"
                onClick={() => void send()}
                disabled={!input.trim() || sending || !sessionId}
                className="rounded-lg bg-sky-500 px-3.5 py-2 text-xs font-medium text-zinc-950 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {sending ? "发送中" : "发送"}
              </button>
            )}
          </div>
          <div className="mx-auto mt-2 flex max-w-4xl items-center justify-between text-[10px] text-zinc-600">
            <span>Enter 发送 · Shift+Enter 换行</span>
            <span>{meta.apiVersion ? "api v" + meta.apiVersion : ""}</span>
          </div>
        </div>
      </main>
    </div>
  );
}

function TurnBlock({
  turn,
  sessionId,
  active = false,
  onStop,
}: {
  turn: TurnView;
  sessionId: string;
  active?: boolean;
  onStop?: () => void;
}) {
  const assistant = turn.assistant;
  const delivery = assistant?.deliveryStatus;
  const failed = turn.status === "failed" || turn.status === "aborted" || turn.status === "interrupted";
  return (
    <article className="flex flex-col gap-3">
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-2xl rounded-br-md bg-sky-500 px-4 py-2.5 text-sm leading-6 text-zinc-950">
          {turn.user.content}
        </div>
      </div>
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-zinc-800 text-[10px] font-semibold text-zinc-300">
          hl
        </div>
        <div className="min-w-0 flex-1">
          {assistant?.thinking ? (
            <details className="mb-2 rounded-lg border border-zinc-800 bg-zinc-900/50 px-3 py-2 text-xs text-zinc-500">
              <summary className="cursor-pointer select-none">thinking</summary>
              <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-[11px] leading-5">
                {assistant.thinking}
              </pre>
            </details>
          ) : null}

          {assistant?.content ? (
            <div className="markdown text-sm leading-7 text-zinc-200">
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={{
                  a: ({ node: _node, ...props }) => (
                    <a {...props} target="_blank" rel="noreferrer noopener" />
                  ),
                }}
              >
                {assistant.content}
              </ReactMarkdown>
            </div>
          ) : active || turn.status === "running" ? (
            <div className="flex items-center gap-2 py-1 text-xs text-zinc-500">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-400" />
              正在处理...
            </div>
          ) : null}

          {turn.tools.length > 0 ? (
            <div className="mt-3 space-y-2">
              {turn.tools.map((tool) => (
                <ToolCard key={tool.callId} tool={tool} sessionId={sessionId} />
              ))}
            </div>
          ) : null}

          <div className="mt-2 flex flex-wrap items-center gap-2 text-[10px] text-zinc-600">
            {assistant?.deliveryStatus ? (
              <span className={"rounded-full px-2 py-0.5 " + deliveryClass(assistant.deliveryStatus)}>
                {deliveryLabel(assistant.deliveryStatus)}
              </span>
            ) : null}
            {turn.status !== "running" ? (
              <span className={failed ? "text-rose-400" : "text-zinc-600"}>
                {failed ? turn.errorCode ?? turn.status : "turn " + turn.status}
              </span>
            ) : null}
            {turn.usage ? (
              <span>
                {formatTokens(turn.usage.inputTokens)} in / {formatTokens(turn.usage.outputTokens)} out
              </span>
            ) : null}
            {turn.endedAt ? <span>{((turn.endedAt - turn.startedAt) / 1000).toFixed(1)}s</span> : null}
            {active && onStop ? (
              <button type="button" onClick={onStop} className="ml-auto text-zinc-400 hover:text-zinc-200">
                停止本轮
              </button>
            ) : null}
          </div>
        </div>
      </div>
    </article>
  );
}

function ToolCard({ tool, sessionId }: { tool: ToolView; sessionId: string }) {
  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60 px-3 py-2 text-xs">
      <div className="flex items-center gap-2">
        <span
          className={
            "h-1.5 w-1.5 rounded-full " +
            (tool.state === "running"
              ? "bg-sky-400"
              : tool.state === "done"
                ? "bg-emerald-400"
                : "bg-rose-400")
          }
        />
        <span className="font-mono text-[11px] text-zinc-300">{tool.name}</span>
        {tool.summary ? <span className="min-w-0 truncate text-zinc-500">{tool.summary}</span> : null}
        <button
          type="button"
          onClick={() =>
            window.open(
              "/api/sessions/" +
                encodeURIComponent(sessionId) +
                "/tools/" +
                encodeURIComponent(tool.callId),
              "_blank",
              "noopener",
            )
          }
          className="ml-auto shrink-0 text-[10px] text-zinc-500 hover:text-zinc-300"
          disabled={!tool.preview}
        >
          完整输出
        </button>
      </div>
      {tool.preview ? (
        <pre className="mt-2 max-h-32 overflow-hidden whitespace-pre-wrap break-words rounded bg-zinc-950/60 px-2 py-1.5 font-mono text-[10px] leading-5 text-zinc-500">
          {tool.preview}
        </pre>
      ) : null}
    </div>
  );
}

function EmptyState({ bot, onPrompt }: { bot: BotSummary; onPrompt: (text: string) => void }) {
  const prompts = ["看看当前目录有什么", "总结一下这个项目", "帮我写一个待办清单"];
  return (
    <div className="flex flex-col items-start gap-5 py-10">
      <div className="flex h-12 w-12 items-center justify-center rounded-2xl bg-sky-500/10 text-lg text-sky-300">
        {bot.name.slice(0, 2)}
      </div>
      <div>
        <h1 className="text-xl font-semibold tracking-tight text-zinc-100">
          {bot.name} 已就绪
        </h1>
        <p className="mt-1 max-w-lg text-sm leading-6 text-zinc-500">
          直接描述目标。Bot 会拆步骤、调用工具，并把可见回复标记为 provisional delivered（W1 直连流式）。
        </p>
      </div>
      <div className="flex flex-wrap gap-2">
        {prompts.map((prompt) => (
          <button
            key={prompt}
            type="button"
            onClick={() => onPrompt(prompt)}
            className="rounded-full border border-zinc-800 px-3 py-1.5 text-xs text-zinc-400 hover:border-zinc-700 hover:bg-zinc-900 hover:text-zinc-200"
          >
            {prompt}
          </button>
        ))}
      </div>
      <p className="max-w-lg text-[11px] leading-5 text-zinc-600">
        数据流：prompt、工具参数与结果会发送给配置的模型供应商；host 只保证执行在本机。
      </p>
    </div>
  );
}

function AuthRequired({ onRetry }: { onRetry: () => void }) {
  return (
    <div className="flex min-h-screen items-center justify-center bg-zinc-950 px-4 text-zinc-200">
      <div className="w-full max-w-md rounded-2xl border border-zinc-800 bg-zinc-900/60 p-6">
        <div className="text-xs uppercase tracking-wider text-zinc-500">hl web</div>
        <h1 className="mt-2 text-lg font-semibold">需要先打开 bootstrap URL</h1>
        <p className="mt-3 text-sm leading-6 text-zinc-400">
          在运行 <span className="font-mono text-zinc-300">hl-web</span> 的终端里复制
          bootstrap URL，在浏览器打开一次即可设置 HttpOnly cookie。
        </p>
        <button
          type="button"
          onClick={onRetry}
          className="mt-5 rounded-lg bg-sky-500 px-4 py-2 text-sm font-medium text-zinc-950"
        >
          我已打开，重试
        </button>
      </div>
    </div>
  );
}

function applyRun(turn: TurnView, event: RunPayload): TurnView {
  if (event.type === "text" && turn.assistant) {
    return {
      ...turn,
      assistant: { ...turn.assistant, content: (turn.assistant.content ?? "") + event.delta },
    };
  }
  if (event.type === "thinking" && turn.assistant) {
    return {
      ...turn,
      assistant: { ...turn.assistant, thinking: (turn.assistant.thinking ?? "") + event.delta },
    };
  }
  if (event.type === "tool_call") {
    return {
      ...turn,
      tools: [
        ...turn.tools,
        {
          callId: event.call.id,
          name: event.call.name,
          state: "running",
          summary: summarize(event.call.name, event.call.arguments),
        },
      ],
    };
  }
  if (event.type === "tool_result") {
    return {
      ...turn,
      tools: turn.tools.map((tool) =>
        tool.callId === event.call.id
          ? {
              ...tool,
              state: event.result.ok ? "done" : "error",
              preview: preview(event.result.content),
              errorCode: event.result.error?.code,
            }
          : tool,
      ),
    };
  }
  return turn;
}

function pendingTurn(clientTurnId: string, input: string): TurnView {
  const now = Date.now();
  return {
    id: "pending-" + clientTurnId,
    botId: "main",
    clientTurnId,
    status: "running",
    startedAt: now,
    user: {
      id: "pending-user-" + clientTurnId,
      role: "user",
      content: input,
      createdAt: now,
    },
    assistant: {
      id: "pending-assistant-" + clientTurnId,
      role: "assistant",
      content: "",
      thinking: "",
      deliveryStatus: "streaming",
      createdAt: now,
    },
    tools: [],
  };
}

function summarize(name: string, args: string): string {
  try {
    const parsed = JSON.parse(args) as Record<string, unknown>;
    if (name === "bash" && typeof parsed.command === "string") {
      return parsed.command.replace(/\s+/g, " ").slice(0, 100);
    }
    for (const key of ["path", "query", "url", "name"]) {
      if (typeof parsed[key] === "string") return String(parsed[key]).slice(0, 100);
    }
  } catch {
    return args.slice(0, 100);
  }
  return "";
}

function preview(content: string): string {
  return content.trim().split("\n").slice(0, 6).join("\n").slice(0, 1200);
}

function newClientTurnId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && "randomUUID" in cryptoApi) return "ct-" + cryptoApi.randomUUID();
  return "ct-" + Date.now() + "-" + Math.random().toString(16).slice(2);
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return (value / 1_000_000).toFixed(2) + "M";
  if (value >= 1000) return (value / 1000).toFixed(1) + "k";
  return String(value);
}

function formatTime(value: string): string {
  return new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function runtimeDot(runtime: string): string {
  if (runtime === "running") return "bg-sky-400";
  if (runtime === "waiting_input") return "bg-amber-400";
  if (runtime === "error") return "bg-rose-400";
  return "bg-zinc-500";
}

function runtimeLabel(runtime: string): string {
  if (runtime === "running") return "running";
  if (runtime === "waiting_input") return "waiting input";
  if (runtime === "error") return "error";
  return "sleeping";
}

function connectionDot(connection: Connection): string {
  if (connection === "open") return "bg-emerald-400";
  if (connection === "reconnecting") return "bg-amber-400";
  return "bg-zinc-500";
}

function deliveryLabel(status: string): string {
  if (status === "provisional") return "provisional delivered";
  if (status === "streaming") return "streaming";
  return status;
}

function deliveryClass(status: string): string {
  if (status === "provisional" || status === "delivered") return "bg-emerald-500/10 text-emerald-300";
  if (status === "failed") return "bg-rose-500/10 text-rose-300";
  if (status === "retrying") return "bg-amber-500/10 text-amber-300";
  return "bg-zinc-800 text-zinc-400";
}
