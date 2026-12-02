import type { RefObject } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Components } from "react-markdown";
import type {
  KnowledgeCommitView,
  KnowledgeConfidence,
  KnowledgeDocView,
  KnowledgeFolderView,
  KnowledgeStatus,
  KnowledgeType,
} from "@hl/protocol";
import { api } from "../../core/index.ts";
import { ChevronDownIcon, FileTextIcon, LockIcon, XIcon } from "../icons.tsx";
import {
  CONFIDENCE_LABEL,
  STATUS_META,
  TYPES,
  TYPE_DIR,
  TYPE_META,
  TypeChip,
  docFolder,
  formatFull,
  formatWhen,
} from "./shared.tsx";

type Diff = { hash: string; text: string };

export function KnowledgeDocPane({
  botId,
  onError,
  mobilePane,
  onMobilePane,
  openTabs,
  selectedId,
  selected,
  busy,
  mode,
  onSelectDoc,
  onCloseTab,
  docTitle,
  onStartEdit,
  onCancelEdit,
  onSave,
  moveOpen,
  onToggleMove,
  folders,
  onMoveDoc,
  preview,
  onPreviewChange,
  dTitle,
  onTitle,
  dType,
  onType,
  dTags,
  onTags,
  dStatus,
  onStatus,
  dConfidence,
  onConfidence,
  dLocked,
  onLocked,
  dBody,
  onBody,
  dFolder,
  detailRef,
  commits,
  historyOpen,
  onToggleHistory,
  diff,
  onDiff,
  copied,
  onCopy,
  onToggleLock,
  onArchive,
  onHardDelete,
  displayed,
  folderDocs,
  onStartNew,
  headingComponents,
}: {
  botId: string;
  onError: (error: unknown) => void;
  mobilePane: "files" | "note";
  onMobilePane: (pane: "files" | "note") => void;
  openTabs: string[];
  selectedId: string | null;
  selected: KnowledgeDocView | null;
  busy: boolean;
  mode: "read" | "edit" | "new";
  onSelectDoc: (id: string) => Promise<void>;
  onCloseTab: (id: string) => void;
  docTitle: (id: string) => string;
  onStartEdit: () => void;
  onCancelEdit: () => void;
  onSave: () => Promise<void>;
  moveOpen: boolean;
  onToggleMove: () => void;
  folders: KnowledgeFolderView[];
  onMoveDoc: (folder: string) => Promise<void>;
  preview: boolean;
  onPreviewChange: (next: boolean) => void;
  dTitle: string;
  onTitle: (value: string) => void;
  dType: KnowledgeType;
  onType: (value: KnowledgeType) => void;
  dTags: string;
  onTags: (value: string) => void;
  dStatus: KnowledgeStatus;
  onStatus: (value: KnowledgeStatus) => void;
  dConfidence: KnowledgeConfidence;
  onConfidence: (value: KnowledgeConfidence) => void;
  dLocked: boolean;
  onLocked: (value: boolean) => void;
  dBody: string;
  onBody: (value: string) => void;
  dFolder: string;
  detailRef: RefObject<HTMLDivElement | null>;
  commits: KnowledgeCommitView[];
  historyOpen: boolean;
  onToggleHistory: () => void;
  diff: Diff | null;
  onDiff: (value: Diff | null) => void;
  copied: string | null;
  onCopy: (key: string, text: string) => void;
  onToggleLock: () => void;
  onArchive: () => void;
  onHardDelete: () => void;
  displayed: readonly { id: string }[];
  folderDocs: KnowledgeDocView[];
  onStartNew: (type: KnowledgeType) => void;
  headingComponents: Components;
}) {
  return (
    <section
      className={
        (mobilePane === "files" ? "hidden lg:flex" : "flex") +
        " min-h-0 flex-col overflow-hidden rounded-xl border border-black/[0.07] bg-white"
      }
    >
  <div className="flex h-10 shrink-0 items-stretch gap-0.5 overflow-x-auto border-b border-black/[0.06] bg-[#fafafa] px-1.5 sm:h-9">
    <button
      type="button"
      onClick={() => onMobilePane("files")}
      aria-label="返回文件列表"
      className="flex shrink-0 items-center gap-1 px-2 text-[11px] text-zinc-500 lg:hidden"
    >
      <ChevronDownIcon size={12} className="rotate-90" />
      文件
    </button>
    {openTabs.length === 0 ? (
      <span className="flex items-center px-2 text-[11px] text-zinc-400">未打开文档</span>
    ) : null}
    {openTabs.map((id) => (
      <div
        key={id}
        className={
          "group flex max-w-[180px] items-center gap-1 rounded-t-md border-b-2 px-2 text-[11px] transition " +
          (selectedId === id
            ? "border-zinc-800 bg-white text-zinc-900"
            : "border-transparent text-zinc-500 hover:bg-black/[0.03]")
        }
      >
        <button
          type="button"
          onClick={() => void onSelectDoc(id)}
          className="min-w-0 flex-1 truncate py-1.5 text-left"
        >
          {docTitle(id)}
        </button>
        <button
          type="button"
          onClick={() => onCloseTab(id)}
          aria-label={"关闭 " + docTitle(id)}
          className="flex h-5 w-4 shrink-0 items-center justify-center rounded text-zinc-400 hover:bg-black/[0.06] hover:text-zinc-700"
        >
          <XIcon size={9} />
        </button>
      </div>
    ))}
  </div>

  <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-black/[0.06] px-3 py-1.5 text-[11px] text-zinc-500">
    <FileTextIcon size={11} className="shrink-0 text-zinc-400" />
    <span className="min-w-0 truncate">
      {selected ? selected.id.split("/").join(" / ") : "知识库"}
    </span>
    {selected ? (
      <span className="ml-auto flex shrink-0 items-center gap-0.5">
        <button type="button" onClick={onStartEdit} className="rounded px-1.5 py-1 hover:bg-black/[0.04] hover:text-zinc-800">编辑</button>
        <button type="button" onClick={() => onToggleMove()} className="rounded px-1.5 py-1 hover:bg-black/[0.04] hover:text-zinc-800">移动</button>
        <button type="button" onClick={() => void onToggleLock()} disabled={busy} className="rounded px-1.5 py-1 hover:bg-black/[0.04] hover:text-zinc-800 disabled:opacity-40">
          {selected.lockedByUser ? "解锁" : "锁定"}
        </button>
        <a
          href={api.knowledgeExportUrl(botId, { format: "md", doc: selected.id })}
          download
          className="rounded px-1.5 py-1 hover:bg-black/[0.04] hover:text-zinc-800"
        >
          导出
        </a>
        <button type="button" onClick={() => void onArchive()} disabled={busy} className="rounded px-1.5 py-1 hover:bg-black/[0.04] hover:text-zinc-800 disabled:opacity-40">
          {selected.status === "archived" ? "恢复" : "归档"}
        </button>
        <button type="button" onClick={() => void onHardDelete()} disabled={busy} className="rounded px-1.5 py-1 text-rose-600 hover:bg-rose-500/10 disabled:opacity-40">
          删除
        </button>
      </span>
    ) : null}
  </div>

  {moveOpen && selected ? (
    <div className="shrink-0 border-b border-black/[0.06] bg-black/[0.02] px-3 py-2">
      <div className="mb-1 text-[10px] text-zinc-500">
        移动到目录 · 当前：{docFolder(selected.id) || "根目录"}
      </div>
      <div className="thin-scroll flex max-h-24 flex-wrap gap-1 overflow-y-auto">
        {[
          TYPE_DIR[selected.type],
          ...folders
            .filter((folder) => folder.type === selected.type)
            .map((folder) => folder.id),
        ].map((folderId) => (
          <button
            key={folderId}
            type="button"
            onClick={() => void onMoveDoc(folderId)}
            disabled={busy || folderId === selected.id.slice(0, selected.id.lastIndexOf("/"))}
            className="rounded-md border border-black/10 bg-white px-1.5 py-0.5 font-mono text-[10px] text-zinc-600 hover:bg-black/[0.04] disabled:opacity-40"
          >
            {folderId}
          </button>
        ))}
      </div>
    </div>
  ) : null}

  {mode === "new" || mode === "edit" ? (
    <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
      <div className="mx-auto w-full max-w-[720px] space-y-4 px-5 py-6">
        <div className="flex items-center gap-2">
          <span className="text-[13px] font-medium text-zinc-900">
            {mode === "new" ? "新建知识文档" : "编辑知识文档"}
          </span>
          {selected ? (
            <code className="rounded bg-black/[0.04] px-1.5 py-0.5 font-mono text-[10px] text-zinc-500">
              {selected.id}
            </code>
          ) : null}
          <span className="ml-auto flex items-center gap-1">
            <button
              type="button"
              onClick={onCancelEdit}
              className="h-7 rounded-lg px-2 text-[11px] text-zinc-500 hover:bg-black/[0.04]"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void onSave()}
              disabled={busy || !dTitle.trim() || !dBody.trim()}
              className="h-7 rounded-lg bg-zinc-900 px-2.5 text-[11px] font-medium text-white hover:bg-zinc-700 disabled:opacity-40"
            >
              {busy ? "保存中…" : mode === "new" ? "创建" : "保存"}
            </button>
          </span>
        </div>
        <div className="grid gap-2.5 sm:grid-cols-2">
          <label className="block sm:col-span-2">
            <span className="text-[11px] text-zinc-500">标题</span>
            <input
              value={dTitle}
              onChange={(event) => onTitle(event.target.value)}
              placeholder="一句话说清这个坑或做法"
              className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] px-2.5 text-[12.5px] focus:outline-none"
            />
          </label>
          <label className="block">
            <span className="text-[11px] text-zinc-500">类型</span>
            <select
              value={dType}
              onChange={(event) => onType(event.target.value as KnowledgeType)}
              className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12.5px] focus:outline-none"
            >
              {TYPES.map((type) => (
                <option key={type} value={type}>{TYPE_META[type].label}</option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className="text-[11px] text-zinc-500">标签（逗号分隔）</span>
            <input
              value={dTags}
              onChange={(event) => onTags(event.target.value)}
              placeholder="deepseek, sse, abort"
              className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] px-2.5 text-[12.5px] focus:outline-none"
            />
          </label>
          <label className="block">
            <span className="text-[11px] text-zinc-500">状态</span>
            <select
              value={dStatus}
              onChange={(event) => onStatus(event.target.value as KnowledgeStatus)}
              className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12.5px] focus:outline-none"
            >
              <option value="draft">草稿（不参与检索）</option>
              <option value="active">生效</option>
              {selected?.status === "archived" ? <option value="archived">归档</option> : null}
            </select>
          </label>
          <label className="block">
            <span className="text-[11px] text-zinc-500">置信度</span>
            <select
              value={dConfidence}
              onChange={(event) => onConfidence(event.target.value as KnowledgeConfidence)}
              className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12.5px] focus:outline-none"
            >
              <option value="high">高 — 已反复验证</option>
              <option value="medium">中 — 验证过一次</option>
              <option value="low">低 — 待确认</option>
            </select>
          </label>
        </div>
        <label className="flex items-center gap-2 text-[11px] text-zinc-600">
          <input
            type="checkbox"
            checked={dLocked}
            onChange={(event) => onLocked(event.target.checked)}
          />
          用户锁定：Bot 之后只读，不会覆盖正文
        </label>
        <div>
          <div className="mb-1 flex items-center justify-between">
            <span className="text-[11px] text-zinc-500">
              Markdown 正文 · 保存到 {dFolder || TYPE_DIR[dType]}
            </span>
            <button
              type="button"
              onClick={() => onPreviewChange(!preview)}
              className="text-[11px] text-zinc-500 hover:text-zinc-800"
            >
              {preview ? "编辑" : "预览"}
            </button>
          </div>
          {preview ? (
            <div className="markdown markdown-note thin-scroll min-h-[320px] rounded-lg border border-black/[0.08] bg-[#fcfcfc] px-4 py-3">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>
                {dBody || "_空文档_"}
              </ReactMarkdown>
            </div>
          ) : (
            <textarea
              value={dBody}
              onChange={(event) => onBody(event.target.value)}
              aria-label="知识库正文"
              placeholder={"## 结论\n\n## 做法\n\n## 验证"}
              className="thin-scroll min-h-[320px] w-full resize-y rounded-lg border border-black/[0.08] px-3 py-2 font-mono text-[12px] leading-5 focus:outline-none"
            />
          )}
        </div>
        <p className="text-[10.5px] text-zinc-500">
          建议保留「结论 / 做法 / 验证」三段；每次保存都会在这个知识库自己的 Git 仓库留一条提交。
        </p>
      </div>
    </div>
  ) : selected ? (
    <div ref={detailRef} className="thin-scroll min-h-0 flex-1 overflow-y-auto">
      <article className="mx-auto w-full max-w-[720px] px-6 py-7 sm:px-8">
        <div className="flex flex-wrap items-center gap-1.5">
          <TypeChip type={selected.type} />
          <span className={"rounded-full px-1.5 py-px text-[10px] " + STATUS_META[selected.status].chip}>
            {STATUS_META[selected.status].label}
          </span>
          <span className="rounded-full bg-black/[0.04] px-1.5 py-px text-[10px] text-zinc-600">
            置信 {CONFIDENCE_LABEL[selected.confidence]}
          </span>
          {selected.lockedByUser ? (
            <span className="flex items-center gap-1 rounded-full bg-amber-500/10 px-1.5 py-px text-[10px] text-amber-700">
              <LockIcon size={9} /> 用户锁定
            </span>
          ) : null}
        </div>
        <h1 className="mt-3 text-[24px] font-semibold leading-tight tracking-tight text-zinc-900">
          {selected.title}
        </h1>
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10.5px] text-zinc-400">
          <code className="font-mono">{selected.id}</code>
          <span>·</span>
          <span>更新于 {formatFull(selected.updatedAt)}</span>
          <span>·</span>
          <span>{selected.updatedBy === "bot" ? "Bot 维护" : "我维护"}</span>
          {selected.userEdited ? <span>· 我改过</span> : null}
        </div>
        {selected.tags.length > 0 ? (
          <div className="mt-3 flex flex-wrap gap-1">
            {selected.tags.map((tag) => (
              <span key={tag} className="rounded-md bg-black/[0.04] px-1.5 py-0.5 text-[10.5px] text-zinc-600">
                # {tag}
              </span>
            ))}
          </div>
        ) : null}
        <div className="markdown markdown-note mt-5 border-t border-black/[0.06] pt-5">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={headingComponents}
          >
            {selected.body}
          </ReactMarkdown>
        </div>

        {selected.sourceTurns.length > 0 || selected.sourceTools.length > 0 ? (
          <div className="mt-8 flex flex-wrap items-center gap-1.5 border-t border-black/[0.06] pt-3 text-[10.5px] text-zinc-400">
            <span>来源</span>
            {selected.sourceTurns.slice(0, 4).map((turn) => (
              <code key={turn} className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10px]">{turn.slice(0, 16)}</code>
            ))}
            {selected.sourceTools.slice(0, 4).map((tool) => (
              <code key={tool} className="rounded bg-black/[0.04] px-1 py-0.5 font-mono text-[10px]">{tool.slice(0, 16)}</code>
            ))}
          </div>
        ) : null}

        <section className="mt-6 border-t border-black/[0.06] pt-3">
          <button
            type="button"
            onClick={() => onToggleHistory()}
            className="flex w-full items-center gap-2 text-left"
          >
            <span className="text-[12px] font-medium text-zinc-700">变更历史</span>
            <span className="text-[10.5px] text-zinc-400">{commits.length} 次提交</span>
            <span className="ml-auto text-[11px] text-zinc-400">{historyOpen ? "收起" : "展开"}</span>
          </button>
          {historyOpen ? (
            <div className="mt-2 space-y-1">
              {commits.length === 0 ? (
                <p className="text-[11px] text-zinc-500">暂无提交</p>
              ) : null}
              {commits.map((commit) => (
                <div key={commit.hash}>
                  <button
                    type="button"
                    onClick={() => {
                      if (diff?.hash === commit.hash) {
                        onDiff(null);
                        return;
                      }
                      void api
                        .knowledgeDiff(botId, commit.hash)
                        .then((next) => onDiff({ hash: next.hash, text: next.diff }))
                        .catch(onError);
                    }}
                    className={
                      "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[11px] hover:bg-black/[0.035] " +
                      (diff?.hash === commit.hash ? "bg-black/[0.04]" : "")
                    }
                  >
                    <span className="shrink-0 font-mono text-[10px] text-zinc-500">{commit.hash.slice(0, 7)}</span>
                    <span className="min-w-0 flex-1 truncate text-zinc-700">{commit.subject}</span>
                    <span className="shrink-0 text-[10px] text-zinc-400">{formatWhen(commit.date)}</span>
                  </button>
                  {diff?.hash === commit.hash ? (
                    <div className="relative">
                      <button
                        type="button"
                        onClick={() => void onCopy("diff", diff.text)}
                        className="absolute right-2 top-2 rounded bg-white/80 px-1.5 py-0.5 text-[10px] text-zinc-500 hover:text-zinc-800"
                      >
                        {copied === "diff" ? "已复制" : "复制"}
                      </button>
                      <pre className="thin-scroll max-h-64 overflow-auto rounded-lg bg-black/[0.03] p-2.5 pr-14 font-mono text-[10.5px] leading-4 text-zinc-600">{diff.text}</pre>
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          ) : null}
        </section>
      </article>
    </div>
  ) : (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-6 py-10 text-center">
      <span className="flex h-12 w-12 items-center justify-center rounded-2xl bg-black/[0.04] text-zinc-400">
        <FileTextIcon size={20} />
      </span>
      <p className="mt-3 text-[14px] font-medium text-zinc-700">打开一篇笔记</p>
      <p className="mt-1 max-w-sm text-[11.5px] leading-5 text-zinc-500">
        从左侧目录树点开文档，或在新目录里直接新建。只有索引会进上下文，正文按需检索。
      </p>
      {displayed.length > 0 ? (
        <div className="mt-5 w-full max-w-md space-y-1 text-left">
          <div className="px-2 pb-1 text-[10px] uppercase tracking-[0.12em] text-zinc-400">最近文档</div>
          {folderDocs.slice(0, 5).map((doc) => (
            <button
              key={doc.id}
              type="button"
              onClick={() => void onSelectDoc(doc.id)}
              className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[11.5px] text-zinc-600 hover:bg-black/[0.04]"
            >
              <FileTextIcon size={11} className="shrink-0 text-zinc-400" />
              <span className="min-w-0 flex-1 truncate">{doc.title}</span>
              <span className="shrink-0 text-[10px] text-zinc-400">{formatWhen(doc.updatedAt)}</span>
            </button>
          ))}
        </div>
      ) : (
        <div className="mt-4 flex flex-wrap justify-center gap-1.5">
          {TYPES.map((type) => (
            <button
              key={type}
              type="button"
              onClick={() => onStartNew(type)}
              className="rounded-full border border-black/10 px-2.5 py-1 text-[11px] text-zinc-600 hover:bg-black/[0.04]"
            >
              + {TYPE_META[type].label}
            </button>
          ))}
        </div>
      )}
    </div>
  )}
    </section>
  );
}
