import { memo, useEffect, useRef, useState } from "react";
import type { BotSummary, ToolView, TurnView } from "@hl/contracts";
import { AlertCircle, Check, ChevronDown, Send, Wrench } from "lucide-react";
import { Avatar, Badge, Button, Spinner, Textarea, cn } from "../../ui/kit/index.ts";
import { MarkdownBody } from "../../ui/patterns/index.ts";
import { formatClock } from "./helpers.ts";
import type { PendingApproval } from "./use-chat-session.ts";

export function botStatusText(bot: BotSummary): string {
  if (bot.status === "retired") return "已停用";
  if (bot.status === "paused") return "已暂停";
  if (bot.runtime === "error") return "运行异常";
  if (bot.phase === "thinking") return "思考中";
  if (bot.phase === "working") return "正在处理";
  if (bot.phase === "waiting") return "等待确认";
  if (bot.runtime === "running") return "运行中";
  return "待命";
}

export function botStatusDotClass(bot: BotSummary): string {
  if (bot.status === "retired" || bot.status === "paused") return "bg-zinc-400";
  if (bot.runtime === "error") return "bg-rose-500";
  if (bot.phase === "thinking") return "bg-sky-500";
  if (bot.phase === "waiting") return "bg-amber-500";
  if (bot.phase === "working" || bot.runtime === "running") return "bg-emerald-500";
  if (bot.phase === "idle") return "bg-emerald-500";
  return "bg-emerald-500";
}

function toolIcon(state: ToolView["state"]) {
  if (state === "running") return <Spinner size={12} />;
  if (state === "error") return <AlertCircle size={13} className="text-[var(--danger)]" />;
  return <Check size={13} className="text-[var(--success)]" />;
}

function ToolSteps({ tools, active }: { tools: ToolView[]; active: boolean }) {
  const running = tools.filter((tool) => tool.state === "running");
  const errorCount = tools.filter((tool) => tool.state === "error").length;
  const [open, setOpen] = useState(active);
  const current = running[running.length - 1];

  return (
    <details
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="group rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)]"
    >
      <summary className="flex cursor-pointer select-none list-none items-center gap-1.5 px-2.5 py-1.5 text-[11.5px] text-[var(--text-3)] hover:text-[var(--text-2)]">
        {active && current ? <Spinner size={12} /> : <Wrench size={12} className="shrink-0" />}
        <span className="shrink-0 text-[var(--text-2)]">
          {active && current ? "正在执行" : `${tools.length} 个工具步骤`}
        </span>
        {active && current ? (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px]">
            {current.name}
            {current.summary ? ` · ${current.summary}` : ""}
          </span>
        ) : (
          <span className="min-w-0 flex-1" />
        )}
        {errorCount > 0 ? <Badge tone="danger">{errorCount} 个失败</Badge> : null}
        <ChevronDown
          size={12}
          className="shrink-0 transition group-open:rotate-180"
        />
      </summary>
      <div className="thin-scroll max-h-64 space-y-1.5 overflow-y-auto border-t border-[var(--hairline)] px-2.5 py-2">
        {tools.map((tool) => (
          <div key={tool.callId} className="space-y-1 text-[11.5px]">
            <div className="flex items-center gap-1.5">
              <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                {toolIcon(tool.state)}
              </span>
              <span className="shrink-0 font-mono text-[var(--text-1)]">{tool.name}</span>
              {tool.summary ? (
                <span className="min-w-0 truncate text-[var(--text-3)]">{tool.summary}</span>
              ) : null}
              {tool.state === "error" && tool.errorCode ? (
                <Badge tone="danger" className="ml-auto">
                  {tool.errorCode}
                </Badge>
              ) : null}
            </div>
            {tool.preview ? (
              <pre className="ml-5 max-h-28 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[var(--surface-2)] px-2 py-1 font-mono text-[11px] leading-4 text-[var(--text-2)]">
                {tool.preview}
              </pre>
            ) : null}
          </div>
        ))}
      </div>
    </details>
  );
}

