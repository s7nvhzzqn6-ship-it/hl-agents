import { spawn } from "node:child_process";
import type { Tool, ToolResult } from "@hl/agent-core";
import { asObject, fail, InputError, optionalNumber, requiredString, truncateUtf8 } from "./input.ts";

const MAX_CAPTURE_BYTES = 1024 * 1024;
const MAX_CONTENT_BYTES = 64 * 1024;

export function createBashTool(options: { allowed: boolean; defaultTimeoutMs?: number }): Tool {
  return {
    name: "bash",
    description: "Run a shell command inside the workspace. Use only when necessary.",
    risk: "destructive",
    idempotent: false,
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string" },
        timeout_ms: { type: "number" },
      },
      required: ["command"],
      additionalProperties: false,
    },
    async run(raw, ctx): Promise<ToolResult> {
      if (!options.allowed) {
        return fail("PERMISSION", "bash is disabled; remove --no-bash to enable it");
      }
      try {
        const input = asObject(raw);
        const command = requiredString(input, "command");
        const requested = optionalNumber(input, "timeout_ms") ?? options.defaultTimeoutMs ?? 30_000;
        const timeoutMs = Math.min(Math.max(Math.floor(requested), 1_000), 120_000);
        return await runCommand(command, timeoutMs, ctx.workspace, ctx.signal);
      } catch (error) {
        if (error instanceof InputError) return fail("INVALID_ARGS", error.message);
        return fail("INTERNAL", error instanceof Error ? error.message : String(error));
      }
    },
  };
}

async function runCommand(
  command: string,
  timeoutMs: number,
  workspace: string,
  signal: AbortSignal,
): Promise<ToolResult> {
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: workspace, PWD: workspace };
  for (const key of Object.keys(env)) {
    if (/(API_KEY|TOKEN|SECRET|PASSWORD|SSH_AUTH_SOCK)/i.test(key)) delete env[key];
  }

  return await new Promise<ToolResult>((resolve) => {
    const child = spawn("bash", ["--noprofile", "--norc", "-c", command], {
      cwd: workspace,
      env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let captured = 0;
    let overflow = false;
    let timedOut = false;
    let settled = false;

    const killGroup = (): void => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };

    const finish = (result: ToolResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      resolve(result);
    };

    const append = (chunk: Buffer, stream: "out" | "err"): void => {
      if (overflow) return;
      const remaining = MAX_CAPTURE_BYTES - captured;
      if (remaining <= 0) {
        overflow = true;
        killGroup();
        return;
      }
      const slice = chunk.subarray(0, remaining);
      captured += slice.length;
      if (stream === "out") stdout += slice.toString("utf8");
      else stderr += slice.toString("utf8");
      if (chunk.length > remaining) {
        overflow = true;
        killGroup();
      }
    };

    const onAbort = (): void => {
      killGroup();
      finish(fail("TIMEOUT", "command aborted"));
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);

    child.stdout?.on("data", (chunk: Buffer) => append(chunk, "out"));
    child.stderr?.on("data", (chunk: Buffer) => append(chunk, "err"));
    child.on("error", (error) => finish(fail("INTERNAL", error.message)));
    child.on("close", (code) => {
      const output = [stdout.trimEnd(), stderr.trimEnd()].filter(Boolean).join("\n[stderr]\n");
      if (timedOut) {
        finish(fail("TIMEOUT", `command timed out after ${timeoutMs}ms`));
        return;
      }
      if (overflow) {
        finish(fail("TOO_LARGE", "command output exceeded 1MB"));
        return;
      }
      const exitCode = code ?? -1;
      const clipped = truncateUtf8(output || "(no output)", MAX_CONTENT_BYTES);
      if (exitCode === 0) {
        finish({ ok: true, content: clipped.text, truncated: clipped.truncated, meta: { exitCode } });
        return;
      }
      finish({
        ok: false,
        content: `exit ${exitCode}\n${clipped.text}`.trim(),
        truncated: clipped.truncated,
        error: { code: "EXIT_NONZERO", message: `exit code ${exitCode}`, retryable: false },
        meta: { exitCode },
      });
    });

    if (signal.aborted) onAbort();
    else signal.addEventListener("abort", onAbort, { once: true });
  });
}
