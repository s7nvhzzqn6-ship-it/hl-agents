import { DeepSeekProvider } from "@hl/ai";
import { startTerminal } from "@hl/tui";
import type { RunEvent } from "@hl/agent-core";
import { ConfigError, loadConfig } from "../../config/index.ts";
import { createHarness, ensureWorkspace } from "../../app/index.ts";

interface CliOptions {
  allowBash: boolean;
  configPath?: string;
  help: boolean;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const options = parseArgs(argv);
  if (options.help) {
    printHelp();
    return;
  }

  const config = await loadConfig({ path: options.configPath });
  await ensureWorkspace(config);
  const allowBash = options.allowBash;

  const provider = new DeepSeekProvider({
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    model: config.model,
    temperature: config.temperature,
    maxTokens: config.maxOutputTokens,
    timeoutMs: config.timeoutMs,
  });

  const logger = (event: Record<string, unknown>): void => {
    process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
  };

  const { runtime } = createHarness({
    config,
    provider,
    allowBash,
    logger,
  });

  if (!process.stdin.isTTY) {
    await runOnce(runtime, config.workspace);
    return;
  }

  await startTerminal({
    run: (userInput, signal) => runtime.run(userInput, signal),
    reset: () => runtime.reset(),
  });
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { allowBash: true, help: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--allow-bash") options.allowBash = true;
    else if (arg === "--no-bash") options.allowBash = false;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--config") {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) {
        throw new ConfigError("--config requires a path");
      }
      options.configPath = next;
      index += 1;
    } else {
      throw new ConfigError(`unknown argument: ${arg}`);
    }
  }
  return options;
}

async function runOnce(
  runtime: ReturnType<typeof createHarness>["runtime"],
  workspace: string,
): Promise<void> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const prompt = Buffer.concat(chunks).toString("utf8").trim();
  if (!prompt) {
    process.stderr.write("hl: empty input\n");
    process.exitCode = 1;
    return;
  }
  const signal = new AbortController().signal;
  let failed = false;
  for await (const event of runtime.run(prompt, signal)) {
    if (event.type === "error") failed = true;
    renderOnce(event);
  }
  if (failed) process.exitCode = 1;
  process.stderr.write(`hl: workspace ${workspace}\n`);
}

function renderOnce(event: RunEvent): void {
  if (event.type === "text") process.stdout.write(event.delta);
  else if (event.type === "tool_call") process.stderr.write(`[tool] ${event.call.name}\n`);
  else if (event.type === "error") process.stderr.write(`[error] ${event.message}\n`);
  else if (event.type === "done") process.stdout.write("\n");
}

function printHelp(): void {
  process.stdout.write(
    [
      "hl — minimal personal assistant harness",
      "",
      "Usage: hl [options]",
      "",
      "  --no-bash       disable the bash tool (enabled by default)",
      "  --allow-bash    kept for compatibility; bash is on by default",
      "  --config PATH   use a specific config file",
      "  -h, --help      show this help",
      "",
      "Config: ./.hl/config.yaml or ~/.hl/config.yaml",
    ].join("\n") + "\n",
  );
}
