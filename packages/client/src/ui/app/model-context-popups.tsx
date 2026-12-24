import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { ContextUsageView, WebMeta } from "@hl/contracts";
import {
  CheckIcon,
  ChevronDownIcon,
  SearchIcon,
  SparkleIcon,
  WrenchIcon,
  XIcon,
} from "../icons.tsx";
import {
  CONTEXT_PRESETS,
  EFFORT_LEVELS,
  MODEL_RENDER_LIMIT,
  formatChars,
  prettyModel,
  providerLabel,
} from "../ui-utils.ts";
import type { ModelContextController } from "./use-model-context.ts";

export function ModelContextPopups({
  model,
  meta,
  contextUsage,
  onOpenSettings,
}: {
  model: ModelContextController;
  meta: WebMeta;
  contextUsage: ContextUsageView | undefined;
  onOpenSettings: () => void;
}) {
  const {
    modelPanelOpen,
    setModelPanelOpen,
    modelPanelPos,
    modelPanelRef,
    modelChipRef,
    modelCatalog,
    modelOptions,
    modelSearch,
    setModelSearch,
    botModel,
    modelSaving,
    changeModel,
    toggleModelPanel,
    contextChars,
    setContextChars,
    pendingContextRef,
    contextDraft,
    setContextDraft,
    setContextDraftError,
    contextPanelOpen,
    contextPanelPos,
    contextBtnRef,
    contextPanelRef,
    toggleContextPanel,
    effort,
    commitEffort,
    effortSaving,
    flushContext,
    applyCustomContext,
    contextDraftError,
  } = model;

  const openSettings = onOpenSettings;
  const currentModel = botModel || meta.model;
  const savedEffortIndex = EFFORT_LEVELS.findIndex((level) => level.value === effort);
  // 旧设置 auto / off 不在档位里：auto 按 High 展示，off 按 Low 展示；点击后才落成新值
  const effortIndex =
    savedEffortIndex >= 0
      ? savedEffortIndex
      : effort === "off"
        ? Math.max(0, EFFORT_LEVELS.findIndex((level) => level.value === "low"))
        : Math.max(0, EFFORT_LEVELS.findIndex((level) => level.value === "medium"));
  const effortLabel = EFFORT_LEVELS[effortIndex]?.label ?? "High";
  const contextLimit =
    contextUsage?.ceiling ?? (contextChars > 0 ? contextChars : contextUsage?.limit ?? 200_000);
  const contextUsed = contextUsage?.used ?? 0;
  const contextRatio = Math.max(
    0,
    Math.min(1, contextUsage?.ratio ?? contextUsed / Math.max(1, contextLimit)),
  );
  const contextColor =
    contextRatio >= 0.8 ? "#f43f5e" : contextRatio >= 0.5 ? "#f59e0b" : "#10b981";
  const contextBarTotal = Math.max(contextLimit, contextUsed, 1);
  const contextIndex = (() => {
    const index = CONTEXT_PRESETS.findIndex((preset) => preset >= contextChars);
    return index < 0 ? CONTEXT_PRESETS.length - 1 : index;
  })();
  const contextCustom = !CONTEXT_PRESETS.includes(contextChars);

  const modelTerm = modelSearch.trim().toLowerCase();
  const visibleModels = useMemo(
    () =>
      modelOptions.filter(
        (name) => !modelTerm || (name + " " + prettyModel(name)).toLowerCase().includes(modelTerm),
      ),
    [modelOptions, modelTerm],
  );
  const renderedModels = useMemo(
    () => visibleModels.slice(0, MODEL_RENDER_LIMIT),
    [visibleModels],
  );
  const modelOverflow = visibleModels.length - renderedModels.length;
  const modelIndexByName = useMemo(
    () => new Map(renderedModels.map((name, index) => [name, index])),
    [renderedModels],
  );
  const modelGroups = (() => {
    const groups = new Map<string, string[]>();
    for (const name of renderedModels) {
      const provider = modelCatalog[name]?.provider ?? "custom";
      const list = groups.get(provider) ?? [];
      list.push(name);
      groups.set(provider, list);
    }
    const currentProvider = modelCatalog[currentModel]?.provider ?? "";
    return [...groups.entries()].sort(([a], [b]) => {
      if (a === currentProvider) return -1;
      if (b === currentProvider) return 1;
      return 0;
    });
  })();

  const [activeModelIndex, setActiveModelIndex] = useState(0);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  // 打开或搜索变化时，把键盘高亮定位到当前模型（不可见时回到第一项）
  useEffect(() => {
    if (!modelPanelOpen) return;
    const index = renderedModels.indexOf(currentModel);
    setActiveModelIndex(index >= 0 ? index : 0);
  }, [modelPanelOpen, modelSearch, currentModel, renderedModels]);

  useEffect(() => {
    if (!modelPanelOpen) return;
    const timer = window.setTimeout(() => searchRef.current?.focus(), 30);
    return () => window.clearTimeout(timer);
  }, [modelPanelOpen]);

  useEffect(() => {
    if (!modelPanelOpen) return;
    const activeNode = listRef.current?.querySelector<HTMLElement>('[data-model-active="true"]');
    activeNode?.scrollIntoView({ block: "nearest" });
  }, [activeModelIndex, modelPanelOpen, modelSearch]);

  function moveActiveModel(delta: 1 | -1): void {
    if (renderedModels.length === 0) return;
    setActiveModelIndex((index) => {
      const current = Math.min(index, renderedModels.length - 1);
      return (current + delta + renderedModels.length) % renderedModels.length;
    });
  }

  function onSearchKeyDown(event: React.KeyboardEvent<HTMLInputElement>): void {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveActiveModel(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveActiveModel(-1);
      return;
    }
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      const pick = renderedModels[Math.min(activeModelIndex, renderedModels.length - 1)];
      if (!pick) return;
      event.preventDefault();
      void changeModel(pick);
    }
  }

  const contextRows = [
    { label: "系统提示词", value: contextUsage?.breakdown.system ?? 0, color: "bg-emerald-400" },
    { label: "工具及 MCP", value: contextUsage?.breakdown.tools ?? 0, color: "bg-amber-400" },
    { label: "对话消息", value: contextUsage?.breakdown.messages ?? 0, color: "bg-violet-400" },
  ];

  return (
    <>
      <button
        ref={contextBtnRef}
        type="button"
        onClick={toggleContextPanel}
        aria-label={"上下文用量 " + Math.round(contextRatio * 100) + "%"}
        title={
          "上下文 " +
          Math.round(contextRatio * 100) +
          "% · " +
          formatChars(contextUsed) +
          " / " +
          formatChars(contextLimit) +
          " · 点击调整上下文预算"
        }
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition hover:bg-black/[0.05]"
      >
        <svg
          viewBox="0 0 22 22"
          className="h-[22px] w-[22px] -rotate-90"
          aria-hidden="true"
        >
          <circle cx="11" cy="11" r="8" fill="none" stroke="rgba(0,0,0,0.1)" strokeWidth="3" />
          {contextRatio > 0 ? (
            <circle
              cx="11"
              cy="11"
              r="8"
              fill="none"
              stroke={contextColor}
              strokeWidth="3"
              strokeLinecap="round"
              pathLength={1}
              strokeDasharray={contextRatio + " 1"}
            />
          ) : null}
        </svg>
      </button>

      <div className="relative min-w-0" ref={modelPanelRef}>
        <button
          ref={modelChipRef}
          type="button"
          onClick={toggleModelPanel}
          disabled={modelSaving}
          className="model-chip flex h-9 max-w-[190px] min-w-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] transition disabled:opacity-50 sm:max-w-[290px]"
          aria-label="模型与思考强度"
          aria-haspopup="dialog"
          aria-expanded={modelPanelOpen}
          title={prettyModel(currentModel) + " · " + effortLabel + " · 点击切换模型与思考强度"}
        >
          <span className="mark flex h-4 w-4 shrink-0 items-center justify-center rounded-full">
            <SparkleIcon size={9} />
          </span>
          <span className="truncate font-medium">{prettyModel(currentModel)}</span>
          <span className="model-chip-effort shrink-0 rounded-full px-1.5 py-0.5 text-[10.5px] font-medium leading-none">
            {effortLabel}
          </span>
          <ChevronDownIcon
            size={10}
            className={
              "shrink-0 text-zinc-400 transition " + (modelPanelOpen ? "rotate-180" : "")
            }
          />
        </button>

        {modelPanelOpen ? (
          <div
            className="fixed z-50 max-w-[calc(100vw-24px)]"
            style={{
              right: modelPanelPos?.right ?? 12,
              bottom: modelPanelPos?.bottom ?? 80,
              width: modelPanelPos?.width ?? 404,
            }}
          >
            <div
              className="menu-popover model-picker flex flex-col overflow-hidden"
              style={{ maxHeight: modelPanelPos?.maxHeight ?? 620 }}
              role="dialog"
              aria-label="模型与思考强度"
            >
              <div className="flex items-center gap-2.5 px-4 pb-3 pt-3.5">
                <span className="mark flex h-8 w-8 shrink-0 items-center justify-center rounded-xl">
                  <SparkleIcon size={14} />
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-[13.5px] font-semibold text-zinc-900">
                      {prettyModel(currentModel)}
                    </span>
                    {modelSaving ? (
                      <span className="shrink-0 text-[11px] text-zinc-400">切换中…</span>
                    ) : null}
                  </div>
                  <div className="truncate text-[11px] text-zinc-400">
                    {providerLabel(modelCatalog[currentModel]?.provider ?? "")} ·{" "}
                    <span className="font-mono">
                      {modelCatalog[currentModel]?.model ?? currentModel}
                    </span>
                  </div>
                </div>
              </div>

              <div className="border-t border-black/[0.06] px-4 py-3">
                <div className="flex items-center justify-between">
                  <span className="text-[12px] font-semibold text-zinc-800">思考强度</span>
                  <span className="flex items-center gap-1 text-[11px] text-zinc-400">
                    {effortSaving ? (
                      <>
                        <span className="h-2.5 w-2.5 animate-spin rounded-full border border-current border-t-transparent" />
                        保存中
                      </>
                    ) : (
                      effortLabel
                    )}
                  </span>
                </div>
                <div
                  className="effort-control mt-2"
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
                        aria-label={"思考强度 " + level.label}
                        title={level.description}
                        disabled={effortSaving}
                        onClick={() => {
                          if (selected && effort === level.value) return;
                          void commitEffort(level.value);
                        }}
                        className="effort-segment"
                      >
                        {level.label}
                      </button>
                    );
                  })}
                </div>
                <p className="mt-2 text-[11px] leading-4 text-zinc-500">
                  {EFFORT_LEVELS[effortIndex]?.description}
                </p>
              </div>

              <div className="flex items-center justify-between border-t border-black/[0.06] px-4 pb-1.5 pt-3">
                <span className="text-[12px] font-semibold text-zinc-800">切换模型</span>
                <span className="text-[11px] tabular-nums text-zinc-400">
                  {modelTerm ? visibleModels.length + " / " : ""}
                  {modelOptions.length}
                </span>
              </div>
              <div className="px-4 pb-2">
                <div className="relative">
                  <SearchIcon
                    size={12}
                    className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400"
                  />
                  <input
                    ref={searchRef}
                    value={modelSearch}
                    onChange={(event) => setModelSearch(event.target.value)}
                    onKeyDown={onSearchKeyDown}
                    placeholder="搜索模型名或 ID…"
                    aria-label="搜索模型"
                    className="h-8 w-full rounded-lg border border-transparent bg-black/[0.04] pl-8 pr-7 text-[12px] text-zinc-800 placeholder:text-zinc-400 focus:border-[var(--focus)] focus:bg-[var(--elevated)] focus:outline-none focus:ring-2 focus:ring-[var(--focus)]/15"
                  />
                  {modelSearch ? (
                    <button
                      type="button"
                      aria-label="清除搜索"
                      onClick={() => {
                        setModelSearch("");
                        searchRef.current?.focus();
                      }}
                      className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded-full text-zinc-400 transition hover:bg-black/[0.06] hover:text-zinc-700"
                    >
                      <XIcon size={11} />
                    </button>
                  ) : null}
                </div>
              </div>

              <div
                ref={listRef}
                data-testid="model-list"
                className="thin-scroll min-h-0 flex-1 overflow-y-auto px-2 pb-2"
              >
                {modelOptions.length === 0 ? (
                  <p className="px-2 py-3 text-[12px] text-zinc-500">
                    模型池为空，请到全局设置里添加
                  </p>
                ) : null}
                {modelOptions.length > 0 && visibleModels.length === 0 ? (
                  <p className="px-2 py-3 text-[12px] text-zinc-500">没有匹配的模型</p>
                ) : null}
                {modelGroups.map(([provider, names]) => (
                  <div key={provider} className="[&+&]:mt-2">
                    <div className="sticky top-0 z-10 flex items-center gap-1.5 bg-[var(--elevated)] px-2 py-1.5 text-[11px] font-medium text-zinc-400">
                      <span className="h-1.5 w-1.5 rounded-full bg-zinc-300" />
                      {providerLabel(provider)}
                      <span className="ml-auto font-normal tabular-nums text-zinc-300">
                        {names.length}
                      </span>
                    </div>
                    <div className="space-y-0.5">
                      {names.map((name) => {
                        const current = name === currentModel;
                        const index = modelIndexByName.get(name) ?? 0;
                        return (
                          <button
                            key={name}
                            data-testid="model-option"
                            data-model-active={index === activeModelIndex ? "true" : undefined}
                            type="button"
                            onClick={() => void changeModel(name)}
                            onMouseEnter={() => setActiveModelIndex(index)}
                            aria-current={current ? "true" : undefined}
                            title={name + " · " + prettyModel(name)}
                            className="model-option flex w-full items-center gap-2.5 rounded-lg px-2 py-2 text-left transition"
                          >
                            <span className="model-option-icon flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[11.5px] font-semibold">
                              {prettyModel(name).charAt(0).toUpperCase()}
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[12.5px] font-medium leading-4 text-zinc-800">
                                {prettyModel(name)}
                              </span>
                              <span className="block truncate font-mono text-[10px] leading-4 text-zinc-400">
                                {name}
                              </span>
                            </span>
                            {current ? (
                              <span className="model-option-check flex h-5 w-5 shrink-0 items-center justify-center rounded-full">
                                <CheckIcon size={11} />
                              </span>
                            ) : index === activeModelIndex ? (
                              <span className="hidden shrink-0 rounded border border-black/[0.08] px-1 font-mono text-[9px] text-zinc-400 sm:inline">
                                ↵
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ))}
                {modelOverflow > 0 ? (
                  <p className="mt-1 px-2 text-[11px] text-zinc-400">
                    还有 {modelOverflow} 个模型未显示，输入关键词筛选
                  </p>
                ) : null}
              </div>

              <div className="flex items-center justify-between gap-2 border-t border-black/[0.06] px-3 py-2">
                <button
                  type="button"
                  onClick={() => {
                    setModelPanelOpen(false);
                    openSettings();
                  }}
                  className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] font-medium text-zinc-600 transition hover:bg-black/[0.04] hover:text-zinc-900"
                >
                  <WrenchIcon size={12} />
                  管理与添加模型
                </button>
                <span className="hidden text-[10.5px] text-zinc-400 sm:inline">
                  ↑↓ 选择 · Enter 确认
                </span>
              </div>
            </div>
          </div>
        ) : null}

        {contextPanelOpen ? (
          <div
            className="fixed z-50 max-w-[calc(100vw-24px)]"
            style={{
              right: contextPanelPos?.right ?? 12,
              bottom: contextPanelPos?.bottom ?? 80,
              width: contextPanelPos?.width ?? 300,
            }}
          >
            <div
              ref={contextPanelRef}
              className="menu-popover thin-scroll overflow-y-auto p-3.5"
              style={{ maxHeight: contextPanelPos?.maxHeight ?? 500 }}
              role="dialog"
              aria-label="上下文用量"
            >
              <div className="flex items-center justify-between">
                <span className="text-[12.5px] font-semibold text-zinc-900">上下文用量</span>
                <span className="text-[11.5px] tabular-nums text-zinc-500">
                  {formatChars(contextUsed)} / {formatChars(contextLimit)}
                </span>
              </div>
              <div className="mt-1 flex items-baseline gap-1.5">
                <span className="text-[22px] font-semibold tabular-nums text-zinc-900">
                  {(contextRatio * 100).toFixed(1)}%
                </span>
                <span className="text-[11.5px] text-zinc-500">已使用</span>
              </div>
              <div className="mt-2 flex h-2 overflow-hidden rounded-full bg-black/[0.06]">
                {contextRows.map((row) => (
                  <div
                    key={row.label}
                    className={row.color}
                    title={row.label + " " + formatChars(row.value)}
                    style={{ width: (row.value / contextBarTotal) * 100 + "%" }}
                  />
                ))}
              </div>
              <div className="mt-2.5 space-y-1.5">
                {contextRows.map((row) => (
                  <div key={row.label} className="flex items-center gap-1.5 text-[12px]">
                    <span className={"h-1.5 w-1.5 shrink-0 rounded-full " + row.color} />
                    <span className="min-w-0 flex-1 truncate text-zinc-600">{row.label}</span>
                    <span className="shrink-0 tabular-nums text-zinc-400">
                      ~{formatChars(row.value)}
                    </span>
                  </div>
                ))}
              </div>
              {contextUsage?.lastCompaction ? (
                <p className="mt-2 rounded-md bg-emerald-500/[0.06] px-2 py-1.5 text-[11px] leading-4 text-emerald-700">
                  上次压缩：{formatChars(contextUsage.lastCompaction.before)} →{" "}
                  {formatChars(contextUsage.lastCompaction.after)}
                  {contextUsage.lastCompaction.reason
                    ? `（${contextUsage.lastCompaction.reason}）`
                    : ""}
                </p>
              ) : null}
              {contextUsage?.lastCompactionError ? (
                <p className="mt-2 rounded-md bg-amber-500/[0.08] px-2 py-1.5 text-[11px] leading-4 text-amber-700">
                  上次自动压缩未完成：{contextUsage.lastCompactionError.message}
                </p>
              ) : null}
              <div className="mt-3 border-t border-black/[0.06] pt-2.5">
                <div className="flex items-center justify-between text-[11.5px]">
                  <span className="text-zinc-600">上下文预算</span>
                  <span className="font-medium tabular-nums text-zinc-900">
                    {formatChars(contextLimit)} 字
                    {contextCustom ? (
                      <span className="ml-1 text-[11.5px] font-normal text-zinc-400">自定义</span>
                    ) : null}
                  </span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={CONTEXT_PRESETS.length - 1}
                  step={1}
                  value={contextIndex}
                  aria-label="上下文预算"
                  title={"上下文预算：" + formatChars(contextLimit) + " 字"}
                  onChange={(event) => {
                    const next = CONTEXT_PRESETS[Number(event.target.value)];
                    if (!next) return;
                    pendingContextRef.current = next;
                    setContextChars(next);
                  }}
                  onPointerUp={flushContext}
                  onKeyUp={flushContext}
                  onBlur={flushContext}
                  onPointerCancel={flushContext}
                  className="model-range mt-2 w-full"
                  style={
                    {
                      "--effort-progress":
                        (contextIndex / (CONTEXT_PRESETS.length - 1)) * 100 + "%",
                    } as CSSProperties
                  }
                />
                <div className="mt-1 flex justify-between text-[11.5px] text-zinc-400">
                  <span>128K</span>
                  <span>400K</span>
                  <span>1M</span>
                </div>
                <div className="mt-2 flex items-center gap-1.5">
                  <span className="shrink-0 text-[11.5px] text-zinc-400">自定义</span>
                  <input
                    type="number"
                    min={32}
                    max={2000}
                    step={1}
                    value={contextDraft}
                    onChange={(event) => {
                      setContextDraft(event.target.value);
                      setContextDraftError(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        applyCustomContext();
                      }
                    }}
                    onBlur={applyCustomContext}
                    aria-label="自定义上下文预算（K 字）"
                    className="h-7 min-w-0 flex-1 rounded-lg border border-black/[0.1] bg-white px-2 text-[11.5px] tabular-nums text-zinc-800 focus:outline-none focus:ring-1 focus:ring-zinc-300"
                  />
                  <span className="shrink-0 text-[11.5px] text-zinc-400">K 字</span>
                  <button
                    type="button"
                    onClick={applyCustomContext}
                    className="h-7 shrink-0 rounded-lg bg-zinc-900 px-2.5 text-[11.5px] text-white transition hover:bg-zinc-700"
                  >
                    应用
                  </button>
                </div>
                {contextDraftError ? (
                  <p className="mt-1 text-[11.5px] text-rose-500">{contextDraftError}</p>
                ) : null}
                <p className="mt-1.5 text-[11.5px] leading-4 text-zinc-400">
                  到达 70% 自动摘要；预算只影响当前 Bot，圆环显示实时用量。
                </p>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </>
  );
}
