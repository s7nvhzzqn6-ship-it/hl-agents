import { test } from "vitest";
import assert from "node:assert/strict";
import { inferMcpReadOnly } from "@hl/harness";

test("mcp: 无 annotations 的常见只读工具名按可并行只读处理，写工具仍串行", () => {
  assert.equal(inferMcpReadOnly({ name: "mail_list" }), true);
  assert.equal(inferMcpReadOnly({ name: "get_email" }), true);
  assert.equal(inferMcpReadOnly({ name: "search_messages" }), true);
  assert.equal(inferMcpReadOnly({ name: "list", readOnly: true }), true);
  assert.equal(inferMcpReadOnly({ name: "send_email" }), false);
  assert.equal(inferMcpReadOnly({ name: "delete_message" }), false);
  assert.equal(inferMcpReadOnly({ name: "get_or_create_thread" }), false);
  assert.equal(inferMcpReadOnly({ name: "search_messages", destructive: true }), false);
  assert.equal(inferMcpReadOnly({ name: "custom_tool" }), false);
});
