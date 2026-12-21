import assert from "node:assert/strict";
import { test } from "node:test";
import { isLegalWorkflowTransition, workflowFsmDefinition } from "@hl/orchestration";

test("workflow FSM: 审批挂起与恢复是合法转移", () => {
  assert.equal(isLegalWorkflowTransition("running", "APPROVAL_REQUESTED"), true);
  assert.equal(isLegalWorkflowTransition("waiting_approval", "APPROVAL_RESOLVED"), true);
  assert.equal(isLegalWorkflowTransition("waiting_approval", "APPROVAL_REJECTED"), true);
  assert.equal(isLegalWorkflowTransition("running", "APPROVAL_RESOLVED"), false);
});

test("workflow FSM: 终态不再转移", () => {
  assert.equal(isLegalWorkflowTransition("succeeded", "RUN_FAILED"), false);
  assert.equal(workflowFsmDefinition.isTerminal!("succeeded"), true);
  assert.equal(workflowFsmDefinition.isTerminal!("running"), false);
});

test("workflow FSM: 等待与恢复", () => {
  assert.equal(isLegalWorkflowTransition("running", "WAIT_STARTED"), true);
  assert.equal(isLegalWorkflowTransition("waiting", "RESUMED"), true);
  assert.equal(isLegalWorkflowTransition("running", "RUN_SUCCEEDED"), true);
});
