import {
  Fragment,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import {
  Archive,
  ArrowDown,
  ArrowLeft,
  Bell,
  BellOff,
  Bot,
  Camera,
  Film,
  ImagePlus,
  MessageCircle,
  MoreHorizontal,
  Plus,
  Search,
  ShieldAlert,
  Trash2,
  UserRound,
  X,
} from "lucide-react";
import type {
  DmConversationView,
  DmImageAttachmentView,
  DmMessageView,
  DmVideoAttachmentView,
  FriendContactView,
  User,
} from "@hl/contracts";
import { encodeDmImageContent, encodeDmVideoContent } from "@hl/contracts";
import {
  MAX_DM_VIDEO_SOURCE_BYTES,
  MAX_DM_VIDEO_UPLOAD_BYTES,
  compressVideo,
  formatVideoDuration,
  gatewayApi,
  isUploadableVideoMime,
  normalizeVideoMime,
} from "../../core/index.ts";
import {
  Avatar,
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  LoadingState,
  Spinner,
  Textarea,
  cn,
} from "../../ui/kit/index.ts";
import {
  CameraCaptureDialog,
  ConfirmDialog,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  toast,
} from "../../ui/overlays/index.ts";
import {
  conversationTimeLabel,
  errorMessage,
  formatDateTime,
  messageTimeLabel,
  sameCalendarDay,
} from "./utils.ts";
import { ResizeHandle, resizablePaneClass, useResizablePane } from "./resizable.tsx";

const MAX_DM_IMAGE_BYTES = 8 * 1024 * 1024;
const IMAGE_MIME_BY_EXT: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
};

interface PendingDmImage {
  file: File;
  name: string;
  mime: string;
  size: number;
  previewUrl: string;
}

interface PendingDmVideo {
  file: File;
  name: string;
  mime: string;
  size: number;
  previewUrl: string;
  durationMs?: number;
  width?: number;
  height?: number;
}

