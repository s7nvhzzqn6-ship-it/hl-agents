import type { RunEvent } from "@hl/agent-core";
import { renderBanner } from "../components/banner.ts";
import { Spinner } from "../components/spinner.ts";
import { InputBox } from "../input/box.ts";
import type { PanelContent } from "../input/box.ts";
import { createHighlighter } from "../render/highlight.ts";
import { MarkdownStream } from "../render/markdown.ts";
import { Screen } from "../screen/index.ts";
import { sym, terminalColumns, truncateVisible, ui } from "../theme.ts";
import type { SessionUsage, TerminalInfo } from "../types.ts";

export type { SessionUsage, TerminalInfo, TerminalToolInfo } from "../types.ts";

export interface TerminalOptions {
  run: (input: string, signal: AbortSignal) => AsyncIterable<RunEvent>;
  reset: () => void;
  info: TerminalInfo;
}

type ToolCallInfo = Extract<RunEvent, { type: "tool_call" }>["call"];
type ToolResultInfo = Extract<RunEvent, { type: "tool_result" }>["result"];

type ExpandKind = "code" | "markdown" | "text";

interface Expandable {
  id: number;
  kind: ExpandKind;
  title: string;
  content: string;
  lines: number;
}

const DETAIL_STEPS = 3;
const DETAIL_TOOLS = 5;
const MAX_TRACE_LINES = 200;

interface CommandSpec {
  name: string;
  usage: string;
  description: string;
}

const COMMANDS: CommandSpec[] = [
  { name: "/help", usage: "/help", description: "显示命令列表（输入 / 也可以）" },
  { name: "/tools", usage: "/tools", description: "列出当前可用工具" },
  { name: "/model", usage: "/model", description: "查看当前模型" },
  { name: "/workspace", usage: "/workspace", description: "查看工作区路径" },
  { name: "/cost", usage: "/cost", description: "查看本次会话 token 用量" },
  { name: "/expand", usage: "/expand [id]", description: "展开折叠内容（list 查看列表）" },
  { name: "/raw", usage: "/raw [id|last]", description: "查看原始内容；last 为上一轮回复" },
  { name: "/mouse", usage: "/mouse [on|off]", description: "鼠标/选择模式（滚轮、点击，或拖选复制）" },
  { name: "/reset", usage: "/reset", description: "清空会话上下文" },
  { name: "/clear", usage: "/clear", description: "清屏并重新显示横幅" },
  { name: "/exit", usage: "/exit", description: "退出（也可 Ctrl+D）" },
];

