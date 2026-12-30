import { describe, expect, it } from "vitest";
import {
  filterMentionCandidates,
  findMentionTrigger,
  hasAllMention,
  hasMentionToken,
  insertMention,
  splitMentionSegments,
  type MentionCandidate,
} from "./mentions.ts";

const candidates: MentionCandidate[] = [
  { key: "bot:1", kind: "bot", label: "小助手", insert: "小助手", detail: "小明 的 Bot", online: true },
  { key: "bot:2", kind: "bot", label: "mac-助手", insert: "mac-助手", detail: "我 的 Bot", online: false },
  { key: "user:1", kind: "user", label: "小明", insert: "小明", detail: "群主", online: true },
  { key: "all", kind: "all", label: "所有人", insert: "所有人", detail: "提醒所有成员，不唤醒 Bot", online: true },
];

describe("room mention helpers", () => {
  it("detects @ trigger at start / after whitespace and reads the current query", () => {
    expect(findMentionTrigger("@", 1)).toEqual({ start: 0, end: 1, query: "" });
    expect(findMentionTrigger("你好 @小", 5)).toEqual({ start: 3, end: 5, query: "小" });
    expect(findMentionTrigger("hello @mac-", 11)).toEqual({ start: 6, end: 11, query: "mac-" });
  });

  it("does not treat emails or completed whitespace as a mention trigger", () => {
    expect(findMentionTrigger("foo@bar.com", 8)).toBeNull();
    expect(findMentionTrigger("@小助手 你好", 7)).toBeNull();
    expect(findMentionTrigger("没有提及", 4)).toBeNull();
  });

  it("filters candidates by nickname prefix first and detail text second", () => {
    expect(filterMentionCandidates(candidates, "").map((item) => item.label)).toHaveLength(4);
    expect(filterMentionCandidates(candidates, "小").map((item) => item.label)).toEqual(["小助手", "小明"]);
    expect(filterMentionCandidates(candidates, "mac").map((item) => item.label)).toEqual(["mac-助手"]);
    expect(filterMentionCandidates(candidates, "群主").map((item) => item.label)).toEqual(["小明"]);
  });

  it("inserts `@称呼 ` replacing the trigger and keeps following text", () => {
    const text = "你好 @小 请看看";
    const trigger = findMentionTrigger(text, 5)!;
    const result = insertMention(text, trigger, "小助手");
    expect(result.text).toBe("你好 @小助手 请看看");
    // The existing space after the trigger is reused, so the caret lands before it.
    expect(result.caret).toBe("你好 @小助手".length);
  });

  it("matches mention tokens with the same boundaries as Gateway parsing", () => {
    expect(hasMentionToken("请 @小助手 回答", "小助手")).toBe(true);
    expect(hasMentionToken("请 @小助手，回答", "小助手")).toBe(true);
    expect(hasMentionToken("mail foo@小助手", "小助手")).toBe(false);
    expect(hasMentionToken("@小助手abc", "小助手")).toBe(false);
    expect(hasAllMention("请 @所有人 看一下")).toBe(true);
    expect(hasAllMention("请 @everyone")).toBe(true);
    expect(hasAllMention("请 @all")).toBe(true);
    expect(hasAllMention("请 @ally")).toBe(false);
  });

  it("splits text into mention and plain segments with the same boundaries", () => {
    expect(splitMentionSegments("你好 @小助手 请看 @所有人 和 @小明", ["小助手", "小明"])).toEqual([
      { text: "你好 ", mention: false },
      { text: "@小助手", mention: true },
      { text: " 请看 ", mention: false },
      { text: "@所有人", mention: true },
      { text: " 和 ", mention: false },
      { text: "@小明", mention: true },
    ]);
    expect(splitMentionSegments("mail a@小助手 和 @小助手abc", ["小助手"])).toEqual([
      { text: "mail a@小助手 和 @小助手abc", mention: false },
    ]);
    expect(splitMentionSegments("@小助手，你好", ["小助手"])).toEqual([
      { text: "@小助手", mention: true },
      { text: "，你好", mention: false },
    ]);
  });
});
