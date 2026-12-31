import { useQuery } from "@tanstack/react-query";
import { FileText } from "lucide-react";
import { api } from "../../../core/index.ts";
import { Badge, Spinner } from "../../../ui/kit/index.ts";
import { RichMarkdown } from "./markdown.tsx";

function formatEventTime(ts: number | undefined): string {
  if (!ts) return "";
  try {
    return new Date(ts).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  } catch {
    return "";
  }
}

interface DelegationFile {
  name: string;
  url: string;
}

function filesOf(data: Record<string, unknown>): DelegationFile[] {
  if (!Array.isArray(data.files)) return [];
  return data.files
    .map((item) => {
      if (!item || typeof item !== "object") return null;
      const record = item as Record<string, unknown>;
      const name = typeof record.name === "string" ? record.name : "";
      const url = typeof record.url === "string" ? record.url : "";
      return name && url ? { name, url } : null;
    })
    .filter((item): item is DelegationFile => Boolean(item));
}

/**
 * 进展汇总回合内联展开的委托详情：直接调用事项接口，按时间倒序列出各助理的委派结果，
 * 正文按 Markdown 格式化显示（不弹窗，随回合一起展开/收起）。
 */
export function MatterDelegationDetails({
  matterId,
  botId,
  open,
}: {
  matterId: string;
  botId: string;
  open: boolean;
}) {
  const query = useQuery({
    queryKey: ["matter", matterId],
    queryFn: () => api.matter(matterId),
    enabled: open,
  });
  const results = (query.data?.events ?? [])
    .filter((event) => event.type === "delegation_result")
    .slice()
    .reverse();

  return (
    <div
      data-testid="matter-delegation-details"
      className="rounded-xl border border-[color-mix(in_srgb,var(--hairline)_75%,transparent)] bg-[color-mix(in_srgb,var(--surface-2)_45%,transparent)] px-3 py-2.5"
    >
      <div className="mb-2 flex items-center justify-between gap-2 text-[11px] text-[var(--text-3)]">
        <span className="font-medium text-[var(--text-2)]">委托详情</span>
        <span>{results.length > 0 ? `${results.length} 条委派结果` : ""}</span>
      </div>
      {query.isPending ? (
        <div className="flex items-center gap-1.5 py-1 text-[11.5px] text-[var(--text-3)]">
          <Spinner size={11} />
          正在读取委托详情…
        </div>
      ) : query.isError ? (
        <div className="py-1 text-[11.5px] text-[var(--danger)]">
          读取委托详情失败：
          {query.error instanceof Error ? query.error.message : String(query.error)}
        </div>
      ) : results.length === 0 ? (
        <div className="py-1 text-[11.5px] text-[var(--text-3)]">这件事还没有委派结果记录。</div>
      ) : (
        <div className="flex flex-col gap-2">
          {results.map((event) => {
            const data = (event.data ?? {}) as Record<string, unknown>;
            const targetName = typeof data.targetName === "string" ? data.targetName : "助理";
            const targetBotId =
              typeof data.targetBotId === "string" ? data.targetBotId : botId;
            const done = data.done === true;
            const summary = typeof data.summary === "string" ? data.summary.trim() : "";
            const files = filesOf(data);
            return (
              <div
                key={event.id}
                className="min-w-0 rounded-lg border border-[color-mix(in_srgb,var(--hairline)_65%,transparent)] bg-[var(--surface-1)] px-3 py-2"
              >
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="font-medium text-[var(--text-1)]">{targetName}</span>
                  <Badge tone={done ? "success" : "warning"}>
                    {done ? "已完成" : "未完成"}
                  </Badge>
                  <span className="ml-auto tabular-nums text-[10.5px] text-[var(--text-3)]">
                    {formatEventTime(event.at)}
                  </span>
                </div>
                {summary ? (
                  <RichMarkdown
                    text={summary}
                    botId={targetBotId}
                    className="mt-1.5 text-[12.5px]"
                  />
                ) : (
                  <div className="mt-1.5 text-[11.5px] text-[var(--text-3)]">（无文字结论）</div>
                )}
                {files.length > 0 ? (
                  <div className="mt-2 flex flex-wrap items-center gap-1.5">
                    {files.map((file) => (
                      <a
                        key={file.url + file.name}
                        href={file.url}
                        download={file.name}
                        className="inline-flex items-center gap-1 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2 py-1 text-[11px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
                      >
                        <FileText size={11} />
                        {file.name}
                      </a>
                    ))}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
