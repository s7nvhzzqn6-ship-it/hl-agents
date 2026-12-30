import { test } from "vitest";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { CompletionRequest, Provider, ProviderEvent } from "@hl/ai";
import { startWebServer } from "@hl/host";
import type { RunningWebServer } from "@hl/host";

const BOT = "/api/bots/main";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zl9sAAAAASUVORK5CYII=",
  "base64",
);

function config(workspace: string) {
  return {
    apiKey: "fake",
    baseUrl: "http://fake",
    model: "fake",
    workspace,
    maxSteps: 4,
    maxToolCalls: 4,
    maxContextChars: 200_000,
    configPath: null,
  };
}

async function start(
  workspace: string,
  dataDir: string,
  provider: Provider,
): Promise<RunningWebServer> {
  return await startWebServer({
    config: config(workspace),
    provider,
    allowBash: false,
    dataDir,
    botsDir: path.join(dataDir, "bots-registry"),
    port: 0,
  });
}

async function authCookie(_server: RunningWebServer): Promise<string> {
  return "";
}

interface Attachment {
  id: string;
  name: string;
  mime: string;
  size: number;
  path: string;
}

interface TurnSnapshot {
  turns: Array<{
    status: string;
    user: { content: string; attachments?: Attachment[] };
    assistant?: { content: string };
    tools: Array<{ name: string; state: string; preview?: string }>;
  }>;
}

async function snapshot(server: RunningWebServer, cookie: string, expectTurns: number) {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const response = await fetch(server.url + BOT + "/conversation", {
      headers: { Cookie: cookie },
    });
    assert.equal(response.status, 200);
    const snap = (await response.json()) as TurnSnapshot;
    const last = snap.turns[snap.turns.length - 1];
    if (snap.turns.length >= expectTurns && last && last.status !== "running") return snap;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("turn did not finish");
}

function attachmentPathFrom(text: string): string | null {
  const line = text.split("\n").find((entry) => entry.includes(".hl/uploads/") && entry.includes(".txt"));
  if (!line) return null;
  const start = line.indexOf(".hl/uploads/");
  const end = line.indexOf(".txt", start) + 4;
  return line.slice(start, end);
}

/** 记录每次模型请求；第一轮先调用 read 读取附件，第二轮再回答 */
class RecordingProvider implements Provider {
  readonly id = "recording";
  readonly requests: CompletionRequest[] = [];
  private index = 0;

  async *complete(request: CompletionRequest): AsyncIterable<ProviderEvent> {
    this.requests.push(JSON.parse(JSON.stringify(request)) as CompletionRequest);
    this.index += 1;
    if (this.index === 1) {
      const user = [...request.messages]
        .reverse()
        .find(
          (message) =>
            message.role === "user" &&
            !(typeof message.content === "string" && message.content.startsWith("以下是系统注入的上下文")),
        );
      const attachPath = attachmentPathFrom(user?.content ?? "");
      assert.ok(attachPath, "attachment path should be present in the user message");
      yield {
        type: "tool_call",
        call: {
          id: "call_read_attachment",
          name: "read",
          arguments: JSON.stringify({ path: attachPath }),
        },
      };
      yield { type: "usage", usage: { inputTokens: 20, outputTokens: 4 } };
      yield { type: "done", stopReason: "tool_use" };
      return;
    }
    if (this.index === 2) {
      yield { type: "text", delta: "attachment read ok" };
      yield { type: "usage", usage: { inputTokens: 10, outputTokens: 3 } };
      yield { type: "done", stopReason: "end" };
      return;
    }
    yield { type: "text", delta: "second turn ok" };
    yield { type: "done", stopReason: "end" };
  }
}

