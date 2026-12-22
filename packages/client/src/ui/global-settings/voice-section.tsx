import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_VOICE_SETTINGS,
  type VoiceCallEngine,
  type VoiceSettingsPatch,
  type VoiceSettingsView,
  type VoiceSttMode,
} from "@hl/contracts";
import { api } from "../../core/index.ts";

const FIELD_CLASS =
  "w-full rounded-lg border border-black/10 bg-white px-2.5 py-2 text-[13px] outline-none focus:border-emerald-500";
const LABEL_CLASS = "mb-1 block text-[11.5px] font-medium text-zinc-500";
const CARD_CLASS = "rounded-xl bg-black/[0.03] p-4";
const BTN_CLASS =
  "rounded-lg border border-black/10 bg-white px-3 py-1.5 text-[12px] font-medium text-zinc-700 transition hover:bg-black/[0.04] disabled:cursor-not-allowed disabled:opacity-50";
const PRIMARY_BTN_CLASS =
  "rounded-lg bg-zinc-900 px-3.5 py-1.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-50";

function defaultView(): VoiceSettingsView {
  const d = DEFAULT_VOICE_SETTINGS;
  return {
    engine: d.engine,
    language: d.language,
    vad: { ...d.vad },
    stt: { ...d.stt, hasApiKey: false, ready: false },
    tts: { ...d.tts, hasApiKey: false, ready: false },
    realtime: { ...d.realtime, hasApiKey: false, ready: false },
  };
}

function mergeView(view: VoiceSettingsView | undefined): VoiceSettingsView {
  const d = defaultView();
  if (!view) return d;
  return {
    engine: view.engine ?? d.engine,
    language: view.language ?? d.language,
    vad: { ...d.vad, ...(view.vad ?? {}) },
    stt: { ...d.stt, ...(view.stt ?? {}) },
    tts: { ...d.tts, ...(view.tts ?? {}) },
    realtime: { ...d.realtime, ...(view.realtime ?? {}) },
  };
}

