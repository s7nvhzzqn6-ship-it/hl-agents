import { useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import type {
  HomeInfo,
  LanInfo,
  RemoteInfo,
  SettingsView,
  UpdateStatusView,
  WebMeta,
} from "@hl/protocol";
import { MODEL_PROVIDER_PRESETS, type ModelProvider } from "@hl/protocol";
import { api } from "../core/index.ts";
import { DialogShell } from "./dialog-shell.tsx";
import { providerLabel, providerPreset } from "./ui-utils.ts";
import {
  CheckIcon,
  ChevronDownIcon,
  LogOutIcon,
  PlusIcon,
  SparkleIcon,
  TrashIcon,
  WrenchIcon,
  XIcon,
} from "./icons.tsx";

export function GlobalSettingsDialog({
  meta,
  onClose,
  onLogout,
  onChanged,
  onOpenVault,
  onOpenSkills,
  onOpenMcp,
  onOpenConnectors,
}: {
  meta: WebMeta;
  onClose: () => void;
  onLogout: () => void;
  onChanged: () => void;
  onOpenVault: () => void;
  onOpenSkills: () => void;
  onOpenMcp: () => void;
  onOpenConnectors: () => void;
}) {
  const [view, setView] = useState<SettingsView | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [section, setSection] = useState<
    "models" | "general" | "data" | "remote" | "about"
  >("general");
  const [modelEditorOpen, setModelEditorOpen] = useState(false);
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);

  // 模型编辑草稿
  const [editingName, setEditingName] = useState<string | null>(null);
  const [mName, setMName] = useState("");
  const [mProvider, setMProvider] = useState<ModelProvider>("deepseek");
  const [mModel, setMModel] = useState("");
  const [mBaseUrl, setMBaseUrl] = useState("https://api.deepseek.com");
  const [mApiKey, setMApiKey] = useState("");
  const [mTesting, setMTesting] = useState(false);
  const [mTestResult, setMTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  // 通用默认值草稿
  const [gSteps, setGSteps] = useState("16");
  const [gTools, setGTools] = useState("32");
  const [gWorkspace, setGWorkspace] = useState("");
  const [gHostName, setGHostName] = useState("hl");
  const [gFontSize, setGFontSize] = useState<SettingsView["uiFontSize"]>("md");

  // 远程
  const [remote, setRemote] = useState<RemoteInfo | null>(null);
  const [lanInfo, setLanInfo] = useState<LanInfo | null>(null);
  const [homeInfo, setHomeInfo] = useState<HomeInfo | null>(null);
  const [gHome, setGHome] = useState("");
  const [homeBusy, setHomeBusy] = useState(false);
  const [homeNotice, setHomeNotice] = useState<string | null>(null);
  const [lanBusy, setLanBusy] = useState(false);
  const [updateState, setUpdateState] = useState<UpdateStatusView | null>(null);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [qr, setQr] = useState<string | null>(null);
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const backupInputRef = useRef<HTMLInputElement | null>(null);

  function applyView(next: SettingsView): void {
    setView(next);
    setGSteps(String(next.maxSteps));
    setGTools(String(next.maxToolCalls));
    setGWorkspace(next.defaultWorkspace);
    setGHostName(next.hostName);
    setGFontSize(next.uiFontSize);
  }

  useEffect(() => {
    api
      .settings()
      .then(applyView)
      .catch((caught) => setError(caught instanceof Error ? caught.message : String(caught)));
    api
      .home()
      .then((info) => {
        setHomeInfo(info);
        setGHome(info.current || info.defaultPath || "");
      })
      .catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function patch(input: Parameters<typeof api.updateSettings>[0]): Promise<boolean> {
    if (saving) return false;
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updateSettings(input);
      setView(updated);
      // 只回填本次提交的字段，避免把“通用”页未保存的草稿一起覆盖
      if (input.defaultMaxSteps !== undefined) setGSteps(String(updated.maxSteps));
      if (input.defaultMaxToolCalls !== undefined) setGTools(String(updated.maxToolCalls));
      if (input.defaultWorkspace !== undefined) setGWorkspace(updated.defaultWorkspace);
      if (input.hostName !== undefined) setGHostName(updated.hostName);
      if (input.uiFontSize !== undefined) setGFontSize(updated.uiFontSize);
      onChanged();
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return false;
    } finally {
      setSaving(false);
    }
  }

  async function loadRemote(): Promise<void> {
    setRemoteLoading(true);
    setError(null);
    try {
      const [info, lan] = await Promise.all([api.remote(), api.lan().catch(() => null)]);
      setRemote(info);
      setLanInfo(lan);
      if (info.pairingUrls[0]) {
        const data = await QRCode.toDataURL(info.pairingUrls[0], {
          margin: 1,
          width: 220,
          color: { dark: "#141414", light: "#ffffff" },
        });
        setQr(data);
      } else {
        setQr(null);
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRemoteLoading(false);
    }
  }

  async function enableLan(enabled: boolean): Promise<void> {
    if (lanBusy) return;
    setLanBusy(true);
    setError(null);
    try {
      setLanInfo(await api.setLan(enabled));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLanBusy(false);
    }
  }

  async function relaunchApp(): Promise<void> {
    try {
      await api.relaunch();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  async function checkUpdate(): Promise<void> {
    if (updateBusy) return;
    setUpdateBusy(true);
    setUpdateState(null);
    try {
      setUpdateState(await api.updateCheck());
    } catch (caught) {
      setUpdateState({
        status: "error",
        current: meta.host?.version ?? "0.0.0",
        message: caught instanceof Error ? caught.message : String(caught),
      });
    } finally {
      setUpdateBusy(false);
    }
  }

  async function downloadUpdate(): Promise<void> {
    if (updateBusy) return;
    setUpdateBusy(true);
    try {
      const result = await api.updateDownload();
      setUpdateState((prev) =>
        prev ? { ...prev, message: result.message ?? "已开始下载" } : prev,
      );
    } catch (caught) {
      setUpdateState((prev) =>
        prev
          ? {
              ...prev,
              status: "error",
              message: caught instanceof Error ? caught.message : String(caught),
            }
          : prev,
      );
    } finally {
      setUpdateBusy(false);
    }
  }

  async function saveHome(): Promise<void> {
    if (homeBusy) return;
    const target = gHome.trim();
    if (!target) {
      setError("请填写配置目录");
      return;
    }
    setHomeBusy(true);
    setError(null);
    try {
      const next = await api.setHome(target);
      setHomeInfo(next);
      setHomeNotice("配置目录已更新，重启应用后生效。");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setHomeBusy(false);
    }
  }

  useEffect(() => {
    if (section === "remote") void loadRemote();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [section]);

  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(text);
      setTimeout(() => setCopied(null), 1500);
    } catch {
      // 剪贴板不可用时忽略
    }
  }

  function resetModelForm(): void {
    setEditingName(null);
    setMName("");
    setMProvider("deepseek");
    setMModel("");
    setMBaseUrl("https://api.deepseek.com");
    setMApiKey("");
    setMTestResult(null);
  }

  function beginEdit(entry: SettingsView["models"][number]): void {
    setEditingName(entry.name);
    setMName(entry.name);
    setMProvider(entry.provider);
    setMModel(entry.model);
    setMBaseUrl(entry.baseUrl);
    setMApiKey("");
    setMTestResult(null);
    setError(null);
    setModelDropdownOpen(false);
    setModelEditorOpen(true);
  }

  function openAddModel(): void {
    resetModelForm();
    setError(null);
    setModelDropdownOpen(false);
    setModelEditorOpen(true);
  }

  async function testModelConnection(): Promise<void> {
    const model = mModel.trim();
    const baseUrl = mBaseUrl.trim();
    if (!model || !/^https?:\/\//.test(baseUrl)) {
      setMTestResult({ ok: false, message: "请先填写模型 ID 与合法接口地址" });
      return;
    }
    setMTesting(true);
    setMTestResult(null);
    try {
      const result = await api.testModel({
        ...(editingName ? { name: editingName } : {}),
        provider: mProvider,
        model,
        baseUrl,
        ...(mApiKey.trim() ? { apiKey: mApiKey.trim() } : {}),
      });
      setMTestResult(
        result.ok
          ? { ok: true, message: "连接成功 · " + result.latencyMs + " ms" }
          : {
              ok: false,
              message:
                (result.error?.code ? result.error.code + " · " : "") +
                (result.error?.message ?? "连接失败"),
            },
      );
    } catch (caught) {
      setMTestResult({
        ok: false,
        message: caught instanceof Error ? caught.message : String(caught),
      });
    } finally {
      setMTesting(false);
    }
  }

  async function saveModel(): Promise<void> {
    if (!view) return;
    const name = mName.trim();
    const model = mModel.trim();
    const baseUrl = mBaseUrl.trim();
    if (!name || !model || !/^https?:\/\//.test(baseUrl)) {
      setError("请填写模型名字、模型 ID 与合法接口地址（http/https）");
      return;
    }
    const entry = {
      name,
      provider: mProvider,
      model,
      baseUrl,
      ...(mApiKey.trim() ? { apiKey: mApiKey.trim() } : {}),
    };
    const nextModels = editingName
      ? view.models.map((item) => (item.name === editingName ? entry : item))
      : view.models.some((item) => item.name === name)
        ? view.models.map((item) => (item.name === name ? entry : item))
        : [...view.models, entry];
    if (!(await patch({ models: nextModels }))) return;
    resetModelForm();
    setModelEditorOpen(false);
  }

  async function removeModel(name: string): Promise<void> {
    if (!view || view.models.length <= 1) return;
    if (!window.confirm("删除模型「" + name + "」？关联的 API Key 引用会一并移除。")) return;
    await patch({ models: view.models.filter((item) => item.name !== name) });
  }

  function saveGeneral(): void {
    const steps = Number.parseInt(gSteps, 10);
    const tools = Number.parseInt(gTools, 10);
    if (!Number.isInteger(steps) || steps < 1 || steps > 50) {
      setError("每轮步数需为 1..50 的整数");
      return;
    }
    if (!Number.isInteger(tools) || tools < 0 || tools > 200) {
      setError("工具调用上限需为 0..200 的整数");
      return;
    }
    void patch({
      defaultMaxSteps: steps,
      defaultMaxToolCalls: tools,
      defaultWorkspace: gWorkspace.trim(),
      hostName: gHostName.trim(),
      uiFontSize: gFontSize,
    });
  }

  async function exportBackup(): Promise<void> {
    if (backupBusy) return;
    setBackupBusy(true);
    setBackupNotice(null);
    setError(null);
    try {
      const blob = await api.downloadBackup();
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.download = "hl-backup-" + new Date().toISOString().slice(0, 10) + ".json";
      anchor.click();
      URL.revokeObjectURL(href);
      setBackupNotice("备份已开始下载。");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBackupBusy(false);
    }
  }

  async function restoreBackupFile(file: File): Promise<void> {
    if (backupBusy) return;
    if (!window.confirm("导入会覆盖当前 host 数据，并在下一次启动时生效。继续吗？")) {
      return;
    }
    setBackupBusy(true);
    setBackupNotice(null);
    setError(null);
    try {
      const text = await file.text();
      const bundle: unknown = JSON.parse(text);
      await api.restoreBackup(bundle);
      setBackupNotice("备份已导入；重启 host 或桌面端后生效。");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBackupBusy(false);
      if (backupInputRef.current) backupInputRef.current.value = "";
    }
  }

  const groupedModels = (() => {
    const groups = new Map<string, SettingsView["models"]>();
    for (const entry of view?.models ?? []) {
      const list = groups.get(entry.provider) ?? [];
      list.push(entry);
      groups.set(entry.provider, list);
    }
    return [...groups.entries()];
  })();

  const navItems: Array<{
    key:
      | "models"
      | "general"
      | "data"
      | "remote"
      | "about"
      | "vault"
      | "skills"
      | "mcp"
      | "connectors";
    label: string;
  }> = [
    { key: "general", label: "通用" },
    { key: "models", label: "模型" },
    { key: "data", label: "数据" },
    { key: "vault", label: "保管库" },
    { key: "skills", label: "Skills" },
    { key: "mcp", label: "MCP" },
    { key: "connectors", label: "连接器" },
    { key: "remote", label: "远程连接" },
    { key: "about", label: "关于" },
  ];

  const urlRow = (text: string): React.ReactNode => (
    <div
      key={text}
      className="flex items-center gap-2 rounded-lg bg-white px-2.5 py-1.5 ring-1 ring-black/[0.07]"
    >
      <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-zinc-700" title={text}>
        {text}
      </span>
      <button
        type="button"
        onClick={() => void copy(text)}
        className="shrink-0 rounded-md bg-black/[0.05] px-2 py-1 text-[11px] text-zinc-600 transition hover:bg-black/[0.09] hover:text-zinc-900"
      >
        {copied === text ? "已复制" : "复制"}
      </button>
    </div>
  );

  return (
    <>
    <DialogShell
      title="设置"
      subtitle="模型、通用配置、远程连接与运行信息"
      onClose={onClose}
      wide
    >
      <div className="grid gap-5 sm:grid-cols-[168px_minmax(0,1fr)]">
        <nav className="flex gap-1 overflow-x-auto sm:flex-col">
          {navItems.map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => {
                if (item.key === "vault") {
                  onOpenVault();
                  return;
                }
                if (item.key === "skills") {
                  onOpenSkills();
                  return;
                }
                if (item.key === "mcp") {
                  onOpenMcp();
                  return;
                }
                if (item.key === "connectors") {
                  onOpenConnectors();
                  return;
                }
                setSection(item.key);
              }}
              className={
                "shrink-0 rounded-lg px-3 py-2 text-left text-[13px] transition sm:w-full " +
                (section === item.key
                  ? "bg-black/[0.06] font-medium text-zinc-900"
                  : "text-zinc-600 hover:bg-black/[0.03] hover:text-zinc-900")
              }
            >
              {item.label}
            </button>
          ))}
        </nav>

        <div className="min-w-0 space-y-4">
          {/* 模型：多供应商条目 */}
          {section === "models" ? (
            <>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                    模型
                  </div>
                  <p className="mt-1 text-[11px] text-zinc-500">
                    {view?.models.length ?? 0} 个模型 · 默认 {view?.model ?? "…"}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={openAddModel}
                  data-testid="add-model"
                  className="flex h-8 shrink-0 items-center gap-1 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700"
                >
                  <PlusIcon size={12} /> 添加模型
                </button>
              </div>

              <div className="space-y-4">
                {groupedModels.map(([provider, entries]) => (
                  <section key={provider}>
                    <div className="mb-2 flex items-center gap-2">
                      <span className="flex h-5 w-5 items-center justify-center rounded-md bg-zinc-900 text-[9px] font-semibold text-white">
                        {providerLabel(provider).charAt(0)}
                      </span>
                      <span className="text-[11px] font-medium uppercase tracking-[0.12em] text-zinc-500">
                        {providerLabel(provider)}
                      </span>
                      <span className="text-[10px] tabular-nums text-zinc-400">{entries.length}</span>
                    </div>
                    <div className="space-y-1.5">
                      {entries.map((entry) => {
                        const active = entry.name === view?.model;
                        return (
                          <div
                            key={entry.name}
                            className={
                              "rounded-xl px-3 py-2.5 transition " +
                              (active ? "bg-white ring-1 ring-black/[0.09]" : "bg-black/[0.02]")
                            }
                          >
                            <div className="flex items-center gap-2">
                              <div className="min-w-0 flex-1">
                                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                                  <span className="min-w-0 truncate text-[13px] font-medium text-zinc-900">
                                    {entry.name}
                                  </span>
                                  {active ? (
                                    <span className="shrink-0 rounded-full bg-zinc-900 px-1.5 py-px text-[9.5px] text-white">
                                      默认
                                    </span>
                                  ) : null}
                                  {entry.hasApiKey ? (
                                    <span className="shrink-0 rounded-full bg-emerald-500/10 px-1.5 py-px text-[9.5px] text-emerald-700">
                                      密钥已配置
                                    </span>
                                  ) : entry.provider === "deepseek" ? (
                                    <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-px text-[9.5px] text-zinc-500">
                                      使用全局 Key
                                    </span>
                                  ) : (
                                    <button
                                      type="button"
                                      onClick={() => beginEdit(entry)}
                                      title="点击补全 API Key"
                                      className="shrink-0 rounded-full bg-amber-500/10 px-1.5 py-px text-[9.5px] text-amber-700 transition hover:bg-amber-500/20"
                                    >
                                      待配置密钥
                                    </button>
                                  )}
                                </div>
                                <div className="mt-1 truncate font-mono text-[10.5px] text-zinc-500">
                                  {entry.model} · {entry.baseUrl}
                                </div>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                {!active ? (
                                  <button
                                    type="button"
                                    onClick={() => void patch({ model: entry.name })}
                                    disabled={saving}
                                    className="rounded-md px-1.5 py-1 text-[10.5px] text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800 disabled:opacity-40"
                                  >
                                    设为默认
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  onClick={() => beginEdit(entry)}
                                  aria-label={"编辑模型 " + entry.name}
                                  title="编辑"
                                  className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 transition hover:bg-black/[0.05] hover:text-zinc-800"
                                >
                                  <WrenchIcon size={12} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void removeModel(entry.name)}
                                  disabled={saving || (view?.models.length ?? 0) <= 1}
                                  className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 transition hover:bg-rose-500/10 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-30"
                                  aria-label={"删除模型 " + entry.name}
                                >
                                  <TrashIcon size={11} />
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>
                ))}
              </div>
            </>
          ) : null}

          {/* 通用配置 */}
          {section === "general" ? (
            <>
              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  默认模型
                </div>
                <select
                  value={view?.model ?? ""}
                  onChange={(event) => void patch({ model: event.target.value })}
                  disabled={saving || !view}
                  className="mt-2 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 focus:border-black/[0.18] focus:outline-none disabled:opacity-50"
                >
                  {(view?.models ?? []).map((entry) => (
                    <option key={entry.name} value={entry.name}>
                      {entry.name}
                    </option>
                  ))}
                </select>
                <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">
                  新 Bot 默认使用；已有 Bot 在各自配置里选择。
                </p>
              </section>

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  运行默认值（新 Bot 继承）
                </div>
                <div className="mt-3 grid grid-cols-2 gap-3">
                  <label className="block rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.07]">
                    <span className="text-[11px] text-zinc-500">每轮步数</span>
                    <input
                      type="number"
                      min={1}
                      max={50}
                      value={gSteps}
                      onChange={(event) => setGSteps(event.target.value)}
                      className="mt-1 h-8 w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[18px] text-zinc-900 focus:outline-none"
                    />
                  </label>
                  <label className="block rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.07]">
                    <span className="text-[11px] text-zinc-500">工具调用上限</span>
                    <input
                      type="number"
                      min={0}
                      max={200}
                      value={gTools}
                      onChange={(event) => setGTools(event.target.value)}
                      className="mt-1 h-8 w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[18px] text-zinc-900 focus:outline-none"
                    />
                  </label>
                </div>
              </section>

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  默认工作区
                </div>
                <input
                  value={gWorkspace}
                  onChange={(event) => setGWorkspace(event.target.value)}
                  spellCheck={false}
                  placeholder="/path/to/workspace"
                  className="mt-2 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
                <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">
                  新 Bot 的初始目录，必须是已存在的绝对路径。
                </p>
              </section>

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  配置目录
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <input
                    value={gHome}
                    onChange={(event) => {
                      setGHome(event.target.value);
                      setHomeNotice(null);
                    }}
                    spellCheck={false}
                    disabled={!homeInfo?.supported}
                    placeholder={homeInfo?.defaultPath ?? "~/.hl"}
                    className="h-9 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none disabled:opacity-50"
                  />
                  <button
                    type="button"
                    onClick={() => void saveHome()}
                    disabled={homeBusy || !homeInfo?.supported}
                    className="h-9 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-50"
                  >
                    {homeBusy ? "保存中…" : "保存"}
                  </button>
                </div>
                <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">
                  配置与数据根目录（web/、bots/、skills/、logs/），默认 ~/.hl，支持 ~
                  和相对路径。修改后需重启应用生效。
                  {homeInfo?.supported ? null : " Web 版请用环境变量 HL_HOME 修改。"}
                </p>
                {homeNotice ? (
                  <div className="mt-2 flex items-center gap-2 text-[11px] text-sky-700">
                    <span>{homeNotice}</span>
                    <button
                      type="button"
                      onClick={() => void relaunchApp()}
                      className="rounded-lg border border-sky-700/30 bg-white/70 px-2 py-1 text-[11px] text-sky-800 transition hover:bg-white"
                    >
                      立即重启
                    </button>
                  </div>
                ) : null}
              </section>

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  主机名称
                </div>
                <input
                  value={gHostName}
                  onChange={(event) => setGHostName(event.target.value)}
                  maxLength={40}
                  className="mt-2 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 focus:border-black/[0.18] focus:outline-none"
                />
                <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">
                  显示在「关于」与 API 元信息里。
                </p>
              </section>

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  界面字号
                </div>
                <div className="mt-3 grid grid-cols-3 gap-2">
                  {[
                    { value: "sm" as const, label: "标准" },
                    { value: "md" as const, label: "较大" },
                    { value: "lg" as const, label: "特大" },
                  ].map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      onClick={() => {
                        setGFontSize(option.value);
                        void patch({ uiFontSize: option.value });
                      }}
                      disabled={saving}
                      className={
                        "rounded-xl px-3 py-2.5 text-[12px] transition disabled:opacity-40 " +
                        (gFontSize === option.value
                          ? "bg-white font-medium text-zinc-900 ring-1 ring-black/[0.12] shadow-sm"
                          : "bg-white/60 text-zinc-600 ring-1 ring-black/[0.06] hover:bg-white")
                      }
                    >
                      {option.label}
                    </button>
                  ))}
                </div>
                <p className="mt-2 text-[11px] leading-4 text-zinc-500">
                  同时作用于电脑和手机，选中即保存。标准为当前大小，较大约 +8%，特大 约 +16%。
                </p>
              </section>

              <button
                type="button"
                onClick={saveGeneral}
                disabled={saving || !view}
                className="h-9 w-full rounded-lg bg-zinc-900 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40 sm:w-auto sm:px-4"
              >
                {saving ? "保存中" : "保存通用配置"}
              </button>
            </>
          ) : null}

          {/* 数据备份 */}
          {section === "data" ? (
            <>
              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  导出备份
                </div>
                <p className="mt-1.5 text-[12px] leading-5 text-zinc-600">
                  导出 host 数据、Bot 记忆/知识库和技能库为 JSON。配置文件和日志不包含在内。
                </p>
                <button
                  type="button"
                  onClick={() => void exportBackup()}
                  disabled={backupBusy}
                  className="mt-3 h-9 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                >
                  {backupBusy ? "处理中…" : "下载备份"}
                </button>
              </section>

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                  导入备份
                </div>
                <p className="mt-1.5 text-[12px] leading-5 text-zinc-600">
                  导入后会覆盖当前数据；需要重启 host 或桌面端才生效，运行中的对话不会被立即覆盖。
                </p>
                <input
                  ref={backupInputRef}
                  type="file"
                  accept="application/json,.json"
                  className="hidden"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file) void restoreBackupFile(file);
                  }}
                />
                <button
                  type="button"
                  onClick={() => backupInputRef.current?.click()}
                  disabled={backupBusy}
                  className="mt-3 h-9 rounded-lg border border-black/10 bg-white px-3.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
                >
                  选择备份文件
                </button>
              </section>

              {backupNotice ? (
                <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/10 px-3 py-2 text-[12px] text-emerald-700">
                  {backupNotice}
                </div>
              ) : null}
            </>
          ) : null}

          {/* 远程连接 */}
          {section === "remote" ? (
            <div className="space-y-3">
              {remoteLoading && !remote ? (
                <p className="rounded-xl bg-black/[0.03] py-10 text-center text-[12px] text-zinc-500">
                  正在检测网络状态…
                </p>
              ) : null}

              {remote && !remote.enabled ? (
                <div className="rounded-xl border border-amber-500/30 bg-amber-400/10 p-4">
                  <div className="flex items-start gap-2.5">
                    <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-amber-600/50 text-[10px] text-amber-700">
                      !
                    </span>
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium text-amber-900">
                        当前地址无法用于跨设备登录
                      </div>
                      {lanInfo?.supported ? (
                        <>
                          <p className="mt-1.5 text-[12px] leading-5 text-amber-900/80">
                            桌面端默认只监听本机地址。开启局域网访问并重启应用后，同一 Wi-Fi
                            下的手机即可扫码连接。
                          </p>
                          <button
                            type="button"
                            onClick={() => void enableLan(true)}
                            disabled={lanBusy}
                            className="mt-2 rounded-lg border border-amber-700/30 bg-white/70 px-3 py-1.5 text-[12px] text-amber-900 transition hover:bg-white disabled:opacity-50"
                          >
                            {lanBusy ? "开启中…" : "开启局域网访问"}
                          </button>
                        </>
                      ) : (
                        <ol className="mt-1.5 list-decimal space-y-1 pl-4 text-[12px] leading-5 text-amber-900/80">
                          <li>用 pnpm web --lan 重启服务，监听局域网地址</li>
                          <li>手机与电脑连接同一个 Wi-Fi</li>
                          <li>回到这里刷新二维码或复制链接</li>
                        </ol>
                      )}
                    </div>
                  </div>
                </div>
              ) : null}

              {lanInfo?.restartRequired ? (
                <div className="rounded-xl border border-sky-500/25 bg-sky-500/10 p-4">
                  <p className="text-[12px] leading-5 text-sky-900">
                    局域网访问已写入配置，重启应用后生效。
                  </p>
                  <button
                    type="button"
                    onClick={() => void relaunchApp()}
                    className="mt-2 rounded-lg border border-sky-700/30 bg-white/70 px-3 py-1.5 text-[12px] text-sky-900 transition hover:bg-white"
                  >
                    立即重启
                  </button>
                </div>
              ) : null}

              {remote && remote.enabled ? (
                <>
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-[12px] text-zinc-600">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
                      已开启局域网访问 · 仅同一网络可用
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void enableLan(false)}
                        disabled={lanBusy}
                        className="h-8 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-600 transition hover:bg-black/[0.04] disabled:opacity-50"
                      >
                        {lanBusy ? "处理中…" : "关闭局域网访问"}
                      </button>
                      <button
                        type="button"
                        onClick={() => void loadRemote()}
                        className="h-8 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
                      >
                        刷新二维码
                      </button>
                    </div>
                  </div>

                  <section className="rounded-xl bg-black/[0.03] p-4">
                    <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                      扫码连接
                    </div>
                    <div className="mt-3 flex flex-col gap-4 sm:flex-row sm:items-start">
                      {qr ? (
                        <img
                          src={qr}
                          alt="配对二维码"
                          className="h-[148px] w-[148px] shrink-0 rounded-xl bg-white p-2 ring-1 ring-black/10 sm:h-[168px] sm:w-[168px]"
                        />
                      ) : (
                        <div className="h-[148px] w-[148px] shrink-0 animate-pulse rounded-xl bg-black/[0.05] sm:h-[168px] sm:w-[168px]" />
                      )}
                      <div className="min-w-0 flex-1">
                        <p className="text-[12px] leading-5 text-zinc-600">
                          手机扫码后自动完成一次性登录，链接 10 分钟内有效。
                        </p>
                        <p className="mt-1.5 text-[11px] leading-5 text-zinc-500">
                          也可以直接在手机浏览器打开下面的「配对链接」。
                        </p>
                        {remote.expiresAt ? (
                          <p className="mt-2 text-[11px] text-zinc-500">
                            过期时间 {new Date(remote.expiresAt).toLocaleTimeString()}
                          </p>
                        ) : null}
                      </div>
                    </div>
                  </section>

                  <section className="rounded-xl bg-black/[0.03] p-4">
                    <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                      访问地址
                    </div>
                    <div className="mt-2 space-y-1.5">{remote.urls.map((url) => urlRow(url))}</div>
                    <div className="mt-3 text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                      配对链接（一次性）
                    </div>
                    <div className="mt-2 space-y-1.5">
                      {remote.pairingUrls.map((url) => urlRow(url))}
                    </div>
                  </section>

                  <section className="rounded-xl bg-black/[0.03] p-4">
                    <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
                      配对说明
                    </div>
                    <p className="mt-1.5 text-[12px] leading-5 text-zinc-600">
                      链接只能用一次；如果已被使用或超过 10 分钟，点「刷新二维码」重新生成。手机端登录后保持 cookie，无需重复配对。
                    </p>
                  </section>
                </>
              ) : null}
            </div>
          ) : null}

          {/* 关于：运行信息（默认值在通用页编辑） */}
          {section === "about" ? (
            <>
              <section className="grid grid-cols-2 gap-2">
                <InfoTile label="供应商" value={view?.provider ?? "deepseek"} />
                <InfoTile label="版本" value={"v" + (meta.host?.version ?? "0.0.0")} />
                <InfoTile label="API 版本" value={"v" + meta.apiVersion} />
                <InfoTile label="上下文" value="自动摘要" />
              </section>

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="flex items-center gap-2 text-[12px] text-zinc-700">
                  <SparkleIcon size={12} className="text-zinc-500" />
                  持续对话与自动摘要
                </div>
                <p className="mt-1.5 text-[12px] leading-5 text-zinc-500">
                  每个 Bot 只有一条长期对话，不存在会话列表。完整交流日志保存在 host；历史超过上下文预算时，最早轮次会被压缩成摘要。
                </p>
              </section>

              <p className="-mt-1 text-[11px] leading-4 text-zinc-500">
                主机名称、默认模型、每轮步数、工具上限与工作区请在「通用」页修改。
              </p>

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[12px] text-zinc-700">版本与更新</div>
                    <p className="mt-0.5 text-[11px] text-zinc-500">
                      当前 v{meta.host?.version ?? "0.0.0"}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => void checkUpdate()}
                    disabled={updateBusy}
                    className="h-8 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-50"
                  >
                    {updateBusy ? "检查中…" : "检查更新"}
                  </button>
                </div>
                {updateState ? (
                  <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[11px] leading-5 text-zinc-500">
                    {updateState.status === "latest" ? <span>已是最新版本</span> : null}
                    {updateState.status === "available" ? (
                      <span>发现新版本 v{updateState.latest ?? ""}</span>
                    ) : null}
                    {updateState.status === "unsupported" ? (
                      <span>{updateState.message ?? "当前运行方式不支持自动更新"}</span>
                    ) : null}
                    {updateState.status === "error" ? (
                      <span>检查失败：{updateState.message ?? "未知错误"}</span>
                    ) : null}
                    {updateState.message && updateState.status === "available" ? (
                      <span>{updateState.message}</span>
                    ) : null}
                    {updateState.status === "available" ? (
                      <button
                        type="button"
                        onClick={() => void downloadUpdate()}
                        disabled={updateBusy}
                        className="rounded-lg bg-zinc-900 px-2.5 py-1 text-[11px] text-white transition hover:bg-zinc-700 disabled:opacity-50"
                      >
                        下载更新
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </section>

              <section className="flex items-center justify-between rounded-xl bg-black/[0.03] p-4">
                <div>
                  <div className="text-[12px] text-zinc-700">本机认证</div>
                  <p className="mt-0.5 text-[11px] text-zinc-500">退出后需要重新打开 bootstrap URL</p>
                </div>
                <button
                  type="button"
                  onClick={onLogout}
                  className="flex items-center gap-1.5 rounded-lg border border-black/10 px-2.5 py-1.5 text-[12px] text-zinc-600 transition hover:border-rose-400/30 hover:text-rose-600"
                >
                  <LogOutIcon size={12} />
                  退出
                </button>
              </section>
            </>
          ) : null}

          {error ? (
            <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
              {error}
            </div>
          ) : null}
        </div>
      </div>
    </DialogShell>
    {modelEditorOpen ? (
      <div className="fixed inset-0 z-[60] flex items-center justify-center px-4">
        <button
          type="button"
          aria-label="关闭模型编辑"
          onClick={() => setModelEditorOpen(false)}
          className="absolute inset-0 bg-black/40 backdrop-blur-sm"
        />
        <div
          role="dialog"
          aria-modal="true"
          aria-label={editingName ? "编辑模型" : "添加模型"}
          data-testid="model-editor"
          className="relative flex max-h-[86dvh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-black/[0.08] bg-white shadow-[0_40px_120px_-24px_rgba(0,0,0,0.28)]"
        >
          <div className="flex shrink-0 items-start gap-3 border-b border-black/[0.07] px-5 py-4">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-black/[0.04] text-zinc-600">
              <WrenchIcon size={15} />
            </span>
            <div className="min-w-0 flex-1">
              <h3 className="text-[15px] font-semibold text-zinc-900">
                {editingName ? "编辑模型" : "添加模型"}
              </h3>
              <p className="mt-0.5 text-[11px] leading-4 text-zinc-500">
                选择供应商会自动填入接口地址与常用模型，只需补全 API Key
              </p>
            </div>
            <button
              type="button"
              onClick={() => setModelEditorOpen(false)}
              aria-label="关闭模型编辑窗口"
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05]"
            >
              <XIcon size={15} />
            </button>
          </div>

          <div
            className="thin-scroll min-h-0 flex-1 overflow-y-auto px-5 py-4"
            onClick={(event) => {
              if (!(event.target as HTMLElement).closest("[data-model-combo]")) {
                setModelDropdownOpen(false);
              }
            }}
          >
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="block">
                <span className="text-[11px] text-zinc-500">提供商</span>
                <select
                  value={mProvider}
                  onChange={(event) => {
                    const provider = event.target.value as ModelProvider;
                    const preset = providerPreset(provider);
                    setMProvider(provider);
                    setMBaseUrl(preset.baseUrl);
                    setMModel((current) =>
                      current.trim() ? current : (preset.models[0] ?? current),
                    );
                    setModelDropdownOpen(false);
                  }}
                  aria-label="提供商"
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 focus:border-black/[0.18] focus:outline-none"
                >
                  {MODEL_PROVIDER_PRESETS.map((preset) => (
                    <option key={preset.id} value={preset.id}>
                      {preset.label}
                    </option>
                  ))}
                </select>
                <span
                  className="mt-1 block truncate text-[10.5px] leading-4 text-zinc-400"
                  title={providerPreset(mProvider).hint}
                >
                  {providerPreset(mProvider).hint}
                </span>
              </label>

              <label className="block">
                <span className="text-[11px] text-zinc-500">名字（Bot 选用时的标识）</span>
                <input
                  value={mName}
                  onChange={(event) => setMName(event.target.value)}
                  spellCheck={false}
                  placeholder="如 快速模型"
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
              </label>

              <label className="block sm:col-span-2" data-model-combo>
                <span className="text-[11px] text-zinc-500">
                  模型 ID（下拉选预设，或直接输入供应商最新 ID）
                </span>
                <div className="relative mt-1">
                  <input
                    value={mModel}
                    onChange={(event) => setMModel(event.target.value)}
                    spellCheck={false}
                    aria-label="模型 ID"
                    placeholder={providerPreset(mProvider).models[0] ?? "model-id"}
                    className="h-9 w-full rounded-lg border border-black/[0.08] bg-white py-2 pl-2.5 pr-9 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => setModelDropdownOpen((open) => !open)}
                    aria-label="展开模型 ID 列表"
                    aria-expanded={modelDropdownOpen}
                    className="absolute right-1 top-1 flex h-7 w-7 items-center justify-center rounded-md text-zinc-500 transition hover:bg-black/[0.05]"
                  >
                    <ChevronDownIcon
                      size={12}
                      className={modelDropdownOpen ? "rotate-180 transition" : "transition"}
                    />
                  </button>
                  {modelDropdownOpen ? (
                    <div className="thin-scroll absolute z-20 mt-1 max-h-52 w-full overflow-y-auto rounded-lg border border-black/[0.08] bg-white p-1 shadow-[0_16px_40px_-12px_rgba(0,0,0,0.2)]">
                      {providerPreset(mProvider).models.map((model) => (
                        <button
                          key={model}
                          type="button"
                          onClick={() => {
                            setMModel(model);
                            setModelDropdownOpen(false);
                          }}
                          className={
                            "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-[11px] transition " +
                            (mModel === model
                              ? "bg-black/[0.05] text-zinc-900"
                              : "text-zinc-600 hover:bg-black/[0.03]")
                          }
                        >
                          <span className="min-w-0 flex-1 truncate">{model}</span>
                          {mModel === model ? (
                            <CheckIcon size={11} className="shrink-0 text-emerald-500" />
                          ) : null}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </div>
              </label>

              <label className="block sm:col-span-2">
                <span className="text-[11px] text-zinc-500">接口地址</span>
                <input
                  value={mBaseUrl}
                  onChange={(event) => setMBaseUrl(event.target.value)}
                  spellCheck={false}
                  aria-label="接口地址"
                  placeholder="https://api.deepseek.com"
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
              </label>

              <label className="block sm:col-span-2">
                <span className="text-[11px] text-zinc-500">
                  API Key{editingName ? "（留空保持原密钥）" : ""}
                </span>
                <input
                  value={mApiKey}
                  onChange={(event) => setMApiKey(event.target.value)}
                  type="password"
                  spellCheck={false}
                  placeholder="sk-…"
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
              </label>

              {error ? (
                <div className="sm:col-span-2 rounded-lg bg-rose-500/10 px-3 py-2 text-[11px] text-rose-700">
                  {error}
                </div>
              ) : null}
              {mTestResult ? (
                <div
                  className={
                    "sm:col-span-2 rounded-lg px-3 py-2 text-[11px] " +
                    (mTestResult.ok
                      ? "bg-emerald-500/10 text-emerald-700"
                      : "bg-rose-500/10 text-rose-700")
                  }
                >
                  {mTestResult.message}
                </div>
              ) : null}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2 border-t border-black/[0.07] px-5 py-3">
            <button
              type="button"
              onClick={() => {
                resetModelForm();
                setModelEditorOpen(false);
              }}
              className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
            >
              取消
            </button>
            <button
              type="button"
              onClick={() => void testModelConnection()}
              disabled={mTesting || saving}
              className="h-9 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
            >
              {mTesting ? "测试中…" : "测试连接"}
            </button>
            <button
              type="button"
              onClick={() => void saveModel()}
              disabled={saving || mTesting}
              className="h-9 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
            >
              {editingName ? "保存修改" : "添加模型"}
            </button>
            <p className="min-w-0 flex-1 text-[10.5px] leading-4 text-zinc-400">
              DeepSeek 留空 Key 时使用全局密钥；指向本机的服务无需 Key。
            </p>
          </div>
        </div>
      </div>
    ) : null}
    </>
  );
}

/** 从 mcp.<server>.<tool> 中取出 server 名 */

function InfoTile({
  label,
  value,
  mono = false,
  wide = false,
}: {
  label: string;
  value: string;
  mono?: boolean;
  wide?: boolean;
}) {
  return (
    <div
      className={
        "rounded-xl bg-black/[0.03] px-3 py-2 " +
        (wide ? "col-span-2" : "")
      }
    >
      <div className="text-[10px] uppercase tracking-[0.12em] text-zinc-500">{label}</div>
      <div
        className={
          "mt-0.5 truncate text-[12px] text-zinc-600 " + (mono ? "font-mono" : "")
        }
        title={value}
      >
        {value}
      </div>
    </div>
  );
}

/** 右上角 Bot 面板（悬浮列表）+ 详情浮层：显示该 Bot 与当前 Bot 的委托往来 */
