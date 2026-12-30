import { useEffect, useState, type FormEvent } from "react";
import type { RuntimeSettingsPatch } from "@hl/contracts";
import { Card, CardContent, CardHeader, CardTitle, Input, Switch } from "../../../ui/kit/index.ts";
import {
  errorMessage,
  parseNumber,
  runtimeDraftFrom,
  runtimeSchema,
  type RuntimeDraft,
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

export function RuntimeSection({ view, saving, onSave }: SectionProps) {
  const [draft, setDraft] = useState<RuntimeDraft>(() => runtimeDraftFrom(view.runtime));
  const [embeddingKey, setEmbeddingKey] = useState("");
  const [clearEmbeddingKey, setClearEmbeddingKey] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const server = runtimeDraftFrom(view.runtime);
  const serverSignature = JSON.stringify({
    server,
    hasEmbeddingApiKey: view.runtime.hasEmbeddingApiKey,
    bashAvailable: view.runtime.bashAvailable,
  });

  useEffect(() => {
    setDraft(runtimeDraftFrom(view.runtime));
    setEmbeddingKey("");
    setClearEmbeddingKey(false);
    setError(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverSignature]);

  const dirty =
    JSON.stringify(draft) !== JSON.stringify(server) ||
    Boolean(embeddingKey.trim()) ||
    clearEmbeddingKey;

  function update<K extends keyof RuntimeDraft>(key: K, value: RuntimeDraft[K]): void {
    setDraft((current) => ({ ...current, [key]: value }));
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving) return;
    const intervalMinutes = parseNumber(draft.intervalMinutes);
    const turnRetention = parseNumber(draft.turnRetention);
    if (!Number.isFinite(intervalMinutes) || !Number.isFinite(turnRetention)) {
      setError("扫描间隔与历史保留轮数必须是数字");
      return;
    }
    const parsed = runtimeSchema.safeParse({ intervalMinutes, turnRetention });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "请检查输入");
      return;
    }
    const trimmedKey = embeddingKey.trim();
    const runtime: RuntimeSettingsPatch = {
      bashEnabled: draft.bashEnabled,
      wslDistro: draft.wslDistro.trim(),
      wslKeepAlive: draft.wslKeepAlive,
      bashPath: draft.bashPath.trim(),
      ocrEnabled: draft.ocrEnabled,
      ocrPython: draft.ocrPython.trim(),
      ffmpegPath: draft.ffmpegPath.trim(),
      ffprobePath: draft.ffprobePath.trim(),
      headlessBrowser: draft.headlessBrowser,
      headlessBrowserProfile: draft.headlessBrowserProfile.trim(),
      searchBaseUrl: draft.searchBaseUrl.trim(),
      searchAllowPrivate: draft.searchAllowPrivate,
      embeddingEnabled: draft.embeddingEnabled,
      embeddingBaseUrl: draft.embeddingBaseUrl.trim(),
      embeddingModel: draft.embeddingModel.trim(),
      selfImprovementEnabled: draft.selfImprovementEnabled,
      p2pEnabled: draft.p2pEnabled,
      selfImprovementIntervalMs: Math.max(
        5_000,
        Math.min(86_400_000, Math.round(parsed.data.intervalMinutes * 60_000)),
      ),
      turnRetention: parsed.data.turnRetention,
      ...(trimmedKey
        ? { embeddingApiKey: trimmedKey }
        : clearEmbeddingKey
          ? { embeddingApiKey: null }
          : {}),
    };
    setError(null);
    try {
      const updated = await onSave({ runtime });
      setDraft(runtimeDraftFrom(updated.runtime));
      setEmbeddingKey("");
      setClearEmbeddingKey(false);
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
      <Card>
        <CardHeader>
          <div>
            <CardTitle>终端与本地识别</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              bash/WSL 与 OCR 均在宿主本机运行；未检测到 bash 时启用后仍需安装并重启宿主。
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          {!view.runtime.bashAvailable ? (
            <Notice tone="warning">
              当前宿主启动时未检测到可用的 bash（Windows 需安装 Git Bash）。
            </Notice>
          ) : null}
          <ToggleRow
            label="启用 bash 工具"
            description="关闭后不向 Bot 注册 bash 工具。"
            checked={draft.bashEnabled}
            disabled={saving}
            onCheckedChange={(checked) => update("bashEnabled", checked)}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Git Bash 路径" hint="留空自动探测。">
              <Input
                value={draft.bashPath}
                disabled={saving}
                spellCheck={false}
                placeholder="C:\\Program Files\\Git\\bin\\bash.exe"
                onChange={(event) => update("bashPath", event.target.value)}
              />
            </Field>
            {view.hostPlatform === "win32" ? (
              <Field label="WSL 发行版" hint="留空使用系统默认发行版。">
                <Input
                  value={draft.wslDistro}
                  disabled={saving}
                  spellCheck={false}
                  placeholder="Ubuntu"
                  onChange={(event) => update("wslDistro", event.target.value)}
                />
              </Field>
            ) : null}
          </div>
          {view.hostPlatform === "win32" ? (
            <ToggleRow
              label="保持 WSL 常驻"
              description="减少首次访问 WSL 的冷启动延迟。"
              checked={draft.wslKeepAlive}
              disabled={saving}
              onCheckedChange={(checked) => update("wslKeepAlive", checked)}
            />
          ) : null}
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="本地 OCR">
              <div className="pt-1">
                <Switch
                  checked={draft.ocrEnabled}
                  disabled={saving}
                  onCheckedChange={(checked) => update("ocrEnabled", checked)}
                  aria-label="启用本地 OCR"
                />
              </div>
            </Field>
            <Field label="OCR Python 路径" hint="留空自动探测。">
              <Input
                value={draft.ocrPython}
                disabled={saving}
                spellCheck={false}
                onChange={(event) => update("ocrPython", event.target.value)}
              />
            </Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="ffmpeg 路径" hint="留空自动使用桌面端内置或系统 ffmpeg；视频处理与转码依赖它。">
              <Input
                value={draft.ffmpegPath}
                disabled={saving}
                spellCheck={false}
                placeholder="留空自动探测"
                onChange={(event) => update("ffmpegPath", event.target.value)}
              />
            </Field>
            <Field label="ffprobe 路径" hint="留空自动探测；与 ffmpeg 配套使用。">
              <Input
                value={draft.ffprobePath}
                disabled={saving}
                spellCheck={false}
                placeholder="留空自动探测"
                onChange={(event) => update("ffprobePath", event.target.value)}
              />
            </Field>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>无头浏览器</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              供 Web 端和外部程序使用 browser_* 工具；需安装 Playwright Chromium，重启宿主后生效。
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <ToggleRow
            label="启用无头浏览器运行时"
            checked={draft.headlessBrowser}
            disabled={saving}
            onCheckedChange={(checked) => update("headlessBrowser", checked)}
          />
          <Field label="持久化 profile 目录" hint="留空使用临时目录。">
            <Input
              value={draft.headlessBrowserProfile}
              disabled={saving}
              spellCheck={false}
              placeholder="留空使用临时目录"
              onChange={(event) => update("headlessBrowserProfile", event.target.value)}
            />
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>网页搜索与向量检索</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              自定义 SearXNG 兼容搜索端点；向量检索不可用时自动回落到关键词检索。
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="自定义搜索端点" hint="留空使用内置搜索。">
              <Input
                value={draft.searchBaseUrl}
                disabled={saving}
                spellCheck={false}
                placeholder="https://searx.example.com"
                onChange={(event) => update("searchBaseUrl", event.target.value)}
              />
            </Field>
            <Field label="允许内网搜索端点" hint="仅对上方自定义端点生效。">
              <div className="pt-1">
                <Switch
                  checked={draft.searchAllowPrivate}
                  disabled={saving}
                  onCheckedChange={(checked) => update("searchAllowPrivate", checked)}
                  aria-label="允许内网搜索端点"
                />
              </div>
            </Field>
          </div>
          <ToggleRow
            label="启用知识库向量检索"
            description="OpenAI 兼容 embeddings；重启宿主后生效。"
            checked={draft.embeddingEnabled}
            disabled={saving}
            onCheckedChange={(checked) => update("embeddingEnabled", checked)}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="Embeddings 接口地址" hint="留空跟随默认模型供应商。">
              <Input
                value={draft.embeddingBaseUrl}
                disabled={saving}
                spellCheck={false}
                placeholder="https://api.openai.com/v1"
                onChange={(event) => update("embeddingBaseUrl", event.target.value)}
              />
            </Field>
            <Field label="Embeddings 模型" hint="留空默认 text-embedding-3-small。">
              <Input
                value={draft.embeddingModel}
                disabled={saving}
                spellCheck={false}
                placeholder="text-embedding-3-small"
                onChange={(event) => update("embeddingModel", event.target.value)}
              />
            </Field>
            <ApiKeyField
              label="Embeddings API Key"
              value={embeddingKey}
              onChange={setEmbeddingKey}
              hasSaved={view.runtime.hasEmbeddingApiKey}
              clear={clearEmbeddingKey}
              onClear={setClearEmbeddingKey}
              disabled={saving}
            />
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>远程连接</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              P2P 直连让手机/浏览器与这台电脑直接传输数据，节省 Gateway 中转流量；不可用时自动回退中继。
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <ToggleRow
            label="启用 P2P 直连"
            description="默认开启；关闭后仅通过 Gateway 中继访问本机，重启宿主后生效。"
            checked={draft.p2pEnabled}
            disabled={saving}
            onCheckedChange={(checked) => update("p2pEnabled", checked)}
          />
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <div>
            <CardTitle>后台任务与历史</CardTitle>
            <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
              后台自进化会定期扫描失败与纠正记录；历史保留轮数控制 conversation.json 中保留的完整轮数。
            </p>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <ToggleRow
            label="启用后台自进化"
            description="保存后立即重排定时器。"
            checked={draft.selfImprovementEnabled}
            disabled={saving}
            onCheckedChange={(checked) => update("selfImprovementEnabled", checked)}
          />
          <div className="grid gap-4 sm:grid-cols-2">
            <Field label="自进化扫描间隔（分钟）" hint="0.1–1440 分钟。">
              <Input
                type="number"
                min={0.1}
                max={1440}
                step={0.1}
                value={draft.intervalMinutes}
                disabled={saving}
                onChange={(event) => update("intervalMinutes", event.target.value)}
              />
            </Field>
            <Field label="历史保留轮数" hint="20–500 的整数，默认 100。">
              <Input
                type="number"
                min={20}
                max={500}
                step={1}
                value={draft.turnRetention}
                disabled={saving}
                onChange={(event) => update("turnRetention", event.target.value)}
              />
            </Field>
          </div>
        </CardContent>
      </Card>

      <FormError message={error} />
      <FormActions
        dirty={dirty}
        saving={saving}
        submitLabel="保存系统配置"
        onReset={() => {
          setDraft(runtimeDraftFrom(view.runtime));
          setEmbeddingKey("");
          setClearEmbeddingKey(false);
          setError(null);
        }}
      />
    </form>
  );
}
