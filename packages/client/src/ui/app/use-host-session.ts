import { useCallback, useEffect, useRef, useState } from "react";
import type { BotSummary, ConversationSnapshot, ServerEvent, TurnView, WebMeta } from "@hl/protocol";
import { api, ApiError, openConversationStream } from "../../core/index.ts";
import { applyRun, type PendingSend } from "./helpers.ts";

/**
 * 主会话的快照、活动 Turn、SSE 和审批队列。
 * 事件处理与影子 Turn 展示保持原样；初次拉取仍先于对流重连。
 */
export function useHostSession({
  botId,
  botIdRef,
  authRequired,
  setMeta,
  setBots,
  setError,
  setAuthRequired,
  setPinned,
  setVaultVersion,
  setScheduledVersion,
  setWorkflowsVersion,
}: {
  botId: string;
  botIdRef: { current: string };
  authRequired: boolean;
  setMeta: (meta: WebMeta) => void;
  setBots: (bots: BotSummary[] | ((current: BotSummary[]) => BotSummary[])) => void;
  setError: (message: string | null) => void;
  setAuthRequired: (value: boolean) => void;
  setPinned: (value: boolean | ((current: boolean) => boolean)) => void;
  setVaultVersion: (value: number | ((current: number) => number)) => void;
  setScheduledVersion: (value: number | ((current: number) => number)) => void;
  setWorkflowsVersion: (value: number | ((current: number) => number)) => void;
}) {
  const [snapshot, setSnapshot] = useState<ConversationSnapshot | null>(null);
  const [active, setActive] = useState<TurnView | null>(null);
  const [sending, setSending] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [approvalQueue, setApprovalQueue] = useState<
    Array<{
      id: string;
      botId: string;
      tool: string;
      risk: string;
      input: string;
      source?: "tool" | "workflow";
      title?: string;
      workflowRunId?: string;
      stepId?: string;
      context?: string;
    }>
  >([]);
  const approval = approvalQueue[0] ?? null;
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [connection, setConnection] = useState<"connecting" | "open" | "reconnecting">("connecting");
  const pendingRef = useRef<PendingSend | null>(null);
  const lastSeqRef = useRef(0);
  const epochRef = useRef("");

  const applySnapshot = useCallback((snap: ConversationSnapshot, targetBotId = botIdRef.current) => {
    // 迟到的旧请求不能覆盖当前 Bot；序号也必须按 Bot 归属，否则 SSE 会从错误的 after 续传
    if (targetBotId !== botIdRef.current) return;
    setSnapshot(snap);
    setActive(snap.activeTurn);
    lastSeqRef.current = snap.lastSeq;
    epochRef.current = snap.epoch;
  }, []);

  const refreshSnapshot = useCallback(async () => {
    const targetBotId = botId;
    try {
      const snap = await api.conversation(targetBotId, 50);
      applySnapshot(snap, targetBotId);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        setAuthRequired(true);
      } else {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    }
  }, [applySnapshot, botId]);

  const loadInitial = useCallback(async () => {
    setError(null);
    try {
      const [nextMeta, nextBots] = await Promise.all([api.meta(), api.bots()]);
      setMeta(nextMeta);
      setBots(nextBots);
      const target =
        nextBots.find((entry) => entry.id === botIdRef.current)?.id ??
        nextBots[0]?.id ??
        "main";
      const snap = await api.conversation(target);
      applySnapshot(snap, target);
      // 等当前界面完成一次绘制后再后台拉起 WSL，不抢首屏
      requestAnimationFrame(() => {
        window.setTimeout(() => {
          void api.warmWsl().catch(() => undefined);
        }, 0);
      });
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        setAuthRequired(true);
      } else {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    }
  }, [applySnapshot]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  useEffect(() => {
    const onOnline = (): void => {
      setError(null);
      void loadInitial();
    };
    const onOffline = (): void => setError("网络已断开，恢复后会自动重连");
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [loadInitial]);

  useEffect(() => {
    if (!botId || authRequired) return;
    let cancelled = false;
    let stop: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let lastEventAt = Date.now();

    let botsRefreshTimer: ReturnType<typeof setTimeout> | null = null;
    function refreshBotsSoon(): void {
      if (botsRefreshTimer) return;
      botsRefreshTimer = setTimeout(() => {
        botsRefreshTimer = null;
        if (!cancelled) void api.bots().then(setBots).catch(() => undefined);
      }, 300);
    }

    function scheduleResync(): void {
      if (cancelled) return;
      setConnection("reconnecting");
      stop?.();
      stop = null;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = setTimeout(() => {
        void resync();
      }, 1200);
    }

    function connect(): void {
      stop?.();
      stop = openConversationStream(botId, lastSeqRef.current, {
        onOpen: () => {
          if (cancelled) return;
          setConnection("open");
          lastEventAt = Date.now();
          // 断线期间可能漏掉 bot.changed：重连后主动对账，避免侧栏一直停在“处理中”。
          refreshBotsSoon();
        },
        onEvent: (event) => {
          lastEventAt = Date.now();
          if (!cancelled) handleEvent(event);
        },
        onHostEvent: (event) => {
          if (cancelled) return;
          if (event.type === "bot.changed") {
            refreshBotsSoon();
            if (event.id === botId && event.action === "turn.ended") {
              void refreshSnapshot();
            }
          } else if (event.type === "inbox.changed") {
            refreshBotsSoon();
          } else if (event.type === "vault.changed") {
            setVaultVersion((value) => value + 1);
          } else if (event.type === "mcp.changed") {
            // MCP 连接/工具变化：刷新 Bot 快照，打开中的设置页下次读取即为最新
            refreshBotsSoon();
          } else if (event.type === "connector.changed") {
            refreshBotsSoon();
          } else if (event.type === "scheduled.changed") {
            setScheduledVersion((value) => value + 1);
            setWorkflowsVersion((value) => value + 1);
          } else if (event.type === "workflow.changed") {
            setWorkflowsVersion((value) => value + 1);
          } else if (event.type === "approval.requested") {
            setApprovalQueue((current) =>
              current.some((entry) => entry.id === event.id)
                ? current
                : [
                    ...current,
                    {
                      id: event.id,
                      botId: event.botId,
                      tool: event.tool,
                      risk: event.risk,
                      input: event.input,
                      source: event.source,
                      title: event.title,
                      workflowRunId: event.workflowRunId,
                      stepId: event.stepId,
                      context: event.context,
                    },
                  ],
            );
          } else if (event.type === "approval.resolved") {
            setApprovalQueue((current) => current.filter((entry) => entry.id !== event.id));
          } else if (event.type === "connector.notify") {
            const isWindows = /Windows/i.test(navigator.userAgent);
            if (isWindows && typeof Notification !== "undefined" && Notification.permission === "granted") {
              try {
                new Notification(event.title, { body: event.message });
              } catch {
                // 浏览器拒绝或页面无权限时静默忽略
              }
            }
          }
        },
        onError: () => {
          scheduleResync();
        },
      }, true);
    }

    async function resync(): Promise<void> {
      if (cancelled) return;
      try {
        const snap = await api.conversation(botId, 50);
        if (cancelled) return;
        applySnapshot(snap);
        refreshBotsSoon();
        connect();
      } catch (caught) {
        if (caught instanceof ApiError && caught.status === 401) {
          setAuthRequired(true);
          return;
        }
        scheduleResync();
      }
    }

    function handleEvent(event: ServerEvent): void {
      if (event.type === "conversation") {
        if (epochRef.current && event.epoch !== epochRef.current) {
          void resync();
          return;
        }
        epochRef.current = event.epoch;
        lastSeqRef.current = Math.max(lastSeqRef.current, event.lastSeq);
        setSnapshot((current) =>
          current
            ? {
                ...current,
                conversation: event.conversation,
                activeTurn: event.activeTurn,
                lastSeq: event.lastSeq,
                epoch: event.epoch,
              }
            : current,
        );
        setActive(event.activeTurn);
        if (event.activeTurn) {
          pendingRef.current = null;
          setSending(false);
        }
        return;
      }

      if (event.type === "turn.start") {
        pendingRef.current = null;
        setSending(false);
        if (event.forwardedTo) {
          // @ 委托的影子 Turn：只作为来源对话里的委托卡片展示，
          // 来源 Bot 本身没有运行，不能让输入框进入“只能插话”状态。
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
            tools: [],
          };
          setActive((current) =>
            current && current.clientTurnId === event.clientTurnId ? null : current,
          );
          setSnapshot((current) => {
            if (!current) return current;
            if (current.turns.some((turn) => turn.id === event.turnId)) return current;
            return { ...current, turns: [...current.turns, forwardedTurn] };
          });
          return;
        }
        setActive((current) => {
          if (current && current.id === event.turnId) return current;
          return {
            id: event.turnId,
            botId,
            clientTurnId: event.clientTurnId,
            status: "running",
            startedAt: event.ts,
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
              deliveryStatus: "streaming",
              createdAt: event.ts,
            },
            tools: [],
          };
        });
        return;
      }

      if (event.type === "run") {
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        setActive((current) => (current ? applyRun(current, event.event) : current));
        return;
      }

      if (event.type === "steer") {
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        const applySteer = (turn: TurnView): TurnView => {
          if (turn.id !== event.turnId) return turn;
          if (turn.userMessages?.some((message) => message.id === event.message.id)) {
            return turn;
          }
          return {
            ...turn,
            userMessages: [...(turn.userMessages ?? []), event.message],
          };
        };
        setActive((current) => (current ? applySteer(current) : current));
        setSnapshot((current) =>
          current ? { ...current, turns: current.turns.map(applySteer) } : current,
        );
        return;
      }

      if (event.type === "turn.replaced") {
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        setActive(null);
        setSnapshot((current) => {
          if (!current) return current;
          const index = current.turns.findIndex((turn) => turn.id === event.turnId);
          if (index < 0) return current;
          return { ...current, turns: current.turns.slice(0, index) };
        });
        return;
      }

      if (event.type === "turn.end") {
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        // 影子 Turn 结束时用户可能正在跑另一轮，不能顺手把真正的 activeTurn 清掉。
        setActive((current) => (current && current.id === event.turnId ? null : current));
        setSending(false);
        setStopping(false);
        pendingRef.current = null;
        void refreshSnapshot();
      }
    }

    // 手机端切后台会挂起 SSE 且不报错：回到前台立即补拉并重连
    const onVisible = (): void => {
      if (document.visibilityState === "hidden") {
        // 后台标签页主动断流，避免同一浏览器多个标签页把 HTTP 连接占满
        setConnection("reconnecting");
        stop?.();
        stop = null;
        return;
      }
      lastEventAt = Date.now();
      void resync();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onVisible);
    const watchdog = window.setInterval(() => {
      if (cancelled || document.visibilityState !== "visible") return;
      if (Date.now() - lastEventAt > 35_000) {
        lastEventAt = Date.now();
        void resync();
      }
    }, 10_000);
    // 侧栏状态兜底对账：宿主事件偶发丢失时不至于一直显示“处理中”。
    const botsHeartbeat = window.setInterval(() => {
      if (!cancelled && document.visibilityState === "visible") refreshBotsSoon();
    }, 30_000);

    setConnection("connecting");
    setSnapshot(null);
    setActive(null);
    setPinned(true);
    void resync();

    return () => {
      cancelled = true;
      stop?.();
      if (retryTimer) clearTimeout(retryTimer);
      if (botsRefreshTimer) clearTimeout(botsRefreshTimer);
      window.clearInterval(watchdog);
      window.clearInterval(botsHeartbeat);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onVisible);
    };
  }, [botId, authRequired, applySnapshot, refreshSnapshot]);


  const refreshBots = useCallback(async () => {
    try {
      setBots(await api.bots());
    } catch {
      // 刷新失败静默，下次事件再试
    }
  }, []);


  return {
    snapshot,
    active,
    setActive,
    sending,
    setSending,
    stopping,
    setStopping,
    approvalQueue,
    setApprovalQueue,
    approval,
    approvalBusy,
    setApprovalBusy,
    connection,
    pendingRef,
    applySnapshot,
    refreshSnapshot,
    loadInitial,
    refreshBots,
  };
}
