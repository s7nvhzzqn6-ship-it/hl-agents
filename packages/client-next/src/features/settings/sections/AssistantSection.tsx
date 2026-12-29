import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { RefreshCw } from "lucide-react";
import type { DigestSettingsView } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  EmptyState,
  ErrorState,
  Input,
  LoadingState,
  Switch,
} from "../../../ui/kit/index.ts";
import { toast } from "../../../ui/overlays/index.ts";
import { errorMessage } from "../schema.ts";
import { Field, FormActions, FormError } from "../shared.tsx";

const DIGEST_KEY = ["settings", "digest"] as const;
const PROFILE_KEY = ["profile"] as const;

function DigestForm() {
  const queryClient = useQueryClient();
  const digestQuery = useQuery({
    queryKey: DIGEST_KEY,
    queryFn: () => api.digestSettings(),
    retry: false,
  });
  const server = digestQuery.data;
  const [digestTime, setDigestTime] = useState("09:00");
  const [quietStart, setQuietStart] = useState("22:00");
  const [quietEnd, setQuietEnd] = useState("08:00");
  const [narrative, setNarrative] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!server) return;
    setDigestTime(server.digestTime);
    setQuietStart(server.quietStart);
    setQuietEnd(server.quietEnd);
    setNarrative(server.narrative);
    setError(null);
  }, [server]);

  const dirty =
    server !== undefined &&
    (digestTime !== server.digestTime ||
      quietStart !== server.quietStart ||
      quietEnd !== server.quietEnd ||
      narrative !== server.narrative);

  const saveMutation = useMutation({
    mutationFn: (patch: Partial<DigestSettingsView>) => api.updateDigestSettings(patch),
    onSuccess: (updated) => {
      queryClient.setQueryData(DIGEST_KEY, updated);
      void queryClient.invalidateQueries({ queryKey: ["today"] });
      toast.success("简报设置已保存");
      setError(null);
    },
    onError: (caught) => {
      setError(errorMessage(caught));
      toast.error(`保存简报设置失败：${errorMessage(caught)}`);
    },
  });

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saveMutation.isPending) return;
    if (!digestTime || !quietStart || !quietEnd) {
      setError("请填写完整的简报时间与安静时段");
      return;
    }
    try {
      await saveMutation.mutateAsync({ digestTime, quietStart, quietEnd, narrative });
    } catch {
      // onError 已提示
    }
  }

  if (digestQuery.isError && !server) {
    return (
      <ErrorState
        title="无法加载简报设置"
        message={errorMessage(digestQuery.error)}
        onRetry={() => void digestQuery.refetch()}
      />
    );
  }
  if (!server) return <LoadingState label="正在读取简报设置…" />;

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
      <Card>
        <CardHeader>
          <div>
            <CardTitle>主助理简报</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              每日汇总需要你决定、正在跟进与今日完成的事项；安静时段内非紧急通知只进入「今天」。
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-3">
            <Field label="简报时间" hint="每天生成并推送简报的时间。">
              <Input
                type="time"
                value={digestTime}
                disabled={saveMutation.isPending}
                onChange={(event) => setDigestTime(event.target.value)}
              />
            </Field>
            <Field label="安静开始" hint="安静时段内仅紧急事项即时提醒。">
              <Input
                type="time"
                value={quietStart}
                disabled={saveMutation.isPending}
                onChange={(event) => setQuietStart(event.target.value)}
              />
            </Field>
            <Field label="安静结束" hint="次日或当日结束安静时段。">
              <Input
                type="time"
                value={quietEnd}
                disabled={saveMutation.isPending}
                onChange={(event) => setQuietEnd(event.target.value)}
              />
            </Field>
          </div>
          <div className="flex items-center justify-between gap-4 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5">
            <div className="min-w-0">
              <div className="text-[12.5px] font-medium text-[var(--text-1)]">
                附主助理文字摘要
              </div>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                在简报中附带自然语言总结，而不仅是数字清单。
              </p>
            </div>
            <Switch
              checked={narrative}
              disabled={saveMutation.isPending}
              aria-label="附主助理文字摘要"
              onCheckedChange={setNarrative}
            />
          </div>
          <FormError message={error} />
          <FormActions
            dirty={dirty}
            saving={saveMutation.isPending}
            submitLabel="保存简报设置"
            onReset={() => {
              setDigestTime(server.digestTime);
              setQuietStart(server.quietStart);
              setQuietEnd(server.quietEnd);
              setNarrative(server.narrative);
              setError(null);
            }}
          />
        </CardContent>
      </Card>
    </form>
  );
}

