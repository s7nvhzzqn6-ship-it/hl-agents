import { Suspense, lazy, useCallback, useEffect, useState } from "react";
import type { BotUiDescriptor, BotSettingsView, CodeAgentProvider, CodeAgentProviderView, CodeAgentProvidersView, CodeAgentSettings, LearningConfigView, LearningTraceDetailView, LearningView } from "@hl/contracts";
import { type BotAvatarColor, type BotAvatarShape, type BotAvatarStyle } from "@hl/contracts";
import { api } from "../core/index.ts";
import { preloadPage } from "./app/chunk-preload.ts";
import { visibleSettingsTabs } from "./app/bot-settings-registry.ts";
import {
  workspaceEnvHint,
  workspaceEnvOptions,
  workspaceEnvShortLabel,
  workspacePathPlaceholder,
} from "./app/helpers.ts";
import { BotAvatar, defaultAvatar } from "./bot-avatar.tsx";
import { CheckIcon, FolderIcon, XIcon } from "./icons.tsx";
import { SoulTab } from "./bot-settings/soul-tab.tsx";
import { ToolsTab } from "./bot-settings/tools-tab.tsx";
const LearningTab = lazy(() => import("./bot-settings/learning-tab.tsx").then((m) => ({ default: m.LearningTab })));
import { DialogShell, Toggle } from "./dialog-shell.tsx";
import { useDirectoryPicker } from "./use-directory-picker.tsx";
const CodeAgentSessionDialog = lazy(() => import("./code-agent-panel.tsx").then((m) => ({ default: m.CodeAgentSessionDialog })));
const CodeAgentConfigDialog = lazy(() => import("./code-agent/config-dialog.tsx").then((m) => ({ default: m.CodeAgentConfigDialog })));
import { AvatarPicker } from "./avatar-picker.tsx";
import { RemoteBotTokenPanel } from "./app/remote-bot-token.tsx";

export type BotSettingsTab =
  | "general"
  | "tools"
  | "skills"
  | "connectors"
  | "mcp"
  | "codeAgent"
  | "soul"
  | "learning";