function comparable(view: VoiceSettingsView): unknown {
  return {
    engine: view.engine,
    language: view.language,
    vad: view.vad,
    stt: { ...view.stt, hasApiKey: undefined, ready: undefined },
    tts: { ...view.tts, hasApiKey: undefined, ready: undefined },
    realtime: { ...view.realtime, hasApiKey: undefined, ready: undefined },
  };
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

function base64ToUint8(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function parseNumber(raw: string, fallback: number): number {
  const value = Number(raw);
  return Number.isFinite(value) ? value : fallback;
}

/**
 * 全局设置 → 语音通话：
 * 配置级联引擎（STT/TTS）与原生实时引擎（OpenAI Realtime 兼容），并测试已保存配置。
 */
export function VoiceSection({
  active,
  onChanged,
}: {
  active?: boolean;
  onChanged?: () => void;
}): React.JSX.Element {
  const [saved, setSaved] = useState<VoiceSettingsView>(() => defaultView());
  const [draft, setDraft] = useState<VoiceSettingsView>(() => defaultView());
  const [sttKey, setSttKey] = useState("");
  const [ttsKey, setTtsKey] = useState("");
  const [rtKey, setRtKey] = useState("");
  const [clearSttKey, setClearSttKey] = useState(false);
  const [clearTtsKey, setClearTtsKey] = useState(false);
  const [clearRtKey, setClearRtKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [ttsBusy, setTtsBusy] = useState(false);
  const [ttsResult, setTtsResult] = useState<string | null>(null);
  const [sttBusy, setSttBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [sttResult, setSttResult] = useState<string | null>(null);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordStreamRef = useRef<MediaStream | null>(null);
  const recordChunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<number | null>(null);
  const recordStopTimerRef = useRef<number | null>(null);
  const audioSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);

  const load = useCallback(async () => {
    try {
      const settings = await api.settings();
      const view = mergeView(settings.voice);
      setSaved(view);
      setDraft(view);
      setSttKey("");
      setTtsKey("");
      setRtKey("");
      setClearSttKey(false);
      setClearTtsKey(false);
      setClearRtKey(false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load();
  }, [active, load]);

  const stopTestAudio = useCallback((): void => {
    try {
      audioSourceRef.current?.stop();
    } catch {
      // ignore
    }
    audioSourceRef.current = null;
  }, []);

  const stopRecording = useCallback((): void => {
    if (recordTimerRef.current !== null) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    if (recordStopTimerRef.current !== null) {
      window.clearTimeout(recordStopTimerRef.current);
      recordStopTimerRef.current = null;
    }
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(() => {
    return () => {
      stopTestAudio();
      stopRecording();
      for (const track of recordStreamRef.current?.getTracks() ?? []) track.stop();
      void audioCtxRef.current?.close().catch(() => undefined);
    };
  }, [stopRecording, stopTestAudio]);

  const hasKeyDraft = Boolean(sttKey.trim() || ttsKey.trim() || rtKey.trim());
  const hasClearFlag = clearSttKey || clearTtsKey || clearRtKey;
  const dirty =
    JSON.stringify(comparable(saved)) !== JSON.stringify(comparable(draft)) ||
    hasKeyDraft ||
    hasClearFlag;

  const patchDraft = (patch: Partial<VoiceSettingsView>): void => {
    setDraft((previous) => ({ ...previous, ...patch }));
  };

  async function save(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const payload: VoiceSettingsPatch = {
        engine: draft.engine,
        language: draft.language,
        vad: draft.vad,
        stt: {
          ...draft.stt,
          ...(sttKey.trim()
            ? { apiKey: sttKey.trim() }
            : clearSttKey
              ? { clearApiKey: true }
              : {}),
        },
        tts: {
          ...draft.tts,
          ...(ttsKey.trim()
            ? { apiKey: ttsKey.trim() }
            : clearTtsKey
              ? { clearApiKey: true }
              : {}),
        },
        realtime: {
          ...draft.realtime,
          ...(rtKey.trim()
            ? { apiKey: rtKey.trim() }
            : clearRtKey
              ? { clearApiKey: true }
              : {}),
        },
      };
      delete (payload.stt as Record<string, unknown>).hasApiKey;
      delete (payload.stt as Record<string, unknown>).ready;
      delete (payload.tts as Record<string, unknown>).hasApiKey;
      delete (payload.tts as Record<string, unknown>).ready;
      delete (payload.realtime as Record<string, unknown>).hasApiKey;
      delete (payload.realtime as Record<string, unknown>).ready;
      const next = await api.updateSettings({ voice: payload });
      const view = mergeView(next.voice);
      setSaved(view);
      setDraft(view);
      setSttKey("");
      setTtsKey("");
      setRtKey("");
      setClearSttKey(false);
      setClearTtsKey(false);
      setClearRtKey(false);
      setNotice("语音通话设置已保存，新发起的通话将使用最新配置。");
      onChanged?.();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function testTts(): Promise<void> {
    if (ttsBusy || dirty) return;
    setTtsBusy(true);
    setError(null);
    setTtsResult(null);
    stopTestAudio();
    try {
      const result = await api.testVoiceTts({ text: "你好，这是一段语音合成测试。" });
      const bytes = base64ToUint8(result.audioBase64);
      const ctx = audioCtxRef.current ?? new AudioContext();
      audioCtxRef.current = ctx;
      await ctx.resume().catch(() => undefined);
      let buffer: AudioBuffer;
      if (result.format === "pcm" || result.mime.toLowerCase().includes("pcm")) {
        const samples = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
        const rate = result.sampleRate ?? draft.tts.sampleRate ?? 24000;
        buffer = ctx.createBuffer(1, Math.max(1, samples.length), rate);
        const channel = buffer.getChannelData(0);
        for (let i = 0; i < samples.length; i += 1) channel[i] = samples[i]! / 32768;
      } else {
        const copy = new Uint8Array(bytes).buffer;
        buffer = await ctx.decodeAudioData(copy);
      }
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      audioSourceRef.current = source;
      source.onended = () => {
        if (audioSourceRef.current === source) audioSourceRef.current = null;
      };
      source.start();
      const modeLabel =
        result.mode === "sse"
          ? "流式 SSE（speech.audio.delta）"
          : result.mode === "audio-stream"
            ? "分块音频流"
            : "整段返回";
      setTtsResult(`试听已播放（上游模式：${modeLabel}）`);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setTtsBusy(false);
    }
  }

  async function startSttTest(): Promise<void> {
    if (sttBusy || dirty) return;
    setError(null);
    setSttResult(null);
    if (
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined" ||
      !window.isSecureContext
    ) {
      setError("当前环境无法录音：需要 localhost 或 HTTPS 安全上下文，并使用支持 MediaRecorder 的浏览器。");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recordStreamRef.current = stream;
      const mime = MediaRecorder.isTypeSupported("audio/webm") ? "audio/webm" : "";
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      recorderRef.current = recorder;
      recordChunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) recordChunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        for (const track of stream.getTracks()) track.stop();
        recordStreamRef.current = null;
        recorderRef.current = null;
        setRecording(false);
        const blob = new Blob(recordChunksRef.current, {
          type: recorder.mimeType || "audio/webm",
        });
        recordChunksRef.current = [];
        if (blob.size === 0) {
          setError("没有录到音频，请检查麦克风权限后重试。");
          return;
        }
        setSttBusy(true);
        void blob
          .arrayBuffer()
          .then(async (buffer) => {
            const audioBase64 = uint8ToBase64(new Uint8Array(buffer));
            const result = await api.testVoiceStt({
              audioBase64,
              mime: blob.type || "audio/webm",
              filename: blob.type.includes("wav") ? "test.wav" : "test.webm",
            });
            setSttResult(result.text || "（未识别到文本）");
          })
          .catch((caught) => {
            setError(caught instanceof Error ? caught.message : String(caught));
          })
          .finally(() => setSttBusy(false));
      };
      recorder.start();
      setRecording(true);
      setRecordingSeconds(0);
      recordTimerRef.current = window.setInterval(() => {
        setRecordingSeconds((value) => value + 1);
      }, 1000);
      recordStopTimerRef.current = window.setTimeout(() => {
        stopRecording();
      }, 8000);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  const statusBadge = (ready: boolean, hasKey: boolean): React.JSX.Element => (
    <span
      className={
        "rounded-full px-2 py-0.5 text-[11px] font-medium " +
        (ready
          ? "bg-emerald-500/10 text-emerald-700"
          : "bg-amber-500/10 text-amber-700")
      }
    >
      {ready ? "已就绪" : hasKey ? "待补全" : "未配置"}
    </span>
  );

  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6">
      <div className="mx-auto max-w-3xl space-y-4 pb-8">
        <div>
          <h2 className="text-[15px] font-semibold text-zinc-900">语音通话</h2>
          <p className="mt-1 text-[12px] leading-5 text-zinc-500">
            配置电话式全双工语音通话使用的语音服务。密钥只保存在 Host 的 settings.json，
            不会回传浏览器；通话音频不落盘、不写录音历史，仅转写文字进入会话。
          </p>
        </div>

        {error ? (
          <div className="rounded-xl border border-rose-200 bg-rose-50 px-3 py-2 text-[12.5px] text-rose-700">
            {error}
          </div>
        ) : null}
        {notice ? (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2 text-[12.5px] text-emerald-700">
            {notice}
          </div>
        ) : null}

        <section className={CARD_CLASS}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="text-[12.5px] font-medium text-zinc-800">默认引擎</div>
              <p className="mt-0.5 text-[11.5px] leading-5 text-zinc-500">
                级联引擎兼容任意文本模型与远端 Bot；原生实时引擎延迟更低，按音频 token 计费更高。
              </p>
            </div>
            <div className="flex gap-1 rounded-lg bg-black/[0.04] p-1">
              {(
                [
                  ["cascade", "级联引擎"],
                  ["realtime", "原生实时"],
                ] as Array<[VoiceCallEngine, string]>
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => patchDraft({ engine: value })}
                  className={
                    "rounded-md px-3 py-1.5 text-[12px] font-medium transition " +
                    (draft.engine === value
                      ? "bg-white text-zinc-900 shadow-sm"
                      : "text-zinc-500 hover:text-zinc-800")
                  }
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div>
              <label className={LABEL_CLASS}>语音语言（BCP-47，可留空自动识别）</label>
              <input
                value={draft.language}
                onChange={(event) => patchDraft({ language: event.target.value })}
                placeholder="zh"
                className={FIELD_CLASS}
              />
            </div>
          </div>
        </section>

        <section className={CARD_CLASS}>
          <div className="flex items-center justify-between gap-2">
            <div className="text-[12.5px] font-medium text-zinc-800">VAD 与打断</div>
            <span className="text-[11px] text-zinc-500">端侧检测，适用于两种引擎</span>
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            <div>
              <label className={LABEL_CLASS}>
                灵敏度：{Math.round(draft.vad.sensitivity * 100)}%
              </label>
              <input
                type="range"
                min={0}
                max={1}
                step={0.05}
                value={draft.vad.sensitivity}
                onChange={(event) =>
                  patchDraft({
                    vad: { ...draft.vad, sensitivity: parseNumber(event.target.value, 0.5) },
                  })
                }
                className="w-full accent-emerald-600"
              />
            </div>
            <div>
              <label className={LABEL_CLASS}>静音端点（ms）</label>
              <input
                type="number"
                min={200}
                max={3000}
                step={50}
                value={draft.vad.silenceMs}
                onChange={(event) =>
                  patchDraft({
                    vad: { ...draft.vad, silenceMs: parseNumber(event.target.value, 700) },
                  })
                }
                className={FIELD_CLASS}
              />
            </div>
            <div>
              <label className={LABEL_CLASS}>最短语音（ms）</label>
              <input
                type="number"
                min={80}
                max={1500}
                step={20}
                value={draft.vad.minSpeechMs}
                onChange={(event) =>
                  patchDraft({
                    vad: { ...draft.vad, minSpeechMs: parseNumber(event.target.value, 260) },
                  })
                }
                className={FIELD_CLASS}
              />
            </div>
          </div>
          <p className="mt-2 text-[11.5px] leading-5 text-zinc-500">
            灵敏度越高越容易检测到说话；达到最短语音时长后会在 Bot 播报/思考时触发打断。
          </p>
        </section>

        <section className={CARD_CLASS}>
          <div className="flex items-center justify-between gap-2">
            <div className="text-[12.5px] font-medium text-zinc-800">级联引擎 · 语音识别（STT）</div>
            {statusBadge(saved.stt.ready, saved.stt.hasApiKey)}
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div>
              <label className={LABEL_CLASS}>识别模式</label>
              <select
                value={draft.stt.mode}
                onChange={(event) =>
                  patchDraft({
                    stt: { ...draft.stt, mode: event.target.value as VoiceSttMode },
                  })
                }
                className={FIELD_CLASS}
              >
                <option value="batch">整段转写（/audio/transcriptions）</option>
                <option value="realtime">实时流式（Realtime 转写会话）</option>
              </select>
            </div>
            <div>
              <label className={LABEL_CLASS}>Base URL</label>
              <input
                value={draft.stt.baseUrl}
                onChange={(event) =>
                  patchDraft({ stt: { ...draft.stt, baseUrl: event.target.value } })
                }
                placeholder="https://api.openai.com/v1"
                className={FIELD_CLASS}
              />
            </div>
            <div>
              <label className={LABEL_CLASS}>模型</label>
              <input
                value={draft.stt.model}
                onChange={(event) =>
                  patchDraft({ stt: { ...draft.stt, model: event.target.value } })
                }
                placeholder="whisper-1"
                className={FIELD_CLASS}
              />
            </div>
            <div>
              <label className={LABEL_CLASS}>
                API Key（{saved.stt.hasApiKey ? "已保存，留空保留" : "未设置"}）
              </label>
              <input
                type="password"
                value={sttKey}
                onChange={(event) => {
                  setSttKey(event.target.value);
                  if (event.target.value) setClearSttKey(false);
                }}
                placeholder={saved.stt.hasApiKey ? "••••••••（留空保持不变）" : "sk-..."}
                className={FIELD_CLASS}
                autoComplete="off"
              />
              {saved.stt.hasApiKey ? (
                <label className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-zinc-500">
                  <input
                    type="checkbox"
                    checked={clearSttKey}
                    onChange={(event) => {
                      setClearSttKey(event.target.checked);
                      if (event.target.checked) setSttKey("");
                    }}
                    className="accent-rose-600"
                  />
                  保存时清除已保存的 Key
                </label>
              ) : null}
            </div>
            <div>
              <label className={LABEL_CLASS}>语言（可选，覆盖全局）</label>
              <input
                value={draft.stt.language ?? ""}
                onChange={(event) =>
                  patchDraft({ stt: { ...draft.stt, language: event.target.value } })
                }
                placeholder="zh"
                className={FIELD_CLASS}
              />
            </div>
            <div>
              <label className={LABEL_CLASS}>端点路径（高级，可选）</label>
              <input
                value={draft.stt.path ?? ""}
                onChange={(event) =>
                  patchDraft({ stt: { ...draft.stt, path: event.target.value } })
                }
                placeholder="/audio/transcriptions"
                className={FIELD_CLASS}
              />
            </div>
            <div className="sm:col-span-2">
              <label className={LABEL_CLASS}>
                Realtime 转写 WS 地址（高级，仅 realtime 模式使用；留空则按 Base URL 推导）
              </label>
              <input
                value={draft.stt.wsUrl ?? ""}
                onChange={(event) =>
                  patchDraft({ stt: { ...draft.stt, wsUrl: event.target.value } })
                }
                placeholder="wss://api.openai.com/v1/realtime?intent=transcription"
                className={FIELD_CLASS}
              />
            </div>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => (recording ? stopRecording() : void startSttTest())}
              disabled={!saved.stt.ready || dirty || sttBusy}
              className={BTN_CLASS}
              title={dirty ? "请先保存设置" : undefined}
            >
              {recording
                ? `停止并识别（${recordingSeconds}s）`
                : sttBusy
                  ? "正在转写…"
                  : "试录转写"}
            </button>
            {sttResult ? (
              <span className="text-[12px] text-zinc-600">识别结果：{sttResult}</span>
            ) : null}
            {dirty ? <span className="text-[11.5px] text-zinc-400">保存后可测试</span> : null}
          </div>
        </section>

        <section className={CARD_CLASS}>
          <div className="flex items-center justify-between gap-2">
            <div className="text-[12.5px] font-medium text-zinc-800">级联引擎 · 语音合成（TTS）</div>
            {statusBadge(saved.tts.ready, saved.tts.hasApiKey)}
          </div>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div>
              <label className={LABEL_CLASS}>Base URL</label>
              <input
                value={draft.tts.baseUrl}
                onChange={(event) =>
                  patchDraft({ tts: { ...draft.tts, baseUrl: event.target.value } })
                }
                placeholder="https://api.openai.com/v1"
                className={FIELD_CLASS}
              />
            </div>
            <div>
              <label className={LABEL_CLASS}>模型</label>
              <input
                value={draft.tts.model}
                onChange={(event) =>
                  patchDraft({ tts: { ...draft.tts, model: event.target.value } })
                }
                placeholder="tts-1"
                className={FIELD_CLASS}
              />
            </div>
            <div>
              <label className={LABEL_CLASS}>
                API Key（{saved.tts.hasApiKey ? "已保存，留空保留" : "未设置"}）
              </label>
              <input
                type="password"
                value={ttsKey}
                onChange={(event) => {
                  setTtsKey(event.target.value);
                  if (event.target.value) setClearTtsKey(false);
                }}
                placeholder={saved.tts.hasApiKey ? "••••••••（留空保持不变）" : "sk-..."}
                className={FIELD_CLASS}
                autoComplete="off"
              />
              {saved.tts.hasApiKey ? (
                <label className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-zinc-500">
                  <input
                    type="checkbox"
                    checked={clearTtsKey}
                    onChange={(event) => {
                      setClearTtsKey(event.target.checked);
                      if (event.target.checked) setTtsKey("");
                    }}
                    className="accent-rose-600"
                  />
                  保存时清除已保存的 Key
                </label>
              ) : null}
            </div>
            <div>
              <label className={LABEL_CLASS}>音色</label>
              <input
                value={draft.tts.voice}
                onChange={(event) =>
                  patchDraft({ tts: { ...draft.tts, voice: event.target.value } })
                }
                placeholder="alloy"
                className={FIELD_CLASS}
              />
            </div>
            <div>
              <label className={LABEL_CLASS}>语速（0.25 – 4.0）</label>
              <input
                type="number"
                min={0.25}
                max={4}
                step={0.05}
                value={draft.tts.speed}
                onChange={(event) =>
                  patchDraft({ tts: { ...draft.tts, speed: parseNumber(event.target.value, 1) } })
                }
                className={FIELD_CLASS}
              />
            </div>
            <div>
              <label className={LABEL_CLASS}>音频格式</label>
              <select
                value={draft.tts.format}
                onChange={(event) =>
                  patchDraft({
                    tts: { ...draft.tts, format: event.target.value as typeof draft.tts.format },
                  })
                }
                className={FIELD_CLASS}
              >
                <option value="pcm">pcm（PCM16 流式直通，推荐）</option>
                <option value="mp3">mp3</option>
                <option value="wav">wav</option>
                <option value="opus">opus</option>
              </select>
            </div>
            <div>
              <label className={LABEL_CLASS}>PCM 采样率（可选）</label>
              <input
                type="number"
                min={8000}
                max={48000}
                step={1000}
                value={draft.tts.sampleRate ?? 24000}
                onChange={(event) =>
                  patchDraft({
                    tts: { ...draft.tts, sampleRate: parseNumber(event.target.value, 24000) },
                  })
                }
                className={FIELD_CLASS}
              />
            </div>
            <div>
              <label className={LABEL_CLASS}>端点路径（高级，可选）</label>
              <input
                value={draft.tts.path ?? ""}
                onChange={(event) =>
                  patchDraft({ tts: { ...draft.tts, path: event.target.value } })
                }
                placeholder="/audio/speech"
                className={FIELD_CLASS}
              />
            </div>
          </div>
          <label className="mt-3 flex items-start gap-2 text-[12px] text-zinc-600">
            <input
              type="checkbox"
              checked={draft.tts.stream}
              onChange={(event) =>
                patchDraft({ tts: { ...draft.tts, stream: event.target.checked } })
              }
              className="mt-0.5 accent-emerald-600"
            />
            <span>
              流式输出（优先）：自动探测 SSE（speech.audio.delta）→ 分块音频流 → 整句回退；
              未启用或不支持时退化为短句流水线并发合成，首句返回即播放。
            </span>
          </label>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void testTts()}
              disabled={!saved.tts.ready || dirty || ttsBusy}
              className={BTN_CLASS}
              title={dirty ? "请先保存设置" : undefined}
            >
              {ttsBusy ? "正在合成…" : "试听"}
            </button>
            {ttsResult ? <span className="text-[12px] text-zinc-600">{ttsResult}</span> : null}
            {dirty ? <span className="text-[11.5px] text-zinc-400">保存后可测试</span> : null}
          </div>
        </section>

        <section className={CARD_CLASS}>
          <div className="flex items-center justify-between gap-2">
            <div className="text-[12.5px] font-medium text-zinc-800">原生实时引擎（OpenAI Realtime 兼容）</div>
            {statusBadge(saved.realtime.ready, saved.realtime.hasApiKey)}
          </div>
          <p className="mt-1 text-[11.5px] leading-5 text-zinc-500">
            兼容 OpenAI Realtime、DashScope compatible-mode、vLLM-Omni 等端点；音频 token 计费高于文本。
          </p>
          <div className="mt-3 grid gap-3 sm:grid-cols-2">
            <div>
              <label className={LABEL_CLASS}>协议</label>
              <select value={draft.realtime.protocol} disabled className={FIELD_CLASS}>
                <option value="openai-realtime">OpenAI Realtime 兼容</option>
              </select>
            </div>
            <div>
              <label className={LABEL_CLASS}>Base URL</label>
              <input
                value={draft.realtime.baseUrl}
                onChange={(event) =>
                  patchDraft({ realtime: { ...draft.realtime, baseUrl: event.target.value } })
                }
                placeholder="https://api.openai.com/v1"
                className={FIELD_CLASS}
              />
            </div>
            <div>
              <label className={LABEL_CLASS}>模型</label>
              <input
                value={draft.realtime.model}
                onChange={(event) =>
                  patchDraft({ realtime: { ...draft.realtime, model: event.target.value } })
                }
                placeholder="gpt-4o-realtime-preview"
                className={FIELD_CLASS}
              />
            </div>
            <div>
              <label className={LABEL_CLASS}>
                API Key（{saved.realtime.hasApiKey ? "已保存，留空保留" : "未设置"}）
              </label>
              <input
                type="password"
                value={rtKey}
                onChange={(event) => {
                  setRtKey(event.target.value);
                  if (event.target.value) setClearRtKey(false);
                }}
                placeholder={saved.realtime.hasApiKey ? "••••••••（留空保持不变）" : "sk-..."}
                className={FIELD_CLASS}
                autoComplete="off"
              />
              {saved.realtime.hasApiKey ? (
                <label className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-zinc-500">
                  <input
                    type="checkbox"
                    checked={clearRtKey}
                    onChange={(event) => {
                      setClearRtKey(event.target.checked);
                      if (event.target.checked) setRtKey("");
                    }}
                    className="accent-rose-600"
                  />
                  保存时清除已保存的 Key
                </label>
              ) : null}
            </div>
            <div>
              <label className={LABEL_CLASS}>音色</label>
              <input
                value={draft.realtime.voice}
                onChange={(event) =>
                  patchDraft({ realtime: { ...draft.realtime, voice: event.target.value } })
                }
                placeholder="alloy"
                className={FIELD_CLASS}
              />
            </div>
            <div>
              <label className={LABEL_CLASS}>服务端 VAD</label>
              <select
                value={draft.realtime.turnDetection}
                onChange={(event) =>
                  patchDraft({
                    realtime: {
                      ...draft.realtime,
                      turnDetection: event.target.value as typeof draft.realtime.turnDetection,
                    },
                  })
                }
                className={FIELD_CLASS}
              >
                <option value="server_vad">server_vad</option>
                <option value="semantic_vad">semantic_vad</option>
              </select>
            </div>
            <div>
              <label className={LABEL_CLASS}>静音端点时长（ms）</label>
              <input
                type="number"
                min={150}
                max={3000}
                step={50}
                value={draft.realtime.silenceDurationMs}
                onChange={(event) =>
                  patchDraft({
                    realtime: {
                      ...draft.realtime,
                      silenceDurationMs: parseNumber(event.target.value, 500),
                    },
                  })
                }
                className={FIELD_CLASS}
              />
            </div>
            <div>
              <label className={LABEL_CLASS}>输入采样率（Hz）</label>
              <input
                type="number"
                min={8000}
                max={48000}
                step={1000}
                value={draft.realtime.inputSampleRate}
                onChange={(event) =>
                  patchDraft({
                    realtime: {
                      ...draft.realtime,
                      inputSampleRate: parseNumber(event.target.value, 24000),
                    },
                  })
                }
                className={FIELD_CLASS}
              />
            </div>
            <div>
              <label className={LABEL_CLASS}>输出采样率（Hz）</label>
              <input
                type="number"
                min={8000}
                max={48000}
                step={1000}
                value={draft.realtime.outputSampleRate}
                onChange={(event) =>
                  patchDraft({
                    realtime: {
                      ...draft.realtime,
                      outputSampleRate: parseNumber(event.target.value, 24000),
                    },
                  })
                }
                className={FIELD_CLASS}
              />
            </div>
            <div className="sm:col-span-2">
              <label className={LABEL_CLASS}>
                WebSocket 端点路径（高级，可选，如 /realtime 或完整 wss:// 地址）
              </label>
              <input
                value={draft.realtime.wsPath ?? ""}
                onChange={(event) =>
                  patchDraft({ realtime: { ...draft.realtime, wsPath: event.target.value } })
                }
                placeholder="/realtime"
                className={FIELD_CLASS}
              />
            </div>
          </div>
          <label className="mt-3 flex items-start gap-2 text-[12px] text-zinc-600">
            <input
              type="checkbox"
              checked={draft.realtime.delegateEnabled}
              onChange={(event) =>
                patchDraft({
                  realtime: { ...draft.realtime, delegateEnabled: event.target.checked },
                })
              }
              className="mt-0.5 accent-emerald-600"
            />
            <span>
              启用 <code>delegate_to_bot</code>：需要工作区/文件/复杂任务时由实时模型调用工具，
              交给后台 Bot 静默回合执行并实时回传进度，完成后由语音播报结果。
            </span>
          </label>
        </section>

        <div className="rounded-xl border border-amber-200/70 bg-amber-50/70 px-4 py-3 text-[11.5px] leading-5 text-amber-800">
          <p>· 实时语音模型按音频 token 计费，通常显著高于纯文本对话；级联引擎费用取决于 STT/TTS 与文本模型。</p>
          <p>· 通话音频不落盘、不写入日志或录音历史；只有转写文本进入会话历史。</p>
          <p>· 麦克风与 AudioWorklet 需要安全上下文：本机 localhost 或 HTTPS；局域网 HTTP 访问需通过 HTTPS 反向代理或隧道。</p>
          <p>· 如使用远端 Bot 节点，请确认节点已更新到当前版本；旧节点需重新部署后再发起通话。</p>
        </div>

        <div className="flex items-center gap-2">
          <button type="button" onClick={() => void save()} disabled={busy || !dirty} className={PRIMARY_BTN_CLASS}>
            {busy ? "正在保存…" : "保存语音设置"}
          </button>
          <button
            type="button"
            onClick={() => void load()}
            disabled={busy}
            className={BTN_CLASS}
          >
            重置更改
          </button>
          {dirty ? <span className="text-[11.5px] text-zinc-400">有未保存的修改</span> : null}
        </div>
      </div>
    </div>
  );
}
