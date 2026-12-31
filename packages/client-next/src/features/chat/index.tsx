import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  Clock,
  FolderOpen,
  Globe,
  History,
  MessageCircle,
  Mic,
  Monitor,
  MoreHorizontal,
  PanelRight,
  RotateCcw,
  Search,
  Terminal,
} from "lucide-react";
import { useNavigate, useSearchParams } from "react-router-dom";
import type { AttachmentView, BotSummary, SearchHit, VoiceSettingsView } from "@hl/contracts";
import { api, useActiveBot } from "../../core/index.ts";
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
import {
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  toast,
} from "../../ui/overlays/index.ts";
import {
  ApprovalCard,
  botStatusDotClass,
  botStatusText,
} from "./components.tsx";
import { BackgroundTasksPanel } from "./background-tasks.tsx";
import { ChatComposer } from "./composer.tsx";
import type { ArtifactRef } from "./content/artifacts.ts";
import { errorMessage, isDelegationShadowTurn, isSystemInputTurn } from "./helpers.ts";
import { TurnItem } from "./turn.tsx";
import { useChatComposer } from "./use-chat-composer.ts";
import { VoiceCallOverlay } from "../voice/index.ts";
import { SidePanelHost, SidePanelProvider, useSidePanel } from "../panels/index.tsx";
import { useChatSession } from "./use-chat-session.ts";

const SearchDialog = lazy(() =>
  import("./dialogs/search-dialog.tsx").then((module) => ({ default: module.SearchDialog })),
);
const HistoryDialog = lazy(() =>
  import("./dialogs/history-dialog.tsx").then((module) => ({ default: module.HistoryDialog })),
);
const CheckpointDialog = lazy(() =>
  import("./dialogs/checkpoint-dialog.tsx").then((module) => ({ default: module.CheckpointDialog })),
);
const MatterDetailModal = lazy(() =>
  import("../today/MatterDetailModal.tsx").then((module) => ({
    default: module.MatterDetailModal,
  })),
);

