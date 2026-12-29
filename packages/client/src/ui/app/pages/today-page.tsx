import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  BotSummary,
  Matter,
  ProfileView,
  MatterDetailView,
  MatterEvent,
  MatterQuestion,
  MatterStatus,
  NeedsYouEntry,
  TodayView,
} from "@hl/contracts";
import { api } from "../../../core/index.ts";
import { BotAvatar } from "../../bot-avatar.tsx";
import { CheckIcon, ClockIcon, InboxIcon, MessageSquareIcon, SparkleIcon, XIcon } from "../../icons.tsx";
import { Badge, Button, Card, PageContent } from "../ui/controls.tsx";
import { PageHeader } from "../primitives.tsx";
import type { PageKey } from "../chunk-preload.ts";

function formatRelativeTime(ts: number): string {
  const diff = Date.now() - ts;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return formatDateTime(ts);
}

const STATUS_LABEL: Record<MatterStatus, string> = {
  planned: "计划中",
  working: "跟进中",
  waiting: "等结果",
  needs_you: "等你决定",
  done: "已完成",
  canceled: "已放下",
};

const STATUS_TONE: Record<MatterStatus, "accent" | "neutral" | "warning" | "success"> = {
  planned: "neutral",
  working: "accent",
  waiting: "neutral",
  needs_you: "warning",
  done: "success",
  canceled: "neutral",
};

type TabKey = "needs" | "following" | "suggestions" | "notices";

function tomorrowMorning(): number {
  const date = new Date();
  date.setDate(date.getDate() + 1);
  date.setHours(9, 0, 0, 0);
  return date.getTime();
}

function formatDateTime(ts: number | undefined): string {
  if (!ts) return "—";
  try {
    return new Date(ts).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return "—";
  }
}

function botOf(bots: BotSummary[], botId: string | undefined): BotSummary | undefined {
  return botId ? bots.find((bot) => bot.id === botId) : undefined;
}

function botLabel(bots: BotSummary[], botId: string | undefined, fallback?: string): string {
  return fallback || botOf(bots, botId)?.name || botId || "助理";
}

function isDue(item: Matter, now = Date.now()): boolean {
  return item.followUpAt !== undefined && item.followUpAt <= now;
}

function eventText(event: MatterEvent): string {
  const data = event.data ?? {};
  switch (event.type) {
    case "created":
      return "创建了这件事";
    case "status_changed":
      return `状态：${STATUS_LABEL[(data.from as MatterStatus) ?? "planned"] ?? String(data.from ?? "")} → ${STATUS_LABEL[(data.to as MatterStatus) ?? "working"] ?? String(data.to ?? "")}`;
    case "commented":
      return typeof data.text === "string" ? data.text : "补充了一条说明";
    case "question_asked":
      return typeof data.prompts === "object" && Array.isArray(data.prompts)
        ? `问了你：${data.prompts.join(" / ")}`
        : "有一个问题等你决定";
    case "answered":
      return data.completed ? "已回答，负责助理继续跟进" : "回答了一部分问题";
    case "closed":
      return data.to === "done" ? "标记为已完成" : "先放下了";
    case "reopened":
      return "重新打开";
    case "snoozed":
      return "先放一放，稍后再提醒";
    case "reassigned":
      return "更换了负责助理";
    case "delegated":
      return "交给了一位助理处理";
    case "delegation_result":
      return typeof data.summary === "string" ? `助理结果：${data.summary.slice(0, 240)}` : "助理返回了结果";
    case "action_requested":
      return typeof data.toolName === "string" ? `请求你确认：${data.toolName}` : "有一个动作等你确认";
    case "action_resolved":
      return data.approved === true ? "确认了该动作" : "暂未同意该动作";
    case "follow_up_due":
      return "到了约定跟进的时间";
    case "linked":
      return "关联了新的进展/产出";
    default:
      return typeof data.reason === "string" ? data.reason : "更新了这件事";
  }
}

function actorLabel(event: MatterEvent, bots: BotSummary[]): string {
  if (event.actor.kind === "owner") return "你";
  if (event.actor.kind === "system") return "系统";
  return botLabel(bots, event.actor.botId);
}

function eventDisplayText(event: MatterEvent): string {
  const text = eventText(event);
  if (event.actor.kind !== "bot") {
    if (event.type === "question_asked" && text.startsWith("问了你：")) return "发起了提问：" + text.slice(4);
  }
  return text;
}

function DigestSettingsEditor({
  settings,
  onSaved,
}: {
  settings: TodayView["digestSettings"];
  onSaved: (message: string) => Promise<void>;
}) {
  const [digestTime, setDigestTime] = useState(settings.digestTime);
  const [quietStart, setQuietStart] = useState(settings.quietStart);
  const [quietEnd, setQuietEnd] = useState(settings.quietEnd);
  const [narrative, setNarrative] = useState(settings.narrative);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    setDigestTime(settings.digestTime);
    setQuietStart(settings.quietStart);
    setQuietEnd(settings.quietEnd);
    setNarrative(settings.narrative);
  }, [settings.digestTime, settings.quietStart, settings.quietEnd, settings.narrative]);
  return (
    <details className="mt-2.5 border-t border-[var(--hairline)] pt-2">
      <summary className="cursor-pointer select-none text-[11.5px] text-[var(--text-3)] hover:text-[var(--text-1)]">
        简报设置 · 每天 {settings.digestTime} · 安静时段 {settings.quietStart}–{settings.quietEnd}
      </summary>
      <div className="mt-2 flex flex-wrap items-end gap-3 text-[11.5px] text-[var(--text-2)]">
        <label className="flex flex-col gap-1">
          简报时间
          <input
            type="time"
            value={digestTime}
            onChange={(event) => setDigestTime(event.target.value)}
            className="h-8 rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-1)] px-2 text-[12px] text-[var(--text-1)]"
          />
        </label>
        <label className="flex flex-col gap-1">
          安静开始
          <input
            type="time"
            value={quietStart}
            onChange={(event) => setQuietStart(event.target.value)}
            className="h-8 rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-1)] px-2 text-[12px] text-[var(--text-1)]"
          />
        </label>
        <label className="flex flex-col gap-1">
          安静结束
          <input
            type="time"
            value={quietEnd}
            onChange={(event) => setQuietEnd(event.target.value)}
            className="h-8 rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-1)] px-2 text-[12px] text-[var(--text-1)]"
          />
        </label>
        <label className="flex items-center gap-1.5 pb-1.5">
          <input
            type="checkbox"
            checked={narrative}
            onChange={(event) => setNarrative(event.target.checked)}
            className="h-3.5 w-3.5 accent-[var(--accent)]"
          />
          附主助理文字摘要
        </label>
        <Button
          size="sm"
          variant="secondary"
          disabled={saving}
          onClick={() => {
            setSaving(true);
            void api.updateDigestSettings({ digestTime, quietStart, quietEnd, narrative })
              .then(() => onSaved("简报设置已保存。"))
              .catch(() => undefined)
              .finally(() => setSaving(false));
          }}
        >
          {saving ? "保存中…" : "保存"}
        </Button>
      </div>
      <p className="mt-1 text-[11px] leading-4 text-[var(--text-3)]">
        安静时段内，非紧急通知只进入“今天”，不即时推送；时效性强的事项仍会提醒。
      </p>
    </details>
  );
}