export async function startTerminal(options: TerminalOptions): Promise<void> {
  const info = options.info;
  const session: SessionUsage = { turns: 0, inputTokens: 0, outputTokens: 0 };

  let lastReply = "";
  let active: AbortController | null = null;
  let interrupted = false;
  let nextExpandId = 1;
  const expandables: Expandable[] = [];
  const foldRows = new Map<number, number>();
  const screen = new Screen();

  const write = (text: string): void => {
    screen.append(text);
  };

  const addExpandable = (item: Omit<Expandable, "id">): number => {
    const id = nextExpandId;
    nextExpandId += 1;
    expandables.push({ id, ...item });
    if (expandables.length > 100) expandables.shift();
    return id;
  };

  let editor: InputBox;
  const ctx: CommandContext = {
    info,
    session,
    write,
    clear: () => {
      foldRows.clear();
      screen.clear();
    },
    reset: options.reset,
    expandables,
    addExpandable,
    lastReply: () => lastReply,
    setMouse: (enabled) => editor.setMouse(enabled),
    mouseEnabled: () => editor.isMouseEnabled(),
  };

  const expandLatest = (): PanelContent | null => {
    const item = expandables[expandables.length - 1];
    return item ? { lines: expandableLines(item, false) } : null;
  };

  const handleClick = (bufferRow: number): PanelContent | null => {
    const id = foldRows.get(bufferRow);
    if (id === undefined) return null;
    const item = expandables.find((entry) => entry.id === id);
    return item ? { lines: expandableLines(item, false) } : null;
  };

  editor = new InputBox({
    screen,
    commands: COMMANDS,
    onExpand: expandLatest,
    onClickRow: handleClick,
    onInterrupt: () => {
      if (active) {
        interrupted = true;
        active.abort();
      }
    },
  });

  screen.enter();
  write(renderBanner(info) + "\n");

  try {
    while (true) {
      const raw = await editor.readLine();
      if (raw === null) break;

      const input = raw.trim();
      if (!input) continue;

      const action = handleCommand(input, ctx);
      if (action === "exit") break;
      if (action === "handled") continue;

      interrupted = false;
      active = new AbortController();
      const spinner = new Spinner((text) => screen.setStatus(text));
      const markdown = new MarkdownStream(
        (line) => {
          const hint = /… \+\d+ lines · \/expand (\d+)/.exec(line);
          if (hint) foldRows.set(screen.lineCount(), Number(hint[1]));
          write("  " + line + "\n");
        },
        terminalColumns,
        (block) =>
          addExpandable({
            kind: "code",
            title: block.lang || "code",
            content: block.content,
            lines: block.totalLines,
          }),
      );
      const startedAt = Date.now();
      let started = false;
      let steps = 0;
      let tools = 0;
      let replyText = "";
      let needsBreak = false;
      let lastKind: "none" | "text" | "tool" = "none";
      let collapsed = false;
      let collapsedTools = 0;
      let traceOverflow = 0;
      const collapsedCalls = new Set<string>();
      const collapsedStepSet = new Set<number>();
      const traceLines: string[] = [];

      const pushTrace = (line: string): void => {
        if (traceLines.length < MAX_TRACE_LINES) traceLines.push(line);
        else traceOverflow += 1;
      };

      const maybeCollapse = (): void => {
        if (collapsed) return;
        if (steps > DETAIL_STEPS || tools >= DETAIL_TOOLS) {
          collapsed = true;
        }
      };

      const ensureStart = (): void => {
        if (started) return;
        started = true;
        write("\n");
      };

      try {
        for await (const event of options.run(input, active.signal)) {
          switch (event.type) {
            case "step":
              steps = event.index;
              maybeCollapse();
              spinner.start(collapsed ? `step ${event.index}` : "thinking");
              break;
            case "text":
              spinner.stop();
              ensureStart();
              if (needsBreak) {
                write("\n");
                needsBreak = false;
              }
              replyText += event.delta;
              markdown.write(event.delta);
              lastKind = "text";
              break;
            case "thinking":
              break;
            case "tool_call": {
              spinner.stop();
              ensureStart();
              markdown.flushLine();
              tools += 1;
              maybeCollapse();
              if (collapsed) {
                if (lastKind === "text") needsBreak = true;
                lastKind = "tool";
                collapsedTools += 1;
                collapsedCalls.add(event.call.id);
                collapsedStepSet.add(steps);
                pushTrace(plainToolCall(event.call));
              } else {
                if (lastKind === "text") write("\n");
                write(toolCallLine(event.call) + "\n");
                needsBreak = true;
                lastKind = "tool";
              }
              spinner.start(`running ${event.call.name}`);
              break;
            }
            case "tool_result": {
              spinner.stop();
              if (!interrupted && collapsedCalls.has(event.call.id)) {
                pushTrace(plainToolResult(event.result, event.call));
                break;
              }
              if (!interrupted) {
                const content = event.result.content;
                const lines = content.trimEnd().split("\n");
                const long = content.trim().length > 80;
                let hint = "";
                if (event.call.name !== "write" && (lines.length > 1 || long)) {
                  const id = addExpandable({
                    kind: isMarkdownRead(event.call) ? "markdown" : "text",
                    title: `${event.call.name} · ${summarize(event.call)}`.trim(),
                    content,
                    lines: lines.length,
                  });
                  const hidden = lines.length - 1;
                  hint =
                    hidden > 0
                      ? `  (+${hidden} line${hidden === 1 ? "" : "s"} · /expand ${id})`
                      : `  (/expand ${id})`;
                  foldRows.set(screen.lineCount(), id);
                }
                write(toolResultLine(event.result, hint, event.call) + "\n");
              }
              break;
            }
            case "done": {
              spinner.stop();
              markdown.end();
              if (event.usage) {
                session.inputTokens += event.usage.inputTokens;
                session.outputTokens += event.usage.outputTokens;
              }
              if (replyText.trim()) lastReply = replyText;
              session.turns += 1;

              if (traceLines.length > 0) {
                if (traceOverflow > 0) traceLines.push(`… +${traceOverflow} lines`);
                const id = addExpandable({
                  kind: "text",
                  title: "collapsed trace",
                  content: traceLines.join("\n"),
                  lines: traceLines.length,
                });
                const collapsedSteps = collapsedStepSet.size;
                const parts: string[] = [];
                if (collapsedSteps > 0) {
                  parts.push(`${collapsedSteps} step${collapsedSteps === 1 ? "" : "s"}`);
                }
                if (collapsedTools > 0) {
                  parts.push(`${collapsedTools} tool${collapsedTools === 1 ? "" : "s"}`);
                }
                write("\n");
                foldRows.set(screen.lineCount(), id);
                write("  " + ui.dim(`⋯ ${parts.join(" · ")} folded · /expand ${id}`) + "\n");
              }

              write(
                "\n" +
                  footer(steps, tools, event.usage, Date.now() - startedAt, event.stopReason) +
                  "\n",
              );
              break;
            }
            case "error": {
              spinner.stop();
              markdown.end();
              if (event.code === "ABORTED" || interrupted) {
                const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
                write("\n" + ui.warn(`  ${sym.cancelled} 已中断 · ${elapsed}s`) + "\n");
              } else {
                write("\n" + ui.err(`  ${sym.fail} ${event.message}`) + "\n");
                const hint = errorHint(event.code);
                if (hint) write(hint + "\n");
              }
              break;
            }
          }
        }
      } catch (error) {
        spinner.stop();
        markdown.end();
        write(
          "\n" +
            ui.err(`  ${sym.fail} ${error instanceof Error ? error.message : String(error)}`) +
            "\n",
        );
      } finally {
        spinner.stop();
        active = null;
      }
    }
  } finally {
    editor.dispose();
    screen.dispose();
  }
}

