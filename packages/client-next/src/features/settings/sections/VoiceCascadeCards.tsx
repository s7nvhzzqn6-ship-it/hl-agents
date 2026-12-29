import type { VoiceAudioFormat, VoiceSettingsView, VoiceSttMode } from "@hl/contracts";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardHeader,
  CardTitle,
  Input,
  Select,
} from "../../../ui/kit/index.ts";
import type { VoiceTests } from "../hooks/use-voice-tests.ts";
import type { VoiceDraft } from "../schema.ts";
import { ApiKeyField, Field, ToggleRow } from "../shared.tsx";

export function VoiceStatusBadge({ ready, hasKey }: { ready: boolean; hasKey: boolean }) {
  return (
    <Badge tone={ready ? "success" : hasKey ? "warning" : "neutral"}>
      {ready ? "已就绪" : hasKey ? "待补全" : "未配置"}
    </Badge>
  );
}

export function SttCard({
  draft,
  voice,
  saving,
  dirty,
  tests,
  patchStt,
  sttKey,
  setSttKey,
  clearSttKey,
  setClearSttKey,
}: {
  draft: VoiceDraft;
  voice: VoiceSettingsView;
  saving: boolean;
  dirty: boolean;
  tests: VoiceTests;
  patchStt: (patch: Partial<VoiceDraft["stt"]>) => void;
  sttKey: string;
  setSttKey: (value: string) => void;
  clearSttKey: boolean;
  setClearSttKey: (value: boolean) => void;
}) {
  return (
    <Card>
      <CardHeader className="flex-wrap gap-y-2">
        <div className="min-w-0 flex-1">
          <CardTitle>级联引擎 · 语音识别（STT）</CardTitle>
          <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
            配置语音转写服务的端点与模型。
          </p>
        </div>
        <VoiceStatusBadge ready={voice.stt.ready} hasKey={voice.stt.hasApiKey} />
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="识别模式">
            <Select
              value={draft.stt.mode}
              disabled={saving}
              onChange={(event) => patchStt({ mode: event.target.value as VoiceSttMode })}
            >
              <option value="batch">整段转写（/audio/transcriptions）</option>
              <option value="realtime">实时流式（Realtime 转写会话）</option>
            </Select>
          </Field>
          <Field label="Base URL">
            <Input
              value={draft.stt.baseUrl}
              disabled={saving}
              spellCheck={false}
              placeholder="https://api.openai.com/v1"
              onChange={(event) => patchStt({ baseUrl: event.target.value })}
            />
          </Field>
          <Field label="模型">
            <Input
              value={draft.stt.model}
              disabled={saving}
              spellCheck={false}
              placeholder="whisper-1"
              onChange={(event) => patchStt({ model: event.target.value })}
            />
          </Field>
          <ApiKeyField
            label="API Key"
            value={sttKey}
            onChange={setSttKey}
            hasSaved={voice.stt.hasApiKey}
            clear={clearSttKey}
            onClear={setClearSttKey}
            disabled={saving}
          />
          <Field label="语言（可选，覆盖全局）">
            <Input
              value={draft.stt.language}
              disabled={saving}
              placeholder="zh"
              onChange={(event) => patchStt({ language: event.target.value })}
            />
          </Field>
          <Field label="端点路径（高级，可选）">
            <Input
              value={draft.stt.path}
              disabled={saving}
              spellCheck={false}
              placeholder="/audio/transcriptions"
              onChange={(event) => patchStt({ path: event.target.value })}
            />
          </Field>
          <Field
            label="Realtime 转写 WS 地址（高级，可选）"
            hint="仅 realtime 模式使用；留空则按 Base URL 推导。"
            className="sm:col-span-2"
          >
            <Input
              value={draft.stt.wsUrl}
              disabled={saving}
              spellCheck={false}
              placeholder="wss://api.openai.com/v1/realtime?intent=transcription"
              onChange={(event) => patchStt({ wsUrl: event.target.value })}
            />
          </Field>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--hairline)] pt-3">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={tests.sttBusy}
            disabled={!voice.stt.ready || dirty || tests.sttBusy}
            title={dirty ? "请先保存设置" : undefined}
            onClick={() => {
              if (tests.recording) tests.stopRecording();
              else void tests.startSttTest();
            }}
          >
            {tests.recording
              ? `停止并识别（${tests.recordingSeconds}s）`
              : tests.sttBusy
                ? "正在转写…"
                : "试录转写"}
          </Button>
          {tests.sttResult ? (
            <span className="min-w-0 break-words text-[12px] text-[var(--text-2)]">
              识别结果：{tests.sttResult}
            </span>
          ) : null}
          {dirty ? (
            <span className="text-[11.5px] text-[var(--text-3)]">保存后可测试</span>
          ) : !voice.stt.ready ? (
            <span className="text-[11.5px] text-[var(--text-3)]">配置完整并保存后可测试</span>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}

export function TtsCard({
  draft,
  voice,
  saving,
  dirty,
  tests,
  patchTts,
  ttsKey,
  setTtsKey,
  clearTtsKey,
  setClearTtsKey,
}: {
  draft: VoiceDraft;
  voice: VoiceSettingsView;
  saving: boolean;
  dirty: boolean;
  tests: VoiceTests;
  patchTts: (patch: Partial<VoiceDraft["tts"]>) => void;
  ttsKey: string;
  setTtsKey: (value: string) => void;
  clearTtsKey: boolean;
  setClearTtsKey: (value: boolean) => void;
}) {
  return (
    <Card>
      <CardHeader className="flex-wrap gap-y-2">
        <div className="min-w-0 flex-1">
          <CardTitle>级联引擎 · 语音合成（TTS）</CardTitle>
          <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
            配置语音合成服务的端点、音色与音频输出格式。
          </p>
        </div>
        <VoiceStatusBadge ready={voice.tts.ready} hasKey={voice.tts.hasApiKey} />
      </CardHeader>
      <CardContent className="space-y-3">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="Base URL">
            <Input
              value={draft.tts.baseUrl}
              disabled={saving}
              spellCheck={false}
              placeholder="https://api.openai.com/v1"
              onChange={(event) => patchTts({ baseUrl: event.target.value })}
            />
          </Field>
          <Field label="模型">
            <Input
              value={draft.tts.model}
              disabled={saving}
              spellCheck={false}
              placeholder="tts-1"
              onChange={(event) => patchTts({ model: event.target.value })}
            />
          </Field>
          <ApiKeyField
            label="API Key"
            value={ttsKey}
            onChange={setTtsKey}
            hasSaved={voice.tts.hasApiKey}
            clear={clearTtsKey}
            onClear={setClearTtsKey}
            disabled={saving}
          />
          <Field label="音色">
            <Input
              value={draft.tts.voice}
              disabled={saving}
              placeholder="alloy"
              onChange={(event) => patchTts({ voice: event.target.value })}
            />
          </Field>
          <Field label="语速" hint="0.25–4.0">
            <Input
              type="number"
              min={0.25}
              max={4}
              step={0.05}
              value={draft.tts.speed}
              disabled={saving}
              onChange={(event) => patchTts({ speed: event.target.value })}
            />
          </Field>
          <Field label="音频格式">
            <Select
              value={draft.tts.format}
              disabled={saving}
              onChange={(event) => patchTts({ format: event.target.value as VoiceAudioFormat })}
            >
              <option value="pcm">pcm（PCM16 流式直通，推荐）</option>
              <option value="mp3">mp3</option>
              <option value="wav">wav</option>
              <option value="opus">opus</option>
            </Select>
          </Field>
          <Field label="PCM 采样率（Hz）" hint="可选，8000–48000；留空使用默认值。">
            <Input
              type="number"
              min={8000}
              max={48000}
              step={1000}
              value={draft.tts.sampleRate}
              disabled={saving}
              placeholder="24000"
              onChange={(event) => patchTts({ sampleRate: event.target.value })}
            />
          </Field>
          <Field label="端点路径（高级，可选）">
            <Input
              value={draft.tts.path}
              disabled={saving}
              spellCheck={false}
              placeholder="/audio/speech"
              onChange={(event) => patchTts({ path: event.target.value })}
            />
          </Field>
        </div>
        <ToggleRow
          label="流式输出"
          description="优先使用 SSE 或分块音频流，不支持时回退为整句/短句合成。"
          checked={draft.tts.stream}
          disabled={saving}
          onCheckedChange={(checked) => patchTts({ stream: checked })}
        />
        <div className="flex flex-wrap items-center gap-2 border-t border-[var(--hairline)] pt-3">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={tests.ttsBusy}
            disabled={!voice.tts.ready || dirty || tests.ttsBusy}
            title={dirty ? "请先保存设置" : undefined}
            onClick={() => void tests.testTts(voice.tts.sampleRate)}
          >
            {tests.ttsBusy ? "正在合成…" : "试听"}
          </Button>
          {tests.ttsResult ? (
            <span className="min-w-0 break-words text-[12px] text-[var(--text-2)]">
              {tests.ttsResult}
            </span>
          ) : null}
          {dirty ? (
            <span className="text-[11.5px] text-[var(--text-3)]">保存后可测试</span>
          ) : !voice.tts.ready ? (
            <span className="text-[11.5px] text-[var(--text-3)]">配置完整并保存后可测试</span>
          ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
