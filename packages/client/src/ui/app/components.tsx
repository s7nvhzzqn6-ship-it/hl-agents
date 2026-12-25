import {
  isValidElement,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithoutRef,
  type ReactElement,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { showToolDataList, type BotAvatarColor, type BotAvatarShape, type BotAvatarStyle, type BotSummary, type BotTemplate, type ContextUsageView, type PlanView, type RemoteConnectionView, type ToolDataView, type ToolView, type TurnView } from "@hl/contracts";
import { api, ApiError } from "../../core/index.ts";
import { ResizablePanel } from "../dialog-resize.tsx";
import { AvatarPicker } from "../avatar-picker.tsx";
import { useDirectoryPicker } from "../use-directory-picker.tsx";
import { BotAvatar, type BotAvatarPhase } from "../bot-avatar.tsx";
import { BrandMark } from "../brand.tsx";
import {
  ArrowUpIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  FileIcon,
  FolderIcon,
  MessageSquareIcon,
  PlayIcon,
  SettingsIcon,
  XIcon,
} from "../icons.tsx";
import { errorLabel, toolLabel, toolStateLabel } from "../bot-settings/tool-labels.ts";
import { ArtifactCard } from "./artifact-card.tsx";
import {
  botIdFromArtifactUrl,
  cleanAssistantMarkdown,
  resolveWorkspaceMedia,
  type ArtifactRef,
} from "./artifacts.ts";
import {
  cancelFollowBottom,
  formatBytes,
  formatClock,
  displayPhaseOf,
  followBottom,
  presenceDotClass,
  presenceLabel,
  shouldAnimateSidebarAvatar,
  statusLabel,
  workspaceEnvHint,
  workspaceEnvLabel,
  workspacePathPlaceholder,
  type BotPresence,
  type PendingAttachment,
} from "./helpers.ts";
import { markdownTablesToOpenUI, OpenUIStreamingContext } from "./openui-markdown.ts";
import {
  parseDelegationTask,
  splitDelegationDetail,
  type DelegationDetailView,
} from "./delegation-detail.ts";
import { OpenUIBlock, ToolDataBlock } from "./openui-lazy.tsx";

/** 回复正文中的工作区图片/视频：像文章插图一样嵌在文字中间 */
function InlineMedia({
  botId,
  path,
  name,
  kind,
}: {
  botId: string;
  path: string;
  name: string;
  kind: "image" | "video";
}) {
  const [broken, setBroken] = useState(false);
  const url = api.workspaceContentUrl(botId, path);
  if (broken) {
    return (
      <a
        href={api.workspaceDownloadUrl(botId, path)}
        className="my-1 inline-block text-[13px] text-zinc-600 underline decoration-zinc-300 underline-offset-2"
      >
        {name}（媒体加载失败，点击查看）
      </a>
    );
  }
  if (kind === "video") {
    return (
      <span className="my-2 block w-fit max-w-full">
        <video
          src={url}
          controls
          preload="metadata"
          playsInline
          onError={() => setBroken(true)}
          className="block max-h-[420px] max-w-full rounded-xl bg-black shadow-sm"
        />
        <span className="mt-1 block truncate text-[12px] text-zinc-500" title={path}>
          {name}
        </span>
      </span>
    );
  }
  return (
    <img
      src={url}
      alt={name}
      onError={() => setBroken(true)}
      className="my-2 block max-h-[420px] max-w-full rounded-xl border border-black/[0.07] object-contain shadow-sm"
    />
  );
}

/** 从高亮后的 code 节点里取回原始代码文本 */
function codeBlockText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(codeBlockText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return codeBlockText(node.props.children);
  return "";
}

/** 代码块右上角复制按钮；pre 本身保留，语法高亮和换行都不受影响 */
function CodeBlock({
  children,
  preProps,
}: {
  children: ReactNode;
  preProps: ComponentPropsWithoutRef<"pre">;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <div className="code-block">
      <button
        type="button"
        onClick={() => {
          const clipboard = navigator.clipboard;
          if (!clipboard) return;
          const code = codeBlockText(children).replace(/\n$/, "");
          void clipboard
            .writeText(code)
            .then(() => {
              setCopied(true);
              if (timerRef.current !== null) window.clearTimeout(timerRef.current);
              timerRef.current = window.setTimeout(() => {
                timerRef.current = null;
                setCopied(false);
              }, 1500);
            })
            .catch(() => undefined);
        }}
        className="code-block-copy"
        aria-label="复制代码"
        title="复制代码"
      >
        {copied ? <CheckIcon size={12} className="text-emerald-600" /> : <CopyIcon size={12} />}
        {copied ? "已复制" : "复制"}
      </button>
      <pre {...preProps}>{children}</pre>
    </div>
  );
}

/** 稳定的组件类型，避免父组件重渲染时把代码块连同复制状态一起重置 */
const MarkdownPre: NonNullable<Components["pre"]> = ({ node: _node, children, ...preProps }) => {
  const openui = (Array.isArray(children) ? children : [children]).find(
    (child): child is ReactElement<{ className?: string; children?: ReactNode }> =>
      isValidElement<{ className?: string; children?: ReactNode }>(child) &&
      /language-openui\b/.test(child.props.className ?? ""),
  );
  if (openui) return <OpenUIBlock code={codeBlockText(openui.props.children)} />;
  return <CodeBlock preProps={preProps}>{children}</CodeBlock>;
};

/** 代码高亮依赖（highlight.js 常用语言包）较大：仅正文里出现围栏代码块时按需加载 */
type RehypeHighlightPlugin = (typeof import("rehype-highlight"))["default"];
let highlightPlugin: RehypeHighlightPlugin | null = null;
let highlightLoading = false;
const highlightListeners = new Set<() => void>();

function subscribeHighlight(listener: () => void): () => void {
  highlightListeners.add(listener);
  return () => {
    highlightListeners.delete(listener);
  };
}

function getHighlightSnapshot(): RehypeHighlightPlugin | null {
  return highlightPlugin;
}

function loadHighlightPlugin(): void {
  if (highlightPlugin || highlightLoading) return;
  highlightLoading = true;
  void import("rehype-highlight")
    .then((module) => {
      highlightPlugin = module.default;
      for (const listener of highlightListeners) listener();
    })
    .catch(() => undefined)
    .finally(() => {
      highlightLoading = false;
    });
}

function useHighlightPlugin(enabled: boolean): RehypeHighlightPlugin | null {
  const plugin = useSyncExternalStore(subscribeHighlight, getHighlightSnapshot, getHighlightSnapshot);
  useEffect(() => {
    if (enabled && !plugin) loadHighlightPlugin();
  }, [enabled, plugin]);
  return enabled ? plugin : null;
}

/**
 * 只依赖正文内容的 Markdown 块。
 * 流式输出时只有正在追加的那一轮正文变化，历史轮次命中缓存，不再重复解析与代码高亮。
 */
const MarkdownBody = memo(function MarkdownBody({
  text,
  botId,
  className,
  highlight = false,
  streaming = false,
}: {
  text: string;
  botId: string;
  className: string;
  highlight?: boolean;
  streaming?: boolean;
}) {
  // 流式阶段每帧都在追字：跳过表格转 OpenUI（等回复结束再转）与整段语法高亮，
  // 否则手机端每帧都要重新解析整篇 Markdown + highlight.js，明显拖慢文字渲染。
  const hasCodeFence =
    Boolean(text) && highlight && !streaming && (text.includes("```") || text.includes("~~~"));
  const highlighter = useHighlightPlugin(hasCodeFence);
  if (!text) return null;
  const source = streaming ? text : markdownTablesToOpenUI(text);
  return (
    <OpenUIStreamingContext.Provider value={streaming}>
      <div className={className}>
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          {...(highlighter
            ? { rehypePlugins: [[highlighter, { detect: false, ignoreMissing: true }]] }
            : {})}
          components={markdownComponentsFor(botId)}
        >
          {source}
        </ReactMarkdown>
      </div>
    </OpenUIStreamingContext.Provider>
  );
});

/**
 * Markdown 里的图片与工作区媒体链接都内联渲染，其他链接保持外链。
 * 按 Bot 缓存整套 components，避免每次渲染都新建对象。
 */
const markdownComponentsCache = new Map<string, Components>();

function markdownComponentsFor(botId: string): Components {
  let cached = markdownComponentsCache.get(botId);
  if (!cached) {
    cached = messageMarkdownComponents(botId);
    markdownComponentsCache.set(botId, cached);
  }
  return cached;
}

function messageMarkdownComponents(botId: string): Components {
  return {
    pre: MarkdownPre,
    img: ({ node: _node, src, alt, ...props }) => {
      const media = resolveWorkspaceMedia(src ?? "", botId);
      if (!media) return <img {...props} src={src} alt={alt} />;
      return (
        <InlineMedia
          botId={media.botId}
          path={media.path}
          name={alt || media.path.split("/").pop() || "图片"}
          kind={media.kind}
        />
      );
    },
    a: ({ node: _node, href, children, ...props }) => {
      const media = resolveWorkspaceMedia(href ?? "", botId);
      if (media) {
        return (
          <InlineMedia
            botId={media.botId}
            path={media.path}
            name={media.path.split("/").pop() || "媒体"}
            kind={media.kind}
          />
        );
      }
      return (
        <a {...props} href={href} target="_blank" rel="noreferrer noopener">
          {children}
        </a>
      );
    },
  };
}

type CreateDirMode = "windows" | "wsl" | "remote" | "remoteBot";

export function CreateBotDialog({
  onClose,
  onCreated,
  groups,
}: {
  onClose: () => void;
  onCreated: (bot: BotSummary) => void;
  groups: string[];
}) {
  const [name, setName] = useState("");
  const [templates, setTemplates] = useState<BotTemplate[]>([]);
  const [templateId, setTemplateId] = useState("");
  const [group, setGroup] = useState("");
  const [groupOpen, setGroupOpen] = useState(false);
  const [shape, setShape] = useState<BotAvatarShape>("blob");
  const [color, setColor] = useState<BotAvatarColor>("#00BCA6");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dirMode, setDirMode] = useState<CreateDirMode>("windows");
  const [workspace, setWorkspace] = useState("");
  const [platform, setPlatform] = useState("");
  const [wslSupported, setWslSupported] = useState(false);
  const [remoteSupported, setRemoteSupported] = useState(true);
  const [canManageNodes, setCanManageNodes] = useState(false);
  const [connections, setConnections] = useState<RemoteConnectionView[]>([]);
  const [connectionId, setConnectionId] = useState("");
  const [instances, setInstances] = useState<Array<{ instanceId: string; online: boolean; connectionId?: string; remoteHost?: string }>>([]);
  const [instanceId, setInstanceId] = useState("");
  const [tokenOpen, setTokenOpen] = useState(false);
  const [tokenInstance, setTokenInstance] = useState("");
  const [tokenBusy, setTokenBusy] = useState(false);
  const [issuedToken, setIssuedToken] = useState<{ instanceId: string; token: string } | null>(null);
  const [retryable, setRetryable] = useState(false);
  const createdRef = useRef<(BotSummary & { templateWarnings?: string[] }) | null>(null);
  const { pickDirectory, pickerDialog } = useDirectoryPicker();

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  useEffect(() => {
    let alive = true;
    void api.settings().then((settings) => {
      if (!alive) return;
      setPlatform(settings.hostPlatform);
      setWslSupported(settings.wslSupported);
      setRemoteSupported(settings.remoteSupported);
    }).catch(() => undefined);
    void api.me().then((result) => {
      if (!alive) return;
      const role = result.principal?.role;
      setCanManageNodes(role === "owner" || role === "admin");
    }).catch(() => undefined);
    void api.botTemplates().then((result) => {
      if (!alive) return;
      setTemplates(result.templates);
    }).catch(() => undefined);
    return () => { alive = false; };
  }, []);

  useEffect(() => {
    if (dirMode !== "remote" && dirMode !== "remoteBot") return;
    let alive = true;
    void api.remoteConnections().then((result) => {
      if (!alive) return;
      setConnections(result.connections);
      setConnectionId((prev) => prev || result.connections[0]?.id || "");
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [dirMode]);

  useEffect(() => {
    if (dirMode !== "remoteBot") return;
    let alive = true;
    void api.nodes().then((result) => {
      if (!alive) return;
      setInstances(result.instances);
      setInstanceId((prev) => prev || result.instances[0]?.instanceId || "");
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [dirMode]);

  const dirOptions: Array<{ mode: CreateDirMode; label: string }> = [
    { mode: "windows", label: workspaceEnvLabel("windows", platform || undefined) },
  ];
  if (platform === "win32" && wslSupported) dirOptions.push({ mode: "wsl", label: "WSL" });
  if (remoteSupported) dirOptions.push({ mode: "remote", label: "远端目录 · SSH" });
  if (canManageNodes) dirOptions.push({ mode: "remoteBot", label: "远端 Bot" });

  const pickerEnv: "windows" | "wsl" | "remote" = dirMode === "remoteBot" ? "remote" : dirMode;
  const pathPlaceholder =
    dirMode === "remoteBot"
      ? "/home/you/project"
      : workspacePathPlaceholder(dirMode, platform || undefined);
  const dirHint =
    dirMode === "remoteBot"
      ? "远端 Bot：目录在所选实例所在的远程主机上，可点浏览选择；本机只安排任务，由远端 Bot 处理。"
      : workspaceEnvHint(dirMode, platform || undefined);
  const selectedInstance = instances.find((item) => item.instanceId === instanceId);
  const remoteBotConnectionId = selectedInstance?.connectionId
    || connections.find((conn) => conn.host === selectedInstance?.remoteHost)?.id
    || "";

  async function issueToken(): Promise<void> {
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
      setInstanceId(id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setTokenBusy(false);
    }
  }

  async function submit(): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed || saving) return;
    const ws = workspace.trim();
    if (!ws) {
      setError("请填写目录地址");
      return;
    }
    if (dirMode === "remote" && !connectionId) {
      setError("请选择远端连接");
      return;
    }
    if (dirMode === "remoteBot") {
      if (!instanceId) {
        setError("请选择已接入的远端 Bot 实例");
        return;
      }
      if (!ws.startsWith("/")) {
        setError("远端 Bot 目录必须是绝对路径，例如 /home/you/project");
        return;
      }
    }
    setSaving(true);
    setError(null);
    try {
      let created = createdRef.current;
      if (!created) {
        const trimmedGroup = group.trim();
        created = await api.createBot({
          name: trimmed,
          ...(trimmedGroup ? { group: trimmedGroup } : {}),
          avatar: { shape, color },
          ...(templateId ? { templateId } : {}),
        });
        createdRef.current = created;
        setRetryable(true);
        if (created.templateWarnings?.length) setError(created.templateWarnings.join("；"));
      }
      if (dirMode === "remoteBot") {
        await api.bindBotDeployment(created.id, { instanceId, workspace: ws });
      } else {
        await api.updateBotSettings(created.id, {
          workspace: ws,
          workspaceEnv: dirMode,
          ...(dirMode === "remote" ? { workspaceConnectionId: connectionId } : {}),
        });
      }
      createdRef.current = null;
      onCreated(created);
    } catch (caught) {
      setError(
        createdRef.current
          ? "Bot 已创建，但目录地址保存失败：" + (caught instanceof Error ? caught.message : String(caught))
          : caught instanceof Error ? caught.message : String(caught),
      );
      setSaving(false);
    }
  }

  function finishWithoutWorkspace(): void {
    const created = createdRef.current;
    if (!created) return;
    createdRef.current = null;
    onCreated(created);
  }

  const previewName = name.trim() || "新 Bot";
  const groupMatches = groups.filter((option) =>
    option.toLowerCase().includes(group.trim().toLowerCase()),
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/30 backdrop-blur-[2px] sm:items-center sm:p-6"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="创建新 Bot"
        className="sheet-phone fade-in thin-scroll flex max-h-[92dvh] w-full max-w-[440px] flex-col overflow-y-auto px-5 pb-[max(20px,env(safe-area-inset-bottom))] pt-4 sm:px-7 sm:pb-7 sm:pt-5"
      >
        <div className="grid shrink-0 grid-cols-[32px_1fr_32px] items-center">
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭创建弹窗"
            className="flex h-8 w-8 items-center justify-center rounded-full bg-black/[0.06] text-zinc-600 transition hover:bg-black/[0.1] hover:text-zinc-900"
          >
            <XIcon size={15} />
          </button>
          <h2 className="text-center text-[15px] font-semibold text-zinc-900">创建新 Bot</h2>
          <span />
        </div>

        <form
          className="mt-4 flex flex-col items-center"
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <BotAvatar
            name={previewName}
            seed="create-preview"
            avatar={{ shape, color }}
            size={132}
            className="mt-1 drop-shadow-[0_18px_30px_rgba(0,0,0,0.10)]"
          />

          <input
            value={name}
            onChange={(event) => setName(event.target.value)}
            maxLength={40}
            placeholder="为 Bot 取个名字"
            aria-label="Bot 名字"
            spellCheck={false}
            className="mt-5 h-12 w-full rounded-2xl border border-black/[0.06] bg-white px-4 text-center text-[15px] text-zinc-900 shadow-sm placeholder:text-zinc-400 focus:border-black/[0.16] focus:outline-none"
          />

          {templates.length > 0 ? (
            <div className="mt-3 w-full">
              <select
                value={templateId}
                onChange={(event) => setTemplateId(event.target.value)}
                aria-label="Bot 模板"
                className="h-10 w-full rounded-xl border border-black/[0.06] bg-white px-3 text-[12px] text-zinc-800 focus:border-black/[0.16] focus:outline-none"
              >
                <option value="">不使用模板（空白 Bot）</option>
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>{t.name}{t.description ? " · " + t.description : ""}</option>
                ))}
              </select>
              <p className="mt-1 text-center text-[11px] text-zinc-500">选模板后自动套用模型、工具、Skills、MCP、连接器与人格配置</p>
            </div>
          ) : null}

          <div className="mt-3 w-full">
            <div className="relative">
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
                  if (event.key === "Escape" && groupOpen) {
                    event.stopPropagation();
                    setGroupOpen(false);
                  }
                }}
                maxLength={40}
                placeholder="分组（可选，可输入新分组）"
                aria-label="分组"
                spellCheck={false}
                className="h-10 w-full rounded-xl border border-black/[0.06] bg-white py-0 pl-4 pr-10 text-center text-[13px] text-zinc-800 shadow-sm placeholder:text-zinc-400 focus:border-black/[0.16] focus:outline-none"
              />
              <button
                type="button"
                aria-label="选择已有分组"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => setGroupOpen((open) => !open)}
                className="absolute right-1.5 top-1 flex h-8 w-8 items-center justify-center rounded-lg text-zinc-400 transition hover:bg-black/[0.04] hover:text-zinc-700"
              >
                <ChevronDownIcon size={14} />
              </button>
              {groupOpen ? (
                <div className="menu-popover absolute left-0 right-0 top-full z-20 mt-1 overflow-hidden py-1">
                  {groupMatches.length === 0 ? (
                    <div className="px-3 py-2 text-center text-[12px] text-zinc-500">
                      {group.trim()
                        ? "将使用新分组「" + group.trim() + "」"
                        : "还没有已有分组，直接输入新名字"}
                    </div>
                  ) : (
                    groupMatches.map((option) => (
                      <button
                        key={option}
                        type="button"
                        onMouseDown={(event) => {
                          event.preventDefault();
                          setGroup(option);
                          setGroupOpen(false);
                        }}
                        className="flex w-full items-center gap-2 px-3 py-2 text-left text-[12px] text-zinc-700 transition hover:bg-black/[0.04]"
                      >
                        <span className="min-w-0 flex-1 truncate">{option}</span>
                        {option === group ? (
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
                      }}
                      className="mt-1 w-full border-t border-black/[0.06] px-3 py-2 text-center text-[12px] text-zinc-500 transition hover:bg-black/[0.04]"
                    >
                      不使用分组
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>
            <p className="mt-1.5 text-center text-[12px] leading-4 text-zinc-500">
              选择已有分组，或输入新名字；留空则未分组。
            </p>
          </div>

          <div className="mt-5 w-full">
            <AvatarPicker
              name={previewName}
              shape={shape}
              color={color}
              onShape={setShape}
              onColor={setColor}
            />
          </div>

          <div className="mt-5 w-full">
            <div className="text-[12px] font-medium text-zinc-500">目录地址</div>
            <div className="mt-2 grid grid-cols-2 gap-1 rounded-xl bg-black/[0.05] p-1">
              {dirOptions.map((option) => {
                const active = dirMode === option.mode;
                return (
                  <button
                    key={option.mode}
                    type="button"
                    onClick={() => {
                      if (active) return;
                      setDirMode(option.mode);
                      setWorkspace("");
                    }}
                    className={`h-8 rounded-lg text-[12px] transition ${
                      active
                        ? "bg-white font-medium text-zinc-900 shadow-sm"
                        : "text-zinc-500 hover:text-zinc-800"
                    }`}
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
            {dirMode === "remote" ? (
              <select
                value={connectionId}
                onChange={(event) => {
                  setConnectionId(event.target.value);
                  setWorkspace("");
                }}
                aria-label="远端连接"
                className="mt-2 h-10 w-full rounded-xl border border-black/[0.06] bg-white px-3 text-[12px] text-zinc-800 focus:border-black/[0.16] focus:outline-none"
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
            ) : null}
            {dirMode === "remoteBot" ? (
              <>
                <select
                  value={instanceId}
                  onChange={(event) => setInstanceId(event.target.value)}
                  aria-label="远端 Bot 实例"
                  className="mt-2 h-10 w-full rounded-xl border border-black/[0.06] bg-white px-3 text-[12px] text-zinc-800 focus:border-black/[0.16] focus:outline-none"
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
                <div className="mt-2 rounded-xl bg-black/[0.03] px-3 py-2 text-left">
                  {issuedToken ? (
                    <div className="space-y-1">
                      <div className="text-[11.5px] font-medium text-zinc-600">
                        接入凭证（仅显示一次）
                      </div>
                      <div className="break-all font-mono text-[11px] text-zinc-800">
                        HL_NODE_INSTANCE_ID={issuedToken.instanceId}
                      </div>
                      <div className="break-all font-mono text-[11px] text-zinc-800">
                        HL_NODE_CREDENTIAL={issuedToken.token}
                      </div>
                      <div className="text-[11px] leading-4 text-zinc-500">
                        在远端实例配置以上环境变量并启动后，会自动出现在实例列表里。
                      </div>
                    </div>
                  ) : tokenOpen ? (
                    <div className="flex gap-2">
                      <input
                        value={tokenInstance}
                        onChange={(event) => setTokenInstance(event.target.value)}
                        placeholder="远端实例 ID，如 node-mybot"
                        aria-label="远端实例 ID"
                        spellCheck={false}
                        className="h-8 min-w-0 flex-1 rounded-lg border border-black/[0.06] bg-white px-2 font-mono text-[12px] text-zinc-800 focus:border-black/[0.16] focus:outline-none"
                      />
                      <button
                        type="button"
                        disabled={tokenBusy || !tokenInstance.trim()}
                        onClick={() => void issueToken()}
                        className="h-8 shrink-0 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
                      >
                        {tokenBusy ? "生成中…" : "生成"}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setTokenOpen(true)}
                      className="text-[11.5px] text-zinc-600 underline decoration-black/20 underline-offset-2 transition hover:text-zinc-900"
                    >
                      还没有远端 Bot？生成接入凭证
                    </button>
                  )}
                </div>
              </>
            ) : null}
            <div className="mt-2 flex gap-2">
              <div className="relative min-w-0 flex-1">
                <FolderIcon
                  size={13}
                  className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-zinc-500"
                />
                <input
                  value={workspace}
                  onChange={(event) => setWorkspace(event.target.value)}
                  spellCheck={false}
                  placeholder={pathPlaceholder}
                  aria-label="目录地址"
                  className="h-10 w-full min-w-0 rounded-xl border border-black/[0.06] bg-white pl-9 pr-3 font-mono text-[12px] text-zinc-800 placeholder:text-zinc-400 focus:border-black/[0.16] focus:outline-none"
                />
              </div>
              <button
                type="button"
                disabled={dirMode === "remote" ? !connectionId : dirMode === "remoteBot" ? (!instanceId || !remoteBotConnectionId) : false}
                title={dirMode === "remote" && !connectionId ? "请先选择远端连接" : dirMode === "remoteBot" && !remoteBotConnectionId ? "该远端实例未记录 SSH 连接，请手动填写目录" : undefined}
                onClick={() => {
                  const connId = dirMode === "remote" ? connectionId : dirMode === "remoteBot" ? remoteBotConnectionId : undefined;
                  void pickDirectory(
                    pickerEnv,
                    workspace,
                    platform || undefined,
                    connId,
                  ).then((picked) => {
                    if (picked) setWorkspace(picked);
                  });
                }}
                className="h-10 shrink-0 rounded-xl border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.05] disabled:cursor-not-allowed disabled:opacity-40"
              >
                浏览
              </button>
            </div>
            <p className="mt-1.5 text-left text-[11.5px] leading-4 text-zinc-500">{dirHint}</p>
            {pickerDialog}
          </div>

          {error ? (
            <p className="mt-4 w-full rounded-xl bg-rose-500/10 px-3 py-2 text-[12px] leading-5 text-rose-600">
              {error}
            </p>
          ) : null}

          <button
            type="submit"
            disabled={!name.trim() || saving}
            className="mt-6 h-12 w-full rounded-full bg-zinc-700 text-[14px] font-medium text-white transition hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-35"
          >
            {saving ? "创建中…" : retryable ? "重试保存目录地址" : "创建"}
          </button>
          {retryable ? (
            <button
              type="button"
              disabled={saving}
              onClick={finishWithoutWorkspace}
              className="mt-2 h-10 w-full rounded-full border border-black/10 text-[12px] text-zinc-600 transition hover:bg-black/[0.04] disabled:opacity-40"
            >
              先完成创建（稍后在设置里配置目录地址）
            </button>
          ) : null}
        </form>
      </div>
    </div>
  );
}

/** 委托消息开头的 @ 对阅读没有帮助，往来记录里只保留正文 */
function stripDelegationMention(
  content: string,
  names: Array<string | null | undefined>,
): string {
  const text = content.trim();
  for (const name of names) {
    if (!name) continue;
    const token = "@" + name;
    if (!text.startsWith(token)) continue;
    const rest = text.slice(token.length);
    if (rest === "" || /^\s/.test(rest)) return rest.trim();
  }
  return text;
}

/** 委派任务卡片：长指令默认折叠成两行，点“展开全部”再看完整要求 */
function DelegatedTaskCard({ target, task }: { target: string; task: string }) {
  const [open, setOpen] = useState(false);
  const longTask = task.length > 160 || task.split("\n").length > 2;
  return (
    <div className="flex max-w-[85%] items-start gap-1">
      <CopyButton
        text={task}
        label="复制委派内容"
        className="mt-1 flex h-7 w-7 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.045] hover:text-zinc-700"
      />
      <div className="min-w-0 rounded-2xl rounded-tr-md border border-black/[0.07] bg-black/[0.025] px-4 py-2.5 text-[13px] leading-6 text-zinc-700">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-full bg-[var(--accent)]/10 px-2 py-0.5 text-[11px] font-medium text-[var(--accent)]">
            委派给
          </span>
          <span className="font-medium text-zinc-800">{target}</span>
          {longTask ? (
            <button
              type="button"
              onClick={() => setOpen((value) => !value)}
              aria-expanded={open}
              className="ml-auto shrink-0 rounded-full border border-black/[0.08] px-2 py-0.5 text-[11px] text-zinc-500 transition hover:bg-black/[0.045] hover:text-zinc-800"
            >
              {open ? "收起" : "展开全部"}
            </button>
          ) : null}
        </div>
        <p
          className={
            "mt-1.5 whitespace-pre-wrap break-words " +
            (longTask && !open ? "line-clamp-2 text-zinc-500" : "")
          }
        >
          {task}
        </p>
      </div>
    </div>
  );
}

/** 委派结果尾注：把目标 Bot、耗时、工具统计做成紧凑元信息条，而不是一长串箭头文本 */
function DelegationDetailBar({ detail }: { detail: DelegationDetailView }) {
  const shownTools = detail.tools.slice(0, 8);
  const hiddenTools = detail.tools.length - shownTools.length;
  return (
    <div className="mt-2.5 flex flex-wrap items-center gap-1.5 rounded-xl border border-black/[0.055] bg-black/[0.018] px-2.5 py-2 text-[11.5px] leading-5 text-zinc-500">
      <span className="mr-0.5 text-[11px] font-medium tracking-wide text-zinc-400">委派详情</span>
      {detail.target ? (
        <span className="rounded-full bg-black/[0.045] px-2 py-0.5 text-zinc-600">
          目标 {detail.target}
          {detail.targetId ? `（${detail.targetId}）` : ""}
        </span>
      ) : null}
      {detail.duration ? (
        <span className="rounded-full bg-black/[0.045] px-2 py-0.5 tabular-nums text-zinc-600">
          耗时 {detail.duration}
        </span>
      ) : null}
      {detail.toolCount !== undefined ? (
        <span className="rounded-full bg-black/[0.045] px-2 py-0.5 tabular-nums text-zinc-600">
          工具 {detail.toolCount} 次
        </span>
      ) : null}
      {shownTools.map((tool) => (
        <span
          key={tool.name}
          className="rounded-full bg-black/[0.035] px-2 py-0.5 font-mono text-[11px] text-zinc-500"
        >
          {tool.name} × {tool.count}
        </span>
      ))}
      {hiddenTools > 0 ? (
        <span className="rounded-full bg-black/[0.035] px-2 py-0.5 text-zinc-500">
          +{hiddenTools} 种工具
        </span>
      ) : null}
      {detail.files ? (
        <span className="rounded-full bg-[var(--success)]/10 px-2 py-0.5 text-[var(--success)]">
          {detail.files}
        </span>
      ) : null}
      {detail.extra.map((item, index) => (
        <span key={index} className="text-zinc-400">
          {item}
        </span>
      ))}
    </div>
  );
}

/** 与某个 Bot 的委托往来：Bot 面板弹窗内复用同一套渲染 */
function DelegationThread({
  target,
  currentBot,
  currentTurns,
  currentActive,
  targetTurns,
  targetActive,
  input,
  onInput,
  sending,
  onSend,
  scrollRef,
  roomy = false,
}: {
  target: BotSummary;
  currentBot: BotSummary | null;
  currentTurns: TurnView[];
  currentActive: TurnView | null;
  targetTurns: TurnView[];
  targetActive: TurnView | null;
  input: string;
  onInput: (value: string) => void;
  sending: boolean;
  onSend: () => void;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  roomy?: boolean;
}) {
  const allTurns =
    currentActive && !currentTurns.some((turn) => turn.id === currentActive.id)
      ? [...currentTurns, currentActive]
      : currentTurns;
  type Exchange = { kind: "out" | "in"; turn: TurnView };
  const exchanges: Exchange[] = [
    ...allTurns
      .filter((turn) => turn.forwardedTo === target.id)
      .map((turn) => ({ kind: "out" as const, turn })),
    ...allTurns
      .filter((turn) => turn.forwardedBy === target.id)
      .map((turn) => ({ kind: "in" as const, turn })),
  ].sort((a, b) => a.turn.startedAt - b.turn.startedAt);
  const replyFor = (clientTurnId: string): TurnView | null => {
    if (targetActive?.clientTurnId === clientTurnId) return targetActive;
    return targetTurns.find((turn) => turn.clientTurnId === clientTurnId) ?? null;
  };
  // 刚发出、还没出现在快照里的委托：只显示目标 Bot 的这一条在途 Turn
  const activeOut =
    targetActive &&
    currentBot &&
    targetActive.forwardedBy === currentBot.id &&
    !exchanges.some(
      (entry) => entry.kind === "out" && entry.turn.clientTurnId === targetActive.clientTurnId,
    )
      ? targetActive
      : null;
  const bubble =
    "whitespace-pre-wrap [overflow-wrap:anywhere] rounded-2xl rounded-br-md bg-black/[0.06] px-3 py-2 text-[13px] leading-5 text-zinc-800";
  const activeText = activeOut
    ? stripDelegationMention(activeOut.user.content, [target.name, target.id])
    : "";

  // 首次打开或新消息到达时，始终停在最新一条
  const pinnedRef = useRef(true);
  const bottomKey =
    exchanges
      .map(
        ({ turn }) =>
          turn.id +
          ":" +
          (turn.assistant?.content?.length ?? 0) +
          ":" +
          (replyFor(turn.clientTurnId)?.assistant?.content?.length ?? 0),
      )
      .join("|") +
    "|" +
    (targetActive?.assistant?.content?.length ?? 0);
  // 切换 Bot 后重新贴底
  useEffect(() => {
    pinnedRef.current = true;
  }, [target.id]);
  useEffect(() => {
    if (!pinnedRef.current) return;
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTop = node.scrollHeight;
  }, [scrollRef, bottomKey]);
  // 视口或内容高度变化时，只有原本贴着底部才继续贴底
  useEffect(() => {
    const node = scrollRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (pinnedRef.current) node.scrollTop = node.scrollHeight;
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, [scrollRef]);

  return (
    <>
      <div
        ref={scrollRef}
        onScroll={(event) => {
          const node = event.currentTarget;
          pinnedRef.current = node.scrollHeight - node.scrollTop - node.clientHeight < 40;
        }}
        className={
          "thin-scroll min-h-0 space-y-4 overflow-y-auto overflow-x-hidden " +
          (roomy ? "px-4 py-4 sm:px-6" : "flex-1 px-3 py-3")
        }
      >
        {exchanges.length === 0 && !activeOut ? (
          <div
            className={
              "rounded-xl bg-black/[0.03] text-center text-[12px] leading-5 text-zinc-500 " +
              (roomy ? "px-4 py-6" : "px-3.5 py-5")
            }
          >
            还没有与 {target.name} 的往来。在下面发消息，等同于在主对话里 @{target.name}。
          </div>
        ) : null}
        {exchanges.map(({ kind, turn }) => {
          const failed =
            turn.status === "failed" ||
            turn.status === "aborted" ||
            turn.status === "interrupted";
          if (kind === "out") {
            const reply = replyFor(turn.clientTurnId);
            const replyText =
              reply?.assistant?.content?.trim() || turn.assistant?.content?.trim() || "";
            const replySplit = splitDelegationDetail(cleanAssistantMarkdown(replyText));
            const message = stripDelegationMention(turn.user.content, [
              target.name,
              target.id,
            ]);
            const delegatedTask = parseDelegationTask(turn.user.content);
            return (
              <div key={turn.id} className="space-y-1.5">
                <div className="flex justify-end">
                  {delegatedTask ? (
                    <DelegatedTaskCard target={delegatedTask.target} task={delegatedTask.task} />
                  ) : message ? (
                    <div className={"max-w-[88%] " + bubble}>{message}</div>
                  ) : (
                    <span className="rounded-full bg-black/[0.04] px-2 py-0.5 text-[11.5px] text-zinc-500">
                      后台委派
                    </span>
                  )}
                </div>
                <div className="flex items-start gap-2">
                  <BotAvatar
                    name={target.name}
                    seed={target.id}
                    avatar={target.avatar}
                    size={20}
                    working={turn.status === "running"}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11.5px] text-zinc-500">
                      <span>{target.name}</span>
                      <span>·</span>
                      <span>{formatClock(turn.startedAt)}</span>
                      {turn.status === "running" ? (
                        <span className="rounded-full bg-amber-500/10 px-1.5 py-px text-[11.5px] text-amber-700">
                          处理中
                        </span>
                      ) : null}
                      {failed ? (
                        <span className="rounded-full bg-rose-500/10 px-1.5 py-px text-[11.5px] text-rose-600">
                          {errorLabel(turn.errorCode ?? "失败")}
                        </span>
                      ) : null}
                    </div>
                    <div className="[overflow-wrap:anywhere] rounded-xl bg-black/[0.03] px-3 py-2 text-[13px] leading-5 text-zinc-800">
                      {replySplit.body.trim() ? (
                        <MarkdownBody
                          text={replySplit.body}
                          botId={target.id}
                          className="markdown text-[13px] leading-5 text-zinc-800"
                          streaming={turn.status === "running"}
                        />
                      ) : replySplit.detail ? null : (
                        <span className="text-zinc-500">
                          {turn.status === "running" ? "正在处理…" : "（无回复）"}
                        </span>
                      )}
                      {replySplit.detail ? <DelegationDetailBar detail={replySplit.detail} /> : null}
                    </div>
                  </div>
                </div>
              </div>
            );
          }
          const message = stripDelegationMention(turn.user.content, [
            currentBot?.name,
            currentBot?.id,
          ]);
          const myReplyText = turn.assistant?.content?.trim() ?? "";
          return (
            <div key={turn.id} className="space-y-1.5">
              <div className="flex items-start gap-2">
                <BotAvatar
                  name={target.name}
                  seed={target.id}
                  avatar={target.avatar}
                  size={20}
                />
                <div className="min-w-0 flex-1">
                  <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11.5px] text-zinc-500">
                    <span>{target.name}</span>
                    <span>·</span>
                    <span>委托给我</span>
                    <span>·</span>
                    <span>{formatClock(turn.startedAt)}</span>
                    {failed ? (
                      <span className="rounded-full bg-rose-500/10 px-1.5 py-px text-[11.5px] text-rose-600">
                        {errorLabel(turn.errorCode ?? "失败")}
                      </span>
                    ) : null}
                  </div>
                  <div className="whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl bg-black/[0.03] px-3 py-2 text-[13px] leading-5 text-zinc-800">
                    {message || "（无内容）"}
                  </div>
                </div>
              </div>
              <div className="flex justify-end">
                <div className={"max-w-[88%] " + bubble}>
                  {myReplyText ? (
                    <MarkdownBody
                      text={cleanAssistantMarkdown(myReplyText)}
                      botId={currentBot?.id ?? target.id}
                      className="markdown text-[13px] leading-5 text-zinc-800"
                      streaming={turn.status === "running"}
                    />
                  ) : (
                    turn.status === "running" ? "正在处理…" : "（无回复）"
                  )}
                </div>
              </div>
            </div>
          );
        })}
        {activeOut ? (
          <div className="space-y-1.5">
            <div className="flex justify-end">
              {activeText ? (
                <div className={"max-w-[88%] " + bubble}>{activeText}</div>
              ) : (
                <span className="rounded-full bg-black/[0.04] px-2 py-0.5 text-[11.5px] text-zinc-500">
                  后台委派
                </span>
              )}
            </div>
            <div className="flex items-start gap-2">
              <BotAvatar
                name={target.name}
                seed={target.id}
                avatar={target.avatar}
                size={20}
                working
              />
              <div className="min-w-0 flex-1">
                <div className="mb-1 text-[11.5px] text-zinc-500">{target.name} · 正在处理</div>
                <div className="rounded-xl bg-black/[0.03] px-3 py-2 text-[13px] leading-5 text-zinc-500">
                  正在处理新的委托…
                </div>
              </div>
            </div>
          </div>
        ) : null}
      </div>

      <div
        className={
          "shrink-0 border-t border-black/[0.06] " +
          (roomy ? "px-4 pb-4 pt-3 sm:px-6" : "px-3 pb-3 pt-2.5")
        }
      >
        <div className="rounded-xl bg-black/[0.03] ring-1 ring-black/[0.06] transition focus-within:ring-black/[0.16]">
          <textarea
            value={input}
            aria-label={"继续委托给 " + target.name + " 的内容"}
            onChange={(event) => onInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                onSend();
              }
            }}
            rows={1}
            placeholder={"继续委托给 " + target.name + "…"}
            className="thin-scroll max-h-24 min-h-[40px] w-full resize-none bg-transparent px-3 py-[11px] text-[13px] leading-5 text-zinc-900 placeholder:text-zinc-400 focus:outline-none"
          />
          <div className="flex items-center justify-between px-2 pb-2">
            <span className="text-[11.5px] text-zinc-400">Enter 发送 · Shift+Enter 换行</span>
            <button
              type="button"
              onClick={onSend}
              disabled={!input.trim() || sending}
              className="flex h-8 w-8 items-center justify-center rounded-full bg-zinc-900 text-white transition-colors hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-30"
              aria-label="发送"
            >
              <ArrowUpIcon size={13} />
            </button>
          </div>
        </div>
      </div>
    </>
  );
}

/** Bot 面板（弹窗）：Bot 列表与委托往来 */
export function BotPanelDialog({
  bots,
  currentBotId,
  selectedBotId,
  onSelect,
  onBack,
  onToggle,
  currentTurns,
  currentActive,
  targetTurns,
  targetActive,
  input,
  onInput,
  sending,
  onSend,
  scrollRef,
}: {
  bots: BotSummary[];
  currentBotId: string;
  selectedBotId: string | null;
  onSelect: (botId: string) => void;
  onBack: () => void;
  onToggle: () => void;
  currentTurns: TurnView[];
  currentActive: TurnView | null;
  targetTurns: TurnView[];
  targetActive: TurnView | null;
  input: string;
  onInput: (value: string) => void;
  sending: boolean;
  onSend: () => void;
  scrollRef: React.RefObject<HTMLDivElement | null>;
}) {
  const panelRef = useModalChrome(onToggle);
  const allTurns =
    currentActive && !currentTurns.some((turn) => turn.id === currentActive.id)
      ? [...currentTurns, currentActive]
      : currentTurns;
  const outFor = (botId: string): TurnView[] =>
    allTurns.filter((turn) => turn.forwardedTo === botId);
  const inFor = (botId: string): TurnView[] =>
    allTurns.filter((turn) => turn.forwardedBy === botId);
  const countFor = (botId: string): number => outFor(botId).length + inFor(botId).length;
  // 双向有过往来（我 @ 它，或它 @ 我）就列出
  const others = bots.filter((bot) => bot.id !== currentBotId && countFor(bot.id) > 0);
  // 允许直接打开还没往来的 Bot（例如从侧栏的对话按钮进入）
  const selected =
    selectedBotId && selectedBotId !== currentBotId
      ? (bots.find((bot) => bot.id === selectedBotId) ?? null)
      : null;
  const selectedPhase = selected ? displayPhaseOf(selected) : "idle";
  const currentBot = bots.find((bot) => bot.id === currentBotId) ?? null;

  const lastAtOf = (botId: string): string => {
    const latest = [...outFor(botId), ...inFor(botId)].sort(
      (a, b) => b.startedAt - a.startedAt,
    )[0];
    return latest ? formatClock(latest.startedAt) : "";
  };

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-sm"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onToggle();
      }}
    >
      <ResizablePanel
        storageKey={selected ? "hl.dialog.size.bot-panel-detail" : "hl.dialog.size.bot-panel-list"}
        defaultWidth={selected ? 768 : 512}
        panelRef={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label={selected ? "与 " + selected.name + " 的对话" : "Bot 面板"}
        className="sheet flex max-h-[98dvh] max-w-[96vw] flex-col overflow-hidden outline-none"
      >
        {selected ? (
          <>
            <header className="flex shrink-0 items-center gap-2 border-b border-black/[0.07] px-4 py-3 sm:px-5">
              <button
                type="button"
                onClick={onBack}
                aria-label="返回 Bot 列表"
                title="返回 Bot 列表"
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
              >
                <ChevronDownIcon size={14} className="rotate-90" />
              </button>
              <BotAvatar
                name={selected.name}
                seed={selected.id}
                avatar={selected.avatar}
                phase={selectedPhase}
                size={30}
                animated
              />
              <div className="min-w-0 flex-1">
                <h3 className="truncate text-[14px] font-semibold text-zinc-900">
                  {selected.name}
                </h3>
                <p className="truncate text-[12px] text-zinc-500">
                  {statusLabel(selectedPhase)} · {countFor(selected.id)} 次往来
                </p>
              </div>
              <button
                type="button"
                onClick={onToggle}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
                aria-label="关闭 Bot 面板"
              >
                <XIcon size={14} />
              </button>
            </header>

            <DelegationThread
              target={selected}
              currentBot={currentBot}
              currentTurns={currentTurns}
              currentActive={currentActive}
              targetTurns={targetTurns}
              targetActive={targetActive}
              input={input}
              onInput={onInput}
              sending={sending}
              onSend={onSend}
              scrollRef={scrollRef}
              roomy
            />
          </>
        ) : (
          <>
            <header className="flex shrink-0 items-center justify-between gap-3 border-b border-black/[0.07] px-4 py-3 sm:px-5">
              <div className="min-w-0">
                <h3 className="text-[15px] font-semibold text-zinc-900">Bot 面板</h3>
                <p className="mt-0.5 truncate text-[12px] text-zinc-500">
                  与其它 Bot 的委托往来 · {others.length} 个
                </p>
              </div>
              <button
                type="button"
                onClick={onToggle}
                className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
                aria-label="关闭 Bot 面板"
              >
                <XIcon size={14} />
              </button>
            </header>
            <div className="thin-scroll min-h-0 overflow-y-auto p-2">
              {others.length === 0 ? (
                <p className="px-4 py-8 text-center text-[12px] leading-5 text-zinc-500">
                  还没有委托记录。在主对话里 @ 某个 Bot，或点击 Bot 卡片上的对话按钮。
                </p>
              ) : null}
              {others.map((bot) => {
                const count = countFor(bot.id);
                const phase = displayPhaseOf(bot);
                return (
                  <button
                    key={bot.id}
                    type="button"
                    onClick={() => onSelect(bot.id)}
                    className={
                      "flex w-full items-start gap-3 rounded-xl px-3 py-2.5 text-left transition " +
                      (selectedBotId === bot.id ? "bg-black/[0.06]" : "hover:bg-black/[0.04]")
                    }
                  >
                    <BotAvatar
                      name={bot.name}
                      seed={bot.id}
                      avatar={bot.avatar}
                      phase={phase}
                      size={32}
                      animated
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-zinc-900">
                          {bot.name}
                        </span>
                        <span className="shrink-0 text-[11.5px] text-zinc-400">
                          {lastAtOf(bot.id)}
                        </span>
                      </span>
                      <span className="mt-0.5 block truncate text-[12px] text-zinc-500">
                        {statusLabel(phase)}
                        {count > 0 ? " · " + count + " 次往来" : ""}
                      </span>
                    </span>
                    <ChevronDownIcon size={13} className="mt-1 shrink-0 -rotate-90 text-zinc-400" />
                  </button>
                );
              })}
            </div>
          </>
        )}
      </ResizablePanel>
    </div>,
    document.body,
  );
}

function PlanBlock({ plan }: { plan: PlanView }) {
  const total = plan.steps.length;
  const done = plan.steps.filter((step) => step.status === "done").length;
  return (
    <div className="mb-2 rounded-xl border border-black/[0.07] bg-black/[0.015] px-3 py-2.5">
      <div className="mb-1.5 flex items-center justify-between gap-3 text-[11.5px] text-zinc-500">
        <span>执行计划</span>
        <span className="tabular-nums">
          {done}/{total} 完成
        </span>
      </div>
      <ol className="flex flex-col gap-1">
        {plan.steps.map((step, index) => (
          <li key={index} className="flex items-start gap-2 text-[13px] leading-5">
            <span
              className={
                "mt-[3px] flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border text-[10px] " +
                (step.status === "done"
                  ? "border-emerald-500/50 bg-emerald-500/15 text-emerald-700"
                  : step.status === "in_progress"
                    ? "border-amber-500/60 bg-amber-500/15 text-amber-700"
                    : "border-black/[0.14] text-transparent")
              }
              aria-hidden="true"
            >
              {step.status === "done" ? "✓" : step.status === "in_progress" ? "…" : ""}
            </span>
            <span
              className={
                step.status === "done"
                  ? "text-zinc-400 line-through"
                  : step.status === "in_progress"
                    ? "font-medium text-zinc-900"
                    : "text-zinc-700"
              }
            >
              {step.text}
              <span className="sr-only">
                {step.status === "done" ? "（已完成）" : step.status === "in_progress" ? "（进行中）" : "（待办）"}
              </span>
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** 执行轨迹的实时计时：运行中每秒刷新，结束后固定为本轮实际用时 */
function useExecElapsed(startedAt: number, running: boolean, endedAt?: number): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) {
      setNow(Date.now());
      return;
    }
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running]);
  const ms = Math.max(0, (endedAt ?? (running ? now : Date.now())) - startedAt);
  if (ms < 1000) return "不足 1 秒";
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? `${seconds} 秒` : `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

/** 把流式思考尾部整理成 1–2 句完整的话，避免从半个词/半个符号中间开始截断。 */
function thinkingSnippet(raw: string, maxChars = 180): string {
  // 只看尾部一小段即可，避免每帧对整段超长思考做正则与空白折叠。
  const tail = raw.length > 1_200 ? raw.slice(-1_200) : raw;
  const tidy = tail.replace(/\s+/g, " ").trim();
  if (!tidy) return "";
  const sentences = tidy.match(/[^。！？!?；;]+[。！？!?；;]?/g) ?? [tidy];
  let out = "";
  for (let index = sentences.length - 1; index >= 0; index -= 1) {
    const part = sentences[index]?.trim() ?? "";
    if (!part) continue;
    const joined = out ? part + out : part;
    if (out && joined.length > maxChars) break;
    out = joined;
    if (out.length >= Math.min(maxChars, 120)) break;
  }
  if (!out) out = tidy.slice(-maxChars);
  return out.length > maxChars ? "… " + out.slice(-maxChars) : out;
}

/** 运行中步骤的实时耗时：工具开始时计时，每秒刷新，结束后隐藏。 */
function useRunningSeconds(running: boolean): number | null {
  const startedRef = useRef(Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    startedRef.current = Date.now();
    setNow(Date.now());
    const id = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [running]);
  return running ? Math.max(0, Math.floor((now - startedRef.current) / 1000)) : null;
}

/** 单步工具调用：紧凑卡片 + 时间线节点；命令/输出默认单行，点击展开查看全文 */
function ExecutionStep({
  tool,
  index,
  isLast,
}: {
  tool: ToolView;
  index: number;
  isLast: boolean;
}) {
  const running = tool.state === "running";
  const runningSeconds = useRunningSeconds(running);
  const runningLabel =
    runningSeconds === null
      ? ""
      : runningSeconds < 60
        ? `${runningSeconds} 秒`
        : `${Math.floor(runningSeconds / 60)} 分 ${runningSeconds % 60} 秒`;
  const failed = tool.state === "error";
  const summary = tool.summary?.trim() ?? "";
  const preview = tool.preview?.trim() ?? "";
  const previewLines = preview ? preview.split("\n") : [];
  const resultLine = previewLines[0] ?? "";
  const isCommand =
    tool.name === "bash" || tool.name === "http_request" || tool.name.startsWith("browser_");
  const label = toolLabel(tool.name);
  const knownTool = label !== tool.name;
  const hasDetail =
    summary.split("\n").length > 1 ||
    summary.length > 90 ||
    previewLines.length > 1 ||
    preview.length > 90;
  const [open, setOpen] = useState(false);
  const expanded = hasDetail && open;
  return (
    <div className="exec-step-wrap flex gap-2.5">
      <div className="relative flex w-[18px] shrink-0 flex-col items-center">
        <span
          className={
            "exec-node " +
            (running ? "is-running" : failed ? "is-error" : "is-done")
          }
          aria-hidden="true"
        >
          {running ? null : failed ? <XIcon size={10} /> : <CheckIcon size={10} />}
        </span>
        {!isLast ? <span className="exec-rail" aria-hidden="true" /> : null}
      </div>
      <div
        className={
          "exec-step relative min-w-0 flex-1 rounded-xl border px-3 py-2 transition-[border-color,background-color,box-shadow] duration-200 " +
          (running
            ? "exec-step-running border-amber-500/25 shadow-[0_2px_12px_-8px_rgba(180,83,9,0.35)]"
            : failed
              ? "border-rose-500/20 bg-rose-50/45"
              : "border-black/[0.06] bg-white/75 hover:border-black/[0.11] hover:bg-white")
        }
      >
        <div className="flex items-center gap-2">
          <span className="w-5 shrink-0 font-mono text-[10.5px] tabular-nums text-zinc-300">
            {String(index + 1).padStart(2, "0")}
          </span>
          <span
            className={
              "min-w-0 truncate font-medium text-zinc-800 " +
              (knownTool ? "text-[12.5px]" : "font-mono text-[11.5px] text-zinc-700")
            }
            title={tool.name}
          >
            {label}
          </span>
          <span className="ml-auto flex shrink-0 items-center gap-1.5">
            {running ? (
              <span className="inline-flex items-center gap-1.5 text-[11px] font-medium text-amber-700">
                <i className="exec-live-dot" aria-hidden="true" />
                运行中
                {runningLabel ? (
                  <span className="font-normal tabular-nums text-amber-700/75">{runningLabel}</span>
                ) : null}
              </span>
            ) : failed ? (
              <span className="text-[11px] font-medium text-rose-600">
                {tool.errorCode ? errorLabel(tool.errorCode) : "失败"}
              </span>
            ) : null}
            {hasDetail ? (
              <button
                type="button"
                onClick={() => setOpen((value) => !value)}
                aria-expanded={expanded}
                aria-label={expanded ? "收起步骤详情" : "展开步骤详情"}
                className="flex h-5 w-5 items-center justify-center rounded-md text-zinc-400 transition-colors hover:bg-black/[0.06] hover:text-zinc-700"
              >
                <ChevronDownIcon
                  size={12}
                  className={"transition-transform duration-200 " + (expanded ? "rotate-180" : "")}
                />
              </button>
            ) : null}
          </span>
        </div>
        {summary ? (
          isCommand ? (
            <div
              className={
                "exec-command thin-scroll rounded-lg border border-black/[0.035] bg-black/[0.028] font-mono text-[11.5px] leading-5 text-zinc-700 " +
                (expanded ? "is-open mt-2 px-3 py-2" : "mt-1.5 px-2.5 py-1.5")
              }
              title={hasDetail ? undefined : summary}
            >
              {expanded ? (
                <div className="exec-detail-label">命令</div>
              ) : null}
              <span className="exec-command-text whitespace-pre-wrap break-words">
                {tool.name === "bash" ? (
                  <span className="select-none text-zinc-400">$ </span>
                ) : null}
                {summary}
              </span>
            </div>
          ) : (
            <div
              className={
                "exec-summary " +
                (expanded
                  ? "is-open thin-scroll mt-2 rounded-lg border border-black/[0.05] bg-black/[0.02] px-3 py-2"
                  : "mt-1")
              }
              title={hasDetail ? undefined : summary}
            >
              {expanded ? <div className="exec-detail-label">参数</div> : null}
              <p
                className={
                  "text-[11.5px] leading-5 text-zinc-600 " +
                  (expanded ? "whitespace-pre-wrap break-words" : "exec-clamp-2")
                }
              >
                {summary}
              </p>
            </div>
          )
        ) : running ? (
          <p className="pulse-soft mt-1 text-[11.5px] text-zinc-400">正在准备参数…</p>
        ) : null}
        {resultLine ? (
          <div
            className={
              "exec-result-row mt-1.5 flex items-start gap-1.5 text-[11.5px] leading-5 " +
              (expanded ? "is-open" : "")
            }
          >
            <span
              className={
                "exec-result-arrow mt-px shrink-0 " +
                (failed ? "text-rose-400" : "text-zinc-300")
              }
              aria-hidden="true"
            >
              ↳
            </span>
            <div
              className={
                "exec-result-wrap thin-scroll min-w-0 flex-1 " +
                (expanded ? "is-open " : "") +
                (expanded && failed ? "is-error" : "")
              }
            >
              {expanded ? (
                <div
                  className={
                    "exec-detail-label " + (failed ? "exec-detail-label-error" : "")
                  }
                >
                  {failed ? "错误输出" : "输出"}
                </div>
              ) : null}
              <div
                className={
                  "exec-result-text " +
                  (expanded
                    ? "is-open font-mono text-[11.5px] leading-5 " +
                      (failed ? "text-rose-700" : "text-zinc-700")
                    : failed
                      ? "text-rose-600/90"
                      : "text-zinc-500")
                }
                title={hasDetail ? undefined : preview}
              >
                {expanded ? preview : resultLine}
              </div>
            </div>
          </div>
        ) : null}
        {tool.steps && tool.steps.length > 0 ? (
          <div className="mt-1.5 inline-flex items-center rounded-full bg-black/[0.035] px-2 py-0.5 text-[11px] text-zinc-500">
            子代理执行 {tool.steps.length} 步 · 步骤详情见「执行详情」
          </div>
        ) : null}
      </div>
    </div>
  );
}

/**
 * 执行轨迹：运行中逐条追加命令与结果，完成后保留可折叠记录而不是整块消失。
 * 列表内部平滑跟随最新一步，用户上滚后暂停跟随并出现「跟随最新」按钮。
 */
function ExecutionTrace({
  turn,
  active,
  onStop,
}: {
  turn: TurnView;
  active: boolean;
  onStop?: () => void;
}) {
  const running = turn.status === "running";
  // 运行中默认展开；本轮结束后保持展开，历史轮次从快照加载时收起。
  const [open, setOpen] = useState(running);
  const [following, setFollowing] = useState(true);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  // 平滑滚动进行期间忽略 onScroll，否则动画中途会被误判成“用户上滚”而中断跟随。
  const autoFollowRef = useRef(false);
  const elapsed = useExecElapsed(turn.startedAt, running, turn.endedAt);
  const errorCount = turn.tools.filter((tool) => tool.state === "error").length;
  // 只把最终未完成的轮次标成红色失败；已完成轮次里的中间报错多是门禁拦截/重试，
  // 展示为“已恢复”，避免一轮成功任务因为一次中间重试看起来像失败。
  const turnFailed =
    !running &&
    (turn.status === "failed" || turn.status === "aborted" || turn.status === "interrupted");
  const recoveredErrorCount = !running && !turnFailed ? errorCount : 0;
  const traceSignature = turn.tools
    .map(
      (tool) =>
        `${tool.callId}:${tool.state}:${tool.summary?.length ?? 0}:${tool.preview?.length ?? 0}`,
    )
    .join("|");

  useEffect(() => {
    if (running) {
      setOpen(true);
      setFollowing(true);
    }
  }, [running]);

  useEffect(() => {
    if (!open || !following) return;
    const node = bodyRef.current;
    if (!node) return;
    autoFollowRef.current = true;
    followBottom(node, 220);
    const timer = window.setTimeout(() => {
      autoFollowRef.current = false;
    }, 280);
    return () => {
      window.clearTimeout(timer);
      autoFollowRef.current = false;
      cancelFollowBottom(node);
    };
  }, [open, following, traceSignature]);

  return (
    <section
      className="exec-trace-shell fade-in relative mb-3 mt-2.5 overflow-hidden rounded-2xl border border-black/[0.07] bg-white/70"
      aria-label="执行过程"
    >
      <div className="flex items-center gap-1.5 pr-2">
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
          className="flex min-w-0 flex-1 items-center gap-2 px-3 py-2 text-left text-[12px] text-zinc-500 transition-colors hover:bg-black/[0.018] hover:text-zinc-700"
        >
          <span
            className={
              "exec-trace-badge " +
              (running ? "is-running" : turnFailed ? "is-error" : "is-done")
            }
            aria-hidden="true"
          >
            {running ? null : turnFailed ? <XIcon size={10} /> : <CheckIcon size={10} />}
          </span>
          <span className="shrink-0 font-semibold text-zinc-800">执行过程</span>
          <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-zinc-400">
            <span className="rounded-full bg-black/[0.04] px-1.5 py-px tabular-nums text-zinc-500">
              {turn.tools.length} 步
            </span>
            <span className="rounded-full bg-black/[0.04] px-1.5 py-px tabular-nums text-zinc-500">
              用时 {elapsed}
            </span>
            {errorCount > 0 ? (
              turnFailed ? (
                <span className="rounded-full bg-rose-500/10 px-1.5 py-px tabular-nums text-rose-600">
                  {errorCount} 失败
                </span>
              ) : running ? (
                <span className="rounded-full bg-amber-500/10 px-1.5 py-px tabular-nums text-amber-700">
                  {errorCount} 次异常
                </span>
              ) : recoveredErrorCount > 0 ? (
                <span className="rounded-full bg-amber-500/10 px-1.5 py-px tabular-nums text-amber-700">
                  {recoveredErrorCount} 次异常已恢复
                </span>
              ) : null
            ) : null}
          </span>
          {running ? (
            <span className="ml-1 inline-flex shrink-0 items-center gap-1.5 rounded-full bg-amber-500/10 px-2 py-px text-[11px] font-medium text-amber-700">
              <i className="exec-live-dot" aria-hidden="true" />
              进行中
            </span>
          ) : null}
          <ChevronDownIcon
            size={13}
            className={
              "ml-auto shrink-0 text-zinc-400 transition-transform duration-200 " +
              (open ? "rotate-180" : "")
            }
          />
        </button>
        {active && running && onStop ? (
          <button
            type="button"
            onClick={onStop}
            className="shrink-0 rounded-full border border-black/[0.08] bg-white/70 px-2.5 py-1 text-[11.5px] text-zinc-500 transition-colors hover:border-rose-300/70 hover:bg-rose-50 hover:text-rose-600"
          >
            停止
          </button>
        ) : null}
      </div>
      <div className={"exec-trace-body " + (open ? "is-open" : "")}>
        <div className="min-h-0 overflow-hidden">
          <div
            ref={bodyRef}
            onWheel={() => {
              autoFollowRef.current = false;
            }}
            onPointerDown={() => {
              autoFollowRef.current = false;
            }}
            onTouchStart={() => {
              autoFollowRef.current = false;
            }}
            onScroll={(event) => {
              if (autoFollowRef.current) return;
              const node = event.currentTarget;
              const next = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
              setFollowing((value) => (value === next ? value : next));
            }}
            className="thin-scroll exec-trace space-y-2 overflow-y-auto border-t border-black/[0.055] px-3 py-2.5"
          >
            {turn.tools.map((tool, index) => (
              <ExecutionStep
                key={tool.callId}
                tool={tool}
                index={index}
                isLast={index === turn.tools.length - 1}
              />
            ))}
          </div>
        </div>
      </div>
      {open && !following ? (
        <button
          type="button"
          onClick={() => {
            autoFollowRef.current = true;
            setFollowing(true);
          }}
          className="exec-jump-latest absolute bottom-2.5 right-4 inline-flex items-center gap-1 rounded-full border border-black/[0.08] bg-white/95 px-2.5 py-1 text-[11.5px] font-medium text-zinc-600 shadow-[0_4px_14px_-6px_rgba(0,0,0,0.25)] backdrop-blur transition-colors hover:border-black/[0.16] hover:text-zinc-900"
        >
          <ChevronDownIcon size={12} />
          跟随最新
        </button>
      ) : null}
    </section>
  );
}

/** 会话流里的上下文压缩提示：可折叠，展示最近一次压缩或失败原因 */
export function CompactionNotice({ usage }: { usage: ContextUsageView | undefined }) {
  const [open, setOpen] = useState(false);
  const last = usage?.lastCompaction;
  const error = usage?.lastCompactionError;
  if (!last && !error) return null;
  const reasonLabel: Record<string, string> = {
    hard_ceiling: "达到压缩硬线",
    soft_ceiling: "达到软压缩线",
    many_turns: "多轮对话整理",
    tool_burst: "工具调用爆发",
    many_messages: "消息条数较多",
    manual: "手动 /compact",
    context_overflow: "模型上下文溢出",
  };
  return (
    <div className="mx-auto flex w-full max-w-[1040px] justify-center px-2 xl:max-w-[1200px] 2xl:max-w-[1400px]">
      <div
        className={
          "flex max-w-full flex-col rounded-xl border px-3 py-1.5 text-[11.5px] " +
          (error
            ? "border-amber-500/25 bg-amber-500/[0.06] text-amber-800"
            : "border-emerald-500/20 bg-emerald-500/[0.04] text-emerald-800")
        }
      >
        <button
          type="button"
          onClick={() => setOpen((value) => !value)}
          className="flex items-center gap-1.5 text-left"
        >
          <span className="font-medium">{error ? "自动压缩未完成" : "上下文已压缩"}</span>
          {last ? (
            <span className="tabular-nums opacity-80">
              {Math.round(last.before / 1000)}k → {Math.round(last.after / 1000)}k 字符
            </span>
          ) : null}
          <span className="opacity-60">{open ? "收起" : "详情"}</span>
        </button>
        {open ? (
          <div className="mt-1 space-y-0.5 opacity-85">
            {last ? (
              <>
                <div>时间：{new Date(last.at).toLocaleString()}</div>
                <div>
                  原因：{reasonLabel[last.reason] ?? last.reason} · 摘要 {formatCharsClient(last.summaryChars)}
                </div>
              </>
            ) : null}
            {error ? (
              <div>
                最近失败：{new Date(error.at).toLocaleString()} · {error.message}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

function formatCharsClient(value: number): string {
  if (value >= 1000) return (value / 1000).toFixed(1) + "k";
  return String(value);
}

function TurnBlockView({
  turn,
  botId,
  botName,
  botAvatar,
  forwardedName,
  forwardedAvatar,
  forwardedFromName,
  forwardedFromAvatar,
  active = false,
  onStop,
  onOpenDelegation,
  onEdit,
  onRegenerate,
  onSpeak,
  onOpenArtifact,
  onOpenAllArtifacts,
  allArtifactCount,
}: {
  turn: TurnView;
  botId: string;
  botName?: string;
  botAvatar?: BotAvatarStyle;
  forwardedName?: string;
  forwardedAvatar?: BotAvatarStyle;
  forwardedFromName?: string;
  forwardedFromAvatar?: BotAvatarStyle;
  active?: boolean;
  onStop?: () => void;
  onOpenDelegation?: (botId: string) => void;
  /** 编辑用户消息后从这一轮重跑 */
  onEdit?: (turn: TurnView, input: string) => void;
  /** 用原来的输入重新生成 */
  onRegenerate?: (turn: TurnView) => void;
  /** 朗读助手回复 */
  onSpeak?: (text: string) => void;
  /** 在产物浮窗中预览某个文件 */
  onOpenArtifact?: (file: ArtifactRef) => void;
  /** 打开当前会话的全部产物 */
  onOpenAllArtifacts?: () => void;
  allArtifactCount?: number;
}) {
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [editDraft, setEditDraft] = useState(turn.user.content);
  useEffect(() => {
    setEditDraft(turn.user.content);
    setEditing(false);
  }, [turn.id, turn.user.content]);
  const assistant = turn.assistant;
  const rawReply = assistant?.content ?? "";
  // 只有正文变化时才重新清洗；流式帧里历史轮次直接复用上次结果
  const replyText = useMemo(() => (rawReply ? cleanAssistantMarkdown(rawReply) : ""), [rawReply]);
  const failed = turn.status === "failed" || turn.status === "aborted" || turn.status === "interrupted";
  const streaming = active || turn.status === "running";
  const duration = turnDurationText(turn);
  const metaText = turnMetaText(turn);
  const runningTool = streaming
    ? [...turn.tools].reverse().find((tool) => tool.state === "running")
    : undefined;
  const liveThinking = useMemo(() => {
    if (!streaming) return "";
    return thinkingSnippet(assistant?.thinking ?? "");
  }, [assistant?.thinking, streaming]);
  const delegationSplit = useMemo(() => splitDelegationDetail(replyText), [replyText]);
  const delegatedTask = useMemo(() => parseDelegationTask(turn.user.content), [turn.user.content]);
  const name = botName ?? "hl";
  const replyName = turn.forwardedTo ? (forwardedName ?? turn.forwardedTo) : name;
  // 自动通知与定时任务用独立紧凑卡片：不展示整段任务提示词、空用户气泡与「执行详情」。
  // clientTurnId 前缀兼容旧数据（当时还没有 kind 字段）。
  const isAutomated =
    turn.kind === "notice" ||
    turn.kind === "scheduled" ||
    turn.clientTurnId?.startsWith("notice-") ||
    turn.clientTurnId?.startsWith("sched-") ||
    turn.clientTurnId?.startsWith("wf-");
  if (isAutomated) {
    const scheduled =
      turn.kind === "scheduled" ||
      turn.clientTurnId?.startsWith("sched-") ||
      turn.clientTurnId?.startsWith("wf-");
    return (
      <article id={"turn-" + turn.id} className="fade-in flex justify-start">
        <div className="max-w-[85%] rounded-2xl border border-sky-500/20 bg-sky-500/[0.04] px-4 py-3">
          <div className="mb-1.5 flex items-center gap-2 text-[12px] text-zinc-500">
            <span className="rounded-full bg-sky-500/10 px-1.5 py-0.5 font-medium text-sky-700">
              {scheduled ? "定时任务" : "自动通知"}
            </span>
            {scheduled && turn.taskName ? (
              <span className="font-medium text-zinc-700">{turn.taskName}</span>
            ) : null}
            <span>{formatClock(turn.startedAt)}</span>
            {duration ? <span>· 耗时 {duration}</span> : null}
            {turn.status !== "running" && turn.status !== "done" ? (
              <span className={failed ? "text-rose-600" : "text-zinc-500"}>
                {failed ? errorLabel(turn.errorCode ?? turn.status) : turn.status}
              </span>
            ) : null}
            {replyText ? <CopyButton text={replyText} /> : null}
          </div>
          {replyText ? (
            <MarkdownBody
              text={replyText}
              botId={turn.botId}
              className="markdown text-[15px] leading-7 text-zinc-900"
            />
          ) : (
            <div className="text-[13px] text-zinc-400">
              {streaming ? "执行中…" : "（无回复）"}
            </div>
          )}
        </div>
      </article>
    );
  }
  return (
    <article id={"turn-" + turn.id} className="fade-in group flex flex-col gap-5">
      {turn.forwardedBy ? (
        <div className="flex items-start gap-3">
          <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full">
            <BotAvatar
              name={forwardedFromName ?? turn.forwardedBy}
              seed={turn.forwardedBy}
              avatar={forwardedFromAvatar}
              size={28}
            />
          </div>
          <div className="min-w-0 flex-1">
            <div className="mb-1.5 flex items-center gap-1.5 text-[12px] text-zinc-500">
              <span className="font-medium text-zinc-800">
                {forwardedFromName ?? turn.forwardedBy}
              </span>
              <span>· 发起委托</span>
              <span>·</span>
              <span>{formatClock(turn.startedAt)}</span>
            </div>
            <div className="flex max-w-[85%] items-end gap-1">
              <div className="user-bubble min-w-0 whitespace-pre-wrap px-4 py-2.5 text-[15px] leading-7">
                {stripDelegationMention(turn.user.content, [name, botId])}
              </div>
              <CopyButton
                text={stripDelegationMention(turn.user.content, [name, botId])}
                label="复制消息"
                className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.045] hover:text-zinc-700"
              />
            </div>
          </div>
        </div>
      ) : (
        <>
          <div className="flex flex-col items-end gap-1.5">
            {turn.user.content ? (
              turn.forwardedTo && delegatedTask ? (
                <DelegatedTaskCard target={delegatedTask.target} task={delegatedTask.task} />
              ) : (
                <div className="flex max-w-[85%] items-end gap-1">
                  <CopyButton
                    text={turn.user.content}
                    label="复制消息"
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.045] hover:text-zinc-700"
                  />
                  <div className="user-bubble min-w-0 px-4 py-2.5 text-[16px] leading-7">
                    {turn.user.content}
                  </div>
                </div>
              )
            ) : null}
            {editing && onEdit ? (
              <div className="w-full max-w-[85%] rounded-2xl border border-black/[0.12] bg-white p-2.5 shadow-sm">
                <textarea
                  value={editDraft}
                  onChange={(event) => setEditDraft(event.target.value)}
                  rows={3}
                  aria-label="编辑这条消息"
                  className="w-full resize-none bg-transparent text-[14px] leading-6 text-zinc-900 outline-none"
                />
                <div className="mt-2 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setEditing(false)}
                    className="h-7 rounded-lg bg-black/[0.05] px-2.5 text-[12px] text-zinc-600 transition hover:bg-black/[0.09]"
                  >
                    取消
                  </button>
                  <button
                    type="button"
                    disabled={!editDraft.trim()}
                    onClick={() => {
                      onEdit(turn, editDraft.trim());
                      setEditing(false);
                    }}
                    className="h-7 rounded-lg bg-zinc-900 px-2.5 text-[12px] font-medium text-white transition hover:bg-zinc-800 disabled:opacity-40"
                  >
                    重新发送
                  </button>
                </div>
              </div>
            ) : null}
            {turn.user.attachments && turn.user.attachments.length > 0 ? (
              <div className="flex max-w-[85%] flex-wrap justify-end gap-1.5">
                {turn.user.attachments.map((attachment) => (
                  <AttachmentChip
                    key={attachment.id}
                    botId={turn.botId}
                    attachment={attachment}
                    expanded
                  />
                ))}
              </div>
            ) : null}
            {turn.forwardedTo ? (
              <span className="rounded-full border border-black/[0.14] bg-black/[0.07] px-2 py-0.5 text-[12px] text-zinc-800">
                转发给 {forwardedName ?? turn.forwardedTo}
              </span>
            ) : null}
          </div>
          {(turn.userMessages ?? []).map((message) => (
            <div key={message.id} className="flex flex-col items-end gap-1">
              <span className="text-[11.5px] text-zinc-500">
                插话 · {formatClock(message.createdAt)}
              </span>
              <div className="flex max-w-[85%] items-end gap-1">
                <CopyButton
                  text={message.content}
                  label="复制消息"
                  className="flex h-7 w-7 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.045] hover:text-zinc-700"
                />
                <div className="user-bubble min-w-0 whitespace-pre-wrap px-4 py-2.5 text-[16px] leading-7 ring-1 ring-black/[0.05]">
                  {message.content}
                </div>
              </div>
            </div>
          ))}
        </>
      )}

      {turn.forwardedTo ? (
        <div className="rounded-2xl border border-black/[0.08] bg-black/[0.025] px-4 py-3.5">
          <div className="flex items-center gap-2.5">
            <BotAvatar
              name={replyName}
              seed={turn.forwardedTo}
              avatar={forwardedAvatar}
              size={24}
              working={streaming}
            />
            <div className="min-w-0 flex-1">
              <div className="truncate text-[12.5px] text-zinc-500">
                委托给 <span className="font-medium text-zinc-900">{replyName}</span>
              </div>
            </div>
            <span
              className={
                "shrink-0 rounded-full px-2 py-0.5 text-[12px] " +
                (failed
                  ? "bg-rose-500/10 text-rose-600"
                  : streaming
                    ? "bg-[var(--accent)]/10 text-[var(--accent)]"
                    : "bg-black/[0.05] text-zinc-600")
              }
            >
              {failed ? errorLabel(turn.errorCode ?? "失败") : streaming ? "处理中" : "已完成"}
            </span>
          </div>
          {delegationSplit.body.trim() ? (
            <MarkdownBody
              text={delegationSplit.body}
              botId={turn.forwardedTo ?? turn.botId}
              className="markdown markdown-chat mt-2.5 text-zinc-800 [overflow-wrap:anywhere]"
              streaming={streaming}
            />
          ) : streaming ? (
            <p className="mt-2.5 text-[14px] leading-6 text-zinc-500">
              正在处理…
            </p>
          ) : !delegationSplit.detail ? (
            <p className="mt-2.5 text-[14px] leading-6 text-zinc-500">
              （暂无结论）
            </p>
          ) : null}
          {delegationSplit.detail ? <DelegationDetailBar detail={delegationSplit.detail} /> : null}
          <div className="mt-2 flex items-center justify-between gap-3">
            <span className="truncate text-[11.5px] text-zinc-400">
              {formatClock(turn.startedAt)}
              {duration ? ` · 用时 ${duration}` : ""}
            </span>
            <button
              type="button"
              onClick={() => onOpenDelegation?.(turn.forwardedTo as string)}
              title={"打开与 " + replyName + " 的完整对话"}
              aria-label="打开完整对话"
              className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-black/[0.08] bg-white text-zinc-400 transition hover:border-black/20 hover:text-zinc-800"
            >
              <MessageSquareIcon size={11} />
            </button>
          </div>
        </div>
      ) : (
      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full">
                  <BotAvatar
                    name={replyName}
                    seed={turn.botId}
                    avatar={botAvatar}
                    size={28}
                    working={streaming}
                  />
                </div>
        <div className="min-w-0 flex-1">
          <div className="mb-1.5 flex min-h-4 items-center gap-1.5 text-[13px] text-zinc-500">
            <span className="font-medium text-zinc-800">{replyName}</span>
            <span className="text-zinc-700">·</span>
            <span>{formatClock(turn.startedAt)}</span>
            {turn.channel === "voice" ? (
              <span
                className="rounded-full bg-indigo-500/10 px-1.5 py-0.5 text-[11.5px] text-indigo-600"
                title="来自语音通话"
              >
                语音通话
              </span>
            ) : null}
            {turn.queued ? (
              <span className="rounded-full bg-black/[0.06] px-1.5 py-0.5 text-[12px] text-zinc-600">
                排队中
              </span>
            ) : null}
            {replyText ? (
              <CopyButton text={replyText} />
            ) : null}
            {replyText && onSpeak ? (
              <button
                type="button"
                onClick={() => onSpeak(replyText)}
                className="flex h-6 items-center rounded px-2 text-[12px] text-zinc-600 transition hover:bg-black/[0.045] hover:text-zinc-800"
              >
                朗读
              </button>
            ) : null}
            {/* thinking 已从快照剥离，不能再用它判断入口是否显示 */}
            {!turn.queued ? (
              <button
                type="button"
                onClick={() => setDetailsOpen(true)}
                className="flex h-6 items-center rounded px-2 text-[12px] text-zinc-600 transition hover:bg-black/[0.045] hover:text-zinc-800"
              >
                执行详情
              </button>
            ) : null}
          </div>

          {turn.plan && turn.plan.steps.length > 0 ? <PlanBlock plan={turn.plan} /> : null}

          {turn.tools
            .filter(
              (tool): tool is TurnView["tools"][number] & { data: ToolDataView } =>
                Boolean(tool.data) && showToolDataList(tool.name),
            )
            .slice(-2)
            .map((tool) => (
              <ToolDataBlock
                key={tool.callId}
                title={`${toolLabel(tool.name)} · 数据列表`}
                data={tool.data}
              />
            ))}

          {/* 执行过程放在正文之前：步骤自上而下推进，正文只在下方追加，
              完成后不会再有内容突然插到轨迹上面把整块顶下去 */}
          {turn.tools.length > 0 && !turn.queued ? (
            <ExecutionTrace turn={turn} active={active} onStop={onStop} />
          ) : null}

          {replyText ? (
            <MarkdownBody
              text={replyText}
              botId={turn.botId}
              className="markdown markdown-chat answer-in text-zinc-900"
              highlight
              streaming={streaming}
            />
          ) : streaming ? (
            // 工具调用/结果切换时保持这一行常驻，避免「正在思考」反复出现/消失导致界面抖动；
            // 模型思考时露出 1–2 句完整思考摘要；执行长命令时保留最近思考并显示当前动作。
            <div className="flex flex-col gap-1.5 py-1">
              {turn.queued ? (
                <div className="flex min-h-[24px] items-center gap-2 text-[13px] text-zinc-500">
                  <span className="typing-dots">
                    <i />
                    <i />
                    <i />
                  </span>
                  <span className="pulse-soft">排队中，等待前面的任务结束…</span>
                </div>
              ) : runningTool ? (
                <>
                  <div className="exec-running-row">
                    <i className="exec-live-dot" aria-hidden="true" />
                    <span className="exec-running-text">
                      正在{toolLabel(runningTool.name)}…
                    </span>
                  </div>
                  {liveThinking ? (
                    <div className="thinking-live-preview">
                      <span className="thinking-live-label">最近思考</span>
                      <span className="thinking-live-text">{liveThinking}</span>
                    </div>
                  ) : null}
                </>
              ) : (
                <>
                  <div className="flex min-h-[24px] items-center gap-2 text-[13px] text-zinc-500">
                    <span className="typing-dots">
                      <i />
                      <i />
                      <i />
                    </span>
                    <span className="pulse-soft">正在思考…</span>
                  </div>
                  {liveThinking ? (
                    <div className="thinking-live-preview">
                      <span className="thinking-live-label">实时思考</span>
                      <span className="thinking-live-text">{liveThinking}</span>
                    </div>
                  ) : null}
                </>
              )}
            </div>
          ) : null}

          {metaText ? (
            <div className="mt-2 text-[11.5px] leading-5 text-zinc-400" aria-label="本轮耗时与用量">
              {metaText}
            </div>
          ) : null}

          <div className="mt-2.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-zinc-500">
            {turn.status !== "running" && turn.status !== "done" ? (
              <span className={failed ? "text-rose-600" : "text-zinc-500"}>
                {failed ? errorLabel(turn.errorCode ?? turn.status) : turn.status}
              </span>
            ) : null}
            {onRegenerate ? (
              <button
                type="button"
                onClick={() => onRegenerate(turn)}
                className="rounded-full border border-black/[0.08] px-2.5 py-1 text-[12px] text-zinc-600 transition hover:bg-black/[0.045] hover:text-zinc-800"
              >
                重新生成
              </button>
            ) : null}
            {onEdit ? (
              <button
                type="button"
                onClick={() => setEditing((current) => !current)}
                className="rounded-full border border-black/[0.08] px-2.5 py-1 text-[12px] text-zinc-600 transition hover:bg-black/[0.045] hover:text-zinc-800"
              >
                编辑并重发
              </button>
            ) : null}
            {active && onStop && !(streaming && turn.tools.length > 0 && !turn.queued) ? (
              <button
                type="button"
                onClick={onStop}
                className="ml-auto rounded-full border border-black/[0.08] px-2.5 py-1 text-[12px] text-zinc-600 transition hover:border-black/20 hover:text-zinc-800"
              >
                停止本轮
              </button>
            ) : null}
          </div>
        </div>
      </div>
      )}
      {turn.files && turn.files.length > 0 ? (
        <div className="space-y-2 pl-10">
          {turn.files.map((file) => (
            <ArtifactCard
              key={file.path}
              file={{
                ...file,
                botId: botIdFromArtifactUrl(file, turn.botId),
                turnId: turn.id,
                startedAt: turn.startedAt,
              }}
              onPreview={(target) => onOpenArtifact?.(target)}
            />
          ))}
          {onOpenAllArtifacts ? (
            <button
              type="button"
              onClick={onOpenAllArtifacts}
              className="text-[12px] text-zinc-500 transition hover:text-zinc-900 hover:underline"
            >
              查看所有产物（{allArtifactCount ?? turn.files.length}）
            </button>
          ) : null}
        </div>
      ) : null}
      {turn.changes && turn.changes.files.length > 0 ? (
        <details className="ml-10 rounded-xl border border-black/[0.06] bg-black/[0.02] px-3 py-2">
          <summary className="cursor-pointer list-none text-[12px] text-zinc-600">
            本轮改动 {turn.changes.files.length} 个文件
            <span className="ml-2 tabular-nums text-[11.5px] text-zinc-400">
              +{turn.changes.added} / -{turn.changes.removed}
            </span>
          </summary>
          <ul className="mt-2 space-y-1">
            {turn.changes.files.map((file) => (
              <li key={file.path} className="flex items-baseline gap-2 text-[11.5px] text-zinc-600">
                <span
                  className={
                    "shrink-0 rounded px-1 text-[10.5px] " +
                    (file.status === "added"
                      ? "bg-emerald-500/10 text-emerald-700"
                      : file.status === "deleted"
                        ? "bg-rose-500/10 text-rose-700"
                        : "bg-amber-500/10 text-amber-700")
                  }
                >
                  {file.status === "added" ? "新增" : file.status === "deleted" ? "删除" : "修改"}
                </span>
                <span className="min-w-0 break-all font-mono">{file.path}</span>
                {file.added || file.removed ? (
                  <span className="ml-auto shrink-0 tabular-nums text-[10.5px] text-zinc-400">
                    +{file.added} / -{file.removed}
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
          {turn.changes.truncated ? (
            <p className="mt-2 text-[11px] text-zinc-400">改动过多，仅显示前 60 个文件。</p>
          ) : null}
        </details>
      ) : null}
      {detailsOpen ? (
        <TurnDetailsDialog turn={turn} onClose={() => setDetailsOpen(false)} />
      ) : null}
    </article>
  );
}

export const TurnBlock = memo(TurnBlockView, turnBlockPropsEqual);

function sameAvatar(
  prev: BotAvatarStyle | undefined,
  next: BotAvatarStyle | undefined,
): boolean {
  return (
    prev === next ||
    (prev?.shape === next?.shape && prev?.color === next?.color)
  );
}

/**
 * 同一轮的数据没变就跳过重渲染。流式输出时每帧只有正在追加的 Turn 对象会变化，
 * 历史轮次不再跟着做一次整树 diff。
 * onEdit / onRegenerate 由 App 提供稳定引用；其余点击类回调只比较「是否存在」，
 * 调用时由最新一次真实渲染绑定的处理函数执行。
 */
function turnBlockPropsEqual(
  prev: ComponentPropsWithoutRef<typeof TurnBlockView>,
  next: ComponentPropsWithoutRef<typeof TurnBlockView>,
): boolean {
  return (
    prev.turn === next.turn &&
    prev.active === next.active &&
    prev.botId === next.botId &&
    prev.botName === next.botName &&
    sameAvatar(prev.botAvatar, next.botAvatar) &&
    prev.forwardedName === next.forwardedName &&
    sameAvatar(prev.forwardedAvatar, next.forwardedAvatar) &&
    prev.forwardedFromName === next.forwardedFromName &&
    sameAvatar(prev.forwardedFromAvatar, next.forwardedFromAvatar) &&
    prev.allArtifactCount === next.allArtifactCount &&
    prev.onEdit === next.onEdit &&
    prev.onRegenerate === next.onRegenerate &&
    Boolean(prev.onStop) === Boolean(next.onStop) &&
    Boolean(prev.onSpeak) === Boolean(next.onSpeak) &&
    Boolean(prev.onOpenArtifact) === Boolean(next.onOpenArtifact) &&
    Boolean(prev.onOpenAllArtifacts) === Boolean(next.onOpenAllArtifacts) &&
    Boolean(prev.onOpenDelegation) === Boolean(next.onOpenDelegation)
  );
}

const TURN_STATUS_LABELS: Record<string, string> = {
  running: "进行中",
  done: "已完成",
  interrupted: "已中断",
  failed: "失败",
  aborted: "已停止",
};

function turnDurationText(turn: TurnView): string | null {
  if (!turn.endedAt || turn.endedAt < turn.startedAt) return null;
  const ms = turn.endedAt - turn.startedAt;
  if (ms < 1000) return "约 1 秒";
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) return `${seconds} 秒`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest > 0 ? `${minutes} 分 ${rest} 秒` : `${minutes} 分`;
}

/** 单轮用量脚注：费用由服务端按当前模型单价算好，前端只负责展示。 */
function turnUsageText(turn: TurnView): string | null {
  const usage = turn.usage;
  if (!usage || turn.status === "running") return null;
  const digits = (value: number): string => Math.round(value).toLocaleString("zh-CN");
  const parts = [`输入 ${digits(usage.inputTokens)}`, `输出 ${digits(usage.outputTokens)}`];
  if (usage.cacheReadTokens !== undefined || usage.promptCacheMissTokens !== undefined) {
    const input = Math.max(0, usage.inputTokens);
    const hit = usage.cacheReadTokens !== undefined
      ? Math.min(Math.max(0, usage.cacheReadTokens), input)
      : Math.max(0, input - Math.max(0, usage.promptCacheMissTokens ?? 0));
    const miss = Math.max(0, input - hit);
    const rate = input > 0 ? Math.round((hit / input) * 100) : 0;
    parts.push(`缓存命中率 ${rate}%（命中 ${digits(hit)} / 未命中 ${digits(miss)}）`);
  }
  // undefined 表示旧记录没有单价信息；null 才是明确未配置单价。
  parts.push(
    turn.cost === undefined
      ? "费用 —"
      : turn.cost === null
        ? "费用 未配置单价"
        : `费用约 ${turn.cost.toFixed(4)}`,
  );
  return `本轮 ${parts.join(" · ")}`;
}

/**
 * 回复底部脚注：把本轮耗时放在最前面，用户一眼能看到这次任务花了多久；
 * 后面再附 token / 缓存 / 费用信息。
 */
function turnMetaText(turn: TurnView): string | null {
  const duration = turnDurationText(turn);
  const usage = turnUsageText(turn);
  if (!duration && !usage) return null;
  if (duration && usage) {
    return `本轮耗时 ${duration} · ${usage.replace(/^本轮\s*/, "")}`;
  }
  return duration ? `本轮耗时 ${duration}` : usage;
}

/** 弹窗通用行为：锁定页面滚动、Esc 关闭、打开时聚焦、关闭后恢复焦点 */
function useModalChrome(onClose: () => void): React.RefObject<HTMLDivElement | null> {
  const panelRef = useRef<HTMLDivElement | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const originalOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    panelRef.current?.focus();
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        closeRef.current();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.body.style.overflow = originalOverflow;
      previous?.focus();
    };
  }, []);
  return panelRef;
}

/** 执行详情：默认不展示；用户主动打开后才看思考、工具调用与完整输出 */
export function TurnDetailsDialog({
  turn,
  onClose,
}: {
  turn: TurnView;
  onClose: () => void;
}) {
  const [outputs, setOutputs] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const panelRef = useModalChrome(onClose);
  // 流式中的 Turn 自带 thinking；历史 Turn 的快照已剥离，打开详情时再按需读取
  const inlineThinking = turn.assistant?.thinking?.trim() ?? "";
  const [remoteThinking, setRemoteThinking] = useState("");
  const [thinkingLoading, setThinkingLoading] = useState(false);
  useEffect(() => {
    if (inlineThinking) {
      setThinkingLoading(false);
      return;
    }
    let cancelled = false;
    setThinkingLoading(true);
    void api
      .turnThinking(turn.botId, turn.id)
      .then((value) => {
        if (!cancelled) setRemoteThinking(value);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setThinkingLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [turn.botId, turn.id, inlineThinking]);
  const thinking = (inlineThinking || remoteThinking).trim();
  const duration = turnDurationText(turn);
  const status = TURN_STATUS_LABELS[turn.status] ?? turn.status;

  async function loadOutput(callId: string): Promise<void> {
    if (outputs[callId] !== undefined || loading[callId]) return;
    setLoading((current) => ({ ...current, [callId]: true }));
    setErrors((current) => {
      const next = { ...current };
      delete next[callId];
      return next;
    });
    try {
      const text = await api.toolOutput(turn.botId, callId);
      setOutputs((current) => ({ ...current, [callId]: text }));
    } catch (caught) {
      const message =
        caught instanceof ApiError && caught.status === 404
          ? "这条调用没有保存独立输出"
          : caught instanceof Error
            ? caught.message
            : String(caught);
      setErrors((current) => ({ ...current, [callId]: message }));
    } finally {
      setLoading((current) => {
        const next = { ...current };
        delete next[callId];
        return next;
      });
    }
  }

  // 弹窗必须挂在 body 上：消息卡片带 fade-in 的 transform，会成为 fixed 的定位祖先
  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-sm"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <ResizablePanel
        storageKey="hl.dialog.size.turn-details"
        defaultWidth={672}
        panelRef={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-label="执行详情"
        className="sheet flex max-h-[98dvh] max-w-[96vw] flex-col overflow-hidden outline-none"
      >
        <header className="flex shrink-0 items-start gap-3 border-b border-black/[0.07] px-5 py-3.5">
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-[15px] font-semibold text-zinc-900">执行详情</h3>
              <span
                className={
                  "rounded-full px-2 py-0.5 text-[11.5px] " +
                  (turn.status === "done"
                    ? "bg-emerald-500/10 text-emerald-700"
                    : turn.status === "running"
                      ? "bg-amber-500/10 text-amber-700"
                      : "bg-rose-500/10 text-rose-700")
                }
              >
                {status}
              </span>
              {turn.errorCode ? (
                <code className="font-mono text-[12px] text-rose-600">{errorLabel(turn.errorCode)}</code>
              ) : null}
            </div>
            <p className="mt-0.5 text-[12px] text-zinc-500">
              {formatClock(turn.startedAt)}
              {duration ? ` · 用时 ${duration}` : ""}
              {` · ${turn.tools.length} 次工具调用`}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800"
            aria-label="关闭执行详情"
          >
            <XIcon size={14} />
          </button>
        </header>

        <div className="thin-scroll min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {turn.plan && turn.plan.steps.length > 0 ? (
            <div className="mb-5">
              <PlanBlock plan={turn.plan} />
            </div>
          ) : null}
          {thinkingLoading && !thinking ? (
            <p className="mb-5 text-[12px] text-zinc-500">正在读取思考过程…</p>
          ) : null}
          {thinking ? (
            <section className="mb-5">
              <div className="mb-1.5 flex items-baseline justify-between gap-3">
                <h4 className="text-[12px] text-zinc-500">
                  思考过程
                </h4>
                <span className="text-[12px] text-zinc-400">{thinking.length} 字</span>
              </div>
              <pre className="thin-scroll max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-xl bg-black/[0.03] px-3 py-2.5 text-[13px] leading-6 text-zinc-700">
                {thinking}
              </pre>
            </section>
          ) : null}

          <section>
            <h4 className="mb-1.5 text-[12px] text-zinc-500">
              工具调用 · {turn.tools.length}
            </h4>
            {turn.tools.length === 0 ? (
              <p className="rounded-xl bg-black/[0.03] px-3 py-2.5 text-[13px] text-zinc-500">
                本轮没有工具调用
              </p>
            ) : (
              <div className="flex flex-col gap-2">
                {turn.tools.map((tool) => (
                  <div
                    key={tool.callId}
                    className="rounded-xl border border-black/[0.07] px-3 py-2.5"
                  >
                    <div className="flex flex-wrap items-center gap-2 text-[12px]">
                      <code
                        title={tool.name}
                        className="rounded bg-black/[0.04] px-1.5 py-0.5 text-zinc-700"
                      >
                        {toolLabel(tool.name)}
                      </code>
                      <span
                        className={
                          "rounded-full px-2 py-0.5 text-[11.5px] " +
                          (tool.state === "done"
                            ? "bg-emerald-500/10 text-emerald-700"
                            : tool.state === "running"
                              ? "bg-amber-500/10 text-amber-700"
                              : "bg-rose-500/10 text-rose-700")
                        }
                      >
                        {toolStateLabel(tool.state)}
                      </span>
                      {tool.errorCode ? (
                        <span className="text-[12px] text-rose-600">
                          {errorLabel(tool.errorCode)}
                        </span>
                      ) : null}
                    </div>
                    {tool.summary ? (
                      <div className="mt-1.5">
                        <p className="mb-1 text-[11.5px] text-zinc-400">
                          参数
                        </p>
                        <pre className="thin-scroll max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-black/[0.03] px-2.5 py-1.5 font-mono text-[12px] leading-5 text-zinc-600">
                          {tool.summary}
                        </pre>
                      </div>
                    ) : null}
                    {tool.steps && tool.steps.length > 0 ? (
                      <div className="mt-2">
                        <p className="mb-1 text-[11.5px] text-zinc-400">
                          子代理执行步骤 · {tool.steps.length}
                        </p>
                        <div className="flex flex-col gap-1">
                          {tool.steps.map((step, index) => (
                            <div
                              key={index}
                              className={
                                "rounded-lg border px-2 py-1.5 " +
                                (step.state === "error"
                                  ? "border-rose-500/20 bg-rose-500/[0.03]"
                                  : "border-black/[0.06] bg-black/[0.015]")
                              }
                            >
                              <div className="flex flex-wrap items-center gap-1.5 text-[12px]">
                                <span className="w-4 shrink-0 text-right font-mono text-[11px] text-zinc-400">
                                  {index + 1}.
                                </span>
                                <span className="font-medium text-zinc-800">
                                  {toolLabel(step.name)}
                                </span>
                                <code
                                  className="min-w-0 truncate font-mono text-[10.5px] text-zinc-400"
                                  title={step.name}
                                >
                                  {step.name}
                                </code>
                                <span
                                  className={
                                    "rounded-full px-1.5 py-0.5 text-[10.5px] " +
                                    (step.state === "done"
                                      ? "bg-emerald-500/10 text-emerald-700"
                                      : "bg-rose-500/10 text-rose-700")
                                  }
                                >
                                  {toolStateLabel(step.state)}
                                </span>
                                {step.errorCode ? (
                                  <span className="text-[11px] text-rose-600">
                                    {errorLabel(step.errorCode)}
                                  </span>
                                ) : null}
                              </div>
                              {step.summary ? (
                                <pre className="thin-scroll mt-1 max-h-20 overflow-y-auto whitespace-pre-wrap break-words rounded bg-black/[0.03] px-2 py-1 font-mono text-[11.5px] leading-5 text-zinc-600">
                                  {step.summary}
                                </pre>
                              ) : null}
                              {step.preview ? (
                                <pre className="thin-scroll mt-1 max-h-24 overflow-y-auto whitespace-pre-wrap break-words rounded bg-black/[0.03] px-2 py-1 font-mono text-[11.5px] leading-5 text-zinc-500">
                                  {step.preview}
                                </pre>
                              ) : null}
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : null}
                    {tool.preview ? (
                      <div className="mt-2">
                        <p className="mb-1 text-[11.5px] text-zinc-400">
                          输出预览
                        </p>
                        <pre className="thin-scroll max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-black/[0.03] px-2.5 py-2 font-mono text-[12px] leading-5 text-zinc-600">
                          {tool.preview}
                        </pre>
                      </div>
                    ) : null}
                    {tool.state !== "running" ? (
                      <div className="mt-2">
                        {outputs[tool.callId] === undefined ? (
                          <>
                            <button
                              type="button"
                              onClick={() => void loadOutput(tool.callId)}
                              disabled={loading[tool.callId]}
                              className="rounded-lg border border-black/[0.08] px-2.5 py-1 text-[12px] text-zinc-600 transition hover:bg-black/[0.04] disabled:cursor-default disabled:opacity-50"
                            >
                              {loading[tool.callId]
                                ? "读取中…"
                                : errors[tool.callId]
                                  ? "重试读取完整输出"
                                  : "查看完整输出"}
                            </button>
                            {errors[tool.callId] ? (
                              <p className="mt-1.5 text-[12px] text-rose-600">
                                {errors[tool.callId]}
                              </p>
                            ) : null}
                          </>
                        ) : (
                          <div>
                            <div className="mb-1 flex items-center justify-between gap-3">
                              <p className="text-[11.5px] text-zinc-400">
                                完整输出 · {outputs[tool.callId].length} 字
                              </p>
                              <button
                                type="button"
                                onClick={() =>
                                  setCollapsed((current) => ({
                                    ...current,
                                    [tool.callId]: !current[tool.callId],
                                  }))
                                }
                                className="text-[12px] text-zinc-500 transition hover:text-zinc-800"
                              >
                                {collapsed[tool.callId] ? "展开" : "收起"}
                              </button>
                            </div>
                            {collapsed[tool.callId] ? null : (
                              <pre className="thin-scroll max-h-80 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-black/[0.03] px-2.5 py-2 font-mono text-[12px] leading-5 text-zinc-600">
                                {outputs[tool.callId] || "（空输出）"}
                              </pre>
                            )}
                          </div>
                        )}
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            )}
          </section>
          <p className="mt-4 rounded-xl bg-black/[0.02] px-3 py-2 text-[12px] leading-5 text-zinc-400">
            完整执行记录保存在本机的 conversation.json、log.jsonl 与工具输出目录，便于事后定位。
          </p>
        </div>
      </ResizablePanel>
    </div>,
    document.body,
  );
}

/** 侧栏未读数。委派结果落到收件箱时靠它被看见，不另开收件箱页面。 */
export function UnreadBadge({ count, className = "" }: { count: number; className?: string }) {
  if (count <= 0) return null;
  const label = count + " 条未读";
  return (
    <span
      className={
        "inline-flex min-w-[1.1rem] items-center justify-center rounded-full bg-rose-500 px-1 text-[11.5px] font-semibold leading-4 text-white " +
        className
      }
      title={label}
      aria-label={label}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

export const OtherBotRow = memo(function OtherBotRow({
  item,
  active,
  phase,
  presence,
  rail = false,
  onSwitchBot,
  onOpenBotSettings,
  onPrefetchBot,
}: {
  item: BotSummary;
  active: boolean;
  phase: BotAvatarPhase;
  presence: BotPresence;
  rail?: boolean;
  onSwitchBot: (botId: string) => void;
  onOpenBotSettings: (botId: string) => void;
  onPrefetchBot: (botId: string) => void;
}) {
  const prefetchTimerRef = useRef<number | null>(null);
  const cancelPrefetch = (): void => {
    if (prefetchTimerRef.current === null) return;
    window.clearTimeout(prefetchTimerRef.current);
    prefetchTimerRef.current = null;
  };
  useEffect(() => cancelPrefetch, []);
  // 悬停稍等片刻再预取，鼠标扫过侧栏时不会连续打出一串请求
  const prefetchSoon = (): void => {
    if (prefetchTimerRef.current !== null) return;
    prefetchTimerRef.current = window.setTimeout(() => {
      prefetchTimerRef.current = null;
      onPrefetchBot(item.id);
    }, 90);
  };
  const prefetchNow = (): void => {
    cancelPrefetch();
    onPrefetchBot(item.id);
  };
  const prefetchHandlers = {
    onPointerEnter: prefetchSoon,
    onPointerDown: prefetchNow,
    onFocus: prefetchSoon,
    onBlur: cancelPrefetch,
  };
  // 侧栏只在当前 Bot 或正在执行/等待确认时播放动画，其余保持静态帧
  const avatarAnimated = shouldAnimateSidebarAvatar(active, phase);
  if (rail) {
    return (
      <button
        type="button"
        title={item.name + " · " + presenceLabel(presence)}
        onClick={() => onSwitchBot(item.id)}
        {...prefetchHandlers}
        onContextMenu={(event) => {
          event.preventDefault();
          onOpenBotSettings(item.id);
        }}
        className="group relative mx-auto mb-2 flex h-9 w-9 items-center justify-center rounded-full"
      >
        <span
          className={
            "flex h-9 w-9 items-center justify-center rounded-full " +
            (active ? "source-rail-active" : "")
          }
        >
          <BotAvatar
            name={item.name}
            seed={item.id}
            avatar={item.avatar}
            colorOverride={item.ui?.color}
            phase={phase}
            size={36}
            animated={avatarAnimated}
          />
        </span>
        <span
          title={presenceLabel(presence)}
          className={
            "presence-ring absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full " +
            presenceDotClass(presence)
          }
        />
        <UnreadBadge count={item.unread} className="absolute -right-1 -top-1" />
      </button>
    );
  }

  return (
    <div
      {...prefetchHandlers}
      onContextMenu={(event) => {
        event.preventDefault();
        onOpenBotSettings(item.id);
      }}
      className={
        "source-row group relative mb-0.5 px-2.5 py-2 transition " +
        (active ? "source-row-active" : "")
      }
    >
      {/* 覆盖整行的选择按钮，避免 role=button 里再嵌真实按钮 */}
      <button
        type="button"
        onClick={() => onSwitchBot(item.id)}
        aria-current={active ? "true" : undefined}
        aria-label={"打开 " + item.name}
        className="absolute inset-0 rounded-xl focus:outline-none focus-visible:ring-2 focus-visible:ring-zinc-400"
      />
      <div className="pointer-events-none relative flex items-center gap-2.5">
        <div className="relative shrink-0">
          <div className="flex h-8 w-8 items-center justify-center rounded-full">
            <BotAvatar
              name={item.name}
              seed={item.id}
              avatar={item.avatar}
              colorOverride={item.ui?.color}
              phase={phase}
              size={32}
              animated={avatarAnimated}
            />
          </div>
        </div>
        <div className="min-w-0 flex-1 pr-[40px] md:pr-0">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-[14px] font-medium">{item.name}</span>
            {item.deployment?.ownerNodeId || item.deployment?.connectionId ? (
              <span
                className="shrink-0 rounded-full bg-[var(--surface-2)] px-1.5 py-px text-[10px] text-[var(--text-3)]"
                title={item.deployment.ownerNodeId ? "部署在远端节点" : "部署在远端主机"}
              >
                远端
              </span>
            ) : null}
            <UnreadBadge count={item.unread} />
          </div>
          <div className="flex items-center gap-1.5 text-[13px] text-zinc-500">
            <span className="min-w-0 flex-1 truncate">
              {item.currentActivity?.title
                ? item.currentActivity.title
                : statusLabel(phase)}
            </span>
            {item.queuedTasks ? (
              <span className="shrink-0 rounded-full bg-amber-500/10 px-1.5 text-[10px] text-amber-700">
                排队 {item.queuedTasks}
              </span>
            ) : null}
            <span
              title={presenceLabel(presence)}
              className="ml-auto flex shrink-0 items-center gap-1 text-[11.5px] text-zinc-500 transition-opacity md:group-hover:opacity-0 md:group-focus-within:opacity-0"
            >
              <span className={"h-1.5 w-1.5 rounded-full " + presenceDotClass(presence)} />
              {presenceLabel(presence)}
            </span>
          </div>
        </div>
        <div className="pointer-events-auto absolute right-0 top-1/2 z-10 flex -translate-y-1/2 items-center gap-1 transition-opacity md:pointer-events-none md:opacity-0 md:group-hover:pointer-events-auto md:group-hover:opacity-100 md:group-focus-within:pointer-events-auto md:group-focus-within:opacity-100">
          <button
            type="button"
            onClick={(event) => {
              event.stopPropagation();
              onOpenBotSettings(item.id);
            }}
            className="source-action flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-700 md:h-7 md:w-7"
            aria-label={"配置 " + item.name}
            title="Bot 配置（右键）"
          >
            <SettingsIcon size={12} />
          </button>
        </div>
      </div>
    </div>
  );
});

export function CopyButton({
  text,
  label = "复制回复",
  className = "ml-1 flex h-7 w-7 items-center justify-center rounded text-zinc-500 opacity-60 transition hover:bg-black/[0.045] hover:text-zinc-700 focus-visible:opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100",
}: {
  text: string;
  label?: string;
  className?: string;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  return (
    <button
      type="button"
      onClick={() => {
        const clipboard = navigator.clipboard;
        if (!clipboard) return;
        void clipboard
          .writeText(text)
          .then(() => {
            setCopied(true);
            if (timerRef.current !== null) window.clearTimeout(timerRef.current);
            timerRef.current = window.setTimeout(() => {
              timerRef.current = null;
              setCopied(false);
            }, 1500);
          })
          .catch(() => undefined);
      }}
      className={className}
      aria-label={label}
      title={label}
    >
      {copied ? <CheckIcon size={11} className="text-emerald-400" /> : <CopyIcon size={11} />}
    </button>
  );
}

export function EmptyState({
  bot,
  workspaceName,
  onPrompt,
  onOpenHistory,
  children,
}: {
  bot: BotSummary;
  workspaceName?: string;
  onPrompt: (text: string) => void;
  onOpenHistory?: () => void;
  children: React.ReactNode;
}) {
  const prompts = ["看看当前目录有什么", "总结一下这个项目", "帮我写一个待办清单"];
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center px-4 pb-8 pt-4 text-center sm:pb-12 sm:pt-6">
      <div className="flex flex-col items-center">
        <svg
          viewBox="0 0 120 92"
          aria-hidden="true"
          className="h-[92px] w-[120px] text-zinc-700"
          fill="none"
        >
          <path
            d="M31 70c-12 0-21-9-21-20 0-10 8-18 18-19 4-13 16-21 30-21 15 0 27 10 30 23 10 0 18 8 18 18 0 11-9 19-20 19H31z"
            stroke="currentColor"
            strokeWidth="2.6"
            strokeLinejoin="round"
          />
          <circle cx="48" cy="47" r="2.8" fill="currentColor" />
          <circle cx="70" cy="47" r="2.8" fill="currentColor" />
          <path
            d="M46 70c-1 5-4 7-8 6M70 70c1 5 4 7 8 6"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
          <path
            d="M93 24l6-4M96 33l7-2M94 16l3-6"
            stroke="currentColor"
            strokeWidth="2.2"
            strokeLinecap="round"
          />
        </svg>
        <h2 className="mt-7 text-[28px] font-medium leading-tight tracking-[-0.02em] text-zinc-900 sm:text-[34px]">
          今天想在{" "}
          <span className="border-b border-dotted border-zinc-500 pb-0.5">
            {workspaceName ?? bot.name}
          </span>{" "}
          里做点什么？
        </h2>
        {onOpenHistory ? (
          <button
            type="button"
            onClick={onOpenHistory}
            className="mt-3 text-[12px] text-[var(--link)] underline-offset-2 hover:underline"
          >
            查看完整历史对话 →
          </button>
        ) : null}
      </div>

      <div className="mt-9 w-full max-w-3xl text-left">{children}</div>

      <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
        {prompts.map((prompt) => (
          <button
            key={prompt}
            type="button"
            onClick={() => onPrompt(prompt)}
            className="rounded-full border border-black/[0.09] bg-black/[0.03] px-3.5 py-1.5 text-[13px] text-zinc-600 transition hover:border-black/[0.16] hover:bg-black/[0.05] hover:text-zinc-800"
          >
            {prompt}
          </button>
        ))}
      </div>
    </div>
  );
}

export function AuthRequired({ onRetry }: { onRetry: () => void }) {
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!username.trim() || !password) return;
    setBusy(true);
    setError("");
    try {
      await api.login(username.trim(), password);
      onRetry();
    } catch (e) {
      const code = e instanceof ApiError ? e.code : "";
      if (code === "ACCOUNT_LOCKED") setError("账户已临时锁定，请稍后重试");
      else if (code === "INVALID_CREDENTIALS" || code === "INVALID_ARGS") setError("用户名或密码错误");
      else setError(e instanceof Error && e.message ? e.message : "登录失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="app-shell relative flex min-h-[100dvh] items-center justify-center px-4 py-10 text-zinc-800">
      <div className="w-full max-w-md">
        <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl bg-black/[0.05] text-base font-semibold text-zinc-800">hl</div>
        <div className="sheet mt-7 p-6">
          <div className="text-[12px] font-medium text-zinc-500">hl web</div>
          <h1 className="mt-2 text-xl font-semibold tracking-tight text-zinc-900">登录后继续</h1>
          <p className="mt-2.5 text-[13px] leading-6 text-zinc-500">请使用 Gateway 账号登录；所有账号统一在 Gateway 管理。hl-web 可以执行本机命令，访问受限。</p>
          <form onSubmit={submit} className="mt-5 space-y-3">
            <label className="block">
              <span className="text-[12px] text-zinc-500">用户名</span>
              <input type="text" value={username} onChange={(e) => setUsername(e.target.value)} autoComplete="username" className="mt-1 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-[13px] outline-none focus:border-black/30" />
            </label>
            <label className="block">
              <span className="text-[12px] text-zinc-500">密码</span>
              <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" className="mt-1 w-full rounded-xl border border-black/10 bg-white px-3 py-2 text-[13px] outline-none focus:border-black/30" />
            </label>
            {error && <p className="text-[12px] text-red-600">{error}</p>}
            <button type="submit" disabled={busy || !username.trim() || !password} className="w-full rounded-xl bg-zinc-900 py-2.5 text-[13px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-50">
              {busy ? "登录中…" : "登录"}
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
export function BootScreen() {
  return (
    <div className="app-shell flex h-[100dvh] items-center justify-center text-zinc-600">
      <div className="flex flex-col items-center gap-4">
        <div className="animate-pulse">
          <BrandMark size={48} />
        </div>
        <p className="text-[12px] text-zinc-500">正在连接 hl host…</p>
      </div>
    </div>
  );
}


export function AttachmentChip({
  botId,
  attachment,
  pending = false,
  expanded = false,
  onRemove,
}: {
  botId: string;
  attachment: PendingAttachment;
  pending?: boolean;
  /** 消息里的图片直接大图展示；输入框草稿仍用紧凑样式 */
  expanded?: boolean;
  onRemove?: () => void;
}) {
  const isImage = attachment.mime.startsWith("image/");
  const isVideo = attachment.mime.startsWith("video/");
  const url =
    attachment.previewUrl ??
    (attachment.path ? api.attachmentUrl(botId, attachment.path) : undefined);
  if (expanded && isVideo && url) {
    return (
      <div className="w-fit max-w-full space-y-1 rounded-xl border border-black/[0.07] bg-white p-1.5 shadow-sm">
        <video
          src={url}
          controls
          preload="metadata"
          playsInline
          className="block max-h-[360px] max-w-full rounded-lg bg-black"
        />
        <div className="truncate px-1 pb-0.5 text-[12px] text-zinc-600" title={attachment.name}>
          {attachment.name}
        </div>
      </div>
    );
  }
  if (expanded && isImage && url) {
    return (
      <div className="w-fit max-w-full space-y-1 rounded-xl border border-black/[0.07] bg-white p-1.5 shadow-sm">
        <img
          src={url}
          alt={attachment.name}
          className="max-h-[420px] max-w-full rounded-lg object-contain"
        />
        <div className="truncate px-1 pb-0.5 text-[12px] text-zinc-600" title={attachment.name}>
          {attachment.name}
        </div>
      </div>
    );
  }
  return (
    <div className="flex max-w-[220px] items-center gap-2 rounded-xl border border-black/[0.08] bg-white p-1 pr-1.5 shadow-sm">
      {isImage && url ? (
        <img
          src={url}
          alt={attachment.name}
          className="h-9 w-9 shrink-0 rounded-lg object-cover"
        />
      ) : (
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-black/[0.04] text-zinc-500">
          {isVideo ? <PlayIcon size={16} /> : <FileIcon size={16} />}
        </span>
      )}
      <span className="min-w-0 flex-1">
        <span
          className="block truncate text-[12px] leading-4 text-zinc-700"
          title={attachment.name}
        >
          {attachment.name}
        </span>
        <span className="block text-[11.5px] leading-4 text-zinc-400">
          {pending || attachment.uploading ? "上传中…" : formatBytes(attachment.size)}
        </span>
      </span>
      {onRemove ? (
        <button
          type="button"
          onClick={onRemove}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-zinc-400 transition hover:bg-black/[0.05] hover:text-zinc-700"
          aria-label={"移除 " + attachment.name}
        >
          <XIcon size={10} />
        </button>
      ) : null}
    </div>
  );
}


/** 切换 Bot 且尚无缓存时的对话骨架：避免先闪空状态欢迎页再整页替换 */
export function ConversationSkeleton() {
  return (
    <div role="status" aria-live="polite" className="flex flex-1 flex-col gap-6 py-2">
      <span className="sr-only">正在加载对话…</span>
      <div className="flex justify-end">
        <div className="h-11 w-[52%] max-w-[420px] animate-pulse rounded-2xl bg-black/[0.055]" />
      </div>
      <div className="flex items-start gap-3">
        <div className="h-7 w-7 shrink-0 animate-pulse rounded-full bg-black/[0.06]" />
        <div className="min-w-0 flex-1 space-y-2.5">
          <div className="h-3 w-28 animate-pulse rounded bg-black/[0.05]" />
          <div className="h-4 w-[92%] animate-pulse rounded bg-black/[0.045]" />
          <div className="h-4 w-[78%] animate-pulse rounded bg-black/[0.045]" />
          <div className="h-4 w-[64%] animate-pulse rounded bg-black/[0.04]" />
        </div>
      </div>
      <div className="flex justify-end">
        <div className="h-11 w-[42%] max-w-[340px] animate-pulse rounded-2xl bg-black/[0.045]" />
      </div>
      <div className="flex items-start gap-3">
        <div className="h-7 w-7 shrink-0 animate-pulse rounded-full bg-black/[0.045]" />
        <div className="min-w-0 flex-1 space-y-2.5">
          <div className="h-3 w-24 animate-pulse rounded bg-black/[0.04]" />
          <div className="h-4 w-[85%] animate-pulse rounded bg-black/[0.04]" />
          <div className="h-4 w-[70%] animate-pulse rounded bg-black/[0.035]" />
        </div>
      </div>
    </div>
  );
}

/** 按需加载面板时的占位：画成页面骨架，不再盖一层整页白纱 */
export function PageLoading() {
  return (
    <div
      role="status"
      aria-live="polite"
      className="fixed inset-0 z-40 flex flex-col bg-[var(--bg)]"
    >
      <span className="sr-only">加载中…</span>
      <div className="flex h-14 shrink-0 items-center gap-3 border-b border-black/[0.06] px-4 sm:px-6">
        <span className="h-4 w-4 animate-pulse rounded-md bg-black/[0.08]" />
        <span className="h-4 w-20 animate-pulse rounded-md bg-black/[0.06]" />
        <span className="ml-auto h-7 w-16 animate-pulse rounded-lg bg-black/[0.05]" />
      </div>
      <div className="min-h-0 flex-1 overflow-hidden px-4 py-4 sm:px-6">
        <div className="mx-auto w-full max-w-[1100px] space-y-4">
          <div className="h-16 animate-pulse rounded-2xl bg-black/[0.035]" />
          <div className="h-9 animate-pulse rounded-lg bg-black/[0.03]" />
          <div className="grid gap-2 sm:grid-cols-2">
            {[0, 1, 2, 3, 4, 5].map((index) => (
              <div key={index} className="h-24 animate-pulse rounded-xl bg-black/[0.03]" />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