interface CommandContext {
  info: TerminalInfo;
  session: SessionUsage;
  write: (text: string) => void;
  clear: () => void;
  reset: () => void;
  expandables: Expandable[];
  addExpandable: (item: Omit<Expandable, "id">) => number;
  lastReply: () => string;
  setMouse: (enabled: boolean) => void;
  mouseEnabled: () => boolean;
}

function handleCommand(
  input: string,
  ctx: CommandContext,
): "handled" | "exit" | "run" {
  if (!input.startsWith("/")) return "run";

  const [command, argument] = input.split(/\s+/);
  switch (command) {
    case "/":
    case "/help":
      ctx.write(helpText());
      return "handled";
    case "/exit":
    case "/quit":
      return "exit";
    case "/expand":
      expandCommand(ctx, argument, false);
      return "handled";
    case "/raw":
      expandCommand(ctx, argument, true);
      return "handled";
    case "/mouse": {
      const on = argument === "on" ? true : argument === "off" ? false : !ctx.mouseEnabled();
      ctx.setMouse(on);
      ctx.write(
        "  " +
          (on
            ? ui.dim("鼠标模式：滚轮滚动、点击展开、Shift+拖选复制")
            : ui.dim("选择模式：可直接拖选复制；滚轮不可用，PgUp/PgDn 回看")) +
          "\n",
      );
      return "handled";
    }
    case "/tools":
      ctx.write(toolsText(ctx.info));
      return "handled";
    case "/model":
      ctx.write(`  ${ui.dim("model")}      ${ctx.info.model}\n`);
      return "handled";
    case "/workspace":
      ctx.write(`  ${ui.dim("workspace")}  ${ctx.info.workspace}\n`);
      return "handled";
    case "/cost":
      ctx.write(
        `  ${ui.dim("session")}    ${ctx.session.turns} turns · ` +
          `${formatTokens(ctx.session.inputTokens)} in / ${formatTokens(ctx.session.outputTokens)} out\n`,
      );
      return "handled";
    case "/reset":
      ctx.reset();
      ctx.write("  " + ui.dim("已清空会话上下文") + "\n");
      return "handled";
    case "/clear":
      ctx.clear();
      ctx.write(renderBanner(ctx.info) + "\n");
      return "handled";
    default:
      ctx.write("  " + ui.warn(`未知命令 ${command}，输入 /help 查看可用命令`) + "\n");
      return "handled";
  }
}

