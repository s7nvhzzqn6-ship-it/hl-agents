import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ToolContext } from "@hl/agent-core";
import { createImageGenerateTool, createImageViewTool } from "@hl/harness";

function context(workspace: string): ToolContext {
  return {
    turnId: "turn-test",
    runId: "run-test",
    workspace,
    signal: new AbortController().signal,
    log: () => {},
    budget: { maxSteps: 8, maxToolCalls: 8 },
    callId: "call-test",
  };
}

test("image_generate: 调用 images API 并把图片保存到工作区", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-image-gen-"));
  let requested = "";
  try {
    const tool = createImageGenerateTool({
      apiKey: "test-key",
      baseUrl: "https://api.example.com/v1",
      model: "image-model",
      fetchImpl: async (input, init) => {
        requested = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as { prompt?: string };
        assert.equal(body.prompt, "a cat");
        return new Response(
          JSON.stringify({ data: [{ b64_json: Buffer.from("png-bytes").toString("base64") }] }),
          { status: 200 },
        );
      },
    });
    const result = await tool.run({ prompt: "a cat" }, context(workspace));
    assert.equal(result.ok, true);
    assert.match(requested, /^https:\/\/api\.example\.com\/v1\/images\/generations$/);
    const relative = result.meta?.path as string;
    assert.match(relative, /^\.hl\/generated\/img-.+\.png$/);
    assert.equal(await readFile(path.join(workspace, relative), "utf8"), "png-bytes");
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("image_view: 把工作区图片作为多模态输入返回", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-image-view-"));
  try {
    await writeFile(path.join(workspace, "downloaded.png"), Buffer.from("png-bytes"), "utf8");
    const tool = createImageViewTool();
    const result = await tool.run({ path: "downloaded.png" }, context(workspace));
    assert.equal(result.ok, true);
    assert.equal(result.images?.length, 1);
    assert.equal(result.images?.[0]?.url, "data:image/png;base64," + Buffer.from("png-bytes").toString("base64"));
    assert.equal(result.meta?.path, "downloaded.png");
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

test("image_view: 拒绝非图片与越界路径", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-image-view-bad-"));
  try {
    await writeFile(path.join(workspace, "note.txt"), "hello", "utf8");
    const tool = createImageViewTool();
    const notImage = await tool.run({ path: "note.txt" }, context(workspace));
    assert.equal(notImage.ok, false);
    assert.equal(notImage.error?.code, "INVALID_ARGS");
    const outside = await tool.run({ path: "../secret.png" }, context(workspace));
    assert.equal(outside.ok, false);
    assert.equal(outside.error?.code, "PATH_OUTSIDE_WORKSPACE");
  } finally {
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
