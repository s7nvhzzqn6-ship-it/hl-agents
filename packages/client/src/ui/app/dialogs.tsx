import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type {
  BotAvatarColor,
  BotAvatarShape,
  BotSummary,
  BotTemplate,
  RemoteConnectionView,
  ToolView,
  TurnView,
} from "@hl/contracts";
import { delegationBriefOf } from "@hl/contracts";
import { api, ApiError } from "../../core/index.ts";
import { ResizablePanel } from "../dialog-resize.tsx";
import { AvatarPicker } from "../avatar-picker.tsx";
import { useDirectoryPicker } from "../use-directory-picker.tsx";
import { BotAvatar } from "../bot-avatar.tsx";
import { ArrowUpIcon, CheckIcon, ChevronDownIcon, FolderIcon, XIcon } from "../icons.tsx";
import { errorLabel, toolLabel, toolStateLabel } from "../bot-settings/tool-labels.ts";
import { displayPhaseOf, formatClock, statusLabel, workspaceEnvHint, workspaceEnvLabel, workspacePathPlaceholder } from "./helpers.ts";
import {
  DelegatedBriefCard,
  DelegationDetailBar,
  DelegatedTaskCard,
  MarkdownBody,
  PlanBlock,
  stripDelegationMention,
  turnDurationText,
} from "./components.tsx";
import { parseDelegationTask, splitDelegationDetail } from "./delegation-detail.ts";
import {
  executionRoundLabel,
  executionSummaryText,
  groupExecutionTools,
  LEGACY_DETAILS_INITIAL,
  LEGACY_DETAILS_PAGE,
  legacyVisibleSteps,
} from "./execution-groups.ts";
import { cleanAssistantMarkdown } from "./artifacts.ts";
import { RemoteBotTokenPanel } from "./remote-bot-token.tsx";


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
  const [purpose, setPurpose] = useState("");
  const [specialtiesDraft, setSpecialtiesDraft] = useState("");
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
        const parsedSpecialties = specialtiesDraft
          .split(/[,，\n]/)
          .map((entry) => entry.trim())
          .filter(Boolean)
          .slice(0, 8);
        created = await api.createBot({
          name: trimmed,
          ...(purpose.trim() ? { purpose: purpose.trim() } : {}),
          ...(trimmedGroup ? { group: trimmedGroup } : {}),
          ...(parsedSpecialties.length > 0 ? { specialties: parsedSpecialties } : {}),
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

          <input
            value={purpose}
            onChange={(event) => setPurpose(event.target.value)}
            maxLength={200}
            placeholder="职责说明（可选，如 表格与数据整理）"
            aria-label="职责说明"
            spellCheck={false}
            className="mt-2.5 h-10 w-full rounded-xl border border-black/[0.06] bg-white px-4 text-center text-[13px] text-zinc-800 shadow-sm placeholder:text-zinc-400 focus:border-black/[0.16] focus:outline-none"
          />
          <input
            value={specialtiesDraft}
            onChange={(event) => setSpecialtiesDraft(event.target.value)}
            placeholder="专长标签（可选，逗号分隔，如 代码调试, 日程安排）"
            aria-label="专长标签"
            spellCheck={false}
            className="mt-2 h-10 w-full rounded-xl border border-black/[0.06] bg-white px-4 text-center text-[13px] text-zinc-800 shadow-sm placeholder:text-zinc-400 focus:border-black/[0.16] focus:outline-none"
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
                <RemoteBotTokenPanel
                  className="mt-2 text-left"
                  issuedToken={issuedToken}
                  tokenOpen={tokenOpen}
                  tokenInstance={tokenInstance}
                  onTokenInstance={setTokenInstance}
                  tokenBusy={tokenBusy}
                  onIssue={() => void issueToken()}
                  onOpen={() => setTokenOpen(true)}
                />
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

/** Bot 面板（弹窗）：Bot 列表与委托往来 */
export function DelegationThread({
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
    ? (delegationBriefOf(activeOut)?.task ??
      stripDelegationMention(activeOut.user.content, [target.name, target.id]))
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
          const incomingBrief = delegationBriefOf(turn);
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
                  {incomingBrief ? (
                    <DelegatedBriefCard
                      task={incomingBrief.task}
                      context={incomingBrief.context}
                      background={incomingBrief.background}
                    />
                  ) : (
                    <div className="whitespace-pre-wrap [overflow-wrap:anywhere] rounded-xl bg-black/[0.03] px-3 py-2 text-[13px] leading-5 text-zinc-800">
                      {message || "（无内容）"}
                    </div>
                  )}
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
      className="keyboard-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-sm"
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

/** 执行详情：默认不展示；用户主动打开后才看思考、工具调用与完整输出 */
const TURN_STATUS_LABELS: Record<string, string> = {
  running: "进行中",
  done: "已完成",
  interrupted: "已中断",
  failed: "失败",
  aborted: "已停止",
};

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
  const [legacyVisible, setLegacyVisible] = useState(LEGACY_DETAILS_INITIAL);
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
  const executionGroups = groupExecutionTools(turn);
  const executionText = executionSummaryText(turn);
  const legacyTools = executionGroups.groups[0]?.tools ?? [];
  const legacyShown = Math.min(legacyTools.length, legacyVisible);
  const legacyRemaining = legacyTools.length - legacyShown;

  function renderToolCard(tool: ToolView) {
    return (
      <div key={tool.callId} className="rounded-xl border border-black/[0.07] px-3 py-2.5">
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
            <p className="mb-1 text-[11.5px] text-zinc-400">参数</p>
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
            <p className="mb-1 text-[11.5px] text-zinc-400">输出预览</p>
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
    );
  }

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
      className="keyboard-overlay fixed inset-0 z-50 flex items-center justify-center bg-black/25 p-4 backdrop-blur-sm"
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
              {executionText ? ` · ${executionText}` : ""}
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
              执行步骤{executionText ? ` · ${executionText}` : ""}
            </h4>
            {turn.tools.length === 0 ? (
              <p className="rounded-xl bg-black/[0.03] px-3 py-2.5 text-[13px] text-zinc-500">
                本轮没有工具调用
              </p>
            ) : executionGroups.legacy ? (
              <div className="flex flex-col gap-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-zinc-400">
                  <span>旧版本未保存每步所属轮次，以下按执行顺序展示</span>
                  <span className="tabular-nums">{legacyTools.length} 步操作</span>
                </div>
                <div className="flex flex-col gap-2">
                  {legacyTools.slice(0, legacyShown).map(renderToolCard)}
                </div>
                {legacyRemaining > 0 ? (
                  <button
                    type="button"
                    onClick={() =>
                      setLegacyVisible((current) =>
                        legacyVisibleSteps(current, legacyTools.length, LEGACY_DETAILS_PAGE),
                      )
                    }
                    className="rounded-xl border border-black/[0.08] px-3 py-2 text-[12px] text-zinc-600 transition hover:bg-black/[0.04]"
                  >
                    再显示 {Math.min(LEGACY_DETAILS_PAGE, legacyRemaining)} 步（还剩 {legacyRemaining} 步）
                  </button>
                ) : legacyTools.length > LEGACY_DETAILS_INITIAL ? (
                  <button
                    type="button"
                    onClick={() => setLegacyVisible(LEGACY_DETAILS_INITIAL)}
                    className="rounded-xl border border-black/[0.08] px-3 py-2 text-[12px] text-zinc-600 transition hover:bg-black/[0.04]"
                  >
                    收起
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {executionGroups.groups.map((group, groupIndex) => (
                  <div key={(group.round ?? "legacy") + ":" + groupIndex} className="flex flex-col gap-2">
                    <div className="flex flex-wrap items-center gap-2 text-[12px] text-zinc-500">
                      <span className="rounded-full bg-black/[0.04] px-2 py-0.5 font-medium text-zinc-700">
                        {executionRoundLabel(group.round)}
                      </span>
                      <span>{group.tools.length} 步操作</span>
                      {group.errorCount > 0 ? (
                        <span className="text-rose-600">{group.errorCount} 异常</span>
                      ) : null}
                    </div>
                    {group.tools.map(renderToolCard)}
                  </div>
                ))}
                {turn.status !== "running" &&
                executionGroups.rounds !== undefined &&
                executionGroups.lastToolRound > 0 &&
                executionGroups.rounds > executionGroups.lastToolRound ? (
                  <div className="flex items-center gap-2 rounded-xl border border-black/[0.06] px-3 py-2 text-[12px] text-zinc-500">
                    <span className="rounded-full bg-black/[0.04] px-2 py-0.5 font-medium text-zinc-700">
                      第 {executionGroups.rounds} 轮
                    </span>
                    <span>最终回复</span>
                  </div>
                ) : null}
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
