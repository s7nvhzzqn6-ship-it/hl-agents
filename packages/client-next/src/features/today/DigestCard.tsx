import { useEffect, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import type { DigestSettingsView } from "@hl/contracts";
import { Sparkles } from "lucide-react";
import { api } from "../../core/index.ts";
import { Badge, Button, Card, Checkbox, Input } from "../../ui/kit/index.ts";
import { toast } from "../../ui/overlays/index.ts";
import { errorMessage } from "./helpers.ts";

function SettingsEditor({
  settings,
  onSaved,
}: {
  settings: DigestSettingsView;
  onSaved: () => void;
}) {
  const [digestTime, setDigestTime] = useState(settings.digestTime);
  const [quietStart, setQuietStart] = useState(settings.quietStart);
  const [quietEnd, setQuietEnd] = useState(settings.quietEnd);
  const [narrative, setNarrative] = useState(settings.narrative);

  useEffect(() => {
    setDigestTime(settings.digestTime);
    setQuietStart(settings.quietStart);
    setQuietEnd(settings.quietEnd);
    setNarrative(settings.narrative);
  }, [settings.digestTime, settings.quietStart, settings.quietEnd, settings.narrative]);

  const save = useMutation({
    mutationFn: () => api.updateDigestSettings({ digestTime, quietStart, quietEnd, narrative }),
    onSuccess: () => {
      toast.success("简报设置已保存");
      onSaved();
    },
    onError: (error) => toast.error(`保存失败：${errorMessage(error)}`),
  });

  return (
    <details className="mt-2.5 border-t border-[var(--hairline)] pt-2">
      <summary className="cursor-pointer select-none text-[11.5px] text-[var(--text-3)] hover:text-[var(--text-1)]">
        简报设置 · 每天 {settings.digestTime} · 安静时段 {settings.quietStart}–{settings.quietEnd}
      </summary>
      <div className="mt-2 flex flex-wrap items-end gap-3 text-[11.5px] text-[var(--text-2)]">
        <label className="flex flex-col gap-1">
          简报时间
          <Input
            type="time"
            value={digestTime}
            onChange={(event) => setDigestTime(event.target.value)}
            className="h-8 w-28 text-[12px]"
          />
        </label>
        <label className="flex flex-col gap-1">
          安静开始
          <Input
            type="time"
            value={quietStart}
            onChange={(event) => setQuietStart(event.target.value)}
            className="h-8 w-28 text-[12px]"
          />
        </label>
        <label className="flex flex-col gap-1">
          安静结束
          <Input
            type="time"
            value={quietEnd}
            onChange={(event) => setQuietEnd(event.target.value)}
            className="h-8 w-28 text-[12px]"
          />
        </label>
        <label className="flex items-center gap-1.5 pb-1.5">
          <Checkbox
            checked={narrative}
            onCheckedChange={(checked) => setNarrative(checked === true)}
          />
          附主助理文字摘要
        </label>
        <Button
          size="sm"
          variant="secondary"
          loading={save.isPending}
          disabled={save.isPending}
          onClick={() => save.mutate()}
        >
          保存
        </Button>
      </div>
      <p className="mt-1 text-[11px] leading-4 text-[var(--text-3)]">
        安静时段内，非紧急通知只进入“今天”，不即时推送；时效性强的事项仍会提醒。
      </p>
    </details>
  );
}

export function DigestCard({
  digest,
  settings,
  onSaved,
}: {
  digest: {
    date: string;
    generatedAt: number;
    needsYou: number;
    dueFollowUps: number;
    following: number;
    completedToday: number;
    summary?: string;
  };
  settings: DigestSettingsView;
  onSaved: () => void;
}) {
  const summary =
    digest.summary?.trim() ||
    `今天有 ${digest.needsYou} 件事等你决定，${digest.following} 件在跟进${
      digest.dueFollowUps > 0 ? `，${digest.dueFollowUps} 件到了约定跟进时间` : ""
    }${digest.completedToday > 0 ? `，已完成 ${digest.completedToday} 件` : ""}。`;

  return (
    <Card className="p-3.5">
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--accent)]">
          <Sparkles size={15} />
        </div>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[13px] font-semibold text-[var(--text-1)]">主助理简报</h2>
            <span className="text-[11px] text-[var(--text-3)]">{digest.date}</span>
            <div className="flex flex-wrap items-center gap-1.5">
              {digest.needsYou > 0 ? <Badge tone="warning">{digest.needsYou} 件待决定</Badge> : null}
              {digest.dueFollowUps > 0 ? (
                <Badge tone="info">{digest.dueFollowUps} 件该跟进</Badge>
              ) : null}
              {digest.completedToday > 0 ? (
                <Badge tone="success">今日完成 {digest.completedToday}</Badge>
              ) : null}
            </div>
          </div>
          <p className="mt-1 whitespace-pre-wrap break-words text-[12.5px] leading-5 text-[var(--text-2)]">
            {summary}
          </p>
          <SettingsEditor settings={settings} onSaved={onSaved} />
        </div>
      </div>
    </Card>
  );
}
