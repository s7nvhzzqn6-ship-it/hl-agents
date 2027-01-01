import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AttachmentView,
  ConversationSnapshot,
  HostEvent,
  ServerEvent,
  TurnView,
} from "@hl/contracts";
import { api, openConversationStream } from "../../core/index.ts";
import { toast } from "../../ui/overlays/index.ts";
import {
  applyRun,
  errorMessage,
  isMobileClient,
  newClientTurnId,
  pendingTurn,
  reconcileSnapshot,
} from "./helpers.ts";

export type ConnectionState = "connecting" | "open" | "reconnecting";

type PendingApprovalResponse = Awaited<ReturnType<typeof api.pendingApprovals>>;
export type PendingApproval = PendingApprovalResponse["approvals"][number];

const RUN_FLUSH_MS = 32;
const MOBILE_RUN_FLUSH_MS = 64;
const EMPTY_TURNS: TurnView[] = [];
/** 完整历史快照的轮数上限（与原先一致）。 */
const FULL_PAGE_TURNS = 50;
/** 切换 Bot 时先取最近这么多轮立即渲染，避免等整份快照（可达数 MB）到位才有画面。 */
const INITIAL_PAGE_TURNS = 8;

/**
 * 单个 Bot 的主会话：React Query 负责快照/审批/列表缓存，本地状态承接 SSE 实时增量。
 * 组件按 botId 加 key 重新挂载，因此这里所有状态天然属于当前 Bot。
 */
