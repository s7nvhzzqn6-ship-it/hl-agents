import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

function sse(events: unknown[]): string {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");
}

test("M0 CLI e2e: hl -> fake DeepSeek -> write tool -> reply", async () => {
  let requestCount = 0;
  const server = createServer((request, response) => {
    request.resume();
    requestCount += 1;
    response.writeHead(200, { "content-type": "text/event-stream" });

    if (requestCount === 1) {
      response.write(
        sse([
          {
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_1",
                      function: {
                        name: "write",
                        arguments: JSON.stringify({
                          path: "notes/cli.md",
                          content: "hi from cli",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
          },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
        ]),
      );
    } else {
      response.write(
        sse([
          { choices: [{ delta: { content: "done" } }] },
          { choices: [{ delta: {}, finish_reason: "stop" }] },
        ]),
      );
    }
    response.end("data: [DONE]\n\n");
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;

  const root = await mkdtemp(path.join(tmpdir(), "hl-cli-"));
  const workspace = path.join(root, "ws");
  await mkdir(workspace, { recursive: true });
  const configPath = path.join(root, "config.yaml");
  await writeFile(
    configPath,
    [
      "provider:",
      "  kind: deepseek",
      `  base_url: http://127.0.0.1:${port}`,
      "  model: test-model",
      "  api_key: test-key",
      "workspace: ./ws",
      "max_steps: 4",
    ].join("\n"),
    "utf8",
  );

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
  const bin = path.join(repoRoot, "packages/harness/bin/hl.mjs");

  try {
    const child = spawn(process.execPath, [bin, "--config", configPath], {
      cwd: root,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.stdin.end("write a file for me\n");

    const code = await new Promise<number | null>((resolve) => {
      child.on("close", (exitCode) => resolve(exitCode));
    });

    assert.equal(code, 0, stderr);
    assert.match(stdout, /done/);
    assert.match(stderr, /\[tool\] write/);
    assert.equal(
      await readFile(path.join(workspace, "notes/cli.md"), "utf8"),
      "hi from cli",
    );
    assert.equal(requestCount, 2);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
