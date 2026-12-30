import { test } from "vitest";
import assert from "node:assert/strict";
import { recallQueryOf } from "@hl/domain-bots";

test("recallQueryOf: 短追问（继续/那5步）会带上最近用户原话里的任务关键词", () => {
  const query = recallQueryOf(
    [
      { role: "user", content: "更早的无关任务：查一下天气" },
      { role: "assistant", content: "上一轮已中止" },
      {
        role: "user",
        content:
          "1 你把全局hzbs 开关打开 2 发送信令摘要报文 ip 1.2.3.4 teid 2222 gsd 1111 3 opencli 查询 4 下发 gsd 规则 5 发 gtpu 报文",
      },
      { role: "assistant", content: "已中止" },
    ],
    "设备启动起来，先进行pre操作，再进行我给你说的那5步操作",
  );
  assert.match(query, /hzbs/);
  assert.match(query, /gtpu/);
  assert.match(query, /那5步操作/);
  // 最近一句信息足够，不再把更早的无关任务混进来
  assert.doesNotMatch(query, /天气/);
});

test("recallQueryOf: 连续「继续」时跳过空话并带上更早的任务上下文", () => {
  const query = recallQueryOf(
    [
      { role: "user", content: "你重启一下188.213 设备吧，等起来了跟我说" },
      { role: "assistant", content: "已中止" },
      { role: "user", content: "继续" },
    ],
    "继续",
  );
  assert.match(query, /188\.213/);
  assert.match(query, /继续$/);
});

test("recallQueryOf: 超长历史只保留尾部，当前消息优先保留", () => {
  const query = recallQueryOf(
    [
      { role: "user", content: "旧任务".repeat(400) },
      { role: "user", content: "当前相关任务：检查 device uptime" },
    ],
    "继续",
  );
  assert.ok(query.length <= 900);
  assert.match(query, /device uptime/);
  assert.match(query, /继续$/);
});
