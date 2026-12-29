import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AttachmentView,
  HostEvent,
  RoomApprovalView,
  RoomMemberView,
  RoomRootView,
  RoomTimelineView,
  RoomTurnView,
  SharedRoomImportItem,
} from "@hl/contracts";
import { api } from "../../core/index.ts";
import { gatewayApi } from "../../core/gateway-api.ts";
import { BotAvatar } from "../bot-avatar.tsx";
import {
  ArrowDownIcon,
  ArrowUpIcon,
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  MenuIcon,
  MoreIcon,
  PanelLeftCloseIcon,
  PanelLeftOpenIcon,
  PlusIcon,
  ScreenshotIcon,
  SettingsIcon,
  StopIcon,
  XIcon,
} from "../icons.tsx";
import { MarkdownBody } from "../app/components.tsx";
import { useScreenCapture } from "../app/screen-capture.tsx";
import { RoomFaceTile } from "./room-face.tsx";
import { RoomSettingsDialog } from "./room-dialogs.tsx";
import { isRoomTimelineEvent, subscribeRoomHostEvents } from "./room-events.ts";

const RESERVED_EVERYONE = /^(所有人|everyone|all)$/i;
const TOOL_LABELS: Record<string, string> = {
  read: "读取文件",
  write: "写入文件",
  edit: "编辑文件",
  bash: "运行命令",
  web_search: "搜索网页",
  browser: "浏览网页",
  browser_open: "打开网页",
  browser_snapshot: "查看网页",
  browser_act: "操作网页",
  workspace_search: "搜索工作区",
  image_view: "查看图片",
  image_generate: "生成图片",
  code_task: "派发编码任务",
  knowledge_search: "检索知识库",
  knowledge_read: "读取知识库",
  knowledge_list: "查看知识库",
  update_plan: "更新步骤",
  parallel: "并行处理",
};

function friendlyTool(name: string): string {
  const known = TOOL_LABELS[name];
  if (known) return `${known}（${name}）`;
  if (name.startsWith("mcp__") || name.startsWith("mcp.")) return `调用外部工具 ${name}`;
  return `调用 ${name}`;
}

function hhmm(ts: number): string {
  return new Date(ts).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function durationText(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 1) return "不到 1 秒";
  if (total < 60) return `${total} 秒`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds === 0 ? `${minutes} 分钟` : `${minutes} 分 ${seconds} 秒`;
}

function usedTimeText(ms: number): string {
  const text = durationText(ms);
  return text === "不到 1 秒" ? "用时不到 1 秒" : `用时 ${text}`;
}

function clip(text: string, max: number): string {
  return text.length > max ? text.slice(0, max - 1) + "…" : text;
}

function asAvatar(value: unknown): never | undefined {
  return value && typeof value === "object" ? (value as never) : undefined;
}

function newId(): string {
  try {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  } catch {
    // ignore
  }
  return "post-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}

function isImage(mime: string): boolean {
  return /^image\//i.test(mime);
}

// ── 客户端侧提及解析（只做发送前预览；最终由服务端权威解析） ─────────────────

function isWord(ch: string | undefined): boolean {
  return Boolean(ch && /[A-Za-z0-9_]/.test(ch));
}

function matchesAt(text: string, at: number, name: string): boolean {
  if (text[at] !== "@") return false;
  const prev = at > 0 ? text[at - 1] : "";
  if (prev && /[A-Za-z0-9._%+-]/.test(prev)) return false;
  if (text.slice(at + 1, at + 1 + name.length).toLowerCase() !== name.toLowerCase()) return false;
  const after = text[at + 1 + name.length];
  if (isWord(after)) return false;
  return true;
}

interface PredictedAudience {
  targets: Array<{ botId: string; nickname: string }>;
  everyone: boolean;
  error?: string;
}

function predictAudience(
  text: string,
  room: RoomTimelineView["room"],
  pickedMentions: readonly { botId: string; nickname: string }[],
): PredictedAudience {
  const members = room.members.filter((member) => member.state === "active");
  const active = members.filter((member) => member.bot?.available !== false);
  const sorted = [...members].sort((a, b) => b.nickname.length - a.nickname.length);
  const explicit: Array<{ botId: string; nickname: string }> = [];
  const add = (member: RoomMemberView | undefined) => {
    if (!member) return;
    if (!explicit.some((item) => item.botId === member.botId)) {
      explicit.push({ botId: member.botId, nickname: member.nickname });
    }
  };
  // 只在对应 @称呼 还在正文中时保留候选选中的 id
  for (const picked of pickedMentions) {
    const index = text.toLowerCase().indexOf("@" + picked.nickname.toLowerCase());
    if (index >= 0 && matchesAt(text, index, picked.nickname)) {
      add(members.find((member) => member.botId === picked.botId));
    }
  }
  let everyone = false;
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "@") continue;
    const prev = i > 0 ? text[i - 1] : "";
    if (prev && /[A-Za-z0-9._%+-]/.test(prev)) continue;
    for (const member of sorted) {
      if (matchesAt(text, i, member.nickname)) {
        add(member);
        i += member.nickname.length;
        break;
      }
    }
    if (i < 0) break;
  }
  // 单独检测 @所有人（成员称呼不能是保留词，直接扫描）
  for (const token of ["所有人", "everyone", "all"]) {
    const re = new RegExp(`(^|[^A-Za-z0-9._%+-])@${token}(?![A-Za-z0-9_])`, "i");
    if (re.test(text)) everyone = true;
  }
  const unavailable = explicit.find((item) => !active.some((member) => member.botId === item.botId));
  if (unavailable) {
    return { targets: [], everyone: false, error: `成员「${unavailable.nickname}」当前不可用，无法被 @ 唤醒` };
  }
  if (everyone) {
    if (active.length === 0) return { targets: [], everyone: true, error: "当前没有可用成员" };
    return { targets: active.map((m) => ({ botId: m.botId, nickname: m.nickname })), everyone: true };
  }
  if (explicit.length > 0) return { targets: explicit, everyone: false };
  const replyMode = room.replyMode;
  if (replyMode.kind === "bot") {
    const def = members.find((member) => member.botId === replyMode.botId);
    if (!def || def.bot?.available === false) {
      return {
        targets: [],
        everyone: false,
        error: `默认回答的 ${def?.nickname ?? "Bot"} 当前不可用，请在群设置里重新选择`,
      };
    }
    return { targets: [{ botId: def.botId, nickname: def.nickname }], everyone: false };
  }
  if (room.replyMode.kind === "mentions") {
    return { targets: [], everyone: false, error: "先 @ 一位成员" };
  }
  if (active.length === 0) return { targets: [], everyone: false, error: "当前没有可用成员" };
  return { targets: active.map((m) => ({ botId: m.botId, nickname: m.nickname })), everyone: false };
}

function triggerLabel(turn: RoomTurnView, root: RoomRootView): string {
  switch (turn.trigger) {
    case "mention":
      return "被 @ 提及";
    case "default":
      return "默认回答";
    case "all":
      return "全员唤醒";
    case "manual":
      return "手动唤醒";
    case "handoff": {
      const parent = root.root.turns.find((item) => item.id === turn.parentTurnId);
      return parent ? `由 ${parent.nickname} 移交` : "由成员移交";
    }
    default:
      return "";
  }
}

// ── 页面组件 ────────────────────────────────────────────────────────────────

