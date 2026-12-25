import { useCallback, useEffect, useRef, useState } from "react";
import {
  DEFAULT_VOICE_SETTINGS,
  type VoiceCallEngine,
  type VoiceSettingsPatch,
  type VoiceSettingsView,
  type VoiceSttMode,
} from "@hl/contracts";
import { api } from "../../core/index.ts";
import {
  BTN_CLASS,
  CARD_CLASS,
  FormField,
  Notice,
  OUTLINE_BTN_CLASS,
  SelectInput,
  TextInput,
} from "../app/ui/controls.tsx";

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
  const strip = <T extends { hasApiKey?: boolean; ready?: boolean }>(part: T): Omit<T, "hasApiKey" | "ready"> => {
    const { hasApiKey: _hasApiKey, ready: _ready, ...rest } = part;
    return rest;
  };
  return {
    engine: view.engine,
    language: view.language,
    vad: view.vad,
    stt: strip(view.stt),
    tts: strip(view.tts),
    realtime: strip(view.realtime),
  };
}

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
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

function ApiKeyField({
  label,
  value,
  onChange,
  hasSaved,
  clear,
  onClear,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  hasSaved: boolean;
  clear: boolean;
  onClear: (value: boolean) => void;
}) {
  return (
    <FormField label={`${label}（${hasSaved ? "已保存，留空保留" : "未设置"}）`}>
      <TextInput type="password" value={value} onChange={(next) => { onChange(next); if (next) onClear(false); }} placeholder={hasSaved ? "••••••••（留空保持不变）" : "sk-..."} autoComplete="off" />
      {hasSaved ? (
        <label className="mt-1.5 flex items-center gap-1.5 text-[11.5px] text-zinc-500">
          <input type="checkbox" checked={clear} onChange={(event) => { onClear(event.target.checked); if (event.target.checked) onChange(""); }} className="accent-rose-600" />
          保存时清除已保存的 Key
        </label>
      ) : null}
    </FormField>
  );
}

