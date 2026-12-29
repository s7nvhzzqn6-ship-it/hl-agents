import { useEffect, useMemo, useRef, useState } from "react";
import type { SearchHit } from "@hl/contracts";
import {
  Clock,
  FileText,
  ListChecks,
  MessageSquare,
  Search,
  Sparkle,
} from "lucide-react";
import { api } from "../../../core/index.ts";
import { Input, Spinner, cn } from "../../../ui/kit/index.ts";
import { Modal } from "../../../ui/overlays/index.ts";
import { errorMessage } from "../helpers.ts";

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
  if (kind === "conversation") return <MessageSquare size={size} />;
  if (kind === "memory") return <Sparkle size={size} />;
  if (kind === "knowledge") return <FileText size={size} />;
  if (kind === "scheduled") return <Clock size={size} />;
  if (kind === "workflow") return <ListChecks size={size} />;
  return <MessageSquare size={size} />;
}

/** 全局内容搜索：搜索对话、记忆、知识库、任务与 Bot。 */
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
    window.setTimeout(() => inputRef.current?.focus(), 30);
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
        .search(text, activeBotId, 8)
        .then((view) => {
          if (seqRef.current !== seq) return;
          setHits(view.hits);
          setLoading(false);
          setError(null);
        })
        .catch((caught: unknown) => {
          if (seqRef.current !== seq) return;
          setHits([]);
          setLoading(false);
          setError(errorMessage(caught));
        });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [query, open, activeBotId]);

  const orderedHits = useMemo(() => {
    const result: SearchHit[] = [];
    for (const kind of GROUP_ORDER) {
      for (const hit of hits) {
        if (hit.kind === kind) result.push(hit);
      }
    }
    return result;
  }, [hits]);

  const trimmed = query.trim();
  const select = (hit: SearchHit): void => {
    onClose();
    onSelect(hit);
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      title="搜索"
      description="搜索对话、记忆、知识库、定时任务与 Bot"
      size="lg"
      hideClose
    >
      <div
        className="flex flex-col gap-3"
        onKeyDown={(event) => {
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setCursor((current) =>
              orderedHits.length === 0 ? 0 : (current + 1) % orderedHits.length,
            );
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setCursor((current) =>
              orderedHits.length === 0
                ? 0
                : (current - 1 + orderedHits.length) % orderedHits.length,
            );
          } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            const hit = orderedHits[cursor];
            if (hit) select(hit);
          }
        }}
      >
        <div className="relative">
          <Search
            size={15}
            className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
          />
          <Input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setCursor(0);
            }}
            placeholder="输入关键词…"
            aria-label="搜索关键词"
            className="pl-9"
          />
        </div>

        <div className="thin-scroll min-h-[160px] max-h-[52dvh] overflow-y-auto">
          {loading ? (
            <div className="flex items-center gap-2 px-2 py-4 text-[12px] text-[var(--text-3)]">
              <Spinner size={13} />
              搜索中…
            </div>
          ) : null}
          {error ? (
            <p className="px-2 py-4 text-[12px] text-[var(--danger)]">搜索失败：{error}</p>
          ) : null}
          {!trimmed && !loading ? (
            <p className="px-2 py-4 text-[12px] leading-5 text-[var(--text-3)]">
              输入关键词搜索当前 Bot 及相关内容；↑↓ 选择，Enter 打开，Esc 关闭。
            </p>
          ) : null}
          {trimmed && !loading && !error && orderedHits.length === 0 ? (
            <p className="px-2 py-4 text-[12px] text-[var(--text-3)]">
              没有找到匹配「{trimmed}」的内容。
            </p>
          ) : null}
          {orderedHits.length > 0 ? (
            <div className="space-y-2">
              {GROUP_ORDER.map((kind) => {
                const items = orderedHits.filter((hit) => hit.kind === kind);
                if (items.length === 0) return null;
                return (
                  <div key={kind}>
                    <div className="px-2 py-1 text-[11px] font-medium text-[var(--text-3)]">
                      {GROUP_LABEL[kind]}
                    </div>
                    <div className="space-y-0.5">
                      {items.map((hit) => {
                        const index = orderedHits.indexOf(hit);
                        return (
                          <button
                            key={kind + ":" + hit.id}
                            type="button"
                            onMouseEnter={() => setCursor(index)}
                            onClick={() => select(hit)}
                            className={cn(
                              "flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition",
                              cursor === index
                                ? "bg-[var(--surface-2)]"
                                : "hover:bg-[var(--surface-2)]",
                            )}
                          >
                            <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--surface-2)] text-[var(--text-2)]">
                              <HitIcon kind={kind} />
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-[12.5px] font-medium text-[var(--text-1)]">
                                {hit.title || "未命名"}
                              </span>
                              {hit.snippet ? (
                                <span className="mt-0.5 line-clamp-2 block text-[11.5px] leading-4 text-[var(--text-3)]">
                                  {hit.snippet}
                                </span>
                              ) : null}
                            </span>
                            {hit.meta ? (
                              <span className="mt-0.5 shrink-0 text-[11px] text-[var(--text-3)]">
                                {hit.meta}
                              </span>
                            ) : null}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          ) : null}
        </div>
      </div>
    </Modal>
  );
}
