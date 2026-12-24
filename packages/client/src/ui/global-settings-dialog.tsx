import { lazy, memo, Suspense, useEffect, useRef, useState } from "react";
import type {
  BotSummary,
  HomeInfo,
  LanInfo,
  RemoteInfo,
  SettingsView,
  UpdateStatusView,
  WebMeta,
} from "@hl/contracts";
import { MODEL_PROVIDER_PRESETS, providerSupportsImages, type ModelProvider } from "@hl/contracts";
import { api } from "../core/index.ts";
import { preloadPage, type PageKey } from "./app/chunk-preload.ts";
import { useAppearance, type AccentPreset, type DensityMode, type ShellMode } from "./app/appearance.ts";
import { Segmented } from "./app/ui/controls.tsx";
import {
  loadVoiceSettings,
  saveVoiceSettings,
  type VoiceSettings,
} from "./app/helpers.ts";
import { BotAvatar } from "./bot-avatar.tsx";
import { DialogShell, useDialogLayer } from "./dialog-shell.tsx";
import { InboxPanel } from "./inbox-panel.tsx";
import { ResizablePanel } from "./dialog-resize.tsx";
import { FrpSection } from "./global-settings/frp-section.tsx";
import { ComputerSection } from "./global-settings/computer-section.tsx";
import { VoiceSection } from "./global-settings/voice-section.tsx";
import { GeneralSection } from "./global-settings/general-section.tsx";
import { RemoteConnectionsSection } from "./global-settings/remote-connections-section.tsx";
import { RemoteBotInstancesSection } from "./global-settings/remote-bot-instances-section.tsx";
import { TemplatesSection } from "./global-settings/templates-section.tsx";
import { GatewaySection } from "./global-settings/gateway-section.tsx";
import { t } from "./i18n/index.ts";
import { UsageSection } from "./global-settings/usage-section.tsx";
import { LogsSection } from "./global-settings/logs-section.tsx";
import { WechatSection } from "./global-settings/wechat-section.tsx";
import { PwaSection } from "./global-settings/pwa-section.tsx";
import { providerLabel, providerPreset } from "./ui-utils.ts";
import {
  CheckIcon,
  ChevronDownIcon,
  LogOutIcon,
  PlusIcon,
  SearchIcon,
  SparkleIcon,
  TrashIcon,
  WrenchIcon,
  XIcon,
} from "./icons.tsx";

// 资源分区常驻挂载后用 memo 挡住表单输入引起的父级重渲染。
const VaultPage = memo(lazy(() =>
  import("./vault-panel.tsx").then((module) => ({ default: module.VaultPage })),
));
const SkillsPage = memo(lazy(() =>
  import("./skills-panel.tsx").then((module) => ({ default: module.SkillsPage })),
));
const McpPage = memo(lazy(() =>
  import("./mcp-panel.tsx").then((module) => ({ default: module.McpPage })),
));
const ConnectorsPage = memo(lazy(() =>
  import("./connectors-panel.tsx").then((module) => ({ default: module.ConnectorsPage })),
));

const NOOP = (): void => undefined;

export type SettingsSection =
  | "general"
  | "appearance"
  | "gateway"
  | "models"
  | "usage"
  | "logs"
  | "data"
  | "vault"
  | "skills"
  | "mcp"
  | "connectors"
  | "computer"
  | "voice"
  | "wechat"
  | "pwa"
  | "inbox"
  | "archived"
  | "templates"
  | "remote"
  | "remoteHosts"
  | "remoteBots"
  | "about";

const RESOURCE_SECTIONS = new Set<SettingsSection>(["vault", "skills", "mcp", "connectors", "inbox"]);

/** 设置导航：常用/能力/管理默认展开，远程与归档等低频项收进「更多设置」 */
const SETTINGS_NAV_GROUPS: Array<{
  id: string;
  label: string;
  advanced?: boolean;
  items: Array<{ key: SettingsSection; label: string }>;
}> = [
  {
    id: "common",
    label: "常用",
    items: [
      { key: "general", label: "通用" },
      { key: "appearance", label: "外观" },
      { key: "gateway", label: "Gateway 账号" },
      { key: "models", label: "模型" },
      { key: "computer", label: "电脑操作" },
      { key: "voice", label: "语音通话" },
      { key: "pwa", label: "手机端 / 通知" },
    ],
  },
  {
    id: "capability",
    label: "能力与集成",
    items: [
      { key: "vault", label: "保管库" },
      { key: "skills", label: "Skills" },
      { key: "mcp", label: "MCP" },
      { key: "connectors", label: "连接器" },
    ],
  },
  {
    id: "manage",
    label: "管理与数据",
    items: [
      { key: "usage", label: "用量" },
      { key: "logs", label: "运行日志" },
      { key: "data", label: "数据" },
      { key: "inbox", label: "收件箱" },
    ],
  },
  {
    id: "more",
    label: "远程与更多",
    advanced: true,
    items: [
      { key: "wechat", label: "个人微信" },
      { key: "remoteHosts", label: "远端主机 (SSH)" },
      { key: "remoteBots", label: "远端 Bot 实例" },
      { key: "remote", label: "远程连接" },
      { key: "templates", label: "模板" },
      { key: "archived", label: "已归档 Bot" },
      { key: "about", label: "关于" },
    ],
  },
];

const SETTINGS_ADVANCED_KEYS = new Set<SettingsSection>(
  SETTINGS_NAV_GROUPS.filter((group) => group.advanced).flatMap((group) =>
    group.items.map((item) => item.key),
  ),
);