function ChatSession({
  bot,
  bots,
  deepLinkNonce,
}: {
  bot: BotSummary;
  bots: BotSummary[];
  deepLinkNonce: number;
}) {
  const {
    snapshot,
    turns: historyTurns,
    activeTurns,
    loading,
    error,
    retry,
    refresh,
    connection,
    sending,
    stopping,
    resetting,
    approvals,
    send,
    replay,
    stop,
    reset,
    resolveApproval,
  } = useChatSession(bot.id);

  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const dockRef = useRef<HTMLDivElement | null>(null);
  const stickRef = useRef(true);
  const handledDeepLinkRef = useRef("");

  const handleSend = useCallback(
    async (text: string, attachments: AttachmentView[]) => {
      stickRef.current = true;
      return send(text, attachments);
    },
    [send],
  );
  const composer = useChatComposer({ botId: bot.id, onSend: handleSend });

  const [resetOpen, setResetOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyFocusId, setHistoryFocusId] = useState<string | null>(null);
  const [checkpointOpen, setCheckpointOpen] = useState(false);
  const [matterOpenId, setMatterOpenId] = useState<string | null>(null);
  const [voiceOpen, setVoiceOpen] = useState(false);
  const [voiceSettings, setVoiceSettings] = useState<VoiceSettingsView | null>(null);
  const sidePanel = useSidePanel();
  const openVoice = useCallback(async () => {
    try {
      const settings = await api.settings();
      setVoiceSettings(settings.voice ?? null);
      setVoiceOpen(true);
    } catch (caught) {
      toast.error(errorMessage(caught));
    }
  }, []);

  const turns = useMemo(() => {
    const activeIds = new Set(activeTurns.map((turn) => turn.id));
    // 后台定时任务、旧版通知与委派回填影子回合不再出现在主对话里：
    // 主对话只展示当前 Bot 自己的回复（委派结果由主助理或事项汇总统一给出）。
    const visible = (turn: (typeof historyTurns)[number]): boolean =>
      !turn.internal &&
      !turn.silent &&
      turn.kind !== "notice" &&
      turn.kind !== "scheduled" &&
      !isDelegationShadowTurn(turn);
    const history = historyTurns.filter((turn) => visible(turn) && !activeIds.has(turn.id));
    const active = activeTurns.filter((turn) => visible(turn));
    return [...history, ...active];
  }, [historyTurns, activeTurns]);
  const botNameById = useMemo(() => new Map(bots.map((item) => [item.id, item.name])), [bots]);

  const hasContent = turns.length > 0;

  // 用户停留在底部时自动跟随新消息/流式增量；上滚查看历史时不打扰。
  // 必须在绘制前贴底（layout effect）：否则每次流式增量都会先画出旧滚动位置再跳到底，形成持续晃动。
  useLayoutEffect(() => {
    if (!stickRef.current) return;
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
  }, [turns, approvals.length]);

  // 内容增长/收起、输入框增高或手机键盘弹起时保持贴底；用 rAF 合并多次回调，避免与 ResizeObserver 互相触发的抖动。
  useEffect(() => {
    if (loading || error) return;
    let raf = 0;
    const stickToBottom = (): void => {
      if (!stickRef.current || raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        if (!stickRef.current) return;
        const el = scrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
      });
    };
    const observer =
      typeof ResizeObserver !== "undefined" ? new ResizeObserver(stickToBottom) : null;
    if (contentRef.current) observer?.observe(contentRef.current);
    if (dockRef.current) observer?.observe(dockRef.current);
    const viewport = typeof window !== "undefined" ? window.visualViewport : null;
    viewport?.addEventListener("resize", stickToBottom);
    return () => {
      if (raf) window.cancelAnimationFrame(raf);
      observer?.disconnect();
      viewport?.removeEventListener("resize", stickToBottom);
    };
  }, [loading, error, hasContent]);

  // 通知深链：定位到指定的回合并短暂高亮（支持 ?turn=<id> 与 SW postMessage 再次触发）。
  const deepLinkTurnId = searchParams.get("turn")?.trim() ?? "";
  useEffect(() => {
    if (!deepLinkTurnId) return;
    const key = `${deepLinkTurnId}:${deepLinkNonce}`;
    if (handledDeepLinkRef.current === key) return;
    const element = document.getElementById(`turn-${deepLinkTurnId}`);
    if (!element) return;
    handledDeepLinkRef.current = key;
    stickRef.current = false;
    element.scrollIntoView({ block: "center" });
    element.classList.add("deep-link-highlight");
    window.setTimeout(() => element.classList.remove("deep-link-highlight"), 2600);
  }, [deepLinkTurnId, deepLinkNonce, turns]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }, []);

  const activeRunning = activeTurns.some(
    (turn) => turn.status === "running" && !turn.id.startsWith("pending-"),
  );
  const canReplay = !activeRunning && !sending && !loading;
  const handleEdit = useCallback(
    (turn: Parameters<typeof replay>[0], input: string) => {
      stickRef.current = true;
      void replay(turn, input);
    },
    [replay],
  );
  const handleRegenerate = useCallback(
    (turn: Parameters<typeof replay>[0]) => {
      stickRef.current = true;
      void replay(turn);
    },
    [replay],
  );
  const setDraft = composer.setDraft;
  const handleQuote = useCallback(
    (text: string) => {
      const quoted = text
        .split("\n")
        .map((line) => "> " + line)
        .join("\n");
      setDraft((current) => (current ? current + "\n" + quoted + "\n" : quoted + "\n"));
    },
    [setDraft],
  );
  const artifactFiles = useMemo(
    () =>
      turns.flatMap((turn) =>
        (turn.files ?? []).map((file) => ({
          path: file.path,
          name: file.name,
          size: file.size,
          url: file.url,
        })),
      ),
    [turns],
  );
  const handleOpenArtifact = useCallback(
    (file: ArtifactRef) => {
      const files = [
        { path: file.path, name: file.name, size: file.size, url: file.url },
        ...artifactFiles.filter((item) => item.path !== file.path),
      ];
      sidePanel.open("artifact", { path: file.path, name: file.name, url: file.url, files });
    },
    [artifactFiles, sidePanel],
  );

  const handleSearchHit = useCallback(
    (hit: SearchHit) => {
      if (hit.kind === "conversation") {
        if (hit.botId && hit.botId !== bot.id) {
          setSearchParams({ bot: hit.botId });
          toast.info("已切换到对应 Bot，可从会话记录继续查看");
          return;
        }
        setHistoryFocusId(hit.id);
        setHistoryOpen(true);
        return;
      }
      if (hit.kind === "bot" && hit.botId && hit.botId !== bot.id) {
        setSearchParams({ bot: hit.botId });
        return;
      }
      toast.info(`「${hit.title || "该结果"}」不在当前对话页中`);
    },
    [bot.id, setSearchParams],
  );

  const status = botStatusText(bot);

  return (
    <>
      <SidePanelHost botId={bot.id}>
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
                <IconButton
                  label="搜索"
                  tooltip="搜索（Ctrl/⌘ K）"
                  className="hidden md:inline-flex"
                  onClick={() => setSearchOpen(true)}
                >
                  <Search size={15} />
                </IconButton>
                <IconButton
                  label="会话记录"
                  tooltip="会话记录"
                  className="hidden md:inline-flex"
                  onClick={() => {
                    setHistoryFocusId(null);
                    setHistoryOpen(true);
                  }}
                >
                  <History size={15} />
                </IconButton>
                <IconButton
                  label="语音通话"
                  tooltip="语音通话"
                  className="hidden md:inline-flex"
                  onClick={() => void openVoice()}
                >
                  <Mic size={15} />
                </IconButton>
                <IconButton
                  label="侧边面板"
                  tooltip="右侧边栏（文件 / 终端 / 浏览器 / 产物 / 远程桌面）"
                  className="hidden md:inline-flex"
                  aria-pressed={sidePanel.isOpen}
                  onClick={() =>
                    sidePanel.isOpen ? sidePanel.close() : sidePanel.open("workspace")
                  }
                >
                  <PanelRight size={15} />
                </IconButton>
              </>
            }
            menu={
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <IconButton label="更多操作" tooltip="更多操作">
                    <MoreHorizontal size={16} />
                  </IconButton>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuItem className="md:hidden" onSelect={() => setSearchOpen(true)}>
                    <Search size={13} />
                    搜索
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="md:hidden"
                    onSelect={() => {
                      setHistoryFocusId(null);
                      setHistoryOpen(true);
                    }}
                  >
                    <History size={13} />
                    会话记录
                  </DropdownMenuItem>
                  <DropdownMenuItem className="md:hidden" onSelect={() => void openVoice()}>
                    <Mic size={13} />
                    语音通话
                  </DropdownMenuItem>
                  <DropdownMenuSeparator className="md:hidden" />
                  <DropdownMenuItem onSelect={() => sidePanel.open("workspace")}>
                    <FolderOpen size={13} />
                    工作区
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => sidePanel.open("terminal")}>
                    <Terminal size={13} />
                    终端
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => sidePanel.open("browser")}>
                    <Globe size={13} />
                    浏览器
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => sidePanel.open("remote-desktop")}>
                    <Monitor size={13} />
                    远程桌面
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={() => sidePanel.open("artifact")}>
                    <PanelRight size={13} />
                    产物
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => setCheckpointOpen(true)}>
                    <Clock size={13} />
                    检查点
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem destructive onSelect={() => setResetOpen(true)}>
                    <RotateCcw size={13} />
                    重置对话
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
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
                data-page-scroll
                onScroll={handleScroll}
                className="chat-scroll thin-scroll min-h-0 flex-1 overflow-y-auto"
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
                  <div
                    ref={contentRef}
                    className="mx-auto flex w-full max-w-[1200px] flex-col gap-6 px-2.5 py-3 sm:px-4"
                  >
                    {turns.map((turn) => {
                      const systemInput = isSystemInputTurn(turn);
                      return (
                        <TurnItem
                          key={turn.id}
                          turn={turn}
                          botName={bot.name}
                          botId={bot.id}
                          sourceBotName={
                            turn.forwardedBy ? botNameById.get(turn.forwardedBy) : undefined
                          }
                          onEdit={canReplay && !systemInput ? handleEdit : undefined}
                          onRegenerate={canReplay && !systemInput ? handleRegenerate : undefined}
                          onQuote={handleQuote}
                          onOpenArtifact={handleOpenArtifact}
                          onOpenMatter={setMatterOpenId}
                        />
                      );
                    })}
                  </div>
                )}
              </div>
              <div
                ref={dockRef}
                className="composer-dock shrink-0 border-t border-[var(--hairline)] bg-[var(--canvas)]/95 px-2.5 pb-[max(8px,env(safe-area-inset-bottom))] pt-2 backdrop-blur sm:px-4 sm:pb-[max(12px,env(safe-area-inset-bottom))] sm:pt-3"
              >
                <div className="mx-auto w-full max-w-[1200px] space-y-2.5">
                  <BackgroundTasksPanel botId={bot.id} />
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
                      botId={bot.id}
                      botName={bot.name}
                      botModel={bot.model}
                      bots={bots}
                      contextUsage={snapshot?.contextUsage}
                      composer={composer}
                      sending={sending}
                      running={activeRunning}
                      stopping={stopping}
                      onStop={() => void stop()}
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
      </SidePanelHost>

      {searchOpen ? (
        <Suspense fallback={null}>
          <SearchDialog
            open
            activeBotId={bot.id}
            onClose={() => setSearchOpen(false)}
            onSelect={handleSearchHit}
          />
        </Suspense>
      ) : null}
      {historyOpen ? (
        <Suspense fallback={null}>
          <HistoryDialog
            open
            botId={bot.id}
            botName={bot.name}
            focusTurnId={historyFocusId}
            onClose={() => {
              setHistoryOpen(false);
              setHistoryFocusId(null);
            }}
          />
        </Suspense>
      ) : null}
      {checkpointOpen ? (
        <Suspense fallback={null}>
          <CheckpointDialog
            open
            botId={bot.id}
            onClose={() => setCheckpointOpen(false)}
            onRestored={() => {
              setCheckpointOpen(false);
              void refresh();
            }}
          />
        </Suspense>
      ) : null}
      {matterOpenId ? (
        <Suspense fallback={null}>
          <MatterDetailModal
            matterId={matterOpenId}
            bots={bots}
            onClose={() => setMatterOpenId(null)}
          />
        </Suspense>
      ) : null}
      {voiceOpen ? (
        <VoiceCallOverlay
          botId={bot.id}
          botName={bot.name}
          settings={voiceSettings}
          onClose={() => setVoiceOpen(false)}
          onOpenVoiceSettings={() => {
            setVoiceOpen(false);
            void navigate("/settings");
          }}
        />
      ) : null}
    </>
  );
}

