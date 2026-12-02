export type RunEntry = {
  kind: "goal" | "thought" | "message" | "tool" | "result" | "usage" | "raw";
  title: string;
  text: string;
  /** 工具结果正文，默认折叠，点击工具卡片展开 */
  detail?: string;
  status?: "done" | "failed";
};

/** ACP 把思考/回答按词推送；这里合并连续同类 chunk，并滤掉纯协议噪音 */
export function parseRunLog(raw: string): RunEntry[] {
  type Chunk = { kind: RunEntry["kind"]; text: string; detail?: string; status?: "done" | "failed" };
  const chunks: Chunk[] = [];
  const toolById = new Map<string, number>();

  const textOf = (value: unknown): string => {
    const content = value as { type?: string; text?: string } | undefined;
    if (content?.type === "text" && typeof content.text === "string") return content.text;
    if (typeof value === "string") return value;
    return "";
  };

  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let update: Record<string, unknown>;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      update = (obj.update ?? obj) as Record<string, unknown>;
    } catch {
      const text = trimmed.replace(/^\[(timeout|error)\]/, "").trim();
      if (text) chunks.push({ kind: "raw", text });
      continue;
    }

    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    switch (kind) {
      case "task_brief": {
        // 宿主写入的完整任务 brief（ACP 的 session_info title 会被截断，不能当任务用）
        const text = typeof update.text === "string" ? update.text : "";
        if (text) chunks.push({ kind: "goal", text });
        break;
      }
      case "agent_thought_chunk":
      case "agent_message_chunk": {
        const text = textOf(update.content);
        if (text) chunks.push({ kind: kind === "agent_thought_chunk" ? "thought" : "message", text });
        break;
      }
      case "tool_call": {
        const id = String(update.toolCallId ?? "");
        const title = typeof update.title === "string" ? update.title : "工具调用";
        // 只保留标题，详细参数在 tool_call_update 里会补上
        const index = chunks.push({ kind: "tool", text: title });
        if (id) toolById.set(id, index - 1);
        break;
      }
      case "tool_call_update": {
        const id = String(update.toolCallId ?? "");
        const index = toolById.get(id);
        const status = typeof update.status === "string" ? update.status : "";
        const content = update.content as Array<{ type?: string; text?: string; content?: string }> | undefined;
        const meta = update._meta as { terminal_output?: { data?: string }; terminal_exit?: { exit_code?: number } } | undefined;
        // ACP 的输出散落在三处：pi 的 _meta.terminal_output.data、diff 类型的 content、普通文本
        const parts = (content ?? [])
          .map((c) => (typeof c.content === "string" ? c.content : textOf(c.text)))
          .filter(Boolean);
        if (typeof meta?.terminal_output?.data === "string" && meta.terminal_output.data) {
          parts.push(meta.terminal_output.data);
        }
        if (meta?.terminal_exit?.exit_code !== undefined && meta.terminal_exit.exit_code !== 0) {
          parts.push(`[退出码 ${meta.terminal_exit.exit_code}]`);
        }
        const detail = parts.join("\n").trim();
        if (index !== undefined) {
          // 结果挂到对应工具卡片上，默认折叠；避免「工具一条、结果一条」反复刷屏
          const existing = chunks[index]!;
          if (detail) existing.detail = ((existing.detail ?? "") + detail).slice(0, 8000);
          if (status === "completed") existing.status = "done";
          else if (status === "failed") existing.status = "failed";
        } else if (detail) {
          // 找不到对应 tool_call（日志被截断时）才单独成条
          chunks.push({ kind: "result", text: detail.slice(0, 4000) });
        }
        break;
      }
      case "session_info_update": {
        // pi 会把 title 截到约 100 字，显示半截反而误导；完整 brief 由宿主写进 task_brief。
        // 旧日志没有 task_brief 时留一条提示，说明任务详情未完整保存，而不是显示半截。
        const title = typeof update.title === "string" ? update.title : "";
        if (title.startsWith("## 目标") && !chunks.some((c) => c.kind === "goal")) {
          chunks.push({
            kind: "raw",
            text: "（这条是旧记录：任务详情未完整保存，升级后的新任务会显示完整任务卡）",
          });
        }
        break;
      }
      case "usage_update": {
        const used = Number(update.used);
        const size = Number(update.size);
        if (Number.isFinite(used) && Number.isFinite(size) && size > 0 && used > 0) {
          chunks.push({ kind: "usage", text: `上下文 ${used.toLocaleString()} / ${size.toLocaleString()} tokens` });
        }
        break;
      }
      // session_info_update 的空标题、available_commands_update、plan 等一律忽略
      default:
        break;
    }
  }

  // 合并连续同类 chunk，避免逐词刷屏
  const merged: RunEntry[] = [];
  for (const chunk of chunks) {
    const last = merged[merged.length - 1];
    if (last && last.kind === chunk.kind && (chunk.kind === "thought" || chunk.kind === "message" || chunk.kind === "raw")) {
      last.text += chunk.text;
    } else {
      merged.push({
        kind: chunk.kind,
        title: "",
        text: chunk.text,
        ...(chunk.detail ? { detail: chunk.detail } : {}),
        ...(chunk.status ? { status: chunk.status } : {}),
      });
    }
  }
  return merged.filter((entry) => entry.text.trim());
}

export type TerminalLine = {
  who: "you" | "agent" | "system";
  text: string;
  kind?: RunEntry["kind"];
  detail?: string;
  status?: "done" | "failed";
  /** 正在流式输出；思考与最终回复显示光标 */
  streaming?: boolean;
};

/** 长回复折叠阈值：只有特别长才折叠，避免正常回复（含代码块）被拦腰截断 */
export const LONG_REPLY_CHARS = 1500;

/** 在段落边界截断，避免把 Markdown 代码块/列表从中间切断 */
export function truncateAtParagraph(text: string, limit: number): string {
  if (text.length <= limit) return text;
  const slice = text.slice(0, limit);
  const breakAt = Math.max(slice.lastIndexOf("\n\n"), slice.lastIndexOf("\n## "));
  return (breakAt > limit * 0.5 ? slice.slice(0, breakAt) : slice).trimEnd() + "\n\n…";
}

/** 助手回复的富文本渲染：Markdown + 代码高亮，超长默认折叠 */

export function runEntriesToLines(entries: RunEntry[]): TerminalLine[] {
  return entries.map((entry) => ({
    who: entry.kind === "message" ? "agent" : "system",
    text: entry.text,
    kind: entry.kind,
    ...(entry.detail ? { detail: entry.detail } : {}),
    ...(entry.status ? { status: entry.status } : {}),
  }));
}

/** 单行对话渲染：思考、工具结果默认折叠，对齐 pi web 的聊天风格 */
