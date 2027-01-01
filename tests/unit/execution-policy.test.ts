import { test } from "vitest";
import assert from "node:assert/strict";
import {
  buildTaskContract,
  inferCapabilityRequirements,
  matchCapabilityTools,
  missingSpecificRequirements,
  planTurnExecution,
  resolveTurnLimits,
  singleStepAllowedTools,
  taskContractNote,
  verifyTaskEvidence,
} from "@hl/domain-bots";

test("execution policy: 稳定知识问答走直接回答，外部状态/动作走任务通道", () => {
  const direct = planTurnExecution({ input: "什么是 TCP 三次握手？" });
  assert.equal(direct.mode, "direct");
  assert.equal(direct.budgets.hardSteps, 1);
  assert.equal(direct.budgets.hardToolCalls, 0);

  assert.equal(planTurnExecution({ input: "翻译：Hello world" }).mode, "direct");
  assert.equal(planTurnExecution({ input: "你好" }).mode, "direct");

  // 当前信息、文件、个人历史、附件、动作都不能直接回答
  assert.notEqual(planTurnExecution({ input: "现在最新版本是多少" }).mode, "direct");
  assert.notEqual(planTurnExecution({ input: "帮我看看工作区里的 README" }).mode, "direct");
  assert.notEqual(planTurnExecution({ input: "我刚才说了什么" }).mode, "direct");
  assert.notEqual(planTurnExecution({ input: "什么是 TCP", attachments: 1 }).mode, "direct");
  assert.notEqual(planTurnExecution({ input: "@Helper 查一下" }).mode, "direct");
  assert.equal(planTurnExecution({ input: "什么是 TCP", forwardedBy: "main" }).mode, "standard");
});

test("execution policy: 查邮箱是单步外部任务并要求真实邮箱能力证据", () => {
  const plan = planTurnExecution({ input: "看看我邮箱有没有新消息" });
  assert.equal(plan.mode, "single_step_external");
  assert.equal(plan.budgets.softSteps, 2);
  assert.equal(plan.budgets.hardSteps, 3);
  const reqIds = plan.requirements.map((req) => req.id);
  assert.deepEqual(reqIds, ["email.read"]);

  const contract = buildTaskContract({ objective: "看看我邮箱有没有新消息" });
  assert.match(taskContractNote(contract), /实际调用.*读取当前邮箱/);
  assert.equal(
    verifyTaskEvidence(contract, [
      { name: "mail_list", state: "done", summary: "inbox unread", preview: "[]" },
    ]).verified,
    true,
  );
  // 文字回复或失败调用不算证据
  const unverified = verifyTaskEvidence(contract, [
    { name: "bot_delegate", state: "done", summary: "delegate", preview: "ok" },
    { name: "mail_list", state: "error", summary: "inbox", preview: "unauthorized" },
  ]);
  assert.equal(unverified.verified, false);
  assert.deepEqual(unverified.missingRequirements.map((req) => req.id), ["email.read"]);

  // 结果预览里恰好出现操作词不能当作“执行了发送”；操作证据只看工具名/描述/调用摘要
  const sendContract = buildTaskContract({ objective: "帮我发邮件给张三" });
  const previewFalsePositive = verifyTaskEvidence(sendContract, [
    {
      name: "mail_list",
      state: "done",
      summary: "list inbox",
      preview: "有一封邮件说 reply with yes 即可确认",
    },
  ]);
  assert.equal(previewFalsePositive.verified, false);
  assert.equal(
    verifyTaskEvidence(sendContract, [
      { name: "mail_send", state: "done", summary: "to=zhangsan subject=hi", preview: "sent" },
    ]).verified,
    true,
  );

  // 混合域：看邮箱后发消息需要分别要求读邮箱与发消息，而不是只算发邮件
  const mixed = inferCapabilityRequirements("先看邮箱有没有新邮件，然后再给张三发消息").map((req) => req.id);
  assert.ok(mixed.includes("email.read"));
  assert.ok(mixed.includes("messages.send"));
  assert.equal(inferCapabilityRequirements("帮我发邮件给张三").some((req) => req.id === "email.send"), true);

  // “弹一条消息/通知”是发送动作，不能误判成读取消息；连接器的 notify/send 工具应命中
  const notifyReqs = inferCapabilityRequirements("帮我弹一条消息，说我的任务完成了");
  assert.deepEqual(notifyReqs.map((req) => req.id), ["messages.send"]);
  assert.deepEqual(
    matchCapabilityTools(
      [
        { name: "read", description: "Read a file" },
        { name: "connector_windows_notify_send", description: "弹 Windows 通知" },
      ],
      notifyReqs,
    ),
    ["connector_windows_notify_send"],
  );
});