export function ChatPage() {
  const navigate = useNavigate();
  const [deepLinkNonce, setDeepLinkNonce] = useState(0);
  const { bots, activeBot, botsQuery } = useActiveBot();

  // Service Worker 通知点击：已打开的页面直接路由，不整页刷新。
  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;
    const onMessage = (event: MessageEvent): void => {
      const data = event.data as { type?: unknown; url?: unknown } | null;
      if (!data || data.type !== "hl:navigate" || typeof data.url !== "string") return;
      let url: URL;
      try {
        url = new URL(data.url, window.location.origin);
      } catch {
        return;
      }
      if (url.origin !== window.location.origin) return;
      const dm = url.searchParams.get("dm")?.trim();
      if (dm) {
        void navigate(`/connections?dm=${encodeURIComponent(dm)}`);
        return;
      }
      const next = new URLSearchParams();
      const targetBot = url.searchParams.get("bot")?.trim();
      const targetTurn = url.searchParams.get("turn")?.trim();
      if (targetBot) next.set("bot", targetBot);
      if (targetTurn) next.set("turn", targetTurn);
      setDeepLinkNonce(Date.now());
      void navigate("/chats" + (next.toString() ? `?${next.toString()}` : ""));
    };
    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onMessage);
  }, [navigate]);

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
          action={
            <Button variant="primary" size="sm" onClick={() => navigate("/agents")}>
              前往助理团队
            </Button>
          }
        />
      </PageLayout>
    );
  }

  return (
    <SidePanelProvider key={activeBot.id} botId={activeBot.id}>
      <ChatSession key={activeBot.id} bot={activeBot} bots={bots} deepLinkNonce={deepLinkNonce} />
    </SidePanelProvider>
  );
}