function normalizeImageMime(file: File): string | null {
  const declared = file.type.trim().toLowerCase();
  if (declared === "image/jpg") return "image/jpeg";
  if (declared && IMAGE_MIME_BY_EXT[declared.replace(/^image\//, "")]) return declared;
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_MIME_BY_EXT[ext] ?? null;
}

function formatImageSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function newClientMessageId(): string {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function DmVideoMessage({
  video,
  caption,
}: {
  video: DmVideoAttachmentView;
  caption?: string;
}) {
  const [failed, setFailed] = useState(false);
  return (
    <div className="max-w-full overflow-hidden rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] shadow-[var(--shadow-1)]">
      {failed ? (
        <div className="flex h-36 w-56 flex-col items-center justify-center gap-1.5 text-[11.5px] text-[var(--text-3)]">
          <Film size={18} />
          视频加载失败
        </div>
      ) : (
        <video
          src={gatewayApi.dmVideoUrl(video.id)}
          controls
          playsInline
          preload="metadata"
          aria-label={`播放视频 ${video.name}`}
          onError={() => setFailed(true)}
          className="block max-h-[360px] max-w-[min(340px,68vw)] bg-black"
        />
      )}
      {caption ? (
        <div className="whitespace-pre-wrap break-words px-3 py-2 text-[13px] leading-5 text-[var(--text-1)]">
          {caption}
        </div>
      ) : null}
    </div>
  );
}

function DmImageMessage({
  image,
  caption,
  mine,
  onOpen,
}: {
  image: DmImageAttachmentView;
  caption?: string;
  mine: boolean;
  onOpen: () => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const [failed, setFailed] = useState(false);
  const [retryKey, setRetryKey] = useState(0);
  const url = gatewayApi.dmImageUrl(image.id);
  return (
    <div
      className={cn(
        "max-w-full overflow-hidden rounded-2xl bg-[var(--surface-1)] shadow-[var(--shadow-1)]",
        mine
          ? "border border-[color-mix(in_srgb,var(--accent)_35%,transparent)]"
          : "border border-[var(--hairline)]",
      )}
    >
      {failed ? (
        <button
          type="button"
          onClick={() => {
            setFailed(false);
            setLoaded(false);
            setRetryKey((value) => value + 1);
          }}
          className="flex h-32 w-48 flex-col items-center justify-center gap-1.5 text-[11.5px] text-[var(--text-3)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)]"
        >
          <ImagePlus size={18} />
          图片加载失败，点击重试
        </button>
      ) : (
        <button
          type="button"
          onClick={onOpen}
          title="点击查看大图"
          aria-label={`查看图片 ${image.name}`}
          className="group relative flex min-h-[120px] min-w-[140px] max-w-full cursor-zoom-in items-center justify-center overflow-hidden bg-[var(--surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus)]"
        >
          {!loaded ? (
            <span className="flex h-36 w-44 items-center justify-center gap-1.5 text-[11px] text-[var(--text-3)]">
              <Spinner size={14} />
              加载图片…
            </span>
          ) : null}
          <img
            key={retryKey}
            src={url}
            alt={image.name || "图片"}
            onLoad={() => setLoaded(true)}
            onError={() => setFailed(true)}
            className={cn(
              "block max-h-[320px] max-w-[min(280px,62vw)] object-contain transition duration-150",
              loaded ? "opacity-100" : "hidden",
            )}
          />
        </button>
      )}
      {caption ? (
        <div className="whitespace-pre-wrap break-words px-3 py-2 text-[13px] leading-5 text-[var(--text-1)]">
          {caption}
        </div>
      ) : null}
    </div>
  );
}

function conversationPeer(conversation: DmConversationView, selfId: string): User | undefined {
  return (
    conversation.participants.find((participant) => participant.id !== selfId) ??
    conversation.participants[0]
  );
}

function isOwnMessage(message: DmMessageView, selfId: string): boolean {
  return message.senderType === "user"
    ? message.senderUserId === selfId
    : message.onBehalfOfUserId === selfId;
}

function sameSender(a: DmMessageView, b: DmMessageView): boolean {
  return (
    a.senderType === b.senderType &&
    (a.senderType === "user"
      ? a.senderUserId === b.senderUserId
      : a.senderBotId === b.senderBotId && a.onBehalfOfUserId === b.onBehalfOfUserId)
  );
}

function ProgressBadge({ count, className }: { count: number; className?: string }) {
  if (count <= 0) return null;
  return (
    <span
      className={cn(
        "inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-[var(--danger)] px-1 text-[10px] font-semibold leading-none text-white",
        className,
      )}
    >
      {count > 99 ? "99+" : count}
    </span>
  );
}

export function DmTab({
  self,
  friends,
  conversations,
  selectedPeerId,
  onSelectPeer,
  eventVersion,
  refreshNonce,
  onConversationsChanged,
  onConversationRead,
  onOpenFriends,
  onOpenAddFriend,
  onViewProfile,
}: {
  self: User;
  friends: FriendContactView[];
  conversations: DmConversationView[];
  selectedPeerId: string | null;
  onSelectPeer: (peerId: string | null) => void;
  eventVersion: number;
  refreshNonce: number;
  onConversationsChanged: () => Promise<void>;
  onConversationRead?: (conversationId: string) => void;
  onOpenFriends?: () => void;
  onOpenAddFriend?: () => void;
  onViewProfile?: (peerId: string) => void;
}) {
  const [activeConversation, setActiveConversation] = useState<DmConversationView | null>(null);
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [openNonce, setOpenNonce] = useState(0);
  const [messages, setMessages] = useState<DmMessageView[]>([]);
  const [pendingByConversation, setPendingByConversation] = useState<Record<string, DmMessageView[]>>({});
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [loadedConversationId, setLoadedConversationId] = useState<string | null>(null);
  const [messagesError, setMessagesError] = useState<string | null>(null);
  const [messagesNonce, setMessagesNonce] = useState(0);
  const draftsStorageKey = `hl.connections.drafts.${self.id}`;
  const [drafts, setDrafts] = useState<Record<string, string>>(() => {
    try {
      const raw = window.localStorage.getItem(`hl.connections.drafts.${self.id}`);
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      if (parsed && typeof parsed === "object") {
        const result: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === "string" && value.trim()) result[key] = value;
        }
        return result;
      }
    } catch {
      // 忽略损坏的本地草稿
    }
    return {};
  });
  const [sendingPeers, setSendingPeers] = useState<Record<string, boolean>>({});
  const [sendingStage, setSendingStage] = useState<Record<string, string>>({});
  const [pendingImages, setPendingImages] = useState<Record<string, PendingDmImage>>({});
  const [pendingVideos, setPendingVideos] = useState<Record<string, PendingDmVideo>>({});
  const [imagePreview, setImagePreview] = useState<{
    image: DmImageAttachmentView;
    caption?: string;
  } | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [cameraOpen, setCameraOpen] = useState(false);
  const [sendError, setSendError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [showArchived, setShowArchived] = useState(false);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [hasNewMessages, setHasNewMessages] = useState(false);
  const [blockTarget, setBlockTarget] = useState<User | null>(null);
  const [blocking, setBlocking] = useState(false);
  const [prefBusyId, setPrefBusyId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<DmConversationView | null>(null);
  const [deleting, setDeleting] = useState(false);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const videoInputRef = useRef<HTMLInputElement | null>(null);
  const previewUrlsRef = useRef<Set<string>>(new Set());
  const { containerRef, paneStyle, handleProps, dragging } = useResizablePane({
    storageKey: "hl.connections.dmListWidth",
    defaultWidth: 320,
    minWidth: 240,
    maxWidth: 520,
    minDetailWidth: 360,
  });
  const atBottomRef = useRef(true);
  const selectedPeerRef = useRef(selectedPeerId);
  selectedPeerRef.current = selectedPeerId;
  const prevActiveIdRef = useRef<string | null>(null);
  const prevLastMessageRef = useRef<{ id: string; mine: boolean } | null>(null);
  const friendById = useMemo(
    () => new Map(friends.map((friend) => [friend.user.id, friend])),
    [friends],
  );
  const conversationsRef = useRef(conversations);
  conversationsRef.current = conversations;
  const markedRef = useRef<Set<string>>(new Set());
  const activeId = activeConversation?.id ?? null;

  const activePeer = activeConversation
    ? conversationPeer(activeConversation, self.id)
    : selectedPeerId
      ? friendById.get(selectedPeerId)?.user
      : undefined;
  const activeFriend = activePeer ? friendById.get(activePeer.id) : undefined;
  const peerName = activeFriend?.remark || activePeer?.name || "私聊";
  const draftPeerId = selectedPeerId ?? activePeer?.id ?? "";
  const draft = draftPeerId ? drafts[draftPeerId] ?? "" : "";
  const pendingImage = draftPeerId ? pendingImages[draftPeerId] ?? null : null;
  const pendingVideo = draftPeerId ? pendingVideos[draftPeerId] ?? null : null;
  const sending = Boolean(draftPeerId && sendingPeers[draftPeerId]);
  const sendingLabel = draftPeerId ? sendingStage[draftPeerId] ?? "" : "";

  useEffect(() => {
    let cancelled = false;
    setOpenError(null);
    if (!selectedPeerId) {
      setActiveConversation(null);
      setOpening(false);
      return;
    }
    const existing = conversationsRef.current.find((conversation) =>
      conversation.participants.some((participant) => participant.id === selectedPeerId),
    );
    if (existing) {
      setActiveConversation(existing);
      setOpening(false);
      return;
    }
    setActiveConversation(null);
    setOpening(true);
    void gatewayApi
      .openConversation(selectedPeerId)
      .then(async ({ conversation }) => {
        if (cancelled) return;
        setActiveConversation(conversation);
        setOpening(false);
        await onConversationsChanged();
      })
      .catch((caught) => {
        if (cancelled) return;
        setOpenError(errorMessage(caught, "无法打开私聊"));
        setOpening(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedPeerId, openNonce, onConversationsChanged]);

  useEffect(() => {
    if (!activeConversation) return;
    const latest = conversations.find((conversation) => conversation.id === activeConversation.id);
    if (latest && latest !== activeConversation) setActiveConversation(latest);
  }, [conversations, activeConversation]);

  useEffect(() => {
    setMessages([]);
    setLoadedConversationId(null);
    setMessagesError(null);
    setSendError(null);
    setHasNewMessages(false);
    prevActiveIdRef.current = null;
    prevLastMessageRef.current = null;
  }, [activeId]);

  useEffect(() => {
    if (!activeId) {
      setMessages([]);
      setMessagesError(null);
      setMessagesLoading(false);
      setLoadedConversationId(null);
      return;
    }
    let cancelled = false;
    setMessagesLoading(true);
    setMessagesError(null);
    void gatewayApi
      .messages(activeId, 100)
      .then((data) => {
        if (cancelled) return;
        const list = Array.isArray(data.messages) ? data.messages : [];
        setMessages(list);
        setMessagesLoading(false);
        setLoadedConversationId(activeId);
      })
      .catch((caught) => {
        if (cancelled) return;
        setMessagesError(errorMessage(caught, "读取消息失败"));
        setMessagesLoading(false);
        setLoadedConversationId(activeId);
      });
    return () => {
      cancelled = true;
    };
  }, [activeId, eventVersion, refreshNonce, messagesNonce]);

  const pendingMessages = useMemo(
    () => (activeId ? pendingByConversation[activeId] ?? [] : []),
    [activeId, pendingByConversation],
  );
  const displayMessages = useMemo(() => {
    const serverClientIds = new Set(
      messages.map((message) => message.clientMessageId).filter((value): value is string => Boolean(value)),
    );
    const visiblePending = pendingMessages.filter(
      (message) => !message.clientMessageId || !serverClientIds.has(message.clientMessageId),
    );
    return [...messages, ...visiblePending].sort((a, b) => a.createdAt - b.createdAt);
  }, [messages, pendingMessages]);

  useEffect(() => {
    return () => {
      for (const url of previewUrlsRef.current) URL.revokeObjectURL(url);
      previewUrlsRef.current.clear();
    };
  }, []);

  useEffect(() => {
    if (!imagePreview) return;
    const onKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") setImagePreview(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [imagePreview]);

  const releasePreviewUrl = (url: string): void => {
    if (!previewUrlsRef.current.has(url)) return;
    URL.revokeObjectURL(url);
    previewUrlsRef.current.delete(url);
  };

  const attachImageFile = (file: File): void => {
    if (!selectedPeerId || !activeConversation) {
      toast.error("请先打开一个会话");
      return;
    }
    const mime = normalizeImageMime(file);
    if (!mime) {
      setSendError("仅支持 PNG、JPG、WebP、GIF 图片");
      return;
    }
    if (file.size <= 0) {
      setSendError("图片内容为空");
      return;
    }
    if (file.size > MAX_DM_IMAGE_BYTES) {
      setSendError("图片不能超过 8 MB");
      return;
    }
    const peerId = selectedPeerId;
    const previewUrl = URL.createObjectURL(file);
    previewUrlsRef.current.add(previewUrl);
    setPendingVideos((current) => {
      const previous = current[peerId];
      if (previous) releasePreviewUrl(previous.previewUrl);
      if (!previous) return current;
      const next = { ...current };
      delete next[peerId];
      return next;
    });
    setPendingImages((current) => {
      const previous = current[peerId];
      if (previous) releasePreviewUrl(previous.previewUrl);
      return {
        ...current,
        [peerId]: {
          file,
          name: file.name || "image",
          mime,
          size: file.size,
          previewUrl,
        },
      };
    });
    setSendError(null);
  };

  const removePendingImage = (peerId: string): void => {
    setPendingImages((current) => {
      const existing = current[peerId];
      if (!existing) return current;
      releasePreviewUrl(existing.previewUrl);
      const next = { ...current };
      delete next[peerId];
      return next;
    });
  };

  const attachVideoFile = (file: File): void => {
    if (!selectedPeerId || !activeConversation) {
      toast.error("请先打开一个会话");
      return;
    }
    const mime = normalizeVideoMime(file);
    if (!mime) {
      setSendError("仅支持 MP4、WebM、MOV、MKV 等常见视频格式");
      return;
    }
    if (file.size <= 0) {
      setSendError("视频内容为空");
      return;
    }
    if (file.size > MAX_DM_VIDEO_SOURCE_BYTES) {
      setSendError("视频不能超过 300 MB");
      return;
    }
    const peerId = selectedPeerId;
    const previewUrl = URL.createObjectURL(file);
    previewUrlsRef.current.add(previewUrl);
    setPendingImages((current) => {
      const previous = current[peerId];
      if (previous) releasePreviewUrl(previous.previewUrl);
      if (!previous) return current;
      const next = { ...current };
      delete next[peerId];
      return next;
    });
    setPendingVideos((current) => {
      const previous = current[peerId];
      if (previous) releasePreviewUrl(previous.previewUrl);
      return {
        ...current,
        [peerId]: {
          file,
          name: file.name || "video",
          mime,
          size: file.size,
          previewUrl,
        },
      };
    });
    setSendError(null);
  };

  const removePendingVideo = (peerId: string): void => {
    setPendingVideos((current) => {
      const existing = current[peerId];
      if (!existing) return current;
      releasePreviewUrl(existing.previewUrl);
      const next = { ...current };
      delete next[peerId];
      return next;
    });
  };

  const onImageInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) attachImageFile(file);
  };

  const onVideoInputChange = (event: ChangeEvent<HTMLInputElement>): void => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) attachVideoFile(file);
  };

  useEffect(() => {
    try {
      window.localStorage.setItem(draftsStorageKey, JSON.stringify(drafts));
    } catch {
      // 本地存储不可用时只保留内存草稿
    }
  }, [drafts, draftsStorageKey]);

  useEffect(() => {
    const node = textareaRef.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = `${Math.min(Math.max(node.scrollHeight, 38), 140)}px`;
  }, [draft, draftPeerId]);

  const activeConversationId = activeConversation?.id ?? null;
  useEffect(() => {
    if (!selectedPeerId || opening || !activeConversationId) return;
    if (typeof window === "undefined" || !window.matchMedia?.("(pointer: fine)").matches) return;
    const timer = window.setTimeout(() => textareaRef.current?.focus(), 60);
    return () => window.clearTimeout(timer);
  }, [selectedPeerId, opening, activeConversationId]);

  const scrollToBottom = (smooth: boolean): void => {
    const node = scrollRef.current;
    if (!node) return;
    node.scrollTo({ top: node.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    atBottomRef.current = true;
    setIsAtBottom(true);
    setHasNewMessages(false);
  };

  useEffect(() => {
    const node = scrollRef.current;
    if (!node || !activeId || loadedConversationId !== activeId) return;
    const last = displayMessages[displayMessages.length - 1];
    const lastId = last?.id ?? null;
    const lastMine = last ? isOwnMessage(last, self.id) : false;

    if (prevActiveIdRef.current !== activeId) {
      prevActiveIdRef.current = activeId;
      prevLastMessageRef.current = lastId ? { id: lastId, mine: lastMine } : null;
      requestAnimationFrame(() => {
        const current = scrollRef.current;
        if (!current) return;
        current.scrollTop = current.scrollHeight;
        atBottomRef.current = true;
        setIsAtBottom(true);
        setHasNewMessages(false);
      });
      return;
    }
    const previous = prevLastMessageRef.current;
    if (!lastId || previous?.id === lastId) return;
    prevLastMessageRef.current = { id: lastId, mine: lastMine };
    if (lastMine || atBottomRef.current) {
      requestAnimationFrame(() => scrollToBottom(true));
    } else if (!lastMine) {
      setHasNewMessages(true);
    }
  }, [activeId, displayMessages, loadedConversationId, self.id]);

  useEffect(() => {
    if (!activeId || messagesLoading || messagesError || !isAtBottom) return;
    if (!activeConversation || activeConversation.unread <= 0) return;
    if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
    const last = messages[messages.length - 1];
    if (!last) return;
    const key = `${activeId}:${last.id}`;
    if (markedRef.current.has(key)) return;
    markedRef.current.add(key);
    void gatewayApi
      .markRead(activeId, last.id)
      .then(() => {
        onConversationRead?.(activeId);
        void onConversationsChanged();
      })
      .catch(() => {
        markedRef.current.delete(key);
      });
  }, [
    activeId,
    activeConversation,
    isAtBottom,
    messages,
    messagesLoading,
    messagesError,
    onConversationRead,
    onConversationsChanged,
  ]);

  const handleScroll = (): void => {
    const node = scrollRef.current;
    if (!node) return;
    const nearBottom = node.scrollHeight - node.scrollTop - node.clientHeight <= 80;
    atBottomRef.current = nearBottom;
    setIsAtBottom((current) => (current === nearBottom ? current : nearBottom));
    if (nearBottom) setHasNewMessages(false);
  };

  const updateDraft = (value: string): void => {
    if (!draftPeerId) return;
    setDrafts((current) => ({ ...current, [draftPeerId]: value }));
  };

  const removePending = (conversationId: string, clientMessageId: string): void => {
    setPendingByConversation((current) => {
      const list = (current[conversationId] ?? []).filter(
        (message) => message.clientMessageId !== clientMessageId,
      );
      const next = { ...current };
      if (list.length > 0) next[conversationId] = list;
      else delete next[conversationId];
      return next;
    });
  };

  const send = async (): Promise<void> => {
    const caption = draft.trim();
    if (!activeConversation || !draftPeerId || sendingPeers[draftPeerId]) return;
    if (!caption && !pendingImage && !pendingVideo) return;
    const conversationId = activeConversation.id;
    const peerId = draftPeerId;
    const imageToSend = pendingImage;
    const videoToSend = pendingVideo;
    const clientMessageId = newClientMessageId();
    let pendingAdded = false;
    setSendError(null);
    setSendingPeers((current) => ({ ...current, [peerId]: true }));
    const setStage = (label: string | null): void => {
      setSendingStage((current) => {
        const next = { ...current };
        if (label) next[peerId] = label;
        else delete next[peerId];
        return next;
      });
    };
    try {
      let content = caption;
      let uploadedImage: DmImageAttachmentView | undefined;
      let uploadedVideo: DmVideoAttachmentView | undefined;
      if (videoToSend) {
        setStage("正在压缩视频 0%");
        let compressed: {
          blob: Blob;
          name: string;
          mime: string;
          width?: number;
          height?: number;
          durationMs?: number;
        };
        try {
          compressed = await compressVideo(videoToSend.file, (ratio) => {
            setStage(`正在压缩视频 ${Math.min(99, Math.round(ratio * 100))}%`);
          });
        } catch (compressionError) {
          const originalMime = normalizeVideoMime(videoToSend.file);
          const canFallback =
            Boolean(originalMime) &&
            isUploadableVideoMime(originalMime!) &&
            videoToSend.file.size <= MAX_DM_VIDEO_UPLOAD_BYTES;
          if (!canFallback) throw compressionError;
          toast.error(
            `${errorMessage(compressionError, "视频压缩失败")}，已按原视频发送`,
          );
          compressed = {
            blob: videoToSend.file,
            name: videoToSend.name,
            mime: originalMime!,
          };
        }
        setStage("正在上传视频…");
        const upload = await gatewayApi.uploadDmVideo(conversationId, compressed.blob, {
          name: compressed.name,
          mime: compressed.mime,
          durationMs: compressed.durationMs,
          width: compressed.width,
          height: compressed.height,
        });
        uploadedVideo = upload.video;
        content = encodeDmVideoContent(upload.video, caption || undefined);
      } else if (imageToSend) {
        setStage("正在上传图片…");
        const upload = await gatewayApi.uploadDmImage(
          conversationId,
          imageToSend.file,
          imageToSend.mime,
        );
        uploadedImage = upload.image;
        content = encodeDmImageContent(upload.image, caption || undefined);
      }
      const tempMessage: DmMessageView = {
        id: `temp:${clientMessageId}`,
        conversationId,
        senderType: "user",
        senderUserId: self.id,
        content: caption,
        ...(uploadedImage ? { image: uploadedImage } : {}),
        ...(uploadedVideo ? { video: uploadedVideo } : {}),
        clientMessageId,
        createdAt: Date.now(),
      };
      setPendingByConversation((current) => ({
        ...current,
        [conversationId]: [...(current[conversationId] ?? []), tempMessage],
      }));
      pendingAdded = true;
      setDrafts((current) => ({ ...current, [peerId]: "" }));
      if (imageToSend) {
        setPendingImages((current) => {
          const next = { ...current };
          delete next[peerId];
          return next;
        });
      }
      if (videoToSend) {
        setPendingVideos((current) => {
          const next = { ...current };
          delete next[peerId];
          return next;
        });
      }
      setStage(videoToSend ? "正在发送视频…" : "正在发送…");
      const result = await gatewayApi.sendMessage(conversationId, content, clientMessageId);
      removePending(conversationId, clientMessageId);
      if (imageToSend) releasePreviewUrl(imageToSend.previewUrl);
      if (videoToSend) releasePreviewUrl(videoToSend.previewUrl);
      if (selectedPeerRef.current === peerId) setActiveConversation(result.conversation);
      setMessages((current) =>
        current.some((message) => message.id === result.message.id)
          ? current
          : [...current, result.message],
      );
      void onConversationsChanged();
    } catch (caught) {
      if (pendingAdded) removePending(conversationId, clientMessageId);
      if (imageToSend) {
        setPendingImages((current) =>
          current[peerId] ? current : { ...current, [peerId]: imageToSend },
        );
      }
      if (videoToSend) {
        setPendingVideos((current) =>
          current[peerId] ? current : { ...current, [peerId]: videoToSend },
        );
      }
      setDrafts((current) => ({
        ...current,
        [peerId]: current[peerId] ? current[peerId] : caption,
      }));
      const message = errorMessage(caught, "消息发送失败");
      if (selectedPeerRef.current === peerId) setSendError(message);
      else toast.error(message);
    } finally {
      setStage(null);
      setSendingPeers((current) => ({ ...current, [peerId]: false }));
    }
  };

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    void send();
  };

  const onComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    if (event.key !== "Enter" || event.shiftKey) return;
    if (event.nativeEvent.isComposing) return;
    if (typeof window !== "undefined" && !window.matchMedia?.("(pointer: fine)").matches) return;
    event.preventDefault();
    void send();
  };

  const confirmBlock = async (): Promise<void> => {
    if (!blockTarget || blocking) return;
    setBlocking(true);
    try {
      await gatewayApi.blockUser(blockTarget.id);
      toast.success(`已拉黑 ${blockTarget.name}`);
      setBlockTarget(null);
      await onConversationsChanged();
    } catch (caught) {
      toast.error(errorMessage(caught, "拉黑失败"));
    } finally {
      setBlocking(false);
    }
  };

  const updateConversationPrefs = async (
    conversation: DmConversationView,
    patch: { muted?: boolean; archived?: boolean },
  ): Promise<void> => {
    if (prefBusyId) return;
    setPrefBusyId(conversation.id);
    try {
      await gatewayApi.updateConversationPrefs(conversation.id, patch);
      if (typeof patch.archived === "boolean") {
        toast.success(patch.archived ? "已归档会话" : "已取消归档");
        if (patch.archived && activeConversation?.id === conversation.id) onSelectPeer(null);
      } else if (typeof patch.muted === "boolean") {
        toast.success(patch.muted ? "已开启消息免打扰" : "已关闭消息免打扰");
      }
      await onConversationsChanged();
    } catch (caught) {
      toast.error(errorMessage(caught, "操作失败"));
    } finally {
      setPrefBusyId(null);
    }
  };

  const confirmDeleteConversation = async (): Promise<void> => {
    if (!deleteTarget || deleting) return;
    setDeleting(true);
    try {
      await gatewayApi.deleteConversation(deleteTarget.id);
      toast.success("已删除聊天");
      if (activeConversation?.id === deleteTarget.id) onSelectPeer(null);
      setDeleteTarget(null);
      await onConversationsChanged();
    } catch (caught) {
      toast.error(errorMessage(caught, "删除聊天失败"));
    } finally {
      setDeleting(false);
    }
  };

  const sortedConversations = useMemo(
    () => [...conversations].sort((a, b) => b.updatedAt - a.updatedAt),
    [conversations],
  );
  const archivedCount = useMemo(
    () => sortedConversations.filter((conversation) => conversation.archived).length,
    [sortedConversations],
  );
  const keyword = search.trim().toLowerCase();
  const filteredConversations = useMemo(() => {
    const visible = showArchived
      ? sortedConversations
      : sortedConversations.filter((conversation) => !conversation.archived);
    if (!keyword) return visible;
    return visible.filter((conversation) => {
      const peer = conversationPeer(conversation, self.id);
      if (!peer) return false;
      const friend = friendById.get(peer.id);
      const name = (friend?.remark || peer.name).toLowerCase();
      const preview = (
        conversation.lastMessage?.image
          ? `图片 ${conversation.lastMessage.content ?? ""}`
          : conversation.lastMessage?.video
            ? `视频 ${conversation.lastMessage.content ?? ""}`
            : conversation.lastMessage?.content ?? ""
      ).toLowerCase();
      return name.includes(keyword) || preview.includes(keyword) || drafts[peer.id]?.toLowerCase().includes(keyword);
    });
  }, [drafts, friendById, keyword, self.id, showArchived, sortedConversations]);

  const noSelection = !selectedPeerId && !activeConversation;

  return (
    <>
      <div
        ref={containerRef}
        style={paneStyle}
        className="flex min-h-0 flex-1 overflow-hidden max-md:flex-col"
      >
        <aside
          className={cn(
            resizablePaneClass("flex min-h-0 min-w-0 shrink-0 flex-col bg-[var(--surface-1)]"),
            selectedPeerId ? "max-md:hidden" : "",
          )}
        >
          <div className="flex shrink-0 items-center gap-2 border-b border-[var(--hairline)] px-3 py-2.5">
            <div className="relative min-w-0 flex-1">
              <Search
                size={13}
                className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-[var(--text-3)]"
              />
              <input
                value={search}
                onChange={(event) => setSearch(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    setSearch("");
                    return;
                  }
                  if (event.key === "Enter" && filteredConversations.length > 0) {
                    event.preventDefault();
                    const first = filteredConversations[0];
                    const peer = first ? conversationPeer(first, self.id) : undefined;
                    if (peer) onSelectPeer(peer.id);
                  }
                }}
                placeholder="搜索会话"
                aria-label="搜索会话"
                className="h-8 w-full rounded-lg border border-transparent bg-[var(--surface-2)] pl-8 pr-2 text-[12px] text-[var(--text-1)] placeholder:text-[var(--text-3)] transition focus:border-[var(--focus)] focus:bg-[var(--surface-1)] focus:outline-none"
              />
            </div>
            <IconButton
              label="添加好友"
              tooltip="添加好友"
              size="sm"
              variant="secondary"
              onClick={onOpenAddFriend}
            >
              <Plus size={15} />
            </IconButton>
          </div>

          <div className="thin-scroll min-h-0 flex-1 overflow-y-auto">
            {(showArchived ? sortedConversations.length : sortedConversations.length - archivedCount) ===
            0 ? (
              <div className="flex min-h-full flex-col items-center justify-center gap-2.5 px-5 py-10 text-center">
                <div className="flex h-10 w-10 items-center justify-center rounded-full bg-[var(--surface-2)] text-[var(--text-3)]">
                  <MessageCircle size={18} />
                </div>
                <div className="text-[13px] font-medium text-[var(--text-1)]">暂无会话</div>
                <p className="text-[11.5px] leading-5 text-[var(--text-3)]">
                  从通讯录选择一位好友，开始第一次私聊。
                </p>
                {onOpenFriends ? (
                  <Button variant="secondary" size="xs" onClick={onOpenFriends}>
                    去通讯录找好友
                  </Button>
                ) : null}
              </div>
            ) : filteredConversations.length === 0 ? (
              <div className="px-4 py-10 text-center text-[12px] text-[var(--text-3)]">
                没有匹配“{search.trim()}”的会话
              </div>
            ) : (
              <div className="flex flex-col">
                {filteredConversations.map((conversation) => {
                  const peer = conversationPeer(conversation, self.id);
                  if (!peer) return null;
                  const friend = friendById.get(peer.id);
                  const name = friend?.remark || peer.name;
                  const active =
                    activeConversation?.id === conversation.id || selectedPeerId === peer.id;
                  const draftText = (drafts[peer.id] ?? "").trim();
                  const lastMessage = conversation.lastMessage;
                  return (
                    <button
                      key={conversation.id}
                      type="button"
                      aria-label={`打开会话 ${name}`}
                      onClick={() => onSelectPeer(peer.id)}
                      className={cn(
                        "group relative flex w-full items-center gap-2.5 px-3 py-2.5 text-left transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus)]",
                        active
                          ? "bg-[color-mix(in_srgb,var(--accent)_8%,transparent)]"
                          : "hover:bg-[var(--surface-2)]",
                      )}
                    >
                      {active ? (
                        <span className="absolute left-0 top-1/2 h-6 w-0.5 -translate-y-1/2 rounded-r bg-[var(--accent)]" />
                      ) : null}
                      <div className="relative shrink-0">
                        <Avatar name={name} seed={peer.id} size={40} />
                        <span
                          className={cn(
                            "absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-[var(--surface-1)]",
                            friend?.online ? "bg-[var(--success)]" : "bg-[var(--surface-3)]",
                          )}
                          title={friend?.online ? "在线" : "离线"}
                        />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex items-baseline justify-between gap-2">
                          <span className="truncate text-[13px] font-medium text-[var(--text-1)]">
                            {name}
                          </span>
                          <span className="flex shrink-0 items-center gap-1 text-[10.5px] tabular-nums text-[var(--text-3)]">
                            {conversation.archived ? (
                              <Archive size={10} aria-label="已归档" />
                            ) : null}
                            {conversationTimeLabel(conversation.updatedAt)}
                          </span>
                        </div>
                        <div className="mt-0.5 flex items-center justify-between gap-2">
                          <div className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--text-3)]">
                            {draftText ? (
                              <>
                                <span className="text-[var(--danger)]">[草稿]</span> {draftText}
                              </>
                            ) : lastMessage ? (
                              <>
                                {lastMessage.image ? (
                                  <>
                                    <span className="text-[var(--text-2)]">[图片]</span>
                                    {lastMessage.content ? ` ${lastMessage.content}` : ""}
                                  </>
                                ) : lastMessage.video ? (
                                  <>
                                    <span className="text-[var(--text-2)]">[视频]</span>
                                    {lastMessage.content ? ` ${lastMessage.content}` : ""}
                                  </>
                                ) : (
                                  <>
                                    {lastMessage.senderType === "bot" ? (
                                      <span className="text-[var(--text-2)]">[AI] </span>
                                    ) : null}
                                    {lastMessage.content}
                                  </>
                                )}
                              </>
                            ) : (
                              "还没有消息"
                            )}
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            {conversation.muted ? (
                              <BellOff size={11} className="text-[var(--text-3)]" />
                            ) : null}
                            <ProgressBadge count={conversation.unread} />
                          </div>
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {archivedCount > 0 ? (
            <button
              type="button"
              onClick={() => setShowArchived((value) => !value)}
              className="flex shrink-0 items-center justify-between border-t border-[var(--hairline)] px-3 py-2 text-[11.5px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[var(--focus)]"
            >
              <span className="inline-flex items-center gap-1.5">
                <Archive size={12} />
                {showArchived ? "隐藏已归档会话" : "已归档会话"}
              </span>
              <span className="tabular-nums text-[var(--text-3)]">{archivedCount}</span>
            </button>
          ) : null}
        </aside>

        <ResizeHandle handleProps={handleProps} dragging={dragging} />

        <section
          onDragOver={(event) => {
            if (!activeConversation) return;
            if (!Array.from(event.dataTransfer.types).includes("Files")) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "copy";
            setDragActive(true);
          }}
          onDragLeave={(event) => {
            const next = event.relatedTarget as Node | null;
            if (next && event.currentTarget.contains(next)) return;
            setDragActive(false);
          }}
          onDrop={(event) => {
            setDragActive(false);
            if (!activeConversation) return;
            const files = Array.from(event.dataTransfer.files);
            const image = files.find((file) => normalizeImageMime(file));
            if (image) {
              event.preventDefault();
              attachImageFile(image);
              return;
            }
            const video = files.find((file) => normalizeVideoMime(file));
            if (video) {
              event.preventDefault();
              attachVideoFile(video);
            }
          }}
          className={cn(
            "relative flex min-h-0 min-w-0 flex-1 flex-col bg-[var(--surface-2)]",
            !selectedPeerId ? "max-md:hidden" : "",
          )}
        >
          <header className="flex h-14 shrink-0 items-center gap-2.5 border-b border-[var(--hairline)] bg-[var(--surface-1)] px-3 sm:px-4">
            {selectedPeerId ? (
              <IconButton
                label="返回会话列表"
                size="sm"
                className="md:hidden"
                onClick={() => onSelectPeer(null)}
              >
                <ArrowLeft size={16} />
              </IconButton>
            ) : null}
            {activePeer ? (
              <>
                <div className="relative shrink-0">
                  <Avatar name={peerName} seed={activePeer.id} size={32} />
                  <span
                    className={cn(
                      "absolute -bottom-0.5 -right-0.5 h-2.5 w-2.5 rounded-full border-2 border-[var(--surface-1)]",
                      activeFriend?.online ? "bg-[var(--success)]" : "bg-[var(--surface-3)]",
                    )}
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[13px] font-semibold text-[var(--text-1)]">
                    {peerName}
                  </div>
                  <div className="truncate text-[11px] text-[var(--text-3)]">
                    {activeFriend
                      ? activeFriend.online
                        ? "在线 · 纯文字私聊"
                        : "离线 · 消息会在其上线后送达"
                      : "私聊 · 消息实时同步"}
                  </div>
                </div>
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <IconButton label="更多操作" tooltip="更多操作">
                      <MoreHorizontal size={16} />
                    </IconButton>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    {activeConversation && activePeer ? (
                      <>
                        <DropdownMenuItem
                          disabled={prefBusyId !== null}
                          onSelect={() =>
                            void updateConversationPrefs(activeConversation, {
                              muted: !activeConversation.muted,
                            })
                          }
                        >
                          {activeConversation.muted ? <Bell size={13} /> : <BellOff size={13} />}
                          {activeConversation.muted ? "取消消息免打扰" : "消息免打扰"}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          disabled={prefBusyId !== null}
                          onSelect={() =>
                            void updateConversationPrefs(activeConversation, {
                              archived: !activeConversation.archived,
                            })
                          }
                        >
                          <Archive size={13} />
                          {activeConversation.archived ? "取消归档" : "归档会话"}
                        </DropdownMenuItem>
                        <DropdownMenuSeparator />
                      </>
                    ) : null}
                    {onViewProfile && activePeer ? (
                      <DropdownMenuItem onSelect={() => onViewProfile(activePeer.id)}>
                        <UserRound size={13} />
                        查看资料
                      </DropdownMenuItem>
                    ) : null}
                    {activePeer ? (
                      <DropdownMenuItem destructive onSelect={() => setBlockTarget(activePeer)}>
                        <ShieldAlert size={13} />
                        拉黑
                      </DropdownMenuItem>
                    ) : null}
                    {activeConversation ? (
                      <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          destructive
                          disabled={deleting}
                          onSelect={() => setDeleteTarget(activeConversation)}
                        >
                          <Trash2 size={13} />
                          删除聊天
                        </DropdownMenuItem>
                      </>
                    ) : null}
                  </DropdownMenuContent>
                </DropdownMenu>
              </>
            ) : (
              <div className="text-[13px] font-semibold text-[var(--text-1)]">私聊</div>
            )}
          </header>

          {noSelection ? (
            <div className="flex flex-1 items-center justify-center p-4">
              <EmptyState
                icon={<MessageCircle size={20} />}
                title="选择一个会话开始聊天"
                description="从左侧选择已有会话，或前往通讯录找一位好友发起私聊。"
                action={
                  onOpenFriends ? (
                    <Button variant="secondary" size="xs" onClick={onOpenFriends}>
                      去通讯录
                    </Button>
                  ) : undefined
                }
              />
            </div>
          ) : opening ? (
            <LoadingState label="正在打开私聊…" className="flex-1" />
          ) : openError ? (
            <div className="flex flex-1 items-center justify-center p-4">
              <ErrorState
                title="无法打开私聊"
                message={openError}
                onRetry={() => setOpenNonce((value) => value + 1)}
              />
            </div>
          ) : !activeConversation ? (
            <LoadingState label="准备私聊…" className="flex-1" />
          ) : (
            <>
              <div className="relative min-h-0 flex-1">
                <div
                  ref={scrollRef}
                  onScroll={handleScroll}
                  className="thin-scroll h-full overflow-y-auto px-3 py-3 sm:px-5"
                >
                  {messagesLoading && messages.length === 0 ? (
                    <LoadingState label="正在读取消息…" />
                  ) : messagesError ? (
                    <ErrorState
                      title="读取消息失败"
                      message={messagesError}
                      onRetry={() => setMessagesNonce((value) => value + 1)}
                    />
                  ) : displayMessages.length === 0 ? (
                    <div className="flex h-full flex-col items-center justify-center gap-2 py-10 text-center">
                      <Avatar name={peerName} seed={activePeer?.id ?? peerName} size={42} />
                      <div className="mt-1 text-[13px] font-medium text-[var(--text-1)]">
                        还没有和 {peerName} 的消息
                      </div>
                      <p className="max-w-xs text-[12px] leading-5 text-[var(--text-3)]">
                        发一条消息打个招呼吧。
                      </p>
                    </div>
                  ) : (
                    <div className="flex flex-col">
                      {displayMessages.map((message, index) => {
                        const mine = isOwnMessage(message, self.id);
                        const previous = displayMessages[index - 1];
                        const pending = message.id.startsWith("temp:");
                        const newCluster =
                          !previous ||
                          !sameSender(previous, message) ||
                          message.createdAt - previous.createdAt > 5 * 60_000 ||
                          !sameCalendarDay(previous.createdAt, message.createdAt);
                        const showTime =
                          !previous ||
                          !sameCalendarDay(previous.createdAt, message.createdAt) ||
                          message.createdAt - previous.createdAt > 5 * 60_000;
                        return (
                          <Fragment key={message.id}>
                            {showTime ? (
                              <div className="my-3 text-center">
                                <span className="rounded-full bg-[color-mix(in_srgb,var(--text-1)_6%,transparent)] px-2 py-0.5 text-[10.5px] text-[var(--text-3)]">
                                  {messageTimeLabel(message.createdAt)}
                                </span>
                              </div>
                            ) : null}
                            <div
                              className={cn(
                                "flex items-start gap-2",
                                mine ? "justify-end" : "justify-start",
                                newCluster ? "mt-3" : "mt-1",
                              )}
                            >
                              {!mine ? (
                                newCluster ? (
                                  <Avatar
                                    name={peerName}
                                    seed={activePeer?.id ?? peerName}
                                    size={28}
                                  />
                                ) : (
                                  <span className="h-7 w-7 shrink-0" />
                                )
                              ) : null}
                              <div
                                className={cn(
                                  "flex max-w-[84%] flex-col sm:max-w-[72%]",
                                  mine ? "items-end" : "items-start",
                                )}
                              >
                                {message.image ? (
                                  <DmImageMessage
                                    image={message.image}
                                    caption={message.content || undefined}
                                    mine={mine}
                                    onOpen={() =>
                                      setImagePreview({
                                        image: message.image!,
                                        caption: message.content || undefined,
                                      })
                                    }
                                  />
                                ) : message.video ? (
                                  <DmVideoMessage
                                    video={message.video}
                                    caption={message.content || undefined}
                                  />
                                ) : (
                                  <div
                                    title={formatDateTime(message.createdAt)}
                                    className={cn(
                                      "whitespace-pre-wrap break-words px-3 py-2 text-[13px] leading-5 shadow-[var(--shadow-1)]",
                                      mine
                                        ? "rounded-2xl bg-[var(--accent)] text-[var(--accent-text)]"
                                        : "rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)] text-[var(--text-1)]",
                                      newCluster && (mine ? "rounded-tr-md" : "rounded-tl-md"),
                                      pending && "opacity-75",
                                    )}
                                  >
                                    {message.senderType === "bot" ? (
                                      <div
                                        className={cn(
                                          "mb-1 flex items-center gap-1 text-[10.5px] font-semibold",
                                          mine ? "opacity-80" : "text-[var(--text-3)]",
                                        )}
                                      >
                                        <Bot size={10} />
                                        {mine ? "我的 AI 助手" : `${peerName} 的 AI 助手`}
                                      </div>
                                    ) : null}
                                    {message.content}
                                  </div>
                                )}
                                {pending ? (
                                  <div className="mt-0.5 flex items-center gap-1 px-1 text-[10px] text-[var(--text-3)]">
                                    <Spinner size={10} />
                                    {message.image
                                      ? "上传并发送中"
                                      : message.video
                                        ? "压缩并发送中"
                                        : "发送中"}
                                  </div>
                                ) : null}
                              </div>
                              {mine ? (
                                newCluster ? (
                                  <Avatar name={self.name || "我"} seed={self.id} size={28} />
                                ) : (
                                  <span className="h-7 w-7 shrink-0" />
                                )
                              ) : null}
                            </div>
                          </Fragment>
                        );
                      })}
                    </div>
                  )}
                </div>
                {hasNewMessages ? (
                  <button
                    type="button"
                    onClick={() => scrollToBottom(true)}
                    className="absolute bottom-3 left-1/2 inline-flex -translate-x-1/2 items-center gap-1 rounded-full border border-[var(--hairline)] bg-[var(--elevated)] px-3 py-1.5 text-[11.5px] font-medium text-[var(--text-1)] shadow-[var(--shadow-2)] transition hover:bg-[var(--surface-2)]"
                  >
                    <ArrowDown size={12} />
                    有新消息
                  </button>
                ) : null}
              </div>
              <form
                onSubmit={onSubmit}
                className="shrink-0 border-t border-[var(--hairline)] bg-[var(--surface-1)] px-3 pb-[max(10px,env(safe-area-inset-bottom))] pt-2.5 sm:px-4"
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/gif"
                  className="hidden"
                  onChange={onImageInputChange}
                />
                <input
                  ref={videoInputRef}
                  type="file"
                  accept="video/mp4,video/webm,video/quicktime,video/x-matroska,video/x-m4v,video/ogg"
                  className="hidden"
                  onChange={onVideoInputChange}
                />
                {sendError ? (
                  <div className="mb-2 rounded-lg bg-[color-mix(in_srgb,var(--danger)_8%,transparent)] px-2.5 py-1.5 text-[11.5px] text-[var(--danger)]">
                    {sendError}
                  </div>
                ) : null}
                {pendingImage ? (
                  <div className="mb-2 flex w-fit max-w-full items-center gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-2">
                    <img
                      src={pendingImage.previewUrl}
                      alt={pendingImage.name}
                      className="h-16 w-16 shrink-0 rounded-lg object-cover"
                    />
                    <div className="min-w-0 max-w-[220px]">
                      <div
                        className="truncate text-[12px] font-medium text-[var(--text-1)]"
                        title={pendingImage.name}
                      >
                        {pendingImage.name}
                      </div>
                      <div className="text-[10.5px] text-[var(--text-3)]">
                        {sending && sendingLabel
                          ? sendingLabel
                          : `${formatImageSize(pendingImage.size)} · 将作为图片发送`}
                      </div>
                    </div>
                    <IconButton
                      label="移除图片"
                      tooltip="移除图片"
                      size="sm"
                      disabled={sending}
                      onClick={() => removePendingImage(draftPeerId)}
                    >
                      <X size={14} />
                    </IconButton>
                  </div>
                ) : null}
                {pendingVideo ? (
                  <div className="mb-2 flex w-fit max-w-full items-center gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-2">
                    <div className="relative h-16 w-24 shrink-0 overflow-hidden rounded-lg bg-black">
                      <video
                        src={pendingVideo.previewUrl}
                        muted
                        playsInline
                        preload="metadata"
                        onLoadedMetadata={(event) => {
                          const node = event.currentTarget;
                          const durationMs =
                            Number.isFinite(node.duration) && node.duration > 0
                              ? Math.round(node.duration * 1000)
                              : undefined;
                          if (!durationMs && !node.videoWidth) return;
                          setPendingVideos((current) => {
                            const existing = current[draftPeerId];
                            if (!existing) return current;
                            return {
                              ...current,
                              [draftPeerId]: {
                                ...existing,
                                durationMs: existing.durationMs ?? durationMs,
                                width: existing.width ?? node.videoWidth,
                                height: existing.height ?? node.videoHeight,
                              },
                            };
                          });
                        }}
                        className="h-full w-full object-cover"
                      />
                      <span className="pointer-events-none absolute bottom-1 right-1 rounded bg-black/60 px-1 text-[9px] font-medium text-white">
                        {pendingVideo.durationMs
                          ? formatVideoDuration(pendingVideo.durationMs)
                          : "视频"}
                      </span>
                    </div>
                    <div className="min-w-0 max-w-[220px]">
                      <div
                        className="truncate text-[12px] font-medium text-[var(--text-1)]"
                        title={pendingVideo.name}
                      >
                        {pendingVideo.name}
                      </div>
                      <div className="truncate text-[10.5px] text-[var(--text-3)]">
                        {sending && sendingLabel
                          ? sendingLabel
                          : `${formatImageSize(pendingVideo.size)} · 发送时自动压缩`}
                      </div>
                    </div>
                    <IconButton
                      label="移除视频"
                      tooltip="移除视频"
                      size="sm"
                      disabled={sending}
                      onClick={() => removePendingVideo(draftPeerId)}
                    >
                      <X size={14} />
                    </IconButton>
                  </div>
                ) : null}
                <div className="flex items-end gap-1.5 rounded-2xl border border-[var(--hairline-strong)] bg-[var(--surface-1)] p-1.5 transition focus-within:border-[var(--focus)] focus-within:ring-2 focus-within:ring-[color-mix(in_srgb,var(--focus)_15%,transparent)]">
                  <IconButton
                    label="拍照或录像"
                    tooltip="拍照 / 录像"
                    size="sm"
                    className="mb-0.5"
                    disabled={sending}
                    onClick={() => setCameraOpen(true)}
                  >
                    <Camera size={17} />
                  </IconButton>
                  <IconButton
                    label="发送图片"
                    tooltip="发送图片（也可直接粘贴或拖入图片）"
                    size="sm"
                    className="mb-0.5"
                    disabled={sending}
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <ImagePlus size={17} />
                  </IconButton>
                  <IconButton
                    label="发送视频"
                    tooltip="发送视频（自动压缩画质）"
                    size="sm"
                    className="mb-0.5"
                    disabled={sending}
                    onClick={() => videoInputRef.current?.click()}
                  >
                    <Film size={17} />
                  </IconButton>
                  <Textarea
                    ref={textareaRef}
                    value={draft}
                    onChange={(event) => updateDraft(event.target.value)}
                    onKeyDown={onComposerKeyDown}
                    onPaste={(event) => {
                      const items = Array.from(event.clipboardData.items);
                      const imageItem = items.find(
                        (item) => item.kind === "file" && item.type.startsWith("image/"),
                      );
                      if (!imageItem) return;
                      const file = imageItem.getAsFile();
                      if (!file) return;
                      event.preventDefault();
                      attachImageFile(file);
                    }}
                    placeholder={
                      pendingImage || pendingVideo
                        ? "添加文字说明（可选）…"
                        : `给 ${peerName} 发消息…`
                    }
                    aria-label="私聊消息内容"
                    rows={1}
                    autoComplete="off"
                    className="max-h-[140px] min-h-[38px] resize-none border-0 bg-transparent px-1.5 py-1.5 text-[13px] leading-5 shadow-none focus:ring-0"
                  />
                  <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    className="mb-0.5 rounded-xl"
                    loading={sending}
                    disabled={(!draft.trim() && !pendingImage && !pendingVideo) || sending}
                  >
                    发送
                  </Button>
                </div>
                <div className="mt-1.5 hidden justify-between px-1 text-[10.5px] text-[var(--text-3)] sm:flex">
                  <span>Enter 发送 · Shift+Enter 换行 · 支持粘贴图片、拖入图片或视频</span>
                  {draft.length > 0 ? <span>{draft.length} 字</span> : null}
                </div>
              </form>
            </>
          )}
          {dragActive && selectedPeerId ? (
            <div className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center bg-[color-mix(in_srgb,var(--accent)_10%,transparent)] backdrop-blur-[1px]">
              <div className="rounded-2xl border border-[var(--accent)] bg-[var(--elevated)] px-5 py-3 text-[13px] font-medium text-[var(--text-1)] shadow-[var(--shadow-2)]">
                松开鼠标发送图片或视频
              </div>
            </div>
          ) : null}
        </section>
      </div>

      <CameraCaptureDialog
        open={cameraOpen}
        onOpenChange={setCameraOpen}
        onCapture={(file) => {
          const looksLikeVideo =
            file.type.startsWith("video/") || /\.(mp4|webm|mov|m4v|mkv)$/i.test(file.name);
          if (looksLikeVideo) attachVideoFile(file);
          else attachImageFile(file);
        }}
      />

      {imagePreview ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label={imagePreview.image.name || "图片预览"}
          className="fixed inset-0 z-[95] flex flex-col items-center justify-center bg-black/80 p-4 backdrop-blur-sm"
          onClick={() => setImagePreview(null)}
        >
          <button
            type="button"
            aria-label="关闭图片预览"
            onClick={() => setImagePreview(null)}
            className="absolute right-4 top-4 inline-flex h-9 w-9 items-center justify-center rounded-full bg-black/35 text-white transition hover:bg-black/55 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
          >
            <X size={18} />
          </button>
          <img
            src={gatewayApi.dmImageUrl(imagePreview.image.id)}
            alt={imagePreview.image.name || "图片"}
            onClick={(event) => event.stopPropagation()}
            className="max-h-[86vh] max-w-[92vw] rounded-xl object-contain shadow-2xl"
          />
          {imagePreview.caption ? (
            <div
              onClick={(event) => event.stopPropagation()}
              className="mt-3 max-w-[min(680px,90vw)] whitespace-pre-wrap break-words rounded-xl bg-black/35 px-3 py-2 text-[12.5px] leading-5 text-white/90"
            >
              {imagePreview.caption}
            </div>
          ) : null}
          <div
            onClick={(event) => event.stopPropagation()}
            className="mt-2 text-[11px] text-white/65"
          >
            {imagePreview.image.name} · {formatImageSize(imagePreview.image.size)}
          </div>
        </div>
      ) : null}

      <ConfirmDialog
        open={blockTarget !== null}
        onOpenChange={(open) => {
          if (!open && !blocking) setBlockTarget(null);
        }}
        title={`拉黑 ${blockTarget?.name ?? ""}？`}
        description="拉黑后对方无法向你发送好友请求或私聊，你可以随时在好友页的黑名单中解除。"
        confirmLabel="拉黑"
        destructive
        busy={blocking}
        onConfirm={confirmBlock}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
        title="删除聊天？"
        description="删除后该会话将从你的聊天列表中移除，不会被对方看到。"
        confirmLabel="删除聊天"
        destructive
        busy={deleting}
        onConfirm={confirmDeleteConversation}
      />
    </>
  );
}
