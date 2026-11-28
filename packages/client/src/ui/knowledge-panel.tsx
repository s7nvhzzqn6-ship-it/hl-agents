import { useCallback, useEffect, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type {
  KnowledgeCommitView,
  KnowledgeDocView,
  KnowledgeSearchResultView,
  KnowledgeType,
  KnowledgeView,
} from "@hl/protocol";
import { api } from "../core/index.ts";

const TYPE_OPTIONS: Array<{ value: KnowledgeType; label: string; dir: string }> = [
  { value: "pitfall", label: "踩坑", dir: "pitfalls" },
  { value: "runbook", label: "操作流程", dir: "runbooks" },
  { value: "concept", label: "概念判断", dir: "concepts" },
  { value: "tool", label: "工具经验", dir: "tools" },
  { value: "project", label: "项目约束", dir: "projects" },
];

const TYPE_LABEL: Record<KnowledgeType, string> = {
  pitfall: "踩坑",
  runbook: "操作流程",
  concept: "概念判断",
  tool: "工具经验",
  project: "项目约束",
};

export function KnowledgePanel({
  botId,
  onError,
}: {
  botId: string;
  onError: (message: string) => void;
}) {
  const [view, setView] = useState<KnowledgeView | null>(null);
  const [selected, setSelected] = useState<KnowledgeDocView | null>(null);
  const [title, setTitle] = useState("");
  const [type, setType] = useState<KnowledgeType>("pitfall");
  const [tags, setTags] = useState("");
  const [status, setStatus] = useState<"active" | "draft" | "archived">("draft");
  const [body, setBody] = useState("");
  const [locked, setLocked] = useState(false);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<KnowledgeSearchResultView[] | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [preview, setPreview] = useState(false);
  const [commits, setCommits] = useState<KnowledgeCommitView[]>([]);
  const [diff, setDiff] = useState<{ hash: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const fail = useCallback(
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      onError(message);
    },
    [onError],
  );

  const load = useCallback(async () => {
    setBusy(true);
    try {
      const next = await api.knowledge(botId);
      setView(next);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }, [botId, fail]);

  useEffect(() => {
    setSelected(null);
    setResults(null);
    void load();
  }, [botId, load]);

  const applyDoc = useCallback((doc: KnowledgeDocView) => {
    setSelected(doc);
    setTitle(doc.title);
    setType(doc.type);
    setTags(doc.tags.join(", "));
    setStatus(doc.status);
    setBody(doc.body);
    setLocked(doc.lockedByUser);
    setDiff(null);
    void api
      .knowledgeCommits(botId, doc.id)
      .then((next) => setCommits(next.commits))
      .catch(() => setCommits([]));
  }, [botId]);

  const newDoc = useCallback((nextType: KnowledgeType) => {
    setSelected(null);
    setTitle("");
    setType(nextType);
    setTags("");
    setStatus("draft");
    setBody("");
    setLocked(false);
    setDiff(null);
    setCommits([]);
  }, []);

  const save = useCallback(async () => {
    if (!title.trim() || !body.trim()) {
      onError("标题和正文不能为空");
      return;
    }
    setBusy(true);
    try {
      const parsedTags = tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean);
      const doc = selected
        ? await api.knowledgeUpdate(botId, selected.id, {
            title,
            type,
            tags: parsedTags,
            body,
            status,
            confidence: selected.confidence,
            lockedByUser: locked,
          })
        : await api.knowledgeCreate(botId, {
            title,
            type,
            tags: parsedTags,
            body,
            status,
          });
      await load();
      applyDoc(doc);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }, [applyDoc, body, botId, fail, load, locked, onError, selected, status, tags, title, type]);

  const archive = useCallback(async () => {
    if (!selected) return;
    setBusy(true);
    try {
      if (selected.status === "archived") {
        await api.knowledgeRestore(botId, selected.id);
      } else {
        await api.knowledgeArchive(botId, selected.id);
      }
      await load();
      setSelected(null);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }, [botId, fail, load, selected]);

  const search = useCallback(async () => {
    if (!query.trim()) {
      setResults(null);
      return;
    }
    setBusy(true);
    try {
      const next = await api.knowledgeSearch(botId, query.trim(), { limit: 20 });
      setResults(next.results);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  }, [botId, fail, query]);

  const docs = (view?.docs ?? []).filter((doc) => showArchived || doc.status !== "archived");
  const displayed = results ?? docs;
  const exportMd = selected ? api.knowledgeExportUrl(botId, { format: "md", doc: selected.id }) : "";

  return (
    <div className="space-y-3" data-testid="knowledge-panel">
      <div className="flex flex-wrap items-center gap-2 rounded-xl bg-black/[0.03] px-3 py-2.5">
        <div className="min-w-0 flex-1 text-[12px] text-zinc-600">
          共 {view?.summary.total ?? 0} 篇 · 活跃 {view?.summary.active ?? 0} · 草稿{" "}
          {view?.summary.draft ?? 0} · 归档 {view?.summary.archived ?? 0}
        </div>
        <a
          className="rounded-lg border border-black/10 bg-white px-2.5 py-1 text-[11px] text-zinc-700 hover:bg-black/[0.04]"
          href={api.knowledgeExportUrl(botId, { format: "zip", scope: "bot" })}
          download
        >
          导出当前 Bot
        </a>
        <a
          className="rounded-lg border border-black/10 bg-white px-2.5 py-1 text-[11px] text-zinc-700 hover:bg-black/[0.04]"
          href={api.knowledgeExportUrl(botId, { format: "json", scope: "bot" })}
          download
        >
          JSON 备份
        </a>
        <a
          className="rounded-lg border border-black/10 bg-white px-2.5 py-1 text-[11px] text-zinc-700 hover:bg-black/[0.04]"
          href={api.knowledgeExportUrl(botId, { format: "zip", scope: "all" })}
          download
        >
          导出全部 Bot
        </a>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <input
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              void search();
            }
          }}
          placeholder="搜索知识库：标题、标签或正文…"
          aria-label="搜索知识库"
          className="h-9 min-w-[180px] flex-1 rounded-lg border border-black/[0.08] bg-white px-3 text-[12px] focus:outline-none"
        />
        <button
          type="button"
          onClick={() => void search()}
          className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 hover:bg-black/[0.04]"
        >
          搜索
        </button>
        <button
          type="button"
          onClick={() => {
            setResults(null);
            setQuery("");
          }}
          className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 hover:bg-black/[0.04]"
        >
          清除
        </button>
        <label className="flex items-center gap-1 text-[11px] text-zinc-600">
          <input
            type="checkbox"
            checked={showArchived}
            onChange={(event) => setShowArchived(event.target.checked)}
          />
          显示归档
        </label>
      </div>

      <div className="grid min-h-[520px] gap-3 lg:grid-cols-[230px_minmax(0,1fr)]">
        <section className="rounded-xl bg-black/[0.03] p-1.5">
          <div className="flex flex-wrap gap-1 px-1.5 pb-2">
            {TYPE_OPTIONS.map((option) => (
              <button
                key={option.value}
                type="button"
                onClick={() => newDoc(option.value)}
                className="rounded-full border border-black/10 bg-white px-2 py-0.5 text-[10px] text-zinc-600 hover:bg-black/[0.05]"
              >
                + {option.label}
              </button>
            ))}
          </div>
          <div className="thin-scroll max-h-[560px] space-y-1 overflow-y-auto">
            {displayed.length === 0 ? (
              <p className="px-2 py-6 text-center text-[11px] text-zinc-500">
                {results ? "没有匹配的知识" : "还没有知识文档"}
              </p>
            ) : null}
            {displayed.map((doc) => (
              <button
                key={doc.id}
                type="button"
                onClick={() => {
                  void api
                    .knowledgeDoc(botId, doc.id)
                    .then((full) => {
                      if (results) setResults(null);
                      applyDoc(full);
                    })
                    .catch(fail);
                }}
                className={
                  "block w-full rounded-lg px-2 py-2 text-left transition " +
                  (selected?.id === doc.id ? "bg-white shadow-sm" : "hover:bg-black/[0.04]")
                }
              >
                <span className="block truncate text-[12px] text-zinc-900">{doc.title}</span>
                <span className="mt-0.5 block truncate text-[10px] text-zinc-500">
                  {TYPE_LABEL[doc.type]} · {doc.id}
                </span>
              </button>
            ))}
          </div>
        </section>

        <section className="flex min-w-0 flex-col rounded-xl border border-black/[0.07] bg-white">
          <div className="flex flex-wrap items-center gap-2 border-b border-black/[0.06] px-3 py-2">
            <span className="text-[12px] font-medium text-zinc-800">
              {selected ? "编辑知识文档" : "新建知识文档"}
            </span>
            {selected ? (
              <>
                <span className="rounded-full bg-black/[0.04] px-2 py-0.5 text-[10px] text-zinc-500">
                  {selected.id}
                </span>
                {selected.lockedByUser ? (
                  <span className="rounded-full bg-amber-400/15 px-2 py-0.5 text-[10px] text-amber-700">
                    已锁定，Bot 只读
                  </span>
                ) : null}
                {exportMd ? (
                  <a
                    href={exportMd}
                    download
                    className="ml-auto rounded-lg border border-black/10 px-2.5 py-1 text-[11px] text-zinc-700 hover:bg-black/[0.04]"
                  >
                    导出本篇
                  </a>
                ) : null}
                <button
                  type="button"
                  onClick={() => void archive()}
                  disabled={busy}
                  className="rounded-lg border border-black/10 px-2.5 py-1 text-[11px] text-zinc-700 hover:bg-black/[0.04] disabled:opacity-40"
                >
                  {selected.status === "archived" ? "恢复" : "归档"}
                </button>
              </>
            ) : null}
          </div>

          <div className="thin-scroll min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="block">
                <span className="text-[11px] text-zinc-500">标题</span>
                <input
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] px-2.5 text-[12px] focus:outline-none"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-zinc-500">类型</span>
                <select
                  value={type}
                  onChange={(event) => setType(event.target.value as KnowledgeType)}
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] focus:outline-none"
                >
                  {TYPE_OPTIONS.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block">
                <span className="text-[11px] text-zinc-500">标签（逗号分隔）</span>
                <input
                  value={tags}
                  onChange={(event) => setTags(event.target.value)}
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] px-2.5 text-[12px] focus:outline-none"
                />
              </label>
              <label className="block">
                <span className="text-[11px] text-zinc-500">状态</span>
                <select
                  value={status}
                  onChange={(event) => setStatus(event.target.value as typeof status)}
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] focus:outline-none"
                >
                  <option value="draft">草稿</option>
                  <option value="active">生效</option>
                  {selected?.status === "archived" ? <option value="archived">归档</option> : null}
                </select>
              </label>
            </div>

            <label className="flex items-center gap-2 text-[11px] text-zinc-600">
              <input
                type="checkbox"
                checked={locked}
                onChange={(event) => setLocked(event.target.checked)}
              />
              用户锁定（Bot 将只读，不能覆盖正文）
            </label>

            <div>
              <div className="mb-1 flex items-center justify-between">
                <span className="text-[11px] text-zinc-500">Markdown 正文</span>
                <button
                  type="button"
                  onClick={() => setPreview(!preview)}
                  className="text-[11px] text-zinc-500 hover:text-zinc-800"
                >
                  {preview ? "编辑" : "预览"}
                </button>
              </div>
              {preview ? (
                <div className="markdown thin-scroll max-h-[360px] min-h-[220px] overflow-y-auto rounded-lg border border-black/[0.08] bg-[#fcfcfc] px-3 py-2 text-[13px]">
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{body || "_空文档_"}</ReactMarkdown>
                </div>
              ) : (
                <textarea
                  value={body}
                  onChange={(event) => setBody(event.target.value)}
                  rows={12}
                  aria-label="知识库正文"
                  placeholder={"## 结论\n\n## 做法\n\n## 验证"}
                  className="thin-scroll w-full resize-y rounded-lg border border-black/[0.08] px-3 py-2 font-mono text-[12px] leading-5 focus:outline-none"
                />
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void save()}
                disabled={busy || !title.trim() || !body.trim()}
                className="h-9 rounded-lg bg-zinc-900 px-3 text-[12px] text-white hover:bg-zinc-700 disabled:opacity-40"
              >
                {selected ? "保存修改" : "新建文档"}
              </button>
              <span className="text-[11px] text-zinc-500">
                知识库与长期记忆独立；保存后会生成独立 Git 提交。
              </span>
            </div>

            {selected ? (
              <div className="border-t border-black/[0.06] pt-3">
                <div className="mb-1.5 text-[11px] text-zinc-500">提交历史</div>
                {commits.length === 0 ? (
                  <p className="text-[11px] text-zinc-500">暂无提交</p>
                ) : (
                  <div className="thin-scroll max-h-40 space-y-1 overflow-y-auto">
                    {commits.map((commit) => (
                      <button
                        key={commit.hash}
                        type="button"
                        onClick={() => {
                          if (diff?.hash === commit.hash) {
                            setDiff(null);
                            return;
                          }
                          void api
                            .knowledgeDiff(botId, commit.hash)
                            .then((next) => setDiff({ hash: commit.hash, text: next.diff }))
                            .catch(fail);
                        }}
                        className="block w-full truncate rounded-lg px-2 py-1 text-left text-[11px] text-zinc-600 hover:bg-black/[0.04]"
                      >
                        {commit.hash.slice(0, 7)} · {commit.subject}
                      </button>
                    ))}
                  </div>
                )}
                {diff ? (
                  <pre className="thin-scroll mt-2 max-h-40 overflow-auto rounded-lg bg-black/[0.03] p-2 text-[10px] leading-4 text-zinc-600">
                    {diff.text}
                  </pre>
                ) : null}
              </div>
            ) : null}
          </div>
        </section>
      </div>
    </div>
  );
}
