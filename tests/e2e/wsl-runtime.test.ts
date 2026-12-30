import { test } from "vitest";
import assert from "node:assert/strict";
import { wslAvailable } from "@hl/harness";
import { resolveAgentRuntimeEnv, runAgentCommand } from "@hl/code-agents";

const skipReason =
  process.platform !== "win32" ? "仅 Windows 宿主可执行 WSL 集成测试" : !wslAvailable() ? "未检测到可用 WSL" : false;

test("wsl runtime: 发行版内 bash 有输出且 git 可用", { skip: Boolean(skipReason) }, async () => {
  const runtime = await resolveAgentRuntimeEnv("wsl");
  assert.ok(runtime.distro.length > 0);

  const bash = await runAgentCommand("bash", ["-lc", "printf 'wsl-runtime-ok'"], {
    runtime,
    timeoutMs: 20_000,
  });
  assert.equal(bash.code, 0, bash.stderr || "bash exited non-zero");
  assert.match(bash.stdout, /wsl-runtime-ok/);

  const git = await runAgentCommand("git", ["--version"], {
    runtime,
    timeoutMs: 20_000,
  });
  assert.equal(git.code, 0, git.stderr || "git exited non-zero");
  assert.match(git.stdout, /git version/i);
});

