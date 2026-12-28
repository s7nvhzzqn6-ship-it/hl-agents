import { useCallback, useEffect, useId, useRef, useState } from "react";
import type {
  ConnectorView,
  InboxEntryView,
  InboxView,
  ProactiveChannelView,
  ProactiveConfigView,
  ProactiveSuggestionView,
} from "@hl/contracts";
import { api } from "../core/index.ts";
import { DialogShell } from "./dialog-shell.tsx";
import { CheckIcon, InboxIcon } from "./icons.tsx";
import { normalizeModelDraft, PROACTIVE_MODEL_MAX_LENGTH } from "./proactive-model.ts";

const TYPE_LABEL: Record<InboxEntryView["type"], string> = {
  reply: "回复",
  question: "提问",
  failure: "失败",
  notice: "通知",
};

const TYPE_CLASS: Record<InboxEntryView["type"], string> = {
  reply: "bg-sky-500/10 text-sky-700",
  question: "bg-amber-500/10 text-amber-700",
  failure: "bg-rose-500/10 text-rose-700",
  notice: "bg-zinc-500/10 text-zinc-600",
};

const SOURCE_LABEL: Record<ProactiveSuggestionView["source"], string> = {
  session: "当前事务",
  learning: "自我学习",
  knowledge: "知识库",
  skill: "技能",
  bot: "子 Bot",
  self: "自主念头",
};

const CONFIDENCE_LABEL: Record<ProactiveSuggestionView["confidence"], string> = {
  high: "证据充分",
  medium: "可参考",
  low: "仅供参考",
};

const CHANNEL_LABEL: Record<"inbox" | "windows", string> = {
  inbox: "收件箱",
  windows: "Windows 弹窗",
};

const CONNECTOR_TOOL_HINT = /mail|email|smtp|notify|send|message|飞书|微信|feishu|wechat|lark/i;

function formatTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return "";
  }
}

