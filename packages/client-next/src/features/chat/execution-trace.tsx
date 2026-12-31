import { useEffect, useMemo, useRef, useState } from "react";
import type { ToolDataView, ToolStepView, ToolView, TurnView } from "@hl/contracts";
import { AlertCircle, Bot, Check, ChevronDown, Wrench, X } from "lucide-react";
import {
  errorLabel as toolErrorLabel,
  executionRoundLabel,
  groupExecutionTools,
  LEGACY_STEPS_INITIAL,
  LEGACY_STEPS_PAGE,
  legacyVisibleSteps,
  toolLabel,
  type ExecutionRoundGroup,
} from "../../core/legacy/index.ts";
import { Badge, Spinner, cn } from "../../ui/kit/index.ts";
import { isGuardrailErrorCode } from "./helpers.ts";

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest > 0 ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`;
}

/** 执行过程总耗时：运行中每秒刷新，结束后固定。 */
function useExecElapsed(
  startedAt: number | undefined,
  running: boolean,
  endedAt?: number,
): number | null {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setTick((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  if (!startedAt) return null;
  const end = running ? Math.max(Date.now(), startedAt) : Math.max(endedAt ?? startedAt, startedAt);
  return Math.max(0, Math.floor((end - startedAt) / 1000));
}

/** 单步运行计时：仅在工具处于 running 时计时。 */
function useStepSeconds(running: boolean): number | null {
  const startedRef = useRef<number | null>(null);
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    if (!running) {
      startedRef.current = null;
      setSeconds(0);
      return;
    }
    startedRef.current = Date.now();
    setSeconds(0);
    const timer = window.setInterval(() => {
      if (startedRef.current !== null) {
        setSeconds(Math.floor((Date.now() - startedRef.current) / 1000));
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  return running ? seconds : null;
}

function ToolDataTable({ data }: { data: ToolDataView }) {
  if (data.columns.length === 0) return null;
  return (
    <div className="overflow-hidden rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)]">
      <div className="thin-scroll max-h-48 overflow-auto">
        <table className="w-full border-collapse text-left text-[11px]">
          <thead className="sticky top-0 bg-[var(--surface-2)] text-[var(--text-3)]">
            <tr>
              {data.columns.map((column, index) => (
                <th key={index} className="whitespace-nowrap px-2 py-1 font-medium">
                  {column}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {data.rows.map((row, rowIndex) => (
              <tr key={rowIndex} className="border-t border-[var(--hairline)]">
                {row.map((cell, cellIndex) => (
                  <td
                    key={cellIndex}
                    className="max-w-[240px] truncate px-2 py-1 text-[var(--text-2)]"
                    title={cell}
                  >
                    {cell}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {data.truncated || data.total > data.rows.length ? (
        <div className="border-t border-[var(--hairline)] px-2 py-1 text-[10.5px] text-[var(--text-3)]">
          显示 {data.rows.length} / {data.total} 条
        </div>
      ) : null}
    </div>
  );
}

/** 规范化展示内容：统一换行、去行尾空白；整段是 JSON 时自动缩进格式化。 */
function formatStepContent(value: string, maxChars = 4_000): string {
  let text = value.replace(/\r\n?/g, "\n").trim();
  if (
    (text.startsWith("{") && text.endsWith("}")) ||
    (text.startsWith("[") && text.endsWith("]"))
  ) {
    try {
      text = JSON.stringify(JSON.parse(text), null, 2);
    } catch {
      // 不是合法 JSON，保持原文
    }
  }
  text = text.replace(/[ \t]+$/gm, "");
  return text.length > maxChars ? text.slice(0, maxChars) + "\n…" : text;
}

function SubagentStepItem({
  step,
  isLast,
}: {
  step: ToolStepView;
  isLast: boolean;
}) {
  const running = step.state === "running";
  const failed = step.state === "error";
  const label = toolLabel(step.name);
  const known = label !== step.name;
  const summary = formatStepContent(step.summary?.trim() ?? "");
  const preview = formatStepContent(step.preview?.trim() ?? "");
  const summaryBrief = summary.replace(/\s+/g, " ").trim();
  const [open, setOpen] = useState(false);
  const hasDetail = Boolean(summary || preview || running);
  const title = known ? label : step.name;
  return (
    <div className="flex min-w-0 gap-2">
      <div className="flex w-4 shrink-0 flex-col items-center">
        <span
          className={cn(
            "mt-0.5 flex h-4 w-4 items-center justify-center rounded-full border text-[9px]",
            running
              ? "border-[color-mix(in_srgb,var(--warning)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--warning)_12%,var(--surface-1))]"
              : failed
                ? "border-[color-mix(in_srgb,var(--danger)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--danger)_10%,var(--surface-1))]"
                : "border-[color-mix(in_srgb,var(--success)_45%,var(--hairline))] bg-[color-mix(in_srgb,var(--success)_10%,var(--surface-1))]",
          )}
        >
          {running ? (
            <Spinner size={9} />
          ) : failed ? (
            <AlertCircle size={10} className="text-[var(--danger)]" />
          ) : (
            <Check size={10} className="text-[var(--success)]" />
          )}
        </span>
        {!isLast ? (
          <span className="mt-0.5 w-px flex-1 bg-[color-mix(in_srgb,var(--text-1)_10%,transparent)]" />
        ) : null}
      </div>
      <div
        className={cn(
          "mb-1.5 min-w-0 flex-1 overflow-hidden rounded-xl border text-[11px] transition-colors",
          running
            ? "border-[color-mix(in_srgb,var(--warning)_32%,var(--hairline))] bg-[color-mix(in_srgb,var(--warning)_5%,var(--surface-1))]"
            : failed
              ? "border-[color-mix(in_srgb,var(--danger)_28%,var(--hairline))] bg-[color-mix(in_srgb,var(--danger)_4%,var(--surface-1))]"
              : "border-[var(--hairline)] bg-[var(--surface-1)]",
        )}
      >
        <button
          type="button"
          disabled={!hasDetail}
          aria-expanded={open}
          aria-label={hasDetail ? `${open ? "收起" : "展开"} ${title} 详情` : undefined}
          onClick={() => setOpen((value) => !value)}
          className="flex w-full min-w-0 items-center gap-1.5 px-2.5 py-1.5 text-left transition-colors enabled:hover:bg-[color-mix(in_srgb,var(--text-1)_4%,transparent)] disabled:cursor-default"
        >
          <span className="shrink-0 font-medium text-[var(--text-1)]">{title}</span>
          {known ? (
            <span className="shrink-0 rounded bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)] px-1 font-mono text-[9px] leading-4 text-[var(--text-3)]">
              {step.name}
            </span>
          ) : null}
          {summaryBrief ? (
            <span
              className="min-w-0 flex-1 truncate font-mono text-[10px] text-[var(--text-3)]"
              title={summaryBrief}
            >
              {summaryBrief}
            </span>
          ) : (
            <span className="min-w-0 flex-1" />
          )}
          {running ? (
            <span className="inline-flex shrink-0 items-center gap-1 text-[10px] text-[var(--warning)]">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--warning)]" />
              执行中
            </span>
          ) : failed && step.errorCode ? (
            <span className="shrink-0 text-[10px] text-[var(--danger)]">{step.errorCode}</span>
          ) : null}
          {hasDetail ? (
            <ChevronDown
              size={11}
              className={cn("shrink-0 text-[var(--text-3)] transition-transform", open && "rotate-180")}
            />
          ) : null}
        </button>
        {open ? (
          <div className="border-t border-[color-mix(in_srgb,var(--text-1)_6%,transparent)] bg-[var(--surface-1)]/70 px-2.5 py-2">
            {summary ? (
              <div className="min-w-0">
                <div className="mb-1 text-[9.5px] font-medium tracking-wide text-[var(--text-3)]">输入</div>
                <pre className="thin-scroll max-h-44 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-[color-mix(in_srgb,var(--text-1)_6%,transparent)] bg-[var(--surface-2)] px-2 py-1.5 font-mono text-[10px] leading-4 text-[var(--text-2)]">
                  {summary}
                </pre>
              </div>
            ) : null}
            {preview ? (
              <div className={summary ? "mt-2 min-w-0" : "min-w-0"}>
                <div className="mb-1 text-[9.5px] font-medium tracking-wide text-[var(--text-3)]">输出</div>
                <pre
                  className={cn(
                    "thin-scroll max-h-60 overflow-auto whitespace-pre-wrap break-words rounded-lg border px-2 py-1.5 font-mono text-[10px] leading-4",
                    failed
                      ? "border-[color-mix(in_srgb,var(--danger)_18%,var(--hairline))] bg-[color-mix(in_srgb,var(--danger)_4%,var(--surface-2))] text-[var(--text-2)]"
                      : "border-[color-mix(in_srgb,var(--text-1)_6%,transparent)] bg-[var(--surface-2)] text-[var(--text-3)]",
                  )}
                >
                  {preview}
                </pre>
              </div>
            ) : running ? (
              <div className="flex items-center gap-2 text-[10.5px] text-[var(--text-3)]">
                <Spinner size={10} />
                等待该步骤输出…
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** 子代理专用执行面板：任务说明、实时输出与步骤时间线，区别于普通工具的一行日志。 */
function SubagentPanel({
  tool,
  summary,
  preview,
  running,
  seconds,
}: {
  tool: ToolView;
  summary: string;
  preview: string;
  running: boolean;
  seconds: number | null;
}) {
  const steps = tool.steps ?? [];
  const failed = tool.state === "error";
  const statusLabel = running ? "运行中" : failed ? "执行失败" : "已完成";
  const outputTitle = running ? "实时输出" : failed ? "结果输出" : "执行结果";
  const activeStep = [...steps].reverse().find((step) => step.state === "running");
  const activeLabel = activeStep
    ? `${toolLabel(activeStep.name)}${activeStep.summary ? " · " + activeStep.summary : ""}`
    : "";
  return (
    <div
      className={cn(
        "mb-2 ml-[22px] mr-1.5 mt-1 overflow-hidden rounded-2xl border bg-[var(--surface-1)] shadow-[0_1px_2px_color-mix(in_srgb,var(--text-1)_5%,transparent)]",
        running
          ? "border-[color-mix(in_srgb,var(--accent)_30%,var(--hairline))]"
          : failed
            ? "border-[color-mix(in_srgb,var(--danger)_25%,var(--hairline))]"
            : "border-[var(--hairline)]",
      )}
    >
      <div className="flex items-center gap-2.5 border-b border-[var(--hairline)] bg-[color-mix(in_srgb,var(--accent)_7%,var(--surface-1))] px-3 py-2">
        <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-xl border border-[color-mix(in_srgb,var(--accent)_22%,transparent)] bg-[color-mix(in_srgb,var(--accent)_14%,var(--surface-1))] text-[var(--accent)]">
          <Bot size={15} />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            <span className="shrink-0 text-[12px] font-semibold text-[var(--text-1)]">子代理执行</span>
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[10px] font-medium",
                running
                  ? "bg-[color-mix(in_srgb,var(--warning)_14%,transparent)] text-[var(--warning)]"
                  : failed
                    ? "bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] text-[var(--danger)]"
                    : "bg-[color-mix(in_srgb,var(--success)_13%,transparent)] text-[var(--success)]",
              )}
            >
              {running ? <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--warning)]" /> : null}
              {statusLabel}
            </span>
            <span className="min-w-0 truncate text-[10px] text-[var(--text-3)]">
              {running && activeLabel ? activeLabel : summary}
            </span>
          </div>
          <div className="mt-0.5 flex items-center gap-2 text-[10px] tabular-nums text-[var(--text-3)]">
            <span>{steps.length} 步</span>
            {tool.skill ? <span className="rounded bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)] px-1">{tool.skill}</span> : null}
            {running ? (
              <span className="inline-block min-w-[58px] tabular-nums">
                {seconds !== null && seconds > 0 ? formatDuration(seconds) : ""}
              </span>
            ) : null}
          </div>
        </div>
      </div>
      <div className="flex min-w-0 flex-col gap-2.5 p-3">
        {summary ? (
          <div className="min-w-0">
            <div className="mb-1 text-[10px] font-medium tracking-wide text-[var(--text-3)]">任务说明</div>
            <pre className="thin-scroll max-h-24 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-2.5 py-1.5 font-mono text-[10.5px] leading-4 text-[var(--text-2)]">
              {summary}
            </pre>
          </div>
        ) : null}
        {preview || running ? (
          <div className="min-w-0">
            <div className="mb-1 flex items-center gap-1.5 text-[10px] font-medium tracking-wide text-[var(--text-3)]">
              <span>{outputTitle}</span>
              {running ? (
                <span className="inline-flex items-center gap-1 text-[var(--warning)]">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--warning)]" />
                  持续接收
                </span>
              ) : null}
            </div>
            <pre
              className={cn(
                "thin-scroll max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-xl border px-2.5 py-2 font-mono text-[10.5px] leading-4",
                running
                  ? "border-[color-mix(in_srgb,var(--accent)_22%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_4%,var(--surface-2))] text-[var(--text-2)]"
                  : failed
                    ? "border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--danger)_6%,var(--surface-2))] text-[var(--text-2)]"
                    : "border-[var(--hairline)] bg-[var(--surface-2)] text-[var(--text-2)]",
              )}
            >
              {preview || "等待子代理返回输出…"}
            </pre>
          </div>
        ) : null}
        <div className="min-w-0">
          <div className="mb-1.5 flex items-center gap-1.5 text-[10px] font-medium tracking-wide text-[var(--text-3)]">
            <Wrench size={10} />
            <span>子代理步骤 · {steps.length}</span>
          </div>
          {steps.length > 0 ? (
            <div className="flex flex-col gap-0">
              {steps.map((step, stepIndex) => (
                <SubagentStepItem key={stepIndex} step={step} isLast={stepIndex === steps.length - 1} />
              ))}
            </div>
          ) : (
            <div className="flex items-center gap-2 rounded-xl border border-dashed border-[var(--hairline)] px-2.5 py-2 text-[10.5px] text-[var(--text-3)]">
              {running ? <Spinner size={10} /> : <Bot size={11} />}
              {running ? "子代理正在启动并规划步骤…" : "本次子代理没有记录步骤。"}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** 单步工具调用：轮次内单行摘要，点击展开参数、输出与子代理步骤。 */
function ExecutionStepRow({ tool, index }: { tool: ToolView; index: number }) {
  const running = tool.state === "running";
  const guardrail = tool.state === "error" && isGuardrailErrorCode(tool.errorCode);
  const failed = tool.state === "error" && !guardrail;
  const seconds = useStepSeconds(running);
  const summary = tool.summary?.trim() ?? "";
  const preview = tool.preview?.trim() ?? "";
  const isSubagent = tool.name === "delegate_task" || tool.name === "computer_task";
  const label = toolLabel(tool.name);
  const knownTool = label !== tool.name;
  const hasDetail = Boolean(summary || preview || tool.data || (tool.steps && tool.steps.length > 0));
  const [open, setOpen] = useState(false);
  const [userToggled, setUserToggled] = useState(false);
  // 子代理刚开始执行出步骤时自动展开，让用户能看到实时进度（用户手动收起后不再抢回）
  useEffect(() => {
    if (running && (tool.steps?.length ?? 0) > 0 && !userToggled) setOpen(true);
  }, [running, tool.steps?.length, userToggled]);
  const expanded = hasDetail && open;
  const argsLabel =
    tool.name === "bash" || tool.name === "http_request" || tool.name.startsWith("browser_")
      ? "命令 / 参数"
      : "参数";

  return (
    <div
      className={cn(
        "rounded-lg transition-colors",
        isSubagent &&
          "border border-[color-mix(in_srgb,var(--accent)_18%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_3%,transparent)]",
        expanded && !isSubagent && "bg-[color-mix(in_srgb,var(--text-1)_3%,transparent)]",
      )}
    >
      <button
        type="button"
        onClick={() => {
          if (hasDetail) {
            setUserToggled(true);
            setOpen((value) => !value);
          }
        }}
        aria-expanded={expanded}
        aria-label={hasDetail ? `${expanded ? "收起" : "展开"} ${label} 详情` : undefined}
        disabled={!hasDetail}
        className="grid w-full min-w-0 grid-cols-[14px_22px_auto_minmax(0,1fr)_auto_18px] items-center gap-x-1.5 rounded-lg px-1.5 py-1.5 text-left text-[11.5px] leading-5 transition-colors enabled:hover:bg-[color-mix(in_srgb,var(--text-1)_4%,transparent)] disabled:cursor-default max-sm:grid-cols-[14px_20px_minmax(0,1fr)_auto_18px]"
      >
        <span className="flex h-3.5 w-3.5 shrink-0 items-center justify-center">
          {running ? (
            <Spinner size={11} />
          ) : failed ? (
            <AlertCircle size={12} className="text-[var(--danger)]" />
          ) : guardrail ? (
            <AlertCircle size={12} className="text-[var(--warning)]" />
          ) : (
            <Check size={12} className="text-[var(--success)]" />
          )}
        </span>
        <span className="text-right font-mono text-[10px] tabular-nums text-[var(--text-3)]">
          {String(index + 1).padStart(2, "0")}
        </span>
        <span
          className={cn(
            "flex min-w-0 items-center gap-1.5 truncate font-medium text-[var(--text-1)]",
            knownTool ? "text-[11.5px]" : "font-mono text-[11px]",
          )}
          title={tool.name}
        >
          {isSubagent ? <Bot size={11} className="shrink-0 text-[var(--accent)]" /> : null}
          <span className="truncate">{label}</span>
          {tool.skill ? (
            <Badge tone="outline" className="hidden px-1.5 py-0 text-[10px] sm:inline-flex">
              {tool.skill}
            </Badge>
          ) : null}
        </span>
        <span
          className="hidden min-w-0 truncate font-mono text-[10.5px] text-[var(--text-3)] sm:block"
          title={summary || undefined}
        >
          {summary || (running ? "正在准备参数…" : "")}
        </span>
        <span className="flex shrink-0 items-center justify-end gap-1 text-[10.5px] text-[var(--text-3)]">
          {running ? (
            <span className="inline-flex items-center gap-1 text-[var(--warning)]">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--warning)]" />
              {tool.steps && tool.steps.length > 0 ? (
                <span className="tabular-nums">{tool.steps.length} 步</span>
              ) : null}
              <span className="inline-block w-[52px] text-right tabular-nums">
                {seconds !== null && seconds > 0 ? formatDuration(seconds) : ""}
              </span>
            </span>
          ) : failed ? (
            <span className="font-medium text-[var(--danger)]">
              {tool.errorCode ? toolErrorLabel(tool.errorCode) : "失败"}
            </span>
          ) : guardrail ? (
            <span className="font-medium text-[var(--warning)]">
              {tool.errorCode ? toolErrorLabel(tool.errorCode) : "已拦截"}
            </span>
          ) : tool.steps && tool.steps.length > 0 ? (
            <span>子代理 {tool.steps.length} 步</span>
          ) : null}
        </span>
        <span className="flex h-5 w-5 items-center justify-center rounded-md text-[var(--text-3)]">
          {hasDetail ? (
            <ChevronDown size={12} className={cn("transition", expanded && "rotate-180")} />
          ) : null}
        </span>
      </button>

      {expanded && isSubagent ? (
        <SubagentPanel
          tool={tool}
          summary={summary}
          preview={preview}
          running={running}
          seconds={seconds}
        />
      ) : expanded ? (
        <div className="mb-2 ml-[22px] mr-1.5 mt-0.5 flex min-w-0 flex-col gap-2 rounded-lg border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--surface-2)_60%,transparent)] p-2.5">
          {summary ? (
            <div className="min-w-0">
              <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--text-3)]">
                {argsLabel}
              </div>
              <pre className="thin-scroll mt-1 max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-md border border-[var(--hairline)] bg-[var(--surface-1)] px-2 py-1.5 font-mono text-[10.5px] leading-4 text-[var(--text-2)]">
                {summary}
              </pre>
            </div>
          ) : null}
          {preview ? (
            <div className="min-w-0">
              <div
                className={cn(
                  "text-[10px] font-medium uppercase tracking-wide",
                  failed
                    ? "text-[var(--danger)]"
                    : guardrail
                      ? "text-[var(--warning)]"
                      : "text-[var(--text-3)]",
                )}
              >
                {failed ? "错误输出" : guardrail ? "拦截说明与改法" : "输出"}
              </div>
              <pre
                className={cn(
                  "thin-scroll mt-1 max-h-52 overflow-auto whitespace-pre-wrap break-words rounded-md border px-2 py-1.5 font-mono text-[10.5px] leading-4 text-[var(--text-2)]",
                  failed
                    ? "border-[color-mix(in_srgb,var(--danger)_25%,transparent)] bg-[color-mix(in_srgb,var(--danger)_7%,var(--surface-1))]"
                    : guardrail
                      ? "border-[color-mix(in_srgb,var(--warning)_25%,transparent)] bg-[color-mix(in_srgb,var(--warning)_7%,var(--surface-1))]"
                      : "border-[var(--hairline)] bg-[var(--surface-1)]",
                )}
              >
                {preview}
              </pre>
            </div>
          ) : null}
          {tool.data ? <ToolDataTable data={tool.data} /> : null}
          {tool.steps && tool.steps.length > 0 ? (
            <div className="min-w-0">
              <div className="text-[10px] font-medium uppercase tracking-wide text-[var(--text-3)]">
                子代理步骤 · {tool.steps.length}
              </div>
              <div className="thin-scroll mt-1 flex max-h-56 flex-col gap-1 overflow-y-auto">
                {tool.steps.map((step, stepIndex) => (
                  <div
                    key={stepIndex}
                    className="rounded-md border border-[var(--hairline)] bg-[var(--surface-1)] px-2 py-1 text-[11px]"
                  >
                    <div className="flex items-center gap-1.5">
                      <span
                        className={cn(
                          "h-1.5 w-1.5 shrink-0 rounded-full",
                          step.state === "error"
                            ? "bg-[var(--danger)]"
                            : step.state === "running"
                              ? "animate-pulse bg-[var(--warning)]"
                              : "bg-[var(--success)]",
                        )}
                      />
                      <span className="truncate font-medium text-[var(--text-2)]">{step.name}</span>
                      {step.summary ? (
                        <span className="min-w-0 truncate text-[var(--text-3)]">{step.summary}</span>
                      ) : null}
                    </div>
                    {step.preview ? (
                      <pre className="thin-scroll mt-1 max-h-24 overflow-auto whitespace-pre-wrap break-words rounded bg-[var(--surface-2)] px-1.5 py-1 font-mono text-[10px] leading-4 text-[var(--text-3)]">
                        {step.preview}
                      </pre>
                    ) : null}
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function ExecutionRoundSection({
  group,
  expanded,
  onToggle,
  indexOf,
  running,
  currentRound,
}: {
  group: ExecutionRoundGroup;
  expanded: boolean;
  onToggle: () => void;
  indexOf: Map<string, number>;
  running: boolean;
  currentRound: number | null;
}) {
  const isCurrent = running && group.round !== null && group.round === currentRound;
  const guardrailCount = group.tools.filter(
    (tool) => tool.state === "error" && isGuardrailErrorCode(tool.errorCode),
  ).length;
  const realErrorCount = Math.max(0, group.errorCount - guardrailCount);
  const status = realErrorCount > 0 ? "error" : isCurrent ? "running" : guardrailCount > 0 ? "warning" : "done";
  const brief =
    group.tools
      .slice(0, 3)
      .map((tool) => toolLabel(tool.name))
      .join(" · ") + (group.tools.length > 3 ? ` +${group.tools.length - 3}` : "");

  return (
    <div
      className={cn(
        "overflow-hidden rounded-xl border bg-[color-mix(in_srgb,var(--text-1)_1.8%,transparent)]",
        expanded ? "border-[var(--hairline-strong)]" : "border-[var(--hairline)]",
      )}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="flex w-full min-w-0 items-center gap-2 px-2.5 py-2 text-left text-[11.5px] leading-5 text-[var(--text-3)] transition-colors hover:bg-[color-mix(in_srgb,var(--text-1)_3.5%,transparent)]"
      >
        <span
          className={cn(
            "h-2 w-2 shrink-0 rounded-full",
            status === "error"
              ? "bg-[var(--danger)]"
              : status === "running"
                ? "bg-[var(--warning)] shadow-[0_0_0_3px_color-mix(in_srgb,var(--warning)_16%,transparent)]"
                : status === "warning"
                  ? "bg-[var(--warning)]"
                  : "bg-[var(--success)]",
          )}
          aria-hidden="true"
        />
        <span className="shrink-0 font-semibold text-[var(--text-1)]">
          {executionRoundLabel(group.round)}
        </span>
        <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)] px-1.5 py-px tabular-nums text-[var(--text-3)]">
          {group.tools.length} 步操作
        </span>
        {realErrorCount > 0 ? (
          <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-1.5 py-px tabular-nums text-[var(--danger)]">
            {realErrorCount} 异常
          </span>
        ) : null}
        {guardrailCount > 0 ? (
          <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-1.5 py-px tabular-nums text-[var(--warning)]">
            {guardrailCount} 拦截
          </span>
        ) : null}
        {isCurrent ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] text-[var(--warning)]">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--warning)]" />
            进行中
          </span>
        ) : null}
        <span className="hidden min-w-0 flex-1 truncate text-[10.5px] text-[var(--text-3)] sm:block">
          {brief}
        </span>
        <ChevronDown
          size={12}
          className={cn("ml-auto shrink-0 text-[var(--text-3)] transition", expanded && "rotate-180")}
        />
      </button>
      {expanded ? (
        <div className="flex flex-col gap-0.5 border-t border-[var(--hairline)] px-1.5 py-1.5">
          {group.tools.map((tool) => (
            <ExecutionStepRow
              key={tool.callId}
              tool={tool}
              index={indexOf.get(tool.callId) ?? 0}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/**
 * 旧记录没有保存工具所属轮次：不伪造轮次分组，按执行顺序平铺；
 * 长列表首屏只显示少量步骤，按需继续展开（与旧版执行轨迹一致）。
 */
function LegacyExecutionSteps({
  tools,
  indexOf,
}: {
  tools: ToolView[];
  indexOf: Map<string, number>;
}) {
  const [visible, setVisible] = useState(LEGACY_STEPS_INITIAL);
  const total = tools.length;
  const shown = Math.min(total, visible);
  const remaining = total - shown;
  const expandedAll = remaining === 0;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex items-center justify-between gap-2 px-0.5 pb-1 text-[11px] text-[var(--text-3)]">
        <span className="min-w-0 truncate">旧版本未保存每步所属轮次，以下按执行顺序展示</span>
        {expandedAll && total > LEGACY_STEPS_INITIAL ? (
          <button
            type="button"
            className="shrink-0 rounded-full border border-[var(--hairline)] px-2 py-0.5 text-[10.5px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
            onClick={() => setVisible(LEGACY_STEPS_INITIAL)}
          >
            收起
          </button>
        ) : !expandedAll ? (
          <button
            type="button"
            className="shrink-0 rounded-full border border-[var(--hairline)] px-2 py-0.5 text-[10.5px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
            onClick={() => setVisible(total)}
          >
            显示全部 {total} 步
          </button>
        ) : null}
      </div>
      <div className="flex flex-col gap-0.5">
        {tools.slice(0, shown).map((tool) => (
          <ExecutionStepRow
            key={tool.callId}
            tool={tool}
            index={indexOf.get(tool.callId) ?? 0}
          />
        ))}
      </div>
      {remaining > 0 ? (
        <button
          type="button"
          className="mt-1 flex w-full items-center justify-center gap-1 rounded-lg border border-dashed border-[var(--hairline-strong)] px-2 py-1.5 text-[11px] text-[var(--text-3)] transition hover:bg-[color-mix(in_srgb,var(--text-1)_3.5%,transparent)] hover:text-[var(--text-1)]"
          onClick={() =>
            setVisible((current) => legacyVisibleSteps(current, total, LEGACY_STEPS_PAGE))
          }
        >
          <ChevronDown size={12} />
          再显示 {Math.min(LEGACY_STEPS_PAGE, remaining)} 步（还剩 {remaining} 步）
        </button>
      ) : null}
    </div>
  );
}

/**
 * 执行过程：按 AI 请求轮次分组（旧记录按顺序平铺分页展开）。
 * 折叠态摘要展示「N 轮 · N 步操作 · 首次调用/正在执行」；步骤单行摘要，点击展开参数与输出。
 */
export function ExecutionTrace({ turn }: { turn: TurnView }) {
  const running = turn.status === "running";
  const tools = useMemo(() => turn.tools ?? [], [turn.tools]);
  const groups = useMemo(() => groupExecutionTools(turn), [turn]);
  const toolIndex = useMemo(
    () => new Map(tools.map((tool, index) => [tool.callId, index])),
    [tools],
  );
  const [open, setOpen] = useState(running);
  const [expandedRounds, setExpandedRounds] = useState<Set<string>>(new Set());
  const currentGroup = groups.groups[groups.groups.length - 1];
  const currentRound = currentGroup?.round ?? null;
  const currentKey = currentGroup ? (currentRound === null ? "legacy" : String(currentRound)) : "";
  const lastAutoKeyRef = useRef<string | null>(null);
  const wasRunningRef = useRef(running);
  const elapsed = useExecElapsed(turn.startedAt, running, turn.endedAt);
  const guardrailErrorCount = tools.filter(
    (tool) => tool.state === "error" && isGuardrailErrorCode(tool.errorCode),
  ).length;
  const errorCount = Math.max(0, groups.errorCount - guardrailErrorCount);
  const turnFailed =
    !running &&
    (turn.status === "failed" || turn.status === "aborted" || turn.status === "interrupted");
  const recoveredErrorCount = !running && !turnFailed ? errorCount : 0;
  const roundKeys = groups.groups.map((group) =>
    group.round === null ? "legacy" : String(group.round),
  );
  const allExpanded = roundKeys.length > 0 && roundKeys.every((key) => expandedRounds.has(key));
  const runningTool = running
    ? [...tools].reverse().find((tool) => tool.state === "running")
    : undefined;
  const firstTool = tools[0];
  const previewTool = runningTool ?? firstTool;
  const previewLabel = !previewTool
    ? ""
    : runningTool
      ? `正在执行 ${toolLabel(runningTool.name)}`
      : `首次调用 ${toolLabel(firstTool!.name)}`;
  const previewSummary = previewTool?.summary?.trim() ?? "";

  useEffect(() => {
    if (running) setOpen(true);
  }, [running]);

  useEffect(() => {
    if (running) {
      if (!currentKey || lastAutoKeyRef.current === currentKey) return;
      lastAutoKeyRef.current = currentKey;
      wasRunningRef.current = true;
      // 运行中保留之前已展开的轮次、只追加当前轮：避免每进入新一轮就整块折叠/展开导致页面上下跳动。
      setExpandedRounds((current) => {
        if (current.has(currentKey)) return current;
        return new Set([...current, currentKey]);
      });
      return;
    }
    if (wasRunningRef.current) {
      wasRunningRef.current = false;
      lastAutoKeyRef.current = null;
      setExpandedRounds(new Set());
    }
  }, [running, currentKey]);

  return (
    <section
      aria-label="执行过程"
      className="overflow-hidden rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)]"
    >
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        className="flex w-full min-w-0 flex-col gap-1 px-3 py-2 text-left transition-colors hover:bg-[color-mix(in_srgb,var(--text-1)_2.5%,transparent)]"
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border",
              running
                ? "border-[color-mix(in_srgb,var(--warning)_40%,transparent)] bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] text-[var(--warning)]"
                : turnFailed
                  ? "border-[color-mix(in_srgb,var(--danger)_40%,transparent)] bg-[color-mix(in_srgb,var(--danger)_12%,transparent)] text-[var(--danger)]"
                  : "border-[color-mix(in_srgb,var(--success)_40%,transparent)] bg-[color-mix(in_srgb,var(--success)_12%,transparent)] text-[var(--success)]",
            )}
            aria-hidden="true"
          >
            {running ? <Spinner size={11} /> : turnFailed ? <X size={11} /> : <Check size={11} />}
          </span>
          <span className="shrink-0 text-[12px] font-semibold text-[var(--text-1)]">
            执行过程
          </span>
          <span className="flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-[10.5px] text-[var(--text-3)]">
            {groups.rounds !== undefined ? (
              <span className="inline-flex min-w-[42px] shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)] px-1.5 py-px tabular-nums">
                {groups.rounds} 轮
              </span>
            ) : null}
            <span className="inline-flex min-w-[66px] shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)] px-1.5 py-px tabular-nums">
              {groups.steps} 步操作
            </span>
            {elapsed !== null ? (
              <span className="inline-flex min-w-[84px] shrink-0 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)] px-1.5 py-px tabular-nums">
                用时 {formatDuration(elapsed)}
              </span>
            ) : null}
            {errorCount > 0 ? (
              turnFailed ? (
                <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-1.5 py-px tabular-nums text-[var(--danger)]">
                  {errorCount} 失败
                </span>
              ) : running ? (
                <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-1.5 py-px tabular-nums text-[var(--warning)]">
                  {errorCount} 次异常
                </span>
              ) : recoveredErrorCount > 0 ? (
                <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-1.5 py-px tabular-nums text-[var(--warning)]">
                  {recoveredErrorCount} 次异常已恢复
                </span>
              ) : null
            ) : null}
            {guardrailErrorCount > 0 ? (
              <span className="shrink-0 rounded-full bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-1.5 py-px tabular-nums text-[var(--warning)]">
                {guardrailErrorCount} 次护栏拦截
              </span>
            ) : null}
          </span>
          {running ? (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[color-mix(in_srgb,var(--warning)_12%,transparent)] px-2 py-px text-[10.5px] font-medium text-[var(--warning)]">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[var(--warning)]" />
              进行中
            </span>
          ) : null}
          <ChevronDown
            size={13}
            className={cn(
              "ml-auto shrink-0 text-[var(--text-3)] transition-transform",
              open && "rotate-180",
            )}
          />
        </div>
        {previewTool ? (
          <div className="flex min-w-0 items-center gap-1.5 pl-6 text-[10.5px] leading-4 text-[var(--text-3)]">
            <Wrench size={10} className="shrink-0" />
            <span className="shrink-0 text-[var(--text-2)]">{previewLabel}</span>
            {previewSummary ? (
              <span className="min-w-0 truncate font-mono text-[10px]" title={previewSummary}>
                {previewSummary}
              </span>
            ) : null}
          </div>
        ) : null}
      </button>

      {open ? (
        <div className="relative border-t border-[var(--hairline)]">
          <div className="thin-scroll max-h-[min(56vh,420px)] space-y-1.5 overflow-y-auto px-2.5 py-2.5">
            {groups.legacy ? (
              <LegacyExecutionSteps
                tools={groups.groups[0]?.tools ?? []}
                indexOf={toolIndex}
              />
            ) : (
              <>
                {roundKeys.length > 1 ? (
                  <div className="flex items-center justify-between gap-2 px-0.5 pb-1 text-[10.5px] text-[var(--text-3)]">
                    <span>{groups.groups.length} 个轮次分组</span>
                    <button
                      type="button"
                      onClick={() => {
                        setExpandedRounds(allExpanded ? new Set() : new Set(roundKeys));
                      }}
                      className="rounded-full border border-[var(--hairline)] px-2 py-0.5 text-[10.5px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
                    >
                      {allExpanded ? "全部折叠" : "展开全部"}
                    </button>
                  </div>
                ) : null}
                {groups.groups.map((group, index) => {
                  const key = group.round === null ? "legacy" : String(group.round);
                  return (
                    <ExecutionRoundSection
                      key={key + ":" + index}
                      group={group}
                      expanded={expandedRounds.has(key)}
                      onToggle={() => {
                        setExpandedRounds((current) => {
                          const next = new Set(current);
                          if (next.has(key)) next.delete(key);
                          else next.add(key);
                          return next;
                        });
                      }}
                      indexOf={toolIndex}
                      running={running}
                      currentRound={currentRound}
                    />
                  );
                })}
                {!running &&
                groups.rounds !== undefined &&
                groups.lastToolRound > 0 &&
                groups.rounds > groups.lastToolRound ? (
                  <div className="flex items-center gap-2 px-2 py-1 text-[11.5px] text-[var(--text-3)]">
                    <Check size={11} className="text-[var(--success)]" />
                    <span className="font-semibold text-[var(--text-2)]">
                      第 {groups.rounds} 轮
                    </span>
                    <span className="rounded-full bg-[color-mix(in_srgb,var(--text-1)_5%,transparent)] px-1.5 py-px text-[10.5px] tabular-nums">
                      最终回复
                    </span>
                  </div>
                ) : null}
              </>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
