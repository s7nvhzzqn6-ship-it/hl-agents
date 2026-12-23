import type { ContextUsageView, TurnView, WebMeta } from "@hl/contracts";
import { type ModelProvider } from "@hl/contracts";
import { ResizablePanel } from "../dialog-resize.tsx";
import {
  CheckIcon,
  ChevronDownIcon,
  SearchIcon,
  SparkleIcon,
  WrenchIcon,
} from "../icons.tsx";
import {
  CONTEXT_PRESETS,
  EFFORT_LEVELS,
  MODEL_RENDER_LIMIT,
  formatChars,
  prettyModel,
  providerLabel,
  providerPreset,
} from "../ui-utils.ts";
import type { ModelContextController } from "./use-model-context.ts";

export function ModelContextPopups({
  model,
  meta,
  active,
  contextUsage,
  onOpenSettings,
}: {
  model: ModelContextController;
  meta: WebMeta;
  active: TurnView | null;
  contextUsage: ContextUsageView | undefined;
  onOpenSettings: () => void;
}) {
  const {
    contextBtnRef,
    toggleContextPanel,
    modelPanelRef,
    modelPanelOpen,
    openModelInfo,
    scheduleModelPanelClose,
    modelChipRef,
    pointerTypeRef,
    setModelPanelOpen,
    openModelPanel,
    modelSaving,
    modelInfoOpen,
    botModel,
    modelPanelPos,
    cancelModelPanelClose,
    modelCatalog,
    modelOptions,
    modelSearch,
    setModelSearch,
    changeModel,
    setModelInfoOpen,
    modelInfoPos,
    modelInfoRef,
    effort,
    effortSaving,
    setEffort,
    commitEffort,
    contextChars,
    pendingContextRef,
    setContextChars,
    flushContext,
    contextPanelOpen,
    contextPanelRef,
    contextPanelPos,
    contextDraft,
    setContextDraft,
    setContextDraftError,
    applyCustomContext,
    contextDraftError,
  } = model;

  const openSettings = onOpenSettings;
  const savedEffortIndex = EFFORT_LEVELS.findIndex((level) => level.value === effort);
  // 旧设置 auto / off 不在档位里：auto 按 High 展示，off 按 Low 展示；动按钮后才落成新值
  const effortIndex =
    savedEffortIndex >= 0
      ? savedEffortIndex
      : effort === "off"
        ? Math.max(0, EFFORT_LEVELS.findIndex((level) => level.value === "low"))
        : Math.max(0, EFFORT_LEVELS.findIndex((level) => level.value === "medium"));
  const effortLabel = EFFORT_LEVELS[effortIndex]?.label ?? "High";
  const contextLimit = contextUsage?.ceiling ?? (contextChars > 0 ? contextChars : contextUsage?.limit ?? 200_000);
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
  const visibleModels = modelOptions.filter(
    (name) => !modelTerm || (name + " " + prettyModel(name)).toLowerCase().includes(modelTerm),
  );
  const renderedModels = visibleModels.slice(0, MODEL_RENDER_LIMIT);
  const modelOverflow = visibleModels.length - renderedModels.length;
  const modelGroups = (() => {
    const groups = new Map<string, string[]>();
    for (const name of renderedModels) {
      const provider = modelCatalog[name]?.provider ?? "custom";
      const list = groups.get(provider) ?? [];
      list.push(name);
      groups.set(provider, list);
    }
    const currentProvider = modelCatalog[botModel || meta.model]?.provider ?? "";
    return [...groups.entries()].sort(([a], [b]) => {
      if (a === currentProvider) return -1;
      if (b === currentProvider) return 1;
      return 0;
    });
  })();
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
                        <circle
                          cx="11"
                          cy="11"
                          r="8"
                          fill="none"
                          stroke="rgba(0,0,0,0.1)"
                          strokeWidth="3"
                        />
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
                    <div
                      className="relative min-w-0"
                      ref={modelPanelRef}
                      onMouseEnter={() => {
                        if (!modelPanelOpen) openModelInfo();
                      }}
                      onMouseLeave={scheduleModelPanelClose}
                    >
                      <button
                        ref={modelChipRef}
                        type="button"
                        onPointerDown={(event) => {
                          pointerTypeRef.current = event.pointerType;
                        }}
                        onClick={() => {
                          if (pointerTypeRef.current === "touch" && modelPanelOpen) {
                            setModelPanelOpen(false);
                          } else {
                            openModelPanel();
                          }
                        }}
                        disabled={modelSaving}
                        className="flex h-9 max-w-[180px] min-w-0 items-center gap-1.5 rounded-full px-2.5 text-[12px] text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-900 disabled:opacity-50 sm:max-w-[240px]"
                        aria-label="模型与思考强度"
                        aria-haspopup="dialog"
                        aria-expanded={modelPanelOpen || modelInfoOpen}
                        title={
                          prettyModel(botModel || meta.model) +
                          " · 点击切换模型 / 悬停查看强度与上下文"
                        }
                      >
                        <span className="mark flex h-4 w-4 shrink-0 items-center justify-center rounded-full">
                          <SparkleIcon size={9} />
                        </span>
                        <span className="truncate font-medium">
                          {prettyModel(botModel || meta.model)}
                        </span>
                        <ChevronDownIcon
                          size={10}
                          className={
                            "shrink-0 text-zinc-400 transition " +
                            (modelPanelOpen ? "rotate-180" : "")
                          }
                        />
                      </button>

                      {modelPanelOpen ? (
                        <div
                          className="fixed z-40 max-w-[calc(100vw-24px)]"
                          style={{
                            right: modelPanelPos?.right ?? 12,
                            bottom: modelPanelPos?.bottom ?? 80,
                          }}
                          onMouseEnter={cancelModelPanelClose}
                          onMouseLeave={scheduleModelPanelClose}
                        >
                          <ResizablePanel
                            storageKey="hl.dialog.size.model-popover"
                            defaultWidth={modelPanelPos?.width ?? 380}
                            minWidth={320}
                            minHeight={240}
                            anchor="bottom-right"
                            style={{ maxHeight: modelPanelPos?.maxHeight ?? 560 }}
                            role="dialog"
                            aria-label="模型设置"
                            className="menu-popover thin-scroll overflow-y-auto"
                          >
                            <div className="px-3.5 pb-3 pt-3">
                              <div className="flex items-center gap-2">
                                <span className="mark flex h-6 w-6 shrink-0 items-center justify-center rounded-lg">
                                  <SparkleIcon size={12} />
                                </span>
                                <span className="min-w-0 flex-1 truncate text-[13px] font-semibold text-zinc-900">
                                  {prettyModel(botModel || meta.model)}
                                </span>
                                <span className="flex shrink-0 items-center gap-1 text-[11.5px] text-zinc-500">
                                  <span
                                    className={
                                      "h-1.5 w-1.5 rounded-full " +
                                      (active ? "bg-amber-400" : "bg-emerald-400")
                                    }
                                  />
                                  {active ? "生成中" : "空闲"}
                                </span>
                              </div>

                              <p className="mt-1 truncate text-[11.5px] text-zinc-500">
                                {providerLabel(modelCatalog[botModel || meta.model]?.provider ?? "")}{" "}
                                ·{" "}
                                <span className="font-mono">
                                  {modelCatalog[botModel || meta.model]?.model ??
                                    (botModel || meta.model)}
                                </span>
                              </p>

                              <div className="mt-3 border-t border-black/[0.06] pt-2">
                                <div className="flex items-center justify-between text-[12px] font-medium text-zinc-500">
                                  <span>切换模型</span>
                                  <span className="tabular-nums">
                                    {modelTerm ? visibleModels.length + " / " : ""}
                                    {modelOptions.length}
                                  </span>
                                </div>
                                {modelOptions.length > 5 ? (
                                  <div className="relative mt-1.5">
                                    <SearchIcon
                                      size={12}
                                      className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-400"
                                    />
                                    <input
                                      value={modelSearch}
                                      onChange={(event) => setModelSearch(event.target.value)}
                                      onKeyDown={(event) => {
                                        if (event.key === "Escape" && modelSearch) {
                                          event.stopPropagation();
                                          setModelSearch("");
                                        }
                                      }}
                                      placeholder="搜索模型名或 ID…"
                                      aria-label="搜索模型"
                                      className="h-8 w-full rounded-lg border border-black/[0.08] bg-white pl-7 pr-2 text-[11.5px] text-zinc-800 placeholder:text-zinc-400 focus:outline-none focus:ring-1 focus:ring-zinc-300"
                                    />
                                  </div>
                                ) : null}
                                <div
                                  data-testid="model-list"
                                  className="thin-scroll mt-1.5 max-h-72 space-y-2 overflow-y-auto pr-0.5"
                                >
                                  {modelOptions.length === 0 ? (
                                    <p className="px-1 py-1.5 text-[12px] text-zinc-500">
                                      模型池为空，请到全局设置里添加
                                    </p>
                                  ) : null}
                                  {modelOptions.length > 0 && visibleModels.length === 0 ? (
                                    <p className="px-1 py-1.5 text-[12px] text-zinc-500">
                                      没有匹配的模型
                                    </p>
                                  ) : null}
                                  {modelGroups.map(([provider, names]) => (
                                    <div key={provider}>
                                      <div className="sticky top-0 z-10 mb-0.5 flex items-center gap-1.5 bg-[var(--elevated)] px-1 py-1 text-[12px] font-medium text-zinc-500">
                                        <span className="h-1.5 w-1.5 rounded-full bg-zinc-300" />
                                        {providerLabel(provider)}
                                        <span className="font-normal normal-case tabular-nums text-zinc-300">
                                          {names.length}
                                        </span>
                                      </div>
                                      <div className="space-y-0.5">
                                        {names.map((name) => {
                                          const current = name === (botModel || meta.model);
                                          return (
                                            <button
                                              key={name}
                                              data-testid="model-option"
                                              type="button"
                                              onClick={() => void changeModel(name)}
                                              aria-current={current ? "true" : undefined}
                                              title={name + " · " + prettyModel(name)}
                                              className={
                                                "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition " +
                                                (current
                                                  ? "menu-item-current"
                                                  : "hover:bg-black/[0.04]")
                                              }
                                            >
                                              <span
                                                className={
                                                  "flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[11.5px] font-semibold " +
                                                  (current
                                                    ? "bg-white/20 text-white"
                                                    : "bg-black/[0.04] text-zinc-500")
                                                }
                                              >
                                                {prettyModel(name).charAt(0)}
                                              </span>
                                              <span className="min-w-0 flex-1">
                                                <span className="block truncate text-[12px] font-medium leading-4 text-zinc-800">
                                                  {prettyModel(name)}
                                                </span>
                                                <span className="block truncate font-mono text-[9.5px] leading-4 text-zinc-400">
                                                  {name}
                                                </span>
                                              </span>
                                              {current ? (
                                                <span className="flex shrink-0 items-center gap-0.5 text-[11.5px] font-medium text-emerald-600">
                                                  <CheckIcon size={11} /> 当前
                                                </span>
                                              ) : null}
                                            </button>
                                          );
                                        })}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                                {modelOverflow > 0 ? (
                                  <p className="mt-1 px-1 text-[11.5px] text-zinc-400">
                                    还有 {modelOverflow} 个模型未显示，输入关键词筛选
                                  </p>
                                ) : null}
                                <button
                                  type="button"
                                  onClick={() => {
                                    setModelPanelOpen(false);
                                    setModelInfoOpen(false);
                                    openSettings();
                                  }}
                                  className="mt-2 flex w-full items-center gap-1.5 border-t border-black/[0.06] pt-2 text-[12px] text-zinc-500 transition hover:text-zinc-900"
                                >
                                  <WrenchIcon size={12} />
                                  <span className="flex-1 text-left">配置自定义模型</span>
                                  <span>›</span>
                                </button>
                              </div>
                            </div>
                          </ResizablePanel>
                        </div>
                      ) : null}
                      {modelInfoOpen ? (
                        <div
                          className="fixed z-40 max-w-[calc(100vw-24px)]"
                          style={{
                            right: modelInfoPos?.right ?? 12,
                            bottom: modelInfoPos?.bottom ?? 80,
                          }}
                          onMouseEnter={cancelModelPanelClose}
                          onMouseLeave={scheduleModelPanelClose}
                        >
                          <ResizablePanel
                            storageKey="hl.dialog.size.model-info-popover"
                            defaultWidth={modelInfoPos?.width ?? 320}
                            minWidth={280}
                            minHeight={200}
                            anchor="bottom-right"
                            panelRef={modelInfoRef}
                            role="dialog"
                            aria-label="模型详情"
                            className="menu-popover p-3.5"
                          >
                            <div className="text-[13px] font-semibold text-zinc-900">
                              {prettyModel(botModel || meta.model)}
                            </div>
                            <div className="mt-2.5 space-y-1.5 text-[12px]">
                              <div className="flex items-center justify-between gap-3">
                                <span className="shrink-0 text-zinc-400">供应商</span>
                                <span className="truncate text-zinc-700">
                                  {providerLabel(modelCatalog[botModel || meta.model]?.provider ?? "")}
                                </span>
                              </div>
                              <div className="flex items-center justify-between gap-3">
                                <span className="shrink-0 text-zinc-400">模型 ID</span>
                                <span className="truncate font-mono text-zinc-700">
                                  {modelCatalog[botModel || meta.model]?.model ??
                                    (botModel || meta.model)}
                                </span>
                              </div>
                            </div>
                            <div className="mt-3 border-t border-black/[0.06] pt-2.5">
                              <div className="flex items-center justify-between">
                                <span className="text-[11.5px] text-zinc-600">思考强度</span>
                                <span className="text-[11.5px] font-semibold text-zinc-900">
                                  {effortLabel}
                                </span>
                              </div>
                              <div className="mt-2 grid grid-cols-4 gap-1">
                                {EFFORT_LEVELS.map((level, index) => {
                                  const selected = index === effortIndex;
                                  return (
                                    <button
                                      key={level.value}
                                      type="button"
                                      aria-label={"思考强度 " + level.label}
                                      aria-pressed={selected}
                                      disabled={effortSaving}
                                      onClick={() => {
                                        if (selected || effortSaving) return;
                                        setEffort(level.value);
                                        void commitEffort(level.value);
                                      }}
                                      className={
                                        "h-7 rounded-lg text-[12px] transition disabled:opacity-50 " +
                                        (selected
                                          ? "bg-zinc-900 font-medium text-white"
                                          : "bg-black/[0.04] text-zinc-600 hover:bg-black/[0.08]")
                                      }
                                    >
                                      {level.label}
                                    </button>
                                  );
                                })}
                              </div>
                              {(() => {
                                const provider = modelCatalog[botModel || meta.model]?.provider;
                                if (
                                  !provider ||
                                  provider === "deepseek" ||
                                  provider === "openai" ||
                                  provider === "opencode-go"
                                ) {
                                  return null;
                                }
                                return (
                                  <p className="mt-1.5 text-[11.5px] leading-4 text-zinc-400">
                                    {providerPreset(provider as ModelProvider).label} 暂未映射思考参数。
                                  </p>
                                );
                              })()}
                            </div>
                            <div className="mt-3 border-t border-black/[0.06] pt-2.5">
                              <div className="flex items-center justify-between">
                                <span className="text-[11.5px] text-zinc-600">上下文</span>
                                <span className="text-[11.5px] font-semibold tabular-nums text-zinc-900">
                                  {formatChars(contextChars)}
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
                                  } as React.CSSProperties
                                }
                              />
                              <div className="mt-1 flex justify-between text-[11.5px] text-zinc-400">
                                <span>128K</span>
                                <span>400K</span>
                                <span>1M</span>
                              </div>
                            </div>
                          </ResizablePanel>
                        </div>
                      ) : null}
                    </div>

                    {contextPanelOpen ? (
                      <div
                        ref={contextPanelRef}
                        className="fixed z-40 max-w-[calc(100vw-24px)]"
                        style={{
                          right: contextPanelPos?.right ?? 12,
                          bottom: contextPanelPos?.bottom ?? 80,
                        }}
                      >
                        <ResizablePanel
                          storageKey="hl.dialog.size.context-popover"
                          defaultWidth={contextPanelPos?.width ?? 300}
                          minWidth={260}
                          minHeight={200}
                          anchor="bottom-right"
                          style={{ maxHeight: contextPanelPos?.maxHeight ?? 470 }}
                          role="dialog"
                          aria-label="上下文用量"
                          className="menu-popover thin-scroll overflow-y-auto p-3.5"
                        >
                          <div className="flex items-center justify-between">
                            <span className="text-[12.5px] font-semibold text-zinc-900">
                              上下文用量
                            </span>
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
                                <span
                                  className={"h-1.5 w-1.5 shrink-0 rounded-full " + row.color}
                                />
                                <span className="min-w-0 flex-1 truncate text-zinc-600">
                                  {row.label}
                                </span>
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
                                  <span className="ml-1 text-[11.5px] font-normal text-zinc-400">
                                    自定义
                                  </span>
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
                                } as React.CSSProperties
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
                              <p className="mt-1 text-[11.5px] text-rose-500">
                                {contextDraftError}
                              </p>
                            ) : null}
                            <p className="mt-1.5 text-[11.5px] leading-4 text-zinc-400">
                              到达 70% 自动摘要；预算只影响当前 Bot，圆环显示实时用量。
                            </p>
                          </div>
                        </ResizablePanel>
                      </div>
                    ) : null}
    </>
  );
}