function AnswerForm({
  entry,
  busy,
  onSubmit,
  onSnooze,
  onOpen,
}: {
  entry: NeedsYouEntry;
  busy: boolean;
  onSubmit: (answers: Record<string, { picks?: number[]; text?: string }>) => Promise<void>;
  onSnooze: () => void;
  onOpen: () => void;
}) {
  const question: MatterQuestion | undefined = entry.question;
  const [drafts, setDrafts] = useState<Record<string, { picks: number[]; text: string }>>({});
  const [submitting, setSubmitting] = useState(false);
  const questions = question?.questions ?? [];

  useEffect(() => {
    setDrafts({});
  }, [question?.id]);

  if (!question || questions.length === 0) {
    return (
      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button size="sm" variant="primary" onClick={onOpen}>查看详情</Button>
        <Button size="sm" variant="ghost" onClick={onSnooze}>晚点再说</Button>
      </div>
    );
  }

  const draftOf = (qid: string) => drafts[qid] ?? { picks: [], text: "" };
  const pendingQuestions = questions.filter((item) => !question.answers?.[item.id]);
  const complete = pendingQuestions.every((item) => {
    const draft = draftOf(item.id);
    return draft.picks.length > 0 || draft.text.trim().length > 0;
  });

  const submit = async (override?: Record<string, { picks?: number[]; text?: string }>) => {
    if (submitting || busy) return;
    setSubmitting(true);
    try {
      const answers: Record<string, { picks?: number[]; text?: string }> = {};
      if (override) {
        Object.assign(answers, override);
      } else {
        for (const item of pendingQuestions) {
          const draft = draftOf(item.id);
          if (draft.picks.length > 0 || draft.text.trim()) {
            answers[item.id] = {
              ...(draft.picks.length > 0 ? { picks: draft.picks } : {}),
              ...(draft.text.trim() ? { text: draft.text.trim() } : {}),
            };
          }
        }
      }
      await onSubmit(answers);
    } finally {
      setSubmitting(false);
    }
  };

  const togglePick = (qid: string, index: number, multi: boolean) => {
    setDrafts((current) => {
      const previous = current[qid] ?? { picks: [], text: "" };
      const picks = multi
        ? previous.picks.includes(index)
          ? previous.picks.filter((pick) => pick !== index)
          : [...previous.picks, index]
        : previous.picks.includes(index)
          ? []
          : [index];
      return { ...current, [qid]: { ...previous, picks } };
    });
  };

  const quickPick = (qid: string, index: number) => {
    void submit({ [qid]: { picks: [index] } });
  };

  const singleQuick =
    pendingQuestions.length === 1 &&
    !pendingQuestions[0]!.multi &&
    pendingQuestions[0]!.options.length > 0;

  return (
    <div className="mt-3 space-y-3">
      {question.context ? (
        <p className="text-[12px] leading-5 text-[var(--text-2)]">{question.context}</p>
      ) : null}
      {questions.map((item, questionIndex) => {
        const draft = draftOf(item.id);
        const answered = question.answers?.[item.id];
        if (answered) {
          const picks = answered.picks
            .map((index) => item.options[index]?.label)
            .filter((label): label is string => Boolean(label));
          const text = [...picks, ...(answered.text ? [answered.text] : [])].join("；");
          return (
            <div key={item.id} className="rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-2)]/40 p-2.5">
              <div className="text-[12px] text-[var(--text-2)]">
                {questions.length > 1 ? `${questionIndex + 1}. ` : ""}
                {item.prompt}
              </div>
              <div className="mt-1 inline-flex items-center gap-1.5 text-[11.5px] text-[var(--success)]">
                <CheckIcon size={12} />
                已回答{text ? `：${text}` : ""}
              </div>
            </div>
          );
        }
        return (
          <div key={item.id} className="rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-2)]/60 p-2.5">
            <div className="text-[12.5px] font-medium text-[var(--text-1)]">
              {questions.length > 1 ? `${questionIndex + 1}. ` : ""}
              {item.prompt}
            </div>
            {item.options.length > 0 ? (
              <div className="mt-2 flex flex-wrap gap-1.5">
                {item.options.map((option, optionIndex) => {
                  const picked = draft.picks.includes(optionIndex);
                  return (
                    <button
                      key={option.label + optionIndex}
                      type="button"
                      disabled={submitting || busy}
                      title={option.detail}
                      onClick={() => {
                        if (singleQuick) quickPick(item.id, optionIndex);
                        else togglePick(item.id, optionIndex, item.multi === true);
                      }}
                      className={
                        "rounded-full border px-2.5 py-1 text-left text-[12px] transition disabled:opacity-50 " +
                        (picked
                          ? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[var(--text-1)]"
                          : option.recommended
                            ? "border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-1)] hover:border-[var(--accent)]"
                            : "border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-2)] hover:border-[var(--hairline-strong)]")
                      }
                    >
                      {option.label}
                      {option.recommended ? (
                        <span className="ml-1 text-[10.5px] font-semibold text-[var(--accent)]">推荐</span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            ) : null}
            {item.options.some((option) => option.detail) ? (
              <div className="mt-1.5 space-y-0.5 text-[11px] leading-4 text-[var(--text-3)]">
                {item.options
                  .filter((option) => option.detail)
                  .map((option) => (
                    <div key={option.label}>{option.label}：{option.detail}</div>
                  ))}
              </div>
            ) : null}
            {!singleQuick ? (
              <input
                value={draft.text}
                onChange={(event) =>
                  setDrafts((current) => ({
                    ...current,
                    [item.id]: { ...(current[item.id] ?? { picks: [], text: "" }), text: event.target.value },
                  }))
                }
                placeholder={item.options.length > 0 ? "或者自己回答…" : "写下你的回答…"}
                disabled={submitting || busy}
                className="field mt-2 h-8 w-full rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12px] text-[var(--text-1)] placeholder:text-[var(--text-3)] focus:outline-none"
              />
            ) : null}
          </div>
        );
      })}
      <div className="flex flex-wrap items-center gap-2">
        {!singleQuick ? (
          <Button size="sm" variant="primary" disabled={!complete || submitting || busy} onClick={() => void submit()}>
            {submitting ? "提交中…" : "提交回答"}
          </Button>
        ) : null}
        <Button size="sm" variant="ghost" disabled={submitting || busy} onClick={onSnooze}>
          <ClockIcon size={12} />
          晚点再说
        </Button>
        <Button size="sm" variant="ghost" onClick={onOpen}>
          查看详情
        </Button>
      </div>
    </div>
  );
}

function ProfileDrawer({
  onClose,
  onChanged,
}: {
  onClose: () => void;
  onChanged: () => void;
}) {
  const [view, setView] = useState<ProfileView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [title, setTitle] = useState("");
  const [category, setCategory] = useState("偏好");
  const [sensitivity, setSensitivity] = useState<"basic" | "sensitive">("basic");
  const [content, setContent] = useState("");

  const load = useCallback(async () => {
    try {
      setView(await api.profile());
      setError(null);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const resetForm = () => {
    setEditingId(null);
    setTitle("");
    setCategory("偏好");
    setSensitivity("basic");
    setContent("");
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/25" role="dialog" aria-modal="true" aria-label="个人档案" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="flex h-full w-full max-w-[540px] flex-col border-l border-[var(--hairline)] bg-[var(--surface-1)] shadow-2xl">
        <div className="flex items-start justify-between gap-2 border-b border-[var(--hairline)] px-4 py-3">
          <div>
            <h2 className="text-[15px] font-semibold text-[var(--text-1)]">个人档案</h2>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              主助理始终可读；其他助理默认只读“基础”，标注为“敏感”的分区需在助理设置里授权完整访问。
            </p>
          </div>
          <button type="button" onClick={onClose} aria-label="关闭个人档案" className="rounded p-1.5 text-[var(--text-3)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]">
            <XIcon size={14} />
          </button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {error ? <div className="mb-2 rounded-[var(--radius-md)] border border-[var(--danger)]/30 px-3 py-2 text-[12px] text-[var(--danger)]">{error}</div> : null}
          <div className="space-y-2">
            {(view?.sections ?? []).length === 0 ? (
              <p className="py-4 text-center text-[12px] text-[var(--text-3)]">还没有档案分区。主助理会在你明确表达长期偏好或目标时逐步记下来。</p>
            ) : (
              (view?.sections ?? []).map((section) => (
                <div key={section.id} className="rounded-[var(--radius-md)] border border-[var(--hairline)] p-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[12.5px] font-semibold text-[var(--text-1)]">{section.title}</span>
                    <Badge tone={section.sensitivity === "sensitive" ? "warning" : "neutral"}>
                      {section.sensitivity === "sensitive" ? "敏感" : "基础"} · {section.category}
                    </Badge>
                    <div className="ml-auto flex items-center gap-1">
                      <button
                        type="button"
                        className="rounded px-2 py-1 text-[11.5px] text-[var(--text-3)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
                        onClick={() => {
                          setEditingId(section.id);
                          setTitle(section.title);
                          setCategory(section.category);
                          setSensitivity(section.sensitivity);
                          setContent(section.content);
                        }}
                      >
                        编辑
                      </button>
                      <button
                        type="button"
                        className="rounded px-2 py-1 text-[11.5px] text-[var(--text-3)] hover:bg-[var(--surface-2)] hover:text-[var(--danger)]"
                        disabled={busy}
                        onClick={() => {
                          setBusy(true);
                          void api.deleteProfileSection(section.id)
                            .then(() => { onChanged(); return load(); })
                            .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : String(caught)))
                            .finally(() => setBusy(false));
                        }}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                  <p className="mt-1.5 whitespace-pre-wrap text-[12px] leading-5 text-[var(--text-2)]">{section.content}</p>
                </div>
              ))
            )}
          </div>

          <div className="mt-4 rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-2)]/50 p-3">
            <div className="text-[12px] font-semibold text-[var(--text-2)]">{editingId ? "编辑分区" : "新增分区"}</div>
            <div className="mt-2 grid gap-2 sm:grid-cols-2">
              <input value={title} onChange={(event) => setTitle(event.target.value)} placeholder="标题，如：沟通偏好" className="field h-8 rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12px]" />
              <input value={category} onChange={(event) => setCategory(event.target.value)} placeholder="分类" className="field h-8 rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12px]" />
            </div>
            <div className="mt-2 flex items-center gap-3 text-[12px] text-[var(--text-2)]">
              <label className="flex items-center gap-1.5">
                <input type="radio" checked={sensitivity === "basic"} onChange={() => setSensitivity("basic")} className="accent-[var(--accent)]" />
                基础（所有助理可读）
              </label>
              <label className="flex items-center gap-1.5">
                <input type="radio" checked={sensitivity === "sensitive"} onChange={() => setSensitivity("sensitive")} className="accent-[var(--accent)]" />
                敏感（默认仅主助理）
              </label>
            </div>
            <textarea value={content} onChange={(event) => setContent(event.target.value)} rows={3} placeholder="内容…" className="field mt-2 w-full resize-y rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-2 text-[12px]" />
            <div className="mt-2 flex gap-2">
              <Button
                size="sm"
                variant="primary"
                disabled={busy || !title.trim() || !content.trim()}
                onClick={() => {
                  setBusy(true);
                  void api.saveProfileSection({ ...(editingId ? { id: editingId } : {}), title, category, sensitivity, content })
                    .then(() => { resetForm(); onChanged(); return load(); })
                    .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : String(caught)))
                    .finally(() => setBusy(false));
                }}
              >
                {editingId ? "保存修改" : "添加分区"}
              </Button>
              {editingId ? <Button size="sm" variant="ghost" onClick={resetForm}>取消编辑</Button> : null}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}

function MatterDrawer({
  matterId,
  bots,
  onClose,
  onChanged,
  onError,
  refreshToken,
}: {
  matterId: string;
  bots: BotSummary[];
  onClose: () => void;
  onChanged: () => void;
  onError: (message: string | null) => void;
  refreshToken: number;
}) {
  const [detail, setDetail] = useState<MatterDetailView | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [comment, setComment] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [relatedTurns, setRelatedTurns] = useState<Array<{ id: string; user: string; reply: string; at: number }>>([]);

  const load = useCallback(async () => {
    try {
      const next = await api.matter(matterId);
      setDetail(next);
      setError(null);
      const targetBot = next.matter.assignee.kind === "bot" ? next.matter.assignee.botId : next.matter.ownerBotId;
      const snapshot = await api.conversation(targetBot, 50).catch(() => null);
      if (snapshot) {
        const linked = new Set(next.matter.links.turns);
        setRelatedTurns(
          (snapshot.turns ?? [])
            .filter((turn) => turn.matterId === matterId || linked.has(turn.id))
            .slice(-8)
            .map((turn) => ({
              id: turn.id,
              user: (turn.displayInput ?? turn.user?.content ?? "").replace(/\s+/g, " ").trim().slice(0, 180),
              reply: (turn.assistant?.content ?? "").replace(/\s+/g, " ").trim().slice(0, 360),
              at: turn.startedAt,
            })),
        );
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, [matterId]);

  useEffect(() => {
    setLoading(true);
    setDetail(null);
    void load();
  }, [load, refreshToken]);

  const matter = detail?.matter ?? null;

  const run = async (key: string, action: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(key);
    setError(null);
    try {
      await action();
      await load();
      onChanged();
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setError(message);
      onError(message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/25" role="dialog" aria-modal="true" aria-label="事项详情" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <div className="flex h-full w-full max-w-[520px] flex-col border-l border-[var(--hairline)] bg-[var(--surface-1)] shadow-2xl">
        <div className="flex items-start gap-2 border-b border-[var(--hairline)] px-4 py-3">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              {matter ? (
                <>
                  <span className="font-mono text-[11.5px] text-[var(--text-3)]">#{matter.number}</span>
                  <Badge tone={STATUS_TONE[matter.status]}>{STATUS_LABEL[matter.status]}</Badge>
                </>
              ) : null}
            </div>
            <h2 className="mt-1 break-words text-[15px] font-semibold text-[var(--text-1)]">
              {matter?.title ?? "事项详情"}
            </h2>
            {matter ? (
              <div className="mt-1 text-[11.5px] text-[var(--text-3)]">
                由 {matter.assignee.kind === "owner" ? "你" : botLabel(bots, matter.assignee.botId)} 跟进
                {matter.followUpAt ? ` · 下次跟进 ${formatDateTime(matter.followUpAt)}` : ""}
              </div>
            ) : null}
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭事项详情"
            className="rounded p-1.5 text-[var(--text-3)] hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
          >
            <XIcon size={14} />
          </button>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3">
          {error ? (
            <div className="mb-3 rounded-[var(--radius-md)] border border-[var(--danger)]/30 px-3 py-2 text-[12px] text-[var(--danger)]">{error}</div>
          ) : null}
          {loading || !matter ? (
            <div className="py-10 text-center text-[12px] text-[var(--text-3)]">正在读取…</div>
          ) : (
            <>
              {matter.status === "needs_you" && matter.question ? (
                <AnswerForm
                  entry={{
                    id: "matter:" + matter.id,
                    source: "matter",
                    sourceId: matter.id,
                    matterId: matter.id,
                    botId: matter.assignee.kind === "bot" ? matter.assignee.botId : undefined,
                    title: matter.title,
                    createdAt: matter.question.askedAt,
                    actions: [],
                    question: matter.question,
                  }}
                  busy={busy !== null}
                  onSubmit={async (answers) => {
                    await run("answer", () => api.answerMatter(matter.id, { answers, answerId: "ui-" + Date.now() }));
                  }}
                  onSnooze={() => void run("snooze", () => api.updateMatter(matter.id, { snoozedUntil: tomorrowMorning() }))}
                  onOpen={() => undefined}
                />
              ) : null}

              {matter.doneMeans || matter.description ? (
                <div className="mt-4 rounded-[var(--radius-md)] bg-[var(--surface-2)]/70 p-3">
                  {matter.doneMeans ? (
                    <div>
                      <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--text-3)]">要办成什么样</div>
                      <p className="mt-1 whitespace-pre-wrap text-[12.5px] leading-5 text-[var(--text-1)]">{matter.doneMeans}</p>
                    </div>
                  ) : null}
                  {matter.description ? (
                    <div className={matter.doneMeans ? "mt-2" : ""}>
                      <div className="text-[11px] font-semibold uppercase tracking-wide text-[var(--text-3)]">说明</div>
                      <p className="mt-1 whitespace-pre-wrap text-[12px] leading-5 text-[var(--text-2)]">{matter.description}</p>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {matter.status === "waiting" && matter.wait ? (
                <div className="mt-3 flex items-center gap-2 rounded-[var(--radius-md)] border border-[var(--hairline)] px-3 py-2 text-[12px] text-[var(--text-2)]">
                  <ClockIcon size={13} />
                  等待原因：{matter.wait.reason}
                </div>
              ) : null}

              <div className="mt-4 flex flex-wrap items-center gap-2">
                {matter.status !== "done" && matter.status !== "canceled" && matter.status !== "needs_you" ? (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy !== null}
                    onClick={() => void run("wake", () => api.wakeMatter(matter.id))}
                  >
                    <MessageSquareIcon size={12} />
                    让 TA 接着办
                  </Button>
                ) : null}
                {matter.status !== "done" && matter.status !== "canceled" && matter.status !== "needs_you" ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy !== null}
                    onClick={() => void run("done", () => api.updateMatter(matter.id, { status: "done", expectedVersion: matter.version }))}
                  >
                    <CheckIcon size={12} />
                    标记完成
                  </Button>
                ) : null}
                {matter.status !== "done" && matter.status !== "canceled" ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy !== null}
                    onClick={() => void run("snooze", () => api.updateMatter(matter.id, { snoozedUntil: tomorrowMorning() }))}
                  >
                    明天再说
                  </Button>
                ) : null}
                {matter.status === "planned" || matter.status === "working" || matter.status === "waiting" ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy !== null}
                    onClick={() => void run("cancel", () => api.updateMatter(matter.id, { status: "canceled", force: true, reason: "用户先放下" }))}
                  >
                    先放下
                  </Button>
                ) : null}
                {matter.status === "done" || matter.status === "canceled" ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={busy !== null}
                    onClick={() => void run("reopen", () => api.updateMatter(matter.id, { status: "planned" }))}
                  >
                    重新打开
                  </Button>
                ) : null}
              </div>

              <div className="mt-5">
                <div className="mb-2 flex items-center justify-between">
                  <h3 className="text-[12px] font-semibold text-[var(--text-2)]">时间线</h3>
                  <span className="text-[11px] text-[var(--text-3)]">{detail?.events.length ?? 0} 条</span>
                </div>
                <div className="space-y-2">
                  {(detail?.events ?? []).slice().reverse().map((event) => (
                    <div key={event.id} className="rounded-[var(--radius-md)] border border-[var(--hairline)] px-3 py-2">
                      <div className="flex items-center gap-2 text-[11px] text-[var(--text-3)]">
                        <span className="font-medium text-[var(--text-2)]">{actorLabel(event, bots)}</span>
                        <span>·</span>
                        <span>{formatDateTime(event.at)}</span>
                        {event.untrusted ? <Badge tone="neutral">外部内容</Badge> : null}
                      </div>
                      <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                        {eventDisplayText(event)}
                      </p>
                    </div>
                  ))}
                </div>
              </div>

              {relatedTurns.length > 0 ? (
                <div className="mt-5">
                  <div className="mb-2 flex items-center justify-between">
                    <h3 className="text-[12px] font-semibold text-[var(--text-2)]">相关对话记录</h3>
                    <span className="text-[11px] text-[var(--text-3)]">仍是该助理唯一会话中的 {relatedTurns.length} 个回合</span>
                  </div>
                  <div className="space-y-2">
                    {relatedTurns.map((turn) => (
                      <div key={turn.id} className="rounded-[var(--radius-md)] border border-[var(--hairline)] px-3 py-2">
                        <div className="flex items-center gap-2 text-[11px] text-[var(--text-3)]">
                          <span>{formatDateTime(turn.at)}</span>
                        </div>
                        {turn.user ? <p className="mt-1 text-[11.5px] leading-4 text-[var(--text-3)]">{turn.user}</p> : null}
                        {turn.reply ? <p className="mt-1 whitespace-pre-wrap text-[12px] leading-5 text-[var(--text-2)]">{turn.reply}</p> : null}
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}

              {matter.links.turns.length > 0 || matter.links.delegations.length > 0 ? (
                <div className="mt-4 text-[11.5px] text-[var(--text-3)]">
                  关联进展：{matter.links.turns.length} 个回合
                  {matter.links.delegations.length > 0 ? ` · ${matter.links.delegations.length} 次委派` : ""}
                </div>
              ) : null}

              <div className="mt-5">
                <textarea
                  value={comment}
                  onChange={(event) => setComment(event.target.value)}
                  rows={2}
                  placeholder="补充一句说明…（只记录，不会打扰助理）"
                  className="field w-full resize-y rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2 text-[12px] text-[var(--text-1)] placeholder:text-[var(--text-3)] focus:outline-none"
                />
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={!comment.trim() || busy !== null}
                    onClick={() => {
                      const text = comment.trim();
                      if (!text) return;
                      setComment("");
                      void run("comment", () => api.commentMatter(matter.id, text));
                    }}
                  >
                    只记录
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={!comment.trim() || busy !== null || matter.status === "done" || matter.status === "canceled" || matter.status === "needs_you"}
                    onClick={() => {
                      const text = comment.trim();
                      if (!text) return;
                      setComment("");
                      void run("wake", () => api.wakeMatter(matter.id, text));
                    }}
                  >
                    补充并让 TA 接着办
                  </Button>
                </div>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

export function TodayPage({
  refreshToken,
  bots,
  onOpenPage,
  onError,
}: {
  refreshToken: number;
  bots: BotSummary[];
  onOpenPage: (page: PageKey) => void;
  onError: (message: string | null) => void;
}) {
  const [view, setView] = useState<TodayView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<TabKey>("needs");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [openMatterId, setOpenMatterId] = useState<string | null>(null);
  const [profileOpen, setProfileOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [gateMode, setGateMode] = useState<"open" | "standard">("open");
  const [gateBusy, setGateBusy] = useState(false);
  const initialTabChosen = useRef(false);

  const load = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [next, gate] = await Promise.all([api.today(), api.actionGateStatus().catch(() => null)]);
      setView(next);
      if (gate) setGateMode(gate.mode);
      if (!initialTabChosen.current) {
        initialTabChosen.current = true;
        if (next.counts.needsYou > 0) setTab("needs");
        else if (next.counts.following > 0) setTab("following");
      }
      setError(null);
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setError(message);
      onError(message);
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void load();
  }, [load, refreshToken]);

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 4000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const refresh = useCallback(async () => {
    await load(true);
  }, [load]);

  const answerMatter = async (entry: NeedsYouEntry, answers: Record<string, { picks?: number[]; text?: string }>) => {
    if (!entry.matterId) return;
    setBusyKey(entry.id);
    try {
      const result = await api.answerMatter(entry.matterId, { answers, answerId: "ui-" + Date.now() });
      setNotice(
        result.wakeSkipped
          ? "已回答；负责助理暂时休息，已留在“在跟进”里。"
          : result.wakeTurnId
            ? "已回答，负责助理会继续办。"
            : "已回答。",
      );
      await refresh();
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setError(message);
      onError(message);
    } finally {
      setBusyKey(null);
    }
  };

  const snoozeEntry = async (entry: NeedsYouEntry) => {
    if (!entry.matterId) return;
    setBusyKey(entry.id);
    try {
      await api.updateMatter(entry.matterId, { snoozedUntil: tomorrowMorning() });
      setNotice("好，明天早上再提醒你。");
      await refresh();
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setError(message);
    } finally {
      setBusyKey(null);
    }
  };

  const openEntry = (entry: NeedsYouEntry) => {
    if (entry.source === "matter" && entry.matterId) {
      setOpenMatterId(entry.matterId);
      return;
    }
    if (entry.source === "fact_proposal") {
      onOpenPage("memory");
      return;
    }
    if (entry.source === "vault_proposal") {
      onOpenPage("vault");
      return;
    }
    if (entry.source === "inbox") {
      setTab("notices");
      return;
    }
  };

  const counts = view?.counts;
  const sections: Array<{ key: TabKey; label: string; count: number }> = useMemo(
    () => [
      { key: "needs", label: "等你决定", count: counts?.needsYou ?? 0 },
      { key: "following", label: "在跟进", count: counts?.following ?? 0 },
      { key: "suggestions", label: "建议", count: counts?.suggestions ?? 0 },
      { key: "notices", label: "通知", count: counts?.unreadNotices ?? 0 },
    ],
    [counts?.needsYou, counts?.following, counts?.suggestions, counts?.unreadNotices],
  );

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="today-page">
      <PageHeader
        icon={<InboxIcon size={16} />}
        title="今天"
        hideSubtitleOnMobile
        subtitle={view ? `${view.digest.summary ?? ""}` : "等你决定、在跟进和助理的新消息"}
        actions={
          <>
            <Button
              size="sm"
              variant="secondary"
              disabled={gateBusy}
              title={
                gateMode === "open"
                  ? "当前全部放开：助理执行动作前不再询问。点击切换为“高风险先问”。"
                  : "当前标准模式：对外发送、花钱、删除等高风险动作会先进入“等你决定”。点击切换为“全部放开”。"
              }
              onClick={() => {
                const next = gateMode === "open" ? "standard" : "open";
                setGateBusy(true);
                void api.setActionGateMode(next)
                  .then((result) => {
                    setGateMode(result.mode);
                    setNotice(result.mode === "open" ? "已切换为全部放开：动作不再先询问。" : "已切换为标准模式：高风险动作会先询问你。");
                    return refresh();
                  })
                  .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : String(caught)))
                  .finally(() => setGateBusy(false));
              }}
            >
              {gateMode === "open" ? "门禁：全部放开" : "门禁：高风险先问"}
            </Button>
            <Button size="sm" variant="secondary" onClick={() => setProfileOpen(true)}>
              个人档案
            </Button>
            <Button size="sm" variant="ghost" onClick={() => void refresh()} disabled={loading}>
              刷新
            </Button>
          </>
        }
      />
      <PageContent>
        {notice ? (
          <div className="mb-3 rounded-[var(--radius-md)] border border-[var(--accent)]/30 bg-[color-mix(in_srgb,var(--accent)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--text-1)]">
            {notice}
          </div>
        ) : null}
        {error ? (
          <div className="mb-3 rounded-[var(--radius-md)] border border-[var(--danger)]/30 px-3 py-2 text-[12px] text-[var(--danger)]">
            读取失败：{error}
            <button type="button" className="ml-2 underline" onClick={() => void load()}>重试</button>
          </div>
        ) : null}

        {view?.digest ? (
          <Card className="mb-4 p-3.5">
            <div className="flex items-start gap-3">
              <div className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] text-[var(--accent)]">
                <SparkleIcon size={15} />
              </div>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <h2 className="text-[13px] font-semibold text-[var(--text-1)]">主助理简报</h2>
                  <span className="text-[11px] text-[var(--text-3)]">{view.digest.date}</span>
                </div>
                <p className="mt-1 text-[12.5px] leading-5 text-[var(--text-2)]">{view.digest.summary}</p>
                <DigestSettingsEditor
                  settings={view.digestSettings}
                  onSaved={async (message) => {
                    setNotice(message);
                    await load(true);
                  }}
                />
              </div>
            </div>
          </Card>
        ) : null}

        <div className="mb-4 flex flex-wrap gap-1.5" role="tablist" aria-label="今天分类">
          {sections.map((section) => (
            <button
              key={section.key}
              type="button"
              role="tab"
              aria-selected={tab === section.key}
              onClick={() => setTab(section.key)}
              className={
                "inline-flex items-center gap-1.5 rounded-full border px-3 py-1.5 text-[12px] transition " +
                (tab === section.key
                  ? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] font-medium text-[var(--text-1)]"
                  : "border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-2)] hover:bg-[var(--surface-2)]")
              }
            >
              {section.label}
              {section.count > 0 ? (
                <span className={"rounded-full px-1.5 py-px text-[10.5px] " + (tab === section.key ? "bg-[var(--accent)] text-white" : "bg-[var(--surface-2)] text-[var(--text-2)]")}>
                  {section.count}
                </span>
              ) : null}
            </button>
          ))}
        </div>

        {loading && !view ? (
          <div className="py-12 text-center text-[12px] text-[var(--text-3)]">正在整理今天的事情…</div>
        ) : null}

        {view && tab === "needs" ? (
          view.needsYou.length === 0 ? (
            <div className="rounded-[var(--radius-lg)] border border-dashed border-[var(--hairline-strong)] px-4 py-12 text-center text-[12px] leading-6 text-[var(--text-3)]">
              现在没有需要你拍板的事，可以安心忙别的。
            </div>
          ) : (
            <div className="space-y-3">
              {view.needsYou.map((entry) => {
                const bot = botOf(bots, entry.botId);
                const isMatter = entry.source === "matter";
                return (
                  <Card key={entry.id} className="p-3.5">
                    <div className="flex items-start gap-3">
                      {bot ? (
                        <BotAvatar name={bot.name} seed={bot.id} avatar={bot.avatar} size={30} />
                      ) : (
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--text-2)]">
                          <InboxIcon size={14} />
                        </div>
                      )}
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-3)]">
                          <span className="font-medium text-[var(--text-2)]">{botLabel(bots, entry.botId, entry.botName)}</span>
                          <Badge tone={entry.source === "matter" ? "warning" : "neutral"}>{entry.source === "matter" ? "决定" : entry.source === "action" ? "动作确认" : entry.source === "approval" || entry.source === "workflow_approval" ? "审批" : entry.source === "fact_proposal" || entry.source === "vault_proposal" || entry.source === "profile_proposal" ? "提案" : "待处理"}</Badge>
                          <span>{formatRelativeTime(entry.createdAt)}</span>
                          {entry.expiresAt ? <span>· 约 {Math.max(1, Math.ceil((entry.expiresAt - view.generatedAt) / 60000))} 分钟内有效</span> : null}
                        </div>
                        <h3 className="mt-1 break-words text-[13.5px] font-semibold text-[var(--text-1)]">{entry.title}</h3>
                        {entry.summary && entry.summary !== entry.title ? (
                          <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">{entry.summary}</p>
                        ) : null}

                        {isMatter ? (
                          <AnswerForm
                            entry={entry}
                            busy={busyKey === entry.id}
                            onSubmit={(answers) => answerMatter(entry, answers)}
                            onSnooze={() => void snoozeEntry(entry)}
                            onOpen={() => openEntry(entry)}
                          />
                        ) : (
                          <div className="mt-3 flex flex-wrap items-center gap-2">
                            {entry.source === "approval" || entry.source === "workflow_approval" || entry.source === "action" ? (
                              <>
                                <Button
                                  size="sm"
                                  variant="primary"
                                  disabled={busyKey === entry.id}
                                  onClick={() => {
                                    setBusyKey(entry.id);
                                    const action = entry.source === "action"
                                      ? api.decideActionRequest(entry.sourceId, true)
                                      : api.resolveApproval(entry.sourceId, true);
                                    void action
                                      .then(() => {
                                        setNotice(
                                          entry.source === "action"
                                            ? "已确认执行，助理正在继续处理，结果会出现在对话里。"
                                            : "已同意，工作流继续执行。",
                                        );
                                        return refresh();
                                      })
                                      .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : String(caught)))
                                      .finally(() => setBusyKey(null));
                                  }}
                                >
                                  {entry.source === "action" ? "确认执行" : "同意"}
                                </Button>
                                <Button
                                  size="sm"
                                  variant="secondary"
                                  disabled={busyKey === entry.id}
                                  onClick={() => {
                                    setBusyKey(entry.id);
                                    const action = entry.source === "action"
                                      ? api.decideActionRequest(entry.sourceId, false)
                                      : api.resolveApproval(entry.sourceId, false);
                                    void action
                                      .then(() => {
                                        setNotice(
                                          entry.source === "action"
                                            ? "已取消，本次动作不会执行。"
                                            : "已拒绝，工作流按设置继续或结束。",
                                        );
                                        return refresh();
                                      })
                                      .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : String(caught)))
                                      .finally(() => setBusyKey(null));
                                  }}
                                >
                                  {entry.source === "action" ? "先不执行" : "拒绝"}
                                </Button>
                              </>
                            ) : (
                              <Button size="sm" variant="primary" onClick={() => openEntry(entry)}>
                                {entry.source === "fact_proposal" ? "去审核" : entry.source === "vault_proposal" ? "去确认" : "查看"}
                              </Button>
                            )}
                            {entry.source === "profile_proposal" ? (
                              <>
                                <Button
                                  size="sm"
                                  variant="primary"
                                  disabled={busyKey === entry.id}
                                  onClick={() => {
                                    setBusyKey(entry.id);
                                    void api.decideProfileProposal(entry.sourceId, true)
                                      .then(() => { setNotice("已写入个人档案。"); return refresh(); })
                                      .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : String(caught)))
                                      .finally(() => setBusyKey(null));
                                  }}
                                >
                                  记住
                                </Button>
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  disabled={busyKey === entry.id}
                                  onClick={() => {
                                    setBusyKey(entry.id);
                                    void api.decideProfileProposal(entry.sourceId, false)
                                      .then(() => { setNotice("已忽略这条档案建议。"); return refresh(); })
                                      .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : String(caught)))
                                      .finally(() => setBusyKey(null));
                                  }}
                                >
                                  忽略
                                </Button>
                              </>
                            ) : entry.source !== "approval" && entry.source !== "workflow_approval" && entry.source !== "action" ? (
                              <Button size="sm" variant="ghost" onClick={() => openEntry(entry)}>详情</Button>
                            ) : null}
                          </div>
                        )}
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          )
        ) : null}

        {view && tab === "following" ? (
          view.following.length === 0 ? (
            <div className="rounded-[var(--radius-lg)] border border-dashed border-[var(--hairline-strong)] px-4 py-12 text-center text-[12px] leading-6 text-[var(--text-3)]">
              还没有在跟进的事。跟主助理说“帮我记着……”就会出现在这里。
            </div>
          ) : (
            <div className="space-y-2.5">
              {view.following.map((item) => {
                const due = isDue(item);
                return (
                  <Card key={item.id} className="p-3.5">
                    <div className="flex items-start gap-3">
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-[11px] text-[var(--text-3)]">#{item.number}</span>
                          <button
                            type="button"
                            onClick={() => setOpenMatterId(item.id)}
                            className="min-w-0 truncate text-left text-[13px] font-semibold text-[var(--text-1)] hover:underline"
                          >
                            {item.title}
                          </button>
                          <Badge tone={STATUS_TONE[item.status]}>{STATUS_LABEL[item.status]}</Badge>
                          {due ? <Badge tone="warning">该跟进了</Badge> : null}
                          {item.staleDays ? <Badge tone="neutral">停滞 {item.staleDays} 天</Badge> : null}
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11.5px] text-[var(--text-3)]">
                          <span>{item.assignee.kind === "owner" ? "我在跟进" : botLabel(bots, item.assignee.botId)}</span>
                          <span>·</span>
                          <span>{item.status === "waiting" && item.wait ? `在等：${item.wait.reason}` : `最近进展 ${formatRelativeTime(item.lastActivityAt)}`}</span>
                          {item.followUpAt ? <span>· 下次跟进 {formatDateTime(item.followUpAt)}</span> : null}
                        </div>
                      </div>
                      <div className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={busyKey === item.id || item.assignee.kind === "owner"}
                          onClick={() => {
                            setBusyKey(item.id);
                            void api.wakeMatter(item.id)
                              .then(() => refresh())
                              .catch((caught: unknown) => {
                                const message = caught instanceof Error ? caught.message : String(caught);
                                setError(message);
                                onError(message);
                              })
                              .finally(() => setBusyKey(null));
                          }}
                        >
                          问一下
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setOpenMatterId(item.id)}>详情</Button>
                      </div>
                    </div>
                  </Card>
                );
              })}
            </div>
          )
        ) : null}

        {view && tab === "suggestions" ? (
          view.suggestions.length === 0 ? (
            <div className="rounded-[var(--radius-lg)] border border-dashed border-[var(--hairline-strong)] px-4 py-12 text-center text-[12px] leading-6 text-[var(--text-3)]">
              助理们暂时没有新的建议。
            </div>
          ) : (
            <div className="space-y-2.5">
              {view.suggestions.map((suggestion) => (
                <Card key={suggestion.id} className="p-3.5">
                  <div className="flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-3)]">
                    <span className="font-medium text-[var(--text-2)]">{botLabel(bots, suggestion.botId)}</span>
                    <Badge tone="neutral">建议</Badge>
                    <span>{formatRelativeTime(suggestion.updatedAt)}</span>
                  </div>
                  <h3 className="mt-1 text-[13px] font-semibold text-[var(--text-1)]">{suggestion.title}</h3>
                  <p className="mt-1 whitespace-pre-wrap text-[12px] leading-5 text-[var(--text-2)]">{suggestion.detail}</p>
                  {suggestion.reason ? <p className="mt-1 text-[11.5px] text-[var(--text-3)]">理由：{suggestion.reason}</p> : null}
                  <div className="mt-3 flex flex-wrap gap-2">
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={busyKey === suggestion.id}
                      onClick={() => {
                        setBusyKey(suggestion.id);
                        void api.acceptProactiveSuggestion(suggestion.botId, suggestion.id)
                          .then(() => refresh())
                          .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : String(caught)))
                          .finally(() => setBusyKey(null));
                      }}
                    >
                      {suggestion.prompt ? "让主助理处理" : "知道了"}
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busyKey === suggestion.id}
                      onClick={() => {
                        setBusyKey(suggestion.id);
                        void api.dismissProactiveSuggestion(suggestion.botId, suggestion.id)
                          .then(() => refresh())
                          .catch((caught: unknown) => setError(caught instanceof Error ? caught.message : String(caught)))
                          .finally(() => setBusyKey(null));
                      }}
                    >
                      忽略
                    </Button>
                  </div>
                </Card>
              ))}
            </div>
          )
        ) : null}

        {view && tab === "notices" ? (
          view.notifications.length === 0 ? (
            <div className="rounded-[var(--radius-lg)] border border-dashed border-[var(--hairline-strong)] px-4 py-12 text-center text-[12px] leading-6 text-[var(--text-3)]">
              还没有通知。
            </div>
          ) : (
            <div className="space-y-2">
              {view.notifications.map((entry) => (
                <div key={entry.id} className="flex items-start gap-3 rounded-[var(--radius-md)] border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5">
                  <div className={"mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full " + (entry.read ? "bg-transparent" : "bg-[var(--accent)]")} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-3)]">
                      <span className="font-medium text-[var(--text-2)]">{entry.botName || botLabel(bots, entry.botId)}</span>
                      <span>{formatRelativeTime(entry.createdAt)}</span>
                    </div>
                    <div className="mt-0.5 text-[12.5px] font-medium text-[var(--text-1)]">{entry.title}</div>
                    {entry.detail ? <p className="mt-0.5 whitespace-pre-wrap text-[12px] leading-5 text-[var(--text-2)]">{entry.detail}</p> : null}
                  </div>
                  {!entry.read ? (
                    <button
                      type="button"
                      className="shrink-0 text-[11.5px] text-[var(--text-3)] hover:text-[var(--text-1)]"
                      onClick={() => void api.markInboxRead({ id: entry.id }).then(() => refresh()).catch(() => undefined)}
                    >
                      已读
                    </button>
                  ) : null}
                </div>
              ))}
              <div className="pt-1">
                <Button size="sm" variant="ghost" onClick={() => onOpenPage("inbox")}>
                  打开完整收件箱与建议
                </Button>
              </div>
            </div>
          )
        ) : null}
      </PageContent>

      {profileOpen ? (
        <ProfileDrawer onClose={() => setProfileOpen(false)} onChanged={() => void refresh()} />
      ) : null}
      {openMatterId ? (
        <MatterDrawer
          matterId={openMatterId}
          bots={bots}
          onClose={() => setOpenMatterId(null)}
          onChanged={() => void refresh()}
          onError={(message) => {
            if (message) setError(message);
          }}
          refreshToken={refreshToken}
        />
      ) : null}
    </div>
  );
}
