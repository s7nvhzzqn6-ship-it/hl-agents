import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { ActionGateMode } from "@hl/contracts";
import { Inbox, Plus, RefreshCw, Shield, UserRound } from "lucide-react";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  Button,
  ErrorState,
  IconButton,
  LoadingState,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "../../ui/kit/index.ts";
import { toast } from "../../ui/overlays/index.ts";
import { CreateMatterModal } from "./CreateMatterModal.tsx";
import { DigestCard } from "./DigestCard.tsx";
import { FollowingTab } from "./FollowingTab.tsx";
import { MatterDetailModal } from "./MatterDetailModal.tsx";
import { NeedsTab } from "./NeedsTab.tsx";
import { NoticesTab } from "./NoticesTab.tsx";
import { ProfileModal } from "./ProfileModal.tsx";
import { SuggestionsTab } from "./SuggestionsTab.tsx";
import { errorMessage, type TodayTabKey } from "./helpers.ts";
import { useTodayQueries } from "./hooks.ts";

export function TodayPage() {
  const {
    today: todayQuery,
    gate: gateQuery,
    actionRequests: requestsQuery,
    botProposals: proposalsQuery,
    matters: mattersQuery,
    bots: botsQuery,
    queryClient,
    refresh,
  } = useTodayQueries();

  const [tab, setTab] = useState<TodayTabKey>("needs");
  const [openMatterId, setOpenMatterId] = useState<string | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const initialTabChosen = useRef(false);

  const view = todayQuery.data;
  const bots = botsQuery.data ?? [];

  useEffect(() => {
    if (!view || initialTabChosen.current) return;
    initialTabChosen.current = true;
    if (view.counts.needsYou > 0) setTab("needs");
    else if (view.counts.following > 0) setTab("following");
    else if (view.counts.suggestions > 0) setTab("suggestions");
  }, [view]);

  const gateMutation = useMutation({
    mutationFn: (mode: ActionGateMode) => api.setActionGateMode(mode),
    onSuccess: async (result) => {
      toast.success(
        result.mode === "open"
          ? "已切换为全部放开：动作不再先询问。"
          : "已切换为标准模式：高风险动作会先询问你。",
      );
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: ["action-gate"] }),
        refresh(),
      ]);
    },
    onError: (error) => toast.error(`切换失败：${errorMessage(error)}`),
  });

  const refreshAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["action-gate"] }),
      queryClient.invalidateQueries({ queryKey: ["action-requests"] }),
      queryClient.invalidateQueries({ queryKey: ["bot-proposals"] }),
      queryClient.invalidateQueries({ queryKey: ["matters"] }),
      queryClient.invalidateQueries({ queryKey: ["bots"] }),
      refresh(),
    ]);
  };

  const counts = view?.counts;
  const pendingProposalCount = useMemo(
    () =>
      (proposalsQuery.data?.proposals ?? []).filter((proposal) => proposal.status === "pending")
        .length,
    [proposalsQuery.data?.proposals],
  );

  const sections: Array<{ key: TodayTabKey; label: string; count: number }> = useMemo(
    () => [
      { key: "needs", label: "等你决定", count: counts?.needsYou ?? 0 },
      { key: "following", label: "在跟进", count: counts?.following ?? 0 },
      {
        key: "suggestions",
        label: "建议",
        count: (counts?.suggestions ?? 0) + pendingProposalCount,
      },
      { key: "notices", label: "通知", count: counts?.unreadNotices ?? 0 },
    ],
    [counts?.needsYou, counts?.following, counts?.suggestions, counts?.unreadNotices, pendingProposalCount],
  );

  const gateMode = gateQuery.data?.mode;
  const gateBusy = gateMutation.isPending;
  const gateTitle =
    gateMode === "open"
      ? "当前全部放开：助理执行动作前不再询问。点击切换为“高风险先问”。"
      : "当前标准模式：对外发送、花钱、删除等高风险动作会先进入“等你决定”。点击切换为“全部放开”。";

  const toggleGate = () => {
    if (!gateMode || gateBusy) return;
    gateMutation.mutate(gateMode === "open" ? "standard" : "open");
  };

  const subtitle = view
    ? view.digest.summary?.trim() ||
      `${view.counts.needsYou} 件待决定 · ${view.counts.following} 件在跟进`
    : "等你决定、在跟进和助理的新消息";

  return (
    <div data-testid="today-page" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <PageLayout
        header={
          <PageHeader
            icon={<Inbox size={16} className="text-[var(--text-2)]" />}
            title="今天"
            subtitle={subtitle}
            actions={
              <>
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Shield size={13} />}
                  title={gateTitle}
                  aria-label={gateTitle}
                  loading={gateBusy}
                  disabled={!gateMode || gateBusy}
                  onClick={toggleGate}
                  className="max-sm:px-2"
                >
                  <span className="hidden sm:inline">
                    {gateMode === "open"
                      ? "门禁：全部放开"
                      : gateMode === "standard"
                        ? "门禁：高风险先问"
                        : "动作门禁"}
                  </span>
                </Button>
                <Button
                  size="sm"
                  variant="primary"
                  icon={<Plus size={13} />}
                  aria-label="新建事项"
                  title="新建事项"
                  onClick={() => setCreateOpen(true)}
                  className="max-sm:px-2"
                >
                  <span className="hidden sm:inline">新建事项</span>
                </Button>
                <IconButton
                  label="个人档案"
                  tooltip="个人档案"
                  variant="secondary"
                  onClick={() => setProfileOpen(true)}
                >
                  <UserRound size={15} />
                </IconButton>
                <IconButton
                  label="刷新"
                  tooltip="刷新"
                  onClick={() => void refreshAll()}
                  disabled={todayQuery.isFetching}
                >
                  <RefreshCw size={15} className={todayQuery.isFetching ? "animate-spin" : ""} />
                </IconButton>
              </>
            }
            mobileActions={
              <>
                <Button
                  size="sm"
                  variant="primary"
                  icon={<Plus size={13} />}
                  aria-label="新建事项"
                  title="新建事项"
                  onClick={() => setCreateOpen(true)}
                >
                  新建事项
                </Button>
                <Button
                  size="sm"
                  variant="secondary"
                  icon={<Shield size={13} />}
                  title={gateTitle}
                  aria-label={gateTitle}
                  loading={gateBusy}
                  disabled={!gateMode || gateBusy}
                  onClick={toggleGate}
                >
                  {gateMode === "open" ? "门禁全开" : gateMode === "standard" ? "门禁先问" : "门禁"}
                </Button>
                <IconButton
                  label="个人档案"
                  tooltip="个人档案"
                  variant="secondary"
                  onClick={() => setProfileOpen(true)}
                >
                  <UserRound size={15} />
                </IconButton>
                <IconButton
                  label="刷新"
                  tooltip="刷新"
                  onClick={() => void refreshAll()}
                  disabled={todayQuery.isFetching}
                >
                  <RefreshCw size={15} className={todayQuery.isFetching ? "animate-spin" : ""} />
                </IconButton>
              </>
            }
          />
        }
      >
        {todayQuery.isLoading && !view ? (
          <LoadingState label="正在整理今天的事情…" />
        ) : todayQuery.error && !view ? (
          <ErrorState
            title="读取今天失败"
            message={errorMessage(todayQuery.error)}
            onRetry={() => void refreshAll()}
          />
        ) : view ? (
          <div className="space-y-4">
            <DigestCard
              digest={view.digest}
              settings={view.digestSettings}
              onSaved={() => void refreshAll()}
            />

            <Tabs value={tab} onValueChange={(value) => setTab(value as TodayTabKey)}>
              <TabsList className="thin-scroll max-w-full overflow-x-auto overflow-y-hidden whitespace-nowrap">
                {sections.map((section) => (
                  <TabsTrigger
                    key={section.key}
                    value={section.key}
                    className="shrink-0 gap-1.5 whitespace-nowrap"
                  >
                    {section.label}
                    {section.count > 0 ? (
                      <Badge tone={tab === section.key ? "brand" : "neutral"} className="px-1.5">
                        {section.count}
                      </Badge>
                    ) : null}
                  </TabsTrigger>
                ))}
              </TabsList>

              <TabsContent value="needs" className="mt-4">
                <NeedsTab
                  view={view}
                  bots={bots}
                  requests={requestsQuery.data?.requests ?? []}
                  onOpenMatter={setOpenMatterId}
                  onGoTab={setTab}
                  onOpenProfile={() => setProfileOpen(true)}
                />
              </TabsContent>

              <TabsContent value="following" className="mt-4">
                <FollowingTab
                  view={view}
                  matters={mattersQuery.data?.matters}
                  bots={bots}
                  onOpenMatter={setOpenMatterId}
                  onCreate={() => setCreateOpen(true)}
                />
              </TabsContent>

              <TabsContent value="suggestions" className="mt-4">
                <SuggestionsTab
                  view={view}
                  bots={bots}
                  proposals={proposalsQuery.data?.proposals ?? []}
                />
              </TabsContent>

              <TabsContent value="notices" className="mt-4">
                <NoticesTab view={view} bots={bots} />
              </TabsContent>
            </Tabs>
          </div>
        ) : null}
      </PageLayout>

      {openMatterId ? (
        <MatterDetailModal
          matterId={openMatterId}
          bots={bots}
          onClose={() => setOpenMatterId(null)}
        />
      ) : null}
      <ProfileModal open={profileOpen} onOpenChange={setProfileOpen} />
      <CreateMatterModal open={createOpen} onOpenChange={setCreateOpen} bots={bots} />
    </div>
  );
}
