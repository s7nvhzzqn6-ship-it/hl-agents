import { useCallback, useEffect, useRef, useState } from "react";
import type {
  ConnectorView,
  ProactiveBudgetView,
  ProactiveChannelView,
  ProactiveConfigView,
} from "@hl/contracts";
import { Brain, RefreshCw } from "lucide-react";
import { api } from "../../core/index.ts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  LoadingState,
  Switch,
} from "../../ui/kit/index.ts";
import { errorMessage } from "./helpers.ts";

const PROACTIVE_MODEL_MAX_LENGTH = 120;
const CHANNEL_LABEL: Record<"inbox" | "windows", string> = {
  inbox: "收件箱",
  windows: "Windows 弹窗",
};
const CONNECTOR_TOOL_HINT = /mail|email|smtp|notify|send|message|飞书|微信|feishu|wechat|lark/i;

function normalizeModelDraft(raw: string): string | null {
  const value = raw.trim();
  if (value.length > PROACTIVE_MODEL_MAX_LENGTH || /[\r\n]/.test(value)) return null;
  return value;
}

interface ConnectorOption {
  connectorId: string;
  tool: string;
  label: string;
}

export function ProactiveConfigCard({
  botId,
  botName,
}: {
  botId: string | null;
  botName?: string;
}) {
  const [config, setConfig] = useState<ProactiveConfigView | null>(null);
  const [budget, setBudget] = useState<ProactiveBudgetView | null>(null);
  const [connectorOptions, setConnectorOptions] = useState<ConnectorOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [busyCount, setBusyCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [modelDraft, setModelDraft] = useState("");
  const [intervalDraft, setIntervalDraft] = useState("0");
  const [maxDraft, setMaxDraft] = useState("-1");

  const configRef = useRef<ProactiveConfigView | null>(null);
  const loadedBotId = useRef<string | null>(null);
  const modelEditing = useRef(false);
  const queueRef = useRef<Promise<unknown>>(Promise.resolve());
  const busy = busyCount > 0;

  const applyConfig = useCallback((next: ProactiveConfigView | null, syncDrafts: boolean) => {
    configRef.current = next;
    setConfig(next);
    if (next && syncDrafts) {
      setModelDraft(next.model ?? "");
      setIntervalDraft(String(next.intervalMinutes ?? 0));
      setMaxDraft(String(next.maxPerDay ?? -1));
    }
  }, []);

  const beginBusy = useCallback(() => setBusyCount((count) => count + 1), []);
  const endBusy = useCallback(() => setBusyCount((count) => Math.max(0, count - 1)), []);

  useEffect(() => {
    let cancelled = false;
    if (!botId) {
      loadedBotId.current = null;
      modelEditing.current = false;
      applyConfig(null, true);
      setBudget(null);
      setLoading(false);
      return;
    }
    if (loadedBotId.current !== botId) {
      loadedBotId.current = botId;
      modelEditing.current = false;
      applyConfig(null, true);
      setModelDraft("");
      setIntervalDraft("0");
      setMaxDraft("-1");
    }
    setLoading(true);
    setError(null);
    void api
      .proactive(botId)
      .then((loaded) => {
        if (cancelled) return;
        applyConfig(loaded.config, !modelEditing.current);
        setBudget(loaded.budget ?? null);
      })
      .catch((caught) => {
        if (cancelled) return;
        applyConfig(null, true);
        setError(errorMessage(caught, "无法读取主动思考配置"));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [botId, reloadNonce, applyConfig]);

  useEffect(() => {
    let alive = true;
    void api
      .connectors()
      .then((view: { connectors: ConnectorView[] }) => {
        if (!alive) return;
        const options: ConnectorOption[] = [];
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

  const writeConfig = useCallback(
    async (build: (current: ProactiveConfigView) => Partial<ProactiveConfigView>): Promise<void> => {
      const targetBotId = botId;
      const current = configRef.current;
      if (!targetBotId || !current) return;
      beginBusy();
      const task = queueRef.current.then(async () => {
        const latest = configRef.current;
        if (!latest) return;
        try {
          const updated = await api.updateProactiveConfig(targetBotId, build(latest));
          if (loadedBotId.current !== targetBotId) return;
          applyConfig(updated, false);
          if (!modelEditing.current) setModelDraft(updated.model ?? "");
          setIntervalDraft(String(updated.intervalMinutes ?? 0));
          setMaxDraft(String(updated.maxPerDay ?? -1));
          setError(null);
        } catch (caught) {
          if (loadedBotId.current !== targetBotId) return;
          const message = errorMessage(caught, "保存主动思考配置失败");
          setError(message);
          setModelDraft(configRef.current?.model ?? "");
          setIntervalDraft(String(configRef.current?.intervalMinutes ?? 0));
          setMaxDraft(String(configRef.current?.maxPerDay ?? -1));
        } finally {
          endBusy();
        }
      });
      queueRef.current = task.catch(() => undefined);
      await task;
    },
    [botId, applyConfig, beginBusy, endBusy],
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

  function toggleChannel(channel: ProactiveChannelView): void {
    void writeConfig((current) => {
      const entries = current.channels;
      const same = (entry: ProactiveChannelView): boolean =>
        entry.type === "connector"
          ? channel.type === "connector" &&
            entry.connectorId === channel.connectorId &&
            entry.tool === channel.tool
          : entry.type === channel.type;
      const exists = entries.some(same);
      return { channels: exists ? entries.filter((entry) => !same(entry)) : [...entries, channel] };
    });
  }

  function commitModel(): void {
    const next = normalizeModelDraft(modelDraft);
    modelEditing.current = false;
    if (next === null) {
      setModelDraft(configRef.current?.model ?? "");
      return;
    }
    if (next !== (configRef.current?.model ?? "")) {
      void writeConfig(() => ({ model: next }));
    }
  }

  function commitInterval(): void {
    const parsed = Number(intervalDraft);
    if (!Number.isFinite(parsed) || parsed < 0) {
      setIntervalDraft(String(configRef.current?.intervalMinutes ?? 0));
      return;
    }
    const next = Math.round(parsed);
    if (next !== (configRef.current?.intervalMinutes ?? 0)) {
      void writeConfig(() => ({ intervalMinutes: next }));
    } else {
      setIntervalDraft(String(next));
    }
  }

  function commitMax(): void {
    const parsed = Number(maxDraft);
    if (!Number.isFinite(parsed) || (parsed < -1)) {
      setMaxDraft(String(configRef.current?.maxPerDay ?? -1));
      return;
    }
    const next = Math.round(parsed);
    if (next !== (configRef.current?.maxPerDay ?? -1)) {
      void writeConfig(() => ({ maxPerDay: next }));
    } else {
      setMaxDraft(String(next));
    }
  }

  const channelOptions: ProactiveChannelView[] = [
    { type: "inbox" },
    { type: "windows" },
    ...connectorOptions.map(
      (option): ProactiveChannelView => ({
        type: "connector",
        connectorId: option.connectorId,
        tool: option.tool,
        label: option.label,
      }),
    ),
  ];

  return (
    <Card>
      <CardHeader>
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-[var(--surface-2)] text-[var(--text-2)]">
            <Brain size={15} />
          </span>
          <div className="min-w-0">
            <CardTitle className="flex flex-wrap items-center gap-1.5 text-[13px]">
              主动思考
              {botName ? (
                <span className="truncate text-[11.5px] font-normal text-[var(--text-3)]">
                  · {botName}
                </span>
              ) : null}
              {config ? (
                <Badge tone={config.enabled ? "success" : "neutral"}>
                  {config.enabled ? "已开启" : "已暂停"}
                </Badge>
              ) : null}
            </CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              Bot 会在后台主动发现问题并把建议放入收件箱；只有你采纳后才会执行。
            </p>
          </div>
        </div>
        <Button
          variant="ghost"
          size="xs"
          icon={<RefreshCw size={12} />}
          disabled={!botId || loading || busy}
          loading={loading && Boolean(config)}
          onClick={() => setReloadNonce((value) => value + 1)}
        >
          刷新
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        {!botId ? (
          <p className="text-[12px] text-[var(--text-3)]">没有可用的 Bot，无法配置主动思考。</p>
        ) : loading && !config ? (
          <LoadingState label="正在读取主动思考配置…" />
        ) : !config ? (
          <p className="text-[12px] text-[var(--danger)]">
            {error ?? "无法读取主动思考配置"}
          </p>
        ) : (
          <>
            {error ? (
              <div className="rounded-lg border border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]">
                {error}
              </div>
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5">
              <div className="min-w-0">
                <div className="text-[12.5px] font-medium text-[var(--text-1)]">启用主动思考</div>
                <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                  暂停后后台不再产生新建议，已产生的建议仍保留。
                </div>
              </div>
              <Switch
                checked={config.enabled}
                disabled={busy}
                aria-label="启用主动思考"
                onCheckedChange={(checked) => {
                  void writeConfig(() => ({ enabled: checked }));
                }}
              />
            </div>

            {budget ? (
              <div className="grid gap-2 sm:grid-cols-3">
                <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2">
                  <div className="text-[11px] text-[var(--text-3)]">今日调用</div>
                  <div className="mt-0.5 text-[12.5px] font-medium text-[var(--text-1)]">
                    {budget.calls} / {budget.callLimit > 0 ? budget.callLimit : "不限"}
                  </div>
                </div>
                <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2">
                  <div className="text-[11px] text-[var(--text-3)]">今日 Tokens</div>
                  <div className="mt-0.5 text-[12.5px] font-medium text-[var(--text-1)]">
                    {budget.tokens.toLocaleString("zh-CN")}
                  </div>
                </div>
                <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2">
                  <div className="text-[11px] text-[var(--text-3)]">统计日期</div>
                  <div className="mt-0.5 text-[12.5px] font-medium text-[var(--text-1)]">
                    {budget.date}
                  </div>
                </div>
              </div>
            ) : null}

            <div className="grid gap-3 sm:grid-cols-3">
              <label className="block">
                <span className="mb-1 block text-[11.5px] font-medium text-[var(--text-2)]">
                  最小间隔（分钟，0 表示不冷却）
                </span>
                <Input
                  type="number"
                  min={0}
                  value={intervalDraft}
                  disabled={busy}
                  onChange={(event) => setIntervalDraft(event.target.value)}
                  onBlur={commitInterval}
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-[11.5px] font-medium text-[var(--text-2)]">
                  每日上限（-1 表示不限）
                </span>
                <Input
                  type="number"
                  min={-1}
                  value={maxDraft}
                  disabled={busy}
                  onChange={(event) => setMaxDraft(event.target.value)}
                  onBlur={commitMax}
                />
              </label>
              <label className="block">
                <span className="mb-1 block text-[11.5px] font-medium text-[var(--text-2)]">
                  外环思考模型（留空跟随全局默认）
                </span>
                <Input
                  value={modelDraft}
                  disabled={busy}
                  maxLength={PROACTIVE_MODEL_MAX_LENGTH}
                  placeholder="例如 deepseek-flash"
                  onChange={(event) => {
                    modelEditing.current = true;
                    setModelDraft(event.target.value);
                  }}
                  onBlur={commitModel}
                />
              </label>
            </div>

            <div>
              <div className="mb-1.5 text-[11.5px] font-medium text-[var(--text-2)]">通知方式</div>
              <div className="flex flex-wrap gap-1.5">
                {channelOptions.map((channel) => {
                  const key =
                    channel.type === "connector"
                      ? `${channel.connectorId}/${channel.tool}`
                      : channel.type;
                  const selected = config.channels.some((entry) =>
                    entry.type === "connector"
                      ? channel.type === "connector" &&
                        entry.connectorId === channel.connectorId &&
                        entry.tool === channel.tool
                      : entry.type === channel.type,
                  );
                  return (
                    <Button
                      key={key}
                      size="xs"
                      variant={selected ? "primary" : "secondary"}
                      disabled={busy}
                      className="max-w-full justify-start truncate"
                      onClick={() => toggleChannel(channel)}
                    >
                      {channelLabel(channel)}
                    </Button>
                  );
                })}
                {connectorOptions.length === 0 ? (
                  <span className="self-center text-[11.5px] text-[var(--text-3)]">
                    暂无邮件 / IM 连接器，可在「连接器」中添加。
                  </span>
                ) : null}
              </div>
              <p className="mt-1.5 text-[11px] leading-4 text-[var(--text-3)]">
                当前：
                {config.channels.length > 0
                  ? config.channels.map(channelLabel).join("、")
                  : "仅保存建议，不通知"}
              </p>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}

