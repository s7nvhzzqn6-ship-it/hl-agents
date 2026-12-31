import { describe, expect, it } from "vitest";
import type { TurnView } from "@hl/contracts";
import { applyRun, isGuardrailErrorCode } from "./helpers.ts";

function runningTurn(): TurnView {
  const now = Date.now();
  return {
    id: "turn-1",
    botId: "main",
    clientTurnId: "client-1",
    status: "running",
    startedAt: now,
    user: { id: "u1", role: "user", content: "run task", createdAt: now },
    assistant: { id: "a1", role: "assistant", content: "", createdAt: now },
    tools: [],
  };
}

describe("chat run helpers", () => {
  it("applies tool_progress steps to the matching delegate_task card without disturbing other tools", () => {
    let turn = runningTurn();
    turn = applyRun(turn, {
      type: "tool_call",
      call: {
        id: "call-delegate",
        name: "delegate_task",
        arguments: JSON.stringify({ task: "跑测试", mode: "execute" }),
      },
    });
    turn = applyRun(turn, {
      type: "tool_call",
      call: { id: "call-other", name: "read", arguments: JSON.stringify({ path: "a.txt" }) },
    });
    turn = applyRun(turn, {
      type: "tool_progress",
      callId: "call-delegate",
      name: "delegate_task",
      content: "后台执行中",
      steps: [
        { name: "bash", state: "running", summary: "npm test", preview: "running" },
        { name: "read", state: "done", summary: "a.txt" },
      ],
    });
    const delegate = turn.tools.find((tool) => tool.callId === "call-delegate");
    const other = turn.tools.find((tool) => tool.callId === "call-other");
    expect(delegate?.steps).toHaveLength(2);
    expect(delegate?.steps?.[0]).toMatchObject({
      name: "bash",
      state: "running",
      summary: "npm test",
      preview: "running",
    });
    expect(delegate?.steps?.[1]).toMatchObject({ name: "read", state: "done" });
    expect(delegate?.preview).toBe("后台执行中");
    expect(other?.steps).toBeUndefined();
    // 最终 tool_result 仍会落 done 状态与预览，已收集的步骤保留
    turn = applyRun(turn, {
      type: "tool_result",
      call: {
        id: "call-delegate",
        name: "delegate_task",
        arguments: JSON.stringify({ task: "跑测试", mode: "execute" }),
      },
      result: { ok: true, content: "测试通过" },
    });
    const finished = turn.tools.find((tool) => tool.callId === "call-delegate");
    expect(finished?.state).toBe("done");
    expect(finished?.steps).toHaveLength(2);
    expect(finished?.preview).toBe("测试通过");
  });

  it("clears previous round process narration when a new step starts", () => {
    let turn = applyRun(runningTurn(), {
      type: "text",
      delta: "第一轮进度旁白：我先检查设备",
    });
    expect(turn.assistant?.content).toBe("第一轮进度旁白：我先检查设备");
    turn = applyRun(turn, { type: "step", index: 2 } as never);
    expect(turn.assistant?.content).toBe("");
    turn = applyRun(turn, { type: "text", delta: "## 最终结果\n\n全部通过。" });
    expect(turn.assistant?.content).toBe("## 最终结果\n\n全部通过。");
  });

  it("classifies guardrail/blocked tool errors separately from real failures", () => {
    expect(isGuardrailErrorCode("DELEGATE_REQUIRED")).toBe(true);
    expect(isGuardrailErrorCode("SKILL_WRAPPER_PREFERRED")).toBe(true);
    expect(isGuardrailErrorCode("WRITE_SCOPE_VIOLATION")).toBe(true);
    expect(isGuardrailErrorCode("WRITE_SCOPE_VIOLATION")).toBe(true);
    expect(isGuardrailErrorCode("EXIT_1")).toBe(false);
    expect(isGuardrailErrorCode(undefined)).toBe(false);
  });

  it("ignores malformed tool_progress updates without crashing", () => {
    let turn = runningTurn();
    turn = applyRun(turn, {
      type: "tool_call",
      call: { id: "call-delegate", name: "delegate_task", arguments: "{}" },
    });
    const same = applyRun(turn, {
      type: "tool_progress",
      callId: "call-delegate",
      name: "delegate_task",
      steps: [{ name: "bash", state: "weird" }, { state: "done" }] as never,
    });
    const delegate = same.tools.find((tool) => tool.callId === "call-delegate");
    expect(delegate?.steps).toHaveLength(1);
    expect(delegate?.steps?.[0]).toMatchObject({ name: "bash", state: "error" });
  });
});
