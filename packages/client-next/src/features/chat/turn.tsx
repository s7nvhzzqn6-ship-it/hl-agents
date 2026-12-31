import { memo, useEffect, useMemo, useState } from "react";
import { delegationBriefOf, type PlanView, type TurnView } from "@hl/contracts";
import {
  AlertCircle,
  ChevronDown,
  ListChecks,
  ListTree,
  Pencil,
  Quote,
  RotateCcw,
} from "lucide-react";
import { Avatar, Badge, Button, Spinner, cn } from "../../ui/kit/index.ts";
import { CopyButton } from "./components.tsx";
import { ArtifactCard } from "./content/artifact-card.tsx";
import { AttachmentChip } from "./content/attachment-chip.tsx";
import { botIdFromArtifactUrl, cleanAssistantMarkdown, type ArtifactRef } from "./content/artifacts.ts";
import { MatterDelegationDetails } from "./content/delegation-details.tsx";
import { RichMarkdown } from "./content/markdown.tsx";
import { ExecutionTrace } from "./execution-trace.tsx";
import { errorLabel, formatClock, isInternalTraceTool, isSystemInputTurn, turnUserText } from "./helpers.ts";

function matterKindLabel(kind: TurnView["matterKind"]): string {
  if (kind === "answer") return "你的回答";
  if (kind === "wake") return "继续跟进";
  if (kind === "synthesis") return "进展汇总";
  return "事项";
}