export function RoomPage({
  roomId,
  onClose,
  onDeleted,
  onOpenSidebar,
  sidebarCollapsed = false,
  onToggleSidebar,
  onPromoted,
}: {
  roomId: string;
  onClose: () => void;
  onDeleted: (roomId: string) => void;
  onOpenSidebar?: () => void;
  sidebarCollapsed?: boolean;
  onToggleSidebar?: () => void;
  /** 本地群聊升级为共享群聊成功后回调（切换到新共享群） */
  onPromoted?: (sharedRoomId: string) => void;
}) {
  const [view, setView] = useState<RoomTimelineView | null>(null);
  const [promoting, setPromoting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [pendingPosts, setPendingPosts] = useState<
    Array<{
      clientPostId: string;
      text: string;
      attachments: AttachmentView[];
      createdAt: number;
      state: "sending" | "failed";
      error?: string;
    }>
  >([]);
  const [text, setText] = useState("");
  const [attachments, setAttachments] = useState<
    Array<{ key: string; name: string; mime: string; size: number; previewUrl?: string; uploading: boolean; attachment?: AttachmentView; error?: string }>
  >([]);
  const [pickedMentions, setPickedMentions] = useState<Array<{ botId: string; nickname: string }>>([]);
  const [mentionQuery, setMentionQuery] = useState<{ start: number; query: string } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [modeOpen, setModeOpen] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [composerError, setComposerError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [pinned, setPinned] = useState(true);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
  const [copied, setCopied] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [highlightApproval, setHighlightApproval] = useState<string | null>(null);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const pinnedRef = useRef(true);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewRef = useRef<RoomTimelineView | null>(null);
  viewRef.current = view;
  const pendingPostsRef = useRef(pendingPosts);
  pendingPostsRef.current = pendingPosts;
  const lastReadMarkedRef = useRef(0);
  const dragDepthRef = useRef(0);
  const [dragOver, setDragOver] = useState(false);

  const activeRoom = view?.room ?? null;
  const hasActiveWork = useMemo(() => {
    if (!view) return false;
    return view.items.some(
      (item) =>
        item.kind === "root" &&
        item.root?.root.turns.some((turn) => turn.status === "running" || turn.status === "waiting_approval" || turn.status === "queued"),
    );
  }, [view]);
  // 计时器：只在有运行中回合时每秒刷新一次，供计时与等待批准倒计时使用
  useEffect(() => {
    if (!hasActiveWork && !(view?.pendingApprovals.length)) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [hasActiveWork, view?.pendingApprovals.length]);

  const scrollToBottom = useCallback((smooth = false) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    pinnedRef.current = true;
    setPinned(true);
  }, []);

  const markRead = useCallback(
    (roomIdValue: string, throughSeq: number) => {
      if (throughSeq <= lastReadMarkedRef.current) return;
      lastReadMarkedRef.current = throughSeq;
      void api.markRoomRead(roomIdValue, throughSeq).catch(() => undefined);
    },
    [],
  );

  const applyView = useCallback(
    (next: RoomTimelineView, options: { initial?: boolean; older?: boolean } = {}) => {
      setView((current) => {
        if (options.older && current) {
          const existing = new Set(current.items.map((item) => `${item.kind}:${item.seq}`));
          const older = next.items.filter((item) => !existing.has(`${item.kind}:${item.seq}`));
          return { ...next, items: [...older, ...current.items], hasMore: next.hasMore, oldestSeq: next.oldestSeq };
        }
        return next;
      });
      const shouldRead = options.initial || pinnedRef.current;
      if (options.initial) {
        requestAnimationFrame(() => {
          scrollToBottom(false);
          markRead(next.room.id, next.lastSeq);
        });
      } else if (shouldRead) {
        if (pinnedRef.current) {
          requestAnimationFrame(() => scrollToBottom(false));
        }
        markRead(next.room.id, next.lastSeq);
      }
    },
    [markRead, scrollToBottom],
  );

  const fetchTimeline = useCallback(
    async (options: { initial?: boolean; silent?: boolean } = {}) => {
      if (!options.silent) {
        if (options.initial) setLoading(true);
      }
      try {
        const next = await api.roomTimeline(roomId, undefined, 20);
        if (next.room.id !== roomId) return;
        setError(null);
        applyView(next, { initial: options.initial });
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        if ((caught as { status?: number })?.status === 404) {
          onDeleted(roomId);
          return;
        }
        if (!options.silent || !viewRef.current) setError(message);
      } finally {
        if (options.initial) setLoading(false);
      }
    },
    [applyView, onDeleted, roomId],
  );

  const scheduleRefresh = useCallback(() => {
    if (refreshTimerRef.current !== null) return;
    refreshTimerRef.current = setTimeout(() => {
      refreshTimerRef.current = null;
      void fetchTimeline({ silent: true });
    }, 80);
  }, [fetchTimeline]);

  // 切换房间：重置状态并拉取时间线
  useEffect(() => {
    lastReadMarkedRef.current = 0;
    pinnedRef.current = true;
    setPinned(true);
    setView(null);
    setPendingPosts([]);
    setError(null);
    setHistoryError(null);
    setText("");
    setAttachments([]);
    setPickedMentions([]);
    setMentionQuery(null);
    setComposerError(null);
    setExpanded(new Set());
    setModeOpen(false);
    setMembersOpen(false);
    setMoreOpen(false);
    setSettingsOpen(false);
    void fetchTimeline({ initial: true });
    return () => {
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current);
        refreshTimerRef.current = null;
      }
    };
  }, [fetchTimeline, roomId]);

  // 订阅房间实时事件
  useEffect(() => {
    return subscribeRoomHostEvents((event: HostEvent) => {
      if (event.type === "room.turn.delta") {
        if (event.roomId !== roomId || !event.delta) return;
        setView((current) => {
          if (!current) return current;
          let changed = false;
          const items = current.items.map((item) => {
            if (item.kind !== "root" || !item.root) return item;
            const hasTurn = item.root.root.turns.some((turn) => turn.id === event.turnId);
            if (!hasTurn) return item;
            changed = true;
            return {
              ...item,
              root: {
                ...item.root,
                root: {
                  ...item.root.root,
                  turns: item.root.root.turns.map((turn) =>
                    turn.id === event.turnId ? { ...turn, text: (turn.text ?? "") + (event.delta ?? "") } : turn,
                  ),
                },
              },
            };
          });
          return changed ? { ...current, items } : current;
        });
        return;
      }
      if (event.type === "room.timeline") {
        if (event.roomId === "__resync__" || isRoomTimelineEvent(event, roomId)) {
          if (event.action === "deleted" && event.roomId === roomId) {
            onDeleted(roomId);
            return;
          }
          if (event.action !== "read") scheduleRefresh();
        }
        return;
      }
      if (event.type === "room.changed") {
        if (event.roomId === "__resync__") {
          void fetchTimeline({ silent: true });
          return;
        }
        if (event.roomId !== roomId) return;
        if (event.action === "deleted") {
          onDeleted(roomId);
          return;
        }
        if (event.action === "updated") scheduleRefresh();
        return;
      }
      if (event.type === "room.approval" && event.roomId === roomId) {
        scheduleRefresh();
      }
    });
  }, [fetchTimeline, onDeleted, roomId, scheduleRefresh]);

  // 新事件到达且用户在底部时保持贴底
  useEffect(() => {
    if (!view) return;
    if (pinnedRef.current) requestAnimationFrame(() => scrollToBottom(false));
  }, [view?.lastSeq, pendingPosts.length, scrollToBottom, view]);

  // 点击外部关闭头部/输入区浮层
  useEffect(() => {
    if (!modeOpen && !membersOpen && !moreOpen) return;
    const close = (event: MouseEvent): void => {
      const target = event.target as HTMLElement | null;
      if (target?.closest("[data-room-popover]")) return;
      setModeOpen(false);
      setMembersOpen(false);
      setMoreOpen(false);
    };
    window.addEventListener("mousedown", close);
    return () => window.removeEventListener("mousedown", close);
  }, [membersOpen, modeOpen, moreOpen]);

  const onScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
    if (nearBottom !== pinnedRef.current) {
      pinnedRef.current = nearBottom;
      setPinned(nearBottom);
    }
    if (nearBottom && viewRef.current) markRead(viewRef.current.room.id, viewRef.current.lastSeq);
  }, [markRead]);

  const loadEarlier = async (): Promise<void> => {
    if (!view?.hasMore || view.oldestSeq === undefined || loadingEarlier) return;
    setLoadingEarlier(true);
    setHistoryError(null);
    const el = scrollRef.current;
    const previousHeight = el?.scrollHeight ?? 0;
    try {
      const next = await api.roomTimeline(roomId, view.oldestSeq, 20);
      applyView(next, { older: true });
      requestAnimationFrame(() => {
        if (el) el.scrollTop = el.scrollHeight - previousHeight + el.scrollTop;
      });
    } catch (caught) {
      setHistoryError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoadingEarlier(false);
    }
  };

  // ── 输入区逻辑 ────────────────────────────────────────────────────────────

  const audience = useMemo(() => {
    if (!activeRoom) return null;
    return predictAudience(text, activeRoom, pickedMentions);
  }, [activeRoom, pickedMentions, text]);

  const mentionCandidates = useMemo(() => {
    if (!mentionQuery || !activeRoom) return [];
    const q = mentionQuery.query.trim().toLowerCase();
    const members = activeRoom.members.filter((member) => member.state === "active");
    const rows: Array<
      | { kind: "member"; botId: string; nickname: string; member: RoomMemberView; available: boolean }
      | { kind: "all" }
    > = members
      .filter(
        (member) =>
          !q ||
          member.nickname.toLowerCase().includes(q) ||
          (member.bot?.name ?? "").toLowerCase().includes(q) ||
          member.botId.toLowerCase().includes(q),
      )
      .slice(0, 6)
      .map((member) => ({
        kind: "member" as const,
        botId: member.botId,
        nickname: member.nickname,
        member,
        available: member.bot?.available !== false,
      }));
    if (!q || RESERVED_EVERYONE.test(q) || "所有人".includes(q) || "everyone".startsWith(q)) {
      rows.push({ kind: "all" });
    }
    return rows;
  }, [activeRoom, mentionQuery]);

  const updateMentionFromDraft = (value: string, caret: number): void => {
    const before = value.slice(0, caret);
    const match = /(?:^|\s)@([^\s@]*)$/.exec(before);
    if (!match) {
      setMentionQuery(null);
      return;
    }
    const atIndex = before.lastIndexOf("@");
    setMentionQuery({ start: atIndex, query: match[1] ?? "" });
    setMentionIndex(0);
  };

  const applyMention = (candidate: { kind: "member"; botId: string; nickname: string } | { kind: "all" }): void => {
    const el = textareaRef.current;
    const caret = el?.selectionStart ?? text.length;
    const atIndex = mentionQuery?.start ?? text.lastIndexOf("@", Math.max(0, caret - 1));
    if (atIndex < 0) return;
    const nickname = candidate.kind === "all" ? "所有人" : candidate.nickname;
    const inserted = `@${nickname} `;
    const next = text.slice(0, atIndex) + inserted + text.slice(caret);
    setText(next);
    setMentionQuery(null);
    if (candidate.kind === "member") {
      setPickedMentions((current) =>
        current.some((item) => item.botId === candidate.botId)
          ? current
          : [...current, { botId: candidate.botId, nickname: candidate.nickname }],
      );
    }
    requestAnimationFrame(() => {
      const node = textareaRef.current;
      if (!node) return;
      const position = atIndex + inserted.length;
      node.focus();
      node.setSelectionRange(position, position);
      autoGrowTextarea();
    });
  };

  const insertMentionToken = (nickname: string, botId?: string): void => {
    const prefix = text && !/\s$/.test(text) ? " " : "";
    const inserted = `${prefix}@${nickname} `;
    setText((current) => current + inserted);
    if (botId) {
      setPickedMentions((current) =>
        current.some((item) => item.botId === botId) ? current : [...current, { botId, nickname }],
      );
    }
    setMentionQuery(null);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      autoGrowTextarea();
    });
  };

  const autoGrowTextarea = (): void => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 192)}px`;
  };

  useEffect(() => {
    autoGrowTextarea();
  }, [text]);

  const addFiles = useCallback(
    async (files: File[]): Promise<void> => {
      if (files.length === 0) return;
      const roomIdValue = roomId;
      for (const file of files.slice(0, 8)) {
        const key = newId();
        const previewUrl = isImage(file.type) ? URL.createObjectURL(file) : undefined;
        setAttachments((current) => {
          if (current.length >= 8) return current;
          return [...current, { key, name: file.name || "file", mime: file.type || "application/octet-stream", size: file.size, previewUrl, uploading: true }];
        });
        try {
          const attachment = await api.uploadRoomFile(roomIdValue, file);
          setAttachments((current) =>
            current.map((item) => (item.key === key ? { ...item, uploading: false, attachment } : item)),
          );
        } catch (caught) {
          const message = caught instanceof Error ? caught.message : String(caught);
          setAttachments((current) =>
            current.map((item) => (item.key === key ? { ...item, uploading: false, error: message } : item)),
          );
        }
      }
    },
    [roomId],
  );

  const removeAttachment = (key: string): void => {
    setAttachments((current) => {
      const target = current.find((item) => item.key === key);
      if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
      return current.filter((item) => item.key !== key);
    });
  };

  const capture = useScreenCapture((file) => {
    void addFiles([file]);
  });
  const canCapture =
    typeof navigator !== "undefined" && typeof navigator.mediaDevices?.getDisplayMedia === "function";

  const uploadsPending = attachments.some((item) => item.uploading || Boolean(item.error));
  const canSend = Boolean(activeRoom && text.trim() && !uploadsPending && audience && !audience.error && !sending);

  const sendPayload = async (payload: {
    clientPostId: string;
    text: string;
    attachments: AttachmentView[];
    mentionIds: string[];
  }): Promise<void> => {
    setPendingPosts((current) =>
      current.some((item) => item.clientPostId === payload.clientPostId)
        ? current.map((item) => (item.clientPostId === payload.clientPostId ? { ...item, state: "sending", error: undefined } : item))
        : [
            ...current,
            {
              clientPostId: payload.clientPostId,
              text: payload.text,
              attachments: payload.attachments,
              createdAt: Date.now(),
              state: "sending",
            },
          ],
    );
    pinnedRef.current = true;
    setPinned(true);
    requestAnimationFrame(() => scrollToBottom(false));
    try {
      await api.postRoomMessage(roomId, {
        clientPostId: payload.clientPostId,
        text: payload.text,
        ...(payload.attachments.length ? { attachments: payload.attachments } : {}),
        ...(payload.mentionIds.length ? { mentionIds: payload.mentionIds } : {}),
      });
      setPendingPosts((current) => current.filter((item) => item.clientPostId !== payload.clientPostId));
      await fetchTimeline({ silent: true });
      requestAnimationFrame(() => scrollToBottom(false));
    } catch (caught) {
      const message = caught instanceof Error ? caught.message : String(caught);
      setPendingPosts((current) =>
        current.map((item) =>
          item.clientPostId === payload.clientPostId ? { ...item, state: "failed", error: message } : item,
        ),
      );
    }
  };

  const submit = async (): Promise<void> => {
    if (!activeRoom) return;
    const body = text.trim();
    if (!body || sending) return;
    const predicted = predictAudience(body, activeRoom, pickedMentions);
    if (predicted.error) {
      setComposerError(predicted.error);
      return;
    }
    if (uploadsPending) {
      setComposerError("请等待附件上传完成，或移除上传失败的附件");
      return;
    }
    const finalAttachments = attachments.map((item) => item.attachment).filter((item): item is AttachmentView => Boolean(item));
    const mentionIds = pickedMentions
      .filter((picked) => {
        const index = body.toLowerCase().indexOf("@" + picked.nickname.toLowerCase());
        return index >= 0 && matchesAt(body, index, picked.nickname);
      })
      .map((picked) => picked.botId);
    const payload = { clientPostId: newId(), text: body, attachments: finalAttachments, mentionIds };
    // 清空草稿并释放预览地址
    for (const item of attachments) if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    setText("");
    setAttachments([]);
    setPickedMentions([]);
    setMentionQuery(null);
    setComposerError(null);
    setModeOpen(false);
    if (textareaRef.current) textareaRef.current.style.height = "auto";
    setSending(true);
    try {
      await sendPayload(payload);
    } finally {
      setSending(false);
    }
  };

  const stopAll = async (): Promise<void> => {
    try {
      await api.stopRoom(roomId);
      await fetchTimeline({ silent: true });
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const stopTurn = async (turnId: string): Promise<void> => {
    try {
      await api.stopRoom(roomId, turnId);
      scheduleRefresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const retryTurn = async (turnId: string): Promise<void> => {
    try {
      await api.retryRoomTurn(roomId, turnId);
      scheduleRefresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const wakeMember = async (rootId: string, botId: string): Promise<void> => {
    try {
      await api.wakeRoomMember(roomId, rootId, botId);
      scheduleRefresh();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  };

  const resolveApproval = async (id: string, approved: boolean): Promise<void> => {
    try {
      await api.resolveApproval(id, approved);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      scheduleRefresh();
    }
  };

  const promoteToShared = async (): Promise<void> => {
    if (!view || !room || promoting || !onPromoted) return;
    if (hasActiveWork) {
      setMoreOpen(false);
      setError("请等待群内 Bot 回合结束后再升级为共享群聊");
      return;
    }
    setPromoting(true);
    setError(null);
    try {
      // 先把本地时间线全部加载出来，避免只迁移当前页
      const allItems = [...view.items];
      const seen = new Set(allItems.map((item) => `${item.kind}:${item.seq}`));
      let hasMore = view.hasMore;
      let oldest = view.oldestSeq;
      let guard = 0;
      while (hasMore && oldest !== undefined && guard < 40) {
        guard += 1;
        const older = await api.roomTimeline(roomId, oldest, 60);
        const fresh = older.items.filter((item) => !seen.has(`${item.kind}:${item.seq}`));
        for (const item of fresh) seen.add(`${item.kind}:${item.seq}`);
        allItems.unshift(...fresh);
        hasMore = older.hasMore;
        oldest = older.oldestSeq;
        if (allItems.length > 1000) break;
      }

      const myBots = await gatewayApi.sharedRoomMyBots();
      const localBotIds = new Set(room.members.filter((member) => member.state === "active").map((member) => member.botId));
      const onlineBotIds = myBots.bots
        .filter((bot) => localBotIds.has(bot.botId) && bot.online && !bot.alreadyInRoom)
        .map((bot) => bot.botId);
      const onlineSet = new Set(onlineBotIds);
      const mappedReply: "mentions" | "bot" | "all" =
        room.replyMode.kind === "all" && onlineBotIds.length > 0
          ? "all"
          : room.replyMode.kind === "bot" && onlineSet.has(room.replyMode.botId)
            ? "bot"
            : "mentions";
      const created = await gatewayApi.createSharedRoom({
        name: room.name,
        ...(onlineBotIds.length > 0 ? { botIds: onlineBotIds } : {}),
        replyMode: mappedReply,
        ...(mappedReply === "bot" && room.replyMode.kind === "bot"
          ? { defaultBotId: room.replyMode.botId }
          : {}),
      });
      const importItems: SharedRoomImportItem[] = [];
      for (const item of allItems) {
        if (item.kind === "notice" && item.notice) {
          importItems.push({ kind: "notice", text: item.notice.text, createdAt: item.notice.createdAt });
          continue;
        }
        if (item.kind !== "root" || !item.root) continue;
        const root = item.root.root;
        const replies = root.turns
          .filter((turn) => turn.status === "done" && turn.text.trim() && onlineSet.has(turn.botId))
          .map((turn) => ({
            botId: turn.botId,
            text: turn.text,
            createdAt: turn.endedAt ?? turn.queuedAt,
          }));
        importItems.push({
          kind: "post",
          text: root.text,
          createdAt: root.createdAt,
          ...(replies.length > 0 ? { replies } : {}),
        });
      }
      if (importItems.length > 0) {
        await gatewayApi.importSharedRoomTimeline(created.room.id, { items: importItems });
      }
      setMoreOpen(false);
      onPromoted(created.room.id);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setPromoting(false);
    }
  };

  const copyText = async (key: string, value: string): Promise<void> => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(key);
      window.setTimeout(() => setCopied((current) => (current === key ? null : current)), 1500);
    } catch {
      // clipboard unavailable
    }
  };

  const changeReplyMode = async (next: RoomTimelineView["room"]["replyMode"]): Promise<void> => {
    if (!activeRoom) return;
    try {
      const result = await api.updateRoom(roomId, { revision: activeRoom.revision, replyMode: next });
      setView((current) => (current ? { ...current, room: result.room } : current));
      setModeOpen(false);
    } catch (caught) {
      setComposerError(caught instanceof Error ? caught.message : String(caught));
      setModeOpen(false);
      scheduleRefresh();
    }
  };

  const jumpToApproval = (approval: RoomApprovalView): void => {
    pinnedRef.current = false;
    setPinned(false);
    const target = document.querySelector<HTMLElement>(`[data-room-approval="${approval.id}"]`);
    if (target) {
      target.scrollIntoView({ behavior: "smooth", block: "center" });
      setHighlightApproval(approval.id);
      window.setTimeout(() => setHighlightApproval((current) => (current === approval.id ? null : current)), 1800);
    } else {
      scrollToBottom(false);
    }
  };

  const jumpSummary = useMemo(() => {
    if (!view) return "";
    const approvals = view.pendingApprovals.length;
    let running = 0;
    let queued = 0;
    let failed = 0;
    for (const item of view.items) {
      if (item.kind !== "root" || !item.root) continue;
      for (const turn of item.root.root.turns) {
        if (turn.status === "running" || turn.status === "waiting_approval") running += 1;
        else if (turn.status === "queued") queued += 1;
        else if (turn.status === "failed" || turn.status === "interrupted") failed += 1;
      }
    }
    if (approvals > 0) return `${approvals} 项等待批准`;
    if (failed > 0) return `${failed} 个回合失败`;
    if (running > 0) return `${running} 位处理中`;
    if (queued > 0) return `${queued} 位排队中`;
    return "";
  }, [view]);

  const room = view?.room ?? null;
  const members = room?.members.filter((member) => member.state === "active") ?? [];
  const defaultMode = room?.replyMode.kind === "bot" ? room.replyMode : null;
  const defaultBotMember = defaultMode ? members.find((member) => member.botId === defaultMode.botId) : undefined;
  const pendingApproval = view?.pendingApprovals[0];

  const composerModePill = (() => {
    if (!room || !audience) return null;
    const hasExplicit = audience.targets.length > 0 && text.trim().length > 0 && (audience.everyone || /\s@|^@/.test(text));
    if (text.trim() && hasExplicit) {
      const shown = audience.targets.slice(0, 2);
      return (
        <>
          <span className="flex -space-x-1.5">
            {shown.map((target) => {
              const member = members.find((item) => item.botId === target.botId);
              return (
                <BotAvatar
                  key={target.botId}
                  name={target.nickname}
                  seed={target.botId}
                  avatar={asAvatar(member?.bot?.avatar)}
                  size={18}
                  className="ring-2 ring-[var(--surface-1)]"
                />
              );
            })}
          </span>
          <span className="text-[var(--accent)]">将询问 {audience.targets.length} 人</span>
        </>
      );
    }
    if (room.replyMode.kind === "bot") {
      return (
        <>
          {defaultBotMember ? (
            <BotAvatar
              name={defaultBotMember.nickname}
              seed={defaultBotMember.botId}
              avatar={asAvatar(defaultBotMember.bot?.avatar)}
              size={18}
            />
          ) : null}
          <span>默认 {defaultBotMember?.nickname ?? "成员"} 回答</span>
        </>
      );
    }
    if (room.replyMode.kind === "mentions") {
      return <span>仅 @ 时回答</span>;
    }
    return <span>全员回答</span>;
  })();

  const headerSummary = (() => {
    if (!room) return "";
    const approvalTurn = findFirstTurn(view, (turn) => turn.status === "waiting_approval");
    const errorTurn = findFirstTurn(view, (turn) => turn.status === "failed" || turn.status === "interrupted");
    const runningTurns = collectTurns(view).filter((turn) => turn.status === "running");
    const queuedTurns = collectTurns(view).filter((turn) => turn.status === "queued");
    if (approvalTurn) {
      return (
        <>
          <span className="text-amber-700">{approvalTurn.nickname} 等待批准</span>
          {runningTurns.length > 0 ? (
            <span className="text-zinc-500">
              {" "}· {runningTurns.length === 1 ? `${runningTurns[0]!.nickname} 处理中` : `${runningTurns.length} 位处理中`}
            </span>
          ) : null}
        </>
      );
    }
    if (errorTurn) return <span className="text-amber-700">{errorTurn.nickname} 执行失败</span>;
    if (runningTurns.length > 0) {
      return (
        <span>
          {runningTurns.length === 1 ? `${runningTurns[0]!.nickname} 正在处理` : `${runningTurns.length} 位成员处理中`}
          {queuedTurns.length > 0 ? ` · ${queuedTurns.length} 位排队` : ""}
        </span>
      );
    }
    if (queuedTurns.length > 0) return <span>{queuedTurns[0]!.nickname} 排队中</span>;
    return <span>{members.length} 位成员</span>;
  })();

  // ── 渲染 ────────────────────────────────────────────────────────────────

  return (
    <div className="absolute inset-0 z-20 flex min-h-0 min-w-0 flex-col bg-[var(--canvas)] text-zinc-900" data-testid="room-page">
      {capture.overlay}
      {/* 头部 */}
      <header className="titlebar desktop-drag relative z-30 flex shrink-0 flex-col border-b border-[var(--hairline)] bg-[var(--canvas)]/95 px-3 backdrop-blur sm:px-5">
        <div className="mx-auto flex min-h-[54px] w-full max-w-[1000px] items-center gap-2.5 py-2">
          <button
            type="button"
            onClick={() => (onToggleSidebar ? onToggleSidebar() : onOpenSidebar?.())}
            aria-label={sidebarCollapsed ? "展开侧栏" : "收起侧栏"}
            title={sidebarCollapsed ? "展开侧栏（Ctrl/⌘+B）" : "收起侧栏（Ctrl/⌘+B）"}
            className="desktop-no-drag flex h-8 w-8 items-center justify-center rounded-lg text-zinc-600 transition hover:bg-black/[0.05] hover:text-zinc-900"
          >
            <span className="md:hidden">
              <MenuIcon size={16} />
            </span>
            <span className="hidden md:inline-flex">
              {sidebarCollapsed ? <PanelLeftOpenIcon size={16} /> : <PanelLeftCloseIcon size={16} />}
            </span>
          </button>
          <RoomFaceTile members={members} size={30} className="desktop-no-drag" />
          <div className="min-w-0 flex-1">
            <button
              type="button"
              onClick={() => onClose()}
              title="返回私聊（也可在侧栏选择 Bot）"
              className="desktop-no-drag flex max-w-full items-center gap-1.5 text-left text-[14.5px] font-semibold tracking-tight text-zinc-900 hover:text-zinc-600"
            >
              <span className="truncate">{room?.name ?? "群聊"}</span>
              <span className="shrink-0 rounded-full bg-black/[0.05] px-1.5 py-px text-[10px] font-medium text-zinc-500">本地</span>
            </button>
            <div className="truncate text-[11.5px] leading-4 text-zinc-500">{room ? headerSummary : "正在加载…"}</div>
          </div>

          {room ? (
            <div className="desktop-no-drag relative flex items-center gap-1" data-room-popover>
              <button
                type="button"
                onClick={() => {
                  setMembersOpen((value) => !value);
                  setMoreOpen(false);
                }}
                aria-label="群成员与设置"
                aria-expanded={membersOpen}
                className="flex h-8 items-center gap-1 rounded-full border border-[var(--hairline)] bg-[var(--surface-1)] px-1.5 transition hover:bg-[var(--surface-2)]"
              >
                <span className="flex -space-x-1.5">
                  {members.slice(0, 3).map((member) => (
                    <BotAvatar
                      key={member.botId}
                      name={member.nickname}
                      seed={member.botId}
                      avatar={asAvatar(member.bot?.avatar)}
                      size={22}
                      className="rounded-full ring-2 ring-[var(--surface-1)]"
                    />
                  ))}
                </span>
                {members.length > 3 ? (
                  <span className="pr-1 text-[10.5px] text-zinc-500">+{members.length - 3}</span>
                ) : (
                  <ChevronDownIcon size={10} className="mr-0.5 text-zinc-400" />
                )}
              </button>
              {hasActiveWork ? (
                <button
                  type="button"
                  onClick={() => void stopAll()}
                  className="hidden h-8 items-center gap-1 rounded-lg px-2 text-[12px] text-zinc-600 transition hover:bg-rose-50 hover:text-rose-700 sm:flex"
                >
                  <StopIcon size={11} />
                  停止全部
                </button>
              ) : null}
              <button
                type="button"
                onClick={() => {
                  setMoreOpen((value) => !value);
                  setMembersOpen(false);
                }}
                aria-label="更多"
                aria-haspopup="menu"
                aria-expanded={moreOpen}
                className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
              >
                <MoreIcon size={15} />
              </button>

              {membersOpen ? (
                <div className="menu-popover absolute right-0 top-full z-50 mt-1 w-[290px] p-2.5" role="dialog" aria-label="群成员">
                  <div className="mb-1.5 flex items-center justify-between px-1">
                    <span className="text-[12px] font-semibold text-zinc-700">成员 · {members.length}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setMembersOpen(false);
                        setSettingsOpen(true);
                      }}
                      className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800"
                    >
                      <SettingsIcon size={11} />
                      群设置
                    </button>
                  </div>
                  <div className="space-y-0.5">
                    {members.map((member) => (
                      <MemberPopoverRow key={member.botId} member={member} isDefault={room.replyMode.kind === "bot" && room.replyMode.botId === member.botId} view={view} />
                    ))}
                  </div>
                  <div className="mt-2 border-t border-[var(--hairline)] px-1 pt-2 text-[11px] leading-4 text-zinc-500">
                    自动接龙：{room.autoHandoff.enabled ? `开启 · 每条最多 ${room.autoHandoff.maxAutoTurns === null ? "不限" : `${room.autoHandoff.maxAutoTurns} 次`}（每成员一次）` : "已关闭"}
                  </div>
                </div>
              ) : null}

              {moreOpen ? (
                <div className="menu-popover absolute right-0 top-full z-50 mt-1 w-48 py-1" role="menu">
                  {onPromoted ? (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={promoting}
                      onClick={() => void promoteToShared()}
                      className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-zinc-700 hover:bg-black/[0.05] disabled:opacity-50"
                    >
                      <ArrowUpRightIcon size={12} />
                      {promoting ? "升级中…" : "升级为共享群聊"}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreOpen(false);
                      setSettingsOpen(true);
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-zinc-700 hover:bg-black/[0.05]"
                  >
                    <SettingsIcon size={12} />
                    群设置
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMoreOpen(false);
                      onClose();
                    }}
                    className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-[12px] text-zinc-700 hover:bg-black/[0.05]"
                  >
                    <ArrowDownIcon size={12} />
                    返回私聊
                  </button>
                </div>
              ) : null}
            </div>
          ) : null}
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭群聊"
            title="关闭群聊"
            className="desktop-no-drag flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
          >
            <XIcon size={16} />
          </button>
        </div>
      </header>

      {/* 时间线 */}
      <div
        ref={scrollRef}
        onScroll={onScroll}
        onDragEnter={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          dragDepthRef.current += 1;
          setDragOver(true);
        }}
        onDragOver={(event) => {
          if (event.dataTransfer.types.includes("Files")) event.preventDefault();
        }}
        onDragLeave={() => {
          dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
          if (dragDepthRef.current === 0) setDragOver(false);
        }}
        onDrop={(event) => {
          event.preventDefault();
          dragDepthRef.current = 0;
          setDragOver(false);
          void addFiles(Array.from(event.dataTransfer.files ?? []));
        }}
        className="thin-scroll relative min-h-0 flex-1 overflow-y-auto"
      >
        <div className="mx-auto w-full max-w-[940px] px-3 pb-8 pt-5 sm:px-6 sm:pb-10">
          {loading && !view ? (
            <div className="space-y-5" aria-label="正在加载群聊">
              <div className="h-24 animate-pulse rounded-xl bg-[var(--surface-2)]" />
              <div className="ml-8 h-28 animate-pulse rounded-xl bg-[var(--surface-2)]" />
            </div>
          ) : error && !view ? (
            <div className="mx-auto mt-20 max-w-sm rounded-xl border border-rose-200 bg-rose-50 px-4 py-5 text-center">
              <div className="text-[13px] text-rose-700">{error}</div>
              <button
                type="button"
                onClick={() => void fetchTimeline({ initial: true })}
                className="mt-3 rounded-lg border border-rose-300 bg-white px-3 py-1.5 text-[12px] text-rose-700 hover:bg-rose-50"
              >
                重试
              </button>
            </div>
          ) : view && room ? (
            <>
              {view.items.length === 0 && pendingPosts.length === 0 ? (
                <RoomEmptyState
                  room={room}
                  members={members}
                  onMention={(member) => insertMentionToken(member.nickname, member.botId)}
                />
              ) : null}
              {view.hasMore ? (
                <div className="mb-4 flex justify-center">
                  <button
                    type="button"
                    onClick={() => void loadEarlier()}
                    disabled={loadingEarlier}
                    className="rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-1)] px-3 py-1 text-[11.5px] text-zinc-500 transition hover:text-zinc-800 disabled:opacity-50"
                  >
                    {loadingEarlier ? "正在加载更早的群聊…" : "加载更早的群聊"}
                  </button>
                </div>
              ) : null}
              {historyError ? (
                <div className="mb-3 text-center text-[11.5px] text-rose-600">
                  {historyError}
                  <button type="button" onClick={() => void loadEarlier()} className="ml-2 underline">
                    重试
                  </button>
                </div>
              ) : null}
              <div className="space-y-7">
                {view.items.map((item) =>
                  item.kind === "root" && item.root ? (
                    <RootGroup
                      key={item.root.root.id}
                      root={item.root}
                      room={room}
                      now={now}
                      expanded={expanded}
                      copied={copied}
                      highlightApproval={highlightApproval}
                      onToggleExpand={(turnId) =>
                        setExpanded((current) => {
                          const next = new Set(current);
                          if (next.has(turnId)) next.delete(turnId);
                          else next.add(turnId);
                          return next;
                        })
                      }
                      onCopy={(key, value) => void copyText(key, value)}
                      onStopTurn={(turnId) => void stopTurn(turnId)}
                      onRetry={(turnId) => void retryTurn(turnId)}
                      onWake={(rootId, botId) => void wakeMember(rootId, botId)}
                      onResolveApproval={(id, approved) => void resolveApproval(id, approved)}
                      onMention={insertMentionToken}
                      onQuote={(turn) => {
                        const quoted = turn.text
                          .replace(/\r/g, "")
                          .split("\n")
                          .slice(0, 6)
                          .map((line) => "> " + line)
                          .join("\n");
                        setText((current) => {
                          const prefix = quoted + "\n\n@" + turn.nickname + " ";
                          return current.trim() ? prefix + current : prefix;
                        });
                        setPickedMentions((current) =>
                          current.some((item) => item.botId === turn.botId)
                            ? current
                            : [...current, { botId: turn.botId, nickname: turn.nickname }],
                        );
                        setMentionQuery(null);
                        requestAnimationFrame(() => {
                          textareaRef.current?.focus();
                          autoGrowTextarea();
                        });
                      }}
                    />
                  ) : item.notice ? (
                    <div key={item.notice.id} className="flex items-center gap-3 px-2 text-[11.5px] text-zinc-400" role="separator">
                      <span className="h-px flex-1 bg-[var(--hairline)]" />
                      <span>{item.notice.text}</span>
                      <span className="h-px flex-1 bg-[var(--hairline)]" />
                    </div>
                  ) : null,
                )}
                {pendingPosts.map((post) => (
                  <PendingPostCard
                    key={post.clientPostId}
                    post={post}
                    roomId={roomId}
                    onRetry={() => {
                      const mentionIds = pickedMentions.map((item) => item.botId);
                      void sendPayload({
                        clientPostId: post.clientPostId,
                        text: post.text,
                        attachments: post.attachments,
                        mentionIds,
                      });
                    }}
                    onDiscard={() => setPendingPosts((current) => current.filter((item) => item.clientPostId !== post.clientPostId))}
                  />
                ))}
              </div>
            </>
          ) : null}
        </div>

        {!pinned && (jumpSummary || pendingPosts.length > 0) ? (
          <button
            type="button"
            onClick={() => {
              scrollToBottom(true);
              if (view) markRead(view.room.id, view.lastSeq);
            }}
            className="sticky bottom-3 left-1/2 z-10 mx-auto flex w-fit -translate-x-0 items-center gap-1.5 rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-1)] px-3 py-1.5 text-[12px] text-zinc-700 shadow-[var(--shadow-2)] transition hover:border-[var(--accent)]"
          >
            <ArrowDownIcon size={12} />
            回到底部{jumpSummary ? ` · ${jumpSummary}` : ""}
          </button>
        ) : null}
        {dragOver ? (
          <div className="pointer-events-none absolute inset-3 flex items-center justify-center rounded-2xl border-2 border-dashed border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_8%,transparent)] text-[13px] font-medium text-[var(--accent)]">
            松开发送到群聊
          </div>
        ) : null}
      </div>

      {/* 输入区 */}
      {room ? (
        <div className="shrink-0 bg-[var(--canvas)] px-3 pb-[max(12px,env(safe-area-inset-bottom))] pt-1 sm:px-6">
          <div className="mx-auto w-full max-w-[940px]">
            {error && view ? (
              <div className="mb-2 flex items-center gap-2 rounded-lg bg-rose-50 px-3 py-1.5 text-[12px] text-rose-700">
                <span className="min-w-0 flex-1 truncate">{error}</span>
                <button type="button" onClick={() => setError(null)} aria-label="关闭错误提示" className="shrink-0 opacity-70 hover:opacity-100">
                  <XIcon size={11} />
                </button>
              </div>
            ) : null}
            {pendingApproval && (
              <button
                type="button"
                onClick={() => jumpToApproval(pendingApproval)}
                className="mb-2 flex w-full items-center gap-2 rounded-xl border border-amber-300/70 bg-amber-50 px-3 py-2 text-left text-[12px] text-amber-800 transition hover:bg-amber-100/70"
              >
                <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-amber-500 text-[10px] font-bold text-white">!</span>
                <span className="min-w-0 flex-1 truncate">
                  {pendingApproval.nickname} 等待你的批准
                  {view && view.pendingApprovals.length > 1 ? `（共 ${view.pendingApprovals.length} 项）` : ""}
                </span>
                <span className="shrink-0 font-medium">查看</span>
              </button>
            )}
            <div
              className={
                "relative rounded-2xl border bg-[var(--surface-1)] p-2.5 shadow-[var(--shadow-1)] transition " +
                (composerError || (audience?.error && text.trim())
                  ? "border-amber-400/60"
                  : "border-[var(--hairline-strong)] focus-within:border-[color-mix(in_srgb,var(--accent)_55%,var(--hairline-strong))]")
              }
              data-room-popover
            >
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                aria-hidden="true"
                tabIndex={-1}
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  event.target.value = "";
                  void addFiles(files);
                }}
              />
              {attachments.length > 0 ? (
                <div className="mb-2 flex flex-wrap gap-1.5 px-0.5">
                  {attachments.map((item) => (
                    <span
                      key={item.key}
                      className={
                        "flex max-w-[220px] items-center gap-1.5 rounded-lg border px-1.5 py-1 text-[11.5px] " +
                        (item.error ? "border-rose-300 bg-rose-50 text-rose-700" : "border-[var(--hairline)] bg-[var(--surface-2)] text-zinc-700")
                      }
                    >
                      {item.previewUrl ? (
                        <img src={item.previewUrl} alt="" className="h-8 w-8 rounded object-cover" />
                      ) : (
                        <span className="flex h-6 w-6 items-center justify-center rounded bg-black/[0.06] text-[10px] text-zinc-500">文件</span>
                      )}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{item.name}</span>
                        <span className="block text-[10.5px] text-zinc-500">
                          {item.uploading ? "上传中…" : item.error ? "上传失败" : `${Math.max(1, Math.round(item.size / 1024))} KB`}
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={() => removeAttachment(item.key)}
                        aria-label={`移除附件 ${item.name}`}
                        className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-zinc-400 hover:bg-black/[0.06] hover:text-zinc-700"
                      >
                        <XIcon size={10} />
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}

              {mentionQuery && mentionCandidates.length > 0 ? (
                <div className="menu-popover absolute bottom-full left-0 z-40 mb-2 w-[min(20rem,calc(100vw-2rem))] overflow-hidden" role="listbox" aria-label="提及群成员">
                  <div className="border-b border-[var(--hairline)] px-3 py-1.5 text-[11.5px] text-zinc-500">群成员</div>
                  {mentionCandidates.map((candidate, index) =>
                    candidate.kind === "all" ? (
                      <button
                        key="all"
                        type="button"
                        role="option"
                        aria-selected={index === mentionIndex}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => applyMention(candidate)}
                        className={
                          "flex w-full items-center gap-2.5 px-3 py-2 text-left transition " +
                          (index === mentionIndex ? "bg-black/[0.06]" : "hover:bg-black/[0.04]")
                        }
                      >
                        <span className="flex h-6 w-6 items-center justify-center rounded-full bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-[11px] font-semibold text-[var(--accent)]">@</span>
                        <span className="min-w-0 flex-1">
                          <span className="block text-[12.5px] font-medium text-zinc-800">所有人</span>
                          <span className="block truncate text-[11px] text-zinc-500">唤醒全部 {members.filter((m) => m.bot?.available !== false).length} 位可用成员</span>
                        </span>
                      </button>
                    ) : (
                      <button
                        key={candidate.botId}
                        type="button"
                        role="option"
                        aria-selected={index === mentionIndex}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => applyMention(candidate)}
                        className={
                          "flex w-full items-center gap-2.5 px-3 py-2 text-left transition " +
                          (index === mentionIndex ? "bg-black/[0.06]" : "hover:bg-black/[0.04]") +
                          (!candidate.available ? " opacity-50" : "")
                        }
                      >
                        <BotAvatar
                          name={candidate.member.nickname}
                          seed={candidate.botId}
                          avatar={asAvatar(candidate.member.bot?.avatar)}
                          size={24}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="truncate text-[12.5px] font-medium text-zinc-800">@{candidate.nickname}</span>
                            {!candidate.available ? (
                              <span className="rounded-full bg-amber-500/10 px-1.5 py-px text-[10px] text-amber-700">不可用</span>
                            ) : null}
                          </span>
                          <span className="block truncate text-[11px] text-zinc-500">
                            {candidate.member.bot?.purpose || candidate.member.bot?.name || "群成员"}
                          </span>
                        </span>
                      </button>
                    ),
                  )}
                </div>
              ) : null}

              <textarea
                ref={textareaRef}
                value={text}
                rows={1}
                onChange={(event) => {
                  const value = event.target.value;
                  setText(value);
                  setComposerError(null);
                  updateMentionFromDraft(value, event.target.selectionStart ?? value.length);
                }}
                onClick={(event) => updateMentionFromDraft(text, event.currentTarget.selectionStart ?? text.length)}
                onKeyDown={(event) => {
                  if (event.nativeEvent.isComposing) return;
                  if (mentionQuery && mentionCandidates.length > 0) {
                    if (event.key === "ArrowDown") {
                      event.preventDefault();
                      setMentionIndex((current) => (current + 1) % mentionCandidates.length);
                      return;
                    }
                    if (event.key === "ArrowUp") {
                      event.preventDefault();
                      setMentionIndex((current) => (current - 1 + mentionCandidates.length) % mentionCandidates.length);
                      return;
                    }
                    if (event.key === "Enter" || event.key === "Tab") {
                      event.preventDefault();
                      const candidate = mentionCandidates[Math.min(mentionIndex, mentionCandidates.length - 1)];
                      if (candidate) applyMention(candidate);
                      return;
                    }
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setMentionQuery(null);
                      return;
                    }
                  }
                  if (event.key === "Enter" && !event.shiftKey) {
                    event.preventDefault();
                    void submit();
                  }
                }}
                onPaste={(event) => {
                  const files = Array.from(event.clipboardData.files ?? []);
                  if (files.length > 0) {
                    event.preventDefault();
                    void addFiles(files);
                  }
                }}
                placeholder={
                  room.replyMode.kind === "mentions"
                    ? "输入 @ 选择成员开始对话…"
                    : room.replyMode.kind === "all"
                      ? "发消息，所有可用成员都会回答…"
                      : "给群聊发消息，@ 成员指定回答…"
                }
                aria-label="群聊输入框"
                className="block max-h-48 min-h-[28px] w-full resize-none bg-transparent px-1 py-1 text-[14px] leading-6 text-zinc-900 placeholder:text-zinc-400 focus:outline-none"
              />

              <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => fileInputRef.current?.click()}
                  title="添加附件"
                  className="flex h-8 items-center gap-1 rounded-lg px-2 text-[12px] text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
                >
                  <PlusIcon size={13} />
                  <span className="hidden sm:inline">附件</span>
                </button>
                {canCapture ? (
                  <button
                    type="button"
                    onClick={() => void capture.start()}
                    title="截图"
                    aria-label="截图"
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
                  >
                    <ScreenshotIcon size={14} />
                  </button>
                ) : null}

                <div className="relative">
                  <button
                    type="button"
                    onClick={() => {
                      setModeOpen((value) => !value);
                      setMembersOpen(false);
                    }}
                    aria-haspopup="dialog"
                    aria-expanded={modeOpen}
                    className={
                      "flex h-8 max-w-[230px] items-center gap-1.5 rounded-full border px-2 text-[12px] transition " +
                      (composerModePill && text.trim() && (audience?.everyone || /\s@|^@/.test(text))
                        ? "border-[color-mix(in_srgb,var(--accent)_35%,var(--hairline))] bg-[color-mix(in_srgb,var(--accent)_8%,var(--surface-1))] text-zinc-700"
                        : "border-[var(--hairline)] bg-[var(--surface-1)] text-zinc-600 hover:bg-[var(--surface-2)]")
                    }
                  >
                    {composerModePill}
                    <ChevronDownIcon size={10} className="shrink-0 text-zinc-400" />
                  </button>
                  {modeOpen ? (
                    <div className="menu-popover absolute bottom-full left-0 z-50 mb-2 w-[260px] p-2" role="dialog" aria-label="没人被 @ 时谁回答">
                      <div className="px-1.5 pb-1 text-[11.5px] font-medium text-zinc-500">没人被 @ 时谁回答</div>
                      {text.includes("@") ? (
                        <div className="mx-1 mb-1 rounded-md bg-[var(--surface-2)] px-2 py-1.5 text-[11px] leading-4 text-zinc-500">
                          本条已显式 @ 成员，将优先按 @ 发送；这里只修改之后的默认规则。
                        </div>
                      ) : null}
                      <ModeOption
                        active={room.replyMode.kind === "bot" && room.replyMode.botId === defaultBotMember?.botId}
                        title={defaultBotMember ? `${defaultBotMember.nickname}` : "指定成员"}
                        hint="没 @ 人时由默认成员回答"
                        onClick={() => {
                          if (defaultBotMember) void changeReplyMode({ kind: "bot", botId: defaultBotMember.botId });
                        }}
                      />
                      {members
                        .filter((member) => member.bot?.available !== false && member.botId !== defaultBotMember?.botId)
                        .map((member) => (
                          <ModeOption
                            key={member.botId}
                            active={room.replyMode.kind === "bot" && room.replyMode.botId === member.botId}
                            title={member.nickname}
                            hint={member.bot?.purpose || "设为默认回答者"}
                            onClick={() => void changeReplyMode({ kind: "bot", botId: member.botId })}
                          />
                        ))}
                      <div className="my-1 h-px bg-[var(--hairline)]" />
                      <ModeOption
                        active={room.replyMode.kind === "mentions"}
                        title="仅被 @ 时回答"
                        hint="消息必须 @ 一位成员才能发送"
                        onClick={() => void changeReplyMode({ kind: "mentions" })}
                      />
                      <ModeOption
                        active={room.replyMode.kind === "all"}
                        title="全部成员回答"
                        hint="每条消息唤醒所有可用成员"
                        onClick={() => void changeReplyMode({ kind: "all" })}
                      />
                    </div>
                  ) : null}
                </div>

                <div className="ml-auto flex items-center gap-2">
                  {!pinned ? (
                    <button
                      type="button"
                      onClick={() => {
                        scrollToBottom(true);
                        if (view) markRead(view.room.id, view.lastSeq);
                      }}
                      className="hidden h-8 items-center gap-1 rounded-lg px-2 text-[11.5px] text-zinc-500 hover:bg-black/[0.05] hover:text-zinc-800 sm:flex"
                    >
                      <ArrowDownIcon size={11} />
                      回到底部
                    </button>
                  ) : null}
                  <button
                    type="button"
                    disabled={!canSend}
                    onClick={() => void submit()}
                    aria-label="发送"
                    title={
                      audience?.error && text.trim()
                        ? audience.error
                        : !text.trim()
                          ? "输入消息后发送"
                          : "发送（Enter）"
                    }
                    className="flex h-9 w-9 items-center justify-center rounded-full bg-[var(--accent)] text-[var(--accent-text)] transition hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-35"
                  >
                    <ArrowUpIcon size={15} />
                  </button>
                </div>
              </div>

              {composerError || (text.trim() && audience?.error) || (text.trim() && !audience?.error && audience && audience.targets.some((target) => members.find((m) => m.botId === target.botId) && hasQueuedOrRunningFor(members.find((m) => m.botId === target.botId)?.botId, view))) ? (
                <div className="mt-1.5 px-1 text-[11.5px]">
                  {composerError || (audience?.error ? (
                    <span className="text-amber-700">{audience.error}</span>
                  ) : (
                    <span className="text-zinc-500">
                      发送后将询问 {audience!.targets.map((target) => target.nickname).join("、")}；忙碌的成员会自动排队
                    </span>
                  ))}
                </div>
              ) : null}
            </div>
            <div className="mt-1 px-1 text-[10.5px] text-zinc-400 max-sm:hidden">
              Enter 发送 · Shift+Enter 换行 · @ 选择成员 · 群聊回合不会写入 Bot 私聊与长期记忆
            </div>
          </div>
        </div>
      ) : null}

      {settingsOpen && room ? (
        <RoomSettingsDialog
          room={room}
          onClose={() => setSettingsOpen(false)}
          onSaved={(next) => {
            setSettingsOpen(false);
            setView((current) => (current ? { ...current, room: next } : current));
            scheduleRefresh();
          }}
          onDeleted={(id) => {
            setSettingsOpen(false);
            onDeleted(id);
          }}
        />
      ) : null}
    </div>
  );
}

// ── 子组件与纯 UI 工具 ──────────────────────────────────────────────────────

function findFirstTurn(
  view: RoomTimelineView | null,
  predicate: (turn: RoomTurnView) => boolean,
): RoomTurnView | undefined {
  for (const item of view?.items ?? []) {
    if (item.kind !== "root" || !item.root) continue;
    const found = item.root.root.turns.find(predicate);
    if (found) return found;
  }
  return undefined;
}

function collectTurns(view: RoomTimelineView | null): RoomTurnView[] {
  const out: RoomTurnView[] = [];
  for (const item of view?.items ?? []) {
    if (item.kind !== "root" || !item.root) continue;
    out.push(...item.root.root.turns);
  }
  return out;
}

function hasQueuedOrRunningFor(botId: string | undefined, view: RoomTimelineView | null): boolean {
  if (!botId) return false;
  return collectTurns(view).some(
    (turn) => turn.botId === botId && (turn.status === "queued" || turn.status === "running" || turn.status === "waiting_approval"),
  );
}

function MemberPopoverRow({
  member,
  isDefault,
  view,
}: {
  member: RoomMemberView;
  isDefault: boolean;
  view: RoomTimelineView | null;
}) {
  const turns = collectTurns(view).filter((turn) => turn.botId === member.botId);
  const activeTurn = turns.find((turn) => turn.status === "running" || turn.status === "waiting_approval");
  const queued = turns.some((turn) => turn.status === "queued");
  const stateLabel = !member.bot?.available
    ? member.bot?.status === "paused"
      ? "已暂停"
      : "不可用"
    : activeTurn?.status === "waiting_approval"
      ? "等待批准"
      : activeTurn
        ? "处理中"
        : queued
          ? "排队中"
          : "空闲";
  return (
    <div className="flex items-start gap-2.5 rounded-lg px-1.5 py-1.5 hover:bg-black/[0.03]">
      <div className="relative shrink-0">
        <BotAvatar name={member.nickname} seed={member.botId} avatar={asAvatar(member.bot?.avatar)} size={28} />
        <span
          className={
            "absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-[var(--surface-1)] " +
            (!member.bot?.available ? "bg-zinc-300" : activeTurn ? "bg-[var(--accent)]" : queued ? "bg-amber-400" : "bg-emerald-500")
          }
        />
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5">
          <span className="truncate text-[12.5px] font-medium text-zinc-800">{member.nickname}</span>
          {isDefault ? (
            <span className="rounded-full bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-1.5 py-px text-[10px] text-[var(--accent)]">默认</span>
          ) : null}
        </div>
        <div className="truncate text-[11px] leading-4 text-zinc-500">
          {stateLabel}
          {member.bot?.purpose ? ` · ${member.bot.purpose}` : ""}
        </div>
      </div>
    </div>
  );
}

function ModeOption({
  active,
  title,
  hint,
  onClick,
}: {
  active: boolean;
  title: string;
  hint: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex w-full items-start gap-2 rounded-lg px-1.5 py-1.5 text-left transition hover:bg-black/[0.04]"
    >
      <span
        className={
          "mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded-full border " +
          (active ? "border-[var(--accent)] bg-[var(--accent)] text-white" : "border-black/20 text-transparent")
        }
      >
        <CheckIcon size={9} />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[12.5px] font-medium text-zinc-800">{title}</span>
        <span className="block truncate text-[11px] text-zinc-500">{hint}</span>
      </span>
    </button>
  );
}

function RoomEmptyState({
  room,
  members,
  onMention,
}: {
  room: RoomTimelineView["room"];
  members: RoomMemberView[];
  onMention: (member: RoomMemberView) => void;
}) {
  const emptyDefMode = room.replyMode.kind === "bot" ? room.replyMode : null;
  const def = emptyDefMode ? members.find((member) => member.botId === emptyDefMode.botId) : undefined;
  const active = members.filter((member) => member.bot?.available !== false);
  const hint =
    room.replyMode.kind === "mentions"
      ? "这个群只在你 @ 成员时回答。点下面的成员开始第一条消息。"
      : room.replyMode.kind === "all"
        ? "直接发消息，所有可用成员都会回答；也可以用 @ 只点名其中几位。"
        : `直接发消息，默认由 ${def?.nickname ?? "默认成员"} 回答；@ 其他成员可指定回答者。`;
  return (
    <div className="flex flex-col items-center px-3 py-12 text-center sm:py-16">
      <RoomFaceTile members={members} size={56} />
      <h2 className="mt-4 text-[18px] font-semibold text-zinc-900">{room.name}</h2>
      <p className="mt-1.5 max-w-md text-[12.5px] leading-5 text-zinc-500">{hint}</p>
      {active.length > 0 ? (
        <div className="mt-5 flex max-w-lg flex-wrap justify-center gap-1.5">
          {active.slice(0, 8).map((member) => (
            <button
              key={member.botId}
              type="button"
              onClick={() => onMention(member)}
              className="flex items-center gap-1.5 rounded-full border border-[var(--hairline-strong)] bg-[var(--surface-1)] py-1 pl-1 pr-2.5 text-[12px] text-zinc-700 transition hover:border-[var(--accent)] hover:bg-[var(--surface-2)]"
            >
              <BotAvatar name={member.nickname} seed={member.botId} avatar={asAvatar(member.bot?.avatar)} size={20} />
              @{member.nickname}
            </button>
          ))}
        </div>
      ) : (
        <div className="mt-4 text-[12px] text-amber-700">当前没有可用成员，请到群设置里调整成员或启用 Bot。</div>
      )}
    </div>
  );
}

function PendingPostCard({
  post,
  roomId,
  onRetry,
  onDiscard,
}: {
  post: { clientPostId: string; text: string; attachments: AttachmentView[]; createdAt: number; state: "sending" | "failed"; error?: string };
  roomId: string;
  onRetry: () => void;
  onDiscard: () => void;
}) {
  return (
    <div className="space-y-2">
      <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)]/70 p-3.5">
        <div className="flex items-center gap-2 text-[11.5px] text-zinc-500">
          <span className="font-medium text-zinc-700">你</span>
          <span>· {hhmm(post.createdAt)}</span>
          <span className="ml-auto">{post.state === "sending" ? "发送中…" : "未发送"}</span>
        </div>
        <div className="mt-1.5 whitespace-pre-wrap break-words text-[14px] leading-6 text-zinc-900">{post.text}</div>
        {post.attachments.length > 0 ? (
          <PostAttachments roomId={roomId} attachments={post.attachments} />
        ) : null}
      </div>
      {post.state === "failed" ? (
        <div className="flex flex-wrap items-center gap-2 rounded-lg bg-rose-50 px-3 py-1.5 text-[12px] text-rose-700">
          <span className="min-w-0 flex-1 break-words">{post.error || "发送失败"}</span>
          <button type="button" onClick={onRetry} className="rounded-md border border-rose-300 bg-white px-2 py-0.5 font-medium hover:bg-rose-50">
            重试
          </button>
          <button type="button" onClick={onDiscard} className="rounded-md px-2 py-0.5 text-rose-600 hover:bg-rose-100">
            删除
          </button>
        </div>
      ) : null}
    </div>
  );
}

function PostAttachments({ roomId, attachments }: { roomId: string; attachments: AttachmentView[] }) {
  const images = attachments.filter((item) => isImage(item.mime));
  const files = attachments.filter((item) => !isImage(item.mime));
  return (
    <div className="mt-2.5 space-y-1.5">
      {images.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {images.map((attachment) => (
            <a
              key={attachment.id}
              href={api.roomAttachmentUrl(roomId, attachment.path)}
              target="_blank"
              rel="noreferrer"
              className="block overflow-hidden rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)]"
              title={attachment.name}
            >
              <img
                src={api.roomAttachmentUrl(roomId, attachment.path)}
                alt={attachment.name}
                className="max-h-44 max-w-[220px] object-cover"
              />
            </a>
          ))}
        </div>
      ) : null}
      {files.map((attachment) => (
        <a
          key={attachment.id}
          href={api.roomAttachmentUrl(roomId, attachment.path)}
          target="_blank"
          rel="noreferrer"
          className="flex max-w-[320px] items-center gap-2 rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] px-2.5 py-1.5 text-[12px] text-zinc-700 transition hover:border-[var(--hairline-strong)] hover:bg-[var(--surface-3)]/40"
        >
          <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md bg-white text-[10px] text-zinc-500 ring-1 ring-black/[0.05]">
            文件
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{attachment.name}</span>
            <span className="block text-[10.5px] text-zinc-500">{Math.max(1, Math.round(attachment.size / 1024))} KB</span>
          </span>
        </a>
      ))}
    </div>
  );
}

function RootGroup({
  root,
  room,
  now,
  expanded,
  copied,
  highlightApproval,
  onToggleExpand,
  onCopy,
  onStopTurn,
  onRetry,
  onWake,
  onResolveApproval,
  onMention,
  onQuote,
}: {
  root: RoomRootView;
  room: RoomTimelineView["room"];
  now: number;
  expanded: Set<string>;
  copied: string | null;
  highlightApproval: string | null;
  onToggleExpand: (turnId: string) => void;
  onCopy: (key: string, value: string) => void;
  onStopTurn: (turnId: string) => void;
  onRetry: (turnId: string) => void;
  onWake: (rootId: string, botId: string) => void;
  onResolveApproval: (id: string, approved: boolean) => void;
  onMention: (nickname: string, botId?: string) => void;
  onQuote: (turn: RoomTurnView) => void;
}) {
  const post = root.root;
  const turns = post.turns;
  const canCollapse = turns.length > 0 && !turns.some((turn) => turn.status === "queued" || turn.status === "running" || turn.status === "waiting_approval");
  const [collapsed, setCollapsed] = useState(false);
  useEffect(() => {
    if (!canCollapse && collapsed) setCollapsed(false);
  }, [canCollapse, collapsed]);

  const doneCount = turns.filter((turn) => turn.status === "done").length;
  return (
    <section data-room-root={post.id} className="space-y-2.5">
      {/* 根帖任务卡 */}
      <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-1)] p-3.5 shadow-[var(--shadow-1)]">
        <div className="flex items-center gap-2 text-[11.5px] text-zinc-500">
          <span className="font-medium text-zinc-700">你</span>
          <span>· {hhmm(post.createdAt)}</span>
          {canCollapse ? (
            <button
              type="button"
              onClick={() => setCollapsed((value) => !value)}
              aria-expanded={!collapsed}
              className="ml-auto flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
            >
              {collapsed ? "展开" : "收起"}
              <ChevronDownIcon size={10} className={collapsed ? "-rotate-90" : ""} />
            </button>
          ) : null}
        </div>
        {collapsed ? (
          <button
            type="button"
            onClick={() => setCollapsed(false)}
            className="mt-1.5 flex w-full items-start gap-2 text-left"
          >
            <span className="min-w-0 flex-1 truncate text-[14px] font-medium text-zinc-900">
              {post.text.replace(/\s+/g, " ")}
            </span>
            <span className="flex shrink-0 items-center gap-1.5 text-[11.5px] text-zinc-500">
              <span className="flex -space-x-1.5">
                {turns.slice(0, 3).map((turn) => {
                  const member = room.members.find((item) => item.botId === turn.botId);
                  return (
                    <BotAvatar
                      key={turn.id}
                      name={turn.nickname}
                      seed={turn.botId}
                      avatar={asAvatar(member?.bot?.avatar)}
                      size={18}
                      className="ring-2 ring-[var(--surface-1)]"
                    />
                  );
                })}
              </span>
              {doneCount > 0 ? `${doneCount} 条回复` : ""}
              {doneCount === turns.length ? " · 已完成" : ""}
              <ChevronDownIcon size={10} className="-rotate-90" />
            </span>
          </button>
        ) : (
          <>
            <div className="mt-1.5 whitespace-pre-wrap break-words text-[14px] leading-6 text-zinc-900">
              <MentionText text={post.text} room={room} onMention={onMention} />
            </div>
            {post.attachments?.length ? <PostAttachments roomId={room.id} attachments={post.attachments} /> : null}
          </>
        )}
      </div>

      {/* 成员回合：线程线与成员回复 */}
      {turns.length > 0 && !collapsed ? (
        <div className="relative ml-1 pl-[38px] sm:ml-2">
          <div className="absolute bottom-3 left-[11px] top-0 w-px bg-[var(--hairline-strong)]" aria-hidden="true" />
          <div className="space-y-4">
            {turns.map((turn) => {
              const member = room.members.find((item) => item.botId === turn.botId);
              return (
                <div key={turn.id} className="relative" data-room-turn={turn.id}>
                  <div className="absolute -left-[38px] top-0 z-[1]">
                    <BotAvatar
                      name={turn.nickname}
                      seed={turn.botId}
                      avatar={asAvatar(member?.bot?.avatar)}
                      size={24}
                      phase={
                        turn.status === "running"
                          ? "working"
                          : turn.status === "waiting_approval"
                            ? "waiting"
                            : turn.status === "done"
                              ? "idle"
                              : "idle"
                      }
                    />
                  </div>
                  <div className="absolute -left-[26px] top-3 h-px w-[26px] bg-[var(--hairline-strong)]" aria-hidden="true" />
                  <TurnBody
                    turn={turn}
                    root={root}
                    now={now}
                    expanded={expanded.has(turn.id)}
                    copied={copied === turn.id}
                    highlightApproval={highlightApproval}
                    onToggleExpand={() => onToggleExpand(turn.id)}
                    onCopy={() => onCopy(turn.id, turn.text)}
                    onStop={() => onStopTurn(turn.id)}
                    onRetry={() => onRetry(turn.id)}
                    onWake={(botId) => onWake(post.id, botId)}
                    onResolveApproval={onResolveApproval}
                    onQuote={() => onQuote(turn)}
                  />
                </div>
              );
            })}
          </div>
        </div>
      ) : null}
    </section>
  );
}

function MentionText({
  text,
  room,
  onMention,
}: {
  text: string;
  room: RoomTimelineView["room"];
  onMention: (nickname: string, botId?: string) => void;
}) {
  const members = room.members.filter((member) => member.state === "active");
  const names = members.map((member) => member.nickname).sort((a, b) => b.length - a.length);
  const nodes: React.ReactNode[] = [];
  let cursor = 0;
  let key = 0;
  while (cursor < text.length) {
    const at = text.indexOf("@", cursor);
    if (at < 0) {
      nodes.push(text.slice(cursor));
      break;
    }
    const prev = at > 0 ? text[at - 1] : "";
    if (prev && /[A-Za-z0-9._%+-]/.test(prev)) {
      nodes.push(text.slice(cursor, at + 1));
      cursor = at + 1;
      continue;
    }
    const member = names
      .map((name) => members.find((item) => item.nickname === name))
      .find((item) => item && matchesAt(text, at, item.nickname));
    if (member) {
      nodes.push(text.slice(cursor, at));
      nodes.push(
        <button
          key={`m-${key++}`}
          type="button"
          onClick={() => onMention(member.nickname, member.botId)}
          className="rounded bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-1 font-medium text-[var(--accent)] hover:bg-[color-mix(in_srgb,var(--accent)_18%,transparent)]"
        >
          @{member.nickname}
        </button>,
      );
      cursor = at + 1 + member.nickname.length;
      continue;
    }
    for (const token of ["所有人", "everyone", "all"]) {
      const candidate = text.slice(at + 1, at + 1 + token.length);
      if (candidate.toLowerCase() === token.toLowerCase()) {
        const after = text[at + 1 + token.length];
        if (!isWord(after)) {
          nodes.push(text.slice(cursor, at));
          nodes.push(
            <button
              key={`m-${key++}`}
              type="button"
              onClick={() => onMention("所有人")}
              className="rounded bg-[color-mix(in_srgb,var(--accent)_12%,transparent)] px-1 font-medium text-[var(--accent)] hover:bg-[color-mix(in_srgb,var(--accent)_18%,transparent)]"
            >
              @{candidate}
            </button>,
          );
          cursor = at + 1 + token.length;
          break;
        }
      }
    }
    if (cursor <= at) {
      nodes.push(text.slice(cursor, at + 1));
      cursor = at + 1;
    }
  }
  return <>{nodes}</>;
}

function TurnBody({
  turn,
  root,
  now,
  expanded,
  copied,
  highlightApproval,
  onToggleExpand,
  onCopy,
  onStop,
  onRetry,
  onWake,
  onResolveApproval,
  onQuote,
}: {
  turn: RoomTurnView;
  root: RoomRootView;
  now: number;
  expanded: boolean;
  copied: boolean;
  highlightApproval: string | null;
  onToggleExpand: () => void;
  onCopy: () => void;
  onStop: () => void;
  onRetry: () => void;
  onWake: (botId: string) => void;
  onResolveApproval: (id: string, approved: boolean) => void;
  onQuote: () => void;
}) {
  const trigger = triggerLabel(turn, root);
  const elapsedMs =
    turn.status === "queued"
      ? 0
      : (turn.endedAt ?? now) - (turn.startedAt ?? turn.queuedAt);
  const runningTools = turn.tools.filter((tool) => tool.state === "running");
  const currentTool = runningTools[runningTools.length - 1] ?? turn.tools[turn.tools.length - 1];
  const showBodyText =
    turn.text &&
    (turn.status === "done" || turn.status === "stopped" || (turn.status === "failed" && turn.partial));
  const doneSteps = turn.tools.filter((tool) => tool.state !== "running").length;

  if (turn.status === "queued") {
    return (
      <div className="flex min-h-[28px] flex-wrap items-center gap-x-2 gap-y-1 py-0.5 text-[12px]">
        <span className="font-semibold text-zinc-800">{turn.nickname}</span>
        {trigger ? <span className="text-zinc-500">{trigger}</span> : null}
        <span className="inline-flex items-center gap-1.5 text-zinc-500">
          <span className="h-2.5 w-2.5 rounded-full border border-dashed border-[var(--accent)]" />
          {turn.queueReason || "排队中"}
        </span>
        <button
          type="button"
          onClick={onStop}
          className="ml-auto rounded-md px-1.5 py-0.5 text-[11.5px] text-zinc-400 transition hover:bg-black/[0.05] hover:text-zinc-700"
        >
          取消
        </button>
      </div>
    );
  }

  return (
    <div className="min-w-0">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px]">
        <span className="font-semibold text-zinc-900">{turn.nickname}</span>
        {trigger ? <span className="text-zinc-500">{trigger}</span> : null}
        {turn.status === "running" ? (
          <span className="inline-flex items-center gap-1.5 text-[var(--accent)]">
            <span className="h-3 w-3 animate-spin rounded-full border-[1.5px] border-[var(--accent)] border-t-transparent" />
            处理中 {clock(elapsedMs)}
          </span>
        ) : turn.status === "waiting_approval" ? (
          <span className="inline-flex items-center gap-1 text-amber-700">
            <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />
            等待批准
          </span>
        ) : turn.status === "done" ? (
          <span className="text-zinc-500">
            {turn.tools.length > 0
              ? `已处理 ${durationText(elapsedMs)} · ${turn.tools.length} 个步骤`
              : usedTimeText(elapsedMs)}
          </span>
        ) : turn.status === "stopped" ? (
          <span className="text-zinc-500">已停止 · {durationText(elapsedMs)}</span>
        ) : turn.status === "cancelled" ? (
          <span className="text-zinc-500">已取消</span>
        ) : turn.status === "failed" || turn.status === "interrupted" ? (
          <span className="text-amber-700">执行失败</span>
        ) : null}

        <span className="ml-auto flex items-center gap-1">
          {turn.tools.length > 0 && turn.status !== "running" ? (
            <button
              type="button"
              onClick={onToggleExpand}
              aria-expanded={expanded}
              className="rounded-md px-1.5 py-0.5 text-[11.5px] text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800"
            >
              {expanded ? "收起步骤" : "步骤"}
              <ChevronDownIcon size={9} className={"ml-0.5 inline transition " + (expanded ? "rotate-180" : "")} />
            </button>
          ) : null}
          {turn.status === "running" || turn.status === "waiting_approval" ? (
            <button
              type="button"
              onClick={onStop}
              className="flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11.5px] text-zinc-500 transition hover:bg-rose-50 hover:text-rose-700"
            >
              <StopIcon size={9} />
              停止
            </button>
          ) : turn.status === "done" ? (
            <>
              <button
                type="button"
                onClick={onQuote}
                className="rounded-md px-1.5 py-0.5 text-[11.5px] text-zinc-500 transition hover:bg-black/[0.05] hover:text-zinc-800 max-sm:opacity-100 sm:opacity-0 sm:group-hover/turn:opacity-100"
                title="引用这条回复继续追问"
              >
                引用
              </button>
              <button
                type="button"
                onClick={onCopy}
                className="flex h-6 w-6 items-center justify-center rounded-md text-zinc-400 transition hover:bg-black/[0.05] hover:text-zinc-700 max-sm:opacity-100 sm:opacity-0 sm:group-hover/turn:opacity-100"
                aria-label="复制回复"
                title="复制回复"
              >
                {copied ? <CheckIcon size={12} /> : <CopyIcon size={12} />}
              </button>
            </>
          ) : null}
        </span>
      </div>

      {/* 运行中的活动行 / 当前工具 */}
      {turn.status === "running" ? (
        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-zinc-500">
          <span>{currentTool ? (currentTool.state === "running" ? `正在${friendlyTool(currentTool.name)}…` : `已${friendlyTool(currentTool.name)}`) : "正在思考…"}</span>
          {turn.tools.length > 0 ? (
            <button
              type="button"
              onClick={onToggleExpand}
              aria-expanded={expanded}
              className="inline-flex items-center gap-0.5 rounded px-1 text-[11.5px] text-zinc-400 hover:bg-black/[0.04] hover:text-zinc-700"
            >
              已执行 {doneSteps} 步
              <ChevronDownIcon size={9} className={expanded ? "rotate-180" : ""} />
            </button>
          ) : null}
        </div>
      ) : null}

      {/* 待批准卡片 */}
      {turn.approval ? (
        <ApprovalCard
          approval={turn.approval}
          now={now}
          highlighted={highlightApproval === turn.approval.id}
          onResolve={onResolveApproval}
        />
      ) : null}

      {/* 步骤详情 */}
      {turn.tools.length > 0 && expanded ? (
        <div className="mt-2 space-y-1 rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)]/70 p-2">
          {turn.tools.map((tool) => (
            <div key={tool.callId} className="flex items-start gap-2 text-[11.5px] leading-5">
              <span
                className={
                  "mt-1 h-2 w-2 shrink-0 rounded-full " +
                  (tool.state === "running" ? "animate-pulse bg-[var(--accent)]" : tool.state === "error" ? "bg-rose-500" : "bg-emerald-500")
                }
              />
              <div className="min-w-0 flex-1">
                <div className="text-zinc-700">
                  {friendlyTool(tool.name)}
                  {tool.state === "running" ? " · 执行中" : tool.state === "error" ? " · 失败" : ""}
                </div>
                {tool.preview ? <div className="break-words text-zinc-500">{clip(tool.preview, 180)}</div> : null}
              </div>
            </div>
          ))}
        </div>
      ) : null}

      {/* 正文 */}
      {showBodyText ? (
        <div className="group/turn mt-2">
          <MarkdownBody
            text={turn.text}
            botId={turn.botId}
            streaming={false}
            className={
              "markdown break-words text-[14px] leading-7 text-zinc-900 " +
              (turn.status === "stopped" || (turn.status === "failed" && turn.partial) ? "opacity-70" : "")
            }
          />
          {turn.status === "stopped" ? (
            <div className="mt-1 text-[11.5px] text-zinc-500">已停止，不再继续接龙</div>
          ) : null}
        </div>
      ) : null}

      {/* 失败卡片 */}
      {(turn.status === "failed" || turn.status === "interrupted") ? (
        <div className="mt-2 rounded-xl border border-rose-200 bg-rose-50/70 px-3 py-2.5 text-[12px] text-rose-800">
          <div className="flex flex-wrap items-start gap-2">
            <span className="min-w-0 flex-1 break-words">
              {turn.errorMessage || "执行失败"}
              {turn.errorCode && turn.errorCode !== "EXECUTION_FAILED" ? (
                <span className="ml-1 text-[10.5px] text-rose-500">({turn.errorCode})</span>
              ) : null}
            </span>
            {turn.canRetry ? (
              <button
                type="button"
                onClick={onRetry}
                className="shrink-0 rounded-lg border border-rose-300 bg-white px-2.5 py-1 text-[11.5px] font-medium text-rose-700 transition hover:bg-rose-50"
              >
                重试
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* 接龙结果提示：达到上限可手动唤醒 / 不可用跳过 */}
      {turn.handoffs?.some((handoff) => handoff.outcome !== "queued") ? (
        <div className="mt-2 space-y-1">
          {turn.handoffs
            .filter((handoff) => handoff.outcome !== "queued")
            .map((handoff) => (
              <div
                key={handoff.botId + handoff.outcome}
                className={
                  "flex flex-wrap items-center gap-2 text-[11.5px] " +
                  (handoff.outcome === "blocked" ? "text-amber-700" : "text-zinc-500")
                }
              >
                <span>
                  @{handoff.nickname} 未自动唤醒：
                  {handoff.outcome === "blocked"
                    ? "已达自动接龙上限"
                    : handoff.reason === "stopped"
                      ? "该发言已停止"
                      : "成员当前不可用"}
                </span>
                {handoff.outcome === "blocked" ? (
                  <button
                    type="button"
                    onClick={() => onWake(handoff.botId)}
                    className="rounded-md border border-amber-300 bg-amber-50 px-1.5 py-0.5 text-[11px] font-medium text-amber-800 transition hover:bg-amber-100"
                  >
                    手动唤醒
                  </button>
                ) : null}
              </div>
            ))}
        </div>
      ) : null}
    </div>
  );
}

function ApprovalCard({
  approval,
  now,
  highlighted,
  onResolve,
}: {
  approval: RoomApprovalView;
  now: number;
  highlighted: boolean;
  onResolve: (id: string, approved: boolean) => void;
}) {
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const rawRemaining = Math.max(0, Math.ceil((approval.expiresAt - now) / 1000));
  const remaining = Math.min(120, rawRemaining);
  const remainingText =
    remaining <= 0
      ? "即将自动拒绝"
      : remaining >= 60
        ? `${Math.ceil(remaining / 60)} 分钟内自动拒绝`
        : `${remaining} 秒后自动拒绝`;
  const handle = async (approved: boolean): Promise<void> => {
    if (busy) return;
    setBusy(approved ? "approve" : "reject");
    try {
      onResolve(approval.id, approved);
    } finally {
      setBusy(null);
    }
  };
  return (
    <div
      data-room-approval={approval.id}
      role="group"
      aria-label="需要你批准的操作"
      className={
        "mt-2 rounded-xl border bg-[var(--surface-1)] p-3 transition-shadow " +
        (highlighted
          ? "border-amber-400 ring-2 ring-amber-300/60"
          : "border-amber-300/70")
      }
    >
      <div className="flex items-start gap-2">
        <span className="mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-amber-500 text-[12px] font-bold text-white" aria-hidden="true">
          !
        </span>
        <div className="min-w-0 flex-1">
          <div className="text-[13px] font-semibold text-zinc-900">
            需要你批准：{friendlyTool(approval.tool)}
          </div>
          <pre className="thin-scroll mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-all rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] px-2.5 py-2 font-mono text-[11.5px] leading-5 text-zinc-700">
            {approval.input || "{}"}
          </pre>
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <span className="text-[11px] text-zinc-500">{remainingText}</span>
            <span className="ml-auto flex items-center gap-1.5">
              <button
                type="button"
                disabled={Boolean(busy)}
                onClick={() => void handle(false)}
                className="h-8 rounded-lg border border-[var(--hairline-strong)] bg-[var(--surface-1)] px-3 text-[12px] text-zinc-700 transition hover:bg-[var(--surface-2)] disabled:opacity-50"
              >
                {busy === "reject" ? "正在拒绝…" : "拒绝"}
              </button>
              <button
                type="button"
                disabled={Boolean(busy)}
                onClick={() => void handle(true)}
                className="h-8 rounded-lg bg-amber-600 px-3 text-[12px] font-medium text-white transition hover:bg-amber-700 disabled:opacity-50"
              >
                {busy === "approve" ? "正在批准…" : "批准并继续"}
              </button>
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
