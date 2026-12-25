import { useCallback, useEffect, useState } from "react";
import type { RuntimeSettingsPatch, RuntimeSettingsView } from "@hl/contracts";
import { api } from "../../core/index.ts";
import {
  BTN_CLASS,
  CARD_CLASS,
  FIELD_CLASS,
  FormField,
  Notice,
  TextInput,
  ToggleRow,
} from "../app/ui/controls.tsx";

function minutesFromMs(ms: number): string {
  return String(Math.round((ms / 60_000) * 100) / 100);
}

/**
 * 全局设置 → 运行环境：bash/WSL、搜索、向量检索、无头浏览器、后台自进化与历史保留。
 * 配置落在宿主 settings.json；旧环境变量只在对应字段从未保存时作为默认兜底。
 */
export function RuntimeSection(): React.JSX.Element {
  const [, setSaved] = useState<RuntimeSettingsView | null>(null);
  const [draft, setDraft] = useState<RuntimeSettingsView | null>(null);
  const [intervalMinutes, setIntervalMinutes] = useState("5");
  const [embeddingKey, setEmbeddingKey] = useState("");
  const [clearEmbeddingKey, setClearEmbeddingKey] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const settings = await api.settings();
      if (!settings.runtime) {
        setError("当前宿主不支持运行环境配置，请升级宿主后重试");
        return;
      }
      setSaved(settings.runtime);
      setDraft(settings.runtime);
      setIntervalMinutes(minutesFromMs(settings.runtime.selfImprovementIntervalMs));
      setEmbeddingKey("");
      setClearEmbeddingKey(false);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  function update<K extends keyof RuntimeSettingsView>(key: K, value: RuntimeSettingsView[K]): void {
    setDraft((current) => (current ? { ...current, [key]: value } : current));
  }

  async function save(): Promise<void> {
    if (!draft || busy) return;
    const minutes = Number(intervalMinutes);
    if (!Number.isFinite(minutes) || minutes < 0.1 || minutes > 1440) {
      setError("自进化扫描间隔必须在 0.1–1440 分钟之间");
      return;
    }
    if (!Number.isInteger(draft.turnRetention) || draft.turnRetention < 20 || draft.turnRetention > 500) {
      setError("历史保留轮数必须是 20–500 的整数");
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const trimmedKey = embeddingKey.trim();
      const runtime: RuntimeSettingsPatch = {
        bashEnabled: draft.bashEnabled,
        wslDistro: draft.wslDistro.trim(),
        wslKeepAlive: draft.wslKeepAlive,
        bashPath: draft.bashPath.trim(),
        headlessBrowser: draft.headlessBrowser,
        headlessBrowserProfile: draft.headlessBrowserProfile.trim(),
        searchBaseUrl: draft.searchBaseUrl.trim(),
        searchAllowPrivate: draft.searchAllowPrivate,
        embeddingEnabled: draft.embeddingEnabled,
        embeddingBaseUrl: draft.embeddingBaseUrl.trim(),
        embeddingModel: draft.embeddingModel.trim(),
        selfImprovementEnabled: draft.selfImprovementEnabled,
        selfImprovementIntervalMs: Math.max(5_000, Math.min(86_400_000, Math.round(minutes * 60_000))),
        turnRetention: draft.turnRetention,
        ...(trimmedKey ? { embeddingApiKey: trimmedKey } : clearEmbeddingKey ? { embeddingApiKey: null } : {}),
      };
      const next = await api.updateSettings({ runtime });
      if (next.runtime) {
        setSaved(next.runtime);
        setDraft(next.runtime);
        setIntervalMinutes(minutesFromMs(next.runtime.selfImprovementIntervalMs));
      }
      setEmbeddingKey("");
      setClearEmbeddingKey(false);
      setNotice("运行环境配置已保存；无头浏览器与向量检索需重启宿主或桌面端后生效，其余设置立即或下一轮生效。");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <div className="text-[12.5px] text-zinc-500">加载中…</div>;
  if (!draft) {
    return <div className="text-[12.5px] text-rose-600">{error ?? "运行环境配置不可用"}</div>;
  }

  return (
    <div className="space-y-4">
      <Notice message={error} />
      <Notice tone="success" message={notice} />

      <section className={CARD_CLASS}>
        <div className="text-[12.5px] font-medium text-zinc-800">终端与 WSL</div>
        {!draft.bashAvailable ? (
          <Notice tone="warning" message="当前宿主启动时未检测到可用的 bash（Windows 需安装 Git Bash）；启用开关后仍需安装 bash 并重启宿主。" />
        ) : null}
        <ToggleRow
          className="mt-3"
          title="启用 bash 工具"
          description="关闭后不向 Bot 注册 bash 工具；旧环境变量 HL_DESKTOP_BASH=0 作为未保存配置时的默认值"
          checked={draft.bashEnabled}
          disabled={busy}
          label="启用 bash 工具"
          onChange={(next) => update("bashEnabled", next)}
        />
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <FormField label="WSL 发行版（空 = 系统默认）" htmlFor="runtime-wsl-distro">
            <TextInput id="runtime-wsl-distro" value={draft.wslDistro} disabled={busy} spellCheck={false} placeholder="Ubuntu" onChange={(value) => update("wslDistro", value)} />
          </FormField>
          <FormField label="Git Bash 路径（空 = 自动探测）" htmlFor="runtime-bash-path">
            <TextInput id="runtime-bash-path" value={draft.bashPath} disabled={busy} spellCheck={false} placeholder={"C:\\Program Files\\Git\\bin\\bash.exe"} onChange={(value) => update("bashPath", value)} />
          </FormField>
        </div>
        <ToggleRow className="mt-3" title="保持 WSL 常驻" description="进入应用后后台让默认 WSL 发行版保持运行，减少首次访问的冷启动延迟" checked={draft.wslKeepAlive} disabled={busy} label="保持 WSL 常驻" onChange={(next) => update("wslKeepAlive", next)} />
        <p className="mt-2 text-[11.5px] leading-5 text-zinc-500">
          旧环境变量 HL_WSL_DISTRO、HL_BASH_PATH、HL_WSL_KEEPALIVE 仅在未保存配置时作为默认值。
        </p>
      </section>

      <section className={CARD_CLASS}>
        <div className="text-[12.5px] font-medium text-zinc-800">网页搜索与向量检索</div>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <FormField label="自定义搜索端点（SearXNG 兼容 JSON，可留空）" htmlFor="runtime-search-base-url">
            <TextInput
              id="runtime-search-base-url"
              value={draft.searchBaseUrl}
              disabled={busy}
              spellCheck={false}
              placeholder="https://searx.example.com"
              onChange={(value) => update("searchBaseUrl", value)}
            />
          </FormField>
          <ToggleRow align="center" title="允许内网搜索端点" description="仅对上方自定义端点生效" checked={draft.searchAllowPrivate} disabled={busy} label="允许内网搜索端点" onChange={(next) => update("searchAllowPrivate", next)} />
        </div>
        <ToggleRow
          className="mt-4"
          title="启用知识库向量检索"
          description="OpenAI 兼容 embeddings；未配置或不可用时回落到关键词检索（重启宿主后生效）"
          checked={draft.embeddingEnabled}
          disabled={busy}
          label="启用知识库向量检索"
          onChange={(next) => update("embeddingEnabled", next)}
        />
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <FormField label="Embeddings 接口地址（空 = 跟随默认模型供应商）" htmlFor="runtime-embedding-base-url">
            <TextInput
              id="runtime-embedding-base-url"
              value={draft.embeddingBaseUrl}
              disabled={busy}
              spellCheck={false}
              placeholder="https://api.openai.com/v1"
              onChange={(value) => update("embeddingBaseUrl", value)}
            />
          </FormField>
          <FormField label="Embeddings 模型（空 = 默认 text-embedding-3-small）" htmlFor="runtime-embedding-model">
            <TextInput id="runtime-embedding-model" value={draft.embeddingModel} disabled={busy} spellCheck={false} placeholder="text-embedding-3-small" onChange={(value) => update("embeddingModel", value)} />
          </FormField>
          <FormField label="Embeddings API Key" htmlFor="runtime-embedding-key">
            <TextInput
              id="runtime-embedding-key"
              type="password"
              value={embeddingKey}
              disabled={busy}
              autoComplete="new-password"
              placeholder={draft.hasEmbeddingApiKey ? "已配置，留空保持不变" : "未配置，留空则跟随默认模型 Key"}
              onChange={(value) => {
                setEmbeddingKey(value);
                if (value.trim()) setClearEmbeddingKey(false);
              }}
            />
          </FormField>
          <div className="flex items-end pb-2">
            {draft.hasEmbeddingApiKey ? (
              <label className="flex items-center gap-2 text-[12px] text-zinc-600">
                <input
                  type="checkbox"
                  checked={clearEmbeddingKey}
                  disabled={busy || Boolean(embeddingKey.trim())}
                  onChange={(event) => setClearEmbeddingKey(event.target.checked)}
                  className="h-4 w-4 accent-emerald-600"
                />
                清除已保存的 Embeddings Key
              </label>
            ) : (
              <span className="text-[11.5px] text-zinc-500">密钥只保存在宿主的 settings.json，不回传明文。</span>
            )}
          </div>
        </div>
        <p className="mt-2 text-[11.5px] leading-5 text-zinc-500">
          旧环境变量 HL_SEARCH_BASE_URL、HL_SEARCH_ALLOW_PRIVATE、HL_EMBEDDING_* 仅在未保存配置时作为默认值。
        </p>
      </section>

      <section className={CARD_CLASS}>
        <div className="text-[12.5px] font-medium text-zinc-800">无头浏览器（Web / API）</div>
        <ToggleRow
          className="mt-3"
          title="启用无头浏览器运行时"
          description="供 Web 端和外部程序使用 browser_* 工具；需先安装 Playwright Chromium，重启宿主后生效"
          checked={draft.headlessBrowser}
          disabled={busy}
          label="启用无头浏览器运行时"
          onChange={(next) => update("headlessBrowser", next)}
        />
        <FormField label="持久化 profile 目录（可留空）" htmlFor="runtime-headless-profile">
          <TextInput
            id="runtime-headless-profile"
            className={FIELD_CLASS + " mt-3"}
            value={draft.headlessBrowserProfile}
            disabled={busy}
            spellCheck={false}
            placeholder="留空使用临时目录"
            onChange={(value) => update("headlessBrowserProfile", value)}
          />
        </FormField>
        <p className="mt-2 text-[11.5px] leading-5 text-zinc-500">
          旧环境变量 HL_HEADLESS_BROWSER、HL_HEADLESS_BROWSER_PROFILE 仅在未保存配置时作为默认值。
        </p>
      </section>

      <section className={CARD_CLASS}>
        <div className="text-[12.5px] font-medium text-zinc-800">后台任务与历史</div>
        <ToggleRow
          className="mt-3"
          title="启用后台自进化"
          description="定期扫描失败/纠正/性能指标并补复盘，不等待用户新提问；保存后立即重排定时器"
          checked={draft.selfImprovementEnabled}
          disabled={busy}
          label="启用后台自进化"
          onChange={(next) => update("selfImprovementEnabled", next)}
        />
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <FormField label="自进化扫描间隔（分钟，0.1–1440）" htmlFor="runtime-self-improvement-minutes">
            <TextInput id="runtime-self-improvement-minutes" type="number" min={0.1} max={1440} step={0.1} value={intervalMinutes} disabled={busy} onChange={setIntervalMinutes} />
          </FormField>
          <FormField label="历史保留轮数（20–500，默认 100）" htmlFor="runtime-turn-retention" hint="conversation.json 保留最近完整轮数；更早记录仍在日志中，可通过历史弹窗查看。" >
            <TextInput id="runtime-turn-retention" type="number" min={20} max={500} step={1} value={draft.turnRetention} disabled={busy} onChange={(value) => update("turnRetention", Math.round(Number(value) || 0))} />
          </FormField>
        </div>
        <p className="mt-2 text-[11.5px] leading-5 text-zinc-500">
          旧环境变量 HL_SELF_IMPROVEMENT_INTERVAL_MS（≤0 关闭）、HL_TURN_RETENTION 仅在未保存配置时作为默认值。
        </p>
      </section>

      <button type="button" onClick={() => void save()} disabled={busy} className={BTN_CLASS}>
        {busy ? "保存中…" : "保存运行环境配置"}
      </button>
    </div>
  );
}
