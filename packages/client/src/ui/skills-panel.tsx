import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  SkillInstallPreviewView,
  SkillLibrariesView,
  SkillLibraryView,
  SkillSummaryView,
  SkillView,
} from "@hl/contracts";
import { api, ApiError } from "../core/index.ts";
import { useSheetResize } from "./dialog-resize.tsx";
import { workspaceEnvOptions, workspaceEnvShortLabel, workspacePathPlaceholder } from "./app/helpers.ts";
import { readViewCache, writeViewCache } from "./app/view-cache.ts";
import {
  CheckIcon,
  FileTextIcon,
  FolderIcon,
  PlusIcon,
  SearchIcon,
  SparkleIcon,
  TrashIcon,
  XIcon,
} from "./icons.tsx";

const ORIGIN_META: Record<string, { label: string; chip: string; dot: string }> = {
  managed: { label: "已安装", chip: "bg-emerald-500/10 text-emerald-700", dot: "bg-emerald-400" },
  local: { label: "本地", chip: "bg-sky-500/10 text-sky-700", dot: "bg-sky-400" },
  builtin: { label: "内置", chip: "bg-violet-500/10 text-violet-700", dot: "bg-violet-400" },
};

function formatTime(value?: string): string {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function versionLabel(skill: SkillSummaryView): string {
  const commit = skill.version?.commit;
  if (commit) return "commit " + commit.slice(0, 7);
  const hash = skill.version?.contentHash;
  if (hash) return hash.replace(/^sha256:/, "").slice(0, 10);
  return "—";
}

function sourceLabel(kind?: string): string {
  if (kind === "github") return "GitHub";
  if (kind === "git") return "Git";
  if (kind === "archive") return "压缩包";
  if (kind === "file") return "SKILL.md";
  if (kind === "local") return "本地目录";
  if (kind === "authored") return "自建";
  return "未知来源";
}

function skillMatches(skill: SkillSummaryView, term: string): boolean {
  if (!term) return true;
  const haystack = [
    skill.name,
    skill.description,
    skill.whenToUse,
    skill.triggers.join(" "),
  ]
    .join(" ")
    .toLowerCase();
  return haystack.includes(term);
}

export function SkillsPage({
  onClose,
  onError,
  embedded = false,
  active = true,
}: {
  onClose: () => void;
  onError: (message: string) => void;
  /** 放在设置窗口里时，关闭详情不退出设置 */
  embedded?: boolean;
  /** 页面被切走后置 false：关闭详情层，避免隐藏页面继续拦截 Escape */
  active?: boolean;
}) {
  const cachedView = readViewCache<SkillLibrariesView>("skills");
  const [libraries, setLibraries] = useState<SkillLibrariesView | null>(cachedView);
  const [loading, setLoading] = useState(cachedView === null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [query, setQuery] = useState("");
  const [origin, setOrigin] = useState<"all" | "managed" | "local">("all");
  const [updates, setUpdates] = useState<string[]>([]);
  const [selected, setSelected] = useState<SkillView | null>(null);
  const [selectedEnv, setSelectedEnv] = useState<"windows" | "wsl" | "remote">("windows");
  const sheetResize = useSheetResize({ storageKey: "hl.sheet.skills.detail", defaultWidth: 620 });
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  // 编辑正文是详情上的一层：Escape 先退出编辑，再关详情，避免一次按键丢掉未保存正文并穿透到设置
  useEffect(() => {
    if (!selected) return;
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      if (editing) {
        setDraft(selected.content);
        setEditing(false);
        return;
      }
      setSelected(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [selected, editing]);

  // 页面被切走（仍挂载但隐藏）时收起详情与编辑，避免隐藏层继续吞掉 Escape
  useEffect(() => {
    if (active) return;
    setSelected(null);
    setEditing(false);
  }, [active]);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);
  const [confirmForce, setConfirmForce] = useState<string | null>(null);

  const [installOpen, setInstallOpen] = useState(false);
  const [installUrl, setInstallUrl] = useState("");
  const [installRef, setInstallRef] = useState("");
  const [installSubdir, setInstallSubdir] = useState("");
  const [preview, setPreview] = useState<SkillInstallPreviewView | null>(null);
  const [localPaths, setLocalPaths] = useState<{ windows: string; wsl: string; remote: string }>({
    windows: "",
    wsl: "",
    remote: "",
  });

  const fail = useCallback(
    (error: unknown) => onError(error instanceof Error ? error.message : String(error)),
    [onError],
  );

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      setLibraries(writeViewCache("skills", await api.skills()));
    } catch (error) {
      fail(error);
    } finally {
      setLoading(false);
    }
  }, [fail]);

  useEffect(() => {
    void load();
  }, [load]);

  const openDetail = useCallback(
    async (name: string, env: "windows" | "wsl" | "remote" = "windows"): Promise<void> => {
      try {
        const detail = await api.skill(name, env);
        setSelected(detail);
        setSelectedEnv(env);
        setDraft(detail.content);
        setEditing(false);
        setConfirmRemove(null);
        setConfirmForce(null);
      } catch (error) {
        fail(error);
      }
    },
    [fail],
  );

  async function doPreview(): Promise<void> {
    if (!installUrl.trim()) return;
    setBusy("preview");
    setPreview(null);
    try {
      const result = await api.skillInstall({
        url: installUrl.trim(),
        ref: installRef.trim() || undefined,
        subdir: installSubdir.trim() || undefined,
      });
      setPreview("skills" in result ? result : { skills: result.installed, warnings: result.warnings });
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function doInstall(): Promise<void> {
    if (!installUrl.trim()) return;
    setBusy("install");
    try {
      const result = await api.skillInstall({
        url: installUrl.trim(),
        ref: installRef.trim() || undefined,
        subdir: installSubdir.trim() || undefined,
        confirm: true,
      });
      if (!("installed" in result)) {
        setPreview(result);
        return;
      }
      const parts: string[] = [];
      if (result.installed.length > 0) {
        parts.push("已安装 " + result.installed.map((skill) => skill.name).join("、"));
      }
      if (result.skipped.length > 0) {
        parts.push("跳过 " + result.skipped.map((entry) => entry.name).join("、"));
      }
      if (result.warnings.length > 0) parts.push(result.warnings.join("；"));
      setNotice(parts.join("；") || "安装完成");
      setPreview(null);
      setInstallUrl("");
      setInstallRef("");
      setInstallSubdir("");
      await load();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function checkUpdates(): Promise<void> {
    setBusy("check");
    try {
      const { updates: list } = await api.skillCheckUpdates();
      const changed = list.filter((entry) => entry.changed).map((entry) => entry.name);
      setUpdates(changed);
      setNotice(changed.length > 0 ? changed.length + " 个技能可更新" : "所有技能都是最新版本");
      await load();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function doUpdate(name: string, force = false): Promise<void> {
    setBusy("update:" + name);
    try {
      await api.skillUpdate(name, force);
      setConfirmForce(null);
      setNotice("已更新 " + name);
      setUpdates((list) => list.filter((entry) => entry !== name));
      await load();
      if (selected?.name === name) await openDetail(name, selectedEnv);
    } catch (error) {
      if (error instanceof ApiError && error.code === "SKILL_LOCAL_CHANGES") {
        setConfirmForce(name);
      } else {
        fail(error);
      }
    } finally {
      setBusy(null);
    }
  }

  async function doRollback(name: string): Promise<void> {
    setBusy("rollback:" + name);
    try {
      await api.skillRollback(name);
      setNotice("已回滚 " + name);
      await load();
      if (selected?.name === name) await openDetail(name, selectedEnv);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function doRemove(name: string): Promise<void> {
    setBusy("remove:" + name);
    try {
      await api.skillRemove(name);
      setNotice("已卸载 " + name);
      setConfirmRemove(null);
      if (selected?.name === name) setSelected(null);
      await load();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function saveContent(): Promise<void> {
    if (!selected) return;
    setBusy("save:" + selected.name);
    try {
      const updated = await api.skillSaveContent(selected.name, draft);
      setSelected(updated);
      setDraft(updated.content);
      setEditing(false);
      setNotice("已保存 " + selected.name);
      await load();
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function addLocalDir(env: "windows" | "wsl" | "remote"): Promise<void> {
    if (env === "remote") return; // 远端扫描目录在 Bot 设置里单独管理
    const value = localPaths[env].trim();
    if (!value) return;
    setBusy("local-dir");
    try {
      setLibraries(writeViewCache("skills", await api.skillAddLocalDir(value, env)));
      setLocalPaths((paths) => ({ ...paths, [env]: "" }));
      setNotice(
        env === "wsl"
          ? "已添加 WSL 扫描目录"
          : `已添加 ${workspaceEnvShortLabel(env, libraries?.hostPlatform)} 扫描目录`,
      );
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function removeLocalDir(dir: string, env: "windows" | "wsl" | "remote"): Promise<void> {
    if (env === "remote") return;
    setBusy("local-dir");
    try {
      setLibraries(writeViewCache("skills", await api.skillRemoveLocalDir(dir, env)));
      setNotice("已移除本地目录");
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  async function refresh(): Promise<void> {
    setBusy("refresh");
    try {
      setLibraries(writeViewCache("skills", await api.skillRefresh()));
      setNotice("已重新扫描技能目录");
    } catch (error) {
      fail(error);
    } finally {
      setBusy(null);
    }
  }

  const hostPlatform = libraries?.hostPlatform;
  const envOptions = useMemo(
    () => workspaceEnvOptions(hostPlatform, libraries?.wslSupported, libraries?.remoteSupported),
    [hostPlatform, libraries?.wslSupported, libraries?.remoteSupported],
  );

  /** 只按宿主可用的环境分组：macOS / Linux 不展示 WSL，Windows 未装 WSL 也不展示 */
  const groups = useMemo(() => {
    const term = query.trim().toLowerCase();
    const build = (env: "windows" | "wsl" | "remote", label: string) => {
      const view: SkillLibraryView | undefined = libraries?.[env];
      const all = view?.skills ?? [];
      return {
        env,
        label,
        view,
        skills: all.filter((skill) => {
          if (origin !== "all" && skill.origin !== origin) return false;
          return skillMatches(skill, term);
        }),
        total: all.length,
        managed: all.filter((skill) => skill.origin === "managed").length,
        local: all.filter((skill) => skill.origin === "local").length,
      };
    };
    return envOptions.map(({ env, label }) => build(env, label));
  }, [libraries, query, origin, envOptions]);

  return (
    <div className="flex h-full min-h-0 flex-1 flex-col bg-[var(--bg)]" data-testid="skills-page">
      <header className="flex h-14 shrink-0 items-center gap-3 border-b border-black/[0.06] px-4 sm:px-6">
        <SparkleIcon size={17} />
        <div className="min-w-0 flex-1">
          <div className="text-[15px] font-medium leading-5">Skills</div>
          <div className="truncate text-[12px] text-zinc-500">
            {libraries
              ? groups
                  .map(
                    (group) =>
                      `${group.label} ${group.total} 个（已安装 ${group.managed} · 本地 ${group.local}）`,
                  )
                  .join(" · ")
              : "正在加载…"}
          </div>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={busy !== null}
          className="h-8 rounded-lg bg-black/[0.05] px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.09] disabled:opacity-40"
        >
          刷新
        </button>
        <button
          type="button"
          onClick={() => void checkUpdates()}
          disabled={busy !== null}
          className="h-8 rounded-lg bg-black/[0.05] px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.09] disabled:opacity-40"
        >
          {busy === "check" ? "检查中…" : "检查更新"}
        </button>
        {embedded ? null : (
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭 Skills"
            className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-900"
          >
            <XIcon size={16} />
          </button>
        )}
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
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:gap-3">
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-zinc-900">安装技能</div>
                <div className="mt-0.5 text-[12px] text-zinc-500">
                  GitHub 仓库 / tree 子目录、通用 Git、zip/tar.gz 直链，或单个 SKILL.md
                </div>
              </div>
              <button
                type="button"
                onClick={() => setInstallOpen((open) => !open)}
                className="h-8 shrink-0 rounded-lg bg-white px-3 text-[12px] text-zinc-700 ring-1 ring-black/[0.08] transition hover:bg-black/[0.03]"
              >
                {installOpen ? "收起" : "展开"}
              </button>
            </div>
            {installOpen ? (
              <div className="mt-3 space-y-2">
                <input
                  value={installUrl}
                  aria-label="技能来源地址"
                  onChange={(event) => {
                    setInstallUrl(event.target.value);
                    setPreview(null);
                  }}
                  placeholder="https://github.com/owner/repo 或 /tree/main/skills/xxx"
                  spellCheck={false}
                  className="h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
                <div className="grid gap-2 sm:grid-cols-2">
                  <input
                    value={installRef}
                    aria-label="分支、tag 或 commit"
                    onChange={(event) => {
                      setInstallRef(event.target.value);
                      setPreview(null);
                    }}
                    placeholder="分支 / tag / commit（可选）"
                    spellCheck={false}
                    className="h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                  />
                  <input
                    value={installSubdir}
                    aria-label="子目录"
                    onChange={(event) => {
                      setInstallSubdir(event.target.value);
                      setPreview(null);
                    }}
                    placeholder="子目录（可选）"
                    spellCheck={false}
                    className="h-9 w-full rounded-lg border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                  />
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void doPreview()}
                    disabled={!installUrl.trim() || busy !== null}
                    className="h-8 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {busy === "preview" ? "解析中…" : "预览"}
                  </button>
                  {preview ? (
                    <span className="text-[12px] text-zinc-500">
                      识别到 {preview.skills.length} 个技能
                    </span>
                  ) : null}
                </div>
                {preview ? (
                  <div className="space-y-2 rounded-xl bg-white p-3 ring-1 ring-black/[0.06]">
                    {preview.skills.length === 0 ? (
                      <div className="text-[12px] text-zinc-500">来源里没有找到合法的 SKILL.md</div>
                    ) : (
                      preview.skills.map((skill) => (
                        <div key={skill.name} className="flex items-start gap-2">
                          <FileTextIcon size={13} className="mt-0.5 shrink-0 text-zinc-400" />
                          <div className="min-w-0 flex-1">
                            <div className="text-[12px] font-medium text-zinc-900">{skill.name}</div>
                            <div className="truncate text-[12px] text-zinc-500">{skill.description}</div>
                          </div>
                        </div>
                      ))
                    )}
                    {preview.warnings.length > 0 ? (
                      <div className="text-[12px] text-amber-700">{preview.warnings.join("；")}</div>
                    ) : null}
                    <button
                      type="button"
                      onClick={() => void doInstall()}
                      disabled={preview.skills.length === 0 || busy !== null}
                      className="h-8 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      {busy === "install" ? "安装中…" : "确认安装"}
                    </button>
                  </div>
                ) : null}
              </div>
            ) : null}
          </section>

          {groups.map((group) => (
            <section
              key={group.env}
              className="rounded-2xl bg-black/[0.03] p-3.5 ring-1 ring-black/[0.06]"
            >
              <div className="flex items-center gap-2">
                <FolderIcon size={14} className="text-zinc-500" />
                <div className="text-[13px] font-medium text-zinc-900">
                  {group.env === "wsl"
                    ? `WSL · Linux 扫描目录${libraries?.wslDistro ? `（${libraries.wslDistro}）` : ""}`
                    : `${group.label} 本地扫描目录`}
                </div>
                <span className="text-[12px] text-zinc-500">只读，不改动原目录</span>
              </div>
              <div className="mt-2.5 space-y-1.5">
                    {(group.view?.localDirs ?? []).map((dir) => (
                      <div
                        key={dir}
                        className="flex items-center gap-2 rounded-lg bg-white px-2.5 py-1.5 text-[12px] text-zinc-600 ring-1 ring-black/[0.06]"
                      >
                        <span className="min-w-0 flex-1 truncate font-mono" title={dir}>
                          {dir}
                        </span>
                        <button
                          type="button"
                          onClick={() => void removeLocalDir(dir, group.env)}
                          disabled={busy !== null}
                          aria-label={"移除 " + dir}
                          className="shrink-0 text-zinc-400 transition hover:text-rose-600 disabled:opacity-40"
                        >
                          <XIcon size={12} />
                        </button>
                      </div>
                    ))}
                    {(group.view?.localDirs ?? []).length === 0 ? (
                      <div className="text-[12px] text-zinc-500">还没有配置扫描目录</div>
                    ) : null}
                  </div>
                  <div className="mt-2 flex gap-2">
                    <input
                      value={localPaths[group.env]}
                      onChange={(event) =>
                        setLocalPaths((paths) => ({ ...paths, [group.env]: event.target.value }))
                      }
                      placeholder={workspacePathPlaceholder(group.env, hostPlatform, "skills")}
                      spellCheck={false}
                      className="h-8 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-2.5 text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                    />
                    <button
                      type="button"
                      onClick={() => void addLocalDir(group.env)}
                      disabled={!localPaths[group.env].trim() || busy !== null}
                      className="flex h-8 shrink-0 items-center gap-1 rounded-lg bg-zinc-900 px-2.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <PlusIcon size={12} />
                      添加
                    </button>
                  </div>
              {group.view?.warnings?.length ? (
                <div className="mt-2 space-y-1 text-[12px] text-amber-700">
                  {group.view.warnings.slice(0, 3).map((warning) => (
                    <div key={warning} className="truncate" title={warning}>
                      {warning}
                    </div>
                  ))}
                </div>
              ) : null}
            </section>
          ))}

          <div className="flex flex-wrap items-center gap-2">
            <label className="flex h-9 min-w-[200px] flex-1 items-center gap-2 rounded-lg border border-black/[0.08] bg-white px-2.5">
              <SearchIcon size={13} className="text-zinc-400" />
              <input
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索名称、触发条件或描述"
                spellCheck={false}
                className="min-w-0 flex-1 bg-transparent text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:outline-none"
              />
            </label>
            {(
              [
                { key: "all", label: "全部" },
                { key: "managed", label: "已安装" },
                { key: "local", label: "本地" },
              ] as const
            ).map((item) => (
              <button
                key={item.key}
                type="button"
                onClick={() => setOrigin(item.key)}
                className={
                  "h-8 rounded-lg px-3 text-[12px] transition " +
                  (origin === item.key
                    ? "bg-zinc-900 font-medium text-white"
                    : "bg-black/[0.05] text-zinc-600 hover:bg-black/[0.09]")
                }
              >
                {item.label}
              </button>
            ))}
          </div>

          {loading && !libraries ? (
            <p className="py-12 text-center text-[12px] text-zinc-500">正在加载技能…</p>
          ) : null}

          {groups.map((group) => (
            <section key={group.env} className="space-y-2">
              <div className="flex items-center gap-2">
                <div className="text-[12px] font-medium text-zinc-700">
                  {group.env === "wsl" ? "WSL · Linux 技能" : `${group.label} 技能`}
                </div>
                <span className="text-[12px] text-zinc-500">
                  {group.total} 个 · 已安装 {group.managed} · 本地 {group.local}
                </span>
                {group.env === "wsl" ? (
                  <span className="text-[12px] text-zinc-400">只读，仅检测与开关</span>
                ) : null}
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                {group.skills.map((skill) => {
                  const meta = ORIGIN_META[skill.origin] ?? ORIGIN_META.local!;
                  const hasUpdate = group.env === "windows" && updates.includes(skill.name);
                  return (
                    <button
                      key={skill.name}
                      type="button"
                      onClick={() => void openDetail(skill.name, group.env)}
                      className="flex min-h-[96px] flex-col gap-1.5 rounded-xl bg-white p-3 text-left ring-1 ring-black/[0.07] transition hover:ring-black/[0.16]"
                    >
                      <div className="flex items-center gap-2">
                        <span className={"h-1.5 w-1.5 shrink-0 rounded-full " + meta.dot} />
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-900">
                          {skill.name}
                        </span>
                        {hasUpdate ? (
                          <span className="shrink-0 rounded-full bg-amber-400/20 px-1.5 py-0.5 text-[11.5px] text-amber-800">
                            有更新
                          </span>
                        ) : null}
                        <span className={"shrink-0 rounded-full px-1.5 py-0.5 text-[11.5px] " + meta.chip}>
                          {meta.label}
                        </span>
                      </div>
                      <div className="line-clamp-2 text-[12px] leading-4 text-zinc-600">
                        {skill.description || "（无描述）"}
                      </div>
                      <div className="mt-auto flex items-center gap-2 text-[11.5px] text-zinc-400">
                        <span className="truncate">{skill.whenToUse}</span>
                        <span className="ml-auto shrink-0">{versionLabel(skill)}</span>
                      </div>
                    </button>
                  );
                })}
              </div>
              {!loading && group.skills.length === 0 ? (
                <p className="rounded-xl bg-black/[0.03] px-3 py-6 text-center text-[12px] text-zinc-500">
                  没有匹配的技能
                </p>
              ) : null}
            </section>
          ))}
        </div>
      </div>

      {selected ? (
        <div className="fixed inset-0 z-[70] flex justify-end bg-black/25" data-sheet-overlay="">
          <button
            type="button"
            aria-label="关闭详情"
            onClick={() => setSelected(null)}
            className="min-w-0 flex-1"
          />
          <aside
            className="relative flex h-full max-w-[96vw] shrink-0 flex-col bg-white shadow-2xl"
            style={{ width: sheetResize.width }}
          >
            {sheetResize.handle}
            <header className="flex items-start gap-3 border-b border-black/[0.06] px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-[15px] font-medium text-zinc-900">
                    {selected.name}
                  </span>
                  <span
                    className={
                      "shrink-0 rounded-full px-1.5 py-0.5 text-[11.5px] " +
                      (ORIGIN_META[selected.origin] ?? ORIGIN_META.local!).chip
                    }
                  >
                    {(ORIGIN_META[selected.origin] ?? ORIGIN_META.local!).label}
                  </span>
                  {selected.userEdited ? (
                    <span className="shrink-0 rounded-full bg-amber-400/20 px-1.5 py-0.5 text-[11.5px] text-amber-800">
                      本地已修改
                    </span>
                  ) : null}
                </div>
                <div className="mt-1 text-[12px] leading-4 text-zinc-500">{selected.description}</div>
                <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-[11.5px] text-zinc-400">
                  <span>{versionLabel(selected)}</span>
                  <span>更新于 {formatTime(selected.updatedAt)}</span>
                  <span>{selected.enabledBots} 个 Bot 启用</span>
                  {selected.source ? (
                    <span className="truncate">
                      {selected.source.kind === "authored"
                        ? `自建 · ${selected.authoredBy ?? "未知作者"}`
                        : `${sourceLabel(selected.source.kind)} · ${selected.source.url}`}
                    </span>
                  ) : null}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setSelected(null)}
                aria-label="关闭"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-900"
              >
                <XIcon size={15} />
              </button>
            </header>

            <div className="flex flex-wrap items-center gap-2 border-b border-black/[0.06] px-4 py-2">
              {selected.removable ? (
                <button
                  type="button"
                  onClick={() => void doUpdate(selected.name)}
                  disabled={busy !== null}
                  className="h-7 rounded-lg bg-zinc-900 px-2.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                >
                  {busy === "update:" + selected.name ? "更新中…" : "检查并更新"}
                </button>
              ) : null}
              {selected.removable ? (
                <button
                  type="button"
                  onClick={() => void doRollback(selected.name)}
                  disabled={busy !== null}
                  className="h-7 rounded-lg bg-black/[0.05] px-2.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.09] disabled:opacity-40"
                >
                  回滚到上一版
                </button>
              ) : null}
              {selected.editable ? (
                <button
                  type="button"
                  onClick={() => setEditing((value) => !value)}
                  className="h-7 rounded-lg bg-black/[0.05] px-2.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.09]"
                >
                  {editing ? "取消编辑" : "编辑正文"}
                </button>
              ) : null}
              {selected.removable ? (
                <button
                  type="button"
                  onClick={() => setConfirmRemove(selected.name)}
                  className="ml-auto flex h-7 items-center gap-1 rounded-lg px-2 text-[12px] text-rose-600 transition hover:bg-rose-500/10"
                >
                  <TrashIcon size={12} />
                  卸载
                </button>
              ) : null}
            </div>

            {confirmForce === selected.name ? (
              <div className="flex items-center gap-3 border-b border-amber-500/20 bg-amber-400/10 px-4 py-2 text-[12px] text-amber-800">
                <span className="min-w-0 flex-1">检测到本地修改，更新会覆盖当前正文。</span>
                <button
                  type="button"
                  onClick={() => void doUpdate(selected.name, true)}
                  disabled={busy !== null}
                  className="shrink-0 rounded-lg bg-amber-600 px-2.5 py-1 text-[12px] font-medium text-white disabled:opacity-40"
                >
                  强制更新
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmForce(null)}
                  className="shrink-0 text-amber-700"
                >
                  取消
                </button>
              </div>
            ) : null}

            {confirmRemove === selected.name ? (
              <div className="flex items-center gap-3 border-b border-rose-500/20 bg-rose-500/10 px-4 py-2 text-[12px] text-rose-700">
                <span className="min-w-0 flex-1">卸载后从技能库移除，目录与清单都会清理。</span>
                <button
                  type="button"
                  onClick={() => void doRemove(selected.name)}
                  disabled={busy !== null}
                  className="shrink-0 rounded-lg bg-rose-600 px-2.5 py-1 text-[12px] font-medium text-white disabled:opacity-40"
                >
                  确认卸载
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

            <div className="min-h-0 flex-1 overflow-y-auto thin-scroll p-4">
              {editing ? (
                <textarea
                  value={draft}
                  onChange={(event) => setDraft(event.target.value)}
                  spellCheck={false}
                  className="h-full min-h-[360px] w-full resize-none rounded-xl border border-black/[0.08] bg-[#fafafa] p-3 font-mono text-[12px] leading-5 text-zinc-900 focus:border-black/[0.18] focus:outline-none"
                />
              ) : (
                <pre className="whitespace-pre-wrap break-words font-sans text-[13px] leading-6 text-zinc-800">
                  {selected.body || "（正文为空）"}
                </pre>
              )}
            </div>

            {editing ? (
              <footer className="flex items-center justify-end gap-2 border-t border-black/[0.06] px-4 py-2.5">
                <button
                  type="button"
                  onClick={() => {
                    setDraft(selected.content);
                    setEditing(false);
                  }}
                  className="h-8 rounded-lg px-3 text-[12px] text-zinc-600 hover:bg-black/[0.05]"
                >
                  取消
                </button>
                <button
                  type="button"
                  onClick={() => void saveContent()}
                  disabled={busy !== null || draft === selected.content}
                  className="h-8 rounded-lg bg-zinc-900 px-3.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  {busy === "save:" + selected.name ? "保存中…" : "保存"}
                </button>
              </footer>
            ) : null}
          </aside>
        </div>
      ) : null}
    </div>
  );
}
