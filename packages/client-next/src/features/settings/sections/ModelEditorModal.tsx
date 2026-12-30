import { useEffect, useState } from "react";
import {
  MODEL_PROVIDER_PRESETS,
  providerDefaultVideoTransport,
  providerSupportsImages,
  providerSupportsVideo,
  type ModelEntryView,
  type ModelProvider,
  type SettingsView,
  type UsagePricing,
  type VideoTransport,
} from "@hl/contracts";
import { api } from "../../../core/index.ts";
import { Button, Checkbox, Input, Select } from "../../../ui/kit/index.ts";
import { Modal } from "../../../ui/overlays/index.ts";
import { errorMessage } from "../schema.ts";
import {
  Field,
  Notice,
  type ModelUpdateInput,
  type SavePatch,
  type SettingsUpdateInput,
} from "../shared.tsx";

interface ModelForm {
  name: string;
  provider: ModelProvider;
  model: string;
  baseUrl: string;
  apiKey: string;
  fallbackApiKeyRef: string;
  supportsImages: boolean;
  supportsVideo: boolean;
  videoTransport: VideoTransport;
  videoMaxBytesMb: string;
  contextWindow: string;
  inputPrice: string;
  cachePrice: string;
  outputPrice: string;
  peakEnabled: boolean;
  peakInputPrice: string;
  peakCachePrice: string;
  peakOutputPrice: string;
}

const DEFAULT_PROVIDER: ModelProvider = "deepseek";

function presetOf(provider: ModelProvider) {
  return (
    MODEL_PROVIDER_PRESETS.find((preset) => preset.id === provider) ??
    MODEL_PROVIDER_PRESETS[0]!
  );
}

function emptyForm(): ModelForm {
  const preset = presetOf(DEFAULT_PROVIDER);
  const firstModel = preset.models[0] ?? "";
  return {
    name: "",
    provider: DEFAULT_PROVIDER,
    model: firstModel,
    baseUrl: preset.baseUrl,
    apiKey: "",
    fallbackApiKeyRef: "",
    supportsImages: providerSupportsImages(DEFAULT_PROVIDER, firstModel),
    supportsVideo: providerSupportsVideo(DEFAULT_PROVIDER, firstModel),
    videoTransport: providerDefaultVideoTransport(DEFAULT_PROVIDER),
    videoMaxBytesMb: "",
    contextWindow: "",
    inputPrice: "",
    cachePrice: "",
    outputPrice: "",
    peakEnabled: false,
    peakInputPrice: "",
    peakCachePrice: "",
    peakOutputPrice: "",
  };
}

function formFromEntry(entry: ModelEntryView): ModelForm {
  return {
    name: entry.name,
    provider: entry.provider,
    model: entry.model,
    baseUrl: entry.baseUrl,
    apiKey: "",
    fallbackApiKeyRef: entry.fallbackApiKeyRef ?? "",
    supportsImages: entry.supportsImages,
    supportsVideo: entry.supportsVideo,
    videoTransport: entry.videoTransport,
    videoMaxBytesMb: entry.videoMaxBytes ? String(Math.round((entry.videoMaxBytes / (1024 * 1024)) * 10) / 10) : "",
    contextWindow: entry.contextWindow ? String(entry.contextWindow) : "",
    inputPrice: entry.pricing ? String(entry.pricing.inputPerMillion) : "",
    cachePrice:
      entry.pricing?.cacheReadPerMillion !== undefined
        ? String(entry.pricing.cacheReadPerMillion)
        : "",
    outputPrice: entry.pricing ? String(entry.pricing.outputPerMillion) : "",
    peakEnabled: Boolean(entry.pricing?.peak),
    peakInputPrice: entry.pricing?.peak ? String(entry.pricing.peak.inputPerMillion) : "",
    peakCachePrice:
      entry.pricing?.peak?.cacheReadPerMillion !== undefined
        ? String(entry.pricing.peak.cacheReadPerMillion)
        : "",
    peakOutputPrice: entry.pricing?.peak ? String(entry.pricing.peak.outputPerMillion) : "",
  };
}

function toModelInput(entry: ModelEntryView): ModelUpdateInput {
  return {
    name: entry.name,
    provider: entry.provider,
    model: entry.model,
    baseUrl: entry.baseUrl,
    fallbackApiKeyRef: entry.fallbackApiKeyRef ?? "",
    supportsImages: entry.supportsImages,
    supportsVideo: entry.supportsVideo,
    videoTransport: entry.videoTransport,
    ...(entry.videoMaxBytes ? { videoMaxBytes: entry.videoMaxBytes } : {}),
    ...(entry.contextWindow ? { contextWindow: entry.contextWindow } : {}),
    ...(entry.pricing ? { pricing: entry.pricing } : {}),
  };
}

