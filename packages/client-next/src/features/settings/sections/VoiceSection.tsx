import { useEffect, useState, type FormEvent } from "react";
import type {
  VoiceCallEngine,
  VoiceSettingsPatch,
  VoiceTurnDetection,
} from "@hl/contracts";
import {
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  FieldLabel,
  Input,
  Select,
  cn,
} from "../../../ui/kit/index.ts";
import { useVoiceTests } from "../hooks/use-voice-tests.ts";
import {
  errorMessage,
  normalizeVoice,
  parseNumber,
  voiceDraftFrom,
  voiceSchema,
  type VoiceDraft,
} from "../schema.ts";
import {
  ApiKeyField,
  Field,
  FormActions,
  FormError,
  Notice,
  ToggleRow,
  type SectionProps,
} from "../shared.tsx";
import { SttCard, TtsCard, VoiceStatusBadge } from "./VoiceCascadeCards.tsx";

export function VoiceSection({ view, saving, onSave }: SectionProps) {
  const voice = normalizeVoice(view.voice);
  const serverDraft = voiceDraftFrom(voice);
  const serverSignature = JSON.stringify({
    serverDraft,
    status: [
      voice.stt.hasApiKey,
      voice.tts.hasApiKey,
      voice.realtime.hasApiKey,
      voice.stt.ready,
      voice.tts.ready,
      voice.realtime.ready,
    ],
  });

  const [draft, setDraft] = useState<VoiceDraft>(() => serverDraft);
  const [sttKey, setSttKey] = useState("");
  const [ttsKey, setTtsKey] = useState("");
  const [rtKey, setRtKey] = useState("");
  const [clearSttKey, setClearSttKey] = useState(false);
  const [clearTtsKey, setClearTtsKey] = useState(false);
  const [clearRtKey, setClearRtKey] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tests = useVoiceTests();

  useEffect(() => {
    setDraft(voiceDraftFrom(normalizeVoice(view.voice)));
    setSttKey("");
    setTtsKey("");
    setRtKey("");
    setClearSttKey(false);
    setClearTtsKey(false);
    setClearRtKey(false);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverSignature]);

  const dirty =
    JSON.stringify(draft) !== JSON.stringify(serverDraft) ||
    Boolean(sttKey.trim() || ttsKey.trim() || rtKey.trim()) ||
    clearSttKey ||
    clearTtsKey ||
    clearRtKey;

  const patchVad = (patch: Partial<VoiceDraft["vad"]>): void =>
    setDraft((current) => ({ ...current, vad: { ...current.vad, ...patch } }));
  const patchStt = (patch: Partial<VoiceDraft["stt"]>): void =>
    setDraft((current) => ({ ...current, stt: { ...current.stt, ...patch } }));
  const patchTts = (patch: Partial<VoiceDraft["tts"]>): void =>
    setDraft((current) => ({ ...current, tts: { ...current.tts, ...patch } }));
  const patchRealtime = (patch: Partial<VoiceDraft["realtime"]>): void =>
    setDraft((current) => ({ ...current, realtime: { ...current.realtime, ...patch } }));

  function resetDraft(): void {
    setDraft(voiceDraftFrom(normalizeVoice(view.voice)));
    setSttKey("");
    setTtsKey("");
    setRtKey("");
    setClearSttKey(false);
    setClearTtsKey(false);
    setClearRtKey(false);
    setError(null);
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving) return;
    const sampleRateRaw = draft.tts.sampleRate.trim();
    const sampleRate = sampleRateRaw === "" ? undefined : parseNumber(sampleRateRaw);
    const parsed = voiceSchema.safeParse({
      sensitivity: parseNumber(draft.vad.sensitivity),
      silenceMs: parseNumber(draft.vad.silenceMs),
      minSpeechMs: parseNumber(draft.vad.minSpeechMs),
      speed: parseNumber(draft.tts.speed),
      sampleRate,
      silenceDurationMs: parseNumber(draft.realtime.silenceDurationMs),
      inputSampleRate: parseNumber(draft.realtime.inputSampleRate),
      outputSampleRate: parseNumber(draft.realtime.outputSampleRate),
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "请检查输入");
      return;
    }

    const keyPatch = (
      raw: string,
      clear: boolean,
    ): { apiKey?: string; clearApiKey?: true } => {
      const trimmed = raw.trim();
      if (trimmed) return { apiKey: trimmed };
      return clear ? { clearApiKey: true } : {};
    };

    const payload: VoiceSettingsPatch = {
      engine: draft.engine,
      language: draft.language.trim(),
      vad: {
        sensitivity: parsed.data.sensitivity,
        silenceMs: parsed.data.silenceMs,
        minSpeechMs: parsed.data.minSpeechMs,
      },
      stt: {
        mode: draft.stt.mode,
        baseUrl: draft.stt.baseUrl.trim(),
        model: draft.stt.model.trim(),
        language: draft.stt.language.trim(),
        path: draft.stt.path.trim(),
        wsUrl: draft.stt.wsUrl.trim(),
        ...keyPatch(sttKey, clearSttKey),
      },
      tts: {
        baseUrl: draft.tts.baseUrl.trim(),
        model: draft.tts.model.trim(),
        voice: draft.tts.voice.trim(),
        speed: parsed.data.speed,
        format: draft.tts.format,
        stream: draft.tts.stream,
        path: draft.tts.path.trim(),
        ...(parsed.data.sampleRate !== undefined ? { sampleRate: parsed.data.sampleRate } : {}),
        ...keyPatch(ttsKey, clearTtsKey),
      },
      realtime: {
        protocol: draft.realtime.protocol,
        baseUrl: draft.realtime.baseUrl.trim(),
        model: draft.realtime.model.trim(),
        voice: draft.realtime.voice.trim(),
        turnDetection: draft.realtime.turnDetection,
        silenceDurationMs: parsed.data.silenceDurationMs,
        inputSampleRate: parsed.data.inputSampleRate,
        outputSampleRate: parsed.data.outputSampleRate,
        wsPath: draft.realtime.wsPath.trim(),
        delegateEnabled: draft.realtime.delegateEnabled,
        ...keyPatch(rtKey, clearRtKey),
      },
    };

    setError(null);
    try {
      const updated = await onSave({ voice: payload });
      setDraft(voiceDraftFrom(normalizeVoice(updated.voice)));
      setSttKey("");
      setTtsKey("");
      setRtKey("");
      setClearSttKey(false);
      setClearTtsKey(false);
      setClearRtKey(false);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
      {tests.testError ? <Notice tone="danger">{tests.testError}</Notice> : null}

      <Card>
        <CardHeader>
          <div>
            <CardTitle>默认引擎与语言</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              级联引擎兼容任意文本模型与远端 Bot；原生实时引擎延迟更低，按音频 token 计费。
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-4">
          <div>
            <FieldLabel>默认引擎</FieldLabel>
            <div className="inline-flex gap-1 rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] p-1">
              {(
                [
                  ["cascade", "级联引擎"],
                  ["realtime", "原生实时"],
                ] as Array<[VoiceCallEngine, string]>
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  aria-pressed={draft.engine === value}
                  onClick={() => setDraft({ ...draft, engine: value })}
                  className={cn(
                    "min-h-9 rounded-md px-3 py-1.5 text-[12px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] sm:min-h-0",
                    draft.engine === value
                      ? "bg-[var(--surface-1)] text-[var(--text-1)] shadow-[var(--shadow-1)]"
                      : "text-[var(--text-2)] hover:text-[var(--text-1)]",
                  )}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>
          <Field label="语音语言" hint="BCP-47 标签，可留空自动识别。">
            <Input
              value={draft.language}
              disabled={saving}
              placeholder="zh"
              className="sm:max-w-xs"
              onChange={(event) => setDraft({ ...draft, language: event.target.value })}
            />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>VAD 与打断</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              端侧检测，适用于两种引擎；灵敏度越高越容易检测到说话。
            </p>
          </div>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-3">
          <Field
            label={`灵敏度：${Math.round((Number(draft.vad.sensitivity) || 0) * 100)}%`}
            hint="0–1"
          >
            <Input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={Number.isFinite(Number(draft.vad.sensitivity)) ? draft.vad.sensitivity : "0.5"}
              disabled={saving}
              className="accent-[var(--accent)]"
              onChange={(event) => patchVad({ sensitivity: event.target.value })}
            />
          </Field>
          <Field label="静音端点（ms）" hint="200–3000">
            <Input
              type="number"
              min={200}
              max={3000}
              step={50}
              value={draft.vad.silenceMs}
              disabled={saving}
              onChange={(event) => patchVad({ silenceMs: event.target.value })}
            />
          </Field>
          <Field label="最短语音（ms）" hint="80–1500">
            <Input
              type="number"
              min={80}
              max={1500}
              step={20}
              value={draft.vad.minSpeechMs}
              disabled={saving}
              onChange={(event) => patchVad({ minSpeechMs: event.target.value })}
            />
          </Field>
        </CardContent>
      </Card>

      <SttCard
        draft={draft}
        voice={voice}
        saving={saving}
        dirty={dirty}
        tests={tests}
        patchStt={patchStt}
        sttKey={sttKey}
        setSttKey={setSttKey}
        clearSttKey={clearSttKey}
        setClearSttKey={setClearSttKey}
      />

      <TtsCard
        draft={draft}
        voice={voice}
        saving={saving}
        dirty={dirty}
        tests={tests}
        patchTts={patchTts}
        ttsKey={ttsKey}
        setTtsKey={setTtsKey}
        clearTtsKey={clearTtsKey}
        setClearTtsKey={setClearTtsKey}
      />

      <Card>
        <CardHeader className="flex-wrap gap-y-2">
          <div className="min-w-0 flex-1">
            <CardTitle>原生实时引擎（OpenAI Realtime 兼容）</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              兼容 OpenAI Realtime、DashScope compatible-mode、vLLM-Omni 等端点。
            </p>
          </div>
          <VoiceStatusBadge ready={voice.realtime.ready} hasKey={voice.realtime.hasApiKey} />
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="协议">
              <Select value={draft.realtime.protocol} disabled>
                <option value="openai-realtime">OpenAI Realtime 兼容</option>
              </Select>
            </Field>
            <Field label="Base URL">
              <Input
                value={draft.realtime.baseUrl}
                disabled={saving}
                spellCheck={false}
                placeholder="https://api.openai.com/v1"
                onChange={(event) => patchRealtime({ baseUrl: event.target.value })}
              />
            </Field>
            <Field label="模型">
              <Input
                value={draft.realtime.model}
                disabled={saving}
                spellCheck={false}
                placeholder="gpt-4o-realtime-preview"
                onChange={(event) => patchRealtime({ model: event.target.value })}
              />
            </Field>
            <ApiKeyField
              label="API Key"
              value={rtKey}
              onChange={setRtKey}
              hasSaved={voice.realtime.hasApiKey}
              clear={clearRtKey}
              onClear={setClearRtKey}
              disabled={saving}
            />
            <Field label="音色">
              <Input
                value={draft.realtime.voice}
                disabled={saving}
                placeholder="alloy"
                onChange={(event) => patchRealtime({ voice: event.target.value })}
              />
            </Field>
            <Field label="服务端 VAD">
              <Select
                value={draft.realtime.turnDetection}
                disabled={saving}
                onChange={(event) =>
                  patchRealtime({ turnDetection: event.target.value as VoiceTurnDetection })
                }
              >
                <option value="server_vad">server_vad</option>
                <option value="semantic_vad">semantic_vad</option>
              </Select>
            </Field>
            <Field label="静音端点时长（ms）" hint="150–3000">
              <Input
                type="number"
                min={150}
                max={3000}
                step={50}
                value={draft.realtime.silenceDurationMs}
                disabled={saving}
                onChange={(event) => patchRealtime({ silenceDurationMs: event.target.value })}
              />
            </Field>
            <Field label="输入采样率（Hz）" hint="8000–48000">
              <Input
                type="number"
                min={8000}
                max={48000}
                step={1000}
                value={draft.realtime.inputSampleRate}
                disabled={saving}
                onChange={(event) => patchRealtime({ inputSampleRate: event.target.value })}
              />
            </Field>
            <Field label="输出采样率（Hz）" hint="8000–48000">
              <Input
                type="number"
                min={8000}
                max={48000}
                step={1000}
                value={draft.realtime.outputSampleRate}
                disabled={saving}
                onChange={(event) => patchRealtime({ outputSampleRate: event.target.value })}
              />
            </Field>
            <Field
              label="WebSocket 端点路径（高级，可选）"
              hint="例如 /realtime 或完整 wss:// 地址。"
              className="sm:col-span-2"
            >
              <Input
                value={draft.realtime.wsPath}
                disabled={saving}
                spellCheck={false}
                placeholder="/realtime"
                onChange={(event) => patchRealtime({ wsPath: event.target.value })}
              />
            </Field>
          </div>
          <ToggleRow
            label="启用 delegate_to_bot"
            description="需要工作区/文件/复杂任务时由实时模型调用工具，交给后台 Bot 执行并播报结果。"
            checked={draft.realtime.delegateEnabled}
            disabled={saving}
            onCheckedChange={(checked) => patchRealtime({ delegateEnabled: checked })}
          />
        </CardContent>
      </Card>

      <Notice tone="warning">
        实时语音模型按音频 token 计费；通话音频不落盘，仅转写文本进入会话历史。麦克风与 AudioWorklet 需要
        localhost 或 HTTPS 安全上下文。
      </Notice>

      <FormError message={error} />
      <FormActions
        dirty={dirty}
        saving={saving}
        submitLabel="保存语音设置"
        onReset={resetDraft}
      />
    </form>
  );
}