function CheckLine({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <label className="mt-3 flex items-start gap-2 text-[12px] text-zinc-600">
      <input type="checkbox" checked={checked} onChange={(event) => onChange(event.target.checked)} className="mt-0.5 accent-emerald-600" />
      <span>{children}</span>
    </label>
  );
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
      const keyPatch = (trimmed: string, clear: boolean): { apiKey?: string; clearApiKey?: true } =>
        trimmed ? { apiKey: trimmed } : clear ? { clearApiKey: true } : {};
      const clean = <T extends Record<string, unknown>>(part: T): T => {
        const copy = { ...part };
        delete copy.hasApiKey;
        delete copy.ready;
        return copy;
      };
      const payload: VoiceSettingsPatch = {
        engine: draft.engine,
        language: draft.language,
        vad: draft.vad,
        stt: clean({ ...draft.stt, ...keyPatch(sttKey.trim(), clearSttKey) }),
        tts: clean({ ...draft.tts, ...keyPatch(ttsKey.trim(), clearTtsKey) }),
        realtime: clean({ ...draft.realtime, ...keyPatch(rtKey.trim(), clearRtKey) }),
      };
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
        buffer = await ctx.decodeAudioData(new Uint8Array(bytes).buffer);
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
        result.mode === "sse" ? "流式 SSE（speech.audio.delta）" : result.mode === "audio-stream" ? "分块音频流" : "整段返回";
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
    if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined" || !window.isSecureContext) {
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
        const blob = new Blob(recordChunksRef.current, { type: recorder.mimeType || "audio/webm" });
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
          .catch((caught) => setError(caught instanceof Error ? caught.message : String(caught)))
          .finally(() => setSttBusy(false));
      };
      recorder.start();
      setRecording(true);
      setRecordingSeconds(0);
      recordTimerRef.current = window.setInterval(() => setRecordingSeconds((value) => value + 1), 1000);
      recordStopTimerRef.current = window.setTimeout(() => stopRecording(), 8000);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }

  const statusBadge = (ready: boolean, hasKey: boolean): React.JSX.Element => (
    <span
      className={
        "rounded-full px-2 py-0.5 text-[11px] font-medium " +
        (ready ? "bg-emerald-500/10 text-emerald-700" : "bg-amber-500/10 text-amber-700")
      }
    >
      {ready ? "已就绪" : hasKey ? "待补全" : "未配置"}
    </span>
  );

  const stt = draft.stt;
  const tts = draft.tts;
  const rt = draft.realtime;
  const updateStt = (patch: Partial<typeof stt>): void => patchDraft({ stt: { ...stt, ...patch } });
  const updateTts = (patch: Partial<typeof tts>): void => patchDraft({ tts: { ...tts, ...patch } });
  const updateRt = (patch: Partial<typeof rt>): void => patchDraft({ realtime: { ...rt, ...patch } });

  return (
    <div className="space-y-4">
      <Notice message={error} />
      <Notice tone="success" message={notice} />

      <section className={CARD_CLASS}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <div className="text-[12.5px] font-medium text-zinc-800">默认引擎</div>
            <p className="mt-0.5 text-[11.5px] leading-5 text-zinc-500">
              级联引擎兼容任意文本模型与远端 Bot；原生实时引擎延迟更低，按音频 token 计费更高。
            </p>
          </div>
          <div className="flex gap-1 rounded-lg bg-black/[0.04] p-1">
            {([["cascade", "级联引擎"], ["realtime", "原生实时"]] as Array<[VoiceCallEngine, string]>).map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => patchDraft({ engine: value })}
                className={
                  "rounded-md px-3 py-1.5 text-[12px] font-medium transition " +
                  (draft.engine === value ? "bg-white text-zinc-900 shadow-sm" : "text-zinc-500 hover:text-zinc-800")
                }
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <FormField label="语音语言（BCP-47，可留空自动识别）">
            <TextInput value={draft.language} onChange={(value) => patchDraft({ language: value })} placeholder="zh" />
          </FormField>
        </div>
      </section>

      <section className={CARD_CLASS}>
        <div className="flex items-center justify-between gap-2">
          <div className="text-[12.5px] font-medium text-zinc-800">VAD 与打断</div>
          <span className="text-[11px] text-zinc-500">端侧检测，适用于两种引擎</span>
        </div>
        <div className="mt-3 grid gap-3 sm:grid-cols-3">
          <FormField label={`灵敏度：${Math.round(draft.vad.sensitivity * 100)}%`}>
            <TextInput
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={draft.vad.sensitivity}
              onChange={(value) => patchDraft({ vad: { ...draft.vad, sensitivity: parseNumber(value, 0.5) } })}
              className="w-full accent-emerald-600"
            />
          </FormField>
          <FormField label="静音端点（ms）">
            <TextInput type="number" min={200} max={3000} step={50} value={draft.vad.silenceMs} onChange={(value) => patchDraft({ vad: { ...draft.vad, silenceMs: parseNumber(value, 700) } })} />
          </FormField>
          <FormField label="最短语音（ms）">
            <TextInput type="number" min={80} max={1500} step={20} value={draft.vad.minSpeechMs} onChange={(value) => patchDraft({ vad: { ...draft.vad, minSpeechMs: parseNumber(value, 260) } })} />
          </FormField>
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
          <FormField label="识别模式">
            <SelectInput
              value={stt.mode}
              onChange={(value) => updateStt({ mode: value as VoiceSttMode })}
              options={[
                { value: "batch", label: "整段转写（/audio/transcriptions）" },
                { value: "realtime", label: "实时流式（Realtime 转写会话）" },
              ]}
            />
          </FormField>
          <FormField label="Base URL">
            <TextInput value={stt.baseUrl} onChange={(value) => updateStt({ baseUrl: value })} placeholder="https://api.openai.com/v1" />
          </FormField>
          <FormField label="模型">
            <TextInput value={stt.model} onChange={(value) => updateStt({ model: value })} placeholder="whisper-1" />
          </FormField>
          <ApiKeyField label="API Key" value={sttKey} onChange={setSttKey} hasSaved={saved.stt.hasApiKey} clear={clearSttKey} onClear={setClearSttKey} />
          <FormField label="语言（可选，覆盖全局）">
            <TextInput value={stt.language ?? ""} onChange={(value) => updateStt({ language: value })} placeholder="zh" />
          </FormField>
          <FormField label="端点路径（高级，可选）">
            <TextInput value={stt.path ?? ""} onChange={(value) => updateStt({ path: value })} placeholder="/audio/transcriptions" />
          </FormField>
          <div className="sm:col-span-2">
            <FormField label="Realtime 转写 WS 地址（高级，仅 realtime 模式使用；留空则按 Base URL 推导）">
              <TextInput
                value={stt.wsUrl ?? ""}
                onChange={(value) => updateStt({ wsUrl: value })}
                placeholder="wss://api.openai.com/v1/realtime?intent=transcription"
              />
            </FormField>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => (recording ? stopRecording() : void startSttTest())}
            disabled={!saved.stt.ready || dirty || sttBusy}
            className={OUTLINE_BTN_CLASS}
            title={dirty ? "请先保存设置" : undefined}
          >
            {recording ? `停止并识别（${recordingSeconds}s）` : sttBusy ? "正在转写…" : "试录转写"}
          </button>
          {sttResult ? <span className="text-[12px] text-zinc-600">识别结果：{sttResult}</span> : null}
          {dirty ? <span className="text-[11.5px] text-zinc-400">保存后可测试</span> : null}
        </div>
      </section>

      <section className={CARD_CLASS}>
        <div className="flex items-center justify-between gap-2">
          <div className="text-[12.5px] font-medium text-zinc-800">级联引擎 · 语音合成（TTS）</div>
          {statusBadge(saved.tts.ready, saved.tts.hasApiKey)}
        </div>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <FormField label="Base URL">
            <TextInput value={tts.baseUrl} onChange={(value) => updateTts({ baseUrl: value })} placeholder="https://api.openai.com/v1" />
          </FormField>
          <FormField label="模型">
            <TextInput value={tts.model} onChange={(value) => updateTts({ model: value })} placeholder="tts-1" />
          </FormField>
          <ApiKeyField label="API Key" value={ttsKey} onChange={setTtsKey} hasSaved={saved.tts.hasApiKey} clear={clearTtsKey} onClear={setClearTtsKey} />
          <FormField label="音色">
            <TextInput value={tts.voice} onChange={(value) => updateTts({ voice: value })} placeholder="alloy" />
          </FormField>
          <FormField label="语速（0.25 – 4.0）">
            <TextInput type="number" min={0.25} max={4} step={0.05} value={tts.speed} onChange={(value) => updateTts({ speed: parseNumber(value, 1) })} />
          </FormField>
          <FormField label="音频格式">
            <SelectInput
              value={tts.format}
              onChange={(value) => updateTts({ format: value as typeof tts.format })}
              options={[
                { value: "pcm", label: "pcm（PCM16 流式直通，推荐）" },
                { value: "mp3", label: "mp3" },
                { value: "wav", label: "wav" },
                { value: "opus", label: "opus" },
              ]}
            />
          </FormField>
          <FormField label="PCM 采样率（可选）">
            <TextInput type="number" min={8000} max={48000} step={1000} value={tts.sampleRate ?? 24000} onChange={(value) => updateTts({ sampleRate: parseNumber(value, 24000) })} />
          </FormField>
          <FormField label="端点路径（高级，可选）">
            <TextInput value={tts.path ?? ""} onChange={(value) => updateTts({ path: value })} placeholder="/audio/speech" />
          </FormField>
        </div>
        <CheckLine checked={tts.stream} onChange={(next) => updateTts({ stream: next })}>
          流式输出（优先）：自动探测 SSE（speech.audio.delta）→ 分块音频流 → 整句回退；
          未启用或不支持时退化为短句流水线并发合成，首句返回即播放。
        </CheckLine>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => void testTts()}
            disabled={!saved.tts.ready || dirty || ttsBusy}
            className={OUTLINE_BTN_CLASS}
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
          <FormField label="协议">
            <SelectInput value={rt.protocol} disabled options={[{ value: "openai-realtime", label: "OpenAI Realtime 兼容" }]} />
          </FormField>
          <FormField label="Base URL">
            <TextInput value={rt.baseUrl} onChange={(value) => updateRt({ baseUrl: value })} placeholder="https://api.openai.com/v1" />
          </FormField>
          <FormField label="模型">
            <TextInput value={rt.model} onChange={(value) => updateRt({ model: value })} placeholder="gpt-4o-realtime-preview" />
          </FormField>
          <ApiKeyField label="API Key" value={rtKey} onChange={setRtKey} hasSaved={saved.realtime.hasApiKey} clear={clearRtKey} onClear={setClearRtKey} />
          <FormField label="音色">
            <TextInput value={rt.voice} onChange={(value) => updateRt({ voice: value })} placeholder="alloy" />
          </FormField>
          <FormField label="服务端 VAD">
            <SelectInput
              value={rt.turnDetection}
              onChange={(value) => updateRt({ turnDetection: value as typeof rt.turnDetection })}
              options={[
                { value: "server_vad", label: "server_vad" },
                { value: "semantic_vad", label: "semantic_vad" },
              ]}
            />
          </FormField>
          <FormField label="静音端点时长（ms）">
            <TextInput type="number" min={150} max={3000} step={50} value={rt.silenceDurationMs} onChange={(value) => updateRt({ silenceDurationMs: parseNumber(value, 500) })} />
          </FormField>
          <FormField label="输入采样率（Hz）">
            <TextInput type="number" min={8000} max={48000} step={1000} value={rt.inputSampleRate} onChange={(value) => updateRt({ inputSampleRate: parseNumber(value, 24000) })} />
          </FormField>
          <FormField label="输出采样率（Hz）">
            <TextInput type="number" min={8000} max={48000} step={1000} value={rt.outputSampleRate} onChange={(value) => updateRt({ outputSampleRate: parseNumber(value, 24000) })} />
          </FormField>
          <div className="sm:col-span-2">
            <FormField label="WebSocket 端点路径（高级，可选，如 /realtime 或完整 wss:// 地址）">
              <TextInput value={rt.wsPath ?? ""} onChange={(value) => updateRt({ wsPath: value })} placeholder="/realtime" />
            </FormField>
          </div>
        </div>
        <CheckLine checked={rt.delegateEnabled} onChange={(next) => updateRt({ delegateEnabled: next })}>
          启用 <code>delegate_to_bot</code>：需要工作区/文件/复杂任务时由实时模型调用工具，
          交给后台 Bot 静默回合执行并实时回传进度，完成后由语音播报结果。
        </CheckLine>
      </section>

      <div className="rounded-xl border border-amber-200/70 bg-amber-50/70 px-4 py-3 text-[11.5px] leading-5 text-amber-800">
        <p>· 实时语音模型按音频 token 计费，通常显著高于纯文本对话；级联引擎费用取决于 STT/TTS 与文本模型。</p>
        <p>· 通话音频不落盘、不写入日志或录音历史；只有转写文本进入会话历史。</p>
        <p>· 麦克风与 AudioWorklet 需要安全上下文：本机 localhost 或 HTTPS；局域网 HTTP 访问需通过 HTTPS 反向代理或隧道。</p>
        <p>· 如使用远端 Bot 节点，请确认节点已更新到当前版本；旧节点需重新部署后再发起通话。</p>
      </div>

      <div className="flex items-center gap-2">
        <button type="button" onClick={() => void save()} disabled={busy || !dirty} className={BTN_CLASS}>
          {busy ? "正在保存…" : "保存语音设置"}
        </button>
        <button type="button" onClick={() => void load()} disabled={busy} className={OUTLINE_BTN_CLASS}>
          重置更改
        </button>
        {dirty ? <span className="text-[11.5px] text-zinc-400">有未保存的修改</span> : null}
      </div>
    </div>
  );
}
