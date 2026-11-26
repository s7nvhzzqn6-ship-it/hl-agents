import { createInterface } from "node:readline";
import type { RunEvent } from "@hl/agent-core";

export interface TerminalOptions {
  run: (input: string, signal: AbortSignal) => AsyncIterable<RunEvent>;
  reset: () => void;
  prompt?: string;
}

export async function startTerminal(options: TerminalOptions): Promise<void> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: options.prompt ?? "hl> ",
  });

  let current: AbortController | null = null;

  const onSigint = (): void => {
    if (current) {
      current.abort();
      process.stdout.write("\n[interrupted]\n");
    } else {
      rl.close();
    }
  };

  rl.on("SIGINT", onSigint);
  rl.prompt();

  for await (const line of rl) {
    const input = line.trim();
    if (!input) {
      rl.prompt();
      continue;
    }
    if (input === "/exit" || input === "/quit") {
      rl.close();
      break;
    }
    if (input === "/reset") {
      options.reset();
      process.stdout.write("[session reset]\n");
      rl.prompt();
      continue;
    }
    if (input === "/help") {
      process.stdout.write("/exit 退出  /reset 清空会话  /help 帮助\n");
      rl.prompt();
      continue;
    }

    current = new AbortController();
    try {
      for await (const event of options.run(input, current.signal)) {
        render(event);
      }
    } catch (error) {
      process.stdout.write(`\n[error] ${error instanceof Error ? error.message : String(error)}\n`);
    }
    current = null;
    rl.prompt();
  }

  rl.off("SIGINT", onSigint);
  rl.close();
}

function render(event: RunEvent): void {
  switch (event.type) {
    case "text":
      process.stdout.write(event.delta);
      break;
    case "thinking":
      break;
    case "tool_call":
      process.stdout.write(`\n[tool] ${event.call.name} ${previewArgs(event.call.arguments)}\n`);
      break;
    case "tool_result": {
      const status = event.result.ok ? "ok" : (event.result.error?.code ?? "error");
      const firstLine = event.result.content.split("\n")[0]?.slice(0, 120) ?? "";
      process.stdout.write(`[tool] ${event.call.name} ${status} ${firstLine}\n`);
      break;
    }
    case "done":
      process.stdout.write("\n");
      break;
    case "error":
      process.stdout.write(`\n[error] ${event.message}\n`);
      break;
    case "step":
      break;
  }
}

function previewArgs(raw: string): string {
  try {
    const value: unknown = JSON.parse(raw);
    if (value && typeof value === "object" && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      const key = record.path ?? record.command;
      if (typeof key === "string") return key;
    }
  } catch {
    // fall through
  }
  return raw.slice(0, 80);
}
