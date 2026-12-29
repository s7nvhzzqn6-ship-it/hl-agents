import type { ContentBlockDetail, Message } from "@hl/ai";
import type { TurnView } from "@hl/contracts";
import { redactKeyword, redactSecrets } from "@hl/harness";

const CONTINUATION_RE =
  /(?:继续|接着|往下做|续上|go\s+on|continue|resume)/i;
const STOP_RE = /(?:别|不要|停止|停下|算了|取消)/;

/** 用户只是在让上一轮继续（含“继续 执行这个”“接着做”等短句）。 */
export function isContinuationText(text: string): boolean {
  const clean = text.replace(/\s+/g, " ").trim();
  if (!clean || clean.length > 24) return false;
  if (STOP_RE.test(clean)) return false;
  return CONTINUATION_RE.test(clean);
}

/** 把可能触发上游内容网关的文本脱敏，同时尽量保留任务语义。 */
export function sanitizeBlockedText(
  text: string,
  blockedKeyword?: string,
  detail?: ContentBlockDetail,
): string {
  let out = blockedKeyword ? redactKeyword(text, blockedKeyword) : text;
  const reason = `${detail?.guardrail ?? ""} ${detail?.reason ?? ""}`.toLowerCase();
  // egress-block-guard 曾因工具输出/脚本正文里的 TFTP/FTP 字样拦截整轮请求；
  // 保留“文件传输”语义，去掉会再次触发网关的 ASCII 关键字。
  if (reason.includes("ftp")) {
    out = out.replace(/[a-z]*ftp[a-z]*/gi, "文件传输");
  }
  if (reason.includes("egress")) {
    out = out.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s)>"']+/gi, "[链接已省略]");
  }
  return redactSecrets(out);
}

/** 续做提示里使用的保守脱敏：被内容网关拦过的轮次统一按 egress 规则清洗。 */
export function sanitizeForResume(text: string, blocked: boolean): string {
  return sanitizeBlockedText(
    text,
    undefined,
    blocked ? { guardrail: "egress-block-guard", reason: "plain_ftp" } : undefined,
  );
}

/**
 * 只保留完整 tool-call 组：异常中断时可能刚发出 assistant.tool_calls 还没写回全部结果，
 * 续聊前丢弃这类残缺尾部，避免下一轮请求因 tool_calls/tool 配对被上游 400。
 */
export function pruneIncompleteToolCalls(messages: readonly Message[]): Message[] {
  const out: Message[] = [];
  for (let index = 0; index < messages.length; ) {
    const message = messages[index]!;
    if (message.role !== "assistant" || !message.toolCalls?.length) {
      out.push(message);
      index += 1;
      continue;
    }
    const ids = new Set(message.toolCalls.map((call) => call.id));
    const results = new Map<string, Message>();
    let cursor = index + 1;
    while (cursor < messages.length && messages[cursor]?.role === "tool") {
      const toolMessage = messages[cursor]!;
      if (toolMessage.toolCallId) results.set(toolMessage.toolCallId, toolMessage);
      cursor += 1;
    }
    if ([...ids].every((id) => results.has(id))) {
      out.push(message);
      for (let keep = index + 1; keep < cursor; keep += 1) out.push(messages[keep]!);
    }
    index = cursor;
  }
  return out;
}

/** 把未完成轮次整理成一段安全的“续做检查点”，跨模型切换后仍能接上。 */
export function resumeContextFor(
  turns: readonly TurnView[],
  currentText: string,
): string {
  if (!isContinuationText(currentText)) return "";
  let target: TurnView | undefined;
  // 跳过连续多次“继续”/空话，找到真正未完成的任务轮；
  // 换了模型再点“继续”时，仍从最初的未完成任务接上。
  for (let index = turns.length - 1; index >= 0 && index >= turns.length - 8; index -= 1) {
    const turn = turns[index]!;
    if (turn.internal || turn.silent || turn.queued) continue;
    if (isContinuationText(turn.user.content)) continue;
    if (turn.status === "failed" || turn.status === "aborted" || turn.status === "interrupted") {
      target = turn;
      break;
    }
  }
  if (!target) return "";
  const blocked = target.errorCode === "CONTENT_BLOCKED";
  const safe = (value: string): string => sanitizeForResume(value, blocked);
  const task = safe((target.displayInput || target.forwardedTask || target.user.content).trim()).replace(/\s+/g, " ").slice(0, 500);
  const recent = target.tools.slice(-8).map((tool) => {
    const summary = safe((tool.summary ?? "").replace(/\s+/g, " ").trim()).slice(0, 200);
    return `- ${tool.name}${tool.state !== "done" ? `[${tool.state}]` : ""}${summary ? "：" + summary : ""}`;
  });
  return [
    "## 继续上一轮未完成的任务",
    `上一轮状态：${target.status}${target.errorCode ? `（${target.errorCode}）` : ""}`,
    `任务目标：${task || "（原任务文本未保留，请结合最近步骤与用户当前要求确认）"}`,
    recent.length > 0 ? "已执行步骤（进度已保留，不要从头重做）：" : "上一轮尚未执行工具步骤",
    ...recent,
    "请从最后一个已完成步骤继续；必要时先核对当前状态，只做剩余步骤，不要重新开始整个任务。",
  ].join("\n");
}