function PlanBlock({ plan }: { plan: PlanView }) {
  const done = plan.steps.filter((step) => step.status === "done").length;
  return (
    <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-3 py-2.5">
      <div className="mb-1.5 flex items-center justify-between gap-3 text-[11.5px] text-[var(--text-3)]">
        <span className="inline-flex items-center gap-1.5">
          <ListChecks size={12} />
          执行计划
        </span>
        <span className="tabular-nums">
          {done}/{plan.steps.length} 完成
        </span>
      </div>
      <ol className="flex flex-col gap-1">
        {plan.steps.map((step, index) => (
          <li key={index} className="flex items-start gap-2 text-[12.5px] leading-5">
            <span
              className={cn(
                "mt-[3px] flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border text-[10px]",
                step.status === "done"
                  ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-700"
                  : step.status === "in_progress"
                    ? "border-amber-500/60 bg-amber-500/15 text-amber-700"
                    : "border-[var(--hairline-strong)] text-transparent",
              )}
              aria-hidden="true"
            >
              {step.status === "done" ? "✓" : step.status === "in_progress" ? "…" : ""}
            </span>
            <span
              className={cn(
                step.status === "done"
                  ? "text-[var(--text-3)] line-through"
                  : step.status === "in_progress"
                    ? "font-medium text-[var(--text-1)]"
                    : "text-[var(--text-2)]",
              )}
            >
              {step.text}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

function durationText(turn: TurnView): string | null {
  if (!turn.endedAt || turn.endedAt < turn.startedAt) return null;
  const seconds = Math.max(1, Math.round((turn.endedAt - turn.startedAt) / 1000));
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest > 0 ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`;
}

function metaText(turn: TurnView, steps: number): string | null {
  const parts: string[] = [];
  const rounds = turn.rounds ?? turn.steps;
  if (rounds && rounds > 0) parts.push(`${rounds} 轮`);
  if (steps > 0) parts.push(`${steps} 步`);
  const duration = durationText(turn);
  if (duration) parts.push(`耗时 ${duration}`);
  const usage = turn.usage;
  if (
    duration &&
    turn.endedAt &&
    turn.endedAt > turn.startedAt &&
    turn.status !== "running" &&
    usage &&
    usage.outputTokens > 0
  ) {
    const seconds = (turn.endedAt - turn.startedAt) / 1000;
    const rate = usage.outputTokens / Math.max(seconds, 0.001);
    const rateText = rate >= 100 ? String(Math.round(rate)) : rate.toFixed(1);
    parts.push(`${rateText} token/s`);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}

export interface TurnItemProps {
  turn: TurnView;
  botName: string;
  botId: string;
  active?: boolean;
  sourceBotName?: string;
  onEdit?: (turn: TurnView, input: string) => void;
  onRegenerate?: (turn: TurnView) => void;
  onQuote?: (text: string) => void;
  onOpenArtifact?: (file: ArtifactRef) => void;
}

export const TurnItem = memo(function TurnItem({
  turn,
  botName,
  botId,
  sourceBotName,
  onEdit,
  onRegenerate,
  onQuote,
  onOpenArtifact,
}: TurnItemProps) {
  const running = turn.status === "running";
  const queued = Boolean(turn.queued);
  const visibleTools = useMemo(
    () => (turn.tools ?? []).filter((tool) => !isInternalTraceTool(tool.name)),
    [turn.tools],
  );
  const content = turn.assistant?.content ?? "";
  const thinking = turn.assistant?.thinking ?? "";
  const hasRunningTool = visibleTools.some((tool) => tool.state === "running");
  const waitingSubagent = visibleTools.some(
    (tool) => tool.name === "delegate_task" && tool.state === "running",
  );
  const working = running && !queued && !turn.forwardedTo && !content && !hasRunningTool;
  const replyText = useMemo(() => cleanAssistantMarkdown(content), [content]);
  const forwardedBrief = useMemo(
    () => (turn.forwardedBy ? delegationBriefOf(turn) : null),
    [turn],
  );
  const rawUserText = turnUserText(turn);
  const userText = forwardedBrief?.task ?? rawUserText;
  const systemInput = isSystemInputTurn(turn);
  const matterTitle = turn.matterTitle?.trim() || turn.displayInput?.trim() || "";
  const [thinkingOpen, setThinkingOpen] = useState(false);
  const [matterOpen, setMatterOpen] = useState(false);
  const [forwardedOpen, setForwardedOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(userText);

  useEffect(() => {
    setEditDraft(userText);
    setEditing(false);
  }, [turn.id, userText]);

  const meta = metaText(turn, visibleTools.length);

  return (
    <article id={"turn-" + turn.id} className="group flex flex-col gap-2.5">
      {turn.matterId || turn.matterKind ? (
        <div className="flex min-w-0 flex-col">
          <div className="flex min-w-0 items-start gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-1.5">
            <span className="mt-px shrink-0 rounded-full bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--accent)]">
              {matterKindLabel(turn.matterKind)}
            </span>
            {matterTitle ? (
              <span
                className="line-clamp-2 min-w-0 flex-1 break-words text-[11.5px] leading-5 text-[var(--text-2)]"
                title={matterTitle}
              >
                {matterTitle}
              </span>
            ) : null}
            {turn.matterId ? (
              <button
                type="button"
                aria-expanded={matterOpen}
                onClick={() => setMatterOpen((value) => !value)}
                className={cn(
                  "mt-px inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--hairline)] px-2 py-0.5 text-[10.5px] transition-colors duration-200 hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]",
                  matterOpen ? "text-[var(--accent)]" : "text-[var(--text-2)]",
                )}
              >
                <ListTree size={11} />
                {matterOpen ? "收起详情" : "查看委托详情"}
                <ChevronDown
                  size={11}
                  className={cn("transition-transform duration-300", matterOpen && "rotate-180")}
                />
              </button>
            ) : null}
          </div>
          {turn.matterId ? (
            <div
              className="hl-disclosure"
              data-open={matterOpen ? "true" : "false"}
              aria-hidden={!matterOpen}
            >
              <div className="hl-disclosure-inner">
                <MatterDelegationDetails matterId={turn.matterId} botId={turn.botId} open={matterOpen} />
              </div>
            </div>
          ) : null}
        </div>
      ) : systemInput ? (
        <div className="flex min-w-0 items-center gap-1.5">
          <span className="shrink-0 rounded-full border border-[var(--hairline)] bg-[var(--surface-2)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-2)]">
            自动处理
          </span>
          {rawUserText ? (
            <span className="min-w-0 truncate text-[11.5px] text-[var(--text-3)]" title={rawUserText}>
              {rawUserText}
            </span>
          ) : null}
        </div>
      ) : null}
      {turn.forwardedBy ? (
        <div className="overflow-hidden rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] text-[11.5px]">
          <button
            type="button"
            aria-expanded={forwardedOpen}
            onClick={() => setForwardedOpen((value) => !value)}
            className="flex w-full min-w-0 items-center gap-1.5 px-2.5 py-2 text-left text-[var(--text-3)] transition-colors duration-200 hover:bg-[color-mix(in_srgb,var(--text-1)_3%,transparent)]"
          >
            <ChevronDown
              size={12}
              className={cn(
                "shrink-0 transition-transform duration-300",
                forwardedOpen && "rotate-180",
              )}
            />
            <span className="min-w-0 truncate">
              来自 {forwardedBrief?.source || sourceBotName || turn.forwardedBy} 的委托
            </span>
            <span
              className={cn(
                "ml-auto shrink-0 text-[10.5px] transition-colors duration-200",
                forwardedOpen ? "text-[var(--accent)]" : "text-[var(--text-3)]",
              )}
            >
              {forwardedOpen ? "收起" : "查看委托内容"}
            </span>
          </button>
          <div
            className="hl-disclosure hl-disclosure-tight"
            data-open={forwardedOpen ? "true" : "false"}
            aria-hidden={!forwardedOpen}
          >
            <div className="hl-disclosure-inner">
              <div className="space-y-2 border-t border-[var(--hairline)] px-2.5 py-2.5 text-[var(--text-2)]">
                <div>
                  <div className="text-[10.5px] font-medium text-[var(--text-3)]">委托任务</div>
                  <RichMarkdown
                    text={forwardedBrief?.task || rawUserText}
                    botId={botId}
                    className="mt-0.5 text-[12.5px]"
                  />
                </div>
                {forwardedBrief?.context ? (
                  <div>
                    <div className="text-[10.5px] font-medium text-[var(--text-3)]">补充说明</div>
                    <RichMarkdown
                      text={forwardedBrief.context}
                      botId={botId}
                      className="mt-0.5 text-[12.5px]"
                    />
                  </div>
                ) : null}
                {forwardedBrief?.background ? (
                  <div>
                    <div className="text-[10.5px] font-medium text-[var(--text-3)]">用户背景</div>
                    <RichMarkdown
                      text={forwardedBrief.background}
                      botId={botId}
                      className="mt-0.5 text-[12.5px]"
                    />
                  </div>
                ) : null}
              </div>
            </div>
          </div>
        </div>
      ) : null}
      <div className="flex flex-col items-end gap-1.5">
        {!systemInput && userText ? (
          <div className="flex max-w-[88%] items-end gap-1 sm:max-w-[78%]">
            <CopyButton
              text={userText}
              label="复制消息"
              className="mb-1 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 sm:opacity-40 pointer-coarse:opacity-100 mobile:opacity-100"
            />
            <div className="min-w-0 whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-[var(--surface-2)] px-3.5 py-2.5 text-[13.5px] leading-6 text-[var(--text-1)] mobile:text-[15px] mobile:leading-[1.7]">
              {userText}
            </div>
          </div>
        ) : null}
        {turn.user.attachments && turn.user.attachments.length > 0 ? (
          <div className="flex max-w-[88%] flex-wrap justify-end gap-1.5 sm:max-w-[78%]">
            {turn.user.attachments.map((attachment) => (
              <AttachmentChip
                key={attachment.id}
                botId={turn.botId}
                attachment={attachment}
                expanded
              />
            ))}
          </div>
        ) : null}
        {editing && onEdit ? (
          <div className="w-full max-w-[88%] rounded-2xl border border-[var(--hairline-strong)] bg-[var(--surface-1)] p-2.5 shadow-[var(--shadow-1)] sm:max-w-[78%]">
            <textarea
              value={editDraft}
              onChange={(event) => setEditDraft(event.target.value)}
              rows={3}
              aria-label="编辑这条消息"
              className="w-full resize-none bg-transparent text-[13px] leading-6 text-[var(--text-1)] outline-none"
            />
            <div className="mt-2 flex justify-end gap-2">
              <Button size="xs" variant="secondary" onClick={() => setEditing(false)}>
                取消
              </Button>
              <Button
                size="xs"
                variant="primary"
                disabled={!editDraft.trim()}
                onClick={() => {
                  onEdit(turn, editDraft.trim());
                  setEditing(false);
                }}
              >
                重新发送
              </Button>
            </div>
          </div>
        ) : null}
        {(turn.userMessages ?? []).map((message) => (
          <div key={message.id} className="flex max-w-[88%] flex-col items-end gap-1 sm:max-w-[78%]">
            <span className="text-[11px] text-[var(--text-3)] mobile:text-[12px]">
              插话 · {formatClock(message.createdAt)}
            </span>
            <div className="flex max-w-full items-end gap-1">
              <CopyButton text={message.content} label="复制消息" className="mb-1" />
              <div className="min-w-0 whitespace-pre-wrap break-words rounded-2xl rounded-br-md bg-[var(--surface-2)] px-3.5 py-2.5 text-[13.5px] leading-6 text-[var(--text-1)] ring-1 ring-[var(--hairline)] mobile:text-[15px] mobile:leading-[1.7]">
                {message.content}
              </div>
            </div>
            {message.attachments && message.attachments.length > 0 ? (
              <div className="flex flex-wrap justify-end gap-1.5">
                {message.attachments.map((attachment) => (
                  <AttachmentChip
                    key={attachment.id}
                    botId={turn.botId}
                    attachment={attachment}
                    expanded
                  />
                ))}
              </div>
            ) : null}
          </div>
        ))}
      </div>

      <div className="flex items-start gap-2.5">
        <Avatar name={botName} seed={botId} size={28} square className="mt-0.5 mobile:hidden" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-3)] mobile:text-[12px]">
            <span className="hidden mobile:inline-flex">
              <Avatar name={botName} seed={botId} size={20} square />
            </span>
            <span className="font-medium text-[var(--text-2)]">{botName}</span>
            {turn.startedAt ? <span>{formatClock(turn.startedAt)}</span> : null}
            {turn.channel === "voice" ? <Badge tone="info">语音通话</Badge> : null}
            {queued ? <Badge tone="neutral">排队中</Badge> : null}
            {running && !queued ? (
              <Badge tone="info">
                <Spinner size={10} />
                处理中
              </Badge>
            ) : null}
            {turn.status === "failed" ? <Badge tone="danger">失败</Badge> : null}
            {turn.status === "interrupted" ? <Badge tone="warning">已中断</Badge> : null}
            {turn.status === "aborted" ? <Badge tone="neutral">已取消</Badge> : null}
            {replyText ? <CopyButton text={replyText} label="复制回复" /> : null}
          </div>
          {queued ? (
            <div className="text-[12px] leading-5 text-[var(--text-3)]">
              已接收，等待前一个任务完成后执行。
            </div>
          ) : null}
          {turn.forwardedTo ? (
            <div className="text-[12px] leading-5 text-[var(--text-3)]">
              已转交给其他助理处理。
            </div>
          ) : null}
          {turn.plan && turn.plan.steps.length > 0 && !queued ? <PlanBlock plan={turn.plan} /> : null}
          {thinking ? (
            <details
              open={thinkingOpen}
              onToggle={(event) => setThinkingOpen(event.currentTarget.open)}
              className="group rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-2 text-[12px] text-[var(--text-2)]"
            >
              <summary className="flex cursor-pointer select-none list-none items-center gap-1 text-[11.5px] text-[var(--text-3)]">
                <ChevronDown size={12} className="transition group-open:rotate-180" />
                思考过程
              </summary>
              {thinkingOpen ? (
                <div className="thin-scroll mt-1.5 max-h-56 overflow-y-auto whitespace-pre-wrap break-words leading-5">
                  {thinking}
                </div>
              ) : null}
            </details>
          ) : null}
          {visibleTools.length > 0 && !queued ? (
            <ExecutionTrace turn={{ ...turn, tools: visibleTools }} />
          ) : null}
          {replyText ? (
            <RichMarkdown
              text={replyText}
              botId={turn.botId}
              streaming={running && !queued}
            />
          ) : null}
          {running && !queued && !turn.forwardedTo && !replyText ? (
            // 固定占位高度：在“思考中”和“执行工具中”之间切换时不让布局上下跳动（避免每轮刷新界面晃动）
            <div className="flex h-5 items-center gap-1.5 py-0.5 text-[12px] leading-5 text-[var(--text-3)]">
              <Spinner size={13} />
              <span>
                {working
                  ? "思考中…"
                  : waitingSubagent
                    ? "等待子任务完成中…"
                    : hasRunningTool
                      ? "执行工具中…"
                      : "处理中…"}
              </span>
            </div>
          ) : null}
          {turn.errorCode || turn.status === "failed" ? (
            <div className="flex items-start gap-1.5 rounded-xl border border-[color-mix(in_srgb,var(--danger)_28%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-2.5 py-2 text-[12px] leading-5 text-[var(--danger)]">
              <AlertCircle size={14} className="mt-0.5 shrink-0" />
              <span className="break-words">
                {turn.errorCode ? errorLabel(turn.errorCode) : errorLabel(turn.status)}
              </span>
            </div>
          ) : null}
          {meta ? (
            <div className="text-[11px] leading-5 text-[var(--text-3)] mobile:text-[12px]">{meta}</div>
          ) : null}
          {!running && (onRegenerate || onEdit || (onQuote && replyText)) ? (
            <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
              {onRegenerate ? (
                <Button size="xs" variant="ghost" icon={<RotateCcw size={11} />} onClick={() => onRegenerate(turn)}>
                  重新生成
                </Button>
              ) : null}
              {onEdit ? (
                <Button
                  size="xs"
                  variant="ghost"
                  icon={<Pencil size={11} />}
                  onClick={() => setEditing((current) => !current)}
                >
                  编辑并重发
                </Button>
              ) : null}
              {onQuote && replyText ? (
                <Button size="xs" variant="ghost" icon={<Quote size={11} />} onClick={() => onQuote(replyText)}>
                  引用
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>

      {!running && turn.files && turn.files.length > 0 ? (
        <div className="space-y-2 pl-10 mobile:pl-0">
          {turn.files.map((file) => (
            <ArtifactCard
              key={file.path}
              file={{
                ...file,
                botId: botIdFromArtifactUrl(file, turn.botId),
                turnId: turn.id,
                ...(turn.startedAt !== undefined ? { startedAt: turn.startedAt } : {}),
              }}
              onPreview={onOpenArtifact}
            />
          ))}
        </div>
      ) : null}
      {!running && turn.changes && turn.changes.files.length > 0 ? (
        <details className="ml-10 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2 mobile:ml-0">
          <summary className="cursor-pointer list-none text-[12px] text-[var(--text-2)]">
            本轮改动 {turn.changes.files.length} 个文件
            <span className="ml-2 tabular-nums text-[11px] text-[var(--text-3)]">
              +{turn.changes.added} / -{turn.changes.removed}
            </span>
          </summary>
          <ul className="mt-2 space-y-1">
            {turn.changes.files.map((file) => (
              <li key={file.path} className="flex items-baseline gap-2 text-[11.5px] text-[var(--text-2)]">
                <span
                  className={cn(
                    "shrink-0 rounded px-1 text-[10.5px]",
                    file.status === "added"
                      ? "bg-emerald-500/10 text-emerald-700"
                      : file.status === "deleted"
                        ? "bg-rose-500/10 text-rose-700"
                        : "bg-amber-500/10 text-amber-700",
                  )}
                >
                  {file.status === "added" ? "新增" : file.status === "deleted" ? "删除" : "修改"}
                </span>
                <span className="min-w-0 break-all font-mono">{file.path}</span>
                {file.added || file.removed ? (
                  <span className="ml-auto shrink-0 tabular-nums text-[10.5px] text-[var(--text-3)]">
                    +{file.added} / -{file.removed}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
          {turn.changes.truncated ? (
            <p className="mt-2 text-[11px] text-[var(--text-3)]">改动过多，仅显示前 60 个文件。</p>
          ) : null}
        </details>
      ) : null}
    </article>
  );
});
