import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  McpCatalogEntry,
  McpImportSourceView,
  McpServerView,
  McpTestResultView,
  McpToolView,
} from "@hl/protocol";
import { api } from "../core/index.ts";
import {
  CheckIcon,
  FolderIcon,
  PlusIcon,
  SearchIcon,
  SparkleIcon,
  TerminalIcon,
  TrashIcon,
  WrenchIcon,
  XIcon,
} from "./icons.tsx";

const STATE_META: Record<string, { label: string; dot: string; chip: string }> = {
  connected: { label: "已连接", dot: "bg-emerald-400", chip: "bg-emerald-500/10 text-emerald-700" },
  connecting: { label: "连接中", dot: "bg-amber-400", chip: "bg-amber-500/10 text-amber-700" },
  error: { label: "错误", dot: "bg-rose-400", chip: "bg-rose-500/10 text-rose-700" },
  disabled: { label: "已停用", dot: "bg-zinc-300", chip: "bg-black/[0.05] text-zinc-500" },
};

const SOURCE_META: Record<string, { label: string; chip: string }> = {
  config: { label: "配置文件", chip: "bg-sky-500/10 text-sky-700" },
  dir: { label: "目录", chip: "bg-teal-500/10 text-teal-700" },
  web: { label: "页面", chip: "bg-violet-500/10 text-violet-700" },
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

function formatTime(value?: string): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function Switch({
  checked,
  disabled,
  label,
  onChange,
}: {
  checked: boolean;
  disabled?: boolean;
  label: string;
  onChange: (next: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={
        "relative h-5 w-9 shrink-0 rounded-full transition " +
        (checked ? "bg-zinc-900" : "bg-black/[0.18]") +
        (disabled ? " opacity-40" : "")
      }
    >
      <span
        className={
          "absolute top-0.5 h-4 w-4 rounded-full bg-white shadow transition-all " +
          (checked ? "left-[18px]" : "left-0.5")
        }
      />
    </button>
  );
}

function ToolRows({ tools }: { tools: McpToolView[] }) {
  if (tools.length === 0) {
    return <div className="text-[11px] text-zinc-500">未发现工具</div>;
  }
  return (
    <div className="space-y-1">
      {tools.map((tool) => (
        <div
          key={tool.name}
          className="flex items-center gap-2 rounded-lg bg-black/[0.03] px-2.5 py-1.5"
        >
          <WrenchIcon size={11} className="shrink-0 text-zinc-400" />
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-700">
            {tool.name}
          </span>
          <span
            className={
              "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] " +
              (tool.risk === "destructive"
                ? "bg-rose-500/10 text-rose-700"
                : "bg-black/[0.05] text-zinc-500")
            }
          >
            {tool.risk}
          </span>
        </div>
      ))}
    </div>
  );
}

function Meta({ label, value }: { label: string; value?: string }) {
  return (
    <div className="min-w-0 rounded-lg bg-black/[0.03] px-2.5 py-1.5">
      <div className="text-[10px] text-zinc-500">{label}</div>
      <div className="mt-0.5 truncate font-mono text-[11px] text-zinc-800" title={value}>
        {value || "—"}
      </div>
    </div>
  );
}

export function McpPage({
  onClose,
  onError,
}: {
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const [servers, setServers] = useState<McpServerView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [sourceFilter, setSourceFilter] = useState<"all" | "config" | "dir" | "web">("all");
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [editingName, setEditingName] = useState<string | null>(null);
  const [confirmStdio, setConfirmStdio] = useState(false);
  const [testResult, setTestResult] = useState<McpTestResultView | null>(null);
  const [testFor, setTestFor] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [addOpen, setAddOpen] = useState(false);
  const [addTransport, setAddTransport] = useState<"stdio" | "http">("stdio");
  const [addName, setAddName] = useState("");
  const [addCommand, setAddCommand] = useState("");
  const [addUrl, setAddUrl] = useState("");
  const [addConfirm, setAddConfirm] = useState(false);
  const [addResult, setAddResult] = useState<McpTestResultView | null>(null);
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalog, setCatalog] = useState<McpCatalogEntry[]>([]);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [preset, setPreset] = useState<McpCatalogEntry | null>(null);
  const [presetValues, setPresetValues] = useState<Record<string, string>>({});
  const [presetConfirm, setPresetConfirm] = useState(false);
  const [presetError, setPresetError] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [importSources, setImportSources] = useState<McpImportSourceView[]>([]);
  const [importSelected, setImportSelected] = useState<Record<string, boolean>>({});
  const [importConfirm, setImportConfirm] = useState(false);
  const [importLoading, setImportLoading] = useState(false);

  const fail = useCallback(
    (error: unknown) => onError(error instanceof Error ? error.message : String(error)),
    [onError],
  );

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const result = await api.mcpList();
      setServers(result.servers);
    } catch (error) {
      fail(error);
    } finally {
      setLoading(false);
    }
  }, [fail]);

  useEffect(() => {
    void load();
  }, [load]);

  const selected = useMemo(
    () => servers.find((server) => server.name === selectedName) ?? null,
    [servers, selectedName],
  );

  const filtered = useMemo(() => {
    const term = query.trim().toLowerCase();
    return servers.filter((server) => {
      if (sourceFilter !== "all" && server.source !== sourceFilter) return false;
      if (!term) return true;
      const haystack = [
        server.name,
        server.transport,
        server.command ?? "",
        server.url ?? "",
        ...server.tools.map((tool) => tool.name),
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(term);
    });
  }, [servers, sourceFilter, query]);

  const connected = servers.filter((server) => server.state === "connected").length;
  const configCount = servers.filter((server) => server.source === "config").length;
  const dirCount = servers.filter((server) => server.source === "dir").length;
  const webCount = servers.filter((server) => server.source === "web").length;
  const importCount = importSources.reduce(
    (sum, source) =>
      sum +
      source.servers.filter((server) => importSelected[source.path + "::" + server.name]).length,
    0,
  );

  function closeDraft(): void {
    setDraft(null);
    setEditingName(null);
    setConfirmStdio(false);
    setTestResult(null);
    setTestFor(null);
  }

  function openNew(): void {
    setDraft(emptyDraft());
    setEditingName(null);
    setConfirmStdio(false);
    setTestResult(null);
    setTestFor(null);
  }

  function openEdit(server: McpServerView): void {
    setDraft(draftFrom(server));
    setEditingName(server.name);
    setConfirmStdio(false);
    setTestResult(null);
    setTestFor(null);
  }

  function patchDraft(patch: Partial<Draft>): void {
    setDraft((current) => (current ? { ...current, ...patch } : current));
  }

  async function submit(): Promise<void> {
    if (!draft) return;
    if (draft.transport === "stdio" && !confirmStdio) {
      setTestResult({ ok: false, tools: [], error: "请先勾选「会在本机执行该命令」" });
      return;
    }
    setBusy("save");
    try {
      const config = buildConfig(draft);
      const result = editingName
        ? await api.mcpUpdate(editingName, { ...config, confirm: true })
        : await api.mcpCreate({ ...config, confirm: true });
      setServers(result.servers);
      setNotice(
        editingName ? "已保存 " + editingName : "已添加，默认停用；确认无误后手动启用",
      );
      closeDraft();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function testDraft(): Promise<void> {
    if (!draft) return;
    if (draft.transport === "stdio" && !confirmStdio) {
      setTestResult({ ok: false, tools: [], error: "请先勾选「会在本机执行该命令」" });
      return;
    }
    setBusy("test");
    setTestResult(null);
    try {
      setTestResult(await api.mcpTest(buildConfig(draft)));
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function testServer(server: McpServerView): Promise<void> {
    setBusy("test:" + server.name);
    setTestFor(server.name);
    setTestResult(null);
    try {
      setTestResult(await api.mcpTest({ name: server.name }));
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function toggle(server: McpServerView, enabled: boolean): Promise<void> {
    setBusy("toggle:" + server.name);
    try {
      const result = await api.mcpSetEnabled(server.name, enabled);
      setServers(result.servers);
      setNotice((enabled ? "已启用 " : "已停用 ") + server.name);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function restart(server: McpServerView): Promise<void> {
    setBusy("restart:" + server.name);
    try {
      const result = await api.mcpRestart(server.name);
      setServers(result.servers);
      setNotice("已重启 " + server.name);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function remove(name: string): Promise<void> {
    setBusy("remove:" + name);
    try {
      const result = await api.mcpRemove(name);
      setServers(result.servers);
      setConfirmRemove(null);
      if (selectedName === name) setSelectedName(null);
      setNotice("已删除 " + name);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function reloadAll(): Promise<void> {
    setBusy("reload");
    try {
      const result = await api.mcpReloadAll();
      setServers(result.servers);
      setNotice("已全部重启");
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  /** 一键添加仓库自带的示例 server（now / calc / roll_dice），添加后直接启用 */
  async function addDemo(): Promise<void> {
    setBusy("demo");
    try {
      const result = await api.mcpAddDemo();
      setServers(result.servers);
      setNotice("已添加并启用示例 server demo（now / calc / roll_dice）");
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  /** 把 {{key}} 替换成用户输入；模板本身是数据，加新预置不用改代码 */
  function applyTemplate(value: unknown, values: Record<string, string>): unknown {
    if (typeof value === "string") {
      return value.replace(/\{\{(\w+)\}\}/g, (_match, key: string) => values[key] ?? "");
    }
    if (Array.isArray(value)) return value.map((item) => applyTemplate(item, values));
    if (value && typeof value === "object") {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([key, item]) => [
          key,
          applyTemplate(item, values),
        ]),
      );
    }
    return value;
  }

  async function openCatalog(): Promise<void> {
    setCatalogOpen(true);
    setPreset(null);
    setPresetError(null);
    if (catalog.length > 0 || catalogLoading) return;
    setCatalogLoading(true);
    try {
      const result = await api.mcpCatalog();
      setCatalog(result.presets);
    } catch (error) {
      fail(error);
    } finally {
      setCatalogLoading(false);
    }
  }

  function choosePreset(entry: McpCatalogEntry): void {
    setPreset(entry);
    setPresetValues({});
    setPresetConfirm(false);
    setPresetError(null);
  }

  async function submitPreset(): Promise<void> {
    if (!preset) return;
    const missing = preset.fields.filter(
      (field) => field.required && !(presetValues[field.key] ?? "").trim(),
    );
    if (missing.length > 0) {
      setPresetError("请填写：" + missing.map((field) => field.label).join("、"));
      return;
    }
    if (preset.transport === "stdio" && !presetConfirm) {
      setPresetError("请先勾选「会在本机执行该命令」");
      return;
    }
    setBusy("preset");
    setPresetError(null);
    try {
      const config = applyTemplate(preset.config, presetValues) as Record<string, unknown>;
      await api.mcpCreate({ ...config, name: preset.name, confirm: true });
      const enabled = await api.mcpSetEnabled(preset.name, true);
      setServers(enabled.servers);
      setNotice("已按预设添加并启用 " + preset.name);
      setCatalogOpen(false);
      setPreset(null);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function openImport(): Promise<void> {
    setImportOpen(true);
    setImportLoading(true);
    setImportConfirm(false);
    setImportSelected({});
    try {
      const result = await api.mcpImportPreview();
      setImportSources(result.sources);
      const selected: Record<string, boolean> = {};
      for (const source of result.sources) {
        for (const server of source.servers) {
          selected[source.path + "::" + server.name] = true;
        }
      }
      setImportSelected(selected);
    } catch (error) {
      fail(error);
    } finally {
      setImportLoading(false);
    }
  }

  async function submitImport(): Promise<void> {
    const groups = new Map<string, string[]>();
    for (const source of importSources) {
      const names = source.servers
        .filter((server) => importSelected[source.path + "::" + server.name])
        .map((server) => server.name);
      if (names.length > 0) groups.set(source.path, names);
    }
    if (groups.size === 0 || !importConfirm) return;
    setBusy("import");
    try {
      let latest = servers;
      const imported: string[] = [];
      for (const [path, names] of groups) {
        const result = await api.mcpImport({ path, names, confirm: true });
        latest = result.servers;
        imported.push(...result.imported);
      }
      setServers(latest);
      setNotice(
        imported.length > 0
          ? "已导入并启用 " + imported.length + " 个 server：" + imported.join(", ")
          : "没有可导入的 server",
      );
      setImportOpen(false);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  function quickConfig(): Record<string, unknown> {
    return addTransport === "stdio"
      ? {
          name: addName.trim(),
          transport: "stdio",
          command: addCommand.trim(),
          confirm: true,
        }
      : { name: addName.trim(), transport: "http", url: addUrl.trim(), confirm: true };
  }

  async function quickTest(): Promise<void> {
    if (addTransport === "stdio" && !addConfirm) {
      setAddResult({ ok: false, tools: [], error: "请先勾选「会在本机执行该命令」" });
      return;
    }
    setBusy("quick-test");
    setAddResult(null);
    try {
      setAddResult(await api.mcpTest(quickConfig()));
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function quickAdd(): Promise<void> {
    if (addTransport === "stdio" && !addConfirm) {
      setAddResult({ ok: false, tools: [], error: "请先勾选「会在本机执行该命令」" });
      return;
    }
    setBusy("quick-add");
    try {
      const result = await api.mcpCreate(quickConfig());
      setServers(result.servers);
      setNotice("已添加 " + addName.trim() + "，默认停用；确认无误后手动启用");
      setAddName("");
      setAddCommand("");
      setAddUrl("");
      setAddConfirm(false);
      setAddResult(null);
      setAddOpen(false);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="fixed inset-0 z-40 flex flex-col bg-[var(--bg)]" data-testid="mcp-page">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-black/[0.06] px-4 sm:px-6">
        <TerminalIcon size={17} />
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-medium leading-5">MCP</div>
          <div className="truncate text-[11px] text-zinc-500">
            {loading
              ? "正在加载…"
              : `${servers.length} 个 server · ${connected} 个已连接 · 工具名 mcp.<server>.<tool>`}
          </div>
        </div>
        <button
          type="button"
          onClick={() => void reloadAll()}
          disabled={busy !== null}
          className="h-8 rounded-lg bg-black/[0.05] px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.09] disabled:opacity-40"
        >
          {busy === "reload" ? "重启中…" : "全部重启"}
        </button>
        <button
          type="button"
          onClick={() => void load()}
          disabled={busy !== null}
          className="h-8 rounded-lg bg-black/[0.05] px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.09] disabled:opacity-40"
        >
          刷新
        </button>
        <button
          type="button"
          onClick={onClose}
          aria-label="关闭 MCP"
          className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-900"
        >
          <XIcon size={16} />
        </button>
      </header>

      {notice ? (
        <div className="flex shrink-0 items-center gap-3 border-b border-black/[0.06] bg-emerald-500/10 px-4 py-2 text-[12px] text-emerald-800 sm:px-6">
          <CheckIcon size={13} />
          <span className="min-w-0 flex-1">{notice}</span>
          <button type="button" onClick={() => setNotice(null)} className="text-emerald-700">
            关闭
          </button>
        </div>
      ) : null}

      <div className="min-h-0 flex-1 overflow-y-auto thin-scroll">
        <div className="mx-auto w-full max-w-[1100px] space-y-4 px-4 py-4 sm:px-6">
          <section className="rounded-2xl bg-black/[0.03] p-3.5 ring-1 ring-black/[0.06]">
            <div className="flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-zinc-900">添加 MCP server</div>
                <div className="mt-0.5 text-[11px] text-zinc-500">
                  stdio 命令或 HTTP endpoint；添加后默认停用，确认无误再启用
                </div>
              </div>
              <button
                type="button"
                onClick={() => void openCatalog()}
                disabled={busy !== null}
                className="h-8 shrink-0 rounded-lg bg-white px-3 text-[12px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-black/[0.03] disabled:opacity-40"
              >
                预设
              </button>
              <button
                type="button"
                onClick={() => void openImport()}
                disabled={busy !== null}
                className="h-8 shrink-0 rounded-lg bg-white px-3 text-[12px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-black/[0.03] disabled:opacity-40"
              >
                导入
              </button>
              <button
                type="button"
                onClick={() => void addDemo()}
                disabled={busy !== null}
                className="h-8 shrink-0 rounded-lg bg-white px-3 text-[12px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-black/[0.03] disabled:opacity-40"
              >
                {busy === "demo" ? "添加中…" : "添加示例"}
              </button>
              <button
                type="button"
                onClick={() => setAddOpen((open) => !open)}
                className="h-8 shrink-0 rounded-lg bg-white px-3 text-[12px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-black/[0.03]"
              >
                {addOpen ? "收起" : "展开"}
              </button>
            </div>
            {addOpen ? (
              <div className="mt-3 space-y-2">
                <div className="flex gap-2">
                  {(["stdio", "http"] as const).map((transport) => (
                    <button
                      key={transport}
                      type="button"
                      onClick={() => setAddTransport(transport)}
                      className={
                        "h-8 flex-1 rounded-lg text-[12px] transition " +
                        (addTransport === transport
                          ? "bg-zinc-900 font-medium text-white"
                          : "bg-white text-zinc-600 ring-1 ring-black/[0.08] hover:bg-black/[0.03]")
                      }
                    >
                      {transport === "stdio" ? "stdio（本地进程）" : "http（远程）"}
                    </button>
                  ))}
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <input
                    value={addName}
                    onChange={(event) => setAddName(event.target.value)}
                    placeholder="名称，例如 filesystem"
                    spellCheck={false}
                    className="h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                  />
                  {addTransport === "stdio" ? (
                    <input
                      value={addCommand}
                      onChange={(event) => setAddCommand(event.target.value)}
                      placeholder="命令，例如 npx"
                      spellCheck={false}
                      className="h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                    />
                  ) : (
                    <input
                      value={addUrl}
                      onChange={(event) => setAddUrl(event.target.value)}
                      placeholder="https://example.com/mcp"
                      spellCheck={false}
                      className="h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                    />
                  )}
                </div>
                {addTransport === "stdio" ? (
                  <label className="flex items-start gap-2 rounded-xl bg-amber-400/10 p-2.5 text-[11px] leading-5 text-amber-800">
                    <input
                      type="checkbox"
                      checked={addConfirm}
                      onChange={(event) => setAddConfirm(event.target.checked)}
                      className="mt-0.5"
                    />
                    <span>我理解该命令会在本机执行，并确认来源可信。</span>
                  </label>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void quickTest()}
                    disabled={!addName.trim() || busy !== null}
                    className="h-8 rounded-lg bg-white px-3 text-[12px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-black/[0.03] disabled:opacity-40"
                  >
                    {busy === "quick-test" ? "测试中…" : "测试连接"}
                  </button>
                  <button
                    type="button"
                    onClick={() => void quickAdd()}
                    disabled={!addName.trim() || busy !== null}
                    className="flex h-8 items-center gap-1 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                  >
                    <PlusIcon size={12} />
                    添加
                  </button>
                  <button
                    type="button"
                    onClick={openNew}
                    className="h-8 rounded-lg px-2 text-[12px] text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800"
                  >
                    完整配置（args / env / 工具过滤）
                  </button>
                </div>
                {addResult ? (
                  <div
                    className={
                      "rounded-xl px-3 py-2 text-[11px] " +
                      (addResult.ok
                        ? "bg-emerald-500/10 text-emerald-800"
                        : "bg-rose-500/10 text-rose-700")
                    }
                  >
                    {addResult.ok
                      ? `连接成功，发现 ${addResult.tools.length} 个工具`
                      : `连接失败：${addResult.error ?? "未知错误"}`}
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>

          <section className="rounded-2xl bg-black/[0.03] p-3.5 ring-1 ring-black/[0.06]">
            <div className="flex items-center gap-2">
              <FolderIcon size={14} className="text-zinc-500" />
              <div className="text-[13px] font-medium text-zinc-900">配置来源</div>
              <span className="text-[11px] text-zinc-500">同名时页面覆盖</span>
            </div>
            <div className="mt-2.5 space-y-1.5">
              <div className="flex items-center gap-2 rounded-lg bg-white px-2.5 py-1.5 text-[11px] text-zinc-600 ring-1 ring-black/[0.06]">
                <span className="min-w-0 flex-1 truncate font-mono">
                  ~/.hl/config.yaml · mcp.servers
                </span>
                <span className="shrink-0">{configCount} 个 · 只读</span>
              </div>
              <div className="flex items-center gap-2 rounded-lg bg-white px-2.5 py-1.5 text-[11px] text-zinc-600 ring-1 ring-black/[0.06]">
                <span className="min-w-0 flex-1 truncate font-mono">~/.hl/web/mcp.d/*.json</span>
                <span className="shrink-0">{dirCount} 个 · 只读</span>
              </div>
              <div className="flex items-center gap-2 rounded-lg bg-white px-2.5 py-1.5 text-[11px] text-zinc-600 ring-1 ring-black/[0.06]">
                <span className="min-w-0 flex-1 truncate font-mono">~/.hl/web/mcp.json</span>
                <span className="shrink-0">{webCount} 个 · 页面</span>
              </div>
            </div>
            <div className="mt-2 text-[11px] text-zinc-500">
              优先级：config.yaml &lt; mcp.d 目录 &lt; 页面。目录与配置条目只读、可停用；删除页面覆盖后下层条目恢复但保持停用。
            </div>
          </section>

          <div className="flex flex-wrap items-center gap-2">
            <label className="flex h-9 min-w-[200px] flex-1 items-center gap-2 rounded-lg border border-black/[0.08] bg-white px-2.5">
              <SearchIcon size={13} className="text-zinc-400" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索名称、命令、URL 或工具"
                spellCheck={false}
                className="min-w-0 flex-1 bg-transparent text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:outline-none"
              />
            </label>
            {(
              [
                { key: "all", label: "全部" },
                { key: "config", label: "配置文件" },
                { key: "dir", label: "目录" },
                { key: "web", label: "页面" },
              ] as const
            ).map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => setSourceFilter(item.key)}
                className={
                  "h-8 rounded-lg px-3 text-[12px] transition " +
                  (sourceFilter === item.key
                    ? "bg-zinc-900 font-medium text-white"
                    : "bg-black/[0.05] text-zinc-600 hover:bg-black/[0.09]")
                }
              >
                {item.label}
              </button>
            ))}
          </div>

          {loading && servers.length === 0 ? (
            <p className="py-12 text-center text-[12px] text-zinc-500">正在加载 MCP server…</p>
          ) : null}

          {!loading && servers.length === 0 ? (
            <div className="rounded-2xl bg-black/[0.03] px-4 py-10 text-center">
              <SparkleIcon size={20} className="mx-auto text-zinc-400" />
              <p className="mt-2 text-[13px] text-zinc-700">还没有 MCP server</p>
              <p className="mt-1 text-[11px] text-zinc-500">
                添加一个 stdio 命令或 HTTP endpoint；也可以继续使用 config.yaml 的 mcp.servers。
              </p>
              <button
                type="button"
                onClick={() => setAddOpen(true)}
                className="mt-3 h-8 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700"
              >
                添加第一个 server
              </button>
            </div>
          ) : null}

          <div className="grid gap-2 sm:grid-cols-2">
            {filtered.map((server) => {
              const state = STATE_META[server.state] ?? STATE_META.disabled!;
              const source = SOURCE_META[server.source] ?? SOURCE_META.web!;
              return (
                <div
                  key={server.name}
                  role="button"
                  tabIndex={0}
                  onClick={() => setSelectedName(server.name)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" || event.key === " ") {
                      event.preventDefault();
                      setSelectedName(server.name);
                    }
                  }}
                  className="flex min-h-[96px] cursor-pointer flex-col gap-1.5 rounded-xl bg-white p-3 text-left ring-1 ring-black/[0.07] transition hover:ring-black/[0.16]"
                >
                  <div className="flex items-center gap-2">
                    <span className={"h-1.5 w-1.5 shrink-0 rounded-full " + state.dot} />
                    <span className="min-w-0 shrink-0 truncate text-[13px] font-medium text-zinc-900">
                      {server.name}
                    </span>
                    <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-zinc-500">
                      {server.transport}
                    </span>
                    <span className={"shrink-0 rounded-full px-1.5 py-0.5 text-[10px] " + source.chip}>
                      {source.label}
                    </span>
                    {server.overridden ? (
                      <span className="shrink-0 rounded-full bg-amber-400/20 px-1.5 py-0.5 text-[10px] text-amber-800">
                        已覆盖
                      </span>
                    ) : null}
                    <span
                      className={
                        "ml-auto shrink-0 rounded-full px-1.5 py-0.5 text-[10px] " + state.chip
                      }
                    >
                      {state.label}
                    </span>
                    <div onClick={(event) => event.stopPropagation()}>
                      <Switch
                        checked={server.enabled}
                        disabled={busy !== null}
                        label={"启用 " + server.name}
                        onChange={(next) => void toggle(server, next)}
                      />
                    </div>
                  </div>

                  {server.lastError ? (
                    <div
                      className="line-clamp-2 text-[11px] leading-4 text-rose-600"
                      title={server.lastError}
                    >
                      {server.lastError}
                    </div>
                  ) : (
                    <div className="line-clamp-2 font-mono text-[10px] leading-4 text-zinc-400">
                      {commandLine(server)}
                    </div>
                  )}

                  <div className="mt-auto flex items-center gap-2 text-[10px] text-zinc-400">
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        setSelectedName(server.name);
                      }}
                      className="rounded-full bg-black/[0.05] px-1.5 py-0.5 text-[10px] text-zinc-600 transition hover:bg-black/[0.09]"
                    >
                      工具 {server.toolCount}
                    </button>
                    <span>{server.enabledBots} Bot</span>
                    <span className="ml-auto">{formatTime(server.lastRefreshAt)}</span>
                  </div>
                </div>
              );
            })}
          </div>

          {!loading && servers.length > 0 && filtered.length === 0 ? (
            <p className="rounded-xl bg-black/[0.03] px-3 py-8 text-center text-[12px] text-zinc-500">
              没有匹配的 server
            </p>
          ) : null}
        </div>
      </div>

      {selected ? (
        <div className="fixed inset-0 z-50 flex justify-end bg-black/25">
          <button
            type="button"
            aria-label="关闭 server 详情"
            onClick={() => setSelectedName(null)}
            className="min-w-0 flex-1"
          />
          <aside className="flex h-full w-full max-w-[620px] flex-col bg-white shadow-2xl">
            <header className="flex items-start gap-3 border-b border-black/[0.06] px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="truncate text-[15px] font-medium text-zinc-900">
                    {selected.name}
                  </span>
                  <span className="rounded-full bg-black/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-zinc-500">
                    {selected.transport}
                  </span>
                  <span
                    className={
                      "rounded-full px-1.5 py-0.5 text-[10px] " +
                      (SOURCE_META[selected.source] ?? SOURCE_META.web!).chip
                    }
                  >
                    {(SOURCE_META[selected.source] ?? SOURCE_META.web!).label}
                  </span>
                  {selected.overridden ? (
                    <span className="rounded-full bg-amber-400/20 px-1.5 py-0.5 text-[10px] text-amber-800">
                      已覆盖
                    </span>
                  ) : null}
                  <span
                    className={
                      "rounded-full px-1.5 py-0.5 text-[10px] " +
                      (STATE_META[selected.state] ?? STATE_META.disabled!).chip
                    }
                  >
                    {(STATE_META[selected.state] ?? STATE_META.disabled!).label}
                  </span>
                </div>
                <div className="mt-1 truncate font-mono text-[11px] text-zinc-500" title={commandLine(selected)}>
                  {commandLine(selected)}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelectedName(null)}
                aria-label="关闭"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-900"
              >
                <XIcon size={15} />
              </button>
            </header>

            <div className="flex flex-wrap items-center gap-2 border-b border-black/[0.06] px-4 py-2">
              <Switch
                checked={selected.enabled}
                disabled={busy !== null}
                label={"启用 " + selected.name}
                onChange={(next) => void toggle(selected, next)}
              />
              <span className="text-[11px] text-zinc-600">
                {selected.enabled ? "已启用" : "已停用"}
              </span>
              {selected.source === "web" ? (
                <button
                  type="button"
                  onClick={() => openEdit(selected)}
                  className="h-7 rounded-lg bg-black/[0.05] px-2.5 text-[11px] text-zinc-700 transition hover:bg-black/[0.09]"
                >
                  编辑
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => void testServer(selected)}
                disabled={busy !== null}
                className="h-7 rounded-lg bg-black/[0.05] px-2.5 text-[11px] text-zinc-700 transition hover:bg-black/[0.09] disabled:opacity-40"
              >
                {busy === "test:" + selected.name ? "测试中…" : "测试连接"}
              </button>
              <button
                type="button"
                onClick={() => void restart(selected)}
                disabled={busy !== null || !selected.enabled}
                className="h-7 rounded-lg bg-black/[0.05] px-2.5 text-[11px] text-zinc-700 transition hover:bg-black/[0.09] disabled:opacity-40"
              >
                重启
              </button>
              {selected.source === "web" ? (
                <button
                  type="button"
                  onClick={() => setConfirmRemove(selected.name)}
                  className="ml-auto flex h-7 items-center gap-1 rounded-lg px-2 text-[11px] text-rose-600 transition hover:bg-rose-500/10"
                >
                  <TrashIcon size={12} />
                  删除
                </button>
              ) : null}
            </div>

            {confirmRemove === selected.name ? (
              <div className="flex items-center gap-3 border-b border-rose-500/20 bg-rose-500/10 px-4 py-2 text-[11px] text-rose-700">
                <span className="min-w-0 flex-1">
                  删除页面配置；若 config.yaml 有同名条目，会恢复但保持停用。
                </span>
                <button
                  type="button"
                  onClick={() => void remove(selected.name)}
                  disabled={busy !== null}
                  className="shrink-0 rounded-lg bg-rose-600 px-2.5 py-1 text-[11px] font-medium text-white disabled:opacity-40"
                >
                  确认删除
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmRemove(null)}
                  className="shrink-0 text-rose-700"
                >
                  取消
                </button>
              </div>
            ) : null}

            {testFor === selected.name && testResult ? (
              <div
                className={
                  "border-b px-4 py-2 text-[11px] " +
                  (testResult.ok
                    ? "border-emerald-500/20 bg-emerald-500/10 text-emerald-800"
                    : "border-rose-500/20 bg-rose-500/10 text-rose-700")
                }
              >
                {testResult.ok
                  ? `连接成功，发现 ${testResult.tools.length} 个工具`
                  : `连接失败：${testResult.error ?? "未知错误"}`}
              </div>
            ) : null}

            <div className="min-h-0 flex-1 overflow-y-auto thin-scroll p-4">
              {selected.lastError ? (
                <div className="mb-3 rounded-xl bg-rose-500/10 px-3 py-2 text-[11px] text-rose-700">
                  {selected.lastError}
                </div>
              ) : null}

              <section className="space-y-2">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  配置
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <Meta label="命令 / URL" value={commandLine(selected)} />
                  <Meta label="工作目录" value={selected.cwd} />
                  <Meta
                    label="超时"
                    value={selected.timeoutMs ? selected.timeoutMs + " ms" : undefined}
                  />
                  <Meta label="启用 Bot" value={String(selected.enabledBots)} />
                  <Meta label="最后连接" value={formatTime(selected.lastConnectedAt)} />
                  <Meta label="最后刷新" value={formatTime(selected.lastRefreshAt)} />
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  <Meta
                    label="环境变量"
                    value={
                      selected.envKeys.length > 0
                        ? selected.envKeys.join(", ") + "（值已隐藏）"
                        : undefined
                    }
                  />
                  <Meta
                    label="请求头"
                    value={
                      selected.headerKeys.length > 0
                        ? selected.headerKeys.join(", ") + "（值已隐藏）"
                        : undefined
                    }
                  />
                  <Meta
                    label="允许工具"
                    value={selected.allowTools?.length ? selected.allowTools.join(", ") : undefined}
                  />
                  <Meta
                    label="禁止工具"
                    value={selected.denyTools?.length ? selected.denyTools.join(", ") : undefined}
                  />
                  <Meta
                    label="destructive"
                    value={selected.allowDestructive === false ? "已禁止" : "允许"}
                  />
                  <Meta label="私网" value={selected.allowPrivate ? "允许 RFC1918" : "仅公网 / 回环"} />
                </div>
              </section>

              <section className="mt-4 space-y-2">
                <div className="flex items-center justify-between">
                  <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                    工具
                  </div>
                  <span className="text-[10px] text-zinc-400">{selected.toolCount} 个</span>
                </div>
                <ToolRows tools={selected.tools} />
              </section>
            </div>
          </aside>
        </div>
      ) : null}

      {draft ? (
        <div className="fixed inset-0 z-[60] flex justify-end bg-black/25">
          <button
            type="button"
            aria-label="关闭编辑"
            onClick={closeDraft}
            className="min-w-0 flex-1"
          />
          <aside className="flex h-full w-full max-w-[580px] flex-col bg-white shadow-2xl">
            <header className="flex items-start gap-3 border-b border-black/[0.06] px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="text-[15px] font-medium text-zinc-900">
                  {editingName ? "编辑 " + editingName : "添加 MCP server"}
                </div>
                <div className="mt-0.5 text-[11px] text-zinc-500">
                  stdio 在本机执行命令；HTTP 走 Streamable HTTP
                </div>
              </div>
              <button
                type="button"
                onClick={closeDraft}
                aria-label="关闭"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-900"
              >
                <XIcon size={15} />
              </button>
            </header>

            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto thin-scroll p-4">
              <label className="block">
                <span className="text-[12px] text-zinc-600">名称</span>
                <input
                  value={draft.name}
                  onChange={(event) => patchDraft({ name: event.target.value })}
                  placeholder="filesystem"
                  spellCheck={false}
                  disabled={Boolean(editingName)}
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none disabled:bg-black/[0.03] disabled:text-zinc-500"
                />
              </label>

              <div className="flex gap-2">
                {(["stdio", "http"] as const).map((transport) => (
                  <button
                    key={transport}
                    type="button"
                    onClick={() => patchDraft({ transport })}
                    className={
                      "h-8 flex-1 rounded-lg text-[12px] transition " +
                      (draft.transport === transport
                        ? "bg-zinc-900 font-medium text-white"
                        : "bg-black/[0.05] text-zinc-600 hover:bg-black/[0.09]")
                    }
                  >
                    {transport === "stdio" ? "stdio（本地进程）" : "http（远程）"}
                  </button>
                ))}
              </div>

              {draft.transport === "stdio" ? (
                <>
                  <label className="block">
                    <span className="text-[12px] text-zinc-600">命令</span>
                    <input
                      value={draft.command}
                      onChange={(event) => patchDraft({ command: event.target.value })}
                      placeholder="npx"
                      spellCheck={false}
                      className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[12px] text-zinc-600">参数（每行一个）</span>
                    <textarea
                      value={draft.args}
                      onChange={(event) => patchDraft({ args: event.target.value })}
                      placeholder={"-y\n@modelcontextprotocol/server-filesystem\n/path"}
                      spellCheck={false}
                      rows={3}
                      className="mt-1 w-full resize-y rounded-lg border border-black/[0.08] bg-white px-3 py-2 font-mono text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[12px] text-zinc-600">环境变量（KEY=VALUE，每行一个）</span>
                    <textarea
                      value={draft.env}
                      onChange={(event) => patchDraft({ env: event.target.value })}
                      placeholder={editingName ? "留空保留已保存的值" : "API_KEY=..."}
                      spellCheck={false}
                      rows={2}
                      className="mt-1 w-full resize-y rounded-lg border border-black/[0.08] bg-white px-3 py-2 font-mono text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[12px] text-zinc-600">工作目录（可选，绝对路径）</span>
                    <input
                      value={draft.cwd}
                      onChange={(event) => patchDraft({ cwd: event.target.value })}
                      placeholder="/absolute/path"
                      spellCheck={false}
                      className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                    />
                  </label>
                </>
              ) : (
                <>
                  <label className="block">
                    <span className="text-[12px] text-zinc-600">URL</span>
                    <input
                      value={draft.url}
                      onChange={(event) => patchDraft({ url: event.target.value })}
                      placeholder="https://example.com/mcp"
                      spellCheck={false}
                      className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                    />
                  </label>
                  <label className="block">
                    <span className="text-[12px] text-zinc-600">请求头（Key: Value，每行一个）</span>
                    <textarea
                      value={draft.headers}
                      onChange={(event) => patchDraft({ headers: event.target.value })}
                      placeholder={editingName ? "留空保留已保存的值" : "Authorization: Bearer ..."}
                      spellCheck={false}
                      rows={2}
                      className="mt-1 w-full resize-y rounded-lg border border-black/[0.08] bg-white px-3 py-2 font-mono text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                    />
                  </label>
                </>
              )}

              <label className="block">
                <span className="text-[12px] text-zinc-600">超时（毫秒）</span>
                <input
                  value={draft.timeoutMs}
                  onChange={(event) => patchDraft({ timeoutMs: event.target.value })}
                  inputMode="numeric"
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
              </label>

              <div className="grid gap-2 sm:grid-cols-2">
                <label className="block">
                  <span className="text-[12px] text-zinc-600">允许工具（逗号分隔）</span>
                  <input
                    value={draft.allowTools}
                    onChange={(event) => patchDraft({ allowTools: event.target.value })}
                    placeholder="留空表示全部"
                    spellCheck={false}
                    className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                  />
                </label>
                <label className="block">
                  <span className="text-[12px] text-zinc-600">禁止工具（逗号分隔）</span>
                  <input
                    value={draft.denyTools}
                    onChange={(event) => patchDraft({ denyTools: event.target.value })}
                    placeholder="留空表示不禁止"
                    spellCheck={false}
                    className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                  />
                </label>
              </div>

              <div className="space-y-2 rounded-xl bg-black/[0.03] p-3">
                <div className="flex items-center gap-3">
                  <Switch
                    checked={draft.allowDestructive}
                    label="允许 destructive 工具"
                    onChange={(next) => patchDraft({ allowDestructive: next })}
                  />
                  <span className="text-[12px] text-zinc-700">允许 destructive 工具</span>
                </div>
                <div className="flex items-center gap-3">
                  <Switch
                    checked={draft.allowPrivate}
                    label="允许 RFC1918 私网"
                    onChange={(next) => patchDraft({ allowPrivate: next })}
                  />
                  <span className="text-[12px] text-zinc-700">
                    允许 RFC1918 私网（loopback 始终允许；metadata 始终拒绝）
                  </span>
                </div>
              </div>

              {draft.transport === "stdio" ? (
                <label className="flex items-start gap-2 rounded-xl bg-amber-400/10 p-3 text-[11px] leading-5 text-amber-800">
                  <input
                    type="checkbox"
                    checked={confirmStdio}
                    onChange={(event) => setConfirmStdio(event.target.checked)}
                    className="mt-0.5"
                  />
                  <span>我理解该命令会在本机执行，并确认来源可信。</span>
                </label>
              ) : null}

              {testResult ? (
                <div
                  className={
                    "rounded-xl px-3 py-2 text-[11px] " +
                    (testResult.ok
                      ? "bg-emerald-500/10 text-emerald-800"
                      : "bg-rose-500/10 text-rose-700")
                  }
                >
                  {testResult.ok ? (
                    <>
                      <div>连接成功，发现 {testResult.tools.length} 个工具：</div>
                      <div className="mt-1 space-y-0.5">
                        {testResult.tools.slice(0, 12).map((tool) => (
                          <div key={tool.name} className="truncate font-mono">
                            {tool.name}
                          </div>
                        ))}
                      </div>
                    </>
                  ) : (
                    <>连接失败：{testResult.error ?? "未知错误"}</>
                  )}
                </div>
              ) : null}
            </div>

            <footer className="flex items-center justify-end gap-2 border-t border-black/[0.06] px-4 py-2.5">
              <button
                type="button"
                onClick={() => void testDraft()}
                disabled={busy !== null || !draft.name.trim()}
                className="h-8 rounded-lg bg-black/[0.05] px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.09] disabled:opacity-40"
              >
                {busy === "test" ? "测试中…" : "测试连接"}
              </button>
              <button
                type="button"
                onClick={closeDraft}
                className="h-8 rounded-lg px-3 text-[12px] text-zinc-600 hover:bg-black/[0.05]"
              >
                取消
              </button>
              <button
                type="button"
                onClick={() => void submit()}
                disabled={busy !== null || !draft.name.trim()}
                className="h-8 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {busy === "save" ? "保存中…" : editingName ? "保存" : "添加"}
              </button>
            </footer>
          </aside>
        </div>
      ) : null}

      {catalogOpen ? (
        <div className="fixed inset-0 z-[70] flex justify-end bg-black/25">
          <button
            type="button"
            aria-label="关闭预设"
            onClick={() => setCatalogOpen(false)}
            className="min-w-0 flex-1"
          />
          <aside className="flex h-full w-full max-w-[560px] flex-col bg-white shadow-xl">
            <header className="flex shrink-0 items-start gap-3 border-b border-black/[0.06] px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-medium text-zinc-900">预设</div>
                <div className="mt-0.5 text-[11px] text-zinc-500">
                  填参数即可添加并启用；来自内置目录与 ~/.hl/web/mcp-catalog.json
                </div>
              </div>
              <button
                type="button"
                aria-label="关闭"
                onClick={() => setCatalogOpen(false)}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.05]"
              >
                <XIcon size={16} />
              </button>
            </header>
            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto thin-scroll px-4 py-3">
              {catalogLoading ? (
                <p className="py-8 text-center text-[12px] text-zinc-500">正在加载预设…</p>
              ) : null}
              {!catalogLoading && catalog.length === 0 ? (
                <p className="py-8 text-center text-[12px] text-zinc-500">
                  暂无预设；可把自定义条目写进 ~/.hl/web/mcp-catalog.json。
                </p>
              ) : null}
              {catalog.map((entry) => {
                const active = preset?.id === entry.id;
                return (
                  <div
                    key={entry.id}
                    className={
                      "rounded-xl p-3 ring-1 transition " +
                      (active ? "bg-white ring-black/[0.18]" : "bg-black/[0.03] ring-black/[0.06]")
                    }
                  >
                    <button
                      type="button"
                      onClick={() => choosePreset(entry)}
                      className="block w-full text-left"
                    >
                      <div className="flex items-center gap-2">
                        <span className="min-w-0 truncate text-[13px] font-medium text-zinc-900">
                          {entry.title}
                        </span>
                        <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-zinc-500">
                          {entry.transport}
                        </span>
                        <span className="ml-auto shrink-0 font-mono text-[10px] text-zinc-400">
                          {entry.name}
                        </span>
                      </div>
                      <div className="mt-0.5 text-[11px] text-zinc-500">{entry.description}</div>
                    </button>

                    {active ? (
                      <div className="mt-2.5 space-y-2 border-t border-black/[0.06] pt-2.5">
                        {entry.fields.map((field) => (
                          <label key={field.key} className="block">
                            <span className="text-[11px] text-zinc-600">
                              {field.label}
                              {field.required ? " *" : ""}
                            </span>
                            <input
                              value={presetValues[field.key] ?? ""}
                              onChange={(event) =>
                                setPresetValues((values) => ({
                                  ...values,
                                  [field.key]: event.target.value,
                                }))
                              }
                              placeholder={field.placeholder}
                              spellCheck={false}
                              className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 font-mono text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                            />
                          </label>
                        ))}
                        {entry.docs ? (
                          <a
                            href={entry.docs}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-block text-[11px] text-sky-700 underline"
                          >
                            查看文档
                          </a>
                        ) : null}
                        {entry.transport === "stdio" ? (
                          <label className="flex items-start gap-2 rounded-xl bg-amber-400/10 p-2.5 text-[11px] leading-5 text-amber-800">
                            <input
                              type="checkbox"
                              checked={presetConfirm}
                              onChange={(event) => setPresetConfirm(event.target.checked)}
                              className="mt-0.5"
                            />
                            <span>我理解该命令会在本机执行，并确认来源可信。</span>
                          </label>
                        ) : null}
                        {presetError ? (
                          <div className="rounded-xl bg-rose-500/10 px-3 py-2 text-[11px] text-rose-700">
                            {presetError}
                          </div>
                        ) : null}
                        <div className="flex justify-end gap-2">
                          <button
                            type="button"
                            onClick={() => setPreset(null)}
                            className="h-8 rounded-lg px-3 text-[12px] text-zinc-600 hover:bg-black/[0.05]"
                          >
                            取消
                          </button>
                          <button
                            type="button"
                            onClick={() => void submitPreset()}
                            disabled={busy !== null}
                            className="h-8 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                          >
                            {busy === "preset" ? "添加中…" : "添加并启用"}
                          </button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          </aside>
        </div>
      ) : null}

      {importOpen ? (
        <div className="fixed inset-0 z-[70] flex justify-end bg-black/25">
          <button
            type="button"
            aria-label="关闭导入"
            onClick={() => setImportOpen(false)}
            className="min-w-0 flex-1"
          />
          <aside className="flex h-full w-full max-w-[560px] flex-col bg-white shadow-xl">
            <header className="flex shrink-0 items-start gap-3 border-b border-black/[0.06] px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="text-[14px] font-medium text-zinc-900">导入已有配置</div>
                <div className="mt-0.5 text-[11px] text-zinc-500">
                  从 Claude Desktop / Cursor / CodeBuddy / Codex 配置读取，导入后启用
                </div>
              </div>
              <button
                type="button"
                aria-label="关闭"
                onClick={() => setImportOpen(false)}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.05]"
              >
                <XIcon size={16} />
              </button>
            </header>
            <div className="min-h-0 flex-1 space-y-3 overflow-y-auto thin-scroll px-4 py-3">
              {importLoading ? (
                <p className="py-8 text-center text-[12px] text-zinc-500">正在扫描…</p>
              ) : null}
              {!importLoading && importSources.length === 0 ? (
                <p className="rounded-xl bg-black/[0.03] px-3 py-6 text-center text-[12px] text-zinc-500">
                  没有发现可导入的配置。也可以把 JSON 丢进 ~/.hl/web/mcp.d/ 直接生效。
                </p>
              ) : null}
              {importSources.map((source) => (
                <section
                  key={source.path}
                  className="rounded-xl bg-black/[0.03] p-3 ring-1 ring-black/[0.06]"
                >
                  <div className="flex items-center gap-2">
                    <span className="min-w-0 truncate text-[12px] font-medium text-zinc-900">
                      {source.label}
                    </span>
                    <span className="ml-auto shrink-0 text-[10px] text-zinc-400">
                      {source.servers.length} 个
                    </span>
                  </div>
                  <div className="mt-0.5 truncate font-mono text-[10px] text-zinc-400">
                    {source.path}
                  </div>
                  {source.error ? (
                    <div className="mt-1 text-[11px] text-amber-700">{source.error}</div>
                  ) : null}
                  <div className="mt-2 space-y-1">
                    {source.servers.map((server) => {
                      const key = source.path + "::" + server.name;
                      return (
                        <label
                          key={key}
                          className="flex items-start gap-2 rounded-lg bg-white px-2 py-1.5 text-[11px] ring-1 ring-black/[0.05]"
                        >
                          <input
                            type="checkbox"
                            checked={importSelected[key] === true}
                            onChange={(event) =>
                              setImportSelected((current) => ({
                                ...current,
                                [key]: event.target.checked,
                              }))
                            }
                            className="mt-0.5"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="flex items-center gap-1.5">
                              <span className="truncate font-mono text-[12px] text-zinc-900">
                                {server.name}
                              </span>
                              <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 text-[10px] text-zinc-500">
                                {server.transport}
                              </span>
                              {server.exists ? (
                                <span className="shrink-0 rounded-full bg-amber-400/20 px-1.5 py-0.5 text-[10px] text-amber-800">
                                  已存在
                                </span>
                              ) : null}
                            </span>
                            <span className="mt-0.5 block truncate font-mono text-[10px] text-zinc-400">
                              {server.command ?? server.url ?? "—"}
                              {server.envKeys.length > 0
                                ? " · env: " + server.envKeys.join(",")
                                : ""}
                            </span>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>
            <footer className="shrink-0 space-y-2 border-t border-black/[0.06] px-4 py-2.5">
              <label className="flex items-start gap-2 text-[11px] leading-5 text-zinc-600">
                <input
                  type="checkbox"
                  checked={importConfirm}
                  onChange={(event) => setImportConfirm(event.target.checked)}
                  className="mt-0.5"
                />
                <span>我理解导入的 stdio server 会在本机执行命令，并确认来源可信。</span>
              </label>
              <div className="flex items-center justify-end gap-2">
                <span className="mr-auto text-[11px] text-zinc-500">已选 {importCount} 个</span>
                <button
                  type="button"
                  onClick={() => setImportOpen(false)}
                  className="h-8 rounded-lg px-3 text-[12px] text-zinc-600 hover:bg-black/[0.05]"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void submitImport()}
                  disabled={busy !== null || importCount === 0 || !importConfirm}
                  className="h-8 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {busy === "import" ? "导入中…" : "导入选中"}
                </button>
              </div>
            </footer>
          </aside>
        </div>
      ) : null}
    </div>
  );
}
