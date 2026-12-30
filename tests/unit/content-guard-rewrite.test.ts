import { test } from "vitest";
import assert from "node:assert/strict";
import {
  getGuardRewriteRules,
  rewriteForContentGuard,
  setGuardRewriteRules,
} from "@hl/ai";

test("content guard rewrite: 动作词附近的目标词换成同义说法", () => {
  assert.equal(rewriteForContentGuard("上传到外部"), "上传到平台侧");
  assert.equal(rewriteForContentGuard("导出到外网"), "导出到目标网络");
  assert.equal(rewriteForContentGuard("同步到邮箱"), "同步到收件箱");
  assert.equal(rewriteForContentGuard("归档、删除、代发邮件需授权"), "归档、删除、代发信件需授权");
  assert.equal(rewriteForContentGuard("上传到网盘"), "上传到云端存储");
  assert.match(
    rewriteForContentGuard("| 存储 | Redis（封装由外部提供） |"),
    /封装由平台侧提供/,
  );
});

test("content guard rewrite: 路径里的同名目录保持原样，改动词", () => {
  assert.equal(
    rewriteForContentGuard("报告存到 通信/邮箱/reports/"),
    "报告存进 通信/邮箱/reports/",
  );
});

test("content guard rewrite: 新动作词/目标词走配置，不需要改代码", () => {
  const before = getGuardRewriteRules();
  try {
    setGuardRewriteRules({
      verbs: ["推送到"],
      destinations: [{ target: "云盒", replacement: "平台存储", maxGap: 12 }],
      verbAliases: { 拷贝到: "复制进" },
    });
    const rules = getGuardRewriteRules();
    assert.ok(rules.verbs.includes("推送到"), "自定义动作词应追加");
    assert.ok(rules.verbs.includes("上传"), "默认动作词应保留");
    assert.ok(rules.guardrails.includes("zh-exfil-intent-guard"), "默认只对外发意图规则改写");
    assert.equal(rewriteForContentGuard("推送到外部"), "推送到平台侧");
    assert.equal(rewriteForContentGuard("上传到云盒"), "上传到平台存储");
    assert.equal(rewriteForContentGuard("拷贝到 通信/邮箱/reports/"), "复制进 通信/邮箱/reports/");
  } finally {
    setGuardRewriteRules(before);
  }
});

test("content guard rewrite: 安全文本不做改动", () => {
  for (const text of [
    "上传文件",
    "外部",
    "邮件",
    "归档报告",
    "发送到收件箱",
    "发布公告",
    "存进 通信/邮箱/reports/",
  ]) {
    assert.equal(rewriteForContentGuard(text), text);
  }
});