function readPrice(raw: string, label: string): number | undefined {
  if (!raw.trim()) return undefined;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${label}需要是非负数字（每百万 token）`);
  }
  return value;
}

function buildPricing(form: ModelForm): UsagePricing | undefined {
  const input = readPrice(form.inputPrice, "输入单价");
  const output = readPrice(form.outputPrice, "输出单价");
  const cache = readPrice(form.cachePrice, "缓存命中单价");
  if ((input === undefined) !== (output === undefined)) {
    throw new Error("输入与输出单价需要同时填写，或都留空");
  }
  if (input === undefined || output === undefined) {
    if (cache !== undefined || form.peakEnabled) {
      throw new Error("填写缓存命中或高峰单价前，请先填写输入与输出单价");
    }
    return undefined;
  }
  const pricing: UsagePricing = {
    inputPerMillion: input,
    outputPerMillion: output,
    ...(cache !== undefined ? { cacheReadPerMillion: cache } : {}),
  };
  if (form.peakEnabled) {
    const peakInput = readPrice(form.peakInputPrice, "高峰输入单价");
    const peakOutput = readPrice(form.peakOutputPrice, "高峰输出单价");
    const peakCache = readPrice(form.peakCachePrice, "高峰缓存命中单价");
    if (peakInput === undefined || peakOutput === undefined) {
      throw new Error("已开启高峰时段，请填写高峰的输入与输出单价");
    }
    pricing.peak = {
      inputPerMillion: peakInput,
      outputPerMillion: peakOutput,
      ...(peakCache !== undefined ? { cacheReadPerMillion: peakCache } : {}),
    };
  }
  return pricing;
}

export function ModelEditorModal({
  open,
  onOpenChange,
  existing,
  view,
  saving,
  onSave,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  existing: ModelEntryView | null;
  view: SettingsView;
  saving: boolean;
  onSave: SavePatch;
}) {
  const [form, setForm] = useState<ModelForm>(() => (existing ? formFromEntry(existing) : emptyForm()));
  const [error, setError] = useState<string | null>(null);
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [videoTestBusy, setVideoTestBusy] = useState(false);
  const [videoTestResult, setVideoTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) return;
    setForm(existing ? formFromEntry(existing) : emptyForm());
    setError(null);
    setTestResult(null);
    setVideoTestResult(null);
    setBusy(false);
  }, [open, existing]);

  const patch = (next: Partial<ModelForm>): void => setForm((current) => ({ ...current, ...next }));

  const busyNow = busy || saving || testBusy || videoTestBusy;

  async function testConnection(): Promise<void> {
    const model = form.model.trim();
    const baseUrl = form.baseUrl.trim();
    if (!model || !/^https?:\/\//.test(baseUrl)) {
      setTestResult({ ok: false, message: "请先填写模型 ID 与合法接口地址（http/https）" });
      return;
    }
    setTestBusy(true);
    setTestResult(null);
    try {
      const result = await api.testModel({
        ...(existing?.name ? { name: existing.name } : {}),
        provider: form.provider,
        model,
        baseUrl,
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      });
      setTestResult(
        result.ok
          ? { ok: true, message: `连接成功 · ${result.latencyMs} ms` }
          : {
              ok: false,
              message:
                (result.error?.code ? `${result.error.code} · ` : "") +
                (result.error?.message ?? "连接失败"),
            },
      );
    } catch (caught) {
      setTestResult({ ok: false, message: errorMessage(caught) });
    } finally {
      setTestBusy(false);
    }
  }

  async function testVideo(): Promise<void> {
    const model = form.model.trim();
    const baseUrl = form.baseUrl.trim();
    if (!model || !/^https?:\/\//.test(baseUrl)) {
      setVideoTestResult({ ok: false, message: "请先填写模型 ID 与合法接口地址（http/https）" });
      return;
    }
    let videoMaxBytes: number | undefined;
    const rawVideoMb = form.videoMaxBytesMb.trim();
    if (rawVideoMb) {
      const parsedMb = Number(rawVideoMb);
      if (Number.isFinite(parsedMb) && parsedMb >= 1 && parsedMb <= 1024) {
        videoMaxBytes = Math.round(parsedMb * 1024 * 1024);
      }
    }
    setVideoTestBusy(true);
    setVideoTestResult(null);
    try {
      const result = await api.testModelVideo({
        ...(existing?.name ? { name: existing.name } : {}),
        provider: form.provider,
        model,
        baseUrl,
        ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
        supportsVideo: form.supportsVideo,
        videoTransport: form.videoTransport,
        ...(videoMaxBytes !== undefined ? { videoMaxBytes } : {}),
      });
      setVideoTestResult(
        result.ok
          ? { ok: true, message: `视频输入测试成功 · ${result.latencyMs} ms` }
          : {
              ok: false,
              message:
                (result.error?.code ? `${result.error.code} · ` : "") +
                (result.error?.message ?? "视频输入测试失败"),
            },
      );
    } catch (caught) {
      setVideoTestResult({ ok: false, message: errorMessage(caught) });
    } finally {
      setVideoTestBusy(false);
    }
  }

  async function submit(): Promise<void> {
    if (busyNow) return;
    const name = form.name.trim();
    const model = form.model.trim();
    const baseUrl = form.baseUrl.trim();
    if (!name || !model || !/^https?:\/\//.test(baseUrl)) {
      setError("请填写模型名字、模型 ID 与合法接口地址（http/https）");
      return;
    }
    const duplicate = view.models.some(
      (entry) => entry.name === name && entry.name !== existing?.name,
    );
    if (duplicate) {
      setError(`模型「${name}」已存在，请换一个名字`);
      return;
    }
    const rawContext = form.contextWindow.trim();
    let contextWindow: number | undefined;
    if (rawContext) {
      const parsed = Number(rawContext);
      if (!Number.isFinite(parsed) || parsed < 4_000) {
        setError("上下文窗口需为不小于 4000 的整数（tokens）");
        return;
      }
      contextWindow = Math.floor(parsed);
    }
    let pricing: UsagePricing | undefined;
    try {
      pricing = buildPricing(form);
    } catch (caught) {
      setError(errorMessage(caught));
      return;
    }
    let videoMaxBytes: number | undefined;
    const rawVideoMb = form.videoMaxBytesMb.trim();
    if (rawVideoMb) {
      const parsedMb = Number(rawVideoMb);
      if (!Number.isFinite(parsedMb) || parsedMb < 1 || parsedMb > 1024) {
        setError("视频大小上限需为 1–1024 MB 的数字");
        return;
      }
      videoMaxBytes = Math.round(parsedMb * 1024 * 1024);
    }
    const entry: ModelUpdateInput = {
      name,
      provider: form.provider,
      model,
      baseUrl,
      supportsImages: form.supportsImages,
      supportsVideo: form.supportsVideo,
      videoTransport: form.videoTransport,
      ...(videoMaxBytes !== undefined ? { videoMaxBytes } : {}),
      ...(contextWindow ? { contextWindow } : {}),
      ...(form.apiKey.trim() ? { apiKey: form.apiKey.trim() } : {}),
      fallbackApiKeyRef: form.fallbackApiKeyRef.trim(),
      ...(pricing ? { pricing } : {}),
    };
    const base = view.models.map(toModelInput);
    const next = existing
      ? base.map((item) => (item.name === existing.name ? entry : item))
      : base.some((item) => item.name === name)
        ? base.map((item) => (item.name === name ? entry : item))
        : [...base, entry];
    const payload: SettingsUpdateInput = { models: next };
    if (existing && existing.name !== name) {
      if (view.model === existing.name) payload.model = name;
      if (view.fallbackModel === existing.name) payload.fallbackModel = name;
      if (view.fastModel === existing.name) payload.fastModel = name;
    }
    setBusy(true);
    setError(null);
    try {
      await onSave(payload);
      onOpenChange(false);
    } catch (caught) {
      setError(errorMessage(caught));
    } finally {
      setBusy(false);
    }
  }

  const preset = presetOf(form.provider);
  const keyEnv = form.provider === "ollama" ? "本机服务无需 Key" : "留空保留已保存的 Key";

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!busy && !saving) onOpenChange(next);
      }}
      title={existing ? `编辑模型 · ${existing.name}` : "添加模型"}
      description="选择供应商会自动填入接口地址与常用模型，只需补全 API Key"
      size="lg"
      footer={
        <>
          <Button
            variant="ghost"
            className="min-h-10 sm:min-h-8"
            onClick={() => onOpenChange(false)}
            disabled={busy || saving}
          >
            取消
          </Button>
          <Button
            variant="secondary"
            className="min-h-10 sm:min-h-8"
            loading={testBusy}
            disabled={busyNow}
            onClick={() => void testConnection()}
          >
            测试连接
          </Button>
          {form.supportsVideo ? (
            <Button
              variant="secondary"
              className="min-h-10 sm:min-h-8"
              loading={videoTestBusy}
              disabled={busyNow}
              onClick={() => void testVideo()}
            >
              测试视频
            </Button>
          ) : null}
          <Button
            variant="primary"
            className="min-h-10 sm:min-h-8"
            loading={busy || saving}
            disabled={busyNow}
            onClick={() => void submit()}
          >
            {existing ? "保存修改" : "添加模型"}
          </Button>
        </>
      }
    >
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="供应商" hint={preset.hint}>
          <Select
            value={form.provider}
            disabled={busyNow}
            onChange={(event) => {
              const provider = event.target.value as ModelProvider;
              const nextPreset = presetOf(provider);
              const nextModel = form.model.trim() || nextPreset.models[0] || "";
              patch({
                provider,
                baseUrl: nextPreset.baseUrl,
                model: nextModel,
                supportsImages: providerSupportsImages(provider, nextModel),
                supportsVideo: providerSupportsVideo(provider, nextModel),
                videoTransport: providerDefaultVideoTransport(provider),
              });
            }}
          >
            {MODEL_PROVIDER_PRESETS.map((item) => (
              <option key={item.id} value={item.id}>
                {item.label}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="名字（Bot 选用时的标识）">
          <Input
            value={form.name}
            onChange={(event) => patch({ name: event.target.value })}
            disabled={busyNow}
            spellCheck={false}
            placeholder="如 快速模型"
          />
        </Field>
        <Field
          label="模型 ID（可直接输入供应商最新 ID）"
          hint={`常用：${preset.models.slice(0, 3).join(" / ")}`}
          className="sm:col-span-2"
        >
          <Input
            value={form.model}
            onChange={(event) => {
              const nextModel = event.target.value;
              patch({
                model: nextModel,
                supportsImages: providerSupportsImages(form.provider, nextModel),
                supportsVideo: providerSupportsVideo(form.provider, nextModel),
              });
            }}
            disabled={busyNow}
            spellCheck={false}
            className="font-mono text-[12px]"
            placeholder={preset.models[0] ?? "model-id"}
          />
        </Field>
        <Field label="接口地址" className="sm:col-span-2">
          <Input
            value={form.baseUrl}
            onChange={(event) => patch({ baseUrl: event.target.value })}
            disabled={busyNow}
            spellCheck={false}
            className="font-mono text-[12px]"
            placeholder="https://api.deepseek.com"
          />
        </Field>
        <Field
          label={`API Key${existing ? "（留空保持原密钥）" : ""}`}
          hint={keyEnv}
          className="sm:col-span-2"
        >
          <Input
            type="password"
            value={form.apiKey}
            onChange={(event) => patch({ apiKey: event.target.value })}
            disabled={busyNow}
            spellCheck={false}
            autoComplete="new-password"
            placeholder={existing?.hasApiKey ? "••••••••（留空保持不变）" : "sk-…"}
          />
        </Field>
        <Field
          label="备用 Key（主 Key 报 401 时自动切换）"
          hint="从保管库复制 vault:// 引用；留空表示不启用。"
          className="sm:col-span-2"
        >
          <Input
            value={form.fallbackApiKeyRef}
            onChange={(event) => patch({ fallbackApiKeyRef: event.target.value })}
            disabled={busyNow}
            spellCheck={false}
            className="font-mono text-[12px]"
            placeholder="vault://cred-…"
          />
        </Field>
        <Field label="输入单价（每百万 token）">
          <Input
            inputMode="decimal"
            value={form.inputPrice}
            onChange={(event) => patch({ inputPrice: event.target.value })}
            disabled={busyNow}
            placeholder="留空表示不计费用"
          />
        </Field>
        <Field label="输出单价（每百万 token）">
          <Input
            inputMode="decimal"
            value={form.outputPrice}
            onChange={(event) => patch({ outputPrice: event.target.value })}
            disabled={busyNow}
            placeholder="留空表示不计费用"
          />
        </Field>
        <Field label="缓存命中单价（每百万 token）" hint="留空则按输入单价计。">
          <Input
            inputMode="decimal"
            value={form.cachePrice}
            onChange={(event) => patch({ cachePrice: event.target.value })}
            disabled={busyNow}
          />
        </Field>
        <Field label="上下文窗口（tokens，可选）" hint="留空按 Bot 预算估算。">
          <Input
            inputMode="numeric"
            value={form.contextWindow}
            onChange={(event) => patch({ contextWindow: event.target.value })}
            disabled={busyNow}
            placeholder="例如 128000"
          />
        </Field>
        <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5 sm:col-span-2">
          <label className="flex items-start gap-2 text-[12px] leading-4 text-[var(--text-2)]">
            <Checkbox
              checked={form.peakEnabled}
              disabled={busyNow}
              onCheckedChange={(checked) => patch({ peakEnabled: checked === true })}
            />
            <span>
              <span className="block font-medium text-[var(--text-1)]">高峰时段使用不同单价</span>
              按调用时间自动选档：北京时间工作日 9:00-12:00、14:00-18:00 为高峰，其余为空闲。
            </span>
          </label>
          {form.peakEnabled ? (
            <div className="mt-3 grid gap-3 sm:grid-cols-3">
              <Field label="高峰输入单价">
                <Input
                  inputMode="decimal"
                  value={form.peakInputPrice}
                  onChange={(event) => patch({ peakInputPrice: event.target.value })}
                  disabled={busyNow}
                />
              </Field>
              <Field label="高峰缓存命中单价">
                <Input
                  inputMode="decimal"
                  value={form.peakCachePrice}
                  onChange={(event) => patch({ peakCachePrice: event.target.value })}
                  disabled={busyNow}
                  placeholder="留空同高峰输入价"
                />
              </Field>
              <Field label="高峰输出单价">
                <Input
                  inputMode="decimal"
                  value={form.peakOutputPrice}
                  onChange={(event) => patch({ peakOutputPrice: event.target.value })}
                  disabled={busyNow}
                />
              </Field>
            </div>
          ) : null}
        </div>
        <label className="flex items-start gap-2 rounded-xl border border-[var(--hairline)] px-3 py-2 text-[12px] leading-4 text-[var(--text-2)] sm:col-span-2">
          <Checkbox
            checked={form.supportsImages}
            disabled={busyNow}
            onCheckedChange={(checked) => patch({ supportsImages: checked === true })}
          />
          <span>
            <span className="block font-medium text-[var(--text-1)]">支持图片输入</span>
            勾选后会把图片作为多模态内容发给模型；模型或网关不支持视觉时请关闭。
          </span>
        </label>
        <label className="flex items-start gap-2 rounded-xl border border-[var(--hairline)] px-3 py-2 text-[12px] leading-4 text-[var(--text-2)] sm:col-span-2">
          <Checkbox
            checked={form.supportsVideo}
            disabled={busyNow}
            onCheckedChange={(checked) => patch({ supportsVideo: checked === true })}
          />
          <span>
            <span className="block font-medium text-[var(--text-1)]">支持视频输入（原生）</span>
            勾选后视频会走原生视频模型输入；模型或网关不支持视频时请关闭（会自动降级为关键帧或仅提示路径）。
          </span>
        </label>
        {form.supportsVideo ? (
          <div className="grid gap-3 sm:col-span-2 sm:grid-cols-2">
            <Field
              label="视频传输方式"
              hint="Google/Gemini 走 Files API；vLLM、Qwen 等 OpenAI 兼容网关走 video_url。"
            >
              <Select
                value={form.videoTransport}
                disabled={busyNow}
                onChange={(event) => patch({ videoTransport: event.target.value as VideoTransport })}
              >
                <option value="auto">自动（按供应商）</option>
                <option value="openai-video-url">OpenAI 兼容 video_url</option>
                <option value="gemini-files">Gemini Files API</option>
                <option value="none">关闭视频输入</option>
              </Select>
            </Field>
            <Field label="视频大小上限（MB，可选）" hint="留空使用默认 20 MB；超出会先由 ffmpeg 压缩。">
              <Input
                inputMode="decimal"
                value={form.videoMaxBytesMb}
                onChange={(event) => patch({ videoMaxBytesMb: event.target.value })}
                disabled={busyNow}
                placeholder="20"
              />
            </Field>
          </div>
        ) : null}
        {error ? <Notice tone="danger" className="sm:col-span-2">{error}</Notice> : null}
        {testResult ? (
          <Notice tone={testResult.ok ? "success" : "danger"} className="sm:col-span-2">
            {testResult.message}
          </Notice>
        ) : null}
        {videoTestResult ? (
          <Notice tone={videoTestResult.ok ? "success" : "danger"} className="sm:col-span-2">
            {videoTestResult.message}
          </Notice>
        ) : null}
      </div>
    </Modal>
  );
}
