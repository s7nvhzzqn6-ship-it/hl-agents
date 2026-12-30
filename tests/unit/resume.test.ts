import { test } from "vitest";
import assert from "node:assert/strict";
import type { TurnView } from "@hl/contracts";
import {
  isContinuationText,
  pruneIncompleteToolCalls,
  resumeContextFor,
  sanitizeBlockedText,
} from "@hl/domain-bots";

function turn(overrides: Partial<TurnView> = {}): TurnView {
  return {
    id: "turn-1",
    botId: "main",
    clientTurnId: "ct-1",
    status: "failed",
    startedAt: 1,
    user: { id: "u1", role: "user", content: "把 7.38 编译产物更新到 213 并重启", createdAt: 1 },
    tools: [],
    ...overrides,
  };
}

test("resume: 识别短句‘继续’，拒绝否定表达", () => {
  assert.equal(isContinuationText("继续"), true);
  assert.equal(isContinuationText("继续 执行这个"), true);
  assert.equal(isContinuationText("接着做吧"), true);
  assert.equal(isContinuationText("不要继续"), false);
  assert.equal(isContinuationText("停止"), false);
  assert.equal(isContinuationText("帮我写一个完整的测试用例脚本"), false);
});

test("resume: 内容拦截脱敏保留语义并去掉 FTP 关键字", () => {
  const scrubbed = sanitizeBlockedText(
    "用 tftp 下载 /srv/tftp 的镜像，另存为 report.img",
    "另存为",
    { guardrail: "egress-block-guard", reason: "Content blocked: plain_ftp pattern detected" },
  );
  assert.doesNotMatch(scrubbed, /ftp|另存为/i);
  assert.match(scrubbed, /文件传输/);
  assert.match(scrubbed, /\[REDACTED\]/);
});

test("resume: pruneIncompleteToolCalls 保留完整工具组并丢弃残缺尾部", () => {
  const messages = [
    { role: "system" as const, content: "system" },
    { role: "user" as const, content: "task" },
    {
      role: "assistant" as const,
      content: "",
      toolCalls: [{ id: "c1", name: "bash", arguments: "{}" }],
    },
    { role: "tool" as const, toolCallId: "c1", content: "ok" },
    {
      role: "assistant" as const,
      content: "",
      toolCalls: [{ id: "c2", name: "bash", arguments: "{}" }],
    },
  ];
  const kept = pruneIncompleteToolCalls(messages);
  assert.equal(kept.some((m) => m.toolCalls?.some((call) => call.id === "c2")), false);
  assert.equal(kept.some((m) => m.toolCallId === "c1"), true);
});

test("resume: 连续‘继续’后会找回最初未完成的任务并带上最近步骤", () => {
  const turns: TurnView[] = [
    turn({
      id: "turn-img",
      status: "failed",
      errorCode: "CONTENT_BLOCKED",
      user: {
        id: "u0",
        role: "user",
        content: "监听 7.38 编译产物并更新到 188.213，然后重启",
        createdAt: 1,
      },
      tools: [
        {
          callId: "t1",
          name: "bash",
          state: "done",
          summary: "nportal tasks --limit 3",
        },
        {
          callId: "t2",
          name: "bash",
          state: "done",
          summary: "sed -n 70,120p image_update.py # tftp 下载说明",
        },
      ],
    }),
    turn({
      id: "turn-more",
      status: "aborted",
      errorCode: "ABORTED",
      user: { id: "u1", role: "user", content: "继续", createdAt: 2 },
      tools: [],
    }),
  ];
  const note = resumeContextFor(turns, "继续");
  assert.match(note, /继续上一轮未完成的任务/);
  assert.match(note, /7\.38 编译产物并更新到 188\.213/);
  assert.match(note, /nportal tasks --limit 3/);
  assert.doesNotMatch(note, /tftp/i);
  assert.match(note, /不要从头重做/);
  assert.equal(resumeContextFor(turns, "重新写一个脚本"), "");
});