/** 非资源分区的统一页头文案（资源分区保留各自的嵌入式页面头） */
const SETTINGS_SECTION_META: Record<SettingsSection, { title: string; subtitle: string }> = {
  general: {
    title: "通用设置",
    subtitle: "默认模型、运行默认值、工作区与界面偏好；大部分改动保存后对新 Bot 生效。",
  },
  appearance: {
    title: "外观",
    subtitle: "切换新壳/经典界面、界面密度与强调色；这些偏好仅保存在本机。",
  },
  gateway: {
    title: "Gateway 账号",
    subtitle: "配置 Gateway 地址、根证书，查看本机 Host 绑定/隧道状态，退出或切换账号并解绑本机。",
  },
  models: {
    title: "模型",
    subtitle: "管理模型供应商、API Key 与计费单价，并选择默认模型和备用模型。",
  },
  usage: {
    title: "用量与费用",
    subtitle: "查看模型调用量、缓存命中与按单价估算的费用；按天汇总趋势与模型/Bot 归因。",
  },
  logs: {
    title: "运行日志与诊断",
    subtitle: "宿主日志、每轮 token 指标、错误统计、工具输出与执行手日志都在本机。",
  },
  data: {
    title: "数据备份",
    subtitle: "导出或导入 host 数据、Bot 记忆/知识库与技能库；导入后需重启生效。",
  },
  vault: { title: "保管库", subtitle: "加密保存密钥、Token 与账号信息。" },
  skills: { title: "Skills", subtitle: "管理技能安装、扫描目录与启用状态。" },
  mcp: { title: "MCP", subtitle: "管理 MCP 服务器与连接配置。" },
  connectors: { title: "连接器", subtitle: "管理外部服务连接与 Bot 授权。" },
  computer: {
    title: "电脑操作",
    subtitle: "配置桌面截屏、鼠标键盘控制与远程桌面安全策略。",
  },
  voice: {
    title: "语音通话",
    subtitle: "配置实时语音服务、语音识别与合成；密钥只保存在本机，音频不落盘。",
  },
  wechat: {
    title: "个人微信",
    subtitle: "通过微信 iLink 网关连接个人微信，接收消息与任务通知。",
  },
  pwa: {
    title: "手机端 / 通知",
    subtitle: "把应用安装到手机主屏幕，并开启锁屏/后台的任务完成与审批通知。",
  },
  inbox: { title: "收件箱", subtitle: "查看主动建议与待处理消息。" },
  archived: {
    title: "已归档 Bot",
    subtitle: "已归档 Bot 不参与对话与调度；可在这里恢复或彻底删除。",
  },
  templates: {
    title: "模板",
    subtitle: "管理 Bot 模板与部署模板，快速复用已有配置。",
  },
  remoteHosts: {
    title: "远端主机 (SSH)",
    subtitle: "管理用于远程执行与远端 Bot 部署的 SSH 主机连接。",
  },
  remoteBots: {
    title: "远端 Bot 实例",
    subtitle: "把 Bot worker 部署到远程主机，并管理运行中的远端实例。",
  },
  remote: {
    title: "远程连接",
    subtitle: "配置云端映射与局域网访问，手机扫码即可从任意网络连接。",
  },
  about: {
    title: "关于",
    subtitle: "查看版本信息、检查更新与退出本机认证。",
  },
};

