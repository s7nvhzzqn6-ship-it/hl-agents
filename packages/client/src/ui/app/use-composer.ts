import { useCallback, useEffect, useRef, useState } from "react";
import type { BotSummary, TurnView } from "@hl/contracts";
import { api, ApiError } from "../../core/index.ts";
import {
  INPUT_HISTORY_LIMIT,
  MAX_ATTACHMENT_BYTES,
  MAX_ATTACHMENTS,
  loadInputHistory,
  loadQuickCommands,
  loadVoiceSettings,
  newClientTurnId,
  saveInputHistory,
  saveQuickCommands,
  speechRecognitionCtor,
  type PendingAttachment,
  type PendingSend,
  type QuickCommand,
  type SpeechRecognitionLike,
} from "./helpers.ts";

export type SendMode = { steerTurnId?: string; forceNew?: boolean };

/** 输入框、附件、@ / 斜杠、语音。真正发到宿主的提交仍由 App 的回调完成。 */
export function useComposer({
  botId,
  sending,
  active,
  activeTurns,
  setError,
  setAuthRequired,
  onBindPending,
  onCommitSend,
  onCommand,
}: {
  botId: string;
  sending: boolean;
  active: TurnView | null;
  activeTurns: TurnView[];
  setError: (message: string | null) => void;
  setAuthRequired: (value: boolean) => void;
  onBindPending: (pending: PendingSend) => void;
  onCommitSend: (pending: PendingSend, mode: SendMode) => Promise<void>;
  /** 整条输入是 /name 时调用；返回 true 表示已处理，不再当消息发送 */
  onCommand?: (name: string) => Promise<boolean>;
}) {
  const [input, setInput] = useState("");
  const [inputHistory, setInputHistory] = useState<string[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [dragging, setDragging] = useState(false);
  const [mention, setMention] = useState<{ query: string; start: number } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const [quickCommands, setQuickCommands] = useState<QuickCommand[]>([]);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [voice, setVoiceState] = useState({ input: false, output: false });
  const [sendChoiceOpen, setSendChoiceOpen] = useState(false);
  const [listening, setListening] = useState(false);
  const recognitionRef = useRef<SpeechRecognitionLike | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const draftInputRef = useRef("");
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  /** 在途上传占用的附件名额，避免并发拖拽突破上限 */
  const uploadSlotsRef = useRef(0);

  useEffect(() => {
    setInputHistory(loadInputHistory(botId));
    setHistoryIndex(-1);
    draftInputRef.current = "";
  }, [botId]);

  useEffect(() => {
    setQuickCommands(loadQuickCommands());
    setVoiceState(loadVoiceSettings());
    return () => recognitionRef.current?.stop();
  }, []);

  const reloadVoice = useCallback(() => {
    setVoiceState(loadVoiceSettings());
  }, []);

  async function addFiles(files: File[]): Promise<void> {
    if (!botId) return;
    const selected = files.filter((file) => file.size > 0);
    if (selected.length === 0) return;
    const remaining = MAX_ATTACHMENTS - attachments.length - uploadSlotsRef.current;
    if (remaining <= 0) {
      setError("最多添加 " + MAX_ATTACHMENTS + " 个附件");
      return;
    }
    const batch = selected.slice(0, remaining);
    uploadSlotsRef.current += batch.length;
    try {
      for (const file of batch) {
      if (file.size > MAX_ATTACHMENT_BYTES) {
        setError(file.name + " 超过 50 MB，已跳过");
        continue;
      }
      const localId = "local-" + Math.random().toString(36).slice(2);
      const previewUrl = file.type.startsWith("image/")
        ? URL.createObjectURL(file)
        : undefined;
      setAttachments((current) => [
        ...current,
        {
          id: localId,
          name: file.name || "file",
          mime: file.type || "application/octet-stream",
          size: file.size,
          path: "",
          uploading: true,
          previewUrl,
        },
      ]);
      try {
        const uploaded = await api.upload(botId, file);
        setAttachments((current) =>
          current.map((item) =>
            item.id === localId ? { ...uploaded, previewUrl } : item,
          ),
        );
      } catch (caught) {
        setAttachments((current) => current.filter((item) => item.id !== localId));
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        if (caught instanceof ApiError && caught.status === 401) {
          setAuthRequired(true);
        } else if (caught instanceof ApiError && caught.status === 404) {
          setError("上传接口不可用：服务端可能还是旧进程，请重启 hl-web 后重试");
        } else if (caught instanceof ApiError) {
          setError(caught.message);
        } else {
          setError("上传失败：网络连接中断，请重试");
        }
      }
      }
    } finally {
      uploadSlotsRef.current -= batch.length;
    }
  }

  function removeAttachment(id: string): void {
    const target = attachments.find((item) => item.id === id);
    if (target?.previewUrl) URL.revokeObjectURL(target.previewUrl);
    setAttachments((current) => current.filter((item) => item.id !== id));
  }

  function restoreAttachments(pending: PendingSend): void {
    if (pending.attachments.length === 0) return;
    setAttachments(pending.attachments.map((item) => ({ ...item })));
  }

  function rememberInput(text: string): void {
    const trimmed = text.trim();
    if (!trimmed) return;
    setHistoryIndex(-1);
    draftInputRef.current = "";
    if (inputHistory[inputHistory.length - 1] === trimmed) return;
    const next = [...inputHistory, trimmed].slice(-INPUT_HISTORY_LIMIT);
    setInputHistory(next);
    saveInputHistory(botId, next);
  }

  /** ↑/↓ 翻阅当前 Bot 的输入历史；-1 表示未进入历史，回到草稿 */
  function recallInput(direction: -1 | 1): void {
    if (inputHistory.length === 0) return;
    if (direction === -1) {
      if (historyIndex === -1) {
        draftInputRef.current = input;
        const nextIndex = inputHistory.length - 1;
        setHistoryIndex(nextIndex);
        setInput(inputHistory[nextIndex] ?? "");
      } else if (historyIndex > 0) {
        setHistoryIndex(historyIndex - 1);
        setInput(inputHistory[historyIndex - 1] ?? "");
      }
    } else if (historyIndex === -1) {
      return;
    } else if (historyIndex < inputHistory.length - 1) {
      setHistoryIndex(historyIndex + 1);
      setInput(inputHistory[historyIndex + 1] ?? "");
    } else {
      setHistoryIndex(-1);
      setInput(draftInputRef.current);
    }
    setMention(null);
    requestAnimationFrame(() => {
      const el = inputRef.current;
      if (!el) return;
      const end = el.value.length;
      el.setSelectionRange(end, end);
    });
  }

  function onInputChange(value: string): void {
    if (historyIndex !== -1) {
      setHistoryIndex(-1);
      draftInputRef.current = "";
    }
    setInput(value);
    const el = inputRef.current;
    const cursor = el ? (el.selectionStart ?? value.length) : value.length;
    const match = /(?:^|\s)@([^\s@]*)$/.exec(value.slice(0, cursor));
    if (match) {
      setMention({
        query: match[1].toLowerCase(),
        start: match.index + match[0].length - 1 - match[1].length,
      });
      setMentionIndex(0);
      setSlashQuery(null);
      return;
    }
    setMention(null);
    const slashMatch = /(?:^|\s)\/([^\s/]*)$/.exec(value.slice(0, cursor));
    if (slashMatch) {
      setSlashQuery(slashMatch[1]!.toLowerCase());
      setSlashIndex(0);
    } else {
      setSlashQuery(null);
    }
  }

  /** @ 记号优先用 Bot 名字（无空白时）；名字带空格退回 id */
  function mentionToken(entry: BotSummary): string {
    return /\s/.test(entry.name) ? entry.id : entry.name;
  }

  function applyMention(target: BotSummary): void {
    if (!mention) return;
    const before = input.slice(0, mention.start);
    const after = input.slice(mention.start + 1 + mention.query.length);
    setInput(before + "@" + mentionToken(target) + " " + after);
    setMention(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function speak(text: string): void {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const clean = text
      .replace(/```[\s\S]*?```/g, "（代码块）")
      .replace(/\[[^\]]+\]\([^)]+\)/g, "$1")
      .slice(0, 4000);
    const utterance = new SpeechSynthesisUtterance(clean);
    utterance.lang = "zh-CN";
    window.speechSynthesis.speak(utterance);
  }

  function toggleListening(): void {
    const Ctor = speechRecognitionCtor();
    if (!Ctor) {
      setError("当前浏览器不支持语音输入");
      return;
    }
    if (recognitionRef.current) {
      recognitionRef.current.stop();
      recognitionRef.current = null;
      setListening(false);
      return;
    }
    const recognition = new Ctor();
    recognition.lang = "zh-CN";
    recognition.continuous = true;
    recognition.interimResults = false;
    recognition.onresult = (event) => {
      const transcript = Array.from(event.results)
        .map((result) => result[0]?.transcript ?? "")
        .join("");
      if (transcript) onInputChange((input ? input + " " : "") + transcript.trim());
    };
    recognition.onend = () => {
      recognitionRef.current = null;
      setListening(false);
    };
    recognition.onerror = () => {
      recognitionRef.current = null;
      setListening(false);
      setError("语音识别失败，请检查麦克风权限");
    };
    recognitionRef.current = recognition;
    setListening(true);
    recognition.start();
  }

  function applyQuickCommand(command: QuickCommand): void {
    const match = /(?:^|\s)\/([^\s/]*)$/.exec(input);
    if (!match) return;
    const before = input.slice(0, match.index);
    const after = input.slice(match.index + match[0].length);
    setInput(before + command.text + after);
    setSlashQuery(null);
    requestAnimationFrame(() => inputRef.current?.focus());
  }

  function updateQuickCommands(next: QuickCommand[]): void {
    setQuickCommands(next);
    saveQuickCommands(next);
  }

  /** 换 Bot 时丢掉草稿和本地预览，避免把上一个对话的附件发给下一个 Bot */
  function discardDraft(): void {
    for (const item of attachments) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
    setAttachments([]);
    setInput("");
    setMention(null);
  }

  async function send(mode?: SendMode): Promise<void> {
    const text = input.trim();
    const ready = attachments.filter((item) => !item.uploading && item.path);
    // 正在执行的回合会让 sending 一直为 true，此时必须允许发送新任务或插话。
    if ((!text && ready.length === 0) || !botId || (sending && !active && activeTurns.length === 0)) return;
    if (attachments.some((item) => item.uploading)) {
      setError("附件还在上传中，请稍候");
      return;
    }
    // 未知斜杠命令只提示，不再当普通消息发给模型，避免整段历史被上游审核拒掉。
    // /compact、/压缩 与 /openui 系列是有效命令：交给处理器返回 false 后，作为正常 Turn 发出，
    // 由服务端执行对应命令并把结果作为 Bot 回复写进对话。
    const command = /^\/([^\s/]{1,24})$/.exec(text);
    if (command && ready.length === 0 && onCommand) {
      const handled = await onCommand(command[1]!.toLowerCase());
      if (handled) {
        setInput("");
        setMention(null);
        setSlashQuery(null);
        return;
      }
    }
    // 有任务在跑时先问清楚：新开一个排队任务，还是追加到某个任务里。
    if (activeTurns.length > 0 && !mode) {
      setSendChoiceOpen(true);
      return;
    }
    const steerTurnId = mode?.steerTurnId;
    const forceNew = mode?.forceNew === true;
    if (steerTurnId && ready.length > 0) {
      setError("执行中暂不支持附件，请等本轮结束或先发文字");
      return;
    }
    const steering = Boolean(steerTurnId);
    const clientTurnId = newClientTurnId();
    const sent = ready.map(({ uploading: _uploading, previewUrl: _preview, ...item }) => item);
    const pending: PendingSend = {
      clientTurnId,
      input: text,
      attachments: sent,
      botId,
      steering,
      steerTurnId,
      forceNew,
    };
    onBindPending(pending);
    rememberInput(text);
    setInput("");
    setMention(null);
    setSendChoiceOpen(false);
    for (const item of attachments) {
      if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
    }
    setAttachments([]);
    await onCommitSend(pending, mode ?? {});
  }

  return {
    input,
    setInput,
    inputHistory,
    historyIndex,
    setHistoryIndex,
    attachments,
    setAttachments,
    dragging,
    setDragging,
    mention,
    setMention,
    mentionIndex,
    setMentionIndex,
    quickCommands,
    slashQuery,
    setSlashQuery,
    slashIndex,
    setSlashIndex,
    voice,
    listening,
    sendChoiceOpen,
    setSendChoiceOpen,
    activeTurns,
    inputRef,
    draftInputRef,
    fileInputRef,
    addFiles,
    removeAttachment,
    restoreAttachments,
    recallInput,
    onInputChange,
    mentionToken,
    applyMention,
    speak,
    toggleListening,
    applyQuickCommand,
    updateQuickCommands,
    discardDraft,
    reloadVoice,
    send,
  };
}

export type ComposerController = ReturnType<typeof useComposer>;
