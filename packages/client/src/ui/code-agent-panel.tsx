import { useEffect, useRef, useState } from "react";
import type { CodeAgentConfigView, CodeAgentProviderView } from "@hl/protocol";
import { api, openHostStream } from "../core/index.ts";
import { XIcon } from "./icons.tsx";
import { DialogShell, Toggle } from "./dialog-shell.tsx";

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
      <div className="flex h-[86vh] w-full max-w-4xl flex-col overflow-hidden rounded-2xl bg-white shadow-2xl">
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
                <span className="shrink-0 py-1 text-[10px] text-zinc-400">历史</span>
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
                    className={`shrink-0 rounded-md px-2 py-1 text-[10px] ${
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
                className="rounded-lg bg-zinc-900 px-3 py-1.5 text-[11px] text-white disabled:opacity-40"
              >
                发送
              </button>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 bg-white">
            <aside className="thin-scroll w-52 shrink-0 overflow-y-auto border-r border-zinc-200 bg-zinc-50/60 p-2">
              <div className="px-2 py-1 text-[10px] font-medium uppercase tracking-wider text-zinc-400">
                {provider.label} · 会话记录
              </div>
              {runs.length === 0 ? (
                <p className="px-2 py-4 text-[11px] text-zinc-400">还没有执行记录</p>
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
                    <span className="truncate text-[11px] text-zinc-700">
                      {run.taskId === "pi" || run.taskId === "codebuddy"
                        ? `${run.taskId} 会话`
                        : run.taskId.replace("code-", "")}
                    </span>
                    <span className="mt-0.5 text-[10px] text-zinc-400">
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
      </div>
    </div>
  );
}

function parseEnvDraft(value: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of value.split("\n")) {
    const index = line.indexOf("=");
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    if (key) env[key] = line.slice(index + 1).trim();
  }
  return env;
}

export function CodeAgentConfigDialog({
  provider,
  onClose,
  onSaved,
}: {
  provider: CodeAgentProviderView;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [config, setConfig] = useState<CodeAgentConfigView | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  /** extraEnv 的文本草稿：直接由对象反推会在回车时丢掉换行 */
  const [envDraft, setEnvDraft] = useState("");
  const isPi = provider.provider === "pi";

  useEffect(() => {
    let alive = true;
    setLoadError(null);
    api
      .codeAgentConfig(provider.provider)
      .then((loaded) => {
        if (!alive) return;
        setConfig(loaded);
        setEnvDraft(
          loaded.extraEnv
            ? Object.entries(loaded.extraEnv)
                .map(([key, value]) => key + "=" + value)
                .join("\n")
            : "",
        );
      })
      .catch((caught) => {
        if (alive) setLoadError(caught instanceof Error ? caught.message : String(caught));
      });
    return () => {
      alive = false;
    };
  }, [provider.provider, reloadKey]);

  const field = (
    label: string,
    key: keyof CodeAgentConfigView,
    placeholder: string,
    hint?: string,
  ) => (
    <label className="block">
      <span className="text-[12px] font-medium text-zinc-700">{label}</span>
      <input
        type="text"
        value={typeof config?.[key] === "string" ? String(config[key]) : ""}
        placeholder={placeholder}
        onChange={(event) =>
          setConfig((current) =>
            current ? { ...current, [key]: event.target.value } : current,
          )
        }
        className="mt-1 h-10 w-full rounded-xl border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
      />
      {hint ? <span className="mt-1 block text-[10.5px] text-zinc-500">{hint}</span> : null}
    </label>
  );

  async function save(): Promise<void> {
    if (!config) return;
    setSaving(true);
    setError(null);
    try {
      const input: Partial<CodeAgentConfigView> & { apiKey?: string } = {
        apiKeyRef: config.apiKeyRef,
        baseUrl: config.baseUrl,
        defaultModel: config.defaultModel,
        extraEnv: parseEnvDraft(envDraft),
      };
      if (isPi) {
        input.modelProvider = config.modelProvider;
        input.thinking = config.thinking;
      } else {
        input.fallbackModel = config.fallbackModel;
        input.authMethod = config.authMethod;
        input.internetEnvironment = config.internetEnvironment;
        input.sandbox = config.sandbox;
      }
      if (apiKey.trim()) input.apiKey = apiKey.trim();
      await api.updateCodeAgentConfig(provider.provider, input);
      onSaved();
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  async function clearConfig(): Promise<void> {
    if (!window.confirm("恢复默认配置？当前填写的内容会丢失。")) return;
    setSaving(true);
    setError(null);
    try {
      await api.resetCodeAgentConfig(provider.provider);
      onSaved();
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  return (
    <DialogShell
      title={`${provider.label} 配置`}
      subtitle="全局默认值；单个 Bot 仍可覆盖模型与权限"
      onClose={onClose}
      wide
    >
      {config === null ? (
        loadError ? (
          <div className="flex flex-col items-center gap-3 px-1 py-8 text-[12px] text-rose-600">
            <p>{loadError}</p>
            <button
              type="button"
              onClick={() => setReloadKey((value) => value + 1)}
              className="rounded-lg border border-black/[0.1] px-3 py-1 text-[12px] text-zinc-700 hover:bg-black/[0.04]"
            >
              重试
            </button>
          </div>
        ) : (
          <p className="px-1 py-8 text-center text-[12px] text-zinc-500">加载中…</p>
        )
      ) : (
        <div className="space-y-5">
          <div className="rounded-xl bg-black/[0.03] p-3">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-medium text-zinc-900">凭据</span>
              <span
                className={`rounded-full px-1.5 py-0.5 text-[10px] ${
                  config.hasApiKey
                    ? "bg-emerald-500/10 text-emerald-700"
                    : "bg-black/[0.06] text-zinc-500"
                }`}
              >
                {config.hasApiKey ? "已配置" : "未配置（沿用 CLI 登录态）"}
              </span>
            </div>
            {config.apiKeyLabel ? (
              <div className="mt-1 text-[10.5px] text-zinc-500">
                保管库条目：{config.apiKeyLabel}
              </div>
            ) : null}
            <input
              type="password"
              value={apiKey}
              placeholder={config.hasApiKey ? "留空表示保持不变" : "填入 API key，加密存进保管库"}
              onChange={(event) => setApiKey(event.target.value)}
              className="mt-2 h-10 w-full rounded-xl border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
            />
            {!isPi ? (
              <p className="mt-2 text-[10.5px] leading-relaxed text-zinc-500">
                扫码登录请在终端运行 <code>codebuddy</code>；API key 与登录态二选一。
              </p>
            ) : null}
          </div>

          <div className="space-y-3">
            <div className="text-[13px] font-medium text-zinc-900">连接与模型</div>
            {isPi ? (
              <>
                {field("模型 Provider", "modelProvider", "deepseek", "deepseek / openai / google / anthropic …")}
                {field("自定义端点", "baseUrl", "https://api.example.com/v1", "留空用该 provider 的默认地址")}
              </>
            ) : (
              <>
                {field("认证方式", "authMethod", "api-key", "iOA / external / internal / selfhosted / api-key")}
                {field(
                  "网络环境",
                  "internetEnvironment",
                  "留空为海外版",
                  "中国版填 internal，iOA 版填 ioa",
                )}
              </>
            )}
            {field("默认模型", "defaultModel", "留空用执行手内置默认", "单个 Bot 可在编码助手 Tab 里覆盖")}
            {!isPi ? field("备用模型", "fallbackModel", "留空不设置") : null}
          </div>

          <div className="space-y-3">
            <div className="text-[13px] font-medium text-zinc-900">高级</div>
            {isPi
              ? field("思考强度", "thinking", "medium", "off / minimal / low / medium / high / xhigh / max")
              : (
                <label className="flex items-center justify-between rounded-xl bg-black/[0.03] px-3 py-2.5">
                  <span>
                    <span className="block text-[12px] font-medium text-zinc-700">命令隔离沙箱</span>
                    <span className="mt-0.5 block text-[10.5px] text-zinc-500">
                      让执行手的命令跑在隔离层
                    </span>
                  </span>
                  <Toggle
                    checked={Boolean(config.sandbox)}
                    label="命令隔离沙箱"
                    onChange={(next) => setConfig((current) => (current ? { ...current, sandbox: next } : current))}
                  />
                </label>
              )}
            <label className="block">
              <span className="text-[12px] font-medium text-zinc-700">额外环境变量</span>
              <textarea
                value={envDraft}
                placeholder={"PI_ACP_ENABLE_EMBEDDED_CONTEXT=true"}
                rows={3}
                onChange={(event) => setEnvDraft(event.target.value)}
                className="mt-1 w-full rounded-xl border border-black/[0.08] bg-white px-3 py-2 text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
              />
              <span className="mt-1 block text-[10.5px] text-zinc-500">每行一个 KEY=value；不要在这里放密钥。</span>
            </label>
          </div>

          {error ? (
            <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
              {error}
            </div>
          ) : null}

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={saving || !config}
              onClick={() => void save()}
              className="h-10 flex-1 rounded-xl bg-zinc-900 text-[13px] font-medium text-white disabled:opacity-50"
            >
              {saving ? "保存中…" : "保存配置"}
            </button>
            <button
              type="button"
              disabled={saving || !config}
              onClick={() => void clearConfig()}
              className="h-10 rounded-xl bg-black/[0.06] px-4 text-[13px] text-zinc-700 hover:bg-black/[0.1] disabled:opacity-50"
            >
              恢复默认
            </button>
          </div>
        </div>
      )}
    </DialogShell>
  );
}