export const TurnItem = memo(function TurnItem({
  turn,
  botName,
  botId,
}: {
  turn: TurnView;
  botName: string;
  botId: string;
}) {
  const running = turn.status === "running";
  const queued = Boolean(turn.queued);
  const tools = turn.tools ?? [];
  const content = turn.assistant?.content ?? "";
  const thinking = turn.assistant?.thinking ?? "";
  const hasRunningTool = tools.some((tool) => tool.state === "running");
  const working = running && !queued && !turn.forwardedTo && !content && !hasRunningTool;
  const userMessages = [turn.user, ...(turn.userMessages ?? [])];

  return (
    <div className="flex flex-col gap-2.5">
      {userMessages.map((message) => (
        <div key={message.id} className="flex justify-end">
          <div className="max-w-[88%] rounded-2xl rounded-br-md bg-[var(--surface-2)] px-3.5 py-2.5 text-[13.5px] leading-6 text-[var(--text-1)] sm:max-w-[78%]">
            <div className="whitespace-pre-wrap break-words">{message.content}</div>
            {message.attachments?.length ? (
              <div className="mt-1.5 flex flex-wrap gap-1">
                {message.attachments.map((attachment) => (
                  <span
                    key={attachment.id}
                    className="max-w-[200px] truncate rounded-md border border-[var(--hairline)] bg-[var(--surface-1)] px-1.5 py-0.5 text-[11px] text-[var(--text-2)]"
                  >
                    {attachment.name}
                  </span>
                ))}
              </div>
            ) : null}
          </div>
        </div>
      ))}
      <div className="flex items-start gap-2.5">
        <Avatar name={botName} seed={botId} size={28} square className="mt-0.5" />
        <div className="min-w-0 flex-1 space-y-1.5">
          <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-3)]">
            <span className="font-medium text-[var(--text-2)]">{botName}</span>
            {turn.startedAt ? <span>{formatClock(turn.startedAt)}</span> : null}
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
          {thinking ? (
            <details className="group rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 py-2 text-[12px] text-[var(--text-2)]">
              <summary className="flex cursor-pointer select-none list-none items-center gap-1 text-[11.5px] text-[var(--text-3)]">
                <ChevronDown size={12} className="transition group-open:rotate-180" />
                思考过程
              </summary>
              <div className="thin-scroll mt-1.5 max-h-56 overflow-y-auto whitespace-pre-wrap break-words leading-5">
                {thinking}
              </div>
            </details>
          ) : null}
          {tools.length > 0 ? <ToolSteps tools={tools} active={running && !queued} /> : null}
          {content ? (
            <MarkdownBody text={content} streaming={running && !queued} />
          ) : null}
          {working ? (
            <div className="flex items-center gap-1.5 py-0.5 text-[12px] text-[var(--text-3)]">
              <Spinner size={13} />
              思考中…
            </div>
          ) : null}
          {turn.errorCode || turn.status === "failed" ? (
            <div className="flex items-start gap-1.5 rounded-xl border border-[color-mix(in_srgb,var(--danger)_28%,transparent)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-2.5 py-2 text-[12px] leading-5 text-[var(--danger)]">
              <AlertCircle size={14} className="mt-0.5 shrink-0" />
              <span className="break-words">
                {turn.errorCode ? `执行出错：${turn.errorCode}` : "本轮执行失败"}
              </span>
            </div>
          ) : null}
        </div>
      </div>
    </div>
  );
});

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) + "…" : value;
}

