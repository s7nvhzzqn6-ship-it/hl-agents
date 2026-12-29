import { useMemo, useState } from "react";
import { Link2, Pencil, Plus, Search, Trash2 } from "lucide-react";
import type { BrowserSiteAccountView } from "@hl/contracts";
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

export function SitesAccountsTab({
  accounts,
  loading,
  error,
  onRetry,
  onNew,
  onEdit,
  onDelete,
}: {
  accounts: BrowserSiteAccountView[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onNew: () => void;
  onEdit: (account: BrowserSiteAccountView) => void;
  onDelete: (account: BrowserSiteAccountView) => void;
}) {
  const [query, setQuery] = useState("");
  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    if (!term) return accounts;
    return accounts.filter((account) =>
      `${account.siteName} ${account.domain} ${account.username ?? ""} ${account.notes ?? ""} ${account.botId}`
        .toLowerCase()
        .includes(term),
    );
  }, [accounts, query]);

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[12px] leading-5 text-[var(--text-3)]">
          只保存域名、用户名与 Vault 引用（vault://…），不保存明文密码。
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
              placeholder="搜索站点账号…"
              aria-label="搜索站点账号"
              className="h-8 pl-7 text-[12px]"
            />
          </div>
          <Button variant="primary" size="sm" onClick={onNew} icon={<Plus size={12} />}>
            新增站点账号
          </Button>
        </div>
      </div>

      {loading ? (
        <LoadingState label="正在加载站点账号…" />
      ) : error ? (
        <ErrorState title="站点账号加载失败" message={error} onRetry={onRetry} />
      ) : accounts.length === 0 ? (
        <EmptyState
          icon={<Link2 size={18} />}
          title="还没有站点账号"
          description="记录常用站点的用户名和 Vault 引用，助手登录时就知道去哪个站、用哪个账号。"
          action={
            <Button variant="primary" onClick={onNew} icon={<Plus size={12} />}>
              新增站点账号
            </Button>
          }
        />
      ) : filtered.length === 0 ? (
        <p className="py-8 text-center text-[12px] text-[var(--text-3)]">没有匹配的站点账号</p>
      ) : (
        <div className="grid gap-2 md:grid-cols-2">
          {filtered.map((account) => (
            <Card key={account.id} className="p-3.5">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="min-w-0 max-w-full truncate text-[13px] font-semibold text-[var(--text-1)]">
                      {account.siteName || account.domain}
                    </span>
                    <Badge tone="neutral" className="max-w-full truncate">
                      {account.domain}
                    </Badge>
                    <span className="font-mono text-[10.5px] text-[var(--text-3)]">
                      Bot {account.botId}
                    </span>
                  </div>
                  {account.loginUrl ? (
                    <div className="mt-1 truncate font-mono text-[11px] text-[var(--text-3)]">
                      {account.loginUrl}
                    </div>
                  ) : null}
                  {account.username ? (
                    <div className="mt-1 text-[12px] text-[var(--text-2)]">
                      用户名：{account.username}
                    </div>
                  ) : null}
                  <div className="mt-1.5 flex flex-wrap gap-1.5 text-[11px] text-[var(--text-3)]">
                    {account.passwordRef ? (
                      <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 font-mono">
                        密码引用已配置
                      </span>
                    ) : null}
                    {account.totpRef ? (
                      <span className="rounded-full bg-[var(--surface-2)] px-2 py-0.5 font-mono">
                        TOTP 引用已配置
                      </span>
                    ) : null}
                    {!account.passwordRef && !account.totpRef ? (
                      <span>未配置凭证引用</span>
                    ) : null}
                  </div>
                  {account.notes ? (
                    <p className="mt-1.5 whitespace-pre-wrap break-words text-[11.5px] leading-4 text-[var(--text-3)]">
                      {account.notes}
                    </p>
                  ) : null}
                  <div className="mt-1.5 flex flex-wrap gap-x-2 text-[10.5px] text-[var(--text-3)]">
                    <span>更新 {formatDateTime(account.updatedAt)}</span>
                    {account.lastLoginAt ? (
                      <span>最近登录 {formatDateTime(account.lastLoginAt)}</span>
                    ) : null}
                  </div>
                </div>
                <div className="flex shrink-0 flex-col gap-1">
                  <Button
                    variant="secondary"
                    size="xs"
                    onClick={() => onEdit(account)}
                    icon={<Pencil size={11} />}
                  >
                    编辑
                  </Button>
                  <Button
                    variant="danger-ghost"
                    size="xs"
                    onClick={() => onDelete(account)}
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
