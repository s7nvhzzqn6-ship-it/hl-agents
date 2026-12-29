import { useMemo, useState } from "react";
import { Link2, Pencil, Plus, Search, Trash2 } from "lucide-react";
import type { SitePlaybookView } from "@hl/contracts";
import {
  Badge,
  Button,
  Card,
  EmptyState,
  ErrorState,
  Input,
  LoadingState,
} from "../../../ui/index.ts";
import { formatDateTime } from "../shared.tsx";
import { LOGIN_LABEL, RISK_LABEL } from "./helpers.ts";

export function SitesPlaybooksTab({
  playbooks,
  loading,
  error,
  onRetry,
  onNew,
  onEdit,
  onDelete,
}: {
  playbooks: SitePlaybookView[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onNew: () => void;
  onEdit: (playbook: SitePlaybookView) => void;
  onDelete: (playbook: SitePlaybookView) => void;
}) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return playbooks;
    return playbooks.filter((playbook) =>
      `${playbook.name} ${playbook.domain} ${playbook.notes ?? ""} ${playbook.steps
        .map((step) => `${step.title} ${step.detail ?? ""} ${step.selector ?? ""}`)
        .join(" ")}`
        .toLowerCase()
        .includes(term),
    );
  }, [playbooks, query]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[12px] leading-5 text-[var(--text-3)]">
          沉淀某个站点的登录方式、常用步骤与风险提示，下次同站点任务复用。
        </p>
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative w-full sm:w-52">
            <Search
              size={12}
              className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
            />
            <Input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="搜索站点手册…"
              aria-label="搜索站点手册"
              className="h-8 pl-7 text-[12px]"
            />
          </div>
          <Button variant="primary" size="sm" onClick={onNew} icon={<Plus size={12} />}>
            新增站点手册
          </Button>
        </div>
      </div>

      {loading ? (
        <LoadingState label="正在加载站点手册…" />
      ) : error ? (
        <ErrorState title="站点手册加载失败" message={error} onRetry={onRetry} />
      ) : playbooks.length === 0 ? (
        <EmptyState
          icon={<Link2 size={18} />}
          title="还没有站点手册"
          description="把常用站点的登录方式与操作步骤记下来，下次同类任务可以直接复用。"
          action={
            <Button variant="primary" onClick={onNew} icon={<Plus size={12} />}>
              新增站点手册
            </Button>
          }
        />
      ) : filtered.length === 0 ? (
        <p className="py-8 text-center text-[12px] text-[var(--text-3)]">没有匹配的站点手册</p>
      ) : (
        <div className="space-y-2">
          {filtered.map((playbook) => (
            <Card key={playbook.id} className="p-3.5">
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="min-w-0 max-w-full break-words text-[13px] font-semibold text-[var(--text-1)]">
                      {playbook.name}
                    </span>
                    <Badge tone="neutral" className="max-w-full truncate">
                      {playbook.domain}
                    </Badge>
                    {playbook.loginType ? (
                      <Badge tone="outline">{LOGIN_LABEL[playbook.loginType]}</Badge>
                    ) : null}
                    <Badge
                      tone={
                        playbook.risk === "read"
                          ? "success"
                          : playbook.risk === "write"
                            ? "warning"
                            : "danger"
                      }
                    >
                      {RISK_LABEL[playbook.risk]}
                    </Badge>
                    <span className="text-[11px] text-[var(--text-3)]">
                      使用 {playbook.usageCount} 次
                    </span>
                  </div>
                  {playbook.notes ? (
                    <p className="mt-1 whitespace-pre-wrap break-words text-[12px] leading-5 text-[var(--text-2)]">
                      {playbook.notes}
                    </p>
                  ) : null}
                  {playbook.steps.length > 0 ? (
                    <ol className="mt-2 space-y-1">
                      {playbook.steps.map((step, index) => (
                        <li
                          key={index}
                          className="rounded-lg bg-[var(--surface-2)] px-2.5 py-1.5 text-[11.5px] text-[var(--text-2)]"
                        >
                          <span className="font-medium text-[var(--text-1)]">
                            {index + 1}. {step.title}
                          </span>
                          {step.detail ? (
                            <span className="ml-2 break-words text-[var(--text-3)]">
                              {step.detail}
                            </span>
                          ) : null}
                          {step.selector ? (
                            <code className="ml-2 break-all font-mono text-[10.5px] text-[var(--text-3)]">
                              {step.selector}
                            </code>
                          ) : null}
                          {step.risk ? (
                            <Badge tone="outline" className="ml-2">
                              {RISK_LABEL[step.risk]}
                            </Badge>
                          ) : null}
                        </li>
                      ))}
                    </ol>
                  ) : null}
                  <div className="mt-1.5 text-[10.5px] text-[var(--text-3)]">
                    更新 {formatDateTime(playbook.updatedAt)}
                  </div>
                </div>
                <div className="flex shrink-0 flex-wrap justify-end gap-1">
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => onEdit(playbook)}
                    icon={<Pencil size={11} />}
                  >
                    编辑
                  </Button>
                  <Button
                    variant="danger-ghost"
                    size="xs"
                    onClick={() => onDelete(playbook)}
                    icon={<Trash2 size={11} />}
                  >
                    删除
                  </Button>
                </div>
              </div>
            </Card>
          ))}
        </div>
      )}
    </div>
  );
}
