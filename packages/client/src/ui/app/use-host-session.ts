import { useCallback, useEffect, useRef, useState } from "react";
import type { BotSummary, ConversationSnapshot, ServerEvent, TurnView, WebMeta } from "@hl/contracts";
import { api, ApiError, openConversationStream } from "../../core/index.ts";
import { applyRun, isMobileClient, type PendingSend } from "./helpers.ts";
import { showWebNotification } from "./pwa.ts";
import { desktopBridge } from "../desktop-bridge.ts";
import {
  readConversationCache,
  reconcileConversationSnapshot,
  writeConversationCache,
} from "./conversation-cache.ts";
import { fetchConversationSnapshot } from "./conversation-sync.ts";
import { emitRoomHostEvent } from "../rooms/room-events.ts";
import { approvalDetailText, forgetDismissedApproval, loadDismissedApprovalIds, markApprovalDismissed } from "./approval-format.ts";

/** 桌面端逐字输出按约 30fps 合并；手机端放宽到约 12fps，避免整篇 Markdown 反复解析拖慢渲染 */
const RUN_FLUSH_MS = 32;
const MOBILE_RUN_FLUSH_MS = 80;

const EMPTY_TURNS: TurnView[] = [];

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
  setProactiveVersion,
  setPluginsVersion,
  setTasksVersion,
  setMatterVersion,
  onComputerTool,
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
  setProactiveVersion: (value: number | ((current: number) => number)) => void;
  setPluginsVersion: (value: number | ((current: number) => number)) => void;
  setTasksVersion: (value: number | ((current: number) => number)) => void;
  setMatterVersion: (value: number | ((current: number) => number)) => void;
  /** Bot 调用 computer_* 工具时触发（带 botId），供前端决定是否自动弹出远程桌面 */
  onComputerTool?: (botId: string) => void;
}) {
  const [snapshot, setSnapshot] = useState<ConversationSnapshot | null>(null);
  const [activeTurns, setActiveTurns] = useState<TurnView[]>([]);
  const snapshotRef = useRef<ConversationSnapshot | null>(null);
  snapshotRef.current = snapshot;
  const [sending, setSendingState] = useState(false);
  const sendingCountRef = useRef(0);
  /** 多次并发发送时只在最后一个收尾后放开发送状态 */
  const setSending = useCallback((value: boolean) => {
    sendingCountRef.current = Math.max(0, sendingCountRef.current + (value ? 1 : -1));
    setSendingState(sendingCountRef.current > 0);
  }, []);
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
  // 切换 Bot 的首帧里 React 状态还留着上一个 Bot 的快照：按 botId 过滤，
  // 并优先展示内存缓存中该 Bot 的会话，旧对话与新 Bot 标题不会同时出现。
  const snapshotMatchesBot = snapshot?.conversation.botId === botId;
  const cachedConversation = snapshotMatchesBot ? null : readConversationCache(botId);
  const visibleSnapshot = snapshotMatchesBot
    ? snapshot
    : (cachedConversation?.snapshot ?? null);
  const visibleActiveTurns = snapshotMatchesBot
    ? activeTurns
    : (cachedConversation?.activeTurns ?? EMPTY_TURNS);

  /** 兼容旧调用：只取仍在运行的任务；终态 Turn 等快照移出，不能继续锁住输入框 */
  const runningTurns = visibleActiveTurns.filter((turn) => turn.status === "running");
  const active =
    [...runningTurns].reverse().find((turn) => !turn.queued) ?? runningTurns[0] ?? null;
  const approval = approvalQueue[0] ?? null;
  /** 仅本地隐藏弹窗，不拒绝审批；持久化忽略状态，刷新后不再反复弹窗，仍可在“今天”处理。 */
  const dismissApproval = useCallback((id: string) => {
    markApprovalDismissed(id);
    setApprovalQueue((current) => current.filter((item) => item.id !== id));
  }, []);
  const [approvalBusy, setApprovalBusy] = useState(false);
  const [connection, setConnection] = useState<
    "connecting" | "open" | "degraded" | "reconnecting"
  >("connecting");
  const pendingRef = useRef<PendingSend | null>(null);
  const lastSeqRef = useRef(0);
  const epochRef = useRef("");
  /** 用 ref 保存回调，避免回调身份变化触发 SSE 重连 */
  const onComputerToolRef = useRef(onComputerTool);
  onComputerToolRef.current = onComputerTool;
  /** 逐字事件按帧合并，避免每个 delta 都重解析 Markdown 造成闪烁 */
  const runBatchRef = useRef<{ text: Map<string, string>; thinking: Map<string, string> }>({
    text: new Map(),
    thinking: new Map(),
  });
  const runFlushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mobileClientRef = useRef<boolean | null>(null);
  const runFlushDelay = useCallback((): number => {
    if (mobileClientRef.current === null) mobileClientRef.current = isMobileClient();
    return mobileClientRef.current ? MOBILE_RUN_FLUSH_MS : RUN_FLUSH_MS;
  }, []);
  const resyncRef = useRef<(() => Promise<void>) | null>(null);
  /** 远程客户端模式没有本机 Host 的 Electron 主进程通知，改由页面事件触发最小通知桥。 */
  const lastRemoteInboxIdRef = useRef("");
  const notifiedRemoteApprovalsRef = useRef<Set<string>>(new Set());

  // 当前 Bot 的最新快照/活动任务写入内存缓存，切回时首帧直接展示
  useEffect(() => {
    if (!snapshot || snapshot.conversation.botId !== botId) return;
    writeConversationCache(botId, snapshot, activeTurns);
  }, [snapshot, activeTurns, botId]);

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

  const applySnapshot = useCallback((snap: ConversationSnapshot, targetBotId = botIdRef.current) => {
    // 迟到的旧请求不能覆盖当前 Bot；序号也必须按 Bot 归属，否则 SSE 会从错误的 after 续传
    if (targetBotId !== botIdRef.current) return;
    // 旧快照不能回退实时状态；epoch 变化说明 Bot 上下文重建，允许覆盖。
    if (snap.epoch === epochRef.current && snap.lastSeq < lastSeqRef.current) return;
    const previous =
      snapshotRef.current?.conversation.botId === targetBotId
        ? snapshotRef.current
        : readConversationCache(targetBotId)?.snapshot;
    const merged = reconcileConversationSnapshot(previous, snap);
    snapshotRef.current = merged;
    setSnapshot(merged);
    // 回合刚结束时服务端会把 Turn 从 activeTurns 移到 turns；
    // 先让快照落地再移除本地任务块，避免中间出现一帧空白。
    setActiveTurns((current) => {
      const finished = new Set(snap.turns.map((turn) => turn.id));
      return (snap.activeTurns ?? (snap.activeTurn ? [snap.activeTurn] : [])).map((turn) =>
        current.find((entry) => entry.id === turn.id && entry.queued)?.userMessages
          ? {
              ...turn,
              userMessages: current.find((entry) => entry.id === turn.id)!.userMessages,
            }
          : turn,
      )
        .filter((turn) => !finished.has(turn.id))
        // 尚未被服务端受理的本地 pending 块不能被快照抹掉（全局准入/远端同步调用期间）。
        .concat(
          current
            .filter((turn) => turn.id.startsWith("pending-") && !finished.has(turn.id))
            .filter((turn) => !(snap.activeTurns ?? []).some((serverTurn) => serverTurn.id === turn.id)),
        );
    });
    if (!(snap.activeTurns ?? []).some((turn) => turn.status === "running")) setStopping(false);
    lastSeqRef.current = snap.lastSeq;
    epochRef.current = snap.epoch;
  }, []);

  const runSnapshotRefresh = useCallback(async () => {
    const targetBotId = botId;
    try {
      const snap = await fetchConversationSnapshot(targetBotId);
      applySnapshot(snap, targetBotId);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        setAuthRequired(true);
      } else {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    }
  }, [applySnapshot, botId]);

  /**
   * 一次 Turn 结束会同时触发 turn.end 与 bot.changed，原本会并发拉两份完整快照；
   * 这里合并 250ms 内的多次请求。合并的是触发时机，请求本身仍读最新状态，不会读到旧数据。
   */
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshWaitersRef = useRef<Array<() => void>>([]);
  const refreshSnapshot = useCallback((): Promise<void> => {
    return new Promise<void>((resolve) => {
      refreshWaitersRef.current.push(resolve);
      if (refreshTimerRef.current !== null) return;
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        void runSnapshotRefresh().finally(() => {
          for (const done of refreshWaitersRef.current.splice(0)) done();
        });
      }, 250);
    });
  }, [runSnapshotRefresh]);

  useEffect(
    () => () => {
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
      for (const done of refreshWaitersRef.current.splice(0)) done();
    },
    [],
  );

  const loadInitial = useCallback(async () => {
    setError(null);
    try {
      const [nextMeta, nextBots] = await Promise.all([api.meta(), api.bots()]);
      setMeta(nextMeta);
      setBots(nextBots);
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
  }, [setBots]);

  useEffect(() => {
    void loadInitial();
  }, [loadInitial]);

  /** 手动重连 / 恢复：补齐 meta 与 Bot 列表后再拉当前会话并重连事件流 */
  const reload = useCallback(async () => {
    await loadInitial();
    await resyncRef.current?.();
  }, [loadInitial]);

  useEffect(() => {
    const onOnline = (): void => {
      setError(null);
      void reload();
    };
    const onOffline = (): void => setError("网络已断开，恢复后会自动重连");
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, [reload]);

  useEffect(() => {
    if (!botId || authRequired) return;
    let cancelled = false;
    let stop: (() => void) | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let lastEventAt = Date.now();
    // SSE 是否成功连过；移动网络/第三方浏览器可能始终连不上，用 HTTP 兜底显示在线
    let sseOpen = false;
    let httpOk = false;
    const markDegraded = (): void => {
      if (!cancelled && httpOk && !sseOpen) setConnection("degraded");
    };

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
      // 连接曾打开但刚刚断开：必须复位，否则 degraded 状态永远无法维持。
      sseOpen = false;
      setConnection(httpOk ? "degraded" : "reconnecting");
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
          sseOpen = true;
          setConnection("open");
          lastEventAt = Date.now();
          // 断线期间可能漏掉 bot.changed：重连后主动对账，避免侧栏一直停在“处理中”。
          refreshBotsSoon();
          emitRoomHostEvent({ type: "room.timeline", roomId: "__resync__", action: "refresh" });
        },
        onEvent: (event) => {
          lastEventAt = Date.now();
          if (!cancelled) handleEvent(event);
        },
        onHostEvent: (event) => {
          if (cancelled) return;
          // 群聊事件交给房间模块处理；群聊审批不能进入当前私聊的审批队列/弹窗。
          if (
            event.type === "room.changed" ||
            event.type === "room.timeline" ||
            event.type === "room.turn.delta" ||
            event.type === "room.approval"
          ) {
            emitRoomHostEvent(event);
            return;
          }
          if ((event.type === "approval.requested" || event.type === "approval.resolved") && event.roomId) {
            emitRoomHostEvent(event);
            return;
          }
          if (event.type === "bot.changed") {
            refreshBotsSoon();
            if (event.id === botId && event.action === "turn.ended") {
              void refreshSnapshot();
            }
          } else if (event.type === "matter.changed" || event.type === "action.changed") {
            refreshBotsSoon();
            setMatterVersion((value) => value + 1);
          } else if (event.type === "bot.proposal.changed" || event.type === "profile.changed") {
            refreshBotsSoon();
            setMatterVersion((value) => value + 1);
          } else if (event.type === "inbox.changed") {
            refreshBotsSoon();
            setProactiveVersion((value) => value + 1);
            setMatterVersion((value) => value + 1);
            if (desktopBridge()?.mode === "remote" && event.action === "appended") {
              void (async () => {
                try {
                  const view = await api.inbox();
                  const entry = view.entries.find((item) => !item.read);
                  if (!entry || entry.id === lastRemoteInboxIdRef.current) return;
                  lastRemoteInboxIdRef.current = entry.id;
                  void showWebNotification(
                    entry.title || "有新的回复",
                    entry.detail || entry.title || "HL Agents",
                  );
                } catch {
                  // 通知读取失败不影响会话
                }
              })();
            }
          } else if (event.type === "proactive.changed") {
            setProactiveVersion((value) => value + 1);
            setMatterVersion((value) => value + 1);
          } else if (event.type === "proactive.notification") {
            void showWebNotification(
              event.title,
              event.message,
              event.botId ? "/?bot=" + encodeURIComponent(event.botId) : "/",
            );
          } else if (event.type === "vault.changed") {
            setVaultVersion((value) => value + 1);
            setMatterVersion((value) => value + 1);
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
          } else if (event.type === "plugin.changed") {
            setPluginsVersion((value) => value + 1);
            refreshBotsSoon(); // 插件工具集变化会影响 Bot 能力，与 mcp.changed 处理一致
          } else if (event.type === "task.changed") {
            setTasksVersion((value) => value + 1);
            refreshBotsSoon(); // 任务态变化更新侧栏与任务中心
          } else if (event.type === "proposal.changed") {
            setMatterVersion((value) => value + 1);
          } else if (event.type === "approval.requested") {
            setMatterVersion((value) => value + 1);
            if (desktopBridge()?.mode === "remote" && !notifiedRemoteApprovalsRef.current.has(event.id)) {
              notifiedRemoteApprovalsRef.current.add(event.id);
              void showWebNotification(
                "需要确认的操作",
                event.title ||
                  approvalDetailText(event.context ?? event.input) ||
                  "Bot 请求确认",
              );
            }
            setApprovalQueue((current) =>
              current.some((entry) => entry.id === event.id) || loadDismissedApprovalIds().has(event.id)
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
            notifiedRemoteApprovalsRef.current.delete(event.id);
            forgetDismissedApproval(event.id);
            setMatterVersion((value) => value + 1);
            setApprovalQueue((current) => current.filter((entry) => entry.id !== event.id));
          } else if (event.type === "connector.notify") {
            const isWindows = /Windows/i.test(navigator.userAgent);
            if (isWindows) void showWebNotification(event.title, event.message);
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
        const snap = await fetchConversationSnapshot(botId);
        if (cancelled) return;
        httpOk = true;
        // 显式传入目标 Bot：botIdRef 可能还没在本轮 effect 中同步到新 Bot
        applySnapshot(snap, botId);
        // 审批是瞬时事件：重连/刷新后主动补齐待处理项，避免漏事件导致永久卡住。
        void api.pendingApprovals().then(({ approvals }) => {
          if (cancelled) return;
          const dismissed = loadDismissedApprovalIds();
          setApprovalQueue((current) => {
            const seen = new Set(current.map((item) => item.id));
            return [...current, ...approvals.filter((item) => !seen.has(item.id) && !dismissed.has(item.id))];
          });
        }).catch(() => undefined);
        refreshBotsSoon();
        // HTTP 已确认可用：即便 SSE 连不上也显示在线，靠轮询维持基本刷新
        markDegraded();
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
        flushRunBatch();
        if (epochRef.current && event.epoch !== epochRef.current) {
          void resync();
          return;
        }
        epochRef.current = event.epoch;
        // conversation 是状态同步，不是可消费事件：不能把游标推到 lastSeq，
        // 否则订阅时回放的 ring 事件（seq <= lastSeq）会被全部当成旧事件丢弃。
        if (event.oldestSeq !== undefined && lastSeqRef.current < event.oldestSeq - 1) {
          // 回放窗口已截断，全量补齐，避免静默丢掉已完成的 Turn。
          void resync();
          return;
        }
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
        setActiveTurns((current) => {
          const merged = (event.activeTurns ?? (event.activeTurn ? [event.activeTurn] : [])).map(
            (turn) => {
              const local = current.find((entry) => entry.id === turn.id);
              return local?.userMessages?.length
                ? { ...turn, userMessages: local.userMessages }
                : turn;
            },
          );
          // 设置变更、委托回填等广播可能不带 activeTurns，不能因此清掉本地排队任务块
          if (event.activeTurns !== undefined) return merged;
          const ids = new Set(merged.map((turn) => turn.id));
          return [...merged, ...current.filter((turn) => turn.queued && !ids.has(turn.id))];
        });
        if (event.activeTurns?.length || event.activeTurn) {
          pendingRef.current = null;
          setSending(false);
        }
        return;
      }

      if (event.type === "turn.start") {
        if (event.seq <= lastSeqRef.current) return;
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        pendingRef.current = null;
        setSending(false);
        // 静默 Turn（如开启静默运行的定时任务）不在对话窗口创建任务块，
        // 结果只写入运行记录；仍正常推进 seq，避免后续事件被当成过期丢弃。
        if (event.silent) return;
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
            ...(event.channel ? { channel: event.channel } : {}),
            ...(event.voiceCallId ? { voiceCallId: event.voiceCallId } : {}),
            tools: [],
          };
          setActiveTurns((current) =>
            current.filter((turn) => turn.clientTurnId !== event.clientTurnId),
          );
          setSnapshot((current) => {
            if (!current) return current;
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
            ...(event.displayInput ? { displayInput: event.displayInput } : {}),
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
          // 用服务端 turnId 替换本地 pending 占位，保持任务块在原位置。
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
            }, runFlushDelay());
          }
          return;
        }
        // 工具事件必须按事件顺序落地，先把尚未刷出的文字合并进去。
        flushRunBatch();
        // Bot 开始电脑操作时通知外层（是否弹出远程桌面由 per-bot 配置决定）。
        if (
          event.event.type === "tool_call" &&
          event.event.call.name.startsWith("computer_")
        ) {
          onComputerToolRef.current?.(botId);
        }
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
          if (turn.userMessages?.some((message) => message.id === event.message.id)) {
            return turn;
          }
          return {
            ...turn,
            userMessages: [...(turn.userMessages ?? []), event.message],
          };
        };
        setActiveTurns((current) => current.map(applySteer));
        setSnapshot((current) =>
          current ? { ...current, turns: current.turns.map(applySteer) } : current,
        );
        return;
      }

      if (event.type === "turn.replaced") {
        if (event.seq <= lastSeqRef.current) return;
        lastSeqRef.current = Math.max(lastSeqRef.current, event.seq);
        setActiveTurns((current) => current.filter((turn) => turn.id !== event.turnId));
        setSnapshot((current) => {
          if (!current) return current;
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
        // 先落成终态留在原位，等快照把 Turn 移进 turns 时再一起撤掉，避免闪一下空白。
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
    // iOS 从 bfcache 恢复 / 网络切换后，SSE 可能已断但没触发 visibilitychange
    const onPageShow = (event: PageTransitionEvent): void => {
      if (!event.persisted && document.visibilityState !== "visible") return;
      lastEventAt = Date.now();
      void resync();
    };
    const onOnline = (): void => {
      if (document.visibilityState !== "visible") return;
      lastEventAt = Date.now();
      void resync();
    };
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("online", onOnline);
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
    setPinned(true);
    // 上一个 Bot 尚未刷出的流式增量不能带到新 Bot；切换后重新建立事件流。
    runBatchRef.current = { text: new Map(), thinking: new Map() };
    const cached = readConversationCache(botId);
    if (cached) {
      // 先用缓存立即呈现，再由 resync 拉最新快照对齐；SSE 从缓存游标续传。
      setSnapshot(cached.snapshot);
      setActiveTurns(cached.activeTurns);
      lastSeqRef.current = cached.snapshot.lastSeq;
      epochRef.current = cached.snapshot.epoch;
    } else {
      setSnapshot(null);
      setActiveTurns([]);
      // 各 Bot 的 lastSeq 独立编号（epoch 却由宿主共享），切换 Bot 必须清空游标，
      // 否则 applySnapshot 会把新 Bot 较小的 lastSeq 误判为旧快照丢弃，界面永远空白。
      lastSeqRef.current = 0;
      epochRef.current = "";
    }
    resyncRef.current = resync;
    void resync();

    return () => {
      cancelled = true;
      if (resyncRef.current === resync) resyncRef.current = null;
      if (runFlushTimerRef.current !== null) {
        clearTimeout(runFlushTimerRef.current);
        runFlushTimerRef.current = null;
      }
      stop?.();
      if (retryTimer) clearTimeout(retryTimer);
      if (botsRefreshTimer) clearTimeout(botsRefreshTimer);
      window.clearInterval(watchdog);
      window.clearInterval(botsHeartbeat);
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("pageshow", onPageShow);
      window.removeEventListener("online", onOnline);
    };
  }, [botId, authRequired, applySnapshot, refreshSnapshot, flushRunBatch, runFlushDelay]);


  const refreshBots = useCallback(async () => {
    try {
      setBots(await api.bots());
    } catch {
      // 刷新失败静默，下次事件再试
    }
  }, []);


  return {
    snapshot: visibleSnapshot,
    active,
    activeTurns: visibleActiveTurns,
    setActiveTurns,
    sending,
    setSending,
    stopping,
    setStopping,
    approvalQueue,
    dismissApproval,
    setApprovalQueue,
    approval,
    approvalBusy,
    setApprovalBusy,
    connection,
    pendingRef,
    applySnapshot,
    refreshSnapshot,
    loadInitial: reload,
    refreshBots,
  };
}