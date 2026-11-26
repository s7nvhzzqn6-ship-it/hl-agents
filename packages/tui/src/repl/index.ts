import { createInterface } from "node:readline";
import type { RunEvent } from "@hl/agent-core";
import { renderBanner } from "../components/banner.ts";
import { Spinner } from "../components/spinner.ts";
import { MarkdownStream } from "../render/markdown.ts";
import { sym, terminalColumns, truncateVisible, ui } from "../theme.ts";
import type { SessionUsage, TerminalInfo } from "../types.ts";

export type { SessionUsage, TerminalInfo, TerminalToolInfo } from "../types.ts";

export interface TerminalOptions {
  run: (input: string, signal: AbortSignal) => AsyncIterable<RunEvent>;
  reset: () => void;
  info: TerminalInfo;
  prompt?: string;
}

type ToolCallInfo = Extract<RunEvent, { type: "tool_call" }>["call"];
type ToolResultInfo = Extract<RunEvent, { type: "tool_result" }>["result"];

export async function startTerminal(options: TerminalOptions): Promise<void> {
  const write = (text: string): void => {
    process.stdout.write(text);
  };
  const info = options.info;
  const session: SessionUsage = { turns: 0, inputTokens: 0, outputTokens: 0 };

  write(renderBanner(info) + "\n");

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: options.prompt ?? `  ${sym.prompt} `,
    terminal: true,
  });

  let active: AbortController | null = null;
  let lastInterrupt = 0;
  let interrupted = false;

  const onSigint = (): void => {
    if (active) {
      interrupted = true;
      active.abort();
      return;
    }
    const now = Date.now();
    if (now - lastInterrupt < 1500) {
      rl.close();
      return;
    }
    lastInterrupt = now;
    write("\n" + ui.dim("  再按一次 Ctrl+C 退出") + "\n");
    rl.prompt();
  };

  const pending: string[] = [];
  let closed = false;
  let notify: (() => void) | null = null;

  rl.on("line", (line) => {
    pending.push(line);
    notify?.();
  });
  rl.on("close", () => {
    closed = true;
    notify?.();
  });
  rl.on("SIGINT", onSigint);

  const nextLine = async (): Promise<string | null> => {
    for (;;) {
      if (pending.length > 0) return pending.shift() ?? null;
      if (closed) return null;
      await new Promise<void>((resolve) => {
        notify = resolve;
      });
      notify = null;
    }
  };

  rl.prompt();

  while (true) {
    const raw = await nextLine();
    if (raw === null) break;

    const input = raw.trim();
    if (!input) {
      rl.prompt();
      continue;
    }

    const action = handleCommand(input, { info, session, write, reset: options.reset });
    if (action === "exit") {
      rl.close();
      break;
    }
    if (action === "handled") {
      rl.prompt();
      continue;
    }

    interrupted = false;
    active = new AbortController();
    const spinner = new Spinner();
    const markdown = new MarkdownStream((line) => write("  " + line + "\n"), terminalColumns);
    const startedAt = Date.now();
    let headerPrinted = false;
    let steps = 0;
    let tools = 0;

    const printHeader = (): void => {
      if (headerPrinted) return;
      headerPrinted = true;
      spinner.stop();
      write("\n  " + ui.brand(`${sym.brand} hl`) + ui.dim(` · ${info.model}`) + "\n");
    };

    try {
      for await (const event of options.run(input, active.signal)) {
        switch (event.type) {
          case "step":
            steps = event.index;
            spinner.start("thinking");
            break;
          case "text":
            spinner.stop();
            printHeader();
            markdown.write(event.delta);
            break;
          case "thinking":
            break;
          case "tool_call":
            spinner.stop();
            printHeader();
            markdown.flushLine();
            tools += 1;
            write(toolCallLine(event.call) + "\n");
            spinner.start(`running ${event.call.name}`);
            break;
          case "tool_result":
            spinner.stop();
            if (!interrupted) write(toolResultLine(event.result) + "\n");
            break;
          case "done": {
            spinner.stop();
            markdown.end();
            printHeader();
            if (event.usage) {
              session.inputTokens += event.usage.inputTokens;
              session.outputTokens += event.usage.outputTokens;
            }
            session.turns += 1;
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
              printHeader();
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

    rl.prompt();
  }

  rl.off("SIGINT", onSigint);
  rl.close();
  write("\n");
  process.stdin.pause();
  (process.stdin as NodeJS.ReadStream & { unref?: () => void }).unref?.();
}

interface CommandContext {
  info: TerminalInfo;
  session: SessionUsage;
  write: (text: string) => void;
  reset: () => void;
}

function handleCommand(
  input: string,
  ctx: CommandContext,
): "handled" | "exit" | "run" {
  if (!input.startsWith("/")) return "run";

  const [command] = input.split(/\s+/, 1);
  switch (command) {
    case "/exit":
    case "/quit":
      return "exit";
    case "/help":
      ctx.write(helpText());
      return "handled";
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
      ctx.write("\x1b[2J\x1b[3J\x1b[H");
      ctx.write(renderBanner(ctx.info) + "\n");
      return "handled";
    default:
      ctx.write("  " + ui.warn(`未知命令 ${command}，输入 /help 查看可用命令`) + "\n");
      return "handled";
  }
}

function helpText(): string {
  const rows: [string, string][] = [
    ["/help", "显示命令列表"],
    ["/tools", "列出当前可用工具"],
    ["/model", "查看当前模型"],
    ["/workspace", "查看工作区路径"],
    ["/cost", "查看本次会话 token 用量"],
    ["/reset", "清空会话上下文"],
    ["/clear", "清屏并重新显示横幅"],
    ["/exit", "退出（也可 Ctrl+D）"],
  ];
  const lines = ["", "  " + ui.bold("commands")];
  for (const [name, desc] of rows) {
    lines.push(`  ${ui.accent(name.padEnd(12))} ${ui.dim(desc)}`);
  }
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

function toolCallLine(call: ToolCallInfo): string {
  const summary = summarize(call);
  const room = Math.max(12, terminalColumns() - 20);
  const detail = summary ? "  " + ui.dim(truncateVisible(summary, room)) : "";
  return `  ${ui.tool(sym.tool)} ${ui.bold(call.name)}${detail}`;
}

function toolResultLine(result: ToolResultInfo): string {
  const room = Math.max(12, terminalColumns() - 14);
  if (result.ok) {
    return `    ${ui.ok(sym.ok)} ${ui.dim(truncateVisible(previewText(result.content), room))}`;
  }
  const code = result.error?.code ?? "ERROR";
  const detail = previewText(result.content);
  return `    ${ui.err(sym.fail)} ${ui.err(code)}${detail ? " " + ui.dim(truncateVisible(detail, room)) : ""}`;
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

function previewText(content: string): string {
  const lines = content.trim().split("\n");
  const first = (lines[0] ?? "").trim();
  const extra = lines.length - 1;
  if (!first) return extra > 0 ? `(+${extra} lines)` : "";
  return extra > 0 ? `${first}  (+${extra} lines)` : first;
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
