import { useEffect, useState } from "react";
import type { MatterQuestion } from "@hl/contracts";
import { Check, Clock } from "lucide-react";
import { Button, Input, cn } from "../../ui/kit/index.ts";

export type AnswerMap = Record<string, { picks?: number[]; text?: string }>;

interface Draft {
  picks: number[];
  text: string;
}

export function AnswerForm({
  question,
  busy = false,
  onSubmit,
  onSnooze,
  onOpen,
}: {
  question?: MatterQuestion;
  busy?: boolean;
  onSubmit: (answers: AnswerMap) => Promise<void>;
  onSnooze?: () => void;
  onOpen?: () => void;
}) {
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [submitting, setSubmitting] = useState(false);
  const questions = question?.questions ?? [];

  useEffect(() => {
    setDrafts({});
  }, [question?.id]);

  if (!question || questions.length === 0) {
    return (
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {onOpen ? (
          <Button size="sm" variant="primary" onClick={onOpen}>
            查看详情
          </Button>
        ) : null}
        {onSnooze ? (
          <Button size="sm" variant="ghost" disabled={busy} onClick={onSnooze}>
            晚点再说
          </Button>
        ) : null}
      </div>
    );
  }

  const draftOf = (qid: string): Draft => drafts[qid] ?? { picks: [], text: "" };
  const pendingQuestions = questions.filter((item) => !question.answers?.[item.id]);
  const complete = pendingQuestions.every((item) => {
    const draft = draftOf(item.id);
    return draft.picks.length > 0 || draft.text.trim().length > 0;
  });

  const submit = async (override?: AnswerMap) => {
    if (submitting || busy) return;
    setSubmitting(true);
    try {
      const answers: AnswerMap = {};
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
        <p className="whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">{question.context}</p>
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
            <div
              key={item.id}
              className="rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)]/40 p-2.5"
            >
              <div className="text-[12px] text-[var(--text-2)]">
                {questions.length > 1 ? `${questionIndex + 1}. ` : ""}
                {item.prompt}
              </div>
              <div className="mt-1 inline-flex items-center gap-1.5 text-[11.5px] text-[var(--success)]">
                <Check size={12} />
                已回答{text ? `：${text}` : ""}
              </div>
            </div>
          );
        }
        return (
          <div
            key={item.id}
            className="rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)]/60 p-2.5"
          >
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
                      className={cn(
                        "rounded-full border px-2.5 py-1 text-left text-[12px] transition disabled:opacity-50",
                        picked
                          ? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[var(--text-1)]"
                          : option.recommended
                            ? "border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-1)] hover:border-[var(--accent)]"
                            : "border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-2)] hover:border-[var(--hairline-strong)]",
                      )}
                    >
                      {option.label}
                      {option.recommended ? (
                        <span className="ml-1 text-[10.5px] font-semibold text-[var(--accent)]">
                          推荐
                        </span>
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
                    <div key={option.label}>
                      {option.label}：{option.detail}
                    </div>
                  ))}
              </div>
            ) : null}
            {!singleQuick ? (
              <Input
                value={draft.text}
                onChange={(event) =>
                  setDrafts((current) => ({
                    ...current,
                    [item.id]: {
                      ...(current[item.id] ?? { picks: [], text: "" }),
                      text: event.target.value,
                    },
                  }))
                }
                placeholder={item.options.length > 0 ? "或者自己回答…" : "写下你的回答…"}
                disabled={submitting || busy}
                className="mt-2 h-8 text-[12px]"
              />
            ) : null}
          </div>
        );
      })}
      <div className="flex flex-wrap items-center gap-2">
        {!singleQuick ? (
          <Button
            size="sm"
            variant="primary"
            loading={submitting}
            disabled={!complete || submitting || busy}
            onClick={() => void submit()}
          >
            提交回答
          </Button>
        ) : null}
        {onSnooze ? (
          <Button size="sm" variant="ghost" disabled={submitting || busy} onClick={onSnooze} icon={<Clock size={12} />}>
            晚点再说
          </Button>
        ) : null}
        {onOpen ? (
          <Button size="sm" variant="ghost" onClick={onOpen}>
            查看详情
          </Button>
        ) : null}
      </div>
    </div>
  );
}
