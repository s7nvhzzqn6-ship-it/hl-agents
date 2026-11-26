import { mkdir } from "node:fs/promises";
import { AgentRuntime, ToolRegistry } from "@hl/agent-core";
import type { Provider } from "@hl/ai";
import type { AppConfig } from "../config/index.ts";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "../tools/index.ts";

export interface HarnessOptions {
  config: AppConfig;
  provider: Provider;
  allowBash: boolean;
  surface?: "cli" | "web";
  logger?: (event: Record<string, unknown>) => void;
}

export interface Harness {
  runtime: AgentRuntime;
  registry: ToolRegistry;
  systemPrompt: string;
}

export function createHarness(options: HarnessOptions): Harness {
  const registry = new ToolRegistry();
  registry.register(createReadTool());
  registry.register(createWriteTool());
  registry.register(createEditTool());
  registry.register(createBashTool({ allowed: options.allowBash }));

  const systemPrompt = [
    options.surface === "web"
      ? "You are hl, a personal assistant harness running on the user's machine."
      : "You are hl, a personal assistant harness running in a terminal.",
    `Workspace: ${options.config.workspace}`,
    "Use the available tools to inspect and change files.",
    "read before edit; edit requires a unique old_string.",
    "Keep replies concise. After tool results, continue until the task is complete.",
    "Never claim success without checking the result.",
  ].join("\n");

  const runtime = new AgentRuntime({
    provider: options.provider,
    model: options.config.model,
    tools: registry,
    systemPrompt,
    workspace: options.config.workspace,
    maxSteps: options.config.maxSteps,
    maxToolCalls: options.config.maxToolCalls,
    maxContextChars: options.config.maxContextChars,
    temperature: options.config.temperature,
    maxTokens: options.config.maxOutputTokens,
    logger: options.logger,
  });

  return { runtime, registry, systemPrompt };
}

export async function ensureWorkspace(config: AppConfig): Promise<void> {
  await mkdir(config.workspace, { recursive: true });
}
