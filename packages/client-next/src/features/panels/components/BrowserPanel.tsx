import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { BrowserSiteAccountView, BrowserSpaceView, BrowserSpaceStatus } from "@hl/contracts";
import {
  AlertTriangle,
  ExternalLink,
  Globe,
  OctagonX,
  RefreshCw,
  Search,
  ShieldCheck,
} from "lucide-react";
import { api, hostFetch } from "../../../core/index.ts";
import {
  Badge,
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  cn,
} from "../../../ui/kit/index.ts";
import { errorMessage, safeHttpUrl } from "../types.ts";

const STATUS_LABEL: Record<BrowserSpaceStatus, string> = {
  idle: "空闲",
  running: "运行中",
  waiting_human: "待接管",
  paused: "已暂停",
  closed: "已关闭",
};

const STATUS_TONE: Record<BrowserSpaceStatus, "neutral" | "success" | "warning" | "info"> = {
  idle: "neutral",
  running: "success",
  waiting_human: "warning",
  paused: "warning",
  closed: "neutral",
};

async function fetchSpaces(botId: string): Promise<BrowserSpaceView[]> {
  const response = await hostFetch("/api/browser/spaces?botId=" + encodeURIComponent(botId), {
    credentials: "same-origin",
  });
  if (!response.ok) {
    let message = `读取浏览器空间失败（HTTP ${response.status}）`;
    try {
      const payload = (await response.json()) as { error?: { message?: string } | string; message?: string };
      const detail =
        typeof payload.error === "string"
          ? payload.error
          : payload.error?.message ?? payload.message;
      if (detail) message = detail;
    } catch {
      // 响应不是 JSON 时使用通用提示
    }
    throw new Error(message);
  }
  const payload = (await response.json()) as unknown;
  if (Array.isArray(payload)) return payload as BrowserSpaceView[];
  if (payload && typeof payload === "object" && Array.isArray((payload as { spaces?: unknown }).spaces)) {
    return (payload as { spaces: BrowserSpaceView[] }).spaces;
  }
  return [];
}