function helpText(): string {
  const lines = ["", "  " + ui.bold("commands")];
  for (const command of COMMANDS) {
    lines.push(`  ${ui.accent(command.usage.padEnd(17))} ${ui.dim(command.description)}`);
  }
  lines.push("");
  lines.push("  " + ui.dim("输入 / 打开命令面板：↑↓ 选择 · Tab 补全 · Enter 运行 · Esc 关闭"));
  lines.push(
    "  " +
      ui.dim(
        "主界面滚轮/PgUp/PgDn 回看，点击折叠行或 Ctrl+O 打开查看层；q/点击关闭；/mouse off 可释放鼠标拖选",
      ),
  );
  lines.push("");
  return lines.join("\n");
}

function toolsText(info: TerminalInfo): string {
  const lines = ["", "  " + ui.bold("tools")];
  const room = Math.max(20, terminalColumns() - 32);
  for (const tool of info.tools) {
    const label = tool.risk.padEnd(12);
    const risk =
      tool.risk === "read" ? ui.ok(label) : tool.risk === "write" ? ui.warn(label) : ui.err(label);
    const description = tool.description
      ? "  " + ui.dim(truncateVisible(tool.description, room))
      : "";
    lines.push(`  ${ui.accent(tool.name.padEnd(10))} ${risk}${description}`);
  }
  if (!info.bashEnabled) lines.push("  " + ui.dim("bash 已通过 --no-bash 关闭"));
  lines.push("");
  return lines.join("\n");
}

function plainToolCall(call: ToolCallInfo): string {
  const summary = summarize(call);
  return `${sym.tool} ${call.name}${summary ? "  " + truncateVisible(summary, 120) : ""}`;
}

function plainToolResult(result: ToolResultInfo, call: ToolCallInfo): string {
  if (result.ok) {
    const text = call.name === "write" ? "ok" : previewText(result.content, call);
    return `  ${sym.ok} ${truncateVisible(text || "ok", 120)}`;
  }
  const code = result.error?.code ?? "ERROR";
  const detail = previewText(result.content, call);
  return `  ${sym.fail} ${code}${detail ? " " + truncateVisible(detail, 120) : ""}`;
}

function toolCallLine(call: ToolCallInfo): string {
  const summary = summarize(call);
  const room = Math.max(12, Math.min(terminalColumns() - 20, 72));
  const detail = summary ? "  " + ui.dim(truncateVisible(summary, room)) : "";
  return `  ${ui.tool(sym.tool)} ${ui.bold(call.name)}${detail}`;
}