export function ApprovalCard({
  approval,
  onResolve,
}: {
  approval: PendingApproval;
  onResolve: (id: string, approved: boolean) => Promise<void>;
}) {
  const [pending, setPending] = useState<boolean | null>(null);

  const handle = async (approved: boolean): Promise<void> => {
    if (pending !== null) return;
    setPending(approved);
    try {
      await onResolve(approval.id, approved);
    } finally {
      setPending(null);
    }
  };

  return (
    <div className="rounded-xl border border-[color-mix(in_srgb,var(--warning)_35%,transparent)] bg-[color-mix(in_srgb,var(--warning)_8%,var(--surface-1))] p-3 shadow-[var(--shadow-1)]">
      <div className="flex flex-wrap items-center gap-1.5">
        <Badge tone="warning">需要确认</Badge>
        <span className="min-w-0 truncate text-[12.5px] font-medium text-[var(--text-1)]">
          {approval.title || approval.tool}
        </span>
        {approval.risk ? <Badge tone="outline">风险：{approval.risk}</Badge> : null}
      </div>
      {approval.context ? (
        <div className="mt-1 text-[12px] leading-5 text-[var(--text-2)]">{approval.context}</div>
      ) : null}
      <div className="mt-1 text-[11px] font-mono text-[var(--text-3)]">{approval.tool}</div>
      {approval.input ? (
        <pre className="thin-scroll mt-1.5 max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2 py-1.5 font-mono text-[11px] leading-4 text-[var(--text-2)]">
          {truncate(approval.input, 1200)}
        </pre>
      ) : null}
      <div className="mt-2.5 flex items-center justify-end gap-2">
        <Button
          size="sm"
          variant="secondary"
          disabled={pending !== null}
          loading={pending === false}
          onClick={() => void handle(false)}
        >
          拒绝
        </Button>
        <Button
          size="sm"
          variant="primary"
          disabled={pending !== null}
          loading={pending === true}
          onClick={() => void handle(true)}
        >
          批准
        </Button>
      </div>
    </div>
  );
}

export function ChatComposer({
  botName,
  draft,
  onDraftChange,
  onSend,
  sending,
  disabled = false,
}: {
  botName: string;
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: (text: string) => void | Promise<void>;
  sending: boolean;
  disabled?: boolean;
}) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(el.scrollHeight, 200) + "px";
  }, [draft]);

  const canSubmit = !disabled && !sending && draft.trim().length > 0;
  const submit = (): void => {
    if (!canSubmit) return;
    void onSend(draft);
  };

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        submit();
      }}
      className="w-full"
    >
      <div className="flex items-end gap-2 rounded-2xl border border-[var(--hairline-strong)] bg-[var(--surface-1)] p-2 shadow-[var(--shadow-1)] transition focus-within:border-[var(--focus)] focus-within:ring-2 focus-within:ring-[color-mix(in_srgb,var(--focus)_16%,transparent)]">
        <Textarea
          ref={textareaRef}
          value={draft}
          onChange={(event) => onDraftChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              submit();
            }
          }}
          rows={1}
          disabled={disabled}
          placeholder={`给 ${botName} 发消息…`}
          aria-label="输入消息"
          className="min-h-[40px] max-h-[200px] flex-1 resize-none border-0 bg-transparent px-2 py-2 shadow-none focus:border-transparent focus:ring-0"
        />
        <Button
          type="submit"
          variant="primary"
          size="md"
          className="h-9 w-9 shrink-0 rounded-xl px-0"
          disabled={!canSubmit}
          loading={sending}
          aria-label="发送消息"
          icon={!sending ? <Send size={15} /> : undefined}
          onMouseDown={(event) => event.preventDefault()}
        />
      </div>
      <div className="mt-1.5 flex items-center justify-between gap-2 px-1 text-[11px] text-[var(--text-3)]">
        <span className="hidden sm:inline">Enter 发送 · Shift+Enter 换行</span>
        <span className="sm:hidden">Enter 发送</span>
        <span className={cn("truncate", sending && "text-[var(--text-2)]")}>
          {sending ? "正在发送…" : "内容由 AI 生成，请核对重要信息"}
        </span>
      </div>
    </form>
  );
}
