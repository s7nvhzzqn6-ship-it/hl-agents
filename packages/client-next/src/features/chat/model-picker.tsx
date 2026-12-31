import { useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, Search, Sparkles, X } from "lucide-react";
import {
  MODEL_PROVIDER_PRESETS,
  type ContextUsageView,
  type ReasoningEffortSetting,
} from "@hl/contracts";
import { api } from "../../core/index.ts";
import { Spinner, cn } from "../../ui/kit/index.ts";
import { Popover, PopoverContent, PopoverTrigger, toast } from "../../ui/overlays/index.ts";

const EFFORT_LEVELS: Array<{
  value: ReasoningEffortSetting;
  label: string;
  description: string;
}> = [
  {
    value: "adaptive",
    label: "自适应",
    description: "按整轮任务自动选择强度：简单问题快速回复，复杂任务更深入思考。",
  },
  {
    value: "low",
    label: "Low",
    description: "响应最快，适合闲聊、简单问答与轻量改写。",
  },
  {
    value: "medium",
    label: "High",
    description: "兼顾速度与推理，适合日常编码和多步骤任务。",
  },
  {
    value: "high",
    label: "Max",
    description: "最大推理强度，适合复杂排障、架构设计与方案权衡。",
  },
];

const CONTEXT_PRESETS = [128_000, 200_000, 400_000, 600_000, 1_000_000];

function providerLabel(provider: string): string {
  return MODEL_PROVIDER_PRESETS.find((preset) => preset.id === provider)?.label ?? (provider || "自定义");
}

function prettyModel(name: string): string {
  if (!name) return "模型";
  return name
    .split(/[-_]/)
    .filter(Boolean)
    .map((part) =>
      part.length <= 4 && /^[a-z]+$/.test(part)
        ? part.toUpperCase()
        : part.charAt(0).toUpperCase() + part.slice(1),
    )
    .join("-");
}

function formatChars(value: number): string {
  const chars = Number.isFinite(value) ? Math.max(0, Math.round(value)) : 0;
  if (chars >= 1_000_000) return (chars / 1_000_000).toFixed(chars % 1_000_000 === 0 ? 0 : 1) + "M";
  if (chars >= 1_000) return Math.round(chars / 1_000) + "K";
  return String(chars);
}

function errorMessage(caught: unknown): string {
  return caught instanceof Error ? caught.message : String(caught);
}

function compactionReasonLabel(reason: string): string {
  switch (reason) {
    case "auto_compact":
      return "自动压缩";
    case "manual_compact":
      return "手动压缩";
    case "hard_safety_valve":
      return "触达上限自动折叠";
    case "oversized_message":
      return "超长消息已截断";
    case "soft_ceiling":
      return "接近上限";
    case "hard_ceiling":
      return "达到上限";
    case "many_messages":
      return "历史消息较多";
    default:
      return reason;
  }
}

/**
 * 输入框模型选择器：切换当前 Bot 的模型、思考强度与上下文预算。
 * 与 Bot 设置共享 react-query 缓存，保存后立即回写并刷新 Bot 列表。
 */