function toolResultLine(result: ToolResultInfo, hint: string | undefined, call: ToolCallInfo): string {
  const room = Math.max(12, terminalColumns() - (hint ? 46 : 24));
  const suffix = hint ? ui.dim(hint) : "";
  if (result.ok) {
    const text = call.name === "write" ? "ok" : previewText(result.content, call);
    return `    ${ui.ok(sym.ok)} ${ui.muted(truncateVisible(text || "ok", room))}${suffix}`;
  }
  const code = result.error?.code ?? "ERROR";
  const detail = previewText(result.content, call);
  return `    ${ui.err(sym.fail)} ${ui.err(code)}${detail ? " " + ui.muted(truncateVisible(detail, room)) : ""}${suffix}`;
}

function summarize(call: ToolCallInfo): string {
  let args: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(call.arguments);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      args = parsed as Record<string, unknown>;
    }
  } catch {
    return call.arguments.slice(0, 80);
  }

  if (call.name === "bash") {
    return String(args.command ?? "").replace(/\s+/g, " ").trim();
  }
  if (call.name === "write") {
    const target = String(args.path ?? "");
    const content = typeof args.content === "string" ? args.content : "";
    return `${target}  ${Buffer.byteLength(content, "utf8")}B`;
  }
  if (typeof args.path === "string") return args.path;
  for (const key of ["command", "query", "url", "name"]) {
    if (typeof args[key] === "string") return String(args[key]);
  }
  return "";
}

function previewText(content: string, call?: ToolCallInfo): string {
  const lines = content
    .trim()
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return "";
  if (call?.name === "bash") {
    const meaningful = lines.filter(
      (line) =>
        line !== "." &&
        line !== ".." &&
        !/\s\.\.?$/.test(line) &&
        !/^total\s+\d+$/i.test(line),
    );
    const first = meaningful[0] ?? lines[0];
    const command = bashCommand(call);
    if (first && /(^|[;&|]\s*)ls(?:\s|$)/.test(command)) {
      const parts = first.split(/\s+/);
      return parts[parts.length - 1] ?? first;
    }
    return first;
  }
  return lines[0];
}

function bashCommand(call?: ToolCallInfo): string {
  if (!call || call.name !== "bash") return "";
  try {
    const args: unknown = JSON.parse(call.arguments);
    if (args && typeof args === "object" && !Array.isArray(args)) {
      const command = (args as Record<string, unknown>).command;
      return typeof command === "string" ? command : "";
    }
  } catch {
    return "";
  }
  return "";
}

function isMarkdownRead(call: ToolCallInfo): boolean {
  if (call.name !== "read") return false;
  try {
    const args: unknown = JSON.parse(call.arguments);
    if (args && typeof args === "object" && !Array.isArray(args)) {
      const target = (args as Record<string, unknown>).path;
      return typeof target === "string" && /\.(md|markdown)$/i.test(target);
    }
  } catch {
    return false;
  }
  return false;
}

function expandCommand(ctx: CommandContext, argument: string | undefined, raw: boolean): void {
  if (argument === "list") {
    listExpandables(ctx);
    return;
  }

  if (argument === "last") {
    const content = ctx.lastReply();
    if (!content) {
      ctx.write("  " + ui.dim("还没有可查看的回复") + "\n");
      return;
    }
    if (!raw) {
      ctx.write("  " + ui.dim("上一轮回复已经渲染；用 /raw last 查看原文") + "\n");
      return;
    }
    const lines = content.replace(/\n$/, "").split("\n");
    ctx.write("\n  " + ui.dim(`raw last · markdown · ${lines.length} lines`) + "\n\n");
    for (const line of lines) ctx.write("    " + line + "\n");
    ctx.write("\n");
    return;
  }

  let item: Expandable | undefined;
  if (!argument) {
    item = ctx.expandables[ctx.expandables.length - 1];
  } else {
    const id = Number(argument);
    item = Number.isInteger(id) ? ctx.expandables.find((entry) => entry.id === id) : undefined;
  }

  if (!item) {
    if (ctx.expandables.length === 0) {
      ctx.write("  " + ui.dim("没有可展开的内容") + "\n");
    } else {
      ctx.write("  " + ui.warn(argument ? `未找到 ${argument}` : "没有可展开的内容") + "\n");
      listExpandables(ctx);
    }
    return;
  }

  renderExpandable(item, ctx, raw);
}