test("execution policy: 目标 Bot 缺少所需能力时在委派前拦截", () => {
  const reqs = inferCapabilityRequirements("查看当前邮箱未读邮件");
  assert.equal(reqs[0]?.id, "email.read");
  assert.deepEqual(
    missingSpecificRequirements([{ name: "read", description: "Read a file" }], reqs).map(
      (req) => req.id,
    ),
    ["email.read"],
  );
  const matched = matchCapabilityTools(
    [
      { name: "read", description: "Read a file" },
      { name: "mail_list", description: "List inbox and unread emails" },
    ],
    reqs,
  );
  assert.deepEqual(matched, ["mail_list"]);
  assert.equal(missingSpecificRequirements([{ name: "mail_list", description: "List inbox emails" }], reqs).length, 0);
});

test("execution policy: 步数/工具调用硬上限只跟 Bot 配置，不被路由预算截断", () => {
  const limits = resolveTurnLimits({ maxSteps: 999, maxToolCalls: 999 });
  assert.equal(limits.maxSteps, 999);
  assert.equal(limits.maxToolCalls, 999);
  assert.equal(limits.softSteps, 800);

  const small = resolveTurnLimits({ maxSteps: 50, maxToolCalls: 0 });
  assert.deepEqual(small, { maxSteps: 50, maxToolCalls: 0, softSteps: 40 });

  // 配置为 1 时也不会出现 0/负值
  assert.deepEqual(resolveTurnLimits({ maxSteps: 0, maxToolCalls: -1 }), {
    maxSteps: 1,
    maxToolCalls: 0,
    softSteps: 1,
  });
});

test("execution policy: 复杂任务使用更高行动预算", () => {
  const complex = planTurnExecution({
    input: "帮我规划并分阶段重构整个项目：先读文件，再修改实现，然后运行测试并整理报告",
  });
  assert.equal(complex.mode, "complex");
  assert.ok(complex.budgets.hardSteps >= 16);
  const standard = planTurnExecution({ input: "把结果保存到 result.md" });
  assert.equal(standard.mode, "standard");
  assert.equal(standard.budgets.softSteps, 4);
});

test("execution policy: 单步白名单保留已启用的 bash/read，避免锁死脚本型 Bot", () => {
  const catalog = [
    { name: "bash", description: "在 workspace 内执行命令" },
    { name: "read", description: "读取文件" },
    { name: "message_inbox_read", description: "读取未读消息" },
  ];
  const reqs = inferCapabilityRequirements("今天有啥新消息吗");
  assert.equal(planTurnExecution({ input: "今天有啥新消息吗" }).mode, "single_step_external");
  assert.deepEqual(singleStepAllowedTools(catalog, reqs), ["message_inbox_read", "bash", "read"]);
  // 没启用 bash 时不凭空添加
  assert.deepEqual(singleStepAllowedTools(catalog.slice(1), reqs), ["message_inbox_read", "read"]);
  // 完全匹配不到能力时仍交给上层走委派/缺失能力提示
  assert.deepEqual(singleStepAllowedTools([{ name: "read", description: "读取文件" }], reqs), []);
});
