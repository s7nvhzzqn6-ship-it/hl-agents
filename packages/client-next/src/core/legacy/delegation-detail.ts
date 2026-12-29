/** 后台委派的影子 Turn 把整段任务写成「委派 目标名：长指令」；界面上压缩成可展开的委派卡片。 */
export function parseDelegationTask(content: string): { target: string; task: string } | null {
  const text = content.trim();
  const match = /^委派\s+(.+?)：\s*([\s\S]+)$/.exec(text);
  if (!match) return null;
  const target = match[1]?.trim() ?? "";
  const task = match[2]?.trim() ?? "";
  if (!target || !task) return null;
  return { target, task };
}

export interface DelegationToolStat {
  name: string;
  count: number;
}

export interface DelegationDetailView {
  target?: string;
  targetId?: string;
  duration?: string;
  toolCount?: number;
  tools: DelegationToolStat[];
  files?: string;
  extra: string[];
}

function parseDelegationDetail(raw: string): DelegationDetailView | null {
  const detail: DelegationDetailView = { tools: [], extra: [] };
  const parts = raw
    .split(/\s*·\s*/)
    .map((part) => part.trim())
    .filter(Boolean);
  for (const part of parts) {
    if (part.startsWith("目标 Bot：")) {
      const value = part.slice("目标 Bot：".length).trim();
      const match = /^(.+?)（([^）]+)）$/.exec(value);
      if (match) {
        detail.target = match[1]?.trim();
        detail.targetId = match[2]?.trim();
      } else {
        detail.target = value;
      }
      continue;
    }
    if (part.startsWith("耗时 ")) {
      detail.duration = part.slice("耗时 ".length).trim();
      continue;
    }
    if (part.startsWith("产出 ")) {
      detail.files = part;
      continue;
    }
    if (part.startsWith("工具调用 ")) {
      const match = /^工具调用\s+(\d+)\s*次(?:\s*[：:]\s*(.+)|\s*（(.+)）)?$/.exec(part);
      if (match) {
        detail.toolCount = Number(match[1]);
        const grouped = match[3];
        const sequence = match[2];
        if (grouped) {
          for (const item of grouped.split(/[、,，]/)) {
            const m = /^(.+?)\s*[×x]\s*(\d+)$/.exec(item.trim());
            if (m) detail.tools.push({ name: m[1]!.trim(), count: Number(m[2]) });
          }
        } else if (sequence) {
          const counts = new Map<string, number>();
          for (const token of sequence.split(/\s*(?:→|->)\s*/)) {
            const name = token.trim();
            // 旧格式末尾的 “…(+N)” 只是被截断的数量提示，不算工具名
            if (!name || name.startsWith("…") || name.startsWith("...") || /^\(\+\d+\)$/.test(name)) continue;
            counts.set(name, (counts.get(name) ?? 0) + 1);
          }
          detail.tools = [...counts.entries()]
            .sort((a, b) => b[1] - a[1])
            .map(([name, count]) => ({ name, count }));
        }
        continue;
      }
    }
    detail.extra.push(part);
  }
  if (!detail.target && detail.duration === undefined && detail.toolCount === undefined) return null;
  return detail;
}

/** 拆出回复末尾的 [委派详情] 尾注，交给卡片做紧凑元信息展示；正文正常按 Markdown 渲染。 */
export function splitDelegationDetail(content: string): {
  body: string;
  detail: DelegationDetailView | null;
} {
  const marker = "[委派详情]";
  const index = content.lastIndexOf(marker);
  if (index < 0) return { body: content, detail: null };
  const prefix = content.slice(0, index);
  const atLineStart = index === 0 || /\n[ \t]*$/.test(prefix);
  if (!atLineStart) return { body: content, detail: null };
  const detail = parseDelegationDetail(content.slice(index + marker.length).trim());
  if (!detail) return { body: content, detail: null };
  return { body: prefix.trimEnd(), detail };
}