test("attachments: upload, serve, inject into model input and read by tools", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-attach-full-"));
  const dataDir = path.join(workspace, "web");
  const provider = new RecordingProvider();
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, provider);
    const cookie = await authCookie(server);
    const jsonHeaders = { "Content-Type": "application/json", Cookie: cookie };

    const upload = async (name: string, mime: string, body: Buffer) => {
      const response = await fetch(
        server!.url + BOT + "/uploads?name=" + encodeURIComponent(name),
        {
          method: "POST",
          headers: { Cookie: cookie, Origin: server!.url, "Content-Type": mime },
          body,
        },
      );
      if (response.status !== 201) assert.fail(await response.text());
      const attachment = (await response.json()) as Attachment;
      const stored = path.join(workspace, attachment.path);
      assert.equal((await stat(stored)).isFile(), true);
      assert.deepEqual(await readFile(stored), body);
      return attachment;
    };

    const image = await upload("photo.png", "image/png", PNG);
    const video = await upload("clip.mp4", "video/mp4", Buffer.alloc(4096, 3));
    const notes = await upload("notes.txt", "text/plain", Buffer.from("hello attachment\n"));

    assert.equal(image.mime, "image/png");
    assert.equal(video.mime, "video/mp4");
    assert.equal(notes.size, 17);

    for (const [attachment, expectedType] of [
      [image, "image/png"],
      [video, "video/mp4"],
      [notes, "text/plain"],
    ] as const) {
      const response = await fetch(
        server.url + BOT + "/uploads?path=" + encodeURIComponent(attachment.path),
        { headers: { Cookie: cookie } },
      );
      assert.equal(response.status, 200);
      assert.ok((response.headers.get("content-type") ?? "").startsWith(expectedType));
    }

    const turn = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        input: "看看这三个附件",
        clientTurnId: "ct-full-attach",
        attachments: [image, video, notes],
      }),
    });
    assert.equal(turn.status, 202);
    const snap = await snapshot(server, cookie, 1);
    const completed = snap.turns[0];
    assert.equal(completed?.status, "done");
    assert.equal(completed?.user.content, "看看这三个附件");
    assert.deepEqual(
      completed?.user.attachments?.map((item) => item.name),
      ["photo.png", "clip.mp4", "notes.txt"],
    );
    assert.equal(completed?.tools[0]?.name, "read");
    assert.equal(completed?.tools[0]?.state, "done");
    assert.match(completed?.tools[0]?.preview ?? "", /hello attachment/);

    const firstRequest = provider.requests[0];
    assert.ok(firstRequest);
    const firstUser = [...firstRequest.messages]
      .reverse()
      .find(
        (message) =>
          message.role === "user" &&
          !(typeof message.content === "string" && message.content.startsWith("以下是系统注入的上下文")),
      );
    assert.ok(firstUser);
    assert.ok(firstUser!.content.includes("[附件]"));
    for (const attachment of [image, video, notes]) {
      assert.ok(firstUser!.content.includes(attachment.name));
      assert.ok(firstUser!.content.includes(attachment.path));
    }
    // 图片已转成多模态输入，文本已提取；不支持的格式给出明确提示
    assert.equal(firstUser!.images?.length, 1);
    assert.match(firstUser!.images![0]!.url, /^data:image\/png;base64,/);
    assert.match(firstUser!.content, /\[附件内容\] notes\.txt:\nhello attachment/);
    assert.match(firstUser!.content, /clip\.mp4：暂不支持自动提取/);

    const secondRequest = provider.requests[1];
    assert.ok(secondRequest);
    const toolMessage = secondRequest.messages.find((message) => message.role === "tool");
    assert.ok(toolMessage);
    assert.match(toolMessage!.content, /hello attachment/);

    // 只发附件、不带文字也允许
    const emptyTurn = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        input: "",
        clientTurnId: "ct-full-empty",
        attachments: [notes],
      }),
    });
    assert.equal(emptyTurn.status, 202);
    const afterEmpty = await snapshot(server, cookie, 2);
    const emptyMessage = afterEmpty.turns[1];
    assert.equal(emptyMessage?.user.content, "");
    assert.equal(emptyMessage?.user.attachments?.length, 1);

    const invalid = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        input: "bad",
        clientTurnId: "ct-full-bad",
        attachments: [{ ...notes, path: ".hl/config.yaml" }],
      }),
    });
    assert.equal(invalid.status, 422);
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});

class QuietAttachmentProvider implements Provider {
  readonly id = "quiet-attachment";

  async *complete(_request: CompletionRequest): AsyncIterable<ProviderEvent> {
    yield { type: "text", delta: "ok" };
    yield { type: "done", stopReason: "end" };
  }
}

test("attachments: 拒绝空文件、越界路径、缺失文件与超量附件", async () => {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-attach-edge-"));
  const dataDir = path.join(workspace, "web");
  let server: RunningWebServer | null = null;
  try {
    server = await start(workspace, dataDir, new QuietAttachmentProvider());
    const cookie = await authCookie(server);
    const jsonHeaders = { Cookie: cookie, "Content-Type": "application/json" };

    const empty = await fetch(server.url + BOT + "/uploads?name=empty.txt", {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "text/plain" },
      body: Buffer.alloc(0),
    });
    assert.equal(empty.status, 413);
    assert.equal(((await empty.json()) as { error: { code: string } }).error.code, "UPLOAD_TOO_LARGE");

    const traversal = await fetch(
      server.url + BOT + "/uploads?path=" + encodeURIComponent("../escape.txt"),
      { headers: { Cookie: cookie } },
    );
    assert.equal(traversal.status, 404);

    const missing = await fetch(
      server.url + BOT + "/uploads?path=" + encodeURIComponent(".hl/uploads/2024-01-01/att-missing.txt"),
      { headers: { Cookie: cookie } },
    );
    assert.equal(missing.status, 404);

    const tooMany = Array.from({ length: 9 }, (_, index) => ({
      id: "att-" + index,
      name: "file-" + index + ".txt",
      mime: "text/plain",
      size: 1,
      path: ".hl/uploads/2024-01-01/att-" + index + ".txt",
    }));
    const rejected = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        input: "too many",
        clientTurnId: "ct-too-many",
        attachments: tooMany,
      }),
    });
    assert.equal(rejected.status, 422);

    const notArray = await fetch(server.url + BOT + "/turns", {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify({
        input: "bad attachments",
        clientTurnId: "ct-attach-not-array",
        attachments: "nope",
      }),
    });
    assert.equal(notArray.status, 422);

    // 文件名只保留 basename，不能借 name 跳出 uploads 目录
    const upload = await fetch(server.url + BOT + "/uploads?name=" + encodeURIComponent("../evil.txt"), {
      method: "POST",
      headers: { Cookie: cookie, "Content-Type": "text/plain" },
      body: Buffer.from("payload"),
    });
    assert.equal(upload.status, 201);
    const stored = (await upload.json()) as Attachment;
    assert.equal(stored.name, "evil.txt");
    assert.ok(stored.path.startsWith(".hl/uploads/"));
    assert.equal(stored.path.includes(".."), false);
    assert.deepEqual(await readFile(path.join(workspace, stored.path)), Buffer.from("payload"));
  } finally {
    await server?.close().catch(() => undefined);
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
});