export function InboxPanel({
  onClose,
  onOpenTurn,
  onError,
  embedded = false,
  refreshToken = 0,
  proactiveBotId = "",
}: {
  onClose: () => void;
  /** 点条目打开对应 Bot 的历史，并定位到那条回复 */
  onOpenTurn: (botId: string, turnId?: string) => void;
  onError?: (message: string) => void;
  /** 放在设置窗口里时，用普通内容区渲染，不套自己的 DialogShell */
  embedded?: boolean;
  /** 主动建议变化时由外部递增，刷新卡片内容 */
  refreshToken?: number;
  /** 主 Bot；主动思考开关作用于它 */
  proactiveBotId?: string;
}) {
  const [view, setView] = useState<InboxView | null>(null);
  const [suggestions, setSuggestions] = useState<Record<string, ProactiveSuggestionView>>({});
  const [proactiveConfig, setProactiveConfig] = useState<ProactiveConfigView | null>(null);
  const [showChannels, setShowChannels] = useState(false);
  const [modelDraft, setModelDraft] = useState("");
  const [connectorOptions, setConnectorOptions] = useState<
    Array<{ connectorId: string; tool: string; label: string }>
  >([]);
  // 用计数而非布尔：并发的配置写入各自持有一次 busy，避免先完成者提前解锁。
  const [busyCount, setBusyCount] = useState(0);
  const busy = busyCount > 0;
  const [error, setError] = useState<string | null>(null);

  const modelInputId = useId();
  // 配置写入串行化，避免并发 PATCH 的响应乱序覆盖彼此。
  const configWriteQueue = useRef<Promise<unknown>>(Promise.resolve());
  // 用 ref 保存最新配置，让连续操作（如快速切换开关）基于最新值计算，而非陈旧闭包。
  const configRef = useRef<ProactiveConfigView | null>(null);
  // 标记用户是否正在编辑模型名：加载配置时不覆盖正在编辑的内容。
  const modelEditing = useRef(false);
  // 配置加载序号：切换 Bot 时让旧请求作废，避免晚到的响应覆盖新 Bot 的配置。
  const configLoadSeq = useRef(0);
  const loadedBotId = useRef<string | null>(null);

  const applyConfig = useCallback((next: ProactiveConfigView | null) => {
    configRef.current = next;
    setProactiveConfig(next);
  }, []);

  const beginBusy = useCallback(() => setBusyCount((n) => n + 1), []);
  const endBusy = useCallback(() => setBusyCount((n) => Math.max(0, n - 1)), []);

  const load = useCallback(async () => {
    try {
      setView(await api.inbox());
      setError(null);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      onError?.(message);
    }
  }, [onError]);

  useEffect(() => {
    void load();
  }, [load]);

  const markRead = useCallback(
    async (input: { id?: string; botId?: string }) => {
      beginBusy();
      try {
        setView(await api.markInboxRead(input));
        setError(null);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        onError?.(message);
      } finally {
        endBusy();
      }
    },
    [onError, beginBusy, endBusy],
  );

  const loadSuggestions = useCallback(async (entries: InboxEntryView[]) => {
    const wanted = new Set(
      entries.map((entry) => entry.suggestionId).filter((value): value is string => Boolean(value)),
    );
    if (wanted.size === 0) {
      setSuggestions({});
      return;
    }
    const byBot = new Map<string, InboxEntryView[]>();
    for (const entry of entries) {
      if (!entry.suggestionId) continue;
      const list = byBot.get(entry.botId) ?? [];
      list.push(entry);
      byBot.set(entry.botId, list);
    }
    const next: Record<string, ProactiveSuggestionView> = {};
    await Promise.all(
      [...byBot.entries()].map(async ([botId, list]) => {
        try {
          const loaded = await api.proactive(botId);
          for (const suggestion of loaded.suggestions) {
            if (wanted.has(suggestion.id) && suggestion.status === "pending") {
              next[suggestion.id] = suggestion;
            }
          }
        } catch {
          // 单个 Bot 的建议读取失败不影响收件箱其余条目
        }
      }),
    );
    setSuggestions(next);
  }, []);

  useEffect(() => {
    void loadSuggestions(view?.entries ?? []);
  }, [view, refreshToken, loadSuggestions]);

  const actOnSuggestion = useCallback(
    async (botId: string, id: string, action: "accept" | "dismiss") => {
      beginBusy();
      try {
        if (action === "accept") {
          await api.acceptProactiveSuggestion(botId, id);
          setView(await api.inbox());
          onOpenTurn(botId);
          onClose();
        } else {
          await api.dismissProactiveSuggestion(botId, id);
          setView(await api.inbox());
        }
        setError(null);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        onError?.(message);
      } finally {
        endBusy();
      }
    },
    [onClose, onError, onOpenTurn, beginBusy, endBusy],
  );

  const loadProactiveConfig = useCallback(async () => {
    if (!proactiveBotId) {
      configLoadSeq.current += 1;
      loadedBotId.current = null;
      modelEditing.current = false;
      applyConfig(null);
      setModelDraft("");
      return;
    }
    // 切换 Bot 时结束编辑态（旧 Bot 的草稿不应带到新 Bot）。
    if (loadedBotId.current !== proactiveBotId) {
      loadedBotId.current = proactiveBotId;
      modelEditing.current = false;
    }
    const seq = ++configLoadSeq.current;
    try {
      const loaded = await api.proactive(proactiveBotId);
      if (seq !== configLoadSeq.current) return; // 过期响应，丢弃
      applyConfig(loaded.config);
      // refreshToken 变化可能随时到达；用户正在编辑时不要把输入框重置回服务端值。
      if (!modelEditing.current) setModelDraft(loaded.config.model ?? "");
    } catch {
      if (seq !== configLoadSeq.current) return;
      applyConfig(null);
    }
  }, [proactiveBotId, applyConfig]);

  useEffect(() => {
    void loadProactiveConfig();
  }, [loadProactiveConfig, refreshToken]);

  useEffect(() => {
    let alive = true;
    void api
      .connectors()
      .then((view: { connectors: ConnectorView[] }) => {
        if (!alive) return;
        const options: Array<{ connectorId: string; tool: string; label: string }> = [];
        for (const connector of view.connectors) {
          if (!connector.enabled) continue;
          for (const tool of connector.tools) {
            if (!CONNECTOR_TOOL_HINT.test(tool.name + " " + tool.description)) continue;
            options.push({
              connectorId: connector.id,
              tool: tool.name,
              label: `${connector.title} · ${tool.name}`,
            });
          }
        }
        setConnectorOptions(options.slice(0, 12));
      })
      .catch(() => setConnectorOptions([]));
    return () => {
      alive = false;
    };
  }, []);

  // 串行化配置写入：基于 configRef 的最新快照构造 patch，响应按序应用，
  // 避免并发 PATCH 的乱序响应覆盖彼此，也避免 toggle 基于陈旧 enabled 反向切换。
  const writeConfig = useCallback(
    async (build: (current: ProactiveConfigView) => Partial<ProactiveConfigView>) => {
      const botId = proactiveBotId;
      const current = configRef.current;
      if (!botId || !current) return;
      beginBusy();
      const task = configWriteQueue.current.then(async () => {
        // 队列真正执行时再读一次快照，确保基于最新配置构造 patch。
        const latest = configRef.current;
        if (!latest) return;
        try {
          const updated = await api.updateProactiveConfig(botId, build(latest));
          // 写入期间切换了 Bot：丢弃过期响应，避免把旧 Bot 配置显示到新 Bot。
          if (loadedBotId.current !== botId) return;
          applyConfig(updated);
          // 后端可能 trim 或回退；用返回值校正输入框，避免 UI 与真实配置脱节。
          if (!modelEditing.current) setModelDraft(updated.model ?? "");
          setError(null);
        } catch (err) {
          if (loadedBotId.current !== botId) return;
          const message = err instanceof Error ? err.message : String(err);
          setError(message);
          onError?.(message);
          // 失败时把输入框回滚到真实配置值，不显示未落库的草稿。
          setModelDraft(configRef.current?.model ?? "");
        } finally {
          endBusy();
        }
      });
      // 让队列无论成功失败都继续，避免一次失败卡死后续写入。
      configWriteQueue.current = task.catch(() => undefined);
      await task;
    },
    [proactiveBotId, applyConfig, beginBusy, endBusy, onError],
  );

  const toggleChannel = useCallback(
    (channel: ProactiveChannelView) => {
      void writeConfig((current) => {
        const entries = current.channels;
        const exists = entries.some((entry) =>
          entry.type === "connector"
            ? channel.type === "connector" &&
              entry.connectorId === channel.connectorId &&
              entry.tool === channel.tool
            : entry.type === channel.type,
        );
        const next = exists
          ? entries.filter((entry) =>
              entry.type === "connector"
                ? !(channel.type === "connector" &&
                    entry.connectorId === channel.connectorId &&
                    entry.tool === channel.tool)
                : entry.type !== channel.type,
            )
          : [...entries, channel];
        return { channels: next };
      });
    },
    [writeConfig],
  );

  const saveModel = useCallback(
    (model: string) => {
      void writeConfig(() => ({ model }));
    },
    [writeConfig],
  );

  const channelLabel = useCallback(
    (channel: ProactiveChannelView): string => {
      if (channel.type === "connector") {
        return (
          channel.label ??
          connectorOptions.find(
            (option) =>
              option.connectorId === channel.connectorId && option.tool === channel.tool,
          )?.label ??
          `${channel.connectorId}/${channel.tool}`
        );
      }
      return CHANNEL_LABEL[channel.type];
    },
    [connectorOptions],
  );

  const toggleProactive = useCallback(() => {
    void writeConfig((current) => ({ enabled: !current.enabled }));
  }, [writeConfig]);

  const entries = view?.entries ?? [];
  const unreadTotal = view?.unreadTotal ?? 0;

  const header = (
    <div className="flex items-center justify-between gap-3">
      <span className="min-w-0 flex-1 truncate text-[12px] text-zinc-500">
        {embedded
          ? unreadTotal > 0
            ? `${unreadTotal} 条未读`
            : "暂无未读"
          : unreadTotal > 0
            ? `${unreadTotal} 条未读 · 需要你处理的失败，以及 Bot 主动发现的建议；普通回复仍在对话历史里。`
            : "需要你处理的失败，以及 Bot 主动发现的建议；普通回复仍在对话历史里。"}
      </span>
      {proactiveBotId && proactiveConfig ? (
        <>
          <button
            type="button"
            disabled={busy}
            onClick={() => setShowChannels((value) => !value)}
            className="h-8 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
          >
            通知方式
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void toggleProactive()}
            className="h-8 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:cursor-not-allowed disabled:opacity-40"
          >
            主动思考：{proactiveConfig.enabled ? "开启" : "暂停"}
          </button>
        </>
      ) : null}
      <button
        type="button"
        disabled={busy || unreadTotal === 0}
        onClick={() => void markRead({})}
        className="h-8 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:cursor-not-allowed disabled:opacity-40"
      >
        全部标记已读
      </button>
    </div>
  );

  const body = (
    <div className="space-y-2">
        {showChannels && proactiveConfig ? (
          <div className="rounded-xl border border-black/[0.06] bg-zinc-50/80 px-3 py-2.5">
            <div className="mb-2 text-[12px] text-zinc-500">
              选择主 Bot 发现问题时要用的通知方式；邮件和后续 IM 走连接器，可多选。
            </div>
            <div className="flex flex-wrap gap-1.5">
              {([
                { type: "inbox" as const },
                { type: "windows" as const },
                ...connectorOptions.map((option) => ({
                  type: "connector" as const,
                  connectorId: option.connectorId,
                  tool: option.tool,
                  label: option.label,
                })),
              ] as ProactiveChannelView[]).map((channel) => {
                const key =
                  channel.type === "connector"
                    ? `${channel.connectorId}/${channel.tool}`
                    : channel.type;
                const selected = proactiveConfig.channels.some((entry) =>
                  entry.type === "connector"
                    ? channel.type === "connector" &&
                      entry.connectorId === channel.connectorId &&
                      entry.tool === channel.tool
                    : entry.type === channel.type,
                );
                return (
                  <button
                    key={key}
                    type="button"
                    disabled={busy}
                    onClick={() => void toggleChannel(channel)}
                    className={
                      "rounded-full border px-2.5 py-1 text-[12px] transition disabled:opacity-40 " +
                      (selected
                        ? "border-zinc-900 bg-zinc-900 text-white"
                        : "border-black/10 bg-white text-zinc-700 hover:bg-black/[0.04]")
                    }
                  >
                    {channelLabel(channel)}
                  </button>
                );
              })}
              {connectorOptions.length === 0 ? (
                <span className="text-[12px] text-zinc-400">
                  暂无邮件/IM 连接器，可在「连接器」中添加。
                </span>
              ) : null}
            </div>
            <div className="mt-2 text-[11.5px] text-zinc-400">
              当前：{proactiveConfig.channels.length ? proactiveConfig.channels.map(channelLabel).join("、") : "仅保存建议，不通知"}
            </div>
            <div className="mt-3 border-t border-black/[0.06] pt-2.5">
              <label htmlFor={modelInputId} className="mb-1 block text-[11.5px] text-zinc-500">
                外环思考模型（留空跟随全局默认；可用便宜模型跑后台审核）
              </label>
              <input
                id={modelInputId}
                type="text"
                value={modelDraft}
                disabled={busy}
                maxLength={PROACTIVE_MODEL_MAX_LENGTH}
                placeholder="例如 deepseek-flash"
                onChange={(event) => {
                  modelEditing.current = true;
                  setModelDraft(event.target.value);
                }}
                onBlur={() => {
                  // 与后端 normalizeModel 规则一致：非法值回滚，不提交也不会显示未落库的草稿。
                  const next = normalizeModelDraft(modelDraft);
                  modelEditing.current = false;
                  if (next === null) {
                    setModelDraft(proactiveConfig.model ?? "");
                    return;
                  }
                  if (next !== (proactiveConfig.model ?? "")) saveModel(next);
                }}
                className="h-8 w-full rounded-lg border border-black/10 bg-white px-2.5 text-[12px] text-zinc-800 outline-none focus:border-zinc-400 disabled:opacity-40"
              />
            </div>
          </div>
        ) : null}
        {error ? (
          <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
            {error}
          </div>
        ) : null}
        {!view ? (
          <div className="px-3 py-8 text-center text-[13px] text-zinc-500">加载中…</div>
        ) : entries.length === 0 ? (
          <div className="flex flex-col items-center gap-2 px-3 py-12 text-center">
            <InboxIcon size={28} />
            <p className="text-[13px] text-zinc-600">收件箱是空的</p>
            <p className="text-[12px] text-zinc-500">
              后台结果无法写回对话、或回复失败需要处理时才会出现在这里。
            </p>
          </div>
        ) : (
          entries.map((entry) => {
            const suggestion = entry.suggestionId ? suggestions[entry.suggestionId] : undefined;
            return (
            <div
              key={entry.id}
              className={
                "rounded-xl px-3 py-2.5 ring-1 transition " +
                (entry.read
                  ? "bg-white ring-black/[0.06]"
                  : "bg-sky-500/[0.04] ring-sky-500/20")
              }
            >
              <div className="flex items-start gap-2.5">
                <span className="min-w-0 flex-1">
                  <span className="flex flex-wrap items-center gap-1.5">
                    <span className={"shrink-0 rounded-full px-1.5 py-0.5 text-[11.5px] " + (suggestion ? "bg-violet-500/10 text-violet-700" : TYPE_CLASS[entry.type])}>
                      {suggestion ? "主动建议" : TYPE_LABEL[entry.type]}
                    </span>
                    <span className="truncate text-[12px] font-medium text-zinc-900">
                      {entry.botName || entry.botId}
                    </span>
                    {!entry.read ? (
                      <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-sky-500" aria-label="未读" />
                    ) : null}
                  </span>
                  <span className="mt-1 block break-words text-[12px] leading-5 text-zinc-700">
                    {entry.title}
                  </span>
                  {!suggestion && entry.detail ? (
                    <span className="mt-1 block whitespace-pre-wrap break-words text-[11.5px] leading-5 text-zinc-600">
                      {entry.detail}
                    </span>
                  ) : null}
                  {suggestion ? (
                    <>
                      <span className="mt-1 block break-words text-[11.5px] leading-5 text-zinc-600">
                        {suggestion.detail}
                      </span>
                      <span className="mt-1 block break-words text-[11.5px] leading-4 text-zinc-500">
                        理由：{suggestion.reason}
                      </span>
                      <span className="mt-1 block text-[11.5px] text-zinc-400">
                        {SOURCE_LABEL[suggestion.source]} · {CONFIDENCE_LABEL[suggestion.confidence]} · 只有你点采纳才会执行
                      </span>
                    </>
                  ) : null}
                  <span className="mt-1 block text-[11.5px] text-zinc-400">
                    {formatTime(entry.createdAt)}
                  </span>
                </span>
                <span className="flex shrink-0 flex-col gap-1.5">
                  {suggestion ? (
                    <>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void actOnSuggestion(entry.botId, suggestion.id, "accept")}
                        className="rounded-lg bg-zinc-900 px-2 py-1 text-[12px] text-white transition hover:bg-zinc-700 disabled:opacity-40"
                      >
                        采纳并运行
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => void actOnSuggestion(entry.botId, suggestion.id, "dismiss")}
                        className="rounded-lg border border-black/10 px-2 py-1 text-[12px] text-zinc-600 transition hover:bg-black/[0.04] disabled:opacity-40"
                      >
                        忽略
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => {
                        onOpenTurn(entry.botId, entry.turnId);
                        onClose();
                      }}
                      className="rounded-lg border border-black/10 px-2 py-1 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
                    >
                      查看
                    </button>
                  )}
                  {!entry.read && !suggestion ? (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => void markRead({ id: entry.id })}
                      className="flex items-center justify-center gap-1 rounded-lg px-2 py-1 text-[12px] text-zinc-500 transition hover:bg-black/[0.04] hover:text-zinc-800 disabled:opacity-40"
                    >
                      <CheckIcon size={12} />
                      已读
                    </button>
                  ) : null}
                </span>
              </div>
            </div>
            );
          })
        )}
    </div>
  );

  if (embedded) {
    return (
      <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-[var(--canvas)]">
        <div className="border-b border-[var(--hairline)] bg-[var(--surface-1)] px-4 py-2.5 sm:px-6">
          {header}
        </div>
        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-4 sm:px-6">{body}</div>
      </div>
    );
  }

  return (
    <DialogShell
      title="收件箱"
      subtitle={
        unreadTotal > 0
          ? `${unreadTotal} 条未读 · 无法写回对话的结果与失败`
          : "无法写回对话的结果与失败"
      }
      onClose={onClose}
      wide
      footer={header}
    >
      {body}
    </DialogShell>
  );
}