export function ModelPicker({
  botId,
  fallbackModel,
}: {
  botId: string;
  fallbackModel?: string;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const [modelSaving, setModelSaving] = useState(false);
  const [effortSaving, setEffortSaving] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const settingsQuery = useQuery({
    queryKey: ["bot-settings", botId],
    queryFn: () => api.botSettings(botId),
    enabled: Boolean(botId),
    staleTime: 15_000,
  });
  const catalogQuery = useQuery({
    queryKey: ["settings"],
    queryFn: () => api.settings(),
    staleTime: 60_000,
  });
  const settings = settingsQuery.data;
  const catalog = catalogQuery.data;

  const catalogEntries = useMemo(() => {
    const map: Record<string, { provider: string; model: string; baseUrl: string }> = {};
    for (const entry of catalog?.models ?? []) {
      map[entry.name] = { provider: entry.provider, model: entry.model, baseUrl: entry.baseUrl };
    }
    return map;
  }, [catalog]);

  const modelOptions = useMemo(() => {
    const configured = settings?.models ?? [];
    const names = configured.length > 0 ? configured : (catalog?.models ?? []).map((entry) => entry.name);
    const next = new Set<string>();
    for (const name of names) {
      const trimmed = name.trim();
      if (trimmed) next.add(trimmed);
    }
    const current = settings?.model?.trim();
    if (current) next.add(current);
    return [...next];
  }, [settings?.models, settings?.model, catalog]);

  const currentModel = settings?.model?.trim() || fallbackModel?.trim() || modelOptions[0] || "未设置";
  const effort = settings?.reasoningEffort ?? "auto";
  const savedEffortIndex = EFFORT_LEVELS.findIndex((level) => level.value === effort);
  const effortIndex =
    savedEffortIndex >= 0
      ? savedEffortIndex
      : effort === "off"
        ? Math.max(0, EFFORT_LEVELS.findIndex((level) => level.value === "low"))
        : Math.max(0, EFFORT_LEVELS.findIndex((level) => level.value === "medium"));
  const effortLevel = EFFORT_LEVELS[effortIndex] ?? EFFORT_LEVELS[0]!;
  const effortLabel = effortLevel.label;

  const term = search.trim().toLowerCase();
  const visibleModels = useMemo(
    () =>
      modelOptions.filter((name) => {
        if (!term) return true;
        const meta = catalogEntries[name]?.model ?? "";
        return (name + " " + meta).toLowerCase().includes(term);
      }),
    [modelOptions, catalogEntries, term],
  );
  const groups = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const name of visibleModels) {
      const provider = catalogEntries[name]?.provider ?? "custom";
      const list = map.get(provider) ?? [];
      list.push(name);
      map.set(provider, list);
    }
    const currentProvider = catalogEntries[currentModel]?.provider ?? "";
    return [...map.entries()].sort(([a], [b]) => {
      if (a === currentProvider) return -1;
      if (b === currentProvider) return 1;
      return 0;
    });
  }, [visibleModels, catalogEntries, currentModel]);
  const flatModels = useMemo(() => groups.flatMap(([, names]) => names), [groups]);

  useEffect(() => {
    if (!open) return;
    setSearch("");
    const timer = window.setTimeout(() => searchRef.current?.focus(), 30);
    return () => window.clearTimeout(timer);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const index = flatModels.indexOf(currentModel);
    setActiveIndex(index >= 0 ? index : 0);
  }, [open, search, currentModel, flatModels]);

  const refreshAfterPatch = (updated: Awaited<ReturnType<typeof api.updateBotSettings>>) => {
    queryClient.setQueryData(["bot-settings", botId], updated);
    void queryClient.invalidateQueries({ queryKey: ["bots"] });
    void queryClient.invalidateQueries({ queryKey: ["bot", botId] });
  };

  const changeModel = async (name: string): Promise<void> => {
    if (!name || name === currentModel) {
      setOpen(false);
      return;
    }
    if (modelSaving) return;
    setModelSaving(true);
    try {
      const updated = await api.updateBotSettings(botId, { model: name });
      refreshAfterPatch(updated);
      setOpen(false);
      toast.success(`已切换到模型 ${prettyModel(updated.model || name)}`);
    } catch (caught) {
      toast.error(`切换模型失败：${errorMessage(caught)}`);
    } finally {
      setModelSaving(false);
    }
  };

  const commitEffort = async (nextEffort: ReasoningEffortSetting): Promise<void> => {
    if (!botId || effortSaving || nextEffort === settings?.reasoningEffort) return;
    setEffortSaving(true);
    try {
      const updated = await api.updateBotSettings(botId, { reasoningEffort: nextEffort });
      refreshAfterPatch(updated);
    } catch (caught) {
      toast.error(`保存思考强度失败：${errorMessage(caught)}`);
    } finally {
      setEffortSaving(false);
    }
  };

  const moveActive = (delta: 1 | -1): void => {
    if (flatModels.length === 0) return;
    setActiveIndex((index) => {
      const current = Math.min(index, flatModels.length - 1);
      return (current + delta + flatModels.length) % flatModels.length;
    });
  };

  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActive(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActive(-1);
      return;
    }
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      const pick = flatModels[Math.min(activeIndex, flatModels.length - 1)];
      if (!pick) return;
      event.preventDefault();
      void changeModel(pick);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="模型与思考强度"
          aria-haspopup="dialog"
          aria-expanded={open}
          data-testid="model-picker"
          title={`${prettyModel(currentModel)} · ${effortLabel} · 点击切换模型与思考强度`}
          disabled={modelSaving || (settingsQuery.isLoading && !fallbackModel)}
          className="flex h-10 max-w-[118px] min-w-0 shrink items-center gap-1.5 rounded-full border border-[var(--hairline)] bg-[var(--surface-1)] px-2 text-[11.5px] text-[var(--text-2)] transition hover:border-[var(--hairline-strong)] hover:text-[var(--text-1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] disabled:opacity-50 sm:h-8 sm:max-w-[220px] sm:px-2.5"
        >
          <Sparkles size={12} className="shrink-0 text-[var(--accent)]" />
          <span className="truncate font-medium text-[var(--text-1)]">{prettyModel(currentModel)}</span>
          <span className="hidden shrink-0 rounded-full bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-1.5 py-0.5 text-[10px] font-medium leading-none text-[var(--accent)] sm:inline-block">
            {effortLabel}
          </span>
          <ChevronDown
            size={11}
            className={cn("shrink-0 text-[var(--text-3)] transition", open && "rotate-180")}
          />
          {modelSaving ? <Spinner size={11} /> : null}
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        collisionPadding={8}
        aria-label="模型与思考强度"
        className="flex max-h-[min(80dvh,620px)] w-[min(calc(100vw-16px),360px)] flex-col overflow-hidden p-0"
      >
        <div className="flex items-center gap-2.5 border-b border-[var(--hairline)] px-3.5 py-3">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--accent)]">
            <Sparkles size={14} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-1.5">
              <span className="truncate text-[13px] font-semibold text-[var(--text-1)]">
                {prettyModel(currentModel)}
              </span>
              {modelSaving ? (
                <span className="shrink-0 text-[11px] text-[var(--text-3)]">切换中…</span>
              ) : null}
            </div>
            <div className="truncate text-[11px] text-[var(--text-3)]">
              {providerLabel(catalogEntries[currentModel]?.provider ?? "")} ·{" "}
              <span className="font-mono">{catalogEntries[currentModel]?.model ?? currentModel}</span>
            </div>
          </div>
        </div>

        <div className="border-b border-[var(--hairline)] px-3.5 py-3">
          <div className="flex items-center justify-between">
            <span className="text-[12px] font-medium text-[var(--text-1)]">思考强度</span>
            <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-3)]">
              {effortSaving ? (
                <>
                  <Spinner size={10} />
                  保存中
                </>
              ) : (
                effortLabel
              )}
            </span>
          </div>
          <div
            className="mt-2 grid grid-cols-4 gap-1 rounded-lg bg-[var(--surface-2)] p-0.5"
            role="radiogroup"
            aria-label="思考强度"
          >
            {EFFORT_LEVELS.map((level, index) => {
              const selected = index === effortIndex;
              return (
                <button
                  key={level.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={`思考强度 ${level.label}`}
                  title={level.description}
                  disabled={effortSaving}
                  onClick={() => {
                    if (selected && effort === level.value) return;
                    void commitEffort(level.value);
                  }}
                  className={cn(
                    "h-7 rounded-md px-1.5 text-[11.5px] font-medium transition disabled:opacity-50",
                    selected
                      ? "bg-[var(--surface-1)] text-[var(--text-1)] shadow-[var(--shadow-1)]"
                      : "text-[var(--text-3)] hover:text-[var(--text-1)]",
                  )}
                >
                  {level.label}
                </button>
              );
            })}
          </div>
          <p className="mt-1.5 text-[11px] leading-4 text-[var(--text-3)]">{effortLevel.description}</p>
        </div>

        <div className="flex items-center justify-between px-3.5 pb-1 pt-3">
          <span className="text-[12px] font-medium text-[var(--text-1)]">切换模型</span>
          <span className="text-[11px] tabular-nums text-[var(--text-3)]">
            {term ? `${visibleModels.length} / ` : ""}
            {modelOptions.length}
          </span>
        </div>
        <div className="px-3.5 pb-2">
          <div className="relative">
            <Search
              size={12}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
            />
            <input
              ref={searchRef}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              onKeyDown={onSearchKeyDown}
              placeholder="搜索模型名或 ID…"
              aria-label="搜索模型"
              spellCheck={false}
              className="h-8 w-full rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] pl-8 pr-7 text-[12px] text-[var(--text-1)] placeholder:text-[var(--text-3)] focus:border-[var(--focus)] focus:outline-none"
            />
            {search ? (
              <button
                type="button"
                aria-label="清除模型搜索"
                onClick={() => {
                  setSearch("");
                  searchRef.current?.focus();
                }}
                className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-[var(--text-3)] transition hover:bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] hover:text-[var(--text-1)]"
              >
                <X size={11} />
              </button>
            ) : null}
          </div>
        </div>

        <div data-testid="model-list" className="thin-scroll max-h-[320px] min-h-0 overflow-y-auto px-2 pb-2">
          {modelOptions.length === 0 ? (
            <p className="px-2 py-3 text-[12px] text-[var(--text-3)]">模型池为空，请到全局设置里添加</p>
          ) : null}
          {modelOptions.length > 0 && visibleModels.length === 0 ? (
            <p className="px-2 py-3 text-[12px] text-[var(--text-3)]">没有匹配的模型</p>
          ) : null}
          {groups.map(([provider, names]) => (
            <div key={provider} className="[&+&]:mt-2">
              <div className="sticky top-0 z-10 flex items-center gap-1.5 bg-[var(--elevated)] px-2 py-1.5 text-[11px] font-medium text-[var(--text-3)]">
                <span className="h-1.5 w-1.5 rounded-full bg-[var(--text-3)]/40" />
                {providerLabel(provider)}
                <span className="ml-auto font-normal tabular-nums">{names.length}</span>
              </div>
              <div className="space-y-0.5">
                {names.map((name) => {
                  const current = name === currentModel;
                  const index = flatModels.indexOf(name);
                  const active = index === activeIndex;
                  return (
                    <button
                      key={name}
                      data-testid="model-option"
                      data-model-active={active ? "true" : undefined}
                      type="button"
                      onClick={() => void changeModel(name)}
                      onMouseEnter={() => setActiveIndex(index)}
                      aria-current={current ? "true" : undefined}
                      title={`${name} · ${prettyModel(name)}`}
                      className={cn(
                        "flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition",
                        active
                          ? "bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)]"
                          : "hover:bg-[color-mix(in_srgb,var(--text-1)_4%,transparent)]",
                      )}
                    >
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] text-[11.5px] font-semibold text-[var(--accent)]">
                        {prettyModel(name).charAt(0).toUpperCase()}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[12.5px] font-medium leading-4 text-[var(--text-1)]">
                          {prettyModel(name)}
                        </span>
                        <span className="block truncate font-mono text-[10px] leading-4 text-[var(--text-3)]">
                          {name}
                        </span>
                      </span>
                      {current ? (
                        <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[var(--accent)]">
                          <Check size={11} />
                        </span>
                      ) : active ? (
                        <span className="hidden shrink-0 rounded border border-[var(--hairline)] px-1 font-mono text-[9px] text-[var(--text-3)] sm:inline">
                          ↵
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            </div>
          ))}
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-[var(--hairline)] px-3.5 py-2 text-[10.5px] text-[var(--text-3)]">
          <span>↑↓ 选择 · Enter 确认</span>
          <span>修改后对新消息生效</span>
        </div>
      </PopoverContent>
    </Popover>
  );
}

/** 输入框上下文用量指示器：圆环直观显示占用，点击查看明细并调整预算。 */
export function ContextUsageButton({
  botId,
  contextUsage,
}: {
  botId: string;
  contextUsage: ContextUsageView;
}) {
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const settingsQuery = useQuery({
    queryKey: ["bot-settings", botId],
    queryFn: () => api.botSettings(botId),
    enabled: Boolean(botId),
    staleTime: 15_000,
  });
  const settings = settingsQuery.data;
  const contextChars = settings?.contextChars ?? 0;
  const limit = contextUsage.ceiling ?? (contextChars > 0 ? contextChars : contextUsage.limit) ?? 0;
  const used = contextUsage.used ?? 0;
  const breakdown = contextUsage.breakdown ?? { system: 0, tools: 0, messages: 0 };
  const conversationBudget =
    contextUsage.conversationBudget && contextUsage.conversationBudget > 0
      ? contextUsage.conversationBudget
      : limit;
  const conversationUsed = breakdown.messages;
  const fixedUsed = breakdown.system + breakdown.tools;
  const ratio = Math.max(
    0,
    Math.min(
      1,
      contextUsage.ratio ??
        (conversationBudget > 0
          ? conversationUsed / conversationBudget
          : limit > 0
            ? used / limit
            : 0),
    ),
  );
  const percent = Math.round(ratio * 100);
  const ringColor =
    ratio >= 0.8 ? "var(--danger)" : ratio >= 0.5 ? "var(--warning)" : "var(--success)";
  const rows = [
    { label: "系统提示词（固定）", value: breakdown.system, color: "bg-emerald-400" },
    { label: "工具及 MCP（固定）", value: breakdown.tools, color: "bg-amber-400" },
    { label: "对话消息", value: breakdown.messages, color: "bg-violet-400" },
  ];
  const budgetOptions = useMemo(() => {
    const list = [...CONTEXT_PRESETS];
    if (contextChars > 0 && !list.includes(contextChars)) list.push(contextChars);
    return list.sort((a, b) => a - b);
  }, [contextChars]);

  const commitContext = async (nextChars: number): Promise<void> => {
    if (!botId || saving || !Number.isFinite(nextChars) || nextChars <= 0) return;
    if (nextChars === settings?.contextChars) return;
    setSaving(true);
    try {
      const updated = await api.updateBotSettings(botId, { contextChars: nextChars });
      queryClient.setQueryData(["bot-settings", botId], updated);
      void queryClient.invalidateQueries({ queryKey: ["bots"] });
      void queryClient.invalidateQueries({ queryKey: ["bot", botId] });
    } catch (caught) {
      toast.error(`保存上下文预算失败：${errorMessage(caught)}`);
    } finally {
      setSaving(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          data-testid="context-usage"
          aria-label={`上下文用量 ${percent}%`}
          aria-haspopup="dialog"
          aria-expanded={open}
          title={`上下文 ${percent}% · 对话 ${formatChars(conversationUsed)} / ${formatChars(conversationBudget)}（固定占用 ${formatChars(fixedUsed)}）· 点击查看用量并调整预算`}
          className="flex h-10 shrink-0 items-center gap-1.5 rounded-full border border-[var(--hairline)] bg-[var(--surface-1)] px-2 text-[11.5px] text-[var(--text-2)] transition hover:border-[var(--hairline-strong)] hover:text-[var(--text-1)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] sm:h-8 sm:px-2.5"
        >
          <svg viewBox="0 0 22 22" className="h-[18px] w-[18px] -rotate-90" aria-hidden="true">
            <circle cx="11" cy="11" r="8" fill="none" stroke="var(--surface-3)" strokeWidth="3" />
            {ratio > 0 ? (
              <circle
                cx="11"
                cy="11"
                r="8"
                fill="none"
                stroke={ringColor}
                strokeWidth="3"
                strokeLinecap="round"
                pathLength={1}
                strokeDasharray={`${ratio} 1`}
              />
            ) : null}
          </svg>
          <span className="tabular-nums">
            <span className="hidden sm:inline">上下文 </span>
            {percent}%
          </span>
        </button>
      </PopoverTrigger>
      <PopoverContent
        side="top"
        align="end"
        sideOffset={8}
        collisionPadding={8}
        aria-label="上下文用量"
        className="w-[min(calc(100vw-16px),320px)] overflow-hidden p-0"
      >
        <div className="thin-scroll max-h-[min(70dvh,460px)] overflow-y-auto p-3.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[12.5px] font-semibold text-[var(--text-1)]">对话预算</span>
            <span className="text-[11.5px] tabular-nums text-[var(--text-3)]">
              {formatChars(conversationUsed)} / {formatChars(conversationBudget)}
            </span>
          </div>
          <div className="mt-1 flex items-baseline gap-1.5">
            <span className="text-[22px] font-semibold tabular-nums text-[var(--text-1)]">
              {percent}%
            </span>
            <span className="text-[11.5px] text-[var(--text-3)]">可用对话预算已使用</span>
          </div>
          <div className="mt-2 flex h-2 overflow-hidden rounded-full bg-[var(--surface-3)]">
            <div
              className="h-full rounded-full transition-[width]"
              title={`对话消息 ${formatChars(conversationUsed)} / ${formatChars(conversationBudget)}`}
              style={{ width: `${ratio * 100}%`, background: ringColor }}
            />
          </div>
          <div className="mt-2.5 space-y-1.5">
            {rows.map((row) => (
              <div key={row.label} className="flex items-center gap-1.5 text-[12px]">
                <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${row.color}`} />
                <span className="min-w-0 flex-1 truncate text-[var(--text-2)]">{row.label}</span>
                <span className="shrink-0 tabular-nums text-[var(--text-3)]">
                  ~{formatChars(row.value)}
                </span>
              </div>
            ))}
          </div>
          {contextUsage.lastCompaction ? (
            <p className="mt-2 rounded-md bg-[color-mix(in_srgb,var(--success)_8%,transparent)] px-2 py-1.5 text-[11px] leading-4 text-[var(--success)]">
              上次压缩：{formatChars(contextUsage.lastCompaction.before)} →{" "}
              {formatChars(contextUsage.lastCompaction.after)}
              {contextUsage.lastCompaction.reason
                ? `（${compactionReasonLabel(contextUsage.lastCompaction.reason)}）`
                : ""}
            </p>
          ) : null}
          {contextUsage.lastCompactionError ? (
            <p className="mt-2 rounded-md bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-2 py-1.5 text-[11px] leading-4 text-[var(--warning)]">
              上次自动压缩提示：{contextUsage.lastCompactionError.message}
            </p>
          ) : null}
          <div className="mt-3 border-t border-[var(--hairline)] pt-2.5">
            <div className="flex items-center justify-between gap-2 text-[11.5px]">
              <span className="text-[var(--text-2)]">上下文预算</span>
              <select
                aria-label="上下文预算"
                value={contextChars || ""}
                disabled={saving}
                onChange={(event) => void commitContext(Number(event.target.value))}
                className="h-7 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2 text-[11.5px] text-[var(--text-1)] focus:border-[var(--focus)] focus:outline-none disabled:opacity-50"
              >
                <option value="" disabled>
                  选择预算
                </option>
                {budgetOptions.map((preset) => (
                  <option key={preset} value={preset}>
                    {formatChars(preset)} 字
                  </option>
                ))}
              </select>
            </div>
            <p className="mt-1.5 text-[11px] leading-4 text-[var(--text-3)]">
              可用对话预算（已扣除系统提示词与工具固定占用）用到 70% 时自动压缩：优先由模型生成语义摘要，旧原文仍可按来源 ID 读回；单条超长消息会按预算截断展示。
            </p>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
