import { useCallback, useEffect, useState } from "react";
import type {
  BotSettingsView,
  CodeAgentProvider,
  CodeAgentProviderView,
  CodeAgentSettings,
} from "@hl/protocol";
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  MODEL_PROVIDER_PRESETS,
  type BotAvatarColor,
  type BotAvatarShape,
  type BotAvatarStyle,
  type ModelProvider,
} from "@hl/protocol";
import { api } from "../core/index.ts";
import { BotAvatar, defaultAvatar } from "./bot-avatar.tsx";
import { CheckIcon, FolderIcon } from "./icons.tsx";
import { DialogShell, Toggle } from "./dialog-shell.tsx";
import { CodeAgentConfigDialog, CodeAgentSessionDialog } from "./code-agent-panel.tsx";
import { AvatarPicker } from "./avatar-picker.tsx";

export type BotSettingsTab =
  | "general"
  | "tools"
  | "skills"
  | "connectors"
  | "mcp"
  | "codeAgent"
  | "soul";

function mcpServerOf(toolName: string): string {
  const rest = toolName.startsWith("mcp.") ? toolName.slice(4) : toolName;
  const index = rest.indexOf(".");
  return index >= 0 ? rest.slice(0, index) : rest;
}

/** Bot 专属设置（右键 Bot 卡片）：名字、工作目录、选用模型 */
export function BotSettingsDialog({
  botId,
  initialTab = "general",
  onClose,
  onSaved,
  onOpenMcp,
  onOpenConnectors,
}: {
  botId: string;
  initialTab?: BotSettingsTab;
  onClose: () => void;
  onSaved: () => void;
  onOpenMcp: () => void;
  onOpenConnectors: () => void;
}) {
  const [view, setView] = useState<BotSettingsView | null>(null);
  const [name, setName] = useState("");
  const [avatarShape, setAvatarShape] = useState<BotAvatarShape>(
    () => defaultAvatar(botId).shape,
  );
  const [avatarColor, setAvatarColor] = useState<BotAvatarColor>(
    () => defaultAvatar(botId).color,
  );
  const [avatarOpen, setAvatarOpen] = useState(false);
  const [group, setGroup] = useState("");
  const [groupOpen, setGroupOpen] = useState(false);
  const [workspace, setWorkspace] = useState("");
  const [soul, setSoul] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<BotSettingsTab>(initialTab);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toolQuery, setToolQuery] = useState("");
  const [stepsDraft, setStepsDraft] = useState("16");
  const [toolsDraft, setToolsDraft] = useState("32");
  const [providers, setProviders] = useState<CodeAgentProviderView[]>([]);
  const [installing, setInstalling] = useState<string | null>(null);
  const [providerBusy, setProviderBusy] = useState(false);
  const [configProvider, setConfigProvider] = useState<CodeAgentProviderView | null>(null);
  const [sessionProvider, setSessionProvider] = useState<CodeAgentProviderView | null>(null);

  const loadSettings = useCallback(() => {
    setLoadError(null);
    api
      .botSettings(botId)
      .then((loaded) => {
        setView(loaded);
        setName(loaded.name);
        const fallback = defaultAvatar(botId);
        setAvatarShape(loaded.avatar?.shape ?? fallback.shape);
        setAvatarColor(loaded.avatar?.color ?? fallback.color);
        setAvatarOpen(false);
        setGroup(loaded.group ?? "");
        setWorkspace(loaded.workspace);
        setSoul(loaded.soul);
      })
      .catch((caught) => {
        setLoadError(caught instanceof Error ? caught.message : String(caught));
      });
  }, [botId]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    if (!view) return;
    setStepsDraft(String(view.maxSteps));
    setToolsDraft(String(view.maxToolCalls));
  }, [view?.maxSteps, view?.maxToolCalls]);

  function commitLimit(field: "maxSteps" | "maxToolCalls", raw: string): void {
    const min = field === "maxSteps" ? 1 : 0;
    const max = field === "maxSteps" ? 50 : 200;
    const parsed = Number.parseInt(raw, 10);
    const value = Number.isFinite(parsed) ? Math.min(max, Math.max(min, parsed)) : min;
    if (!view) return;
    if (value === view[field]) {
      if (field === "maxSteps") setStepsDraft(String(view.maxSteps));
      else setToolsDraft(String(view.maxToolCalls));
      return;
    }
    void patch({ [field]: value });
  }

  function insertSoulBlock(key: "role" | "voice" | "principle" | "boundary"): void {
    setSoul((prev) => (prev.trimEnd() ? prev.trimEnd() + "\n\n" : "") + SOUL_BLOCKS[key] + "\n");
  }

  function setAllTools(enabled: boolean): void {
    if (!view) return;
    // MCP 工具由 server / MCP Tab 单独控制，这里只处理内置与协作工具
    const names = view.availableTools
      .map((tool) => tool.name)
      .filter((name) => !name.startsWith("mcp."));
    void patch({ enabledTools: enabled ? names : [] });
  }

  function toggleTool(name: string, enabled: boolean): void {
    if (!view) return;
    const current = view.enabledTools ?? view.availableTools.map((tool) => tool.name);
    const next = enabled
      ? Array.from(new Set([...current, name]))
      : current.filter((entry) => entry !== name);
    void patch({ enabledTools: next });
  }

  function toggleSkill(name: string, enabled: boolean): void {
    if (!view) return;
    const current = view.enabledSkills ?? view.availableSkills.map((skill) => skill.name);
    const next = enabled
      ? Array.from(new Set([...current, name]))
      : current.filter((entry) => entry !== name);
    void patch({ enabledSkills: next });
  }

  function toggleMcpServer(name: string, enabled: boolean): void {
    if (!view) return;
    const current =
      view.enabledMcpServers ?? view.availableMcpServers.map((server) => server.name);
    const next = enabled
      ? Array.from(new Set([...current, name]))
      : current.filter((entry) => entry !== name);
    void patch({ enabledMcpServers: next });
  }

  function toggleConnector(id: string, enabled: boolean): void {
    if (!view) return;
    const current = view.enabledConnectors ?? view.availableConnectors.map((item) => item.id);
    const next = enabled
      ? Array.from(new Set([...current, id]))
      : current.filter((entry) => entry !== id);
    void patch({ enabledConnectors: next });
  }

  function toggleMcpTool(name: string, enabled: boolean): void {
    if (!view) return;
    const current = view.enabledMcpTools ?? [];
    const next = enabled
      ? Array.from(new Set([...current, name]))
      : current.filter((entry) => entry !== name);
    void patch({ enabledMcpTools: next });
  }

  async function patch(input: {
    name?: string;
    avatar?: BotAvatarStyle | null;
    group?: string;
    workspace?: string;
    model?: string;
    soul?: string;
    maxSteps?: number;
    maxToolCalls?: number;
    enabledTools?: string[];
    enabledSkills?: string[];
    enabledConnectors?: string[];
    enabledMcpServers?: string[];
    enabledMcpTools?: string[];
    reasoningEffort?: BotSettingsView["reasoningEffort"];
    codeAgent?: CodeAgentSettings | null;
  }): Promise<void> {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updateBotSettings(botId, input);
      setView(updated);
      // 只回填本次提交的字段，避免把其他 Tab 正在编辑的草稿覆盖掉。
      if (input.name !== undefined) setName(updated.name);
      if (input.avatar !== undefined) {
        const fallback = defaultAvatar(botId);
        setAvatarShape(updated.avatar?.shape ?? fallback.shape);
        setAvatarColor(updated.avatar?.color ?? fallback.color);
        setAvatarOpen(false);
      }
      if (input.group !== undefined) setGroup(updated.group ?? "");
      if (input.workspace !== undefined) setWorkspace(updated.workspace);
      if (input.soul !== undefined) setSoul(updated.soul);
      onSaved();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  const groupOptions = (view?.groups ?? []).filter((option) => {
    const query = group.trim().toLowerCase();
    return !query || option.toLowerCase().includes(query);
  });

  useEffect(() => {
    if (tab !== "codeAgent") return;
    let cancelled = false;
    api
      .codeAgents()
      .then((list) => {
        if (!cancelled) setProviders(list);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [tab]);

  async function installProvider(provider: string): Promise<void> {
    setInstalling(provider);
    setError(null);
    try {
      const result = await api.installCodeAgent(provider);
      if (!result.ok) setError(result.message ?? "安装失败");
      setProviders(await api.codeAgents());
    } catch (err) {
      setError(err instanceof Error ? err.message : "安装失败");
    } finally {
      setInstalling(null);
    }
  }

  async function refreshProvider(provider: string): Promise<void> {
    setProviderBusy(true);
    try {
      const updated = await api.refreshCodeAgent(provider);
      setProviders((list) =>
        list.map((item) => (item.provider === updated.provider ? updated : item)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "检测失败");
    } finally {
      setProviderBusy(false);
    }
  }

  function selectProvider(provider: CodeAgentProvider | null): void {
    if (!view) return;
    if (provider === null) {
      void patch({ codeAgent: null });
      return;
    }
    const current = view.codeAgent;
    const providerView = providers.find((item) => item.provider === provider);
    void patch({
      codeAgent: {
        provider,
        permission:
          current?.permission === "read-only" && providerView?.supportsReadOnly
            ? "read-only"
            : "workspace-write",
        ...(current?.provider === provider && current.model ? { model: current.model } : {}),
        ...(current?.codeOnly ? { codeOnly: true } : {}),
      },
    });
  }

  function changePermission(permission: "read-only" | "workspace-write"): void {
    const current = view?.codeAgent;
    if (!current) return;
    void patch({ codeAgent: { ...current, permission } });
  }

  function changeCodeOnly(codeOnly: boolean): void {
    const current = view?.codeAgent;
    if (!current) return;
    void patch({
      codeAgent: { ...current, ...(codeOnly ? { codeOnly: true } : { codeOnly: false }) },
    });
  }

  return (
    <DialogShell
      title="Bot 配置"
      subtitle="这个名字 Bot 的专属设置"
      onClose={onClose}
      tabs={[
        { key: "general", label: "基本" },
        { key: "tools", label: "工具" },
        { key: "skills", label: "Skills" },
        { key: "mcp", label: "MCP" },
        { key: "connectors", label: "连接器" },
        { key: "codeAgent", label: "编码助手" },
        { key: "soul", label: "人格" },
      ]}
      activeTab={tab}
      onTab={(key) => setTab(key as typeof tab)}
    >
      {!view && loadError ? (
        <div className="mb-4 flex items-center gap-3 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2.5 text-[12px] text-rose-700">
          <span className="min-w-0 flex-1">配置加载失败：{loadError}</span>
          <button
            type="button"
            onClick={() => loadSettings()}
            className="shrink-0 rounded-lg bg-rose-500/10 px-2.5 py-1 text-[12px] text-rose-700 hover:bg-rose-500/20"
          >
            重试
          </button>
        </div>
      ) : null}
      {!view && !loadError ? (
        <p className="py-12 text-center text-[12px] text-zinc-500">正在加载配置…</p>
      ) : null}

      {tab === "general" ? (
        <div className="space-y-4">
          <section className="rounded-2xl bg-black/[0.04] p-4">
            <div className="flex items-center gap-3.5">
              <BotAvatar
                name={name || view?.name || botId}
                seed={botId}
                avatar={{ shape: avatarShape, color: avatarColor }}
                size={56}
              />
              <div className="min-w-0 flex-1">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  头像
                </div>
                <div className="mt-1 truncate text-[12px] text-zinc-500">
                  {avatarShape} · {avatarColor}
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setAvatarOpen((open) => !open)}
                    className="h-8 rounded-lg bg-white px-3 text-[12px] font-medium text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-black/[0.03]"
                  >
                    {avatarOpen ? "收起" : "更换头像"}
                  </button>
                  {view?.avatar ? (
                    <button
                      type="button"
                      onClick={() => void patch({ avatar: null })}
                      disabled={saving}
                      className="h-8 rounded-lg px-3 text-[12px] text-zinc-500 transition hover:bg-black/[0.04] hover:text-zinc-800 disabled:opacity-40"
                    >
                      恢复默认
                    </button>
                  ) : null}
                </div>
              </div>
            </div>
            {avatarOpen ? (
              <div className="mt-3 border-t border-black/[0.06] pt-3">
                <AvatarPicker
                  name={name || view?.name || botId}
                  shape={avatarShape}
                  color={avatarColor}
                  onShape={setAvatarShape}
                  onColor={setAvatarColor}
                />
                <div className="mt-3 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      const fallback = defaultAvatar(botId);
                      setAvatarShape(view?.avatar?.shape ?? fallback.shape);
                      setAvatarColor(view?.avatar?.color ?? fallback.color);
                      setAvatarOpen(false);
                    }}
                    className="h-8 rounded-lg px-3 text-[12px] text-zinc-500 transition hover:bg-black/[0.04] hover:text-zinc-800"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void patch({ avatar: { shape: avatarShape, color: avatarColor } })
                    }
                    disabled={saving}
                    className="h-8 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                  >
                    保存头像
                  </button>
                </div>
              </div>
            ) : null}
          </section>

          <section className="rounded-2xl bg-black/[0.04] p-4">
            <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
              身份
            </div>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <label className="block">
                <span className="text-[12px] text-zinc-600">名字</span>
                <div className="mt-1 flex gap-2">
                  <input
                    id="bot-name-input"
                    value={name}
                    onChange={(event) => setName(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void patch({ name });
                      }
                    }}
                    spellCheck={false}
                    maxLength={40}
                    placeholder="hl"
                    className="h-9 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void patch({ name })}
                    disabled={saving || !name.trim()}
                    className="h-9 shrink-0 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    保存
                  </button>
                </div>
              </label>
              <label className="block">
                <span className="text-[12px] text-zinc-600">模型</span>
                <select
                  value={view?.model ?? ""}
                  disabled={saving || !view}
                  onChange={(event) => void patch({ model: event.target.value })}
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 focus:border-black/[0.18] focus:outline-none disabled:opacity-50"
                >
                  {(view?.models ?? []).map((model) => (
                    <option key={model} value={model}>
                      {model}
                    </option>
                  ))}
                </select>
              </label>
              <label className="block sm:col-span-2">
                <span className="text-[12px] text-zinc-600">分组（可输入或选择已有分组）</span>
                <div className="mt-1 flex gap-2">
                  <div className="relative min-w-0 flex-1">
                    <input
                      value={group}
                      onChange={(event) => {
                        setGroup(event.target.value);
                        setGroupOpen(true);
                      }}
                      onFocus={() => setGroupOpen(true)}
                      onBlur={() => {
                        window.setTimeout(() => setGroupOpen(false), 120);
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") {
                          event.preventDefault();
                          setGroupOpen(false);
                          void patch({ group });
                        }
                        if (event.key === "Escape") setGroupOpen(false);
                      }}
                      spellCheck={false}
                      maxLength={40}
                      placeholder="输入新分组，或从已有分组选择"
                      className="h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                    />
                    {groupOpen ? (
                      <div className="absolute left-0 right-0 top-full z-20 mt-1 overflow-hidden rounded-lg border border-black/[0.1] bg-white py-1 shadow-[0_16px_40px_-16px_rgba(0,0,0,0.25)]">
                        {groupOptions.length === 0 ? (
                          <div className="px-3 py-2 text-[12px] text-zinc-500">
                            {group.trim()
                              ? "回车保存为新分组「" + group.trim() + "」"
                              : "还没有已有分组，直接输入新名字"}
                          </div>
                        ) : (
                          groupOptions.map((option) => (
                              <button
                                key={option}
                                type="button"
                                onMouseDown={(event) => {
                                  event.preventDefault();
                                  setGroup(option);
                                  setGroupOpen(false);
                                  if (option !== (view?.group ?? "")) {
                                    void patch({ group: option });
                                  }
                                }}
                                className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
                              >
                                <span className="min-w-0 flex-1 truncate">{option}</span>
                                {option === view?.group ? (
                                  <CheckIcon size={11} className="shrink-0 text-emerald-500" />
                                ) : null}
                              </button>
                            ))
                        )}
                        {group.trim() ? (
                          <button
                            type="button"
                            onMouseDown={(event) => {
                              event.preventDefault();
                              setGroup("");
                              setGroupOpen(false);
                              if (view?.group) void patch({ group: "" });
                            }}
                            className="mt-1 w-full border-t border-black/[0.06] px-3 py-2 text-left text-[12px] text-zinc-500 transition hover:bg-black/[0.04]"
                          >
                            不使用分组
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setGroupOpen(false);
                      void patch({ group });
                    }}
                    disabled={saving}
                    className="h-9 shrink-0 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    保存
                  </button>
                </div>
                <p className="mt-1 text-[11px] leading-4 text-zinc-400">
                  选择已有分组会立即保存；输入新名字后按回车或点保存。
                </p>
              </label>
            </div>
            <div className="mt-3 flex items-center gap-2 rounded-lg bg-black/[0.03] px-3 py-2 text-[11px] text-zinc-500">
              <span className="font-mono text-zinc-600">{botId}</span>
              <span>·</span>
              <span>上下文自动摘要</span>
            </div>
          </section>

          <section className="rounded-2xl bg-black/[0.04] p-4">
            <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
              工作区
            </div>
            <div className="mt-2 flex gap-2">
              <div className="relative min-w-0 flex-1">
                <FolderIcon
                  size={13}
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500"
                />
                <input
                  id="bot-workspace-input"
                  value={workspace}
                  onChange={(event) => setWorkspace(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void patch({ workspace });
                    }
                  }}
                  spellCheck={false}
                  placeholder="/path/to/workspace"
                  className="h-9 w-full min-w-0 rounded-lg border border-black/[0.08] bg-white pl-9 pr-3 font-mono text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
              </div>
              <button
                type="button"
                onClick={() => void patch({ workspace })}
                disabled={saving || !workspace.trim()}
                className="h-9 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.05] disabled:cursor-not-allowed disabled:opacity-40"
              >
                保存
              </button>
            </div>
            <p className="mt-2 text-[11px] leading-4 text-zinc-500">
              只接受已存在的绝对路径；多个 Bot 可指向同一目录，运行中不可切换。
            </p>
          </section>

          <section className="rounded-2xl bg-black/[0.04] p-4">
            <div className="flex items-center justify-between">
              <span className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                运行限制
              </span>
              <span className="text-[11px] text-zinc-500">修改后对新 Turn 生效</span>
            </div>
            <div className="mt-3 grid grid-cols-2 gap-3">
              <label className="block rounded-xl bg-black/[0.03] px-3 py-2.5">
                <span className="text-[12px] text-zinc-600">每轮步数</span>
                <div className="mt-1 flex items-baseline gap-2">
                  <input
                    type="number"
                    min={1}
                    max={50}
                    value={stepsDraft}
                    disabled={saving || !view}
                    onChange={(event) => setStepsDraft(event.target.value)}
                    onBlur={() => commitLimit("maxSteps", stepsDraft)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") (event.target as HTMLInputElement).blur();
                    }}
                    className="h-8 w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[18px] text-zinc-900 focus:outline-none disabled:opacity-50"
                  />
                  <span className="shrink-0 text-[10px] text-zinc-500">1–50</span>
                </div>
              </label>
              <label className="block rounded-xl bg-black/[0.03] px-3 py-2.5">
                <span className="text-[12px] text-zinc-600">工具调用上限</span>
                <div className="mt-1 flex items-baseline gap-2">
                  <input
                    type="number"
                    min={0}
                    max={200}
                    value={toolsDraft}
                    disabled={saving || !view}
                    onChange={(event) => setToolsDraft(event.target.value)}
                    onBlur={() => commitLimit("maxToolCalls", toolsDraft)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") (event.target as HTMLInputElement).blur();
                    }}
                    className="h-8 w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[18px] text-zinc-900 focus:outline-none disabled:opacity-50"
                  />
                  <span className="shrink-0 text-[10px] text-zinc-500">0–200</span>
                </div>
              </label>
            </div>
          </section>
        </div>
      ) : null}

      {tab === "tools" ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <input
              value={toolQuery}
              onChange={(event) => setToolQuery(event.target.value)}
              spellCheck={false}
              placeholder="搜索工具名或说明…"
              className="h-9 min-w-[180px] flex-1 rounded-lg border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
            />
            <button
              type="button"
              onClick={() => setAllTools(true)}
              disabled={saving || !view}
              className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
            >
              全部开启
            </button>
            <button
              type="button"
              onClick={() => setAllTools(false)}
              disabled={saving || !view}
              className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
            >
              全部关闭
            </button>
          </div>

          {(() => {
            const all = (view?.availableTools ?? []).filter(
              (tool) => !tool.name.startsWith("mcp."),
            );
            const enabledNames = new Set(view?.enabledTools ?? all.map((tool) => tool.name));
            const enabledCount = all.filter((tool) => enabledNames.has(tool.name)).length;
            const query = toolQuery.trim().toLowerCase();
            const matches = (tool: { name: string; description: string }): boolean =>
              !query ||
              tool.name.toLowerCase().includes(query) ||
              toolLabel(tool.name).includes(query) ||
              toolDescription(tool.name, tool.description).includes(query);
            const fileTools = new Set(["read", "write", "edit", "bash", "http_request", "browser"]);
            const isMemoryTool = (name: string): boolean =>
              name === "history_search" || name.startsWith("task_") || name.startsWith("note_");
            const groups = [
              {
                title: "文件与命令",
                tools: all.filter((tool) => fileTools.has(tool.name)).filter(matches),
              },
              {
                title: "任务与记忆",
                tools: all.filter((tool) => isMemoryTool(tool.name)).filter(matches),
              },
              {
                title: "协作与委派",
                tools: all.filter((tool) => tool.name.startsWith("bot_")).filter(matches),
              },
              {
                title: "扩展工具",
                tools: all
                  .filter(
                    (tool) =>
                      !fileTools.has(tool.name) &&
                      !isMemoryTool(tool.name) &&
                      !tool.name.startsWith("bot_"),
                  )
                  .filter(matches),
              },
            ];
            return (
              <>
                <div className="flex items-center justify-between px-0.5 text-[11px] text-zinc-500">
                  <span>
                    已启用 {enabledCount} / {all.length}
                  </span>
                  <span>关闭后模型无法调用该工具</span>
                </div>

                {groups.every((group) => group.tools.length === 0) ? (
                  <p className="rounded-xl bg-black/[0.03] px-3 py-4 text-center text-[12px] text-zinc-500">
                    无匹配工具
                  </p>
                ) : null}
                {groups.filter((group) => group.tools.length > 0).map((group) => (
                  <section key={group.title} className="overflow-hidden rounded-xl bg-black/[0.03]">
                    <div className="flex items-center justify-between px-3.5 pb-1.5 pt-2.5">
                      <span className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                        {group.title}
                      </span>
                      <span className="text-[10px] text-zinc-500">
                        {group.tools.filter((tool) => enabledNames.has(tool.name)).length}/
                        {group.tools.length}
                      </span>
                    </div>
                    <div className="p-1.5 pt-0">
                      {group.tools.map((tool) => (
                        <div
                          key={tool.name}
                          className="flex h-9 items-center gap-3 rounded-lg px-2 transition hover:bg-black/[0.04]"
                        >
                          <span className="w-[104px] shrink-0 truncate text-[13px] text-zinc-900">
                            {toolLabel(tool.name)}
                          </span>
                          <span className="hidden min-w-0 flex-1 truncate text-[11px] text-zinc-500 sm:block">
                            {toolDescription(tool.name, tool.description)}
                          </span>
                          <Toggle
                            checked={enabledNames.has(tool.name)}
                            disabled={saving || !view}
                            label={toolLabel(tool.name)}
                            onChange={(next) => toggleTool(tool.name, next)}
                          />
                        </div>
                      ))}
                    </div>
                  </section>
                ))}
              </>
            );
          })()}
        </div>
      ) : null}

      {tab === "skills" ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-zinc-900">启用技能</div>
              <div className="mt-0.5 text-[11px] text-zinc-500">
                启用后「名称 + 触发条件」进入 system prompt，正文由 Bot 用 skill_load 按需读取
              </div>
            </div>
            <span className="text-[11px] text-zinc-500">
              已启用 {(view?.enabledSkills ?? []).length} / {(view?.availableSkills ?? []).length}
            </span>
          </div>

          {(view?.availableSkills ?? []).length === 0 ? (
            <p className="rounded-xl bg-black/[0.03] px-3 py-6 text-center text-[12px] text-zinc-500">
              技能库为空，请到「全局设置 → Skills」安装技能或添加本地目录
            </p>
          ) : (
            <section className="overflow-hidden rounded-xl bg-black/[0.03]">
              <div className="p-1.5">
                {(view?.availableSkills ?? []).map((skill) => (
                  <div
                    key={skill.name}
                    className="flex h-10 items-center gap-3 rounded-lg px-2 transition hover:bg-black/[0.04]"
                  >
                    <span
                      className="w-[128px] shrink-0 truncate text-[13px] text-zinc-900"
                      title={skill.name}
                    >
                      {skill.name}
                    </span>
                    <span className="hidden min-w-0 flex-1 truncate text-[11px] text-zinc-500 sm:block">
                      {skill.description || skill.whenToUse}
                    </span>
                    <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 text-[10px] text-zinc-500">
                      {skill.origin === "managed"
                        ? "已安装"
                        : skill.origin === "local"
                          ? "本地"
                          : "内置"}
                    </span>
                    <Toggle
                      checked={(view?.enabledSkills ?? []).includes(skill.name)}
                      disabled={saving || !view}
                      label={skill.name}
                      onChange={(next) => toggleSkill(skill.name, next)}
                    />
                  </div>
                ))}
              </div>
            </section>
          )}
        </div>
      ) : null}

      {tab === "mcp" ? (
        <div className="space-y-3">
          {(() => {
            const servers = view?.availableMcpServers ?? [];
            const enabledServers = new Set(view?.enabledMcpServers ?? []);
            const mcpTools = (view?.availableTools ?? []).filter((tool) =>
              tool.name.startsWith("mcp."),
            );
            const enabledTools = new Set(view?.enabledMcpTools ?? []);
            const enabledCount = servers.filter((server) =>
              enabledServers.has(server.name),
            ).length;
            const dots: Record<string, string> = {
              connected: "bg-emerald-500",
              connecting: "bg-amber-400",
              error: "bg-rose-500",
            };
            return (
              <>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-zinc-900">MCP server</div>
                    <div className="mt-0.5 text-[11px] text-zinc-500">
                      选择该 Bot 可用的 MCP server；关闭后其工具不注入 runtime
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[11px] text-zinc-500">
                      已启用 {enabledCount} / {servers.length}
                    </span>
                    <button
                      type="button"
                      onClick={onOpenMcp}
                      className="rounded-lg bg-black/[0.05] px-2.5 py-1 text-[11px] text-zinc-700 transition hover:bg-black/[0.09]"
                    >
                      全局管理
                    </button>
                  </div>
                </div>

                {servers.length === 0 ? (
                  <p className="rounded-xl bg-black/[0.03] px-3 py-6 text-center text-[12px] text-zinc-500">
                    全局没有启用中的 MCP server；在「全局设置 → MCP」添加并启用后即可在此选择
                  </p>
                ) : (
                  <div className="space-y-2">
                    {servers.map((server) => {
                      const on = enabledServers.has(server.name);
                      const tools = mcpTools.filter(
                        (tool) => mcpServerOf(tool.name) === server.name,
                      );
                      return (
                        <section
                          key={server.name}
                          className="overflow-hidden rounded-xl bg-black/[0.03]"
                        >
                          <div className="flex items-center gap-2 px-3.5 py-2.5">
                            <span
                              className={
                                "h-1.5 w-1.5 shrink-0 rounded-full " +
                                (dots[server.state] ?? "bg-zinc-300")
                              }
                            />
                            <span className="min-w-0 truncate font-mono text-[12px] text-zinc-900">
                              {server.name}
                            </span>
                            <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 font-mono text-[10px] text-zinc-500">
                              {server.transport}
                            </span>
                            <span className="shrink-0 text-[10px] text-zinc-500">
                              {server.toolCount} 个工具
                            </span>
                            <span className="min-w-0 flex-1 truncate text-[10px] text-zinc-400">
                              {on ? "已注入该 Bot" : "已关闭"}
                            </span>
                            <Toggle
                              checked={on}
                              disabled={saving || !view}
                              label={"MCP server " + server.name}
                              onChange={(next) => toggleMcpServer(server.name, next)}
                            />
                          </div>
                          {on && tools.length > 0 ? (
                            <div className="border-t border-black/[0.05] p-1.5">
                              {tools.map((tool) => (
                                <div
                                  key={tool.name}
                                  className="flex h-9 items-center gap-3 rounded-lg px-2 transition hover:bg-black/[0.04]"
                                >
                                  <span
                                    className="w-[150px] shrink-0 truncate font-mono text-[12px] text-zinc-900"
                                    title={tool.name}
                                  >
                                    {tool.name.slice(("mcp." + server.name + ".").length)}
                                  </span>
                                  <span className="hidden min-w-0 flex-1 truncate text-[11px] text-zinc-500 sm:block">
                                    {tool.description}
                                  </span>
                                  {tool.risk === "destructive" ? (
                                    <span className="shrink-0 rounded-full bg-rose-500/10 px-1.5 py-0.5 text-[10px] text-rose-700">
                                      destructive
                                    </span>
                                  ) : null}
                                  <Toggle
                                    checked={enabledTools.has(tool.name)}
                                    disabled={saving || !view}
                                    label={tool.name}
                                    onChange={(next) => toggleMcpTool(tool.name, next)}
                                  />
                                </div>
                              ))}
                            </div>
                          ) : null}
                        </section>
                      );
                    })}
                  </div>
                )}
              </>
            );
          })()}
        </div>
      ) : null}

      {tab === "connectors" ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-zinc-900">连接器</div>
              <div className="mt-0.5 text-[11px] text-zinc-500">
                选择该 Bot 可用的连接器；关闭后其工具不注入该 Bot 的 runtime
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                onOpenConnectors();
              }}
              className="rounded-lg bg-black/[0.05] px-2.5 py-1 text-[11px] text-zinc-700 transition hover:bg-black/[0.09]"
            >
              全局管理
            </button>
          </div>
          {(view?.availableConnectors ?? []).length === 0 ? (
            <p className="rounded-xl bg-black/[0.03] px-3 py-6 text-center text-[12px] text-zinc-500">
              全局没有启用中的连接器；在「全局设置 → 连接器」安装并信任启用后即可在此选择
            </p>
          ) : (
            <div className="space-y-1.5">
              {(view?.availableConnectors ?? []).map((connector) => {
                const enabled =
                  view?.enabledConnectors?.includes(connector.id) ?? true;
                return (
                  <div
                    key={connector.id}
                    className="flex items-center gap-3 rounded-xl bg-black/[0.03] px-3 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[12px] font-medium text-zinc-800">
                        {connector.title}
                      </div>
                      <div className="mt-0.5 truncate text-[10.5px] text-zinc-500">
                        {connector.description} · {connector.tools.length} 个工具
                      </div>
                    </div>
                    <Toggle
                      checked={enabled}
                      label={"Bot 启用连接器 " + connector.title}
                      onChange={(next) => toggleConnector(connector.id, next)}
                    />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      ) : null}

      {tab === "codeAgent" ? (
        <div className="space-y-3">
          <div className="rounded-xl bg-black/[0.03] p-3">
            <div className="text-[13px] font-medium text-zinc-900">可用的编码执行手</div>
            <div className="mt-0.5 text-[11px] text-zinc-500">
              执行手在子 Bot 的 workspace 里干活。没装好可以直接在这里安装。
            </div>
          </div>

          {providers.length === 0 ? (
            <p className="rounded-xl bg-black/[0.03] px-3 py-6 text-center text-[12px] text-zinc-500">
              正在检测…
            </p>
          ) : (
            <section className="overflow-hidden rounded-xl bg-black/[0.03]">
              <div className="p-1.5">
                {providers.map((provider) => (
                  <div
                    key={provider.provider}
                    className="flex h-12 items-center gap-3 rounded-lg px-2"
                  >
                    <span className="w-[110px] shrink-0 truncate text-[13px] text-zinc-900">
                      {provider.label}
                    </span>
                    <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 text-[10px] text-zinc-500">
                      {provider.status === "ready"
                        ? "就绪"
                        : provider.status === "needs-auth"
                          ? "需登录"
                          : provider.status === "not-installed"
                            ? "未安装"
                            : "异常"}
                    </span>
                    <span className="min-w-0 flex-1 truncate text-[11px] text-zinc-500">
                      {provider.version ? `v${provider.version}` : (provider.hint ?? "")}
                    </span>
                    {provider.status === "not-installed" ? (
                      <button
                        type="button"
                        disabled={installing !== null}
                        onClick={() => void installProvider(provider.provider)}
                        className="shrink-0 rounded-lg bg-black/[0.06] px-2.5 py-1 text-[12px] text-zinc-700 hover:bg-black/[0.1] disabled:opacity-50"
                      >
                        {installing === provider.provider ? "安装中…" : "安装"}
                      </button>
                    ) : (
                      <>
                        <button
                          type="button"
                          disabled={providerBusy}
                          onClick={() => void refreshProvider(provider.provider)}
                          className="shrink-0 rounded-lg bg-black/[0.06] px-2.5 py-1 text-[12px] text-zinc-700 hover:bg-black/[0.1] disabled:opacity-50"
                        >
                          重新检测
                        </button>
                        <button
                          type="button"
                          onClick={() => setConfigProvider(provider)}
                          className="shrink-0 rounded-lg bg-black/[0.06] px-2.5 py-1 text-[12px] text-zinc-700 hover:bg-black/[0.1]"
                        >
                          配置
                        </button>
                        <button
                          type="button"
                          onClick={() => setSessionProvider(provider)}
                          className="shrink-0 rounded-lg bg-black/[0.06] px-2.5 py-1 text-[12px] text-zinc-700 hover:bg-black/[0.1]"
                        >
                          会话
                        </button>
                      </>
                    )}
                  </div>
                ))}
              </div>
            </section>
          )}

          <div className="space-y-2">
              <div className="rounded-xl bg-black/[0.03] p-1.5">
                <button
                  type="button"
                  disabled={saving || !view}
                  onClick={() => selectProvider(null)}
                  className="flex h-10 w-full items-center gap-2 rounded-lg px-2 text-left hover:bg-black/[0.04]"
                >
                  <span className="text-[13px] text-zinc-900">不使用（自己干）</span>
                  {!view?.codeAgent ? (
                    <span className="ml-auto text-[11px] text-emerald-600">当前</span>
                  ) : null}
                </button>
                {providers
                  .filter((provider) => provider.status === "ready")
                  .map((provider) => (
                    <button
                      key={provider.provider}
                      type="button"
                      disabled={saving || !view}
                      onClick={() => selectProvider(provider.provider)}
                      className="flex h-10 w-full items-center gap-2 rounded-lg px-2 text-left hover:bg-black/[0.04]"
                    >
                      <span className="text-[13px] text-zinc-900">{provider.label}</span>
                      <span className="text-[11px] text-zinc-500">
                        {provider.version ? `v${provider.version}` : ""}
                      </span>
                      {view?.codeAgent?.provider === provider.provider ? (
                        <span className="ml-auto text-[11px] text-emerald-600">当前</span>
                      ) : null}
                    </button>
                  ))}
              </div>

              {view?.codeAgent ? (
                <div className="rounded-xl bg-black/[0.03] p-3">
                  <div className="text-[13px] font-medium text-zinc-900">权限</div>
                  <div className="mt-0.5 text-[11px] text-zinc-500">
                    只读档只有在执行手自身支持时才可选，不做假约束。
                  </div>
                  <div className="mt-2 flex gap-2">
                    {(["workspace-write", "read-only"] as const).map((mode) => {
                      const supported =
                        mode === "workspace-write" ||
                        (providers.find((item) => item.provider === view.codeAgent?.provider)
                          ?.supportsReadOnly ??
                          false);
                      const active = (view.codeAgent?.permission ?? "workspace-write") === mode;
                      return (
                        <button
                          key={mode}
                          type="button"
                          disabled={!supported || saving}
                          onClick={() => changePermission(mode)}
                          className={`rounded-lg px-2.5 py-1 text-[12px] ${
                            active
                              ? "bg-zinc-900 text-white"
                              : "bg-black/[0.06] text-zinc-700 hover:bg-black/[0.1]"
                          } disabled:opacity-40`}
                        >
                          {mode === "read-only" ? "只读" : "可写"}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}

              {view?.codeAgent ? (
                <div className="rounded-xl bg-black/[0.03] p-3">
                  <div className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium text-zinc-900">全权委托给执行手</div>
                      <div className="mt-0.5 text-[11px] leading-relaxed text-zinc-500">
                        打开后 Skills、MCP、连接器不再注入，提示词会要求尽量把事情都派给执行手；read / write / edit / bash 仍可用，只用于查看确认等轻量操作。关闭则编码任务优先派执行手，其他任务自己用工具和 Skills 做。
                      </div>
                    </div>
                    <Toggle
                      checked={view.codeAgent.codeOnly === true}
                      label="全权委托给执行手"
                      onChange={(next) => changeCodeOnly(next)}
                    />
                  </div>
                </div>
              ) : null}
          </div>
        </div>
      ) : null}

      {tab === "soul" ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-zinc-900">人格（SOUL.md）</div>
              <div className="mt-0.5 text-[11px] text-zinc-500">
                保存后注入 system prompt，对新 Turn 生效
              </div>
            </div>
            <div className="flex items-center gap-2">
              <span className="text-[11px] text-zinc-500">{soul.length} 字符</span>
              {soul !== (view?.soul ?? "") ? (
                <span className="rounded-full bg-amber-400/20 px-2 py-0.5 text-[10px] text-amber-800">
                  未保存
                </span>
              ) : null}
              <button
                type="button"
                onClick={() => void patch({ soul })}
                disabled={saving || !soul.trim() || soul === (view?.soul ?? "")}
                className="h-8 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
              >
                {saving ? "保存中" : "保存"}
              </button>
            </div>
          </div>

          <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_208px]">
            <div className="rounded-xl bg-black/[0.03] ring-1 ring-black/[0.06] transition focus-within:ring-black/[0.16]">
              <textarea
                id="bot-soul-input"
                value={soul}
                onChange={(event) => setSoul(event.target.value)}
                rows={18}
                spellCheck={false}
                placeholder={"# 名字\n一句话说明你是谁…\n\n## 表达\n- 先说结论，再给细节\n\n## 工作原则\n- 动手前先确认目标"}
                className="thin-scroll block min-h-[320px] w-full resize-y rounded-xl bg-transparent px-4 py-3 font-mono text-[12.5px] leading-6 text-zinc-900 placeholder:text-zinc-400 focus:outline-none"
              />
            </div>

            <aside className="space-y-3">
              <div className="rounded-xl bg-black/[0.03] p-3">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  快速插入
                </div>
                <div className="mt-2 flex flex-col gap-1.5">
                  {(
                    [
                      ["role", "角色定位"],
                      ["voice", "表达风格"],
                      ["principle", "工作原则"],
                      ["boundary", "边界与禁止"],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      onClick={() => insertSoulBlock(key)}
                      className="rounded-lg bg-white/70 px-2.5 py-1.5 text-left text-[12px] text-zinc-700 ring-1 ring-black/[0.06] transition hover:bg-white hover:text-zinc-900"
                    >
                      + {label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="rounded-xl bg-black/[0.03] p-3">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  结构建议
                </div>
                <div className="mt-2 space-y-0.5 font-mono text-[10.5px] leading-5 text-zinc-500">
                  <div># 名字</div>
                  <div>一句话角色…</div>
                  <div className="h-1" />
                  <div>## 表达</div>
                  <div>- 先说结论</div>
                  <div className="h-1" />
                  <div>## 工作原则</div>
                  <div>- 确认目标再动手</div>
                </div>
              </div>
            </aside>
          </div>
        </div>
      ) : null}

      {error ? (
        <div className="mt-4 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
          {error}
        </div>
      ) : null}

      {sessionProvider ? (
        <CodeAgentSessionDialog
          botId={botId}
          provider={sessionProvider}
          onClose={() => setSessionProvider(null)}
        />
      ) : null}

      {configProvider ? (
        <CodeAgentConfigDialog
          provider={configProvider}
          onClose={() => setConfigProvider(null)}
          onSaved={() => {
            void loadSettings();
            api
              .codeAgents()
              .then(setProviders)
              .catch(() => undefined);
          }}
        />
      ) : null}
    </DialogShell>
  );
}

const SOUL_BLOCKS: Record<"role" | "voice" | "principle" | "boundary", string> = {
  role: "## 角色\n- 你负责…",
  voice: "## 表达\n- 先说结论，再给细节\n- 不确定就直说不确定",
  principle: "## 工作原则\n- 动手前先确认目标\n- 完成后报告结果与依据",
  boundary: "## 边界\n- 不执行未经确认的破坏性操作\n- 不编造事实",
};

const TOOL_LABELS_CLIENT: Record<string, string> = {
  read: "读取文件",
  write: "写入文件",
  edit: "编辑文件",
  bash: "执行命令",
  http_request: "发送网络请求",
  browser: "浏览网页",
  history_search: "搜索历史记录",
  task_specialists: "查看可委派 Bot",
  task_assign: "分派任务",
  task_resume: "恢复任务",
  task_followup: "补充任务材料",
  task_switch: "转派任务",
  task_report: "回报任务结果",
  note_write: "写入私有笔记",
  note_read: "读取私有笔记",
  note_list: "列出私有笔记",
  bot_delegate: "委派其他 Bot",
  bot_list: "列出 Bot",
  bot_create: "创建 Bot",
  bot_configure: "配置 Bot",
};

const TOOL_DESCRIPTIONS_CLIENT: Record<string, string> = {
  read: "读取工作区内的文件",
  write: "写入或覆盖文件",
  edit: "按唯一原文片段修改文件",
  bash: "在工作区内执行终端命令",
  http_request: "发送受控网络请求，可引用凭证",
  browser: "读取网页标题与正文，可引用凭证",
  history_search: "查找已完成的历史对话和长期记录",
  task_specialists: "查看当前可接收任务的 Bot 档案",
  task_assign: "把一件完整任务交给一个 Bot 执行",
  task_resume: "带上用户决定继续一个等待中的任务",
  task_followup: "给未结案任务补充材料或约束",
  task_switch: "把开放任务改派给另一个 Bot",
  task_report: "回报任务最终结果或等待用户决定",
  note_write: "写入只属于当前 Bot 的私有笔记",
  note_read: "读取当前 Bot 的一份私有笔记",
  note_list: "列出当前 Bot 的私有笔记",
  bot_list: "列出所有 Bot 及其运行状态",
  bot_create: "创建新的主 Bot",
  bot_configure: "修改 Bot 的名字、目录或模型",
  bot_delegate: "后台委派给其他 Bot，完成后自动回填结果",
};

const TOOL_STATE_LABELS: Record<string, string> = {
  running: "运行中",
  done: "完成",
  error: "失败",
};

export function toolLabel(name: string): string {
  const known = TOOL_LABELS_CLIENT[name];
  if (known) return known;
  // 连接器工具由各包清单自行描述，客户端不再内置具体连接器的标签。
  if (name.startsWith("connector_")) return name.slice("connector_".length).replace(/_/g, " ");
  return name;
}

function toolDescription(name: string, fallback: string): string {
  return TOOL_DESCRIPTIONS_CLIENT[name] ?? fallback;
}

export function toolStateLabel(state: string): string {
  return TOOL_STATE_LABELS[state] ?? state;
}
