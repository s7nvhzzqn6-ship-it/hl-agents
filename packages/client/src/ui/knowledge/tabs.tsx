import type { KnowledgeSuggestionView } from "@hl/contracts";
import { INDEX_INJECT_LIMIT, SUGGESTION_META } from "./shared.tsx";

export function KnowledgeIndexTab({
  indexText,
  indexLength,
  copied,
  onCopy,
}: {
  indexText: string;
  indexLength: number;
  copied: boolean;
  onCopy: () => void;
}) {
  return (
            <section className="min-h-0 flex-1 rounded-2xl border border-black/[0.07] bg-white">
              <div className="flex flex-wrap items-center gap-2 border-b border-black/[0.06] px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-zinc-900">每轮实际注入的 INDEX.md</div>
                  <div className="mt-0.5 text-[12px] leading-5 text-zinc-500">
                    只有这份索引会进入 system 上下文（最多 {INDEX_INJECT_LIMIT} 字，超出截断）。Bot 需要细节时再调用
                    knowledge_search / knowledge_read 读取正文。
                  </div>
                </div>
                <span className="rounded-full bg-black/[0.04] px-2 py-1 font-mono text-[12px] text-zinc-600">
                  {indexLength} / {INDEX_INJECT_LIMIT} 字
                </span>
                <button
                  type="button"
                  onClick={onCopy}
                  className="h-8 rounded-lg border border-black/10 px-2.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
                >
                  {copied ? "已复制" : "复制"}
                </button>
              </div>
              <div className="h-1 shrink-0 bg-black/[0.04]">
                <div
                  className="h-full bg-zinc-700"
                  style={{ width: Math.min(100, (indexLength / INDEX_INJECT_LIMIT) * 100) + "%" }}
                />
              </div>
              <pre className="thin-scroll max-h-[65dvh] min-h-[280px] overflow-auto whitespace-pre-wrap break-words px-4 py-3 font-mono text-[11.5px] leading-5 text-zinc-700">
                {indexText || "# 知识库索引\n\n（空）"}
              </pre>
            </section>
  );
}

export function KnowledgeMaintenanceTab({
  suggestions,
  loading,
  busy,
  onRefresh,
  onApply,
  onOpenDoc,
}: {
  suggestions: KnowledgeSuggestionView[];
  loading: boolean;
  busy: boolean;
  onRefresh: () => void;
  onApply: (id: string, action: "merge" | "archive" | "delete") => void;
  onOpenDoc: (id: string) => void;
}) {
  return (
            <section className="min-h-0 flex-1 rounded-2xl border border-black/[0.07] bg-white">
              <div className="flex flex-wrap items-center gap-2 border-b border-black/[0.06] px-4 py-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-zinc-900">
                    整理建议 · {suggestions.length} 条
                  </div>
                  <div className="mt-0.5 text-[12px] leading-5 text-zinc-500">
                    扫描重复主题、过短碎片和长期未更新的文档；只给出建议，合并/归档/删除都要你确认。结果缓存 6 小时，知识库写入后立即失效。
                  </div>
                </div>
                <button
                  type="button"
                  onClick={onRefresh}
                  disabled={loading}
                  className="h-8 rounded-lg border border-black/10 px-2.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
                >
                  {loading ? "扫描中…" : "重新扫描"}
                </button>
              </div>
              <div className="thin-scroll max-h-[68dvh] min-h-[280px] overflow-y-auto p-3 sm:p-4">
                {suggestions.length === 0 ? (
                  <div className="rounded-xl bg-black/[0.03] px-4 py-14 text-center">
                    <p className="text-[13px] font-medium text-zinc-700">暂无整理建议</p>
                    <p className="mt-1 text-[11.5px] text-zinc-500">
                      知识库目前没有明显重复、碎片或过期内容。
                    </p>
                  </div>
                ) : (
                  <div className="space-y-2">
                    {suggestions.map((suggestion) => {
                      const meta = SUGGESTION_META[suggestion.kind];
                      return (
                        <div
                          key={suggestion.id}
                          className="rounded-xl border border-black/[0.07] bg-[#fcfcfc] p-3"
                        >
                          <div className="flex flex-wrap items-center gap-2">
                            <span className={"rounded-full px-1.5 py-px text-[11.5px] " + meta.chip}>
                              {meta.label}
                            </span>
                            <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium text-zinc-900">
                              {suggestion.title}
                            </span>
                            <div className="flex w-full items-center gap-1 sm:w-auto">
                              <button
                                type="button"
                                onClick={() => onApply(suggestion.id, "merge")}
                                disabled={busy}
                                className="h-7 rounded-lg bg-zinc-900 px-2 text-[11.5px] text-white transition hover:bg-zinc-700 disabled:opacity-40"
                              >
                                合并为草稿
                              </button>
                              <button
                                type="button"
                                onClick={() => onApply(suggestion.id, "archive")}
                                disabled={busy}
                                className="h-7 rounded-lg border border-black/10 px-2 text-[11.5px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
                              >
                                归档
                              </button>
                              <button
                                type="button"
                                onClick={() => onApply(suggestion.id, "delete")}
                                disabled={busy}
                                className="h-7 rounded-lg border border-black/10 px-2 text-[11.5px] text-zinc-700 transition hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-40"
                              >
                                删除
                              </button>
                            </div>
                          </div>
                          <p className="mt-1 text-[12px] leading-5 text-zinc-500">{suggestion.reason}</p>
                          <div className="mt-2 flex flex-wrap gap-1">
                            {suggestion.docIds.map((id) => (
                              <button
                                key={id}
                                type="button"
                                onClick={() => {
                                  onOpenDoc(id);
                                }}
                                className="rounded-md bg-black/[0.04] px-1.5 py-0.5 font-mono text-[11.5px] text-zinc-600 hover:bg-black/[0.08]"
                              >
                                {id}
                              </button>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>
  );
}