/** 目录地址模式：本地 / WSL / 远端目录(SSH) / 远端 Bot */
type DirMode = "windows" | "wsl" | "remote" | "remoteBot";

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
  onLifecycleChange,
  onOpenMcp,
  onOpenConnectors,
  presentation = "dialog",
}: {
  botId: string;
  initialTab?: BotSettingsTab;
  onClose: () => void;
  onSaved: () => void;
  onLifecycleChange?: (botId: string, status: string) => void;
  onOpenMcp: () => void;
  onOpenConnectors: () => void;
  presentation?: "dialog" | "page";
}) {
  const [view, setView] = useState<BotSettingsView | null>(null);
  const [name, setName] = useState("");
  const [avatarShape, setAvatarShape] = useState<BotAvatarShape>(
    () => defaultAvatar(botId).shape,
  );
  const [uiColor, setUiColor] = useState<string>("");
  const [avatarColor, setAvatarColor] = useState<BotAvatarColor>(
    () => defaultAvatar(botId).color,
  );
  const [avatarOpen, setAvatarOpen] = useState(false);
  const [group, setGroup] = useState("");
  const [groupOpen, setGroupOpen] = useState(false);
  const [purpose, setPurpose] = useState("");
  const [specialties, setSpecialties] = useState<string[]>([]);
  const [specialtyDraft, setSpecialtyDraft] = useState("");
  const [examples, setExamples] = useState<string[]>([]);
  const [notFor, setNotFor] = useState<string[]>([]);
  const [exampleDraft, setExampleDraft] = useState("");
  const [notForDraft, setNotForDraft] = useState("");
  const [autonomy, setAutonomy] = useState<"standard" | "cautious">("standard");
  const [lookAround, setLookAround] = useState(true);
  const [followUps, setFollowUps] = useState(true);
  const [workspace, setWorkspace] = useState("");
  const [workspaceEnv, setWorkspaceEnv] = useState<BotSettingsView["workspaceEnv"]>("windows");
  const [soul, setSoul] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [tab, setTab] = useState<BotSettingsTab>(initialTab);
  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);
  // 若 Bot 的 ui.settingsTabs 裁剪掉了当前 Tab，自动落到第一个可见 Tab。
  useEffect(() => {
    if (!view) return;
    const visible = visibleSettingsTabs(view.ui);
    if (visible.length && !visible.some((t) => t.key === tab)) {
      setTab(visible[0]!.key as BotSettingsTab);
    }
  }, [view, tab]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toolQuery, setToolQuery] = useState("");
  const [stepsDraft, setStepsDraft] = useState("16");
  const [toolsDraft, setToolsDraft] = useState("32");
  const [providers, setProviders] = useState<CodeAgentProvidersView>({
    windows: [],
    wsl: [],
    remote: [],
    hostPlatform: "",
    wslSupported: false,
    remoteSupported: true,
  });
  const [connections, setConnections] = useState<import("@hl/contracts").RemoteConnectionView[]>([]);
  const [skillEnv, setSkillEnv] = useState<"windows" | "wsl" | "remote">("windows");
  const [skillDirDraft, setSkillDirDraft] = useState("");
  const [refreshingSkills, setRefreshingSkills] = useState(false);
  const [providerError, setProviderError] = useState<string | null>(null);
  const [installing, setInstalling] = useState<string | null>(null);
  const [updatingProvider, setUpdatingProvider] = useState<string | null>(null);
  const [updateNotice, setUpdateNotice] = useState<string | null>(null);
  const [configProvider, setConfigProvider] = useState<CodeAgentProviderView | null>(null);
  const [sessionProvider, setSessionProvider] = useState<CodeAgentProviderView | null>(null);
  const [learning, setLearning] = useState<LearningView | null>(null);
  const [learningTrace, setLearningTrace] = useState<LearningTraceDetailView | null>(null);
  const [learningLoading, setLearningLoading] = useState(false);
  const [learningError, setLearningError] = useState<string | null>(null);
  const [learningBusy, setLearningBusy] = useState(false);
  const { pickDirectory, pickerDialog } = useDirectoryPicker();
  const envOptions = workspaceEnvOptions(
    view?.hostPlatform,
    view?.skillsWslSupported,
    view?.remoteSupported,
  );
  const [connectionId, setConnectionId] = useState<string>("");
  const [dirMode, setDirMode] = useState<DirMode>("windows");
  const [deploymentView, setDeploymentView] = useState<{
    deployment: { ownerNodeId?: string; connectionId?: string; workspace?: string };
    nodeOnline: boolean;
  } | null>(null);
  const [instances, setInstances] = useState<Array<{ instanceId: string; online: boolean; connectionId?: string }>>([]);
  const [remoteBotInstanceId, setRemoteBotInstanceId] = useState("");
  const [remoteBotWorkspace, setRemoteBotWorkspace] = useState("");
  const [canManageNodes, setCanManageNodes] = useState(false);
  const [tokenOpen, setTokenOpen] = useState(false);
  const [tokenInstance, setTokenInstance] = useState("");
  const [tokenBusy, setTokenBusy] = useState(false);
  const [issuedToken, setIssuedToken] = useState<{ instanceId: string; token: string } | null>(null);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [templateName, setTemplateName] = useState("");
  const [templateDesc, setTemplateDesc] = useState("");
  const [templateBusy, setTemplateBusy] = useState(false);

  async function saveAsTemplate(): Promise<void> {
    const name = templateName.trim();
    if (!name || templateBusy) return;
    setTemplateBusy(true);
    setError(null);
    try {
      await api.saveBotTemplate(botId, { name, description: templateDesc.trim() || undefined });
      setTemplateOpen(false);
      setTemplateName("");
      setTemplateDesc("");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally { setTemplateBusy(false); }
  }

  /** 当前工作区环境选中的远端连接 id */
  const activeConnectionId = connectionId || view?.workspaceConnectionId || connections[0]?.id || "";
  const pickerEnv: "windows" | "wsl" | "remote" = dirMode === "remoteBot" ? "remote" : dirMode;
  const remoteBotConnectionId = instances.find((item) => item.instanceId === remoteBotInstanceId)?.connectionId ?? "";

  const loadSettings = useCallback(() => {
    setLoadError(null);
    api
      .botSettings(botId)
      .then((loaded) => {
        setView(loaded);
        setSkillDirDraft("");
        setName(loaded.name);
        const fallback = defaultAvatar(botId);
        setAvatarShape(loaded.avatar?.shape ?? fallback.shape);
        setAvatarColor(loaded.avatar?.color ?? fallback.color);
        setUiColor(loaded.ui?.color ?? "");
        setAvatarOpen(false);
        setGroup(loaded.group ?? "");
        setPurpose(loaded.purpose ?? "");
        setSpecialties(loaded.specialties ?? []);
        setSpecialtyDraft("");
        setExamples(loaded.capability?.examples ?? []);
        setNotFor(loaded.capability?.notFor ?? []);
        setExampleDraft("");
        setNotForDraft("");
        setAutonomy(loaded.capability?.autonomy ?? "standard");
        setLookAround(loaded.capability?.proactive?.lookAround !== false);
        setFollowUps(loaded.capability?.proactive?.followUps !== false);
        setWorkspace(loaded.workspace);
        setWorkspaceEnv(loaded.workspaceEnv ?? "windows");
        setDirMode(loaded.workspaceEnv ?? "windows");
        setConnectionId(loaded.workspaceConnectionId ?? "");
        setSoul(loaded.soul);
        void api.remoteConnections().then((r) => setConnections(r.connections)).catch(() => undefined);
        void api.botDeployment(botId).then((result) => {
          setDeploymentView(result);
          if (result.deployment.ownerNodeId) {
            setDirMode("remoteBot");
            setRemoteBotInstanceId(result.deployment.ownerNodeId);
            setRemoteBotWorkspace(result.deployment.workspace ?? "");
          }
        }).catch(() => undefined);
      })
      .catch((caught) => {
        setLoadError(caught instanceof Error ? caught.message : String(caught));
      });
  }, [botId]);

  useEffect(() => {
    loadSettings();
  }, [loadSettings]);

  useEffect(() => {
    let alive = true;
    void api.me().then((result) => {
      if (!alive) return;
      const role = result.principal?.role;
      setCanManageNodes(role === "owner" || role === "admin");
    }).catch(() => undefined);
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (dirMode !== "remoteBot") return;
    let alive = true;
    void api.nodes().then((result) => {
      if (!alive) return;
      setInstances(result.instances);
      setRemoteBotInstanceId((prev) => prev || result.instances[0]?.instanceId || "");
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [dirMode]);

  const loadLearning = useCallback(() => {
    setLearningLoading(true);
    setLearningTrace(null);
    setLearningError(null);
    api
      .learning(botId)
      .then(setLearning)
      .catch((caught) => {
        setLearningError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => setLearningLoading(false));
  }, [botId]);

  useEffect(() => {
    if (tab === "learning") loadLearning();
  }, [tab, loadLearning]);

  useEffect(() => {
    if (!view) return;
    setStepsDraft(String(view.maxSteps));
    setToolsDraft(String(view.maxToolCalls));
  }, [view?.maxSteps, view?.maxToolCalls]);

  function commitLimit(field: "maxSteps" | "maxToolCalls", raw: string): void {
    const min = field === "maxSteps" ? 1 : 0;
    const max = 999;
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

  function addSpecialty(): void {
    const value = specialtyDraft.trim().replace(/\s+/g, " ").slice(0, 24);
    if (!value) return;
    if (specialties.some((entry) => entry.toLowerCase() === value.toLowerCase())) {
      setSpecialtyDraft("");
      return;
    }
    if (specialties.length >= 8) {
      setError("专长标签最多 8 个");
      return;
    }
    const next = [...specialties, value];
    setSpecialties(next);
    setSpecialtyDraft("");
    void patch({ specialties: next });
  }

  function removeSpecialty(name: string): void {
    const next = specialties.filter((entry) => entry !== name);
    setSpecialties(next);
    void patch({ specialties: next });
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

  function availableSkillsFor(env: "windows" | "wsl" | "remote") {
    if (!view) return [];
    return env === "wsl"
      ? view.availableSkillsWsl
      : env === "remote"
        ? view.availableSkillsRemote
        : view.availableSkills;
  }

  function enabledSkillNamesFor(env: "windows" | "wsl" | "remote"): string[] {
    if (!view) return [];
    const explicit =
      env === "wsl"
        ? view.enabledSkillsWsl
        : env === "remote"
          ? view.enabledSkillsRemote
          : view.enabledSkills;
    return explicit ?? availableSkillsFor(env).map((skill) => skill.name);
  }

  function toggleSkill(name: string, enabled: boolean, env: "windows" | "wsl" | "remote" = "windows"): void {
    if (!view) return;
    const available = availableSkillsFor(env);
    const current =
      (env === "wsl"
        ? view.enabledSkillsWsl
        : env === "remote"
          ? view.enabledSkillsRemote
          : view.enabledSkills) ?? available.map((skill) => skill.name);
    const next = enabled
      ? Array.from(new Set([...current, name]))
      : current.filter((entry) => entry !== name);
    void patch(
      env === "wsl"
        ? { enabledSkillsWsl: next }
        : env === "remote"
          ? { enabledSkillsRemote: next }
          : { enabledSkills: next },
    );
  }

  function currentSkillDirs(): string[] {
    if (skillEnv === "wsl") return view?.skillDirsWsl ?? [];
    if (skillEnv === "remote") return view?.skillDirsRemote ?? [];
    return view?.skillDirs ?? [];
  }

  function skillDirPatch(next: string[]) {
    return skillEnv === "wsl"
      ? { skillDirsWsl: next }
      : skillEnv === "remote"
        ? { skillDirsRemote: next }
        : { skillDirs: next };
  }

  function addSkillDir(): void {
    const dir = skillDirDraft.trim();
    if (!view || !dir || currentSkillDirs().includes(dir)) {
      setSkillDirDraft("");
      return;
    }
    void patch(skillDirPatch([...currentSkillDirs(), dir]));
  }

  function removeSkillDir(dir: string): void {
    void patch(skillDirPatch(currentSkillDirs().filter((entry) => entry !== dir)));
  }

  async function refreshSkills(env: "windows" | "wsl" | "remote" = skillEnv): Promise<void> {
    setRefreshingSkills(true);
    setError(null);
    try {
      setView(await api.refreshBotSkills(botId, env));
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setRefreshingSkills(false);
    }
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
    purpose?: string;
    specialties?: string[];
    capability?: {
      examples: string[];
      notFor: string[];
      autonomy: "standard" | "cautious";
      proactive: { lookAround: boolean; followUps: boolean };
      profileAccess?: "basic" | "full";
    };
    workspace?: string;
    workspaceEnv?: BotSettingsView["workspaceEnv"];
    workspaceConnectionId?: string | null;
    model?: string;
    soul?: string;
    maxSteps?: number;
    maxToolCalls?: number;
    enabledTools?: string[];
    enabledSkills?: string[];
    enabledSkillsWsl?: string[];
    enabledSkillsRemote?: string[];
    skillDirs?: string[];
    skillDirsWsl?: string[];
    skillDirsRemote?: string[];
    enabledConnectors?: string[];
    enabledMcpServers?: string[];
    enabledMcpTools?: string[];
    reasoningEffort?: BotSettingsView["reasoningEffort"];
    codeAgent?: CodeAgentSettings | null;
    codeAgentCapabilities?: BotSettingsView["codeAgentCapabilities"];
    codeAgentCapabilitiesWsl?: BotSettingsView["codeAgentCapabilitiesWsl"];
    codeAgentCapabilitiesRemote?: BotSettingsView["codeAgentCapabilitiesRemote"];
    autoOpenRemoteDesktop?: boolean;
    learnFromDelegation?: boolean;
    ui?: BotUiDescriptor | null;
  }): Promise<void> {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await api.updateBotSettings(botId, input);
      setView(updated);
      if (
        input.skillDirs !== undefined ||
        input.skillDirsWsl !== undefined ||
        input.skillDirsRemote !== undefined
      ) {
        setSkillDirDraft("");
        // 目录变化后立即重扫，技能列表无需重新打开弹窗
        await refreshSkills(
          input.skillDirsWsl !== undefined
            ? "wsl"
            : input.skillDirsRemote !== undefined
              ? "remote"
              : "windows",
        );
      }
      // 只回填本次提交的字段，避免把其他 Tab 正在编辑的草稿覆盖掉。
      if (input.name !== undefined) setName(updated.name);
      if (input.avatar !== undefined) {
        const fallback = defaultAvatar(botId);
        setAvatarShape(updated.avatar?.shape ?? fallback.shape);
        setAvatarColor(updated.avatar?.color ?? fallback.color);
        setAvatarOpen(false);
      }
      if (input.group !== undefined) setGroup(updated.group ?? "");
      if (input.purpose !== undefined) setPurpose(updated.purpose ?? "");
      if (input.specialties !== undefined) setSpecialties(updated.specialties ?? []);
      if (input.capability !== undefined) {
        setExamples(updated.capability?.examples ?? []);
        setNotFor(updated.capability?.notFor ?? []);
        setAutonomy(updated.capability?.autonomy ?? "standard");
        setLookAround(updated.capability?.proactive?.lookAround !== false);
        setFollowUps(updated.capability?.proactive?.followUps !== false);
        setExampleDraft("");
        setNotForDraft("");
      }
      if (input.workspace !== undefined) setWorkspace(updated.workspace);
      if (input.workspaceEnv !== undefined) setWorkspaceEnv(updated.workspaceEnv);
      if (input.workspaceConnectionId !== undefined) {
        setConnectionId(updated.workspaceConnectionId ?? "");
      }
      if (input.soul !== undefined) setSoul(updated.soul);
      onSaved();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  /** 刷新远端 Bot 部署归属与在线状态 */
  function refreshDeployment(): Promise<void> {
    return api.botDeployment(botId).then((result) => {
      setDeploymentView(result);
    }).catch(() => undefined);
  }

  /** 切换目录地址模式：本地/WSL/远端目录互切时清空路径草稿，与原有行为一致 */
  function switchDirMode(next: DirMode): void {
    if (dirMode === next) return;
    setDirMode(next);
    if (next !== "remoteBot") setWorkspaceEnv(next);
    setWorkspace("");
    if (next === "remoteBot") setRemoteBotWorkspace("");
  }

  async function issueNodeToken(): Promise<void> {
    const id = tokenInstance.trim();
    if (!id || tokenBusy) return;
    setTokenBusy(true);
    setError(null);
    try {
      const result = await api.issueNodeToken(id);
      setIssuedToken(result);
      setTokenOpen(false);
      const list = await api.nodes();
      setInstances(list.instances);
      setRemoteBotInstanceId(id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setTokenBusy(false);
    }
  }

  /** 撤回远端 Bot，恢复原本机目录配置 */
  async function backToLocal(): Promise<void> {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      await api.undeployBot(botId);
      await refreshDeployment();
      const env = view?.workspaceEnv ?? "windows";
      setDirMode(env);
      setWorkspaceEnv(env);
      setWorkspace(view?.workspace ?? "");
      setRemoteBotWorkspace("");
      onSaved();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
    }
  }

  /** 目录地址保存统一走这里：按钮和 Enter 共用，按目录模式分支校验 */
  async function saveWorkspace(): Promise<void> {
    if (saving) return;
    if (dirMode === "remoteBot") {
      const ws = remoteBotWorkspace.trim();
      if (!ws) {
        setError("请填写远端 Bot 目录地址");
        return;
      }
      if (!ws.startsWith("/")) {
        setError("远端 Bot 目录必须是绝对路径，例如 /home/you/project");
        return;
      }
      if (!remoteBotInstanceId) {
        setError("请选择已接入的远端 Bot 实例");
        return;
      }
      setSaving(true);
      setError(null);
      try {
        await api.bindBotDeployment(botId, { instanceId: remoteBotInstanceId, workspace: ws });
        await refreshDeployment();
        onSaved();
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
      } finally {
        setSaving(false);
      }
      return;
    }
    if (!workspace.trim()) {
      setError("请填写工作目录");
      return;
    }
    if (dirMode === "remote") {
      if (!activeConnectionId) {
        setError("请先选择远端连接；若还没有，到「连接 → 远端主机 (SSH)」添加");
        return;
      }
    }
    await patch({
      workspace,
      workspaceEnv: dirMode,
      ...(dirMode === "remote" ? { workspaceConnectionId: activeConnectionId } : {}),
    });
    // 之前绑定过远端 Bot：切回本机目录后撤回部署，避免归属残留
    if (deploymentView?.deployment.ownerNodeId) {
      try {
        await api.undeployBot(botId);
        await refreshDeployment();
      } catch (caught) {
        setError(caught instanceof Error ? caught.message : String(caught));
      }
    }
  }

  async function changeLifecycle(action: "archive" | "restore"): Promise<void> {
    setSaving(true);
    setError(null);
    try {
      const result = action === "archive"
        ? await api.archiveBot(botId)
        : await api.restoreBot(botId);
      onLifecycleChange?.(botId, result.status);
      onClose();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setSaving(false);
      setConfirmArchive(false);
    }
  }

  const groupOptions = (view?.groups ?? []).filter((option) => {
    const query = group.trim().toLowerCase();
    return !query || option.toLowerCase().includes(query);
  });

  useEffect(() => {
    if (tab !== "codeAgent") return;
    let cancelled = false;
    setProviderError(null);
    api
      .codeAgents()
      .then((list) => {
        if (!cancelled) setProviders(list);
      })
      .catch((caught) => {
        if (!cancelled) {
          setProviderError(caught instanceof Error ? caught.message : String(caught));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [tab]);

  /** 各环境的 provider 列表 / 能力配置统一取值 */
  function providersFor(env: "windows" | "wsl" | "remote") {
    return env === "wsl" ? providers.wsl : env === "remote" ? providers.remote : providers.windows;
  }
  function capabilitiesFor(env: "windows" | "wsl" | "remote") {
    if (!view) return {};
    return env === "wsl"
      ? view.codeAgentCapabilitiesWsl
      : env === "remote"
        ? view.codeAgentCapabilitiesRemote
        : view.codeAgentCapabilities;
  }
  function capabilitiesPatch(
    env: "windows" | "wsl" | "remote",
    next: BotSettingsView["codeAgentCapabilities"],
  ) {
    return env === "wsl"
      ? { codeAgentCapabilitiesWsl: next }
      : env === "remote"
        ? { codeAgentCapabilitiesRemote: next }
        : { codeAgentCapabilities: next };
  }

  /** 重新检测：逐个 provider 按环境重测，再拉一次合并后的视图 */
  async function reloadProviders(): Promise<void> {
    setProviderError(null);
    try {
      const base = await api.codeAgents();
      const envs: Array<"windows" | "wsl" | "remote"> = ["windows"];
      if (base.wslSupported) envs.push("wsl");
      if (base.remoteSupported) envs.push("remote");
      await Promise.all(
        envs.flatMap((env) =>
          base[env].map((item) =>
            api.refreshCodeAgent(item.provider, env, env === "remote" ? activeConnectionId : undefined),
          ),
        ),
      );
      setProviders(await api.codeAgents());
    } catch (caught) {
      setProviderError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  /** 「检测更新」：对比 npm 最新版，有新版本就升级（pi 同时更新本体与桥接器） */
  async function updateProvider(provider: string, env: "windows" | "wsl" | "remote"): Promise<void> {
    setUpdatingProvider(provider + ":" + env);
    setUpdateNotice(null);
    setError(null);
    try {
      const result = await api.updateCodeAgent(
        provider,
        env,
        env === "remote" ? activeConnectionId : undefined,
      );
      setProviders((current) => ({
        ...current,
        [env]: current[env].map((item) =>
          item.provider === result.view.provider ? result.view : item,
        ),
      }));
      setUpdateNotice(
        `${result.view.label}（${workspaceEnvShortLabel(env, providers.hostPlatform)}）：${result.message}`,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "更新失败");
    } finally {
      setUpdatingProvider(null);
    }
  }

  async function installProvider(provider: string, env: "windows" | "wsl" | "remote"): Promise<void> {
    setInstalling(provider + ":" + env);
    setError(null);
    try {
      const connId = env === "remote" ? activeConnectionId : undefined;
      const result = await api.installCodeAgent(provider, env, connId);
      if (!result.ok) setError(result.message ?? "安装失败");
      const refreshed = await api.refreshCodeAgent(provider, env, connId);
      setProviders((current) => ({
        ...current,
        [env]: current[env].map((item) =>
          item.provider === refreshed.provider ? refreshed : item,
        ),
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : "安装失败");
    } finally {
      setInstalling(null);
    }
  }

  function selectProvider(provider: CodeAgentProvider | null): void {
    if (!view) return;
    if (provider === null) {
      void patch({ codeAgent: null });
      return;
    }
    const current = view.codeAgent;
    const providerView = providersFor(workspaceEnv).find((item) => item.provider === provider);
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

  /** 单个执行手的能力白名单：undefined 表示跟随全局默认，数组表示严格只用这些；按环境各存一份 */
  function setCodeAgentField(
    field: "tools" | "mcpServers" | "skills",
    value: string[] | undefined,
    env: "windows" | "wsl" | "remote" = "windows",
  ): void {
    const current = view?.codeAgent;
    if (!current) return;
    const all = capabilitiesFor(env) ?? {};
    const entry = { ...(all[current.provider] ?? {}) };
    if (value === undefined) delete entry[field];
    else entry[field] = value;
    const next = { ...all };
    if (entry.tools === undefined && entry.mcpServers === undefined && entry.skills === undefined) {
      delete next[current.provider];
    } else {
      next[current.provider] = entry;
    }
    void patch(capabilitiesPatch(env, next));
  }

  function toggleCodeAgentField(
    field: "tools" | "mcpServers" | "skills",
    name: string,
    enabled: boolean,
    all: string[],
    env: "windows" | "wsl" | "remote" = "windows",
  ): void {
    const provider = view?.codeAgent?.provider;
    if (!provider) return;
    const existing = capabilitiesFor(env)?.[provider]?.[field] ?? all;
    const next = enabled
      ? Array.from(new Set([...existing, name]))
      : existing.filter((entry) => entry !== name);
    setCodeAgentField(field, next, env);
  }

  function updateLearningConfig(patch: Partial<LearningConfigView>): void {
    setLearningBusy(true);
    setLearningError(null);
    api
      .updateLearningConfig(botId, patch)
      .then((config) => setLearning((current) => (current ? { ...current, config } : current)))
      .catch((caught) => {
        setLearningError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => setLearningBusy(false));
  }

  function rollbackLearningSoul(): void {
    setLearningBusy(true);
    setLearningError(null);
    api
      .rollbackLearningSoul(botId)
      .then(() => {
        loadLearning();
        loadSettings();
      })
      .catch((caught) => {
        setLearningError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => setLearningBusy(false));
  }

  function runLearningAction(task: () => Promise<unknown>, refresh = false): void {
    setLearningBusy(true);
    setLearningError(null);
    task()
      .then(() => {
        if (refresh) loadLearning();
      })
      .catch((caught) => {
        setLearningError(caught instanceof Error ? caught.message : String(caught));
      })
      .finally(() => setLearningBusy(false));
  }

  return (
    <DialogShell
      title="Bot 配置"
      subtitle="这个名字 Bot 的专属设置"
      onClose={onClose}
      tabs={visibleSettingsTabs(view?.ui).map((t) => ({ key: t.key, label: t.label }))}
      activeTab={tab}
      onTab={(key) => setTab(key as typeof tab)}
      presentation={presentation}
    >
      <Suspense fallback={<p className="py-10 text-center text-[12px] text-[var(--text-3)]">正在加载…</p>}>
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
                <div className="text-[11.5px] font-medium text-zinc-500">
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
            {/* 身份色：自定义 Bot 的头像身份色，覆盖按 id 哈希的默认色 */}
            <div className="mt-3 border-t border-black/[0.06] pt-3">
              <div className="text-[12px] text-zinc-600">身份色（自定义会覆盖默认头像色）</div>
              <div className="mt-1.5 flex flex-wrap items-center gap-2">
                {["#14b8a6", "#3b82f6", "#8b5cf6", "#f59e0b", "#ec4899", "#ef4444"].map((c) => (
                  <button
                    key={c}
                    type="button"
                    aria-label={`身份色 ${c}`}
                    onClick={() => { setUiColor(c); void patch({ ui: { ...(view?.ui ?? {}), color: c } }); }}
                    className={`h-6 w-6 rounded-full ring-2 transition ${uiColor === c ? "ring-zinc-900" : "ring-transparent hover:ring-zinc-300"}`}
                    style={{ background: c }}
                  />
                ))}
                {uiColor ? (
                  <button
                    type="button"
                    onClick={() => { setUiColor(""); void patch({ ui: null }); }}
                    className="h-6 rounded px-2 text-[11px] text-zinc-500 hover:bg-black/[0.04]"
                  >
                    恢复默认
                  </button>
                ) : null}
              </div>
            </div>
          </section>

          <section className="rounded-2xl bg-black/[0.04] p-4">
            <div className="text-[11.5px] font-medium text-zinc-500">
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
                <span className="text-[12px] text-zinc-600">职责说明</span>
                <div className="mt-1 flex gap-2">
                  <input
                    id="bot-purpose-input"
                    value={purpose}
                    onChange={(event) => setPurpose(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void patch({ purpose });
                      }
                    }}
                    spellCheck={false}
                    maxLength={200}
                    placeholder="例如：表格与数据整理、日程安排、资料检索"
                    className="h-9 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={() => void patch({ purpose })}
                    disabled={saving}
                    className="h-9 shrink-0 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    保存
                  </button>
                </div>
                <p className="mt-1 text-[12px] leading-4 text-zinc-400">
                  一句说明这个助理负责什么，主 Bot 选人时会参考。
                </p>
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
                      <div className="menu-popover absolute left-0 right-0 top-full z-20 mt-1 overflow-hidden py-1">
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
                <p className="mt-1 text-[12px] leading-4 text-zinc-400">
                  选择已有分组会立即保存；输入新名字后按回车或点保存。
                </p>
              </label>
            </div>
            <div className="mt-3 flex items-center gap-2 rounded-lg bg-black/[0.03] px-3 py-2 text-[12px] text-zinc-500">
              <span className="font-mono text-zinc-600">{botId}</span>
              <span>·</span>
              <span>上下文自动摘要</span>
            </div>
          </section>

          <section className="rounded-2xl bg-black/[0.04] p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <div className="text-[11.5px] font-medium text-zinc-500">团队定位</div>
                <div className="mt-1 text-[12px] leading-5 text-zinc-500">
                  主 Bot 的团队名册会带上职责与专长标签，用 @提及 或委派挑最合适的助理。
                </div>
              </div>
              <span className="text-[11px] text-zinc-400">{specialties.length}/8 个专长</span>
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              {specialties.length === 0 ? (
                <span className="text-[12px] text-zinc-400">还没有专长标签</span>
              ) : (
                specialties.map((tag) => (
                  <span
                    key={tag}
                    className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-[11.5px] font-medium text-zinc-700 ring-1 ring-black/[0.06]"
                  >
                    {tag}
                    <button
                      type="button"
                      aria-label={`移除专长 ${tag}`}
                      onClick={() => removeSpecialty(tag)}
                      disabled={saving}
                      className="flex h-4 w-4 items-center justify-center rounded-full text-zinc-400 transition hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-40"
                    >
                      <XIcon size={9} />
                    </button>
                  </span>
                ))
              )}
            </div>
            <div className="mt-2 flex gap-2">
              <input
                value={specialtyDraft}
                onChange={(event) => setSpecialtyDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    addSpecialty();
                  }
                }}
                disabled={saving || specialties.length >= 8}
                maxLength={24}
                placeholder="添加专长标签，如 代码调试、日程安排"
                aria-label="添加专长标签"
                className="h-9 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none disabled:opacity-50"
              />
              <button
                type="button"
                onClick={addSpecialty}
                disabled={saving || !specialtyDraft.trim() || specialties.length >= 8}
                className="h-9 shrink-0 rounded-lg border border-black/10 bg-white px-3 text-[12px] font-medium text-zinc-700 transition hover:bg-black/[0.04] disabled:cursor-not-allowed disabled:opacity-40"
              >
                添加
              </button>
            </div>
            <p className="mt-1 text-[11.5px] leading-4 text-zinc-400">
              最多 8 个标签，每个不超过 24 字符；回车或点添加立即保存。
            </p>
            <div className="mt-3 flex items-start justify-between gap-3 rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.06]">
              <div className="min-w-0">
                <div className="text-[12px] font-medium text-zinc-700">允许从委派任务中学习</div>
                <div className="mt-0.5 text-[11.5px] leading-4 text-zinc-500">
                  主 Bot/其他 Bot 委派来的任务完成后，允许沉淀专业知识、做事手册与技能；不会写你的个人事实，也不会自动改写人格。
                </div>
              </div>
              <Toggle
                checked={view?.learnFromDelegation ?? true}
                disabled={saving}
                label="允许从委派任务中学习"
                onChange={(next) => void patch({ learnFromDelegation: next })}
              />
            </div>
          </section>

          <section className="rounded-2xl bg-black/[0.04] p-4">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <div className="text-[11.5px] font-medium text-zinc-500">能力与边界</div>
                <div className="mt-1 text-[12px] leading-5 text-zinc-500">
                  告诉主助理什么时候该找你、什么时候不该找你；这些内容会进入自动选人目录。
                </div>
              </div>
            </div>

            <div className="mt-3">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-medium text-zinc-700">你可以这样找我</span>
                <span className="text-[11px] text-zinc-400">{examples.length}/5 个典型求助</span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {examples.length === 0 ? (
                  <span className="text-[12px] text-zinc-400">还没有示例，例如“帮我整理体检指标”</span>
                ) : (
                  examples.map((example) => (
                    <span key={example} className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-[11.5px] font-medium text-zinc-700 ring-1 ring-black/[0.06]">
                      {example}
                      <button
                        type="button"
                        aria-label={`移除示例 ${example}`}
                        disabled={saving}
                        onClick={() =>
                          void patch({
                            capability: {
                              examples: examples.filter((entry) => entry !== example),
                              notFor,
                              autonomy,
                              proactive: { lookAround, followUps },
                            },
                          })
                        }
                        className="flex h-4 w-4 items-center justify-center rounded-full text-zinc-400 transition hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-40"
                      >
                        <XIcon size={9} />
                      </button>
                    </span>
                  ))
                )}
              </div>
              <div className="mt-2 flex gap-2">
                <input
                  value={exampleDraft}
                  onChange={(event) => setExampleDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    const text = exampleDraft.trim().slice(0, 80);
                    if (!text || examples.length >= 5) return;
                    void patch({
                      capability: {
                        examples: [...examples, text],
                        notFor,
                        autonomy,
                        proactive: { lookAround, followUps },
                      },
                    });
                  }}
                  disabled={saving || examples.length >= 5}
                  maxLength={80}
                  placeholder="例如：帮我规划一次旅行、帮我记着这件事"
                  aria-label="添加典型求助"
                  className="h-9 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none disabled:opacity-50"
                />
                <button
                  type="button"
                  disabled={saving || !exampleDraft.trim() || examples.length >= 5}
                  onClick={() => {
                    const text = exampleDraft.trim().slice(0, 80);
                    if (!text || examples.length >= 5) return;
                    void patch({
                      capability: {
                        examples: [...examples, text],
                        notFor,
                        autonomy,
                        proactive: { lookAround, followUps },
                      },
                    });
                  }}
                  className="h-9 shrink-0 rounded-lg border border-black/10 bg-white px-3 text-[12px] font-medium text-zinc-700 transition hover:bg-black/[0.04] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  添加
                </button>
              </div>
            </div>

            <div className="mt-4">
              <div className="flex items-center justify-between">
                <span className="text-[12px] font-medium text-zinc-700">不太适合找我</span>
                <span className="text-[11px] text-zinc-400">{notFor.length}/5 条边界</span>
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {notFor.length === 0 ? (
                  <span className="text-[12px] text-zinc-400">可选：写清楚不接的事，减少误派</span>
                ) : (
                  notFor.map((entry) => (
                    <span key={entry} className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 text-[11.5px] text-zinc-600 ring-1 ring-black/[0.06]">
                      {entry}
                      <button
                        type="button"
                        aria-label={`移除边界 ${entry}`}
                        disabled={saving}
                        onClick={() =>
                          void patch({
                            capability: {
                              examples,
                              notFor: notFor.filter((item) => item !== entry),
                              autonomy,
                              proactive: { lookAround, followUps },
                            },
                          })
                        }
                        className="flex h-4 w-4 items-center justify-center rounded-full text-zinc-400 transition hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-40"
                      >
                        <XIcon size={9} />
                      </button>
                    </span>
                  ))
                )}
              </div>
              <div className="mt-2 flex gap-2">
                <input
                  value={notForDraft}
                  onChange={(event) => setNotForDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    const text = notForDraft.trim().slice(0, 80);
                    if (!text || notFor.length >= 5) return;
                    void patch({
                      capability: {
                        examples,
                        notFor: [...notFor, text],
                        autonomy,
                        proactive: { lookAround, followUps },
                      },
                    });
                  }}
                  disabled={saving || notFor.length >= 5}
                  maxLength={80}
                  placeholder="例如：不负责支付或转账"
                  aria-label="添加能力边界"
                  className="h-9 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-3 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none disabled:opacity-50"
                />
                <button
                  type="button"
                  disabled={saving || !notForDraft.trim() || notFor.length >= 5}
                  onClick={() => {
                    const text = notForDraft.trim().slice(0, 80);
                    if (!text || notFor.length >= 5) return;
                    void patch({
                      capability: {
                        examples,
                        notFor: [...notFor, text],
                        autonomy,
                        proactive: { lookAround, followUps },
                      },
                    });
                  }}
                  className="h-9 shrink-0 rounded-lg border border-black/10 bg-white px-3 text-[12px] font-medium text-zinc-700 transition hover:bg-black/[0.04] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  添加
                </button>
              </div>
            </div>

            <div className="mt-4">
              <div className="text-[12px] font-medium text-zinc-700">自主级别</div>
              <div className="mt-2 grid gap-2 sm:grid-cols-2">
                {([
                  { key: "standard" as const, title: "标准（推荐）", desc: "只读、记笔记、建提醒等低风险事直接做；对外发送、花钱、删除等先问你。" },
                  { key: "cautious" as const, title: "更谨慎", desc: "所有会产生副作用的动作都先问你，只自动做查询与总结。" },
                ]).map((option) => (
                  <button
                    key={option.key}
                    type="button"
                    disabled={saving}
                    onClick={() => {
                      if (autonomy === option.key) return;
                      setAutonomy(option.key);
                      void patch({ capability: { examples, notFor, autonomy: option.key, proactive: { lookAround, followUps } } });
                    }}
                    className={
                      "rounded-xl border px-3 py-2.5 text-left transition disabled:opacity-50 " +
                      (autonomy === option.key
                        ? "border-zinc-900 bg-white ring-1 ring-zinc-900"
                        : "border-black/[0.08] bg-white/60 hover:bg-white")
                    }
                  >
                    <div className="text-[12px] font-medium text-zinc-800">{option.title}</div>
                    <div className="mt-1 text-[11.5px] leading-4 text-zinc-500">{option.desc}</div>
                  </button>
                ))}
              </div>
              <p className="mt-1.5 text-[11.5px] leading-4 text-zinc-400">
                高风险动作始终需要你确认，不能通过这里放宽。
              </p>
            </div>

            <div className="mt-4 space-y-2">
              <div className="flex items-start justify-between gap-3 rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.06]">
                <div className="min-w-0">
                  <div className="text-[12px] font-medium text-zinc-700">只读巡视</div>
                  <div className="mt-0.5 text-[11.5px] leading-4 text-zinc-500">定时查看你的事，只生成建议，结果进入“今天”的简报，不直接弹通知。</div>
                </div>
                <Toggle
                  checked={lookAround}
                  disabled={saving}
                  label="只读巡视"
                  onChange={(next) => {
                    setLookAround(next);
                    void patch({ capability: { examples, notFor, autonomy, proactive: { lookAround: next, followUps } } });
                  }}
                />
              </div>
              <div className="flex items-start justify-between gap-3 rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.06]">
                <div className="min-w-0">
                  <div className="text-[12px] font-medium text-zinc-700">到期跟进</div>
                  <div className="mt-0.5 text-[11.5px] leading-4 text-zinc-500">到了约定跟进时间时，把这件事放进“今天”和简报。</div>
                </div>
                <Toggle
                  checked={followUps}
                  disabled={saving}
                  label="到期跟进"
                  onChange={(next) => {
                    setFollowUps(next);
                    void patch({ capability: { examples, notFor, autonomy, proactive: { lookAround, followUps: next } } });
                  }}
                />
              </div>
              <div className="flex items-start justify-between gap-3 rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.06]">
                <div className="min-w-0">
                  <div className="text-[12px] font-medium text-zinc-700">读取敏感个人档案</div>
                  <div className="mt-0.5 text-[11.5px] leading-4 text-zinc-500">关闭时只能读取称呼、语言、通用偏好等基础分区；开启后可读取健康、财务等敏感分区。</div>
                </div>
                <Toggle
                  checked={view?.capability?.profileAccess === "full"}
                  disabled={saving}
                  label="读取敏感个人档案"
                  onChange={(next) => {
                    void patch({
                      capability: {
                        examples,
                        notFor,
                        autonomy,
                        proactive: { lookAround, followUps },
                        profileAccess: next ? "full" : "basic",
                      },
                    });
                  }}
                />
              </div>
            </div>
          </section>

          <section className="rounded-2xl bg-black/[0.04] p-4">
            <div className="text-[11.5px] font-medium text-zinc-500">
              工作区
            </div>
            <div className="mt-2">
              {envOptions.length > 1 || canManageNodes ? (
                <div className="flex gap-1 rounded-xl bg-black/[0.05] p-1">
                  {envOptions.map(({ env, label }) => {
                    const active = dirMode === env;
                    return (
                      <button
                        key={env}
                        type="button"
                        onClick={() => switchDirMode(env)}
                        className={`h-7 flex-1 rounded-lg text-[12px] transition ${
                          active
                            ? "bg-white font-medium text-zinc-900 shadow-sm"
                            : "text-zinc-500 hover:text-zinc-800"
                        }`}
                      >
                        {label}
                      </button>
                    );
                  })}
                  {canManageNodes ? (
                    <button
                      type="button"
                      onClick={() => switchDirMode("remoteBot")}
                      className={`h-7 flex-1 rounded-lg text-[12px] transition ${
                        dirMode === "remoteBot"
                          ? "bg-white font-medium text-zinc-900 shadow-sm"
                          : "text-zinc-500 hover:text-zinc-800"
                      }`}
                    >
                      远端 Bot
                    </button>
                  ) : null}
                </div>
              ) : (
                <div className="text-[12px] text-zinc-500">
                  当前宿主：{envOptions[0]?.label ?? "本机"} 本机环境
                </div>
              )}
            </div>
            {dirMode === "remote" ? (
              <div className="mt-2">
                <label className="text-[12px] text-zinc-500" htmlFor="bot-remote-connection">
                  远端连接
                </label>
                <select
                  id="bot-remote-connection"
                  value={activeConnectionId}
                  onChange={(event) => {
                    setConnectionId(event.target.value);
                    setWorkspace("");
                  }}
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] text-zinc-900"
                >
                  {connections.length === 0 ? (
                    <option value="">请先在「连接 → 远端主机 (SSH)」添加远端连接</option>
                  ) : (
                    connections.map((conn) => (
                      <option key={conn.id} value={conn.id}>
                        {conn.name} · {conn.user}@{conn.host}:{conn.port}
                      </option>
                    ))
                  )}
                </select>
                <p className="mt-1 text-[11px] text-zinc-400">
                  服务器在「连接 → 远端主机 (SSH)」里增删。
                </p>
              </div>
            ) : null}
            {dirMode === "remoteBot" ? (
              <div className="mt-2">
                <label className="text-[12px] text-zinc-500" htmlFor="bot-remote-bot-instance">
                  远端 Bot 实例
                </label>
                <select
                  id="bot-remote-bot-instance"
                  value={remoteBotInstanceId}
                  onChange={(event) => setRemoteBotInstanceId(event.target.value)}
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] text-zinc-900"
                >
                  {instances.length === 0 ? (
                    <option value="">暂无已接入的远端 Bot 实例</option>
                  ) : (
                    instances.map((instance) => (
                      <option key={instance.instanceId} value={instance.instanceId}>
                        {instance.instanceId} · {instance.online ? "在线" : "离线"}
                      </option>
                    ))
                  )}
                </select>
                {deploymentView?.deployment.ownerNodeId ? (
                  <div className="mt-2 flex items-center gap-2 text-[12px] text-zinc-600">
                    <span className="font-mono">{deploymentView.deployment.ownerNodeId}</span>
                    <span className={deploymentView.nodeOnline ? "text-emerald-600" : "text-amber-600"}>
                      {deploymentView.nodeOnline ? "在线" : "离线"}
                    </span>
                  </div>
                ) : null}
                <RemoteBotTokenPanel
                  className="mt-2"
                  issuedToken={issuedToken}
                  tokenOpen={tokenOpen}
                  tokenInstance={tokenInstance}
                  onTokenInstance={setTokenInstance}
                  tokenBusy={tokenBusy}
                  onIssue={() => void issueNodeToken()}
                  onOpen={() => setTokenOpen(true)}
                />
              </div>
            ) : null}
            <div className="mt-2 flex gap-2">
              <div className="relative min-w-0 flex-1">
                <FolderIcon
                  size={13}
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500"
                />
                <input
                  id="bot-workspace-input"
                  aria-label="工作目录"
                  value={dirMode === "remoteBot" ? remoteBotWorkspace : workspace}
                  onChange={(event) => {
                    if (dirMode === "remoteBot") setRemoteBotWorkspace(event.target.value);
                    else setWorkspace(event.target.value);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      void saveWorkspace();
                    }
                  }}
                  spellCheck={false}
                  placeholder={
                    dirMode === "remoteBot"
                      ? "/home/you/project"
                      : workspacePathPlaceholder(workspaceEnv, view?.hostPlatform)
                  }
                  className="h-9 w-full min-w-0 rounded-lg border border-black/[0.08] bg-white pl-9 pr-3 font-mono text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
              </div>
              <button
                type="button"
                disabled={dirMode === "remote" ? !activeConnectionId : dirMode === "remoteBot" ? (!remoteBotInstanceId || !remoteBotConnectionId) : false}
                title={dirMode === "remote" && !activeConnectionId ? "请先选择远端连接" : dirMode === "remoteBot" && !remoteBotConnectionId ? "该远端实例未记录 SSH 连接，请手动填写目录" : undefined}
                onClick={() => {
                  const connId = dirMode === "remote" ? activeConnectionId : dirMode === "remoteBot" ? remoteBotConnectionId : undefined;
                  void pickDirectory(
                    pickerEnv,
                    dirMode === "remoteBot" ? remoteBotWorkspace : workspace,
                    view?.hostPlatform,
                    connId,
                  ).then((picked) => {
                    if (picked) {
                      if (dirMode === "remoteBot") setRemoteBotWorkspace(picked);
                      else setWorkspace(picked);
                    }
                  });
                }}
                className="h-9 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.05] disabled:cursor-not-allowed disabled:opacity-40"
              >
                浏览
              </button>
              <button
                type="button"
                onClick={() => void saveWorkspace()}
                disabled={
                  saving ||
                  (dirMode === "remoteBot"
                    ? !remoteBotWorkspace.trim() || !remoteBotInstanceId
                    : !workspace.trim() || (dirMode === "remote" && !activeConnectionId))
                }
                className="h-9 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.05] disabled:cursor-not-allowed disabled:opacity-40"
              >
                保存
              </button>
              <button
                type="button"
                onClick={() => setTemplateOpen((v) => !v)}
                className="h-9 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.05]"
              >
                {templateOpen ? "收起" : "另存为模板"}
              </button>
              {dirMode === "remoteBot" && deploymentView?.deployment.ownerNodeId ? (
                <button
                  type="button"
                  onClick={() => void backToLocal()}
                  disabled={saving}
                  className="h-9 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.05] disabled:cursor-not-allowed disabled:opacity-40"
                >
                  撤回
                </button>
              ) : null}
            </div>
            <p className="mt-2 text-[12px] leading-4 text-zinc-500">
              {dirMode === "remoteBot"
                ? "远端 Bot：本机只安排任务，由远端 Bot 处理并返回结果（执行链路完善中）。撤回后恢复原本机目录配置。"
                : workspaceEnvHint(workspaceEnv, view?.hostPlatform)}
              {dirMode !== "remoteBot" ? "多个 Bot 可指向同一目录，运行中不可切换。" : ""}
            </p>
            {pickerDialog}
            {templateOpen ? (
              <div className="mt-3 rounded-xl border border-black/[0.08] bg-white p-3">
                <div className="text-[12px] font-medium text-zinc-700">另存为 Bot 模板</div>
                <p className="mt-1 text-[11px] leading-4 text-zinc-500">保存当前模型、工具、Skills、MCP、连接器、人格等配置；不包含名字、头像和工作目录。</p>
                <input
                  value={templateName}
                  onChange={(event) => setTemplateName(event.target.value)}
                  placeholder="模板名称"
                  className="mt-2 h-9 w-full rounded-lg border border-black/[0.08] px-2 text-[12px]"
                />
                <input
                  value={templateDesc}
                  onChange={(event) => setTemplateDesc(event.target.value)}
                  placeholder="说明（可选）"
                  className="mt-2 h-9 w-full rounded-lg border border-black/[0.08] px-2 text-[12px]"
                />
                <div className="mt-2 flex gap-2">
                  <button type="button" onClick={() => void saveAsTemplate()} disabled={!templateName.trim() || templateBusy} className="h-8 rounded-lg bg-zinc-900 px-3 text-[12px] text-white disabled:opacity-40">{templateBusy ? "保存中…" : "保存模板"}</button>
                  <button type="button" onClick={() => setTemplateOpen(false)} className="h-8 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700">取消</button>
                </div>
              </div>
            ) : null}
          </section>

          <section className="rounded-2xl bg-black/[0.04] p-4">
            <div className="flex items-center justify-between">
              <span className="text-[11.5px] font-medium text-zinc-500">
                运行限制
              </span>
              <span className="text-[12px] text-zinc-500">修改后对新 Turn 生效</span>
            </div>
            <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="block rounded-xl bg-black/[0.03] px-3 py-2.5">
                <span className="text-[12px] text-zinc-600">最多 AI 轮数</span>
                <div className="mt-1 flex items-baseline gap-2">
                  <input
                    type="number"
                    min={1}
                    max={999}
                    value={stepsDraft}
                    disabled={saving || !view}
                    onChange={(event) => setStepsDraft(event.target.value)}
                    onBlur={() => commitLimit("maxSteps", stepsDraft)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") (event.target as HTMLInputElement).blur();
                    }}
                    className="h-8 w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[18px] text-zinc-900 focus:outline-none disabled:opacity-50"
                  />
                  <span className="shrink-0 text-[11.5px] text-zinc-500">1–999</span>
                </div>
              </label>
              <label className="block rounded-xl bg-black/[0.03] px-3 py-2.5">
                <span className="text-[12px] text-zinc-600">最多操作步数</span>
                <div className="mt-1 flex items-baseline gap-2">
                  <input
                    type="number"
                    min={0}
                    max={999}
                    value={toolsDraft}
                    disabled={saving || !view}
                    onChange={(event) => setToolsDraft(event.target.value)}
                    onBlur={() => commitLimit("maxToolCalls", toolsDraft)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") (event.target as HTMLInputElement).blur();
                    }}
                    className="h-8 w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[18px] text-zinc-900 focus:outline-none disabled:opacity-50"
                  />
                  <span className="shrink-0 text-[11.5px] text-zinc-500">0–999</span>
                </div>
              </label>
            </div>
          </section>

          <section className="rounded-2xl bg-black/[0.04] p-4">
            <div className="flex items-center justify-between gap-4">
              <div className="min-w-0">
                <div className="text-[11.5px] font-medium text-zinc-500">电脑操作</div>
                <p className="mt-1 text-[12px] leading-4 text-zinc-500">
                  该 Bot 使用电脑操作（截图、点击等）时，自动在工作区弹出远程桌面画面供实时观看。只读观看，不会代替你接管键鼠。
                </p>
              </div>
              <Toggle
                checked={view?.autoOpenRemoteDesktop ?? false}
                disabled={saving || !view}
                label="自动弹出远程桌面"
                onChange={(next) => void patch({ autoOpenRemoteDesktop: next })}
              />
            </div>
          </section>

          {botId !== "main" ? (
            <section className="rounded-2xl border border-rose-500/20 bg-rose-500/[0.03] p-4">
              <div className="text-[11.5px] font-medium text-rose-700/70">
                生命周期
              </div>
              {view?.status === "retired" ? (
                <div className="mt-3">
                  <p className="text-[12px] text-zinc-600">
                    该 Bot 已归档，不在对话列表中，也不会参与调度。所有数据仍完整保留。
                  </p>
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void changeLifecycle("restore")}
                    className="mt-3 rounded-lg border border-emerald-500/30 px-3 py-1.5 text-[12px] text-emerald-700 transition hover:bg-emerald-500/10 disabled:opacity-50"
                  >
                    恢复 Bot
                  </button>
                </div>
              ) : (
                <div className="mt-3">
                  <p className="text-[12px] text-zinc-600">
                    归档后该 Bot 不再出现在对话列表、无法被委派，名下启用的定时任务与工作流会被禁用。数据保留，可随时恢复。
                  </p>
                  {confirmArchive ? (
                    <div className="mt-3 flex flex-wrap items-center gap-2">
                      <span className="text-[12px] text-rose-700">确认归档？此操作可恢复。</span>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => void changeLifecycle("archive")}
                        className="rounded-lg bg-rose-600 px-3 py-1.5 text-[12px] text-white transition hover:bg-rose-700 disabled:opacity-50"
                      >
                        确认归档
                      </button>
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => setConfirmArchive(false)}
                        className="rounded-lg border border-black/10 px-3 py-1.5 text-[12px] text-zinc-600 transition hover:bg-black/5 disabled:opacity-50"
                      >
                        取消
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={saving}
                      onClick={() => setConfirmArchive(true)}
                      className="mt-3 rounded-lg border border-rose-500/30 px-3 py-1.5 text-[12px] text-rose-700 transition hover:bg-rose-500/10 disabled:opacity-50"
                    >
                      归档 Bot
                    </button>
                  )}
                </div>
              )}
            </section>
          ) : null}
        </div>
      ) : null}

      {tab === "tools" ? (
        <ToolsTab
          view={view}
          saving={saving}
          query={toolQuery}
          onQuery={setToolQuery}
          onAllTools={setAllTools}
          onToggle={toggleTool}
        />
      ) : null}

      {tab === "skills" ? (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <div className="text-[13px] font-medium text-zinc-900">启用技能</div>
              <div className="mt-0.5 text-[12px] text-zinc-500">
                启用后「名称 + 触发条件」进入 system prompt，正文由 Bot 用 skill_load 按需读取
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <span className="text-[12px] text-zinc-500">
                已启用{" "}
                {(skillEnv === "wsl"
                  ? view?.enabledSkillsWsl
                  : skillEnv === "remote"
                    ? view?.enabledSkillsRemote
                    : view?.enabledSkills)?.length ?? 0} / {availableSkillsFor(skillEnv).length}
              </span>
              <button
                type="button"
                onClick={() => void refreshSkills()}
                disabled={saving || refreshingSkills || !view}
                title="重新扫描当前环境的 Skills 目录"
                className="h-7 shrink-0 rounded-lg border border-black/10 px-2.5 text-[12px] text-zinc-700 transition hover:bg-black/[0.05] disabled:cursor-not-allowed disabled:opacity-40"
              >
                {refreshingSkills ? "刷新中…" : "刷新"}
              </button>
            </div>
          </div>

          {/* 各环境的技能库不同，扫描目录与开关各存一份；只展示宿主可用的环境 */}
          {envOptions.length > 1 ? (
            <div className="flex gap-1 rounded-xl bg-black/[0.05] p-1">
              {envOptions.map(({ env, label }) => {
                const active = skillEnv === env;
                return (
                  <button
                    key={env}
                    type="button"
                    onClick={() => {
                      setSkillEnv(env);
                      setSkillDirDraft("");
                    }}
                    className={`h-7 flex-1 rounded-lg text-[12px] transition ${
                      active
                        ? "bg-white font-medium text-zinc-900 shadow-sm"
                        : "text-zinc-500 hover:text-zinc-800"
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="text-[12px] text-zinc-500">
              当前宿主：{envOptions[0]?.label ?? "本机"} 本机环境
            </div>
          )}

          <section className="rounded-2xl bg-black/[0.04] p-4">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-zinc-900">专属扫描目录</div>
                <div className="mt-0.5 text-[12px] text-zinc-500">
                  只对当前 Bot 生效，与全局 Skills 扫描目录叠加；同名技能仍以全局为准
                </div>
              </div>
              <span className="shrink-0 text-[12px] text-zinc-500">
                {currentSkillDirs().length} 个目录
              </span>
            </div>
            <div className="mt-3 flex gap-2">
              <div className="relative min-w-0 flex-1">
                <FolderIcon className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-zinc-400" />
                <input
                  aria-label="添加技能目录"
                  value={skillDirDraft}
                  onChange={(event) => setSkillDirDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      addSkillDir();
                    }
                  }}
                  spellCheck={false}
                  placeholder={workspacePathPlaceholder(skillEnv, view?.hostPlatform, "skills")}
                  className="h-9 w-full min-w-0 rounded-lg border border-black/[0.08] bg-white pl-9 pr-3 font-mono text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
              </div>
              <button
                type="button"
                onClick={() => {
                  void pickDirectory(
                    skillEnv,
                    skillDirDraft || view?.workspace || "",
                    view?.hostPlatform,
                    activeConnectionId,
                  ).then((picked) => {
                    if (picked) setSkillDirDraft(picked);
                  });
                }}
                className="h-9 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.05]"
              >
                浏览
              </button>
              <button
                type="button"
                onClick={addSkillDir}
                disabled={saving || refreshingSkills || !skillDirDraft.trim()}
                className="h-9 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.05] disabled:cursor-not-allowed disabled:opacity-40"
              >
                添加
              </button>
            </div>
            {currentSkillDirs().length > 0 ? (
              <div className="mt-3 space-y-1">
                {currentSkillDirs().map((dir) => (
                  <div
                    key={dir}
                    className="flex items-center gap-2 rounded-lg bg-white px-2.5 py-1.5"
                  >
                    <span
                      className="min-w-0 flex-1 truncate font-mono text-[12px] text-zinc-700"
                      title={dir}
                    >
                      {dir}
                    </span>
                    <button
                      type="button"
                      onClick={() => removeSkillDir(dir)}
                      disabled={saving || refreshingSkills}
                      className="shrink-0 text-[12px] text-zinc-500 transition hover:text-zinc-900 disabled:opacity-40"
                    >
                      移除
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
            {pickerDialog}
          </section>

          {skillEnv === "wsl" || skillEnv === "remote" ? (
            <p className="text-[12px] text-zinc-500">
              {skillEnv === "remote"
                ? "远端技能从 SSH 服务器上的目录检测（只读）；在上面添加本 Bot 专属的远端目录，或把技能放到远端 home/.claude/skills。安装前请确认连接已配置。"
                : "WSL 技能从发行版内目录检测（只读）；上面是本 Bot 专属目录，全局目录在「能力 → Skills → WSL 扫描目录」里添加。"}
            </p>
          ) : null}

          {availableSkillsFor(skillEnv).length === 0 ? (
            <p className="rounded-xl bg-black/[0.03] px-3 py-6 text-center text-[12px] text-zinc-500">
              {skillEnv === "remote"
                ? "远端还没有检测到技能，请确认连接可用，或在上面添加本 Bot 专属的远端目录"
                : skillEnv === "wsl"
                  ? "WSL 里还没有检测到技能，请在上面添加本 Bot 专属目录，或到「能力 → Skills」添加 WSL 扫描目录"
                  : "技能库为空，请在上面添加本 Bot 专属目录，或到「能力 → Skills」安装技能 / 添加本地目录"}
            </p>
          ) : (
            <section className="overflow-hidden rounded-xl bg-black/[0.03]">
              <div className="p-1.5">
                {availableSkillsFor(skillEnv).map((skill) => (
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
                    <span className="hidden min-w-0 flex-1 truncate text-[12px] text-zinc-500 sm:block">
                      {skill.description || skill.whenToUse}
                    </span>
                    <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 text-[11.5px] text-zinc-500">
                      {skill.origin === "managed"
                        ? "已安装"
                        : skill.origin === "local"
                          ? "本地"
                          : "内置"}
                    </span>
                    <Toggle
                      checked={enabledSkillNamesFor(skillEnv).includes(skill.name)}
                      disabled={saving || !view}
                      label={skill.name}
                      onChange={(next) => toggleSkill(skill.name, next, skillEnv)}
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
                    <div className="mt-0.5 text-[12px] text-zinc-500">
                      选择该 Bot 可用的 MCP server；关闭后其工具不注入 runtime
                    </div>
                  </div>
                  <div className="flex items-center gap-2">
                    <span className="text-[12px] text-zinc-500">
                      已启用 {enabledCount} / {servers.length}
                    </span>
                    <button
                      type="button"
                      onClick={onOpenMcp}
                      onPointerEnter={() => void preloadPage("mcp")}
                      onFocus={() => void preloadPage("mcp")}
                      className="rounded-lg bg-black/[0.05] px-2.5 py-1 text-[12px] text-zinc-700 transition hover:bg-black/[0.09]"
                    >
                      全局管理
                    </button>
                  </div>
                </div>

                {servers.length === 0 ? (
                  <p className="rounded-xl bg-black/[0.03] px-3 py-6 text-center text-[12px] text-zinc-500">
                    全局没有启用中的 MCP server；在「能力 → MCP」添加并启用后即可在此选择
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
                            <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 font-mono text-[11.5px] text-zinc-500">
                              {server.transport}
                            </span>
                            <span className="shrink-0 text-[11.5px] text-zinc-500">
                              {server.toolCount} 个工具
                            </span>
                            <span className="min-w-0 flex-1 truncate text-[11.5px] text-zinc-400">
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
                                  <span className="hidden min-w-0 flex-1 truncate text-[12px] text-zinc-500 sm:block">
                                    {tool.description}
                                  </span>
                                  {tool.risk === "destructive" ? (
                                    <span className="shrink-0 rounded-full bg-rose-500/10 px-1.5 py-0.5 text-[11.5px] text-rose-700">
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
              <div className="mt-0.5 text-[12px] text-zinc-500">
                选择该 Bot 可用的连接器；关闭后其工具不注入该 Bot 的 runtime
              </div>
            </div>
            <button
              type="button"
              onClick={() => {
                onOpenConnectors();
              }}
              onPointerEnter={() => void preloadPage("connectors")}
              onFocus={() => void preloadPage("connectors")}
              className="rounded-lg bg-black/[0.05] px-2.5 py-1 text-[12px] text-zinc-700 transition hover:bg-black/[0.09]"
            >
              全局管理
            </button>
          </div>
          {(view?.availableConnectors ?? []).length === 0 ? (
            <p className="rounded-xl bg-black/[0.03] px-3 py-6 text-center text-[12px] text-zinc-500">
              全局没有启用中的连接器；在「能力 → 连接器」安装并信任启用后即可在此选择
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
                      <div className="mt-0.5 truncate text-[11.5px] text-zinc-500">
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
          {providers.windows.length === 0 ? (
            providerError ? (
              <div className="rounded-xl bg-black/[0.03] px-3 py-6 text-center text-[12px] text-zinc-500">
                <p className="text-rose-600">检测执行手失败：{providerError}</p>
                <button
                  type="button"
                  onClick={() => void reloadProviders()}
                  className="mt-2 rounded-lg border border-black/10 px-3 py-1 text-[12px] text-zinc-700 hover:bg-black/[0.04]"
                >
                  重试
                </button>
              </div>
            ) : (
              <p className="rounded-xl bg-black/[0.03] px-3 py-6 text-center text-[12px] text-zinc-500">
                正在检测…
              </p>
            )
          ) : (
            <section className="rounded-xl bg-black/[0.03] p-3">
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-zinc-900">执行手</div>
                  <div className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                    选择编码任务交给谁；宿主可用的环境分别安装与更新，当前 Bot 用{" "}
                    {workspaceEnvShortLabel(workspaceEnv, providers.hostPlatform)} 环境。
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void reloadProviders()}
                  className="shrink-0 rounded-lg bg-black/[0.06] px-2.5 py-1 text-[12px] text-zinc-700 transition hover:bg-black/[0.1] disabled:opacity-50"
                >
                  重新检测
                </button>
              </div>
              <div className="mt-2 space-y-1">
                <div
                  className={
                    "relative min-h-10 rounded-lg transition " +
                    (!view?.codeAgent ? "bg-white ring-1 ring-black/[0.09]" : "hover:bg-black/[0.04]")
                  }
                >
                  <button
                    type="button"
                    disabled={saving || !view}
                    onClick={() => selectProvider(null)}
                    aria-label="不使用执行手"
                    className="absolute inset-0 rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
                  />
                  <div className="pointer-events-none relative flex min-h-10 items-center gap-2.5 px-2.5 py-1.5">
                    <span
                      className={
                        "flex h-4 w-4 shrink-0 items-center justify-center rounded-full border " +
                        (!view?.codeAgent ? "border-zinc-900" : "border-black/25")
                      }
                    >
                      {!view?.codeAgent ? (
                        <span className="h-2 w-2 rounded-full bg-zinc-900" />
                      ) : null}
                    </span>
                    <span className="text-[13px] text-zinc-900">不使用（自己干）</span>
                  </div>
                </div>
                {providers.windows.map((windowsView) => {
                  const wslView = providers.wsl.find(
                    (item) => item.provider === windowsView.provider,
                  );
                  const remoteView = providers.remote.find(
                    (item) => item.provider === windowsView.provider,
                  );
                  const activeEnv: "windows" | "wsl" | "remote" = workspaceEnv;
                  const current = providersFor(activeEnv).find(
                    (item) => item.provider === windowsView.provider,
                  ) ?? windowsView;
                  const envs: Array<{
                    env: "windows" | "wsl" | "remote";
                    view: CodeAgentProviderView;
                  }> = [
                    { env: "windows", view: windowsView },
                    ...(wslView ? [{ env: "wsl" as const, view: wslView }] : []),
                    ...(remoteView ? [{ env: "remote" as const, view: remoteView }] : []),
                  ];
                  const active = view?.codeAgent?.provider === windowsView.provider;
                  const selectable = current.status === "ready";
                  const statusChip = (status: CodeAgentProviderView["status"]): string =>
                    status === "ready"
                      ? "bg-emerald-500/10 text-emerald-700"
                      : status === "needs-auth"
                        ? "bg-amber-500/10 text-amber-700"
                        : status === "not-installed"
                          ? "bg-black/[0.06] text-zinc-500"
                          : "bg-rose-500/10 text-rose-700";
                  const statusLabel = (status: CodeAgentProviderView["status"]): string =>
                    status === "ready"
                      ? "就绪"
                      : status === "needs-auth"
                        ? "需登录"
                        : status === "not-installed"
                          ? "未安装"
                          : "异常";
                  return (
                    <div
                      key={windowsView.provider}
                      className={
                        "relative min-h-10 rounded-lg transition " +
                        (active ? "bg-white ring-1 ring-black/[0.09]" : "hover:bg-black/[0.04]")
                      }
                    >
                      <button
                        type="button"
                        disabled={saving || !view || !selectable}
                        onClick={() => selectProvider(windowsView.provider)}
                        aria-label={"使用 " + windowsView.label}
                        title={selectable ? undefined : "先安装并完成登录后才能选用"}
                        className="absolute inset-0 rounded-lg focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400 disabled:cursor-not-allowed"
                      />
                      {/* 上排状态、下排操作，窄屏自动换行而不是横向溢出 */}
                      <div className="pointer-events-none relative flex min-h-10 flex-col gap-1.5 px-2.5 py-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={
                              "mr-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border " +
                              (active ? "border-zinc-900" : "border-black/25")
                            }
                          >
                            {active ? <span className="h-2 w-2 rounded-full bg-zinc-900" /> : null}
                          </span>
                          <span className="text-[13px] font-medium text-zinc-900">
                            {windowsView.label}
                          </span>
                          {/* 各环境的安装状态并列；当前 Bot 用哪个环境就高亮哪个 */}
                          {envs.map(({ env, view: envView }) => (
                            <span
                              key={env}
                              title={`${workspaceEnvShortLabel(env, providers.hostPlatform)}：${
                                envView.binaryPath ?? envView.hint ?? statusLabel(envView.status)
                              }`}
                              className={
                                "shrink-0 rounded-full px-1.5 py-0.5 text-[11.5px] " +
                                statusChip(envView.status) +
                                (env === activeEnv
                                  ? " font-medium ring-2 ring-zinc-900/25"
                                  : " opacity-60")
                              }
                            >
                              {workspaceEnvShortLabel(env, providers.hostPlatform)}{" "}
                              {statusLabel(envView.status)}
                              {envView.version ? ` ${envView.version}` : ""}
                            </span>
                          ))}
                          <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 text-[11.5px] text-zinc-500">
                            当前：{workspaceEnvShortLabel(activeEnv, providers.hostPlatform)}
                          </span>
                        </div>
                        <div className="pointer-events-auto flex flex-wrap items-center gap-1.5 pl-[22px]">
                          {envs.map(({ env, view: envView }) =>
                            envView.status === "not-installed" ? (
                              <button
                                key={env}
                                type="button"
                                disabled={installing !== null}
                                onClick={() => void installProvider(windowsView.provider, env)}
                                title={`安装到 ${workspaceEnvShortLabel(env, providers.hostPlatform)}`}
                                className="rounded-lg bg-black/[0.06] px-2 py-1 text-[12px] text-zinc-700 hover:bg-black/[0.1] disabled:opacity-50"
                              >
                                {installing === windowsView.provider + ":" + env
                                  ? "安装中…"
                                  : `安装 ${workspaceEnvShortLabel(env, providers.hostPlatform)}`}
                              </button>
                            ) : (
                              <button
                                key={env}
                                type="button"
                                disabled={updatingProvider !== null || installing !== null}
                                onClick={() => void updateProvider(windowsView.provider, env)}
                                title={`检查 ${workspaceEnvShortLabel(env, providers.hostPlatform)} 环境的最新版本并更新`}
                                className="rounded-lg bg-black/[0.06] px-2 py-1 text-[12px] text-zinc-700 hover:bg-black/[0.1] disabled:opacity-50"
                              >
                                {updatingProvider === windowsView.provider + ":" + env
                                  ? "检查中…"
                                  : `更新 ${workspaceEnvShortLabel(env, providers.hostPlatform)}`}
                              </button>
                            ),
                          )}
                          <button
                            type="button"
                            onClick={() => setConfigProvider(windowsView)}
                            title="凭据、模型与能力默认值（全局生效）"
                            className="rounded-lg bg-black/[0.06] px-2 py-1 text-[12px] text-zinc-700 hover:bg-black/[0.1]"
                          >
                            配置默认值
                          </button>
                          <button
                            type="button"
                            onClick={() => setSessionProvider(windowsView)}
                            title="查看进行中的执行手会话"
                            className="rounded-lg bg-black/[0.06] px-2 py-1 text-[12px] text-zinc-700 hover:bg-black/[0.1]"
                          >
                            会话
                          </button>
                        </div>
                      </div>
                    </div>
                  );
                })}
                {updateNotice ? (
                  <p className="px-2.5 pb-1 pt-1 text-[12px] text-emerald-700" role="status">
                    {updateNotice}
                  </p>
                ) : null}
                {providersFor(workspaceEnv).every(
                  (provider) => provider.status !== "ready",
                ) ? (
                  <p className="px-2.5 pb-1 pt-1 text-[12px] text-zinc-500">
                    当前环境（{workspaceEnvShortLabel(workspaceEnv, providers.hostPlatform)}
                    ）还没有就绪的执行手：先安装并完成登录。
                  </p>
                ) : null}
              </div>
            </section>
          )}

              {view?.codeAgent ? (
                <div className="rounded-xl bg-black/[0.03] p-3">
                  <div className="text-[13px] font-medium text-zinc-900">权限</div>
                  <div className="mt-0.5 text-[12px] text-zinc-500">
                    只读档需执行手自身支持。
                  </div>
                  <div className="mt-2 flex gap-2">
                    {(["workspace-write", "read-only"] as const).map((mode) => {
                      const supported =
                        mode === "workspace-write" ||
                        (providersFor(workspaceEnv).find(
                          (item) => item.provider === view.codeAgent?.provider,
                        )?.supportsReadOnly ??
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
                      <div className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                        打开后 Skills、MCP、连接器不再注入，任务尽量派给执行手；read / write /
                        edit / bash 仍保留，供查看与确认。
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

              {(() => {
                const agent = view?.codeAgent;
                if (!agent) return null;
                const env = workspaceEnv;
                const meta = providersFor(env).find(
                  (entry) => entry.provider === agent.provider,
                );
                if (!meta) return null;
                const capabilities = capabilitiesFor(env);
                const groups: Array<{
                  field: "tools" | "mcpServers" | "skills";
                  title: string;
                  hint: string;
                  supported: boolean;
                  reason?: string;
                  options: Array<{ name: string; note?: string; badge?: string }>;
                }> = [
                  {
                    field: "tools",
                    title: "工具",
                    hint: "只允许执行手使用勾选的工具",
                    supported: (meta.tools ?? []).length > 0,
                    reason: "该执行手没有工具白名单开关",
                    options: (meta.tools ?? []).map((name) => ({ name })),
                  },
                  {
                    field: "mcpServers",
                    title: "MCP",
                    hint: "只把勾选的 MCP server 交给执行手，忽略它自己的 MCP 配置",
                    supported: meta.supportsMcp,
                    reason: meta.mcpUnsupportedReason ?? "该执行手不支持由宿主下发 MCP",
                    options: (view?.availableMcpServers ?? []).map((server) => ({
                      name: server.name,
                      note:
                        server.state === "connected" ? `${server.toolCount} 个工具` : "未连接",
                    })),
                  },
                  {
                    field: "skills",
                    title: "Skills",
                    hint: "默认全部关闭；打开开关才会把该技能目录交给执行手",
                    supported: meta.supportsSkills,
                    reason:
                      meta.skillsUnsupportedReason ??
                      "该执行手没有技能白名单开关，只能沿用自身配置",
                    // 技能按当前环境的技能库给选项（含该 Bot 的专属扫描目录）
                    options: availableSkillsFor(env).map((skill) => ({
                      name: skill.name,
                      note: skill.description || skill.whenToUse,
                      badge:
                        skill.origin === "managed"
                          ? "已安装"
                          : skill.origin === "local"
                            ? "本地"
                            : "内置",
                    })),
                  },
                ];
                return (
                  <div className="rounded-xl bg-black/[0.03] p-3">
                    <div className="text-[13px] font-medium text-zinc-900">能力范围</div>
                    <div className="mt-0.5 text-[12px] leading-relaxed text-zinc-500">
                      只约束执行手，不影响 Bot 自己的工具与技能。工具与 MCP 默认跟随「{meta.label}
                      」的全局配置；Skills 默认全部关闭，逐项打开才会注入。当前环境：
                      {workspaceEnvShortLabel(env, providers.hostPlatform)}。
                    </div>
                    <div className="mt-2 space-y-2">
                      {groups.map((group) => {
                        const all = group.options.map((option) => option.name);
                        const selected = capabilities?.[agent.provider]?.[group.field];
                        const strict = selected !== undefined;
                        return (
                          <div
                            key={group.field}
                            className="rounded-lg bg-white px-3 py-2.5 ring-1 ring-black/[0.06]"
                          >
                            <div className="flex items-start justify-between gap-3">
                              <div className="min-w-0">
                                <div className="text-[12px] font-medium text-zinc-800">
                                  {group.title}
                                </div>
                                <div className="mt-0.5 text-[11.5px] leading-relaxed text-zinc-500">
                                  {group.supported ? group.hint : group.reason}
                                </div>
                              </div>
                              {group.supported ? (
                                group.field === "skills" ? (
                                  <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 text-[11.5px] text-zinc-500">
                                    默认关闭
                                  </span>
                                ) : (
                                  <Toggle
                                    checked={strict}
                                    disabled={saving}
                                    label={"仅用所选" + group.title}
                                    onChange={(next) =>
                                      setCodeAgentField(group.field, next ? all : undefined, env)
                                    }
                                  />
                                )
                              ) : (
                                <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 text-[11.5px] text-zinc-500">
                                  不支持
                                </span>
                              )}
                            </div>
                            {group.supported && group.field === "skills" ? (
                              <div className="thin-scroll mt-2 max-h-80 space-y-0.5 overflow-y-auto border-t border-black/[0.06] pt-2 pr-1">
                                {group.options.length === 0 ? (
                                  <span className="text-[12px] text-zinc-500">
                                    暂无技能：当前 Bot 的 skills 目录里没有可选项
                                  </span>
                                ) : null}
                                {group.options.map((option) => {
                                  const checked = (selected ?? []).includes(option.name);
                                  return (
                                    <div
                                      key={option.name}
                                      className="flex items-center gap-3 rounded-lg px-2 py-1.5 transition hover:bg-black/[0.02]"
                                    >
                                      <span
                                        className="w-[124px] shrink-0 truncate text-[12px] text-zinc-900"
                                        title={option.name}
                                      >
                                        {option.name}
                                      </span>
                                      <span
                                        className="min-w-0 flex-1 truncate text-[12px] text-zinc-500"
                                        title={option.note}
                                      >
                                        {option.note || "—"}
                                      </span>
                                      {option.badge ? (
                                        <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-0.5 text-[11.5px] text-zinc-500">
                                          {option.badge}
                                        </span>
                                      ) : null}
                                      <Toggle
                                        checked={checked}
                                        disabled={saving}
                                        label={option.name}
                                        onChange={(next) =>
                                          toggleCodeAgentField(
                                            "skills",
                                            option.name,
                                            next,
                                            [],
                                            env,
                                          )
                                        }
                                      />
                                    </div>
                                  );
                                })}
                              </div>
                            ) : null}
                            {group.supported && strict && group.field !== "skills" ? (
                              <div className="thin-scroll mt-2 flex max-h-32 flex-wrap gap-1.5 overflow-y-auto border-t border-black/[0.06] pt-2 pr-1">
                                {group.options.length === 0 ? (
                                  <span className="text-[12px] text-zinc-500">
                                    暂无可选项：打开后执行手将完全不使用{group.title}
                                  </span>
                                ) : null}
                                {group.options.map((option) => {
                                  const checked = (selected ?? []).includes(option.name);
                                  return (
                                    <button
                                      key={option.name}
                                      type="button"
                                      disabled={saving}
                                      onClick={() =>
                                        toggleCodeAgentField(
                                          group.field,
                                          option.name,
                                          !checked,
                                          all,
                                          env,
                                        )
                                      }
                                      title={option.note}
                                      className={
                                        "flex items-center gap-1.5 rounded-lg px-2 py-1 text-[11.5px] transition disabled:opacity-50 " +
                                        (checked
                                          ? "bg-zinc-900 text-white"
                                          : "bg-black/[0.05] text-zinc-600 hover:bg-black/[0.09]")
                                      }
                                    >
                                      {checked ? <CheckIcon size={10} /> : null}
                                      {option.name}
                                    </button>
                                  );
                                })}
                              </div>
                            ) : null}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })()}
        </div>
      ) : null}

      {tab === "soul" ? (
        <SoulTab
          soul={soul}
          saved={view?.soul ?? ""}
          saving={saving}
          onSoul={setSoul}
          onSave={() => void patch({ soul })}
          onInsertBlock={insertSoulBlock}
        />
      ) : null}

      {tab === "learning" ? (
        <LearningTab
          view={learning}
          models={view?.models ?? []}
          trace={learningTrace}
          loading={learningLoading}
          busy={learningBusy}
          error={learningError}
          onRefresh={loadLearning}
          onConfig={updateLearningConfig}
          onRollback={rollbackLearningSoul}
          onTrace={(turnId) =>
            runLearningAction(() =>
              api.learningTrace(botId, turnId).then((result) => setLearningTrace(result.trace)),
            )
          }
          onRetireRule={(id) =>
            runLearningAction(() => api.retireLearningRule(botId, id), true)
          }
          onRetirePreference={(id) =>
            runLearningAction(() => api.retireLearningPreference(botId, id), true)
          }
          onRetryDead={(id) =>
            runLearningAction(() => api.retryLearningDeadLetter(botId, id), true)
          }
          onDeleteDead={(id) =>
            runLearningAction(() => api.deleteLearningDeadLetter(botId, id), true)
          }
          onRollbackSkill={(name) =>
            runLearningAction(() => api.skillRollback(name), true)
          }
        />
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
      </Suspense>
    </DialogShell>
  );
}

const SOUL_BLOCKS: Record<"role" | "voice" | "principle" | "boundary", string> = {
  role: "## 角色\n- 你负责…",
  voice: "## 表达\n- 先说结论，再给细节\n- 不确定就直说不确定",
  principle: "## 工作原则\n- 动手前先确认目标\n- 完成后报告结果与依据",
  boundary: "## 边界\n- 不执行未经确认的破坏性操作\n- 不编造事实",
};
