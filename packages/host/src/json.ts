/** 从文本的 start 位置起找到一个完整的 JSON 对象片段（括号配平，跳过字符串内容） */
function sliceJsonObject(text: string, start: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index] ?? "";
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      continue;
    }
    if (char === "{") depth += 1;
    else if (char === "}") {
      depth -= 1;
      if (depth === 0) return text.slice(start, index + 1);
    }
  }
  return null;
}

/** 从模型输出里抠出第一个合法 JSON 对象；容忍 markdown 代码围栏与前后说明文字 */
export function parseJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidates = fenced?.[1]?.trim() ? [fenced[1], trimmed] : [trimmed];
  let sawBrace = false;
  for (const candidate of candidates) {
    for (let searchFrom = 0; ; ) {
      const start = candidate.indexOf("{", searchFrom);
      if (start < 0) break;
      sawBrace = true;
      const slice = sliceJsonObject(candidate, start);
      if (slice) {
        try {
          return JSON.parse(slice);
        } catch {
          // 继续尝试后面的对象，避免前面的说明文字里带花括号导致整体失败
        }
      }
      searchFrom = start + 1;
    }
  }
  throw new Error(sawBrace ? "model returned invalid JSON" : "model returned no JSON object");
}

/** 与 parseJsonObject 相同，但解析失败返回 null，供只需对象结果的调用方使用 */
export function tryParseJsonObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = parseJsonObject(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}
