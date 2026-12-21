import { useEffect, useRef, useState } from "react";
import type { SearchHit } from "@hl/contracts";
import { api } from "../core/index.ts";
import { ResizablePanel } from "./dialog-resize.tsx";
import {
  ChatIcon,
  ClockIcon,
  FileTextIcon,
  ListChecksIcon,
  MessageSquareIcon,
  SearchIcon,
  SparkleIcon,
} from "./icons.tsx";

const GROUP_ORDER: SearchHit["kind"][] = [
  "conversation",
  "memory",
  "knowledge",
  "scheduled",
  "workflow",
  "bot",
];

const GROUP_LABEL: Record<SearchHit["kind"], string> = {
  conversation: "对话",
  memory: "长期记忆",
  knowledge: "知识库",
  scheduled: "定时任务",
  workflow: "工作流",
  bot: "Bot",
};

function HitIcon({ kind }: { kind: SearchHit["kind"] }) {
  const size = 13;
  if (kind === "conversation") return <MessageSquareIcon size={size} />;
  if (kind === "memory") return <SparkleIcon size={size} />;
  if (kind === "knowledge") return <FileTextIcon size={size} />;
  if (kind === "scheduled") return <ClockIcon size={size} />;
  if (kind === "workflow") return <ListChecksIcon size={size} />;
  return <ChatIcon size={size} />;
}

/** 全局搜索：对话、记忆、知识库、定时任务、工作流与 Bot，Cmd/Ctrl+K 唤起 */
export function SearchDialog({
  open,
  activeBotId,
  onClose,
  onSelect,
}: {
  open: boolean;
  activeBotId: string;
  onClose: () => void;
  onSelect: (hit: SearchHit) => void;
}) {
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const seqRef = useRef(0);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setHits([]);
    setError(null);
    setCursor(0);
    setLoading(false);
    window.setTimeout(() => inputRef.current?.focus(), 0);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const text = query.trim();
    const seq = seqRef.current + 1;
    seqRef.current = seq;
    if (!text) {
      setHits([]);
      setLoading(false);
      setError(null);
      return;
    }
    setLoading(true);
    const timer = window.setTimeout(() => {
      void api
        .search(text, activeBotId, 6)
        .then((view) => {
          if (seqRef.current !== seq) return;
          setHits(view.hits);
          setCursor(0);
          setLoading(false);
          setError(null);
        })
        .catch((caught: unknown) => {
          if (seqRef.current !== seq) return;
          setHits([]);
          setLoading(false);
          setError(caught instanceof Error ? caught.message : String(caught));
        });
    }, 220);
    return () => window.clearTimeout(timer);
  }, [query, open, activeBotId]);

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setCursor((current) => Math.min(current + 1, Math.max(hits.length - 1, 0)));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setCursor((current) => Math.max(current - 1, 0));
      return;
    }
    if (event.key === "Enter") {
      const hit = hits[cursor];
      if (hit) {
        event.preventDefault();
        onSelect(hit);
      }
    }
  }

  if (!open) return null;

  const trimmed = query.trim();
  const empty = !loading && !error && trimmed.length > 0 && hits.length === 0;

  return (
    <div className="fixed inset-0 z-[60] flex items-start justify-center px-4 pt-[10vh]">
      <button
        type="button"
        aria-label="关闭搜索"
        onClick={onClose}
        className="absolute inset-0 bg-black/30 backdrop-blur-sm"
      />
      <ResizablePanel
        storageKey="hl.dialog.size.search"
        defaultWidth={672}
        defaultHeight={Math.min(560, Math.floor(window.innerHeight * 0.7))}
        role="dialog"
        aria-modal="true"
        aria-label="全局搜索"
        onKeyDown={onKeyDown}
        className="sheet flex max-h-[98dvh] max-w-[96vw] flex-col overflow-hidden"
      >
        <div className="flex shrink-0 items-center gap-2.5 border-b border-black/[0.07] px-4 py-3">
          <SearchIcon size={16} className="shrink-0 text-zinc-400" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="搜索对话、记忆、知识库、任务…"
            aria-label="搜索关键词"
            className="h-7 min-w-0 flex-1 bg-transparent text-[14px] text-zinc-900 outline-none placeholder:text-zinc-400"
          />
          <kbd className="shrink-0 rounded border border-black/[0.08] bg-black/[0.03] px-1.5 py-0.5 text-[11.5px] text-zinc-500">
            ESC
          </kbd>
        </div>

        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-2">
          {loading ? <p className="px-3 py-4 text-[12px] text-zinc-500">搜索中…</p> : null}
          {error ? <p className="px-3 py-4 text-[12px] text-rose-600">{error}</p> : null}
          {!trimmed && !loading ? (
            <p className="px-3 py-4 text-[12px] leading-relaxed text-zinc-500">
              输入关键词，搜索当前与归档对话、长期记忆、知识库、任务、定时任务和 Bot。
            </p>
          ) : null}
          {empty ? (
            <p className="px-3 py-4 text-[12px] text-zinc-500">没有找到匹配「{trimmed}」的内容。</p>
          ) : null}

          {GROUP_ORDER.map((kind) => {
            const group = hits.filter((hit) => hit.kind === kind);
            if (group.length === 0) return null;
            return (
              <div key={kind} className="mb-1">
                <div className="px-2.5 py-1.5 text-[11.5px] font-medium tracking-wide text-zinc-400">
                  {GROUP_LABEL[kind]}
                </div>
                {group.map((hit) => {
                  const index = hits.indexOf(hit);
                  return (
                    <button
                      key={kind + ":" + hit.id}
                      type="button"
                      onMouseEnter={() => setCursor(index)}
                      onClick={() => onSelect(hit)}
                      className={
                        "flex w-full items-start gap-2.5 rounded-xl px-2.5 py-2 text-left transition " +
                        (index === cursor ? "bg-black/[0.06]" : "hover:bg-black/[0.04]")
                      }
                    >
                      <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-black/[0.04] text-zinc-500">
                        <HitIcon kind={kind} />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[13px] font-medium text-zinc-900">
                          {hit.title || "未命名"}
                        </span>
                        {hit.snippet ? (
                          <span className="mt-0.5 block truncate text-[11.5px] text-zinc-500">
                            {hit.snippet}
                          </span>
                        ) : null}
                      </span>
                      {hit.meta ? (
                        <span className="mt-0.5 shrink-0 text-[11.5px] text-zinc-400">
                          {hit.meta}
                        </span>
                      ) : null}
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>

        <div className="flex shrink-0 items-center gap-3 border-t border-black/[0.07] px-4 py-2 text-[11.5px] text-zinc-400">
          <span>↑↓ 选择</span>
          <span>Enter 打开</span>
          <span>Esc 关闭</span>
          <span className="ml-auto">Ctrl / ⌘ K</span>
        </div>
      </ResizablePanel>
    </div>
  );
}
