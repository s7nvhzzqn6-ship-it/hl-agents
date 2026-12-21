import { createRequire } from "node:module";
import { createProvider } from "@hl/ai";
import { ConfigError, createFileLogger, createStderrLogger, ensureWorkspace, loadConfig } from "@hl/harness";
import type { Logger } from "@hl/harness";
import { providerSupportsImages } from "@hl/contracts";
import { startWebServer } from "./server.ts";

const require = createRequire(import.meta.url);
const VERSION = (require("../package.json") as { version?: string }).version ?? "0.0.0";

interface CliOptions {
  allowBash: boolean;
  configPath?: string;
  help: boolean;
  host?: string;
  port: number;
  publicUrl?: string;
  verbose: boolean;
  noBridge: boolean;
}

export async function main(argv: string[] = process.argv.slice(2)): Promise<void> {
  const options = parseArgs(argv);
  if (options.help) {
    printHelp();
    return;
  }

  const config = await loadConfig({ path: options.configPath });
  await ensureWorkspace(config);
  const provider = createProvider({
    provider: config.provider ?? "deepseek",
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    model: config.model,
    supportsImages: providerSupportsImages(config.provider ?? "deepseek", config.model),
    temperature: config.temperature,
    maxTokens: config.maxOutputTokens,
    timeoutMs: config.timeoutMs,
  });
  const logger: Logger = options.verbose ? createStderrLogger() : createFileLogger();

  const server = await startWebServer({
    config,
    provider,
    allowBash: options.allowBash,
    // 用户要求默认直接执行，不再逐次弹危险操作确认。
    requireToolApproval: false,
    version: VERSION,
    port: options.port,
    host: options.host,
    publicUrl: options.publicUrl,
    logger,
    autoStartBridge: !options.noBridge,
  });

  process.stdout.write("hl-web listening on " + server.url + "\n");
  for (const url of server.lanUrls) {
    process.stdout.write("lan: " + url + "\n");
  }
  process.stdout.write("bootstrap: " + server.bootstrapUrl + "\n");
  process.stdout.write("Open the bootstrap URL once to set the session cookie.\n");

  const shutdown = async (): Promise<void> => {
    await server.close();
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = {
    allowBash: true,
    help: false,
    port: 8787,
    verbose: false,
    noBridge: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--allow-bash") options.allowBash = true;
    else if (arg === "--no-bash") options.allowBash = false;
    else if (arg === "--no-bridge") options.noBridge = true;
    else if (arg === "--verbose") options.verbose = true;
    else if (arg === "--help" || arg === "-h") options.help = true;
    else if (arg === "--lan") {
      options.host = "0.0.0.0";
    } else if (arg === "--host") {
      const next = argv[index + 1];
      if (!next) throw new ConfigError("--host requires an address");
      options.host = next;
      index += 1;
    } else if (arg === "--port") {
      const next = argv[index + 1];
      const port = Number(next);
      if (!next || !Number.isInteger(port) || port < 0 || port > 65535) {
        throw new ConfigError("--port requires a valid port");
      }
      options.port = port;
      index += 1;
    } else if (arg === "--public-url") {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) throw new ConfigError("--public-url requires a URL");
      options.publicUrl = next;
      index += 1;
    } else if (arg === "--config") {
      const next = argv[index + 1];
      if (!next || next.startsWith("--")) throw new ConfigError("--config requires a path");
      options.configPath = next;
      index += 1;
    } else {
      throw new ConfigError("unknown argument: " + arg);
    }
  }
  return options;
}

function printHelp(): void {
  process.stdout.write(
    [
      "hl-web [options]",
      "",
      "  --lan               listen on 0.0.0.0 (phone access on same network)",
      "  --host <addr>       listen address (default 127.0.0.1)",
      "  --port <n>          listen port (default 8787)",
      "  --public-url <url>  phone/remote base URL for the bootstrap link",
      "  --config <path>     config file",
      "  --no-bash           disable the bash tool",
      "  --no-bridge         do not auto-start the Windows notify bridge",
      "  --verbose           log to stderr",
      "  -h, --help          show help",
      "",
    ].join("\n"),
  );
}