export function useChatSession(botId: string) {
  const queryClient = useQueryClient();
  const mobileRef = useRef<boolean | null>(null);
  const flushDelay = useCallback((): number => {
    if (mobileRef.current === null) mobileRef.current = isMobileClient();
    return mobileRef.current ? MOBILE_RUN_FLUSH_MS : RUN_FLUSH_MS;
  }, []);

  const [snapshot, setSnapshot] = useState<ConversationSnapshot | null>(() => {
    const cached = queryClient.getQueryData<ConversationSnapshot>(["conversation", botId]);
    return cached && cached.conversation.botId === botId ? cached : null;
  });
  const snapshotRef = useRef<ConversationSnapshot | null>(snapshot);
  const [activeTurns, setActiveTurns] = useState<TurnView[]>([]);
  const activeTurnsRef = useRef<TurnView[]>(activeTurns);
  useEffect(() => {
    activeTurnsRef.current = activeTurns;
  }, [activeTurns]);

  const lastSeqRef = useRef(snapshot?.lastSeq ?? 0);
  const epochRef = useRef(snapshot?.epoch ?? "");

  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [resetting, setResetting] = useState(false);

  const runBatchRef = useRef<{ text: Map<string, string>; thinking: Map<string, string> }>({
    text: new Map(),
    thinking: new Map(),
  });
  const runFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flushRunBatch = useCallback(() => {
    if (runFlushTimerRef.current !== null) {
      clearTimeout(runFlushTimerRef.current);
      runFlushTimerRef.current = null;
    }
    const { text, thinking } = runBatchRef.current;
    if (text.size === 0 && thinking.size === 0) return;
    runBatchRef.current = { text: new Map(), thinking: new Map() };
    setActiveTurns((current) =>
      current.map((turn) => {
        const delta = text.get(turn.id) ?? "";
        const thought = thinking.get(turn.id) ?? "";
        if (!delta && !thought) return turn;
        if (!turn.assistant) return turn;
        return {
          ...turn,
          assistant: {
            ...turn.assistant,
            content: (turn.assistant.content ?? "") + delta,
            thinking: (turn.assistant.thinking ?? "") + thought,
          },
        };
      }),
    );
  }, []);

  const updateSnapshot = useCallback(
    (updater: (current: ConversationSnapshot) => ConversationSnapshot) => {
      const current = snapshotRef.current;
      if (!current) return;
      const next = updater(current);
      if (next === current) return;
      snapshotRef.current = next;
      setSnapshot(next);
    },
    [],
  );

  const applySnapshot = useCallback(
    (snap: ConversationSnapshot, force = false) => {
      if (snap.conversation.botId !== botId) return;
      if (!force && snap.epoch === epochRef.current && snap.lastSeq < lastSeqRef.current) return;
      const previous = snapshotRef.current?.conversation.botId === botId ? snapshotRef.current : null;
      const merged = reconcileSnapshot(previous, snap);
      snapshotRef.current = merged;
      setSnapshot(merged);
      setActiveTurns((current) => {
        const finished = new Set(merged.turns.map((turn) => turn.id));
        const fromSnap = merged.activeTurns ?? (merged.activeTurn ? [merged.activeTurn] : []);
        const serverIds = new Set(fromSnap.map((turn) => turn.id));
        const serverClientIds = new Set(
          [...merged.turns, ...fromSnap].map((turn) => turn.clientTurnId).filter(Boolean),
        );
        const active = fromSnap
          .filter((turn) => !finished.has(turn.id))
          .map((turn) => {
            const local = current.find((entry) => entry.id === turn.id);
            return local?.userMessages?.length ? { ...turn, userMessages: local.userMessages } : turn;
          });
        const pendingLocal = force
          ? []
          : current.filter(
              (turn) =>
                turn.id.startsWith("pending-") &&
                !finished.has(turn.id) &&
                !serverIds.has(turn.id) &&
                !serverClientIds.has(turn.clientTurnId),
            );
        return [...active, ...pendingLocal];
      });
      lastSeqRef.current = snap.lastSeq;
      epochRef.current = snap.epoch;
      if (!(merged.activeTurns ?? []).some((turn) => turn.status === "running") && !merged.activeTurn) {
        setStopping(false);
      }
    },
    [botId],
  );

  const conversationQuery = useQuery({
    queryKey: ["conversation", botId],
    queryFn: () => api.conversation(botId, FULL_PAGE_TURNS),
    staleTime: 0,
  });

  useEffect(() => {
    const data = conversationQuery.data;
    if (!data) return;
    applySnapshot(data);
  }, [conversationQuery.data, applySnapshot]);

  // 无缓存首次进入（切换 Bot）：先并行拉一小页最近对话立刻出画面，
  // 完整历史仍由上面的查询补齐；已从缓存渲染过（回到看过的 Bot）则不需要。
  useEffect(() => {
    if (snapshotRef.current) return;
    let cancelled = false;
    void api
      .conversation(botId, INITIAL_PAGE_TURNS)
      .then((snap) => {
        if (cancelled || snapshotRef.current) return;
        applySnapshot(snap);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [botId, applySnapshot]);

  const approvalsQuery = useQuery({
    queryKey: ["approvals"],
    queryFn: () => api.pendingApprovals(),
    staleTime: 0,
  });
  const approvals = useMemo(
    () => (approvalsQuery.data?.approvals ?? []).filter((item) => item.botId === botId),
    [approvalsQuery.data, botId],
  );

  const fetchAndApplySnapshot = useCallback(async (): Promise<ConversationSnapshot | null> => {
    try {
      const snap = await queryClient.fetchQuery({
        queryKey: ["conversation", botId],
        queryFn: () => api.conversation(botId, FULL_PAGE_TURNS),
        staleTime: 0,
      });
      applySnapshot(snap);
      return snap;
    } catch {
      return null;
    }
  }, [applySnapshot, botId, queryClient]);

  const canStream = Boolean(conversationQuery.data || snapshot);
  useEffect(() => {
    if (!canStream) return;
    let cancelled = false;
    let stop: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let refreshTimer: ReturnType<typeof setTimeout> | null = null;
    let lastEventAt = Date.now();

    function fetchSnapshot(): Promise<ConversationSnapshot> {
      return queryClient.fetchQuery({
        queryKey: ["conversation", botId],
        queryFn: () => api.conversation(botId, FULL_PAGE_TURNS),
        staleTime: 0,
      });
    }

    function scheduleRefresh(): void {
      if (cancelled || refreshTimer !== null) return;
      refreshTimer = setTimeout(() => {
        refreshTimer = null;
        if (cancelled) return;
        void fetchSnapshot()
          .then((snap) => {
            if (!cancelled) applySnapshot(snap);
          })
          .catch(() => undefined);
      }, 250);
    }

    function scheduleReconnect(): void {
      if (cancelled) return;
      setConnection("reconnecting");
      stop?.();
      stop = null;
      if (retryTimer !== null) return;
      retryTimer = setTimeout(() => {
        retryTimer = null;
        void resyncAndConnect();
      }, 1200);
    }

    async function resyncAndConnect(): Promise<void> {
      if (cancelled) return;
      try {
        const snap = await fetchSnapshot();
        if (cancelled) return;
        applySnapshot(snap);
        void queryClient.invalidateQueries({ queryKey: ["approvals"] });
        connect();
      } catch {
        if (!cancelled) scheduleReconnect();
      }
    }

    function handleHostEvent(event: HostEvent): void {
      if (event.type === "approval.requested") {
        if (event.roomId) return;
        const approval: PendingApproval = {
          type: "approval.requested",
          id: event.id,
          botId: event.botId,
          tool: event.tool,
          risk: event.risk,
          input: event.input,
          createdAt: event.createdAt,
          ...(event.source !== undefined ? { source: event.source } : {}),
          ...(event.title !== undefined ? { title: event.title } : {}),
          ...(event.workflowRunId !== undefined ? { workflowRunId: event.workflowRunId } : {}),
          ...(event.stepId !== undefined ? { stepId: event.stepId } : {}),
          ...(event.context !== undefined ? { context: event.context } : {}),
        };
        queryClient.setQueryData<PendingApprovalResponse>(["approvals"], (current) => {
          const list = current?.approvals ?? [];
          if (list.some((item) => item.id === approval.id)) return current;
          return { approvals: [...list, approval] };
        });
        void queryClient.invalidateQueries({ queryKey: ["approvals"] });
        return;
      }
      if (event.type === "approval.resolved") {
        if (event.roomId) return;
        queryClient.setQueryData<PendingApprovalResponse>(["approvals"], (current) => {
          if (!current) return current;
          const next = current.approvals.filter((item) => item.id !== event.id);
          return next.length === current.approvals.length ? current : { approvals: next };
        });
        return;
      }
      if (event.type === "bot.changed") {
        if (
          event.id === botId &&
          (event.action === "turn.ended" || event.action === "conversation.reset")
        ) {
          scheduleRefresh();
        }
        void queryClient.invalidateQueries({ queryKey: ["bots"] });
      }
    }

    function handleEvent(event: ServerEvent): void {
      if (event.type === "context.usage") {
        if (event.seq <= lastSeqRef.current) return;
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        updateSnapshot((current) => ({ ...current, contextUsage: event.contextUsage }));
        return;
      }
      if (event.type === "conversation") {
        flushRunBatch();
        if (epochRef.current && event.epoch !== epochRef.current) {
          void resyncAndConnect();
          return;
        }
        epochRef.current = event.epoch;
        // conversation 是状态同步而非可消费事件：不能推进 lastSeq，否则回放事件会被误判为过期。
        if (event.oldestSeq !== undefined && lastSeqRef.current < event.oldestSeq - 1) {
          void resyncAndConnect();
          return;
        }
        updateSnapshot((current) => ({
          ...current,
          conversation: event.conversation,
          activeTurn: event.activeTurn,
          ...(event.activeTurns !== undefined ? { activeTurns: event.activeTurns } : {}),
          lastSeq: event.lastSeq,
          epoch: event.epoch,
        }));
        setActiveTurns((current) => {
          const fromEvent = event.activeTurns ?? (event.activeTurn ? [event.activeTurn] : []);
          const merged = fromEvent.map((turn) => {
            const local = current.find((entry) => entry.id === turn.id);
            return local?.userMessages?.length ? { ...turn, userMessages: local.userMessages } : turn;
          });
          if (event.activeTurns !== undefined) return merged;
          const ids = new Set(merged.map((turn) => turn.id));
          return [...merged, ...current.filter((turn) => turn.queued && !ids.has(turn.id))];
        });
        if (event.activeTurns?.length || event.activeTurn) setSending(false);
        return;
      }

      if (event.type === "turn.start") {
        if (event.seq <= lastSeqRef.current) return;
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        setSending(false);
        if (event.silent) return;
        if (event.forwardedTo) {
          const forwardedTurn: TurnView = {
            id: event.turnId,
            botId,
            clientTurnId: event.clientTurnId,
            status: "running",
            startedAt: event.ts,
            forwardedTo: event.forwardedTo,
            user: {
              id: "user-" + event.turnId,
              role: "user",
              content: event.userContent,
              attachments: event.userAttachments,
              createdAt: event.ts,
            },
            assistant: {
              id: "assistant-" + event.turnId,
              role: "assistant",
              content: "",
              deliveryStatus: "pending",
              createdAt: event.ts,
            },
            ...(event.channel ? { channel: event.channel } : {}),
            ...(event.voiceCallId ? { voiceCallId: event.voiceCallId } : {}),
            tools: [],
          };
          setActiveTurns((current) =>
            current.filter((turn) => turn.clientTurnId !== event.clientTurnId),
          );
          updateSnapshot((current) => {
            if (current.turns.some((turn) => turn.id === event.turnId)) return current;
            return { ...current, turns: [...current.turns, forwardedTurn] };
          });
          return;
        }
        setActiveTurns((current) => {
          if (current.some((turn) => turn.id === event.turnId)) return current;
          const next: TurnView = {
            id: event.turnId,
            botId,
            clientTurnId: event.clientTurnId,
            status: "running",
            queued: event.queued,
            startedAt: event.ts,
            ...(event.forwardedBy ? { forwardedBy: event.forwardedBy } : {}),
            ...(event.forwardedTask ? { forwardedTask: event.forwardedTask } : {}),
            ...(event.forwardedContext ? { forwardedContext: event.forwardedContext } : {}),
            user: {
              id: "user-" + event.turnId,
              role: "user",
              content: event.userContent,
              attachments: event.userAttachments,
              createdAt: event.ts,
            },
            assistant: {
              id: "assistant-" + event.turnId,
              role: "assistant",
              content: "",
              thinking: "",
              deliveryStatus: event.queued ? "pending" : "streaming",
              createdAt: event.ts,
            },
            ...(event.channel ? { channel: event.channel } : {}),
            ...(event.voiceCallId ? { voiceCallId: event.voiceCallId } : {}),
            tools: [],
          };
          const index = current.findIndex((turn) => turn.clientTurnId === event.clientTurnId);
          if (index >= 0) {
            const copy = [...current];
            copy[index] = next;
            return copy;
          }
          return [...current, next];
        });
        return;
      }

      if (event.type === "run") {
        if (event.seq <= lastSeqRef.current) return;
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        if (event.event.type === "text" || event.event.type === "thinking") {
          const bucket =
            event.event.type === "text" ? runBatchRef.current.text : runBatchRef.current.thinking;
          bucket.set(event.turnId, (bucket.get(event.turnId) ?? "") + event.event.delta);
          if (runFlushTimerRef.current === null) {
            runFlushTimerRef.current = setTimeout(() => {
              runFlushTimerRef.current = null;
              flushRunBatch();
            }, flushDelay());
          }
          return;
        }
        // 工具/步骤事件必须按顺序落地：先把尚未刷出的文字合并进去。
        flushRunBatch();
        setActiveTurns((current) =>
          current.map((turn) => (turn.id === event.turnId ? applyRun(turn, event.event) : turn)),
        );
        return;
      }

      if (event.type === "steer") {
        flushRunBatch();
        if (event.seq <= lastSeqRef.current) return;
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        const applySteer = (turn: TurnView): TurnView => {
          if (turn.id !== event.turnId) return turn;
          if (turn.userMessages?.some((message) => message.id === event.message.id)) return turn;
          return { ...turn, userMessages: [...(turn.userMessages ?? []), event.message] };
        };
        setActiveTurns((current) => current.map(applySteer));
        updateSnapshot((current) => {
          const turns = current.turns.map(applySteer);
          return turns.every((turn, index) => turn === current.turns[index])
            ? current
            : { ...current, turns };
        });
        return;
      }

      if (event.type === "turn.replaced") {
        flushRunBatch();
        if (event.seq <= lastSeqRef.current) return;
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        setActiveTurns((current) => current.filter((turn) => turn.id !== event.turnId));
        updateSnapshot((current) => {
          const index = current.turns.findIndex((turn) => turn.id === event.turnId);
          if (index < 0) return current;
          return { ...current, turns: current.turns.slice(0, index) };
        });
        return;
      }

      if (event.type === "turn.end") {
        flushRunBatch();
        if (event.seq <= lastSeqRef.current) return;
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        // 先落成终态留在原位，等快照把 Turn 移入 turns 时再一起撤掉，避免闪空。
        setActiveTurns((current) =>
          current.map((turn) =>
            turn.id === event.turnId
              ? {
                  ...turn,
                  status: event.status,
                  plan: event.plan ?? turn.plan,
                  queued: false,
                  endedAt: Date.now(),
                  usage: event.usage,
                  cost: event.cost,
                  errorCode: event.errorCode,
                  assistant: turn.assistant
                    ? { ...turn.assistant, deliveryStatus: "delivered" }
                    : turn.assistant,
                }
              : turn,
          ),
        );
        setSending(false);
        setStopping(false);
        scheduleRefresh();
      }
    }

    function connect(): void {
      if (cancelled) return;
      stop?.();
      stop = openConversationStream(
        botId,
        lastSeqRef.current,
        {
          onOpen: () => {
            if (cancelled) return;
            setConnection("open");
            lastEventAt = Date.now();
          },
          onEvent: (event) => {
            lastEventAt = Date.now();
            if (!cancelled) handleEvent(event);
          },
          onHostEvent: (event) => {
            if (!cancelled) handleHostEvent(event);
          },
          onError: () => {
            if (!cancelled) scheduleReconnect();
          },
        },
        true,
      );
    }

    const onVisibility = (): void => {
      if (cancelled) return;
      if (document.visibilityState === "hidden") {
        stop?.();
        stop = null;
        setConnection("reconnecting");
        return;
      }
      lastEventAt = Date.now();
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      void resyncAndConnect();
    };
    const onOnline = (): void => {
      if (cancelled || document.visibilityState === "hidden") return;
      lastEventAt = Date.now();
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      void resyncAndConnect();
    };
    const watchdog = window.setInterval(() => {
      if (cancelled || document.visibilityState !== "visible") return;
      if (Date.now() - lastEventAt > 35_000) {
        lastEventAt = Date.now();
        void resyncAndConnect();
      }
    }, 10_000);

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onOnline);

    setConnection("connecting");
    void queryClient.invalidateQueries({ queryKey: ["approvals"] });
    connect();

    return () => {
      cancelled = true;
      stop?.();
      if (retryTimer !== null) clearTimeout(retryTimer);
      if (refreshTimer !== null) clearTimeout(refreshTimer);
      if (runFlushTimerRef.current !== null) {
        clearTimeout(runFlushTimerRef.current);
        runFlushTimerRef.current = null;
      }
      runBatchRef.current = { text: new Map(), thinking: new Map() };
      window.clearInterval(watchdog);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onOnline);
    };
  }, [botId, canStream, applySnapshot, flushRunBatch, flushDelay, queryClient, updateSnapshot]);

  const send = useCallback(
    async (raw: string, attachments: AttachmentView[] = []): Promise<boolean> => {
      const text = raw.trim();
      if (!text && attachments.length === 0) return false;
      const clientTurnId = newClientTurnId();
      setActiveTurns((current) => [
        ...current,
        pendingTurn(clientTurnId, text, botId, attachments),
      ]);
      setSending(true);
      try {
        const result = await api.startTurn(
          botId,
          text,
          clientTurnId,
          attachments.length > 0 ? attachments : undefined,
        );
        if (
          result.failed ||
          result.steered ||
          result.reused ||
          (result.deliveredTo && result.deliveredTo !== botId)
        ) {
          setActiveTurns((current) =>
            current.filter((turn) => turn.id !== "pending-" + clientTurnId),
          );
          void fetchAndApplySnapshot();
        }
        return !result.failed;
      } catch (caught) {
        setActiveTurns((current) =>
          current.filter((turn) => turn.id !== "pending-" + clientTurnId),
        );
        toast.error("发送失败：" + errorMessage(caught));
        return false;
      } finally {
        setSending(false);
      }
    },
    [botId, fetchAndApplySnapshot],
  );

  /** 从指定 Turn 重跑：编辑后重发或原样重新生成。 */
  const replay = useCallback(
    async (turn: TurnView, nextInput?: string): Promise<boolean> => {
      const text = (nextInput ?? turn.user.content).trim();
      const attachments = turn.user.attachments ?? [];
      if (!text && attachments.length === 0) return false;
      const clientTurnId = newClientTurnId();
      setActiveTurns((current) => [
        ...current,
        pendingTurn(clientTurnId, text, botId, attachments),
      ]);
      setSending(true);
      try {
        const result = await api.replayTurn(
          botId,
          turn.id,
          text,
          clientTurnId,
          attachments.length > 0 ? attachments : undefined,
        );
        if (
          result.failed ||
          result.steered ||
          result.reused ||
          (result.deliveredTo && result.deliveredTo !== botId)
        ) {
          setActiveTurns((current) =>
            current.filter((entry) => entry.id !== "pending-" + clientTurnId),
          );
          void fetchAndApplySnapshot();
        }
        return !result.failed;
      } catch (caught) {
        setActiveTurns((current) =>
          current.filter((entry) => entry.id !== "pending-" + clientTurnId),
        );
        toast.error("重新生成失败：" + errorMessage(caught));
        return false;
      } finally {
        setSending(false);
      }
    },
    [botId, fetchAndApplySnapshot],
  );

  const stop = useCallback(async (): Promise<void> => {
    const running = activeTurnsRef.current.filter(
      (turn) => turn.status === "running" && !turn.id.startsWith("pending-"),
    );
    const target =
      [...running].reverse().find((turn) => !turn.queued) ?? running[0];
    if (!target) return;
    setStopping(true);
    try {
      await api.cancel(botId, target.id);
    } catch (caught) {
      setStopping(false);
      toast.error("停止失败：" + errorMessage(caught));
    }
  }, [botId]);

  useEffect(() => {
    if (!stopping) return;
    const timer = window.setTimeout(() => setStopping(false), 15_000);
    return () => window.clearTimeout(timer);
  }, [stopping]);

  const reset = useCallback(async (): Promise<void> => {
    setResetting(true);
    try {
      const snap = await api.resetConversation(botId);
      queryClient.setQueryData(["conversation", botId], snap);
      applySnapshot(snap, true);
      toast.success("对话已重置");
    } catch (caught) {
      toast.error("重置失败：" + errorMessage(caught));
    } finally {
      setResetting(false);
    }
  }, [applySnapshot, botId, queryClient]);

  const resolveApproval = useCallback(
    async (id: string, approved: boolean): Promise<void> => {
      try {
        await api.resolveApproval(id, approved);
        queryClient.setQueryData<PendingApprovalResponse>(["approvals"], (current) => {
          if (!current) return current;
          const next = current.approvals.filter((item) => item.id !== id);
          return next.length === current.approvals.length ? current : { approvals: next };
        });
      } catch (caught) {
        toast.error((approved ? "批准失败：" : "拒绝失败：") + errorMessage(caught));
      }
    },
    [queryClient],
  );

  const retry = useCallback((): void => {
    void conversationQuery.refetch();
  }, [conversationQuery]);

  return {
    snapshot,
    turns: snapshot?.turns ?? EMPTY_TURNS,
    activeTurns,
    loading: conversationQuery.isPending && !snapshot,
    error:
      conversationQuery.isError && !snapshot
        ? errorMessage(conversationQuery.error)
        : null,
    retry,
    connection,
    sending,
    stopping,
    resetting,
    approvals,
    send,
    replay,
    stop,
    reset,
    refresh: fetchAndApplySnapshot,
    resolveApproval,
  };
}
