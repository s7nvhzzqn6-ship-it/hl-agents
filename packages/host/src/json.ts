/** 从模型输出里抠出第一个 JSON 对象；容忍 markdown 代码围栏 */
export function parseJsonObject(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)```$/i.exec(trimmed);
  const body = fenced?.[1] ?? trimmed;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("model returned no JSON object");
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch {
    throw new Error("model returned invalid JSON");
  }
}
