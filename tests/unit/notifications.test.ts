import { test } from "vitest";
import assert from "node:assert/strict";
import { NotificationDispatcher, renderNotificationTemplate } from "@hl/host";
import type { ConnectorCallInput } from "@hl/host";
import type { NotificationEvent } from "@hl/contracts";

const EVENT: NotificationEvent = {
  kind: "run.finished",
  title: "任务完成",
  message: "摘要",
  status: "succeeded",
  taskName: "日报",
  summary: "已生成日报",
  createdAt: 1_700_000_000_000,
};

test("notification: templates are plain substitution and bounded", () => {
  assert.equal(
    renderNotificationTemplate("{{task.name}} {{run.status}}：{{run.summary}}", EVENT),
    "日报 succeeded：已生成日报",
  );
  assert.equal(renderNotificationTemplate("{{unknown}}", EVENT), "{{unknown}}");
});

test("notification: connector channels resolve secrets and isolate failures", async () => {
  const calls: ConnectorCallInput[] = [];
  const dispatcher = new NotificationDispatcher();
  const results = await dispatcher.dispatch(
    EVENT,
    [
      { type: "desktop" },
      {
        type: "connector",
        connectorId: "feishu",
        tool: "send",
        titleTemplate: "{{task.name}} 完成",
        messageTemplate: "{{run.summary}}",
        input: { token: "vault://cred-1/secret" },
        secrets: ["token"],
      },
      { type: "connector", connectorId: "broken", tool: "send", messageTemplate: "x" },
    ],
    {
      callConnector: async (input) => {
        calls.push(input);
        return input.connectorId === "broken"
          ? { ok: false, error: { message: "CONNECTOR_DOWN" } }
          : { ok: true };
      },
      resolveSecret: async (ref) => (ref === "vault://cred-1/secret" ? "resolved-token" : null),
      startSkill: async () => undefined,
      logger: () => undefined,
    },
  );

  assert.equal(calls.length, 2, "desktop 通道不应调用连接器");
  assert.equal(calls[0]?.input.title, "日报 完成");
  assert.equal(calls[0]?.input.message, "已生成日报");
  assert.equal(calls[0]?.input.token, "resolved-token");
  assert.equal(results[0]?.ok, true);
  assert.equal(results[1]?.ok, true);
  assert.equal(results[2]?.ok, false);
  assert.match(results[2]?.error ?? "", /CONNECTOR_DOWN/);
});

test("notification: missing secret fails only that channel", async () => {
  const dispatcher = new NotificationDispatcher();
  const results = await dispatcher.dispatch(
    EVENT,
    [
      {
        type: "connector",
        connectorId: "mail",
        tool: "send",
        input: { token: "vault://cred-missing/secret" },
        secrets: ["token"],
      },
    ],
    {
      callConnector: async () => ({ ok: true }),
      resolveSecret: async () => null,
      startSkill: async () => undefined,
    },
  );
  assert.equal(results[0]?.ok, false);
  assert.match(results[0]?.error ?? "", /SECRET_RESOLUTION_FAILED/);
});