export function GlobalSettingsDialog({
  meta,
  onClose,
  onLogout,
  onChanged,
  onOpenInboxTurn,
  initialSection = "general",
  proactiveVersion = 0,
  proactiveBotId = "main",
  presentation = "dialog",
  onSectionChange,
}: {
  meta: WebMeta;
  onClose: () => void;
  onLogout: () => void;
  onChanged: () => void;
  presentation?: "dialog" | "page";
  onSectionChange?: (section: SettingsSection) => void;
  /** 收件箱里点「查看回复」：关掉设置并打开对应 Bot 的历史定位到该 turn */
  onOpenInboxTurn?: (botId: string, turnId?: string) => void;
  /** 打开时落在哪一分区。保管库 / Skills / MCP / 连接器 / 收件箱留在本窗口右侧。 */
  initialSection?: SettingsSection;
  /** 主动建议版本号；变化时刷新收件箱里的建议卡片。 */
  proactiveVersion?: number;
  /** 主 Bot；收件箱里的主动思考开关作用于它。 */
  proactiveBotId?: string;
  /** 保留给旧调用方；分区不再跳去主窗口。 */
  onOpenVault?: () => void;
  onOpenSkills?: () => void;
  onOpenMcp?: () => void;
  onOpenConnectors?: () => void;
}) {
  const [view, setView] = useState<SettingsView | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [section, setSection] = useState<SettingsSection>(initialSection);
  /** 分区搜索：按标签过滤左侧导航，命中后可直接跳转（Grok Build 风格设置搜索） */
  const [navQuery, setNavQuery] = useState("");
  /** 低频分区默认收起，避免设置侧栏一屏全是陌生选项 */
  const [navAdvancedOpen, setNavAdvancedOpen] = useState(false);
  /** 打开过的分区常驻挂载：切回来时保留滚动位置、已加载数据与页内状态 */
  const [visitedSections, setVisitedSections] = useState<ReadonlySet<SettingsSection>>(
    () => new Set<SettingsSection>([initialSection]),
  );
  const [archivedBots, setArchivedBots] = useState<BotSummary[]>([]);
  const [deletingBotId, setDeletingBotId] = useState<string | null>(null);
  const [deleteConfirm, setDeleteConfirm] = useState("");
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [deleteNotice, setDeleteNotice] = useState<string | null>(null);
  const [modelEditorOpen, setModelEditorOpen] = useState(false);
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);

  // 模型编辑草稿
  const [editingName, setEditingName] = useState<string | null>(null);
  const [mName, setMName] = useState("");
  const [mProvider, setMProvider] = useState<ModelProvider>("deepseek");
  const [mModel, setMModel] = useState("");
  const [mBaseUrl, setMBaseUrl] = useState("https://api.deepseek.com");
  const [mSupportsImages, setMSupportsImages] = useState(false);
  const [mContextWindow, setMContextWindow] = useState("");
  const [mInputPrice, setMInputPrice] = useState("");
  const [mCachePrice, setMCachePrice] = useState("");
  const [mOutputPrice, setMOutputPrice] = useState("");
  const [mPeakEnabled, setMPeakEnabled] = useState(false);
  const [mPeakInputPrice, setMPeakInputPrice] = useState("");
  const [mPeakCachePrice, setMPeakCachePrice] = useState("");
  const [mPeakOutputPrice, setMPeakOutputPrice] = useState("");
  const [mApiKey, setMApiKey] = useState("");
  const [mFallbackApiKeyRef, setMFallbackApiKeyRef] = useState("");
  const [mTesting, setMTesting] = useState(false);
  const [mTestResult, setMTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  // 通用默认值草稿
  const [gSteps, setGSteps] = useState("16");
  const [gTools, setGTools] = useState("32");
  const [gWorkspace, setGWorkspace] = useState("");
  const [gWorkspaceEnv, setGWorkspaceEnv] = useState<SettingsView["defaultWorkspaceEnv"]>("windows");
  const [gHostName, setGHostName] = useState("hl");
  const [gFontSize, setGFontSize] = useState<SettingsView["uiFontSize"]>("md");
  const [gTheme, setGTheme] = useState<SettingsView["uiTheme"]>("light");
  const [voice, setVoice] = useState<VoiceSettings>({ input: false, output: false });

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
  const [remoteLoading, setRemoteLoading] = useState(false);
  const [copied, setCopied] = useState<string | null>(null);
  const [backupBusy, setBackupBusy] = useState(false);
  const [backupNotice, setBackupNotice] = useState<string | null>(null);
  const backupInputRef = useRef<HTMLInputElement | null>(null);
  const modelPanelRef = useRef<HTMLDivElement | null>(null);
  // 捕获阶段登记到弹窗栈顶，Escape 只关模型编辑，焦点陷阱也离开下层设置壳
  useDialogLayer(modelEditorOpen, () => setModelEditorOpen(false), modelPanelRef, true);

  function applyView(next: SettingsView): void {
    setView(next);
    setGSteps(String(next.maxSteps));
    setGTools(String(next.maxToolCalls));
    setGWorkspace(next.defaultWorkspace);
    setGWorkspaceEnv(next.defaultWorkspaceEnv ?? "windows");
    setGHostName(next.hostName);
    setGFontSize(next.uiFontSize);
    setGTheme(next.uiTheme);
  }

  useEffect(() => {
    setVoice(loadVoiceSettings());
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

  // 外部再次指定分区（例如从 Bot 设置跳「连接器」）时切过去，并标记为已访问
  useEffect(() => {
    setSection(initialSection);
    setVisitedSections((current) =>
      current.has(initialSection) ? current : new Set(current).add(initialSection),
    );
  }, [initialSection]);

  useEffect(() => {
    if (SETTINGS_ADVANCED_KEYS.has(section)) setNavAdvancedOpen(true);
  }, [section]);

  useEffect(() => {
    if (SETTINGS_ADVANCED_KEYS.has(initialSection)) setNavAdvancedOpen(true);
  }, [initialSection]);

  function goSection(next: SettingsSection): void {
    setSection(next);
    setError(null);
    setVisitedSections((current) => (current.has(next) ? current : new Set(current).add(next)));
    onSectionChange?.(next);
  }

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
      if (input.uiTheme !== undefined) setGTheme(updated.uiTheme);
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
    if (section === "archived") {
      void api.archivedBots().then(setArchivedBots).catch(() => undefined);
    }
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
    setMSupportsImages(providerSupportsImages("deepseek"));
    setMContextWindow("");
    setMInputPrice("");
    setMCachePrice("");
    setMOutputPrice("");
    setMPeakEnabled(false);
    setMPeakInputPrice("");
    setMPeakCachePrice("");
    setMPeakOutputPrice("");
    setMApiKey("");
    setMFallbackApiKeyRef("");
    setMTestResult(null);
  }

  function beginEdit(entry: SettingsView["models"][number]): void {
    setEditingName(entry.name);
    setMName(entry.name);
    setMProvider(entry.provider);
    setMModel(entry.model);
    setMBaseUrl(entry.baseUrl);
    setMSupportsImages(entry.supportsImages);
    setMContextWindow(entry.contextWindow ? String(entry.contextWindow) : "");
    setMInputPrice(entry.pricing ? String(entry.pricing.inputPerMillion) : "");
    setMCachePrice(entry.pricing?.cacheReadPerMillion !== undefined ? String(entry.pricing.cacheReadPerMillion) : "");
    setMOutputPrice(entry.pricing ? String(entry.pricing.outputPerMillion) : "");
    setMPeakEnabled(Boolean(entry.pricing?.peak));
    setMPeakInputPrice(entry.pricing?.peak ? String(entry.pricing.peak.inputPerMillion) : "");
    setMPeakCachePrice(entry.pricing?.peak?.cacheReadPerMillion !== undefined ? String(entry.pricing.peak.cacheReadPerMillion) : "");
    setMPeakOutputPrice(entry.pricing?.peak ? String(entry.pricing.peak.outputPerMillion) : "");
    setMApiKey("");
    setMFallbackApiKeyRef(entry.fallbackApiKeyRef ?? "");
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
    const inputPrice = mInputPrice.trim();
    const outputPrice = mOutputPrice.trim();
    const cachePrice = mCachePrice.trim();
    if (Boolean(inputPrice) !== Boolean(outputPrice)) {
      setError("输入与输出单价需要同时填写，或都留空");
      return;
    }
    const readPrice = (raw: string, label: string): number | undefined => {
      if (!raw) return undefined;
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0) {
        throw new Error(label + "需要是非负数字（每百万 token）");
      }
      return value;
    };
    let pricing: import("@hl/contracts").UsagePricing | undefined;
    try {
      if (inputPrice && outputPrice) {
        pricing = {
          inputPerMillion: readPrice(inputPrice, "输入单价")!,
          outputPerMillion: readPrice(outputPrice, "输出单价")!,
          ...(cachePrice ? { cacheReadPerMillion: readPrice(cachePrice, "缓存命中单价")! } : {}),
        };
        if (mPeakEnabled) {
          const peakInput = mPeakInputPrice.trim();
          const peakOutput = mPeakOutputPrice.trim();
          if (!peakInput || !peakOutput) {
            throw new Error("已开启高峰时段，请填写高峰的输入与输出单价");
          }
          const peakCache = mPeakCachePrice.trim();
          pricing.peak = {
            inputPerMillion: readPrice(peakInput, "高峰输入单价")!,
            outputPerMillion: readPrice(peakOutput, "高峰输出单价")!,
            ...(peakCache ? { cacheReadPerMillion: readPrice(peakCache, "高峰缓存命中单价")! } : {}),
          };
        }
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
      return;
    }
    const parsedContextWindow = mContextWindow.trim() ? Number(mContextWindow) : NaN;
    const contextWindow =
      Number.isFinite(parsedContextWindow) && parsedContextWindow >= 4_000
        ? Math.floor(parsedContextWindow)
        : undefined;
    const entry = {
      name,
      provider: mProvider,
      model,
      baseUrl,
      supportsImages: mSupportsImages,
      ...(contextWindow ? { contextWindow } : {}),
      ...(mApiKey.trim() ? { apiKey: mApiKey.trim() } : {}),
      // 备用 key：粘贴 vault 引用；空串明确清除（编辑已有条目时）
      fallbackApiKeyRef: mFallbackApiKeyRef.trim(),
      ...(pricing ? { pricing } : {}),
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
    if (!Number.isInteger(steps) || steps < 1 || steps > 999) {
      setError("每轮步数需为 1..999 的整数");
      return;
    }
    if (!Number.isInteger(tools) || tools < 0 || tools > 999) {
      setError("工具调用上限需为 0..999 的整数");
      return;
    }
    void patch({
      defaultMaxSteps: steps,
      defaultMaxToolCalls: tools,
      defaultWorkspace: gWorkspace.trim(),
      defaultWorkspaceEnv: gWorkspaceEnv,
      hostName: gHostName.trim(),
      uiFontSize: gFontSize,
      uiTheme: gTheme,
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

  const query = navQuery.trim().toLowerCase();
  const filteredGroups = SETTINGS_NAV_GROUPS.map((group) => ({
    ...group,
    items: query
      ? group.items.filter(
          (item) =>
            item.label.toLowerCase().includes(query) || item.key.toLowerCase().includes(query),
        )
      : group.items,
  })).filter((group) => group.items.length > 0);
  const hasNavMatch = filteredGroups.some((group) => group.items.length > 0);
  const advancedGroup = SETTINGS_NAV_GROUPS.find((group) => group.advanced);
  const visibleGroups = query
    ? filteredGroups
    : filteredGroups.filter((group) => !group.advanced || navAdvancedOpen);
  const sectionMeta = SETTINGS_SECTION_META[section];

  /** 悬停/聚焦先把分区 chunk 取回来，点开时不再闪空白 */
  const navPreload: Record<string, PageKey | undefined> = {
    vault: "vault",
    skills: "skills",
    mcp: "mcp",
    connectors: "connectors",
  };
  const warm = (key: string): void => {
    const page = navPreload[key];
    if (page) void preloadPage(page);
  };

  const urlRow = (text: string): React.ReactNode => (
    <div
      key={text}
      className="flex items-center gap-2 rounded-lg bg-white px-2.5 py-1.5 ring-1 ring-black/[0.07]"
    >
      <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-zinc-700" title={text}>
        {text}
      </span>
      <button
        type="button"
        onClick={() => void copy(text)}
        className="shrink-0 rounded-md bg-black/[0.05] px-2 py-1 text-[12px] text-zinc-600 transition hover:bg-black/[0.09] hover:text-zinc-900"
      >
        {copied === text ? "已复制" : "复制"}
      </button>
    </div>
  );

  return (
    <>
    <DialogShell
      title="设置"
      subtitle="模型、能力、远程连接与本机数据"
      onClose={onClose}
      fill
      presentation={presentation}
    >
      <div className="settings-body flex min-h-0 flex-1 flex-row">
        <nav className="settings-nav thin-scroll" aria-label="设置分区">
          <div className="px-2 pb-1.5 pt-1">
            <div className="flex items-center gap-1.5 rounded-[var(--radius-sm)] border border-[var(--hairline)] bg-[var(--surface-2)] px-2">
              <SearchIcon size={13} className="shrink-0 text-[var(--text-3)]" />
              <input
                type="search"
                value={navQuery}
                onChange={(event) => setNavQuery(event.target.value)}
                placeholder={t("settings.search")}
                aria-label="搜索设置分区"
                className="h-7 min-w-0 flex-1 bg-transparent text-[12px] text-[var(--text-1)] outline-none placeholder:text-[var(--text-3)]"
              />
            </div>
          </div>
          {!hasNavMatch ? (
            <p className="px-3 py-4 text-center text-[12px] text-[var(--text-3)]">{t("settings.noMatch")}</p>
          ) : null}
          {visibleGroups.map((group, index) => (
            <div key={group.id} className="block">
              {index > 0 ? <div className="settings-nav-divider" aria-hidden="true" /> : null}
              <div className="settings-nav-group">{group.label}</div>
              {group.items.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  onPointerEnter={() => warm(item.key)}
                  onFocus={() => warm(item.key)}
                  onClick={() => {
                    goSection(item.key);
                  }}
                  aria-current={section === item.key ? "page" : undefined}
                  className="settings-nav-item"
                >
                  {item.label}
                </button>
              ))}
            </div>
          ))}
          {!query && advancedGroup ? (
            <button
              type="button"
              className="settings-nav-more"
              aria-expanded={navAdvancedOpen}
              onClick={() => setNavAdvancedOpen((open) => !open)}
            >
              <ChevronDownIcon
                size={11}
                className={"shrink-0 transition " + (navAdvancedOpen ? "rotate-180" : "")}
              />
              {navAdvancedOpen ? "收起更多设置" : `更多设置 (${advancedGroup.items.length})`}
            </button>
          ) : null}
        </nav>

        <div
          className={
            RESOURCE_SECTIONS.has(section)
              ? "flex min-h-0 min-w-0 flex-1 flex-col"
              : "hidden"
          }
        >
          {error ? (
            <div className="shrink-0 border-b border-rose-500/25 bg-rose-500/10 px-4 py-2 text-[12px] text-rose-700">
              {error}
            </div>
          ) : null}
          <Suspense
            fallback={
              <div className="flex flex-1 items-center justify-center text-[13px] text-zinc-500">
                正在打开…
              </div>
            }
          >
            {visitedSections.has("vault") ? (
              <div className={section === "vault" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
                <VaultPage embedded onClose={NOOP} onError={setError} />
              </div>
            ) : null}
            {visitedSections.has("skills") ? (
              <div className={section === "skills" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
                <SkillsPage embedded onClose={NOOP} onError={setError} active={section === "skills"} />
              </div>
            ) : null}
            {visitedSections.has("mcp") ? (
              <div className={section === "mcp" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
                <McpPage embedded onClose={NOOP} onError={setError} active={section === "mcp"} />
              </div>
            ) : null}
            {visitedSections.has("connectors") ? (
              <div className={section === "connectors" ? "flex min-h-0 min-w-0 flex-1 flex-col" : "hidden"}>
                <ConnectorsPage embedded onClose={NOOP} onError={setError} />
              </div>
            ) : null}
            {section === "inbox" ? (
              <InboxPanel
                embedded
                refreshToken={proactiveVersion}
                proactiveBotId={proactiveBotId}
                onClose={onClose}
                onError={setError}
                onOpenTurn={(botId, turnId) => {
                  onClose();
                  onOpenInboxTurn?.(botId, turnId);
                }}
              />
            ) : null}
          </Suspense>
        </div>
        <div
          className={
            RESOURCE_SECTIONS.has(section)
              ? "hidden"
              : "flex min-h-0 min-w-0 flex-1 flex-col"
          }
        >
          <div className="shrink-0 border-b border-[var(--hairline)] bg-[var(--surface-1)] px-4 py-3 sm:px-6 sm:py-4">
            <div className="mx-auto w-full max-w-3xl">
              <h2 className="text-[17px] font-semibold tracking-tight text-[var(--text-1)]">
                {sectionMeta.title}
              </h2>
              <p className="mt-0.5 text-[12px] leading-5 text-[var(--text-3)]">
                {sectionMeta.subtitle}
              </p>
            </div>
          </div>
          <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
            <div className="settings-content mx-auto w-full max-w-3xl space-y-4 px-4 py-4 pb-[max(20px,env(safe-area-inset-bottom))] sm:px-6 sm:py-5">
          {/* 模型：多供应商条目 */}
          {section === "models" ? (
            <>
              <div className="flex items-start justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[11.5px] font-medium text-zinc-500">
                    模型
                  </div>
                  <p className="mt-1 text-[12px] text-zinc-500">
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
                      <span className="text-[12px] font-medium text-zinc-500">
                        {providerLabel(provider)}
                      </span>
                      <span className="text-[11.5px] tabular-nums text-zinc-400">{entries.length}</span>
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
                                <div className="mt-1 truncate font-mono text-[11.5px] text-zinc-500">
                                  {entry.model} · {entry.baseUrl}
                                </div>
                              </div>
                              <div className="flex shrink-0 items-center gap-1">
                                {!active ? (
                                  <button
                                    type="button"
                                    onClick={() => void patch({ model: entry.name })}
                                    disabled={saving}
                                    className="rounded-md px-1.5 py-1 text-[11.5px] text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800 disabled:opacity-40"
                                  >
                                    设为默认
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  onClick={() => beginEdit(entry)}
                                  aria-label={"编辑模型 " + entry.name}
                                  title="编辑"
                                  className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-black/[0.05] hover:text-zinc-800"
                                >
                                  <WrenchIcon size={12} />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void removeModel(entry.name)}
                                  disabled={saving || (view?.models.length ?? 0) <= 1}
                                  className="flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-rose-500/10 hover:text-rose-600 disabled:cursor-not-allowed disabled:opacity-30"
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

              <section className="mt-4 rounded-xl bg-black/[0.03] p-4">
                <div className="text-[13px] font-medium text-zinc-900">备用模型</div>
                <div className="mt-0.5 text-[12px] text-zinc-500">
                  主模型请求失败且还没输出内容时，自动切换到备用模型；留空表示不降级。
                </div>
                <select
                  value={view?.fallbackModel ?? ""}
                  disabled={saving || !view}
                  onChange={(event) => void patch({ fallbackModel: event.target.value })}
                  className="mt-3 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[12px] text-zinc-900 focus:border-black/[0.18] focus:outline-none disabled:opacity-50"
                >
                  <option value="">不启用（单模型）</option>
                  {(view?.models ?? [])
                    .filter((entry) => entry.name !== view?.model)
                    .map((entry) => (
                      <option key={entry.name} value={entry.name}>
                        {entry.name} · {entry.model}
                      </option>
                    ))}
                </select>
              </section>
            </>
          ) : null}

          {/* 外观与界面密度 */}
          {section === "appearance" ? <AppearanceSection /> : null}

          {/* 通用配置 */}
          {section === "general" ? (
            <GeneralSection
              view={view}
              saving={saving}
              patch={patch}
              steps={gSteps}
              onSteps={setGSteps}
              tools={gTools}
              onTools={setGTools}
              workspace={gWorkspace}
              onWorkspace={setGWorkspace}
              workspaceEnv={gWorkspaceEnv}
              onWorkspaceEnv={setGWorkspaceEnv}
              hostName={gHostName}
              onHostName={setGHostName}
              fontSize={gFontSize}
              onFontSize={setGFontSize}
              uiTheme={gTheme}
              onTheme={(value) => {
                setGTheme(value);
                void patch({ uiTheme: value });
              }}
              voice={voice}
              onVoice={(value) => {
                setVoice(value);
                saveVoiceSettings(value);
                onChanged();
              }}
              onSave={saveGeneral}
              home={gHome}
              onHome={(value) => {
                setGHome(value);
                setHomeNotice(null);
              }}
              homeInfo={homeInfo}
              homeBusy={homeBusy}
              homeNotice={homeNotice}
              onSaveHome={() => void saveHome()}
              onRelaunch={() => void relaunchApp()}
            />
          ) : null}

          {/* 用量与费用 */}
          {section === "usage" ? <UsageSection /> : null}

          {/* 本地运行日志与诊断 */}
          {section === "logs" ? <LogsSection /> : null}

          {/* 电脑操作（computer_* 工具） */}
          {section === "computer" ? (
            <ComputerSection active={section === "computer"} onChanged={onChanged} />
          ) : null}

          {/* 语音通话（电话式全双工语音） */}
          {section === "voice" ? (
            <VoiceSection active={section === "voice"} onChanged={onChanged} />
          ) : null}

          {/* 个人微信（iLink）通道 */}
          {section === "wechat" ? <WechatSection active={section === "wechat"} /> : null}

          {/* 手机端 PWA 安装与通知 */}
          {section === "pwa" ? <PwaSection active={section === "pwa"} /> : null}

          {/* 数据备份 */}
          {section === "data" ? (
            <>
              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[11.5px] font-medium text-zinc-500">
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
                <div className="text-[11.5px] font-medium text-zinc-500">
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

          {/* 已归档 Bot */}
          {section === "archived" ? (
            <div className="space-y-3">
              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="text-[11.5px] font-medium text-zinc-500">
                  已归档 Bot
                </div>
                <p className="mt-1.5 text-[12px] leading-5 text-zinc-600">
                  归档的 Bot 不再出现在对话列表、不会被委派或调度，所有数据仍完整保留。恢复后可继续对话。
                </p>
              </section>
              {archivedBots.length === 0 ? (
                <p className="rounded-xl bg-black/[0.03] py-10 text-center text-[12px] text-zinc-500">
                  暂无已归档 Bot
                </p>
              ) : (
                archivedBots.map((bot) => (
                  <div
                    key={bot.id}
                    className="flex items-center gap-3 rounded-xl bg-black/[0.03] px-4 py-3"
                  >
                    <BotAvatar name={bot.name} seed={bot.id} avatar={bot.avatar} size={30} />
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] font-medium text-zinc-900">
                        {bot.name}
                      </div>
                      <div className="mt-0.5 truncate font-mono text-[12px] text-zinc-500">
                        {bot.id}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        void api.restoreBot(bot.id).then(() => {
                          void api.archivedBots().then(setArchivedBots).catch(() => undefined);
                          onChanged();
                        }).catch((caught) => {
                          setError(caught instanceof Error ? caught.message : String(caught));
                        });
                      }}
                      className="h-8 shrink-0 rounded-lg border border-emerald-500/30 px-3 text-[12px] text-emerald-700 transition hover:bg-emerald-500/10"
                    >
                      恢复
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setDeletingBotId(bot.id);
                        setDeleteConfirm("");
                        setDeleteNotice(null);
                      }}
                      className="h-8 shrink-0 rounded-lg border border-rose-500/30 px-3 text-[12px] text-rose-700 transition hover:bg-rose-500/10"
                    >
                      彻底删除
                    </button>
                  </div>
                ))
              )}

              {deletingBotId ? (
                <section className="rounded-xl border border-rose-500/25 bg-rose-500/[0.04] p-4">
                  <div className="text-[13px] font-medium text-rose-800">
                    彻底删除 {deletingBotId}
                  </div>
                  <p className="mt-1.5 text-[12px] leading-5 text-zinc-600">
                    这会永久删除该 Bot 的人格、记忆、知识库、笔记、对话记录、定时任务与工作流，<strong>不可恢复</strong>。
                    用户工作区里的文件不会被删除。
                  </p>
                  <label className="mt-3 block">
                    <span className="text-[12px] text-zinc-600">
                      请输入 Bot id <code className="font-mono text-zinc-900">{deletingBotId}</code> 以确认
                    </span>
                    <input
                      value={deleteConfirm}
                      onChange={(event) => setDeleteConfirm(event.target.value)}
                      disabled={deleteBusy}
                      className="mt-1.5 h-8 w-full rounded-lg border border-black/10 bg-white px-2 font-mono text-[12px] text-zinc-900 focus:border-rose-400 focus:outline-none"
                    />
                  </label>
                  {deleteNotice ? (
                    <p className="mt-2 text-[12px] text-emerald-700">{deleteNotice}</p>
                  ) : null}
                  <div className="mt-3 flex items-center gap-2">
                    <button
                      type="button"
                      disabled={deleteBusy || deleteConfirm !== deletingBotId}
                      onClick={() => {
                        setDeleteBusy(true);
                        setError(null);
                        void api.deleteBot(deletingBotId).then((result) => {
                          setDeleteNotice(
                            `已彻底删除 ${result.id}；用户工作区文件未改动。` +
                            (result.deletedScheduledTasks ? ` 清理定时任务 ${result.deletedScheduledTasks} 个。` : "") +
                            (result.deletedWorkflows ? ` 清理工作流 ${result.deletedWorkflows} 个。` : "") +
                            (result.deletedVaultItems ? ` 清理凭证 ${result.deletedVaultItems} 项。` : ""),
                          );
                          void api.archivedBots().then(setArchivedBots).catch(() => undefined);
                          onChanged();
                          setDeletingBotId(null);
                          setDeleteConfirm("");
                        }).catch((caught) => {
                          setError(caught instanceof Error ? caught.message : String(caught));
                        }).finally(() => setDeleteBusy(false));
                      }}
                      className="h-8 rounded-lg bg-rose-600 px-3 text-[12px] font-medium text-white transition hover:bg-rose-700 disabled:opacity-40"
                    >
                      {deleteBusy ? "删除中…" : "确认彻底删除"}
                    </button>
                    <button
                      type="button"
                      disabled={deleteBusy}
                      onClick={() => {
                        setDeletingBotId(null);
                        setDeleteConfirm("");
                      }}
                      className="h-8 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-600 transition hover:bg-black/5"
                    >
                      取消
                    </button>
                  </div>
                </section>
              ) : null}
            </div>
          ) : null}

          {/* 模板 */}
          {section === "templates" ? <TemplatesSection /> : null}

          {/* Gateway 账号 / 本机 Host 绑定 */}
          {section === "gateway" ? <GatewaySection /> : null}

          {/* 远端主机 (SSH) */}
          {section === "remoteHosts" ? <RemoteConnectionsSection /> : null}

          {/* 远端 Bot 实例 */}
          {section === "remoteBots" ? <RemoteBotInstancesSection /> : null}

          {/* 远程连接 */}
          {section === "remote" ? (
            <div className="space-y-3">
              <FrpSection />

              {remoteLoading && !remote ? (
                <p className="rounded-xl bg-black/[0.03] py-10 text-center text-[12px] text-zinc-500">
                  正在检测网络状态…
                </p>
              ) : null}

              {remote && !remote.enabled ? (
                <div className="rounded-xl border border-amber-500/30 bg-amber-400/10 p-4">
                  <div className="flex items-start gap-2.5">
                    <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border border-amber-600/50 text-[11.5px] text-amber-700">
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
                          <li>回到这里刷新状态或复制链接</li>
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
                      {lanInfo?.enabled
                        ? "已开启局域网监听 · 远程请通过 Gateway 用户入口登录"
                        : "已配置远程访问地址 · 手机请通过 Gateway 用户入口登录"}
                    </div>
                    <div className="flex items-center gap-2">
                      {lanInfo?.enabled ? (
                        <button
                          type="button"
                          onClick={() => void enableLan(false)}
                          disabled={lanBusy}
                          className="h-8 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-600 transition hover:bg-black/[0.04] disabled:opacity-50"
                        >
                          {lanBusy ? "处理中…" : "关闭局域网访问"}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        onClick={() => void loadRemote()}
                        className="h-8 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
                      >
                        刷新状态
                      </button>
                    </div>
                  </div>

                  <section className="rounded-xl bg-black/[0.03] p-4">
                    <div className="text-[11.5px] font-medium text-zinc-500">
                      访问方式
                    </div>
                    <p className="mt-1.5 text-[12px] leading-5 text-zinc-600">
                      手机或其它浏览器请打开 Gateway 用户入口（2026 端口），使用 Gateway 账号登录后进入你的电脑；旧的本地一次性配对链接/二维码已移除。
                    </p>
                    <div className="mt-2 space-y-1.5">{remote.urls.map((url) => urlRow(url))}</div>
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

              <p className="-mt-1 text-[12px] leading-4 text-zinc-500">
                主机名称、默认模型、每轮步数、工具上限与工作区请在「通用」页修改。
              </p>

              <section className="rounded-xl bg-black/[0.03] p-4">
                <div className="flex items-center justify-between gap-2">
                  <div>
                    <div className="text-[12px] text-zinc-700">版本与更新</div>
                    <p className="mt-0.5 text-[12px] text-zinc-500">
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
                  <div className="mt-2.5 flex flex-wrap items-center gap-2 text-[12px] leading-5 text-zinc-500">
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
                        className="rounded-lg bg-zinc-900 px-2.5 py-1 text-[12px] text-white transition hover:bg-zinc-700 disabled:opacity-50"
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
                  <p className="mt-0.5 text-[12px] text-zinc-500">退出后需要重新使用 Gateway 账号登录</p>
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
        <ResizablePanel
          storageKey="hl.dialog.size.model-editor"
          defaultWidth={672}
          panelRef={modelPanelRef}
          tabIndex={-1}
          role="dialog"
          aria-modal="true"
          aria-label={editingName ? "编辑模型" : "添加模型"}
          data-testid="model-editor"
          className="sheet flex max-h-[98dvh] max-w-[96vw] flex-col overflow-hidden outline-none"
        >
          <div className="flex shrink-0 items-start gap-3 border-b border-black/[0.07] px-5 py-4">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-black/[0.04] text-zinc-600">
              <WrenchIcon size={15} />
            </span>
            <div className="min-w-0 flex-1">
              <h3 className="text-[15px] font-semibold text-zinc-900">
                {editingName ? "编辑模型" : "添加模型"}
              </h3>
              <p className="mt-0.5 text-[12px] leading-4 text-zinc-500">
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

          {/* unslop-anything-ignore clickable-div */}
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
                <span className="text-[12px] text-zinc-500">提供商</span>
                <select
                  value={mProvider}
                  onChange={(event) => {
                    const provider = event.target.value as ModelProvider;
                    const preset = providerPreset(provider);
                    setMProvider(provider);
                    setMBaseUrl(preset.baseUrl);
                    setMSupportsImages(
                      providerSupportsImages(provider, mModel.trim() || preset.models[0] || ""),
                    );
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
                  className="mt-1 block truncate text-[11.5px] leading-4 text-zinc-400"
                  title={providerPreset(mProvider).hint}
                >
                  {providerPreset(mProvider).hint}
                </span>
              </label>

              <label className="block">
                <span className="text-[12px] text-zinc-500">名字（Bot 选用时的标识）</span>
                <input
                  value={mName}
                  onChange={(event) => setMName(event.target.value)}
                  spellCheck={false}
                  placeholder="如 快速模型"
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
              </label>

              <label className="block sm:col-span-2" data-model-combo>
                <span className="text-[12px] text-zinc-500">
                  模型 ID（下拉选预设，或直接输入供应商最新 ID）
                </span>
                <div className="relative mt-1">
                  <input
                    value={mModel}
                    onChange={(event) => {
                      const next = event.target.value;
                      setMModel(next);
                      setMSupportsImages(providerSupportsImages(mProvider, next));
                    }}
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
                    <div className="menu-popover thin-scroll absolute z-20 mt-1 max-h-52 w-full overflow-y-auto p-1">
                      {providerPreset(mProvider).models.map((model) => (
                        <button
                          key={model}
                          type="button"
                          onClick={() => {
                            setMModel(model);
                            setMSupportsImages(providerSupportsImages(mProvider, model));
                            setModelDropdownOpen(false);
                          }}
                          className={
                            "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left font-mono text-[12px] transition " +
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
                <span className="text-[12px] text-zinc-500">接口地址</span>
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
                <span className="text-[12px] text-zinc-500">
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

              <label className="block sm:col-span-2">
                <span className="text-[12px] text-zinc-500">
                  备用 Key（主 Key 报 401 时自动切换；从保管库复制 vault:// 引用）
                </span>
                <input
                  value={mFallbackApiKeyRef}
                  onChange={(event) => setMFallbackApiKeyRef(event.target.value)}
                  spellCheck={false}
                  placeholder="vault://cred-…（留空表示不启用）"
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
                <span className="mt-1 block text-[11px] text-zinc-400">
                  只保存引用，密钥本身加密存放在保管库；主 Key 鉴权失败时自动用这把 Key 重试同一模型。
                </span>
              </label>

              <label className="block">
                <span className="text-[12px] text-zinc-500">输入单价（每百万 token）</span>
                <input
                  value={mInputPrice}
                  onChange={(event) => setMInputPrice(event.target.value)}
                  inputMode="decimal"
                  placeholder="留空表示不计费用"
                  aria-label="输入单价"
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
              </label>

              <label className="block">
                <span className="text-[12px] text-zinc-500">缓存命中单价（每百万 token）</span>
                <input
                  value={mCachePrice}
                  onChange={(event) => setMCachePrice(event.target.value)}
                  inputMode="decimal"
                  placeholder="留空则按输入单价计"
                  aria-label="缓存命中单价"
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
              </label>

              <label className="block">
                <span className="text-[12px] text-zinc-500">输出单价（每百万 token）</span>
                <input
                  value={mOutputPrice}
                  onChange={(event) => setMOutputPrice(event.target.value)}
                  inputMode="decimal"
                  placeholder="留空表示不计费用"
                  aria-label="输出单价"
                  className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
              </label>

              <div className="sm:col-span-2 rounded-lg border border-black/[0.08] px-3 py-2.5">
                <label className="flex items-start gap-2">
                  <input
                    type="checkbox"
                    className="mt-0.5"
                    checked={mPeakEnabled}
                    onChange={(event) => setMPeakEnabled(event.target.checked)}
                    aria-label="启用高峰时段单价"
                  />
                  <span className="text-[12px] leading-4 text-zinc-600">
                    <span className="block text-[12px] text-zinc-800">高峰时段使用不同单价</span>
                    按调用时间自动选档：北京时间工作日 9:00-12:00、14:00-18:00 为高峰，其余为空闲。DeepSeek 高峰价通常为空闲价的两倍。
                  </span>
                </label>
                {mPeakEnabled ? (
                  <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <label className="block">
                      <span className="text-[12px] text-zinc-500">高峰输入单价</span>
                      <input
                        value={mPeakInputPrice}
                        onChange={(event) => setMPeakInputPrice(event.target.value)}
                        inputMode="decimal"
                        aria-label="高峰输入单价"
                        className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                      />
                    </label>
                    <label className="block">
                      <span className="text-[12px] text-zinc-500">高峰缓存命中单价</span>
                      <input
                        value={mPeakCachePrice}
                        onChange={(event) => setMPeakCachePrice(event.target.value)}
                        inputMode="decimal"
                        placeholder="留空同高峰输入价"
                        aria-label="高峰缓存命中单价"
                        className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                      />
                    </label>
                    <label className="block">
                      <span className="text-[12px] text-zinc-500">高峰输出单价</span>
                      <input
                        value={mPeakOutputPrice}
                        onChange={(event) => setMPeakOutputPrice(event.target.value)}
                        inputMode="decimal"
                        aria-label="高峰输出单价"
                        className="mt-1 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                      />
                    </label>
                  </div>
                ) : null}
              </div>

              <label className="flex flex-col gap-1 text-[12px] text-zinc-600 sm:col-span-2">
                <span>上下文窗口（tokens，可选）</span>
                <input
                  value={mContextWindow}
                  onChange={(event) => setMContextWindow(event.target.value)}
                  inputMode="numeric"
                  placeholder="例如 128000；留空则按 Bot 的上下文预算估算"
                  className="h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
                />
              </label>

              <label className="flex items-start gap-2 rounded-lg border border-black/[0.08] px-3 py-2 sm:col-span-2">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={mSupportsImages}
                  onChange={(event) => setMSupportsImages(event.target.checked)}
                  aria-label="支持图片输入"
                />
                <span className="text-[12px] leading-4 text-zinc-600">
                  <span className="block text-[12px] text-zinc-800">支持图片输入</span>
                  勾选后会把图片作为多模态内容发给模型；模型或网关不支持视觉时请关闭，否则请求会失败。
                </span>
              </label>

              {error ? (
                <div className="sm:col-span-2 rounded-lg bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
                  {error}
                </div>
              ) : null}
              {mTestResult ? (
                <div
                  className={
                    "sm:col-span-2 rounded-lg px-3 py-2 text-[12px] " +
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
            <p className="min-w-0 flex-1 text-[11.5px] leading-4 text-zinc-400">
              DeepSeek 留空 Key 时使用全局密钥；指向本机的服务无需 Key。
            </p>
          </div>
        </ResizablePanel>
      </div>
    ) : null}
    </>
  );
}

const ACCENT_OPTIONS: Array<{ value: AccentPreset; label: string; color: string }> = [
  { value: "warm", label: "暖铜", color: "#9a5b2e" },
  { value: "teal", label: "青绿", color: "#0f766e" },
  { value: "indigo", label: "靛蓝", color: "#4f46e5" },
  { value: "rose", label: "玫红", color: "#be123c" },
];

function AppearanceSection() {
  const appearance = useAppearance();
  return (
    <div className="space-y-4">
      <section className="rounded-[var(--radius-lg)] border border-[var(--hairline)] bg-[var(--surface-1)] p-4">
        <div className="text-[13px] font-semibold text-[var(--text-1)]">界面</div>
        <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">
          Hermes 式新壳把功能收进七个一级分区；如果新壳影响当前工作，可随时切回经典界面。
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Segmented<ShellMode>
            ariaLabel="界面模式"
            value={appearance.shell}
            onChange={appearance.setShell}
            options={[
              { value: "redesign", label: "Hermes 工作台" },
              { value: "classic", label: "经典界面" },
            ]}
          />
        </div>
        <p className="mt-2 text-[11.5px] text-[var(--text-3)]">
          也可以在地址后加 <code className="rounded bg-[var(--surface-2)] px-1 py-0.5 font-mono">?shell=classic</code> 临时回到经典界面。
        </p>
      </section>

      <section className="rounded-[var(--radius-lg)] border border-[var(--hairline)] bg-[var(--surface-1)] p-4">
        <div className="text-[13px] font-semibold text-[var(--text-1)]">界面密度</div>
        <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">
          Simple 只保留导航、Bot 侧栏与对话；Advanced 额外提供右侧工作区分屏、Bot 面板与更多顶栏动作。执行进度与工具调用细节在两种模式下都可用。
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Segmented<DensityMode>
            ariaLabel="界面密度"
            value={appearance.density}
            onChange={appearance.setDensity}
            options={[
              { value: "simple", label: "Simple · 简洁", title: "清爽聊天工作台" },
              { value: "advanced", label: "Advanced · 完整", title: "显示工作区与执行面板" },
            ]}
          />
        </div>
      </section>

      <section className="rounded-[var(--radius-lg)] border border-[var(--hairline)] bg-[var(--surface-1)] p-4">
        <div className="text-[13px] font-semibold text-[var(--text-1)]">强调色</div>
        <p className="mt-1 text-[12px] leading-5 text-[var(--text-3)]">
          只影响选中项、主按钮与少量高亮；界面骨架保持中性暖灰。
        </p>
        <div className="mt-3 flex flex-wrap gap-2">
          {ACCENT_OPTIONS.map((option) => {
            const active = appearance.accent === option.value;
            return (
              <button
                key={option.value}
                type="button"
                onClick={() => appearance.setAccent(option.value)}
                aria-pressed={active}
                className={
                  "inline-flex items-center gap-2 rounded-[var(--radius-md)] border px-3 py-2 text-[12px] transition-colors " +
                  (active
                    ? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_10%,var(--surface-1))] text-[var(--text-1)]"
                    : "border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-2)] hover:bg-[var(--surface-2)]")
                }
              >
                <span
                  className="flex h-4 w-4 items-center justify-center rounded-full text-white"
                  style={{ backgroundColor: option.color }}
                >
                  {active ? <CheckIcon size={10} /> : null}
                </span>
                {option.label}
              </button>
            );
          })}
        </div>
      </section>

      <p className="text-[11.5px] leading-5 text-[var(--text-3)]">
        浅色 / 深色 / 跟随系统仍在「通用设置」里切换。
      </p>
    </div>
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
      <div className="text-[11.5px] text-zinc-500">{label}</div>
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
