import { useEffect, useRef, useState } from "react";
import type { CodeAgentProviderView } from "@hl/contracts";
import { api, openHostStream } from "../core/index.ts";
import { ResizablePanel } from "./dialog-resize.tsx";
import { XIcon } from "./icons.tsx";

import { parseRunLog, runEntriesToLines, type RunEntry, type TerminalLine } from "./code-agent/run-log.ts";
import { TerminalLineView } from "./code-agent/terminal.tsx";

export function CodeAgentSessionDialog({
  botId,
  provider,
  onClose,
}: {
  botId: string;
  provider: CodeAgentProviderView;
  onClose: () => void;
}) {
  const [runs, setRuns] = useState<Array<{ taskId: string; updatedAt: number; bytes: number }>>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [log, setLog] = useState<RunEntry[]>([]);
  const [attached, setAttached] = useState(false);
  const [sessionId, setSessionId] = useState("");
  const [input, setInput] = useState("");
  const [lines, setLines] = useState<TerminalLine[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  /** 当前正在流式输出的回复索引；-1 表示没有 */
  const streamRef = useRef<number>(-1);
  /** 与 lines 同步的镜像，避免 setLines 批处理导致索引读到旧值 */
  const linesRef = useRef<TerminalLine[]>([]);
  /** 卸载时释放接管，避免关闭面板后 workspace 永久 BUSY */
  const attachedRef = useRef(false);
  /** 本次 send 已流式收到的文本，用于避免最终结果重复追加 */
  const streamedTextRef = useRef("");
  const mountedRef = useRef(true);

  /** 统一更新对话行：同步 ref 与 state，返回下一组行 */
  function commitLines(next: TerminalLine[] | ((current: TerminalLine[]) => TerminalLine[])): void {
    const value = typeof next === "function" ? next(linesRef.current) : next;
    linesRef.current = value;
    setLines(value);
  }

  useEffect(() => {
    api
      .codeAgentRuns(botId, provider.provider)
      .then((list) => {
        setRuns(list);
        if (list.length > 0) setSelected(list[0]!.taskId);
      })
      .catch((caught) => setError(caught instanceof Error ? caught.message : String(caught)));
  }, [botId, provider.provider]);

  useEffect(() => {
    if (!selected) return;
    let alive = true;
    api
      .codeAgentRunLog(botId, selected)
      .then((raw) => {
        if (alive) setLog(parseRunLog(raw));
      })
      .catch((caught) => {
        if (alive) setError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => {
      alive = false;
    };
  }, [botId, selected]);

  useEffect(() => {
    attachedRef.current = attached;
  }, [attached]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    return () => {
      if (attachedRef.current) void api.detachCodeAgent(botId).catch(() => undefined);
    };
  }, [botId]);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [lines, log]);

  // 接管会话的流式输出：只处理当前 Bot 的事件，逐 chunk 追加到正在生成的回复
  useEffect(() => {
    if (!attached) return;
    const stop = openHostStream({
      onEvent: (event) => {
        if (event.type !== "code_agent.attach_event" || event.botId !== botId) return;
        const payload = event.event as { type?: string; text?: string; update?: Record<string, unknown> };
        if (payload.type === "update") {
          const update = payload.update ?? {};
          const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
          const content = update.content as { type?: string; text?: string } | undefined;
          const text = content?.type === "text" && typeof content.text === "string" ? content.text : "";
          if (kind === "agent_message_chunk" && text) {
            streamedTextRef.current += text;
            const current = linesRef.current;
            const index = streamRef.current;
            if (index >= 0 && current[index]?.who === "agent") {
              const next = [...current];
              const target = next[index]!;
              next[index] = { ...target, text: target.text + text, streaming: true };
              commitLines(next);
            } else {
              // 事件先到、send() 尚未建占位行时，先建一条
              streamRef.current = current.length;
              commitLines([...current, { who: "agent", text, streaming: true }]);
            }
          } else if (kind === "tool_call") {
            // 流式过程中的工具调用作为折叠卡片插入，并结束当前文本流
            const current = linesRef.current;
            const index = streamRef.current;
            if (index >= 0) {
              const target = current[index];
              if (target?.who === "agent" && target.streaming) {
                const next = [...current];
                next[index] = { ...target, streaming: false };
                commitLines(next);
              }
            }
            streamRef.current = -1;
            const title = typeof update.title === "string" ? update.title : "工具调用";
            commitLines([...linesRef.current, { who: "system", kind: "tool", text: title }]);
          } else if (kind === "agent_thought_chunk" && text) {
            // 思考按段落聚合：正在输出时追加到最后一条思考卡片，否则新建
            const current = linesRef.current;
            const last = current[current.length - 1];
            if (last?.kind === "thought" && last.streaming) {
              const next = [...current];
              next[next.length - 1] = { ...last, text: last.text + text };
              commitLines(next);
            } else {
              commitLines([...current, { who: "system", kind: "thought", text, streaming: true }]);
            }
          }
        }
      },
      onError: () => undefined,
    });
    return () => stop();
  }, [attached, botId]);

  async function attach(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      const info = await api.attachCodeAgent(botId);
      if (!mountedRef.current) {
        void api.detachCodeAgent(botId).catch(() => undefined);
        return;
      }
      setAttached(true);
      setSessionId(info.sessionId);
      // 先取历史执行记录，让接管界面直接带上之前的对话，而不是从空白开始
      let history: TerminalLine[] = [];
      if (selected) {
        try {
          const raw = await api.codeAgentRunLog(botId, selected);
          history = runEntriesToLines(parseRunLog(raw));
        } catch {
          // 历史读取失败不影响接管
        }
      }
      commitLines([
        ...history,
        { who: "system", text: `—— 以上为历史记录 · 已接管会话 ${info.sessionId}（不是新会话）——` },
      ]);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function detach(): Promise<void> {
    setBusy(true);
    setError(null);
    try {
      await api.detachCodeAgent(botId);
      setAttached(false);
      commitLines([]);
      const list = await api.codeAgentRuns(botId, provider.provider);
      setRuns(list);
      if (list.length > 0) setSelected(list[0]!.taskId);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function send(): Promise<void> {
    const text = input.trim();
    if (!text || busy) return;
    setInput("");
    setBusy(true);
    setError(null);
    const current = linesRef.current;
    streamedTextRef.current = "";
    streamRef.current = current.length + 1; // 用户气泡之后紧跟流式占位行
    commitLines([...current, { who: "you", text }, { who: "agent", text: "", streaming: true }]);
    try {
      const result = await api.sendToCodeAgent(botId, text);
      // 事件流负责逐 chunk 追加；占位行仍为空时用完整结果兜底
      const next = [...linesRef.current];
      const index = streamRef.current;
      const target = index >= 0 ? next[index] : undefined;
      if (target?.who === "agent") {
        next[index] = { ...target, text: target.text || result.text, streaming: false };
      } else if (result.text) {
        // 工具调用会结束当前文本流；这里只补尚未流式输出的部分，避免重复
        const streamed = streamedTextRef.current;
        const suffix =
          streamed && result.text.startsWith(streamed)
            ? result.text.slice(streamed.length)
            : result.text;
        next.push({ who: "agent", text: suffix || result.text, streaming: false });
      }
      commitLines(next);
    } catch (caught) {
      // 回滚流式占位行，避免留下永远“思考中”的气泡
      const next = [...linesRef.current];
      const index = streamRef.current;
      const target = next[index];
      if (target?.who === "agent") {
        next[index] = { ...target, text: target.text || "（发送失败）", streaming: false };
        commitLines(next);
      }
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      streamRef.current = -1;
      setBusy(false);
    }
  }

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-sm">
      <ResizablePanel
        storageKey="hl.dialog.size.code-agent-session"
        defaultWidth={896}
        defaultHeight={Math.floor(window.innerHeight * 0.86)}
        className="sheet flex max-h-[98dvh] max-w-[96vw] flex-col overflow-hidden"
      >
        <header className="flex shrink-0 items-center gap-3 border-b border-black/[0.07] px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <h3 className="text-[15px] font-semibold">{provider.label} 会话</h3>
            <p className="truncate text-[12px] text-zinc-500">
              {attached ? `已接管 · ${sessionId}` : "历史执行记录；可接管当前会话直接操作"}
            </p>
          </div>
          {attached ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => void detach()}
              className="h-9 rounded-xl bg-zinc-900 px-4 text-[12px] font-medium text-white disabled:opacity-50"
            >
              退出接管
            </button>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => void attach()}
              className="h-9 rounded-xl bg-zinc-900 px-4 text-[12px] font-medium text-white disabled:opacity-50"
            >
              接管会话
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.05]"
            aria-label="关闭"
          >
            <XIcon size={14} />
          </button>
        </header>

        {error ? (
          <div className="mx-5 mt-3 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
            {error}
          </div>
        ) : null}

        {attached ? (
          <div className="flex min-h-0 flex-1 flex-col bg-zinc-50/60 px-5 py-4">
            {runs.length > 1 ? (
              <div className="thin-scroll mb-3 flex shrink-0 gap-1.5 overflow-x-auto border-b border-zinc-200 pb-2">
                <span className="shrink-0 py-1 text-[11.5px] text-zinc-400">历史</span>
                {runs.slice(0, 12).map((run) => (
                  <button
                    key={run.taskId}
                    type="button"
                    onClick={() => {
                      setSelected(run.taskId);
                      api.codeAgentRunLog(botId, run.taskId).then((raw) => {
                        streamRef.current = -1;
                        commitLines([
                          ...runEntriesToLines(parseRunLog(raw)),
                          { who: "system", text: `—— 已切换到历史记录 ${run.taskId} ——` },
                        ]);
                      }).catch(() => undefined);
                    }}
                    className={`shrink-0 rounded-md px-2 py-1 text-[11.5px] ${
                      selected === run.taskId
                        ? "bg-zinc-800 text-white"
                        : "bg-white text-zinc-500 hover:bg-zinc-100"
                    }`}
                  >
                    {run.taskId.replace("code-", "")} · {new Date(run.updatedAt).toLocaleString()}
                  </button>
                ))}
              </div>
            ) : null}
            <div className="thin-scroll min-h-0 flex-1 space-y-2 overflow-y-auto">
              {lines.map((line, index) => (
                <TerminalLineView key={index} line={line} />
              ))}
              <div ref={bottomRef} />
            </div>
            <div className="mt-3 flex items-center gap-2 rounded-xl border border-zinc-200 bg-white px-3 py-2">
              <span className="text-zinc-400">❯</span>
              <input
                value={input}
                aria-label="给执行手的指令"
                onChange={(event) => setInput(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") void send();
                }}
                placeholder={busy ? "执行中…" : "输入指令，回车发送"}
                className="min-w-0 flex-1 bg-transparent text-[12px] text-zinc-800 placeholder:text-zinc-400 focus:outline-none"
              />
              <button
                type="button"
                disabled={busy || !input.trim()}
                onClick={() => void send()}
                className="rounded-lg bg-zinc-900 px-3 py-1.5 text-[12px] text-white disabled:opacity-40"
              >
                发送
              </button>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 bg-white">
            <aside className="thin-scroll hidden w-52 shrink-0 overflow-y-auto border-r border-zinc-200 bg-zinc-50/60 p-2 sm:block">
              <div className="px-2 py-1 text-[11.5px] font-medium text-zinc-400">
                {provider.label} · 会话记录
              </div>
              {runs.length === 0 ? (
                <p className="px-2 py-4 text-[12px] text-zinc-400">还没有执行记录</p>
              ) : (
                runs.map((run) => (
                  <button
                    key={run.taskId}
                    type="button"
                    onClick={() => setSelected(run.taskId)}
                    className={`mt-1 flex w-full flex-col rounded-lg px-2 py-2 text-left ${
                      selected === run.taskId
                        ? "bg-white shadow-sm ring-1 ring-black/[0.06]"
                        : "hover:bg-white"
                    }`}
                  >
                    <span className="truncate text-[12px] text-zinc-700">
                      {run.taskId === "pi" || run.taskId === "codebuddy"
                        ? `${run.taskId} 会话`
                        : run.taskId.replace("code-", "")}
                    </span>
                    <span className="mt-0.5 text-[11.5px] text-zinc-400">
                      {new Date(run.updatedAt).toLocaleString()}
                    </span>
                  </button>
                ))
              )}
            </aside>
            <div className="thin-scroll min-w-0 flex-1 overflow-y-auto bg-zinc-50/60 px-5 py-4">
              {log.length === 0 ? (
                <p className="text-[12px] text-zinc-400">选择一条记录查看完整执行内容</p>
              ) : (
                runEntriesToLines(log).map((line, index) => (
                  <TerminalLineView key={index} line={line} />
                ))
              )}
              <div ref={bottomRef} />
            </div>
          </div>
        )}
      </ResizablePanel>
    </div>
  );
}

