import { useCallback, useEffect, useState } from "react";
import type {
  ConnectorView,
  InboxEntryView,
  InboxView,
  ProactiveChannelView,
  ProactiveConfigView,
  ProactiveSuggestionView,
} from "@hl/protocol";
import { api } from "../core/index.ts";
import { DialogShell } from "./dialog-shell.tsx";
import { CheckIcon, InboxIcon } from "./icons.tsx";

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
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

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
      setBusy(true);
      try {
        setView(await api.markInboxRead(input));
        setError(null);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        onError?.(message);
      } finally {
        setBusy(false);
      }
    },
    [onError],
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
      setBusy(true);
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
        setBusy(false);
      }
    },
    [onClose, onError, onOpenTurn],
  );

  const loadProactiveConfig = useCallback(async () => {
    if (!proactiveBotId) {
      setProactiveConfig(null);
      return;
    }
    try {
      const loaded = await api.proactive(proactiveBotId);
      setProactiveConfig(loaded.config);
      setModelDraft(loaded.config.model ?? "");
    } catch {
      setProactiveConfig(null);
    }
  }, [proactiveBotId]);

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

  const toggleChannel = useCallback(
    async (channel: ProactiveChannelView) => {
      if (!proactiveBotId || !proactiveConfig) return;
      const current = proactiveConfig.channels;
      const exists = current.some((entry) =>
        entry.type === "connector"
          ? channel.type === "connector" &&
            entry.connectorId === channel.connectorId &&
            entry.tool === channel.tool
          : entry.type === channel.type,
      );
      const next = exists
        ? current.filter((entry) =>
            entry.type === "connector"
              ? !(channel.type === "connector" &&
                  entry.connectorId === channel.connectorId &&
                  entry.tool === channel.tool)
              : entry.type !== channel.type,
          )
        : [...current, channel];
      setBusy(true);
      try {
        setProactiveConfig(
          await api.updateProactiveConfig(proactiveBotId, { channels: next }),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        onError?.(message);
      } finally {
        setBusy(false);
      }
    },
    [onError, proactiveBotId, proactiveConfig],
  );

  const saveModel = useCallback(
    async (model: string) => {
      if (!proactiveBotId || !proactiveConfig) return;
      setBusy(true);
      try {
        setProactiveConfig(
          await api.updateProactiveConfig(proactiveBotId, { model }),
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        setError(message);
        onError?.(message);
      } finally {
        setBusy(false);
      }
    },
    [onError, proactiveBotId, proactiveConfig],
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

  const toggleProactive = useCallback(async () => {
    if (!proactiveBotId || !proactiveConfig) return;
    setBusy(true);
    try {
      setProactiveConfig(
        await api.updateProactiveConfig(proactiveBotId, { enabled: !proactiveConfig.enabled }),
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      onError?.(message);
    } finally {
      setBusy(false);
    }
  }, [proactiveBotId, onError, proactiveConfig]);

  const entries = view?.entries ?? [];
  const unreadTotal = view?.unreadTotal ?? 0;

  const header = (
    <div className="flex items-center justify-between gap-3">
      <span className="min-w-0 flex-1 truncate text-[12px] text-zinc-500">
        {unreadTotal > 0 ? `${unreadTotal} 条未读 · ` : ""}
        需要你处理的失败，以及 Bot 主动发现的建议；普通回复仍在对话历史里。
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
              <label className="mb-1 block text-[11.5px] text-zinc-500">
                外环思考模型（留空跟随全局默认；可用便宜模型跑后台审核）
              </label>
              <input
                type="text"
                value={modelDraft}
                disabled={busy}
                placeholder="例如 deepseek-flash"
                onChange={(event) => setModelDraft(event.target.value)}
                onBlur={() => {
                  const next = modelDraft.trim();
                  if (next !== (proactiveConfig.model ?? "")) void saveModel(next);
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
      <div className="flex h-full min-h-0 flex-1 flex-col overflow-hidden bg-white">
        <div className="border-b border-black/[0.06] px-4 sm:px-6">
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
