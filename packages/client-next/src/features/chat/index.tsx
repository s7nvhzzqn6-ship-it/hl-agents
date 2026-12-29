import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { MessageCircle, RotateCcw, Square } from "lucide-react";
import { useSearchParams } from "react-router-dom";
import type { BotSummary } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Avatar,
  Badge,
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  LoadingState,
} from "../../ui/kit/index.ts";
import { ConfirmDialog } from "../../ui/overlays/index.ts";
import {
  ApprovalCard,
  ChatComposer,
  TurnItem,
  botStatusDotClass,
  botStatusText,
} from "./components.tsx";
import { errorMessage } from "./helpers.ts";
import { useChatSession } from "./use-chat-session.ts";

function ChatSession({ bot }: { bot: BotSummary }) {
  const {
    snapshot,
    turns: historyTurns,
    activeTurns,
    loading,
    error,
    retry,
    connection,
    sending,
    stopping,
    resetting,
    approvals,
    send,
    stop,
    reset,
    resolveApproval,
  } = useChatSession(bot.id);

  const [draft, setDraft] = useState("");
  const [resetOpen, setResetOpen] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);

  const turns = useMemo(() => {
    const activeIds = new Set(activeTurns.map((turn) => turn.id));
    const history = historyTurns.filter(
      (turn) => !turn.internal && !turn.silent && !activeIds.has(turn.id),
    );
    const active = activeTurns.filter((turn) => !turn.internal && !turn.silent);
    return [...history, ...active];
  }, [historyTurns, activeTurns]);

  // 用户停留在底部时自动跟随新消息/流式增量；上滚查看历史时不打扰。
  useEffect(() => {
    if (!stickRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [turns, approvals.length]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }, []);

  const handleSend = useCallback(
    async (text: string) => {
      stickRef.current = true;
      setDraft("");
      const ok = await send(text);
      if (!ok) {
        setDraft((current) => current || text);
      }
    },
    [send],
  );

  const activeRunning = activeTurns.some(
    (turn) => turn.status === "running" && !turn.id.startsWith("pending-"),
  );
  const status = botStatusText(bot);

  return (
    <PageLayout
      variant="chat"
      header={
        <PageHeader
          leading={<Avatar name={bot.name} seed={bot.id} size={26} square />}
          title={bot.name}
          badges={
            connection !== "open" ? (
              <Badge tone={connection === "reconnecting" ? "warning" : "neutral"}>
                {connection === "connecting" ? "连接中" : "重连中"}
              </Badge>
            ) : undefined
          }
          subtitle={
            <span className="inline-flex min-w-0 max-w-full items-center gap-1.5">
              <span
                className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${botStatusDotClass(bot)}`}
              />
              <span className="truncate">{bot.purpose ? `${bot.purpose} · ${status}` : status}</span>
            </span>
          }
          actions={
            <>
              {activeRunning ? (
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Square size={11} />}
                  loading={stopping}
                  onClick={() => void stop()}
                  aria-label="停止生成"
                  className="px-2 sm:px-2.5"
                >
                  <span className="hidden sm:inline">停止</span>
                </Button>
              ) : null}
              <IconButton
                label="重置对话"
                tooltip="重置对话"
                onClick={() => setResetOpen(true)}
                disabled={resetting || loading}
              >
                <RotateCcw size={15} />
              </IconButton>
            </>
          }
        />
      }
    >
      <div className="flex h-full min-h-0 flex-col">
        {loading ? (
          <LoadingState label={`正在加载 ${bot.name} 的对话…`} className="flex-1" />
        ) : error ? (
          <div className="flex flex-1 items-center justify-center p-6">
            <ErrorState title="加载对话失败" message={error} onRetry={retry} />
          </div>
        ) : (
          <>
            <div
              ref={scrollRef}
              onScroll={handleScroll}
              className="thin-scroll min-h-0 flex-1 overflow-y-auto"
            >
              {turns.length === 0 ? (
                <div className="flex h-full items-center justify-center px-4 py-10">
                  <EmptyState
                    icon={<MessageCircle size={22} />}
                    title={`和 ${bot.name} 开始对话`}
                    description={bot.purpose || "发送消息，开始新的对话。"}
                  />
                </div>
              ) : (
                <div className="mx-auto flex w-full max-w-[820px] flex-col gap-6 px-4 py-5 sm:px-6">
                  {turns.map((turn) => (
                    <TurnItem key={turn.id} turn={turn} botName={bot.name} botId={bot.id} />
                  ))}
                </div>
              )}
            </div>
            <div className="shrink-0 border-t border-[var(--hairline)] bg-[var(--canvas)]/95 px-3 pb-[max(12px,env(safe-area-inset-bottom))] pt-3 backdrop-blur sm:px-6">
              <div className="mx-auto w-full max-w-[820px] space-y-2.5">
                {approvals.length > 0 ? (
                  <div className="thin-scroll max-h-[38dvh] space-y-2 overflow-y-auto sm:max-h-64">
                    {approvals.map((approval) => (
                      <ApprovalCard
                        key={approval.id}
                        approval={approval}
                        onResolve={resolveApproval}
                      />
                    ))}
                  </div>
                ) : null}
                {bot.status === "retired" ? (
                  <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5 text-center text-[12px] text-[var(--text-3)]">
                    该 Bot 已停用，无法继续对话。
                  </div>
                ) : (
                  <ChatComposer
                    botName={bot.name}
                    draft={draft}
                    onDraftChange={setDraft}
                    onSend={handleSend}
                    sending={sending}
                  />
                )}
              </div>
            </div>
          </>
        )}
        <ConfirmDialog
          open={resetOpen}
          onOpenChange={setResetOpen}
          title="重置对话？"
          description={`将清空当前与 ${bot.name} 的对话上下文${
            snapshot?.turns.length ? `（共 ${snapshot.turns.length} 轮）` : ""
          }，历史记录会归档保留。此操作不可撤销。`}
          confirmLabel="重置对话"
          destructive
          busy={resetting}
          onConfirm={async () => {
            await reset();
            setResetOpen(false);
          }}
        />
      </div>
    </PageLayout>
  );
}

export function ChatPage() {
  const [searchParams] = useSearchParams();
  const botsQuery = useQuery({
    queryKey: ["bots"],
    queryFn: () => api.bots(),
    staleTime: 10_000,
    retry: false,
  });
  const bots = botsQuery.data ?? [];
  const requestedBotId = searchParams.get("bot");
  const activeBot = useMemo(() => {
    if (requestedBotId) {
      const requested = bots.find((bot) => bot.id === requestedBotId);
      if (requested) return requested;
    }
    return bots.find((bot) => bot.status === "active") ?? bots[0];
  }, [bots, requestedBotId]);

  if (!activeBot) {
    if (botsQuery.isPending) {
      return (
        <PageLayout header={<PageHeader title="对话" />}>
          <LoadingState label="正在加载 Bot 列表…" />
        </PageLayout>
      );
    }
    if (botsQuery.isError) {
      return (
        <PageLayout header={<PageHeader title="对话" />}>
          <ErrorState
            title="无法加载 Bot 列表"
            message={errorMessage(botsQuery.error)}
            onRetry={() => void botsQuery.refetch()}
          />
        </PageLayout>
      );
    }
    return (
      <PageLayout header={<PageHeader title="对话" />}>
        <EmptyState
          icon={<MessageCircle size={22} />}
          title="还没有可用的 Bot"
          description="请先在「助理团队」创建或启用一个 Bot。"
        />
      </PageLayout>
    );
  }

  return <ChatSession key={activeBot.id} bot={activeBot} />;
}