function ProfileProposalsCard() {
  const queryClient = useQueryClient();
  const profileQuery = useQuery({
    queryKey: PROFILE_KEY,
    queryFn: () => api.profile(),
    retry: false,
  });

  const decideMutation = useMutation({
    mutationFn: (input: { id: string; accept: boolean }) =>
      api.decideProfileProposal(input.id, input.accept),
    onSuccess: async (_result, input) => {
      toast.success(input.accept ? "已写入个人档案" : "已忽略这条档案建议");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: PROFILE_KEY }),
        queryClient.invalidateQueries({ queryKey: ["today"] }),
      ]);
    },
    onError: (caught) => toast.error(`处理提案失败：${errorMessage(caught)}`),
  });

  const pending = (profileQuery.data?.proposals ?? []).filter(
    (proposal) => proposal.status === "pending",
  );

  return (
    <Card>
      <CardHeader className="flex-wrap gap-y-2">
        <div className="min-w-0 flex-1">
          <CardTitle>个人档案建议</CardTitle>
          <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
            主助理在对话中提炼出的长期偏好/目标建议；确认后写入个人档案，忽略后不再展示。
          </p>
        </div>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          loading={profileQuery.isFetching}
          disabled={profileQuery.isFetching || decideMutation.isPending}
          icon={<RefreshCw size={13} />}
          onClick={() => void profileQuery.refetch()}
        >
          刷新
        </Button>
      </CardHeader>
      <CardContent className="space-y-3">
        {profileQuery.isError && !profileQuery.data ? (
          <ErrorState
            title="无法加载个人档案建议"
            message={errorMessage(profileQuery.error)}
            onRetry={() => void profileQuery.refetch()}
          />
        ) : profileQuery.isLoading ? (
          <LoadingState label="正在读取提案…" />
        ) : pending.length === 0 ? (
          <EmptyState
            title="暂无待确认的档案建议"
            description="当主助理发现值得长期记住的信息时，会在这里请求你的确认。"
          />
        ) : (
          pending.map((proposal) => {
            const busy =
              decideMutation.isPending && decideMutation.variables?.id === proposal.id;
            return (
              <div
                key={proposal.id}
                className="rounded-xl border border-[color-mix(in_srgb,var(--accent)_35%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_5%,var(--surface-1))] p-3"
              >
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[12.5px] font-semibold text-[var(--text-1)]">
                    {proposal.title}
                  </span>
                  <Badge tone={proposal.sensitivity === "sensitive" ? "warning" : "neutral"}>
                    {proposal.sensitivity === "sensitive" ? "敏感" : "基础"} · {proposal.category}
                  </Badge>
                  {proposal.botName ? <Badge tone="outline">{proposal.botName}</Badge> : null}
                </div>
                <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                  {proposal.content}
                </p>
                {proposal.reason ? (
                  <p className="mt-1 text-[11.5px] leading-4 text-[var(--text-3)]">
                    理由：{proposal.reason}
                  </p>
                ) : null}
                <div className="mt-2 flex flex-wrap items-center gap-2 [&_button]:min-h-9 sm:[&_button]:min-h-7">
                  <Button
                    type="button"
                    size="xs"
                    variant="primary"
                    loading={busy && decideMutation.variables?.accept === true}
                    disabled={decideMutation.isPending}
                    onClick={() => decideMutation.mutate({ id: proposal.id, accept: true })}
                  >
                    记住
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    loading={busy && decideMutation.variables?.accept === false}
                    disabled={decideMutation.isPending}
                    onClick={() => decideMutation.mutate({ id: proposal.id, accept: false })}
                  >
                    忽略
                  </Button>
                  <span className="ml-auto text-[11px] text-[var(--text-3)]">
                    {new Date(proposal.createdAt).toLocaleString()}
                  </span>
                </div>
              </div>
            );
          })
        )}
      </CardContent>
    </Card>
  );
}

export function AssistantSection() {
  return (
    <div className="space-y-4">
      <DigestForm />
      <ProfileProposalsCard />
    </div>
  );
}
