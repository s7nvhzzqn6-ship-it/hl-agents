import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil, Plus, RefreshCw, RotateCw, Search, Terminal, Trash2 } from "lucide-react";
import type {
  McpServerSource,
  McpServerState,
  McpServerView,
  McpTestResultView,
} from "@hl/contracts";
import { api } from "../../core/index.ts";
import { PageHeader, PageLayout } from "../../ui/layout/index.ts";
import {
  Badge,
  Button,
  Card,
  Checkbox,
  EmptyState,
  ErrorState,
  FieldLabel,
  Input,
  LoadingState,
  Select,
  Switch,
  Textarea,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { ActiveBotBanner, errorMessage, formatTime, useActiveBot } from "./shared.tsx";

const MCP_KEY = ["capabilities", "mcp"] as const;

const STATE_META: Record<
  McpServerState,
  { label: string; tone: "success" | "warning" | "danger" | "neutral" }
> = {
  connected: { label: "已连接", tone: "success" },
  connecting: { label: "连接中", tone: "warning" },
  error: { label: "错误", tone: "danger" },
  disabled: { label: "已停用", tone: "neutral" },
};

const SOURCE_META: Record<McpServerSource, { label: string; tone: "info" | "success" | "brand" }> = {
  config: { label: "配置文件", tone: "info" },
  dir: { label: "目录", tone: "success" },
  web: { label: "页面", tone: "brand" },
};

interface Draft {
  name: string;
  transport: "stdio" | "http";
  command: string;
  args: string;
  env: string;
  cwd: string;
  url: string;
  headers: string;
  timeoutMs: string;
  allowTools: string;
  denyTools: string;
  allowDestructive: boolean;
  allowPrivate: boolean;
}

function emptyDraft(): Draft {
  return {
    name: "",
    transport: "stdio",
    command: "",
    args: "",
    env: "",
    cwd: "",
    url: "",
    headers: "",
    timeoutMs: "30000",
    allowTools: "",
    denyTools: "",
    allowDestructive: false,
    allowPrivate: false,
  };
}

function draftFrom(server: McpServerView): Draft {
  return {
    name: server.name,
    transport: server.transport,
    command: server.command ?? "",
    args: (server.args ?? []).join("\n"),
    env: "",
    cwd: server.cwd ?? "",
    url: server.url ?? "",
    headers: "",
    timeoutMs: server.timeoutMs ? String(server.timeoutMs) : "30000",
    allowTools: (server.allowTools ?? []).join(", "),
    denyTools: (server.denyTools ?? []).join(", "),
    allowDestructive: server.allowDestructive !== false,
    allowPrivate: server.allowPrivate === true,
  };
}

function lines(value: string): string[] {
  return value
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function splitList(value: string): string[] {
  return value
    .split(/[,，\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function parsePairs(value: string, separator: "=" | ":"): Record<string, string> | undefined {
  const out: Record<string, string> = {};
  for (const line of lines(value)) {
    const index = line.indexOf(separator);
    if (index <= 0) continue;
    const key = line.slice(0, index).trim();
    const item = line.slice(index + 1).trim();
    if (key && item) out[key] = item;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function buildConfig(draft: Draft): Record<string, unknown> {
  const config: Record<string, unknown> = {
    name: draft.name.trim(),
    transport: draft.transport,
    allowDestructive: draft.allowDestructive,
    allowPrivate: draft.allowPrivate,
  };
  if (draft.transport === "stdio") {
    config.command = draft.command.trim();
    const args = lines(draft.args);
    if (args.length > 0) config.args = args;
    const env = parsePairs(draft.env, "=");
    if (env) config.env = env;
    if (draft.cwd.trim()) config.cwd = draft.cwd.trim();
  } else {
    config.url = draft.url.trim();
    const headers = parsePairs(draft.headers, ":");
    if (headers) config.headers = headers;
  }
  const timeout = Number(draft.timeoutMs);
  if (Number.isFinite(timeout) && timeout > 0) config.timeoutMs = Math.floor(timeout);
  const allowTools = splitList(draft.allowTools);
  if (allowTools.length > 0) config.allowTools = allowTools;
  const denyTools = splitList(draft.denyTools);
  if (denyTools.length > 0) config.denyTools = denyTools;
  return config;
}

function commandLine(server: McpServerView): string {
  if (server.transport === "http") return server.url ?? "—";
  return [server.command, ...(server.args ?? [])].filter(Boolean).join(" ") || "—";
}

function Meta({ label, value }: { label: string; value?: string }) {
  return (
    <div className="min-w-0 rounded-xl bg-[var(--surface-2)] px-3 py-2">
      <div className="text-[11px] text-[var(--text-3)]">{label}</div>
      <div className="mt-0.5 break-all font-mono text-[11.5px] text-[var(--text-1)]" title={value}>
        {value || "—"}
      </div>
    </div>
  );
}

function TestResultBox({ result }: { result: McpTestResultView }) {
  if (result.ok) {
    return (
      <div className="rounded-xl border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--success)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--success)]">
        <div>连接成功，发现 {result.tools.length} 个工具</div>
        {result.tools.length > 0 ? (
          <div className="mt-1 space-y-0.5 font-mono text-[11px]">
            {result.tools.slice(0, 12).map((tool) => (
              <div key={tool.name} className="truncate">
                {tool.name}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    );
  }
  return (
    <div className="rounded-xl border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]">
      连接失败：{result.error ?? "未知错误"}
    </div>
  );
}

export function McpPage() {
  const queryClient = useQueryClient();
  const { bots, bot, setBotId } = useActiveBot();
  const [search, setSearch] = useState("");
  const [detailName, setDetailName] = useState<string | null>(null);
  const [detailTest, setDetailTest] = useState<{ name: string; result: McpTestResultView } | null>(
    null,
  );
  const [removeTarget, setRemoveTarget] = useState<McpServerView | null>(null);

  const [formOpen, setFormOpen] = useState(false);
  const [editingName, setEditingName] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft>(emptyDraft());
  const [confirmStdio, setConfirmStdio] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [formTest, setFormTest] = useState<McpTestResultView | null>(null);

  const mcpQuery = useQuery({
    queryKey: MCP_KEY,
    queryFn: () => api.mcpList(),
  });
  const servers = mcpQuery.data?.servers ?? [];
  const detail = useMemo(
    () => servers.find((server) => server.name === detailName) ?? null,
    [servers, detailName],
  );

  const toggleEnabled = useMutation({
    mutationFn: (input: { name: string; enabled: boolean }) =>
      api.mcpSetEnabled(input.name, input.enabled),
    onSuccess: (data, variables) => {
      queryClient.setQueryData(MCP_KEY, data);
      toast.success(variables.enabled ? `已启用 ${variables.name}` : `已停用 ${variables.name}`);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const restart = useMutation({
    mutationFn: (name: string) => api.mcpRestart(name),
    onSuccess: (data, name) => {
      queryClient.setQueryData(MCP_KEY, data);
      toast.success(`已重启 ${name}`);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const reloadAll = useMutation({
    mutationFn: () => api.mcpReloadAll(),
    onSuccess: (data) => {
      queryClient.setQueryData(MCP_KEY, data);
      toast.success("已全部重启");
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const remove = useMutation({
    mutationFn: (name: string) => api.mcpRemove(name),
    onSuccess: (data, name) => {
      queryClient.setQueryData(MCP_KEY, data);
      setRemoveTarget(null);
      if (detailName === name) setDetailName(null);
      toast.success(`已删除 ${name}`);
    },
    onError: (error) => toast.error(errorMessage(error)),
  });

  const save = useMutation({
    mutationFn: (input: { editingName: string | null; config: Record<string, unknown> }) =>
      input.editingName
        ? api.mcpUpdate(input.editingName, input.config)
        : api.mcpCreate(input.config),
    onSuccess: (data, input) => {
      queryClient.setQueryData(MCP_KEY, data);
      setFormOpen(false);
      setEditingName(null);
      toast.success(
        input.editingName ? `已保存 ${input.editingName}` : "已添加，默认停用；确认无误后可手动启用",
      );
    },
    onError: (error) => setFormError(errorMessage(error)),
  });

  const testForm = useMutation({
    mutationFn: (config: Record<string, unknown>) => api.mcpTest(config),
    onSuccess: (result) => setFormTest(result),
    onError: (error) => setFormTest({ ok: false, tools: [], error: errorMessage(error) }),
  });

  const testExisting = useMutation({
    mutationFn: (name: string) => api.mcpTest({ name }),
    onSuccess: (result, name) => setDetailTest({ name, result }),
    onError: (error, name) =>
      setDetailTest({ name, result: { ok: false, tools: [], error: errorMessage(error) } }),
  });

  function patchDraft(patch: Partial<Draft>): void {
    setDraft((current) => ({ ...current, ...patch }));
    setFormTest(null);
    setFormError(null);
  }

  function openAdd(): void {
    setEditingName(null);
    setDraft(emptyDraft());
    setConfirmStdio(false);
    setFormError(null);
    setFormTest(null);
    setFormOpen(true);
  }

  function openEdit(server: McpServerView): void {
    setDetailName(null);
    setEditingName(server.name);
    setDraft(draftFrom(server));
    setConfirmStdio(false);
    setFormError(null);
    setFormTest(null);
    setFormOpen(true);
  }

  function submitForm(): void {
    if (draft.transport === "stdio" && !confirmStdio) {
      setFormError("请先勾选「会在本机执行该命令」");
      return;
    }
    setFormError(null);
    save.mutate({ editingName, config: { ...buildConfig(draft), confirm: true } });
  }

  function runFormTest(): void {
    if (draft.transport === "stdio" && !confirmStdio) {
      setFormTest({ ok: false, tools: [], error: "请先勾选「会在本机执行该命令」" });
      return;
    }
    setFormTest(null);
    testForm.mutate(buildConfig(draft));
  }

  const term = search.trim().toLowerCase();
  const filtered = servers.filter((server) => {
    if (!term) return true;
    return [
      server.name,
      server.transport,
      server.command ?? "",
      server.url ?? "",
      ...server.tools.map((tool) => tool.name),
    ]
      .join(" ")
      .toLowerCase()
      .includes(term);
  });
  const connected = servers.filter((server) => server.state === "connected").length;
  const canSubmit =
    draft.name.trim().length > 0 &&
    (draft.transport === "stdio"
      ? draft.command.trim().length > 0 && confirmStdio
      : draft.url.trim().length > 0);

  return (
    <PageLayout
      header={
        <PageHeader
          icon={<Terminal size={16} />}
          title="MCP"
          badges={servers.length > 0 ? <Badge tone="neutral">{servers.length} 个</Badge> : null}
          subtitle={
            mcpQuery.isLoading
              ? "正在加载 MCP server…"
              : `${servers.length} 个 server · ${connected} 个已连接 · 工具名 mcp.<server>.<tool>`
          }
          actions={
            <>
              <Button
                variant="ghost"
                size="sm"
                icon={<RefreshCw size={13} />}
                aria-label="刷新 MCP Server"
                loading={mcpQuery.isFetching && !mcpQuery.isLoading}
                onClick={() => void mcpQuery.refetch()}
              />
              <Button
                variant="secondary"
                size="sm"
                icon={<RotateCw size={13} />}
                loading={reloadAll.isPending}
                disabled={servers.length === 0}
                onClick={() => reloadAll.mutate()}
                aria-label="全部重启"
                title="全部重启"
              >
                <span className="hidden sm:inline">全部重启</span>
              </Button>
              <Button
                variant="primary"
                size="sm"
                icon={<Plus size={13} />}
                aria-label="添加 MCP Server"
                title="添加 MCP Server"
                onClick={openAdd}
              >
                <span className="hidden sm:inline">添加</span>
              </Button>
            </>
          }
        />
      }
    >
      <div data-testid="mcp-page" className="space-y-4">
        <ActiveBotBanner
          bot={bot}
          bots={bots}
          onSelect={setBotId}
          hint="MCP server 为全局配置；每个 Bot 可在助理设置中按需启用。"
        />

        {mcpQuery.isLoading ? (
          <LoadingState label="正在加载 MCP server…" />
        ) : mcpQuery.isError && !mcpQuery.data ? (
          <ErrorState
            title="无法加载 MCP server"
            message={errorMessage(mcpQuery.error)}
            onRetry={() => void mcpQuery.refetch()}
          />
        ) : servers.length === 0 ? (
          <EmptyState
            fill
            icon={<Terminal size={20} />}
            title="还没有 MCP server"
            description="添加一个 stdio 命令或 HTTP endpoint；也可以继续使用 config.yaml 的 mcp.servers。"
            action={
              <Button variant="primary" icon={<Plus size={13} />} onClick={openAdd}>
                添加第一个 Server
              </Button>
            }
          />
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[200px] max-w-full flex-1 sm:max-w-sm">
                <Search
                  size={13}
                  className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
                />
                <Input
                  value={search}
                  onChange={(event) => setSearch(event.target.value)}
                  placeholder="搜索名称、命令、URL 或工具"
                  aria-label="搜索 MCP server"
                  className="h-9 pl-8 text-[12px]"
                  spellCheck={false}
                />
              </div>
              <span className="text-[11.5px] text-[var(--text-3)]">
                配置来源优先级：config.yaml &lt; mcp.d 目录 &lt; 页面
              </span>
            </div>

            {filtered.length === 0 ? (
              <EmptyState
                title="没有匹配的 server"
                description="尝试更换关键词，或清空搜索查看全部 server。"
                action={
                  <Button variant="secondary" size="sm" onClick={() => setSearch("")}>
                    清空搜索
                  </Button>
                }
              />
            ) : (
              <div className="grid gap-2 sm:grid-cols-2">
                {filtered.map((server) => {
                  const state = STATE_META[server.state] ?? STATE_META.disabled;
                  const source = SOURCE_META[server.source] ?? SOURCE_META.web;
                  const isToggling =
                    toggleEnabled.isPending && toggleEnabled.variables?.name === server.name;
                  return (
                    <Card key={server.name} className="flex flex-col gap-2 p-3">
                      <div className="flex items-start gap-2">
                        <button
                          type="button"
                          onClick={() => {
                            setDetailName(server.name);
                            setDetailTest(null);
                          }}
                          className="min-w-0 flex-1 rounded-lg text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)]"
                        >
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="min-w-0 max-w-full truncate text-[13px] font-medium text-[var(--text-1)]">
                              {server.name}
                            </span>
                            <Badge tone="outline">{server.transport}</Badge>
                            <Badge tone={source.tone}>{source.label}</Badge>
                            {server.overridden ? <Badge tone="warning">已覆盖</Badge> : null}
                            <Badge tone={state.tone}>{state.label}</Badge>
                          </div>
                          <div className="mt-1.5 line-clamp-2 break-all font-mono text-[11px] leading-4 text-[var(--text-3)]">
                            {commandLine(server)}
                          </div>
                        </button>
                        <Switch
                          checked={server.enabled}
                          disabled={isToggling}
                          aria-label={`${server.enabled ? "停用" : "启用"} MCP server ${server.name}`}
                          onCheckedChange={(checked) =>
                            toggleEnabled.mutate({ name: server.name, enabled: checked })
                          }
                        />
                      </div>
                      {server.lastError ? (
                        <div
                          className="line-clamp-2 rounded-lg bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-2 py-1 text-[11.5px] leading-4 text-[var(--danger)]"
                          title={server.lastError}
                        >
                          {server.lastError}
                        </div>
                      ) : null}
                      <div className="mt-auto flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-3)]">
                        <Badge tone="neutral">工具 {server.toolCount}</Badge>
                        <span>{server.enabledBots} Bot</span>
                        {server.lastRefreshAt ? (
                          <span className="ml-auto">{formatTime(server.lastRefreshAt)}</span>
                        ) : null}
                      </div>
                    </Card>
                  );
                })}
              </div>
            )}
          </>
        )}
      </div>

      <Modal
        open={Boolean(detail)}
        onOpenChange={(open) => {
          if (!open) setDetailName(null);
        }}
        title={detail?.name ?? "MCP Server"}
        description={detail ? commandLine(detail) : undefined}
        size="lg"
        footer={
          detail ? (
            <>
              {detail.source === "web" ? (
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Pencil size={12} />}
                  onClick={() => openEdit(detail)}
                >
                  编辑
                </Button>
              ) : null}
              <Button
                variant="secondary"
                size="sm"
                loading={testExisting.isPending}
                onClick={() => testExisting.mutate(detail.name)}
              >
                测试连接
              </Button>
              <Button
                variant="secondary"
                size="sm"
                icon={<RotateCw size={12} />}
                loading={restart.isPending}
                disabled={!detail.enabled}
                onClick={() => restart.mutate(detail.name)}
              >
                重启
              </Button>
              {detail.source === "web" ? (
                <Button
                  variant="danger-ghost"
                  size="sm"
                  icon={<Trash2 size={12} />}
                  onClick={() => setRemoveTarget(detail)}
                >
                  删除
                </Button>
              ) : null}
              <Button variant="primary" size="sm" onClick={() => setDetailName(null)}>
                关闭
              </Button>
            </>
          ) : null
        }
      >
        {detail ? (
          <div className="space-y-3">
            <div className="flex flex-wrap items-center gap-2">
              <Switch
                checked={detail.enabled}
                disabled={toggleEnabled.isPending}
                aria-label={`${detail.enabled ? "停用" : "启用"} MCP server ${detail.name}`}
                onCheckedChange={(checked) =>
                  toggleEnabled.mutate({ name: detail.name, enabled: checked })
                }
              />
              <span className="text-[12px] text-[var(--text-2)]">
                {detail.enabled ? "已启用" : "已停用"}
              </span>
              <Badge tone={SOURCE_META[detail.source]?.tone ?? "brand"}>
                {SOURCE_META[detail.source]?.label ?? detail.source}
              </Badge>
              <Badge tone={STATE_META[detail.state]?.tone ?? "neutral"}>
                {STATE_META[detail.state]?.label ?? detail.state}
              </Badge>
              {detail.overridden ? <Badge tone="warning">已覆盖配置文件</Badge> : null}
            </div>

            {detail.lastError ? (
              <div className="rounded-xl border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]">
                {detail.lastError}
              </div>
            ) : null}

            {detailTest?.name === detail.name ? <TestResultBox result={detailTest.result} /> : null}

            <div className="grid gap-2 sm:grid-cols-2">
              <Meta label="命令 / URL" value={commandLine(detail)} />
              <Meta label="工作目录" value={detail.cwd} />
              <Meta label="超时" value={detail.timeoutMs ? `${detail.timeoutMs} ms` : undefined} />
              <Meta label="启用 Bot" value={`${detail.enabledBots} 个`} />
              <Meta label="最后连接" value={formatTime(detail.lastConnectedAt)} />
              <Meta label="最后刷新" value={formatTime(detail.lastRefreshAt)} />
              <Meta
                label="环境变量"
                value={
                  detail.envKeys.length > 0 ? `${detail.envKeys.join(", ")}（值已隐藏）` : undefined
                }
              />
              <Meta
                label="请求头"
                value={
                  detail.headerKeys.length > 0
                    ? `${detail.headerKeys.join(", ")}（值已隐藏）`
                    : undefined
                }
              />
              <Meta label="允许工具" value={detail.allowTools?.join(", ")} />
              <Meta label="禁止工具" value={detail.denyTools?.join(", ")} />
              <Meta
                label="destructive"
                value={detail.allowDestructive === false ? "已禁止" : "允许"}
              />
              <Meta
                label="私网"
                value={detail.allowPrivate ? "允许 RFC1918" : "仅公网 / 回环"}
              />
            </div>

            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-[11.5px] font-medium text-[var(--text-2)]">
                <span>工具</span>
                <span className="text-[var(--text-3)]">{detail.toolCount} 个</span>
              </div>
              {detail.tools.length === 0 ? (
                <div className="rounded-xl bg-[var(--surface-2)] px-3 py-2 text-[12px] text-[var(--text-3)]">
                  未发现工具
                </div>
              ) : (
                <div className="space-y-1">
                  {detail.tools.map((tool) => (
                    <div
                      key={tool.name}
                      className="flex items-center gap-2 rounded-lg bg-[var(--surface-2)] px-2.5 py-1.5"
                    >
                      <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-[var(--text-1)]">
                        {tool.name}
                      </span>
                      <Badge tone={tool.risk === "destructive" ? "danger" : "neutral"}>
                        {tool.risk}
                      </Badge>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        ) : null}
      </Modal>

      <Modal
        open={formOpen}
        onOpenChange={(open) => {
          if (!open) setFormOpen(false);
        }}
        title={editingName ? `编辑 ${editingName}` : "添加 MCP Server"}
        description="stdio 在本机执行命令；HTTP 走 Streamable HTTP。"
        size="lg"
        footer={
          <>
            <Button
              variant="secondary"
              size="sm"
              loading={testForm.isPending}
              disabled={save.isPending || !draft.name.trim()}
              onClick={runFormTest}
            >
              测试连接
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={save.isPending}
              onClick={() => setFormOpen(false)}
            >
              取消
            </Button>
            <Button
              variant="primary"
              size="sm"
              loading={save.isPending}
              disabled={!canSubmit}
              onClick={submitForm}
            >
              {editingName ? "保存" : "添加"}
            </Button>
          </>
        }
      >
        <div className="space-y-3">
          <div>
            <FieldLabel htmlFor="mcp-name">名称</FieldLabel>
            <Input
              id="mcp-name"
              value={draft.name}
              onChange={(event) => patchDraft({ name: event.target.value })}
              placeholder="filesystem"
              spellCheck={false}
              disabled={Boolean(editingName)}
              className="font-mono"
            />
          </div>

          <div>
            <FieldLabel htmlFor="mcp-transport">传输方式</FieldLabel>
            <Select
              id="mcp-transport"
              value={draft.transport}
              onChange={(event) =>
                patchDraft({ transport: event.target.value as "stdio" | "http" })
              }
            >
              <option value="stdio">stdio（本地进程）</option>
              <option value="http">http（远程）</option>
            </Select>
          </div>

          {draft.transport === "stdio" ? (
            <>
              <div>
                <FieldLabel htmlFor="mcp-command">命令</FieldLabel>
                <Input
                  id="mcp-command"
                  value={draft.command}
                  onChange={(event) => patchDraft({ command: event.target.value })}
                  placeholder="npx"
                  spellCheck={false}
                  className="font-mono"
                />
              </div>
              <div>
                <FieldLabel htmlFor="mcp-args">参数（每行一个）</FieldLabel>
                <Textarea
                  id="mcp-args"
                  value={draft.args}
                  onChange={(event) => patchDraft({ args: event.target.value })}
                  placeholder={"-y\n@modelcontextprotocol/server-filesystem\n/path"}
                  spellCheck={false}
                  className="min-h-20 font-mono text-[12px]"
                />
              </div>
              <div>
                <FieldLabel htmlFor="mcp-env">环境变量（KEY=VALUE，每行一个）</FieldLabel>
                <Textarea
                  id="mcp-env"
                  value={draft.env}
                  onChange={(event) => patchDraft({ env: event.target.value })}
                  placeholder={editingName ? "留空保留已保存的值" : "API_KEY=..."}
                  spellCheck={false}
                  className="min-h-16 font-mono text-[12px]"
                />
              </div>
              <div>
                <FieldLabel htmlFor="mcp-cwd">工作目录（可选，绝对路径）</FieldLabel>
                <Input
                  id="mcp-cwd"
                  value={draft.cwd}
                  onChange={(event) => patchDraft({ cwd: event.target.value })}
                  placeholder="/absolute/path"
                  spellCheck={false}
                  className="font-mono"
                />
              </div>
            </>
          ) : (
            <>
              <div>
                <FieldLabel htmlFor="mcp-url">URL</FieldLabel>
                <Input
                  id="mcp-url"
                  value={draft.url}
                  onChange={(event) => patchDraft({ url: event.target.value })}
                  placeholder="https://example.com/mcp"
                  spellCheck={false}
                  className="font-mono"
                />
              </div>
              <div>
                <FieldLabel htmlFor="mcp-headers">请求头（Key: Value，每行一个）</FieldLabel>
                <Textarea
                  id="mcp-headers"
                  value={draft.headers}
                  onChange={(event) => patchDraft({ headers: event.target.value })}
                  placeholder={editingName ? "留空保留已保存的值" : "Authorization: Bearer ..."}
                  spellCheck={false}
                  className="min-h-16 font-mono text-[12px]"
                />
              </div>
            </>
          )}

          <div>
            <FieldLabel htmlFor="mcp-timeout">超时（毫秒）</FieldLabel>
            <Input
              id="mcp-timeout"
              value={draft.timeoutMs}
              onChange={(event) => patchDraft({ timeoutMs: event.target.value })}
              inputMode="numeric"
            />
          </div>

          <div className="grid gap-2 sm:grid-cols-2">
            <div>
              <FieldLabel htmlFor="mcp-allow-tools">允许工具（逗号分隔）</FieldLabel>
              <Input
                id="mcp-allow-tools"
                value={draft.allowTools}
                onChange={(event) => patchDraft({ allowTools: event.target.value })}
                placeholder="留空表示全部"
                spellCheck={false}
              />
            </div>
            <div>
              <FieldLabel htmlFor="mcp-deny-tools">禁止工具（逗号分隔）</FieldLabel>
              <Input
                id="mcp-deny-tools"
                value={draft.denyTools}
                onChange={(event) => patchDraft({ denyTools: event.target.value })}
                placeholder="留空表示不禁止"
                spellCheck={false}
              />
            </div>
          </div>

          <div className="space-y-2 rounded-xl bg-[var(--surface-2)] p-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[12px] text-[var(--text-1)]">允许 destructive 工具</div>
                <div className="text-[11px] text-[var(--text-3)]">写操作或破坏性操作需谨慎授权</div>
              </div>
              <Switch
                checked={draft.allowDestructive}
                onCheckedChange={(checked) => patchDraft({ allowDestructive: checked })}
                aria-label="允许 destructive 工具"
              />
            </div>
            <div className="flex items-center justify-between gap-3">
              <div>
                <div className="text-[12px] text-[var(--text-1)]">允许 RFC1918 私网</div>
                <div className="text-[11px] text-[var(--text-3)]">
                  loopback 始终允许；metadata 始终拒绝
                </div>
              </div>
              <Switch
                checked={draft.allowPrivate}
                onCheckedChange={(checked) => patchDraft({ allowPrivate: checked })}
                aria-label="允许 RFC1918 私网"
              />
            </div>
          </div>

          {draft.transport === "stdio" ? (
            <div className="flex items-start gap-2 rounded-xl bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] px-3 py-2 text-[12px] leading-5 text-[var(--warning)]">
              <Checkbox
                checked={confirmStdio}
                onCheckedChange={(checked) => {
                  setConfirmStdio(checked === true);
                  setFormError(null);
                }}
                aria-label="确认在本机执行命令"
                className="mt-0.5"
              />
              <span>我理解该命令会在本机执行，并确认来源可信。</span>
            </div>
          ) : null}

          {formError ? (
            <div className="rounded-xl bg-[color-mix(in_srgb,var(--danger)_10%,transparent)] px-3 py-2 text-[12px] text-[var(--danger)]">
              {formError}
            </div>
          ) : null}
          {formTest ? <TestResultBox result={formTest} /> : null}
        </div>
      </Modal>

      <ConfirmDialog
        open={Boolean(removeTarget)}
        onOpenChange={(open) => {
          if (!open) setRemoveTarget(null);
        }}
        title="删除 MCP Server"
        description={
          removeTarget
            ? `删除「${removeTarget.name}」的页面配置？若 config.yaml 有同名条目，会恢复但保持停用。`
            : undefined
        }
        confirmLabel="删除"
        destructive
        busy={remove.isPending}
        onConfirm={() => {
          if (removeTarget) remove.mutate(removeTarget.name);
        }}
      />
    </PageLayout>
  );
}
