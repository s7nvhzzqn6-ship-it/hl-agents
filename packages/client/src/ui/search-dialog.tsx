import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { SearchHit } from "@hl/contracts";
import { api } from "../core/index.ts";
import {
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
  return <MessageSquareIcon size={size} />;
}

export interface CommandAction {
  id: string;
  label: string;
  description?: string;
  group: string;
  icon?: ReactNode;
  keywords?: string;
  shortcut?: string;
  onSelect: () => void;
}

/** 命令面板：跳转页面、切换 Bot、打开设置，同时保留原有的全局内容搜索。 */
export function SearchDialog({
  open,
  activeBotId,
  onClose,
  onSelect,
  actions = [],
}: {
  open: boolean;
  activeBotId: string;
  onClose: () => void;
  onSelect: (hit: SearchHit) => void;
  actions?: CommandAction[];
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
          setLoading(false);
          setError(null);
        })
        .catch((caught: unknown) => {
          if (seqRef.current !== seq) return;
          setHits([]);
          setLoading(false);
          setError(caught instanceof Error ? caught.message : String(caught));
        });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [query, open, activeBotId]);

  const trimmed = query.trim();
  const normalized = trimmed.toLowerCase();
  const filteredActions = useMemo(() => {
    if (!normalized) return actions;
    const matched = actions.filter((action) => {
      const haystack = `${action.label} ${action.description ?? ""} ${action.group} ${action.keywords ?? ""}`.toLowerCase();
      return haystack.includes(normalized);
    });
    // 标题命中优先于描述/关键词命中，避免输入「配置」先跳到含该描述的导航项
    return matched.sort((a, b) => {
      const aLabel = a.label.toLowerCase().includes(normalized) ? 0 : 1;
      const bLabel = b.label.toLowerCase().includes(normalized) ? 0 : 1;
      return aLabel - bLabel;
    });
  }, [actions, normalized]);

  const total = filteredActions.length + hits.length;

  function chooseAction(action: CommandAction): void {
    onClose();
    action.onSelect();
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape") {
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setCursor((current) => (total === 0 ? 0 : (current + 1) % total));
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      setCursor((current) => (total === 0 ? 0 : (current - 1 + total) % total));
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      if (cursor < filteredActions.length) {
        const action = filteredActions[cursor];
        if (action) chooseAction(action);
        return;
      }
      const hit = hits[cursor - filteredActions.length];
      if (hit) onSelect(hit);
    }
  }

  if (!open) return null;

  const groupedHits = GROUP_ORDER.map((kind) => ({
    kind,
    items: hits.filter((hit) => hit.kind === kind),
  })).filter((group) => group.items.length > 0);
  const actionGroups = [...new Set(filteredActions.map((action) => action.group))];
  const empty = !loading && !error && trimmed.length > 0 && total === 0;

  return (
    <div className="search-overlay fixed inset-0 z-[70] flex items-start justify-center px-4 pt-[10vh]">
      <button
        type="button"
        aria-label="关闭搜索"
        onClick={onClose}
        className="absolute inset-0 bg-black/35 backdrop-blur-[2px]"
      />
      <div
        role="dialog"
        aria-modal="true"
        aria-label="全局搜索"
        onKeyDown={onKeyDown}
        className="command-palette relative flex max-h-[min(620px,78dvh)] w-full max-w-2xl flex-col overflow-hidden"
      >
        <div className="flex shrink-0 items-center gap-2.5 border-b border-[var(--hairline)] px-4 py-3">
          <SearchIcon size={16} className="shrink-0 text-[var(--text-3)]" />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => {
              setQuery(event.target.value);
              setCursor(0);
            }}
            placeholder="搜索对话、记忆、知识库，或输入页面名称…"
            aria-label="搜索关键词"
            className="h-7 min-w-0 flex-1 bg-transparent text-[14px] text-[var(--text-1)] outline-none placeholder:text-[var(--text-3)]"
          />
          <kbd className="shrink-0 rounded border border-[var(--hairline)] bg-[var(--surface-2)] px-1.5 py-0.5 text-[11px] text-[var(--text-3)]">
            ESC
          </kbd>
        </div>

        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto p-2">
          {filteredActions.length > 0 ? (
            <div className="mb-2">
              {actionGroups.map((group) => {
                const items = filteredActions.filter((action) => action.group === group);
                return (
                  <div key={group} className="mb-1">
                    <div className="px-2.5 py-1.5 text-[11px] font-medium tracking-[0.02em] text-[var(--text-3)]">
                      {group}
                    </div>
                    {items.map((action) => {
                      const globalIndex = filteredActions.indexOf(action);
                      const active = cursor === globalIndex;
                      return (
                        <button
                          key={action.id}
                          type="button"
                          onMouseEnter={() => setCursor(globalIndex)}
                          onClick={() => chooseAction(action)}
                          className="command-palette-row flex w-full items-center gap-2.5 rounded-[var(--radius-md)] px-2.5 py-2 text-left transition-colors"
                          data-active={active}
                        >
                          <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-sm)] bg-[var(--surface-2)] text-[var(--text-2)]">
                            {action.icon ?? <SparkleIcon size={13} />}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-[13px] font-medium text-[var(--text-1)]">
                              {action.label}
                            </span>
                            {action.description ? (
                              <span className="mt-0.5 block truncate text-[11.5px] text-[var(--text-3)]">
                                {action.description}
                              </span>
                            ) : null}
                          </span>
                          {action.shortcut ? (
                            <span className="shrink-0 font-mono text-[11px] text-[var(--text-3)]">
                              {action.shortcut}
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                );
              })}
            </div>
          ) : null}

          {loading ? <p className="px-3 py-3 text-[12px] text-[var(--text-3)]">搜索中…</p> : null}
          {error ? <p className="px-3 py-3 text-[12px] text-[var(--danger)]">{error}</p> : null}
          {!trimmed && !loading ? (
            <p className="px-3 py-2 text-[11.5px] text-[var(--text-3)]">
              输入关键词搜索对话、记忆、知识库、任务和 Bot；上方可直接跳转页面或执行动作。
            </p>
          ) : null}
          {empty ? (
            <p className="px-3 py-4 text-[12px] text-[var(--text-3)]">
              没有找到匹配「{trimmed}」的内容。
            </p>
          ) : null}

          {hits.length > 0 ? (
            <div>
              {groupedHits.map(({ kind, items }) => (
                <div key={kind} className="mb-1">
                  <div className="px-2.5 py-1.5 text-[11px] font-medium tracking-[0.02em] text-[var(--text-3)]">
                    {GROUP_LABEL[kind]}
                  </div>
                  {items.map((hit) => {
                    const index = filteredActions.length + hits.indexOf(hit);
                    const active = cursor === index;
                    return (
                      <button
                        key={kind + ":" + hit.id}
                        type="button"
                        onMouseEnter={() => setCursor(index)}
                        onClick={() => onSelect(hit)}
                        className="command-palette-row flex w-full items-start gap-2.5 rounded-[var(--radius-md)] px-2.5 py-2 text-left transition-colors"
                        data-active={active}
                      >
                        <span className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-[var(--radius-sm)] bg-[var(--surface-2)] text-[var(--text-2)]">
                          <HitIcon kind={kind} />
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-[13px] font-medium text-[var(--text-1)]">
                            {hit.title || "未命名"}
                          </span>
                          {hit.snippet ? (
                            <span className="mt-0.5 block truncate text-[11.5px] text-[var(--text-3)]">
                              {hit.snippet}
                            </span>
                          ) : null}
                        </span>
                        {hit.meta ? (
                          <span className="mt-0.5 shrink-0 text-[11px] text-[var(--text-3)]">{hit.meta}</span>
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          ) : null}
        </div>

        <div className="flex shrink-0 items-center gap-3 border-t border-[var(--hairline)] px-4 py-2 text-[11px] text-[var(--text-3)]">
          <span>↑↓ 选择</span>
          <span>Enter 打开</span>
          <span>Esc 关闭</span>
          <span className="ml-auto">Ctrl / ⌘ K</span>
        </div>
      </div>
    </div>
  );
}
