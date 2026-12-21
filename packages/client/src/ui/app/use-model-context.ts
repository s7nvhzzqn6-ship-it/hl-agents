import { useCallback, useEffect, useRef, useState } from "react";
import type { ReasoningEffortSetting } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { popupPosition } from "./helpers.ts";

/**
 * 模型列表、思考强度和上下文预算弹层。
 * 跟随当前 Bot 的设置；切 Bot 时由 App 调用 dismiss，避免把上一个 Bot 的预算写丢。
 */
export function useModelContext({
  botId,
  botIdRef,
  authRequired,
  settingsOpen,
  botSettingsId,
  setError,
}: {
  botId: string;
  botIdRef: { current: string };
  authRequired: boolean;
  settingsOpen: boolean;
  botSettingsId: string | null;
  setError: (message: string | null) => void;
}) {
  const [modelPanelOpen, setModelPanelOpen] = useState(false);
  const [modelPanelPos, setModelPanelPos] = useState<ReturnType<typeof popupPosition> | null>(null);
  const [modelInfoOpen, setModelInfoOpen] = useState(false);
  const [modelInfoPos, setModelInfoPos] = useState<ReturnType<typeof popupPosition> | null>(null);
  const modelInfoRef = useRef<HTMLDivElement | null>(null);
  const modelInfoTimer = useRef<number | null>(null);
  const modelChipRef = useRef<HTMLButtonElement | null>(null);
  const [modelCatalog, setModelCatalog] = useState<
    Record<string, { provider: string; model: string; baseUrl: string }>
  >({});
  const [modelSearch, setModelSearch] = useState("");
  const [contextChars, setContextChars] = useState(200_000);
  const savedContextRef = useRef(200_000);
  const pendingContextRef = useRef<number | null>(null);
  const [contextDraft, setContextDraft] = useState("200");
  const [contextDraftError, setContextDraftError] = useState<string | null>(null);
  const [contextPanelOpen, setContextPanelOpen] = useState(false);
  const [contextPanelPos, setContextPanelPos] = useState<ReturnType<typeof popupPosition> | null>(null);
  const contextBtnRef = useRef<HTMLButtonElement | null>(null);
  const contextPanelRef = useRef<HTMLDivElement | null>(null);
  const pointerTypeRef = useRef<string>("mouse");
  const modelPanelRef = useRef<HTMLDivElement | null>(null);
  const modelCloseTimer = useRef<number | null>(null);
  const [modelOptions, setModelOptions] = useState<string[]>([]);
  const [botModel, setBotModel] = useState("");
  const [modelSaving, setModelSaving] = useState(false);
  const [effort, setEffort] = useState<ReasoningEffortSetting>("auto");
  const [effortSaving, setEffortSaving] = useState(false);
  const savedEffortRef = useRef<ReasoningEffortSetting>("auto");

  async function changeModel(name: string): Promise<void> {
    setModelPanelOpen(false);
    setModelInfoOpen(false);
    if (!botId || !name || name === botModel || modelSaving) return;
    const targetBotId = botId;
    const previous = botModel;
    setBotModel(name);
    setModelSaving(true);
    try {
      const view = await api.updateBotSettings(targetBotId, { model: name });
      if (targetBotId !== botIdRef.current) return;
      setBotModel(view.model);
      setModelOptions(view.models);
    } catch (caught) {
      if (targetBotId !== botIdRef.current) return;
      setBotModel(previous);
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setModelSaving(false);
    }
  }

  async function commitContext(next: number): Promise<void> {
    const safe = Math.min(2_000_000, Math.max(32_000, Math.floor(next)));
    const targetBotId = botId;
    pendingContextRef.current = null;
    if (safe === savedContextRef.current) {
      setContextChars(safe);
      return;
    }
    const previous = savedContextRef.current;
    savedContextRef.current = safe;
    setContextChars(safe);
    try {
      const view = await api.updateBotSettings(targetBotId, { contextChars: safe });
      if (targetBotId !== botIdRef.current) return;
      savedContextRef.current = view.contextChars;
      setContextChars(view.contextChars);
    } catch (caught) {
      if (targetBotId !== botIdRef.current) return;
      savedContextRef.current = previous;
      setContextChars(previous);
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  /** 滑杆拖动/键盘调整后统一提交，避免中途关掉面板丢设置 */
  function flushContext(): void {
    const pending = pendingContextRef.current;
    if (pending !== null) void commitContext(pending);
  }

  function applyCustomContext(): void {
    const k = Number(contextDraft);
    const rounded = Math.round(k);
    if (!Number.isFinite(k) || rounded < 32 || rounded > 2000) {
      setContextDraftError("请输入 32–2000 之间的数值");
      return;
    }
    setContextDraftError(null);
    void commitContext(rounded * 1000);
  }

  async function commitEffort(nextEffort: ReasoningEffortSetting = effort): Promise<void> {
    if (effortSaving || nextEffort === savedEffortRef.current || !botId) return;
    const targetBotId = botId;
    const previous = savedEffortRef.current;
    const next = nextEffort;
    setEffort(next);
    setEffortSaving(true);
    try {
      const view = await api.updateBotSettings(targetBotId, { reasoningEffort: next });
      if (targetBotId !== botIdRef.current) return;
      setEffort(view.reasoningEffort);
      savedEffortRef.current = view.reasoningEffort;
    } catch (caught) {
      if (targetBotId !== botIdRef.current) return;
      setEffort(previous);
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setEffortSaving(false);
    }
  }

  function dismiss(): void {
    setModelPanelOpen(false);
    setModelInfoOpen(false);
    setContextPanelOpen(false);
    setModelSearch("");
    flushContext();
  }

  // 输入框模型切换：跟随当前 Bot 的模型与全局模型池，设置弹窗关闭后同步
  useEffect(() => {
    if (authRequired) return;
    let cancelled = false;
    void api
      .botSettings(botId)
      .then((view) => {
        if (cancelled) return;
        setBotModel(view.model);
        setModelOptions(view.models);
        setEffort(view.reasoningEffort);
        savedEffortRef.current = view.reasoningEffort;
        setContextChars(view.contextChars);
        savedContextRef.current = view.contextChars;
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [authRequired, botId, settingsOpen, botSettingsId]);

  const cancelModelPanelClose = useCallback((): void => {
    for (const timer of [modelCloseTimer, modelInfoTimer]) {
      if (timer.current !== null) {
        window.clearTimeout(timer.current);
        timer.current = null;
      }
    }
  }, []);

  // 鼠标从按钮移到面板会经过一点空隙，给 300ms 缓冲，避免面板瞬间消失
  const scheduleModelPanelClose = useCallback((): void => {
    cancelModelPanelClose();
    modelCloseTimer.current = window.setTimeout(() => {
      modelCloseTimer.current = null;
      setModelPanelOpen(false);
      setModelInfoOpen(false);
    }, 300);
  }, [cancelModelPanelClose]);

  // 点击按钮：打开模型列表
  const openModelPanel = useCallback((): void => {
    const rect = modelChipRef.current?.getBoundingClientRect();
    if (!rect) return;
    setContextPanelOpen(false);
    setModelInfoOpen(false);
    if (!modelPanelOpen) setModelSearch("");
    cancelModelPanelClose();
    setModelPanelPos(popupPosition(rect, 380, 560));
    setModelPanelOpen(true);
  }, [cancelModelPanelClose, modelPanelOpen]);

  // 悬停按钮：打开模型详情 / 强度设置
  const openModelInfo = useCallback((): void => {
    if (modelPanelOpen) return;
    const rect = modelChipRef.current?.getBoundingClientRect();
    if (!rect) return;
    setContextPanelOpen(false);
    cancelModelPanelClose();
    setModelInfoPos(popupPosition(rect, 320, 360));
    setModelInfoOpen(true);
  }, [cancelModelPanelClose, modelPanelOpen]);

  useEffect(() => () => cancelModelPanelClose(), [cancelModelPanelClose]);

  const toggleContextPanel = useCallback((): void => {
    const rect = contextBtnRef.current?.getBoundingClientRect();
    if (!rect) return;
    setModelPanelOpen(false);
    setModelInfoOpen(false);
    setContextPanelPos(popupPosition(rect, 300, 470));
    setContextPanelOpen((open) => !open);
  }, []);

  useEffect(() => {
    setContextDraft(String(Math.round(contextChars / 1000)));
    setContextDraftError(null);
  }, [contextChars]);

  useEffect(() => {
    if (!contextPanelOpen) {
      // 面板关闭时补一次提交，避免拖动滑杆后直接切 Bot 丢失设置
      const pending = pendingContextRef.current;
      if (pending !== null) void commitContext(pending);
      return;
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") setContextPanelOpen(false);
    };
    const onPointerDown = (event: PointerEvent): void => {
      const target = event.target;
      if (!(target instanceof Node)) {
        setContextPanelOpen(false);
        return;
      }
      if (contextPanelRef.current?.contains(target)) return;
      if (contextBtnRef.current?.contains(target)) return;
      setContextPanelOpen(false);
    };
    const onScroll = (event: Event): void => {
      const target = event.target;
      if (target instanceof Node && contextPanelRef.current?.contains(target)) return;
      setContextPanelOpen(false);
    };
    const onResize = (): void => setContextPanelOpen(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [contextPanelOpen]);

  useEffect(() => {
    if (!modelPanelOpen && !modelInfoOpen) return;
    const closeBoth = (): void => {
      setModelPanelOpen(false);
      setModelInfoOpen(false);
    };
    const isInside = (target: EventTarget | null): boolean => {
      if (!(target instanceof Node)) return false;
      return Boolean(
        modelPanelRef.current?.contains(target) ||
          modelInfoRef.current?.contains(target) ||
          modelChipRef.current?.contains(target),
      );
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      if (modelPanelOpen && modelSearch) {
        setModelSearch("");
        return;
      }
      closeBoth();
    };
    const onPointerDown = (event: PointerEvent): void => {
      if (!isInside(event.target)) closeBoth();
    };
    const onScroll = (event: Event): void => {
      if (!isInside(event.target)) closeBoth();
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", closeBoth);
    window.addEventListener("scroll", onScroll, true);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", closeBoth);
      window.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [modelPanelOpen, modelInfoOpen, modelSearch]);

  useEffect(() => {
    if (!modelPanelOpen && !modelInfoOpen) return;
    let cancelled = false;
    api
      .settings()
      .then((view) => {
        if (cancelled) return;
        const next: Record<string, { provider: string; model: string; baseUrl: string }> = {};
        for (const entry of view.models) {
          next[entry.name] = {
            provider: entry.provider,
            model: entry.model,
            baseUrl: entry.baseUrl,
          };
        }
        setModelCatalog(next);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [modelPanelOpen, modelInfoOpen]);

  return {
    modelPanelOpen,
    setModelPanelOpen,
    modelPanelPos,
    modelInfoOpen,
    setModelInfoOpen,
    modelInfoPos,
    modelInfoRef,
    modelChipRef,
    modelCatalog,
    modelSearch,
    setModelSearch,
    contextChars,
    setContextChars,
    pendingContextRef,
    contextDraft,
    setContextDraft,
    contextDraftError,
    setContextDraftError,
    contextPanelOpen,
    contextPanelPos,
    contextBtnRef,
    contextPanelRef,
    pointerTypeRef,
    modelPanelRef,
    modelOptions,
    botModel,
    modelSaving,
    effort,
    setEffort,
    effortSaving,
    cancelModelPanelClose,
    scheduleModelPanelClose,
    openModelPanel,
    openModelInfo,
    toggleContextPanel,
    changeModel,
    commitEffort,
    flushContext,
    applyCustomContext,
    dismiss,
  };
}

export type ModelContextController = ReturnType<typeof useModelContext>;
