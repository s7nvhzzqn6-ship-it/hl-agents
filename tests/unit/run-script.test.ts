import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRunScriptTool } from "../../packages/harness/src/tools/run-script.ts";

test("run_script: 列出 scripts/ 下的封装脚本并安全转义参数执行", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-run-script-"));
  try {
    await mkdir(path.join(workspace, "scripts"), { recursive: true });
    await writeFile(
      path.join(workspace, "scripts", "check.sh"),
      "#!/usr/bin/env bash\n# 用途：跑一遍 005 全量检查\n# 用法：check.sh [timeout]\necho ok\n",
    );
    const calls: Array<Record<string, unknown>> = [];
    const tool = createRunScriptTool({
      workspace,
      environment: "windows",
      runBash: async (input) => {
        calls.push(input);
        return { ok: true, content: "ok\n", meta: { exitCode: 0 } };
      },
    });
    const ctx = {} as never;

    const listed = await tool.run({}, ctx);
    assert.equal(listed.ok, true);
    assert.match(listed.content, /check\.sh/);
    assert.match(listed.content, /跑一遍 005 全量检查/);
    assert.match(listed.content, /run_script/);

    const ran = await tool.run(
      { name: "check.sh", args: ["a b", "it's"], timeoutMs: 9_999_999 },
      ctx,
    );
    assert.equal(ran.ok, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.timeout_ms, 300_000);
    assert.equal(calls[0]?.command, "bash 'scripts/check.sh' 'a b' 'it'\\''s'");

    const cwdRan = await tool.run({ name: "scripts/check.sh", cwd: "." }, ctx);
    assert.equal(cwdRan.ok, true);
    assert.equal(calls[1]?.command, "cd '.' && bash 'scripts/check.sh'");

    const missing = await tool.run({ name: "nope.sh" }, ctx);
    assert.equal(missing.ok, false);
    assert.equal(missing.error?.code, "NOT_FOUND");
    assert.match(missing.content, /check\.sh/);

    const escape = await tool.run({ name: "../secret.sh" }, ctx);
    assert.equal(escape.ok, false);
    assert.equal(escape.error?.code, "INVALID_ARGS");
  } finally {
    await rm(workspace, { recursive: true, force: true });
  }
});