export function BrowserPanel({
  botId,
  initialUrl,
  url,
  onClose,
}: {
  botId: string;
  initialUrl?: string;
  url?: string;
  onClose?: () => void;
}) {
  const seededUrl = initialUrl ?? url ?? "";
  const [draft, setDraft] = useState(seededUrl);
  const [previewUrl, setPreviewUrl] = useState<string | null>(safeHttpUrl(seededUrl));
  const [urlError, setUrlError] = useState<string | null>(null);

  const [spaces, setSpaces] = useState<BrowserSpaceView[]>([]);
  const [spacesLoading, setSpacesLoading] = useState(false);
  const [spacesError, setSpacesError] = useState<string | null>(null);
  const [accounts, setAccounts] = useState<BrowserSiteAccountView[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(false);
  const [accountsError, setAccountsError] = useState<string | null>(null);
  const [stopping, setStopping] = useState(false);
  const [stopMessage, setStopMessage] = useState<string | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);

  const loadSpaces = useCallback(async () => {
    if (!botId) return;
    setSpacesLoading(true);
    setSpacesError(null);
    try {
      setSpaces(await fetchSpaces(botId));
    } catch (caught) {
      setSpaces([]);
      setSpacesError(errorMessage(caught));
    } finally {
      setSpacesLoading(false);
    }
  }, [botId]);

  const loadAccounts = useCallback(async () => {
    if (!botId) return;
    setAccountsLoading(true);
    setAccountsError(null);
    try {
      const result = await api.siteAccounts(botId);
      setAccounts(result.accounts ?? []);
    } catch (caught) {
      setAccounts([]);
      setAccountsError(errorMessage(caught));
    } finally {
      setAccountsLoading(false);
    }
  }, [botId]);

  useEffect(() => {
    setDraft(seededUrl);
    setPreviewUrl(safeHttpUrl(seededUrl));
    setUrlError(null);
    setStopMessage(null);
    setStopError(null);
  }, [seededUrl, botId]);

  useEffect(() => {
    void loadSpaces();
    void loadAccounts();
  }, [loadSpaces, loadAccounts]);

  function submitUrl(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const raw = draft.trim();
    if (!raw) {
      setUrlError("请输入网址");
      return;
    }
    const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw : `https://${raw}`;
    const safe = safeHttpUrl(withScheme);
    if (!safe) {
      setUrlError("仅支持 http/https 网址");
      return;
    }
    setUrlError(null);
    setPreviewUrl(safe);
  }

  async function emergencyStop(): Promise<void> {
    if (stopping) return;
    setStopping(true);
    setStopError(null);
    setStopMessage(null);
    try {
      const result = await api.emergencyStop();
      setStopMessage(`已停止：取消 ${result.canceledJobs} 个任务，暂停 ${result.pausedSpaces} 个空间`);
      void loadSpaces();
    } catch (caught) {
      setStopError(errorMessage(caught));
    } finally {
      setStopping(false);
    }
  }

  if (!botId) {
    return <ErrorState title="未选择 Bot" message="请先选择 Bot 后再使用浏览器面板。" className="m-4" />;
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-[var(--surface-1)] text-[var(--text-1)]">
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-b border-[var(--hairline)] px-3 py-2">
        <Globe size={14} className="shrink-0 text-[var(--text-3)]" />
        <span className="text-[12px] font-semibold">浏览器</span>
        <Badge tone={spaces.length > 0 ? "info" : "neutral"}>{spaces.length} 个空间</Badge>
        <span className="ml-auto flex items-center gap-1">
          <IconButton label="刷新浏览器状态" size="sm" onClick={() => void loadSpaces()}>
            <RefreshCw size={13} />
          </IconButton>
          <Button
            size="xs"
            variant="danger-ghost"
            icon={<OctagonX size={12} />}
            loading={stopping}
            onClick={() => void emergencyStop()}
            title="立即暂停所有浏览器空间并取消网页任务"
          >
            紧急停止
          </Button>
          {onClose ? (
            <IconButton label="关闭浏览器面板" size="sm" onClick={onClose}>
              ×
            </IconButton>
          ) : null}
        </span>
      </div>

      <form onSubmit={submitUrl} className="flex shrink-0 items-center gap-1.5 border-b border-[var(--hairline)] px-3 py-2">
        <Search size={13} className="shrink-0 text-[var(--text-3)]" />
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          placeholder="输入 http/https 网址预览页面"
          aria-label="浏览器地址栏"
          className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-2)] px-2.5 text-[12px] text-[var(--text-1)] placeholder:text-[var(--text-3)] outline-none focus:border-[var(--focus)]"
        />
        <Button type="submit" size="xs" variant="secondary">
          预览
        </Button>
        {previewUrl ? (
          <a
            href={previewUrl}
            target="_blank"
            rel="noopener noreferrer nofollow"
            title="在系统浏览器打开"
            aria-label="在系统浏览器打开"
            className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
          >
            <ExternalLink size={13} />
          </a>
        ) : null}
      </form>

      {urlError ? (
        <div role="alert" className="shrink-0 border-b border-[var(--hairline)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-1.5 text-[11.5px] text-[var(--danger)]">
          {urlError}
        </div>
      ) : null}
      {stopMessage ? (
        <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--hairline)] bg-[color-mix(in_srgb,var(--success)_10%,transparent)] px-3 py-1.5 text-[11.5px] text-[var(--success)]">
          <ShieldCheck size={13} />
          {stopMessage}
        </div>
      ) : null}
      {stopError ? (
        <div role="alert" className="flex shrink-0 items-center gap-1.5 border-b border-[var(--hairline)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-1.5 text-[11.5px] text-[var(--danger)]">
          <AlertTriangle size={13} />
          紧急停止失败：{stopError}
        </div>
      ) : null}

      <div className="flex min-h-0 flex-1 flex-col">
        {previewUrl ? (
          <div className="relative min-h-0 flex-1 bg-[var(--surface-2)]">
            <iframe
              title="浏览器页面预览"
              src={previewUrl}
              sandbox="allow-scripts allow-forms allow-popups allow-same-origin"
              referrerPolicy="no-referrer"
              className="h-full w-full border-0 bg-[var(--surface-1)]"
            />
            <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-[color-mix(in_srgb,var(--surface-1)_88%,transparent)] px-3 py-1 text-center text-[10.5px] text-[var(--text-3)]">
              若页面拒绝被内嵌，请点击右上角在系统浏览器打开
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 items-center justify-center p-4">
            <EmptyState
              icon={<Globe size={24} />}
              title="预览网页"
              description="输入网址可在此内嵌预览；Agent 的浏览器空间与站点账号可在下方查看。"
            />
          </div>
        )}
      </div>

      <div className="thin-scroll max-h-[38%] shrink-0 overflow-y-auto border-t border-[var(--hairline)]">
        <section className="border-b border-[var(--hairline)] px-3 py-2">
          <div className="mb-1.5 flex items-center gap-1.5">
            <span className="text-[11.5px] font-semibold text-[var(--text-2)]">浏览器空间</span>
            {spacesLoading ? <span className="text-[10.5px] text-[var(--text-3)]">加载中…</span> : null}
          </div>
          {spacesError ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-2 py-1.5 text-[11px] text-[var(--danger)]">
              <span className="min-w-0 break-words">{spacesError}</span>
              <Button size="xs" variant="ghost" onClick={() => void loadSpaces()}>
                重试
              </Button>
            </div>
          ) : spaces.length === 0 && !spacesLoading ? (
            <p className="text-[11px] text-[var(--text-3)]">暂无浏览器空间。</p>
          ) : (
            <div className="flex flex-col gap-1">
              {spaces.map((space) => (
                <div
                  key={space.id}
                  className="flex items-center gap-2 rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] px-2 py-1.5"
                >
                  <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--text-1)]" title={space.id}>
                    {space.name || space.id}
                  </span>
                  <Badge tone={STATUS_TONE[space.status] ?? "neutral"}>
                    {STATUS_LABEL[space.status] ?? space.status}
                  </Badge>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="px-3 py-2">
          <div className="mb-1.5 flex items-center gap-1.5">
            <span className="text-[11.5px] font-semibold text-[var(--text-2)]">站点账号</span>
            {accountsLoading ? <span className="text-[10.5px] text-[var(--text-3)]">加载中…</span> : null}
          </div>
          {accountsError ? (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-2 py-1.5 text-[11px] text-[var(--danger)]">
              <span className="min-w-0 break-words">{accountsError}</span>
              <Button size="xs" variant="ghost" onClick={() => void loadAccounts()}>
                重试
              </Button>
            </div>
          ) : accounts.length === 0 && !accountsLoading ? (
            <p className="text-[11px] text-[var(--text-3)]">暂无已保存的站点账号。</p>
          ) : (
            <div className="flex flex-col gap-1">
              {accounts.map((account) => {
                const loginUrl = safeHttpUrl(account.loginUrl);
                return (
                  <div
                    key={account.id}
                    className="flex items-center gap-2 rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] px-2 py-1.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[11.5px] text-[var(--text-1)]">
                        {account.siteName || account.domain}
                      </div>
                      <div className="truncate text-[10.5px] text-[var(--text-3)]">
                        {account.domain}
                        {account.username ? ` · ${account.username}` : ""}
                      </div>
                    </div>
                    {loginUrl ? (
                      <a
                        href={loginUrl}
                        target="_blank"
                        rel="noopener noreferrer nofollow"
                        title="打开登录页"
                        aria-label={`打开 ${account.domain} 登录页`}
                        className={cn(
                          "flex h-6 w-6 shrink-0 items-center justify-center rounded-md",
                          "text-[var(--text-2)] transition hover:bg-[var(--surface-1)] hover:text-[var(--text-1)]",
                        )}
                      >
                        <ExternalLink size={12} />
                      </a>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
