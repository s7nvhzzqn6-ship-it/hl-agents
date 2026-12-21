/**
 * Workflow 状态机定义示范：把 continueWorkflowRun 的隐式状态转移显式化。
 * 本次只做声明 + 合法性校验，不改变现有编排流程（行为不变）。
 * 蓝本：packages/host/src/manager/workflow-api.ts 的 continueWorkflowRun。
 */
import type { FsmDefinition } from "./fsm.ts";

export type WorkflowFsmState =
  | "running"
  | "waiting_approval"
  | "waiting"
  | "succeeded"
  | "failed"
  | "interrupted"
  | "cancelled";

export type WorkflowFsmEventType =
  | "STEP_STARTED"
  | "APPROVAL_REQUESTED"
  | "APPROVAL_RESOLVED"
  | "APPROVAL_REJECTED"
  | "WAIT_STARTED"
  | "RESUMED"
  | "RUN_SUCCEEDED"
  | "RUN_FAILED"
  | "RUN_CANCELLED"
  | "RECOVERED";

const TERMINAL = new Set<WorkflowFsmState>(["succeeded", "failed", "interrupted", "cancelled"]);

/** workflow 状态转移表：返回 null 表示非法转移（调用方据此报错） */
export const workflowFsmDefinition: FsmDefinition<WorkflowFsmState> = {
  id: "workflow",
  initial: "running",
  isTerminal: (state) => TERMINAL.has(state),
  transition: ({ state, event }) => {
    if (TERMINAL.has(state)) return null; // 终态不再转移
    switch (event.type) {
      case "STEP_STARTED":
        return state === "running" ? { state: "running" } : null;
      case "APPROVAL_REQUESTED":
        return state === "running" ? { state: "waiting_approval", actions: ["persistApprovalId"] } : null;
      case "APPROVAL_RESOLVED":
        return state === "waiting_approval" ? { state: "running", actions: ["clearApprovalId"] } : null;
      case "APPROVAL_REJECTED":
        return state === "waiting_approval" ? { state: "cancelled", actions: ["clearApprovalId"] } : null;
      case "WAIT_STARTED":
        return state === "running" ? { state: "waiting", actions: ["setResumeAt"] } : null;
      case "RESUMED":
        return state === "waiting" ? { state: "running" } : null;
      case "RUN_SUCCEEDED":
        return state === "running" ? { state: "succeeded" } : null;
      case "RUN_FAILED":
        return state === "running" || state === "waiting" || state === "waiting_approval"
          ? { state: "failed" }
          : null;
      case "RUN_CANCELLED":
        return { state: "cancelled" };
      case "RECOVERED":
        return state === "waiting_approval" || state === "waiting" ? { state: "running" } : null;
      default:
        return null;
    }
  },
};

/** 校验转移是否合法（供 host 在 patchRun 前调用，行为不变） */
export function isLegalWorkflowTransition(
  from: WorkflowFsmState,
  eventType: WorkflowFsmEventType,
): boolean {
  return workflowFsmDefinition.transition({
    state: from,
    event: { type: eventType },
    emit: () => {},
  }) !== null;
}