function listExpandables(ctx: CommandContext): void {
  if (ctx.expandables.length === 0) {
    ctx.write("  " + ui.dim("没有可展开的内容") + "\n");
    return;
  }
  const lines = ["", "  " + ui.bold("expandable")];
  const room = Math.max(16, terminalColumns() - 40);
  for (const item of [...ctx.expandables].reverse()) {
    const label = `#${item.id}`;
    const meta = `${item.lines} lines`;
    lines.push(
      `  ${ui.accent(label.padEnd(5))} ${ui.dim(item.kind.padEnd(9))} ` +
        `${truncateVisible(item.title, room).padEnd(room)} ${ui.dim(meta)}`,
    );
  }
  lines.push("");
  lines.push(`  ${ui.dim("/expand <id> 渲染 · /raw <id> 原文")}`);
  lines.push("");
  ctx.write(lines.join("\n"));
}

function expandableLines(item: Expandable, raw: boolean): string[] {
  const lines: string[] = [
    "  " + ui.dim(`${raw ? "raw" : "expand"} #${item.id} · ${item.kind} · ${item.lines} lines`),
    "",
  ];
  const room = Math.max(12, terminalColumns() - 8);

  if (raw || item.kind === "text") {
    for (const line of item.content.replace(/\n$/, "").split("\n")) {
      lines.push("    " + truncateVisible(line, room));
    }
    return lines;
  }

  if (item.kind === "markdown") {
    const stream = new MarkdownStream(
      (line) => lines.push("  " + line),
      terminalColumns,
      undefined,
      Number.POSITIVE_INFINITY,
    );
    stream.write(item.content.endsWith("\n") ? item.content : item.content + "\n");
    stream.end();
    return lines;
  }

  const highlight = createHighlighter(item.title);
  lines.push("  " + ui.fence(`${sym.top}─ ${item.title || "code"}`));
  for (const line of item.content.replace(/\n$/, "").split("\n")) {
    lines.push("  " + ui.dim(`${sym.bar} `) + highlight(truncateVisible(line, room)));
  }
  lines.push("  " + ui.fence(`${sym.bottom}─`));
  return lines;
}

function renderExpandable(item: Expandable, ctx: CommandContext, raw: boolean): void {
  ctx.write("\n");
  for (const line of expandableLines(item, raw)) {
    ctx.write(line + "\n");
  }
  ctx.write("\n");
}

function footer(
  steps: number,
  tools: number,
  usage: { inputTokens: number; outputTokens: number } | undefined,
  elapsedMs: number,
  stopReason: string,
): string {
  const parts = [ui.ok(`${sym.ok} done`)];
  if (steps > 0) parts.push(ui.dim(`${steps} step${steps === 1 ? "" : "s"}`));
  if (tools > 0) parts.push(ui.dim(`${tools} tool${tools === 1 ? "" : "s"}`));
  if (usage) {
    parts.push(ui.dim(`${formatTokens(usage.inputTokens)} in / ${formatTokens(usage.outputTokens)} out`));
  }
  parts.push(ui.dim(`${(elapsedMs / 1000).toFixed(1)}s`));
  if (stopReason === "length") parts.push(ui.warn("truncated"));
  return "  " + parts.join(ui.dim(" · "));
}

function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`;
  return String(value);
}

function errorHint(code: string | undefined): string | undefined {
  switch (code) {
    case "PROVIDER_ERROR":
      return ui.dim("  检查网络、api_key 与模型名，或稍后重试");
    case "MAX_STEPS":
      return ui.dim("  已到步数上限，可 /reset 后换一种说法");
    case "TOOL_BUDGET":
      return ui.dim("  工具调用次数已用完，可 /reset 后重试");
    default:
      return undefined;
  }
}
