import { useEffect, useState } from "react";
import type {
  CodeAgentConfigView,
  CodeAgentProviderConfig,
  CodeAgentProviderView,
} from "@hl/contracts";
import { api } from "../../core/index.ts";
import {
  Badge,
  Button,
  ErrorState,
  FieldLabel,
  Input,
  LoadingState,
  Select,
  Switch,
  Textarea,
} from "../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../ui/overlays/index.ts";
import { agentStatusLabel, agentTone, friendlyError } from "./remote-bots-shared.ts";
import { CodeAgentCapabilitiesSection } from "./CodeAgentCapabilitiesSection.tsx";
import {
  AUTH_OPTIONS,
  ENVIRONMENT_OPTIONS,
  PI_PROVIDERS,
  THINKING_OPTIONS,
  envIssues,
  parseEnvDraft,
  withUnknown,
} from "./code-agent-config-helpers.ts";
type ConfigInput = Parameters<typeof api.updateCodeAgentConfig>[1];

export function CodeAgentConfigModal({
  provider,
  onClose,
  onSaved,
}: {
  provider: CodeAgentProviderView;
  onClose: () => void;
  onSaved: () => void;
}) {
  const isPi = provider.provider === "pi";
  const [config, setConfig] = useState<CodeAgentConfigView | null>(null);
  const [envDraft, setEnvDraft] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [mcpNames, setMcpNames] = useState<string[]>([]);
  const [skillNames, setSkillNames] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);
  const [busy, setBusy] = useState<"save" | "clear" | "reset" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);

  useEffect(() => {
    let alive = true;
    void api
      .mcpList()
      .then((view) => {
        if (alive) {
          setMcpNames(
            (view.servers ?? [])
              .filter((server) => server.enabled)
              .map((server) => server.name),
          );
        }
      })
      .catch(() => undefined);
    void api
      .skills()
      .then((view) => {
        if (alive) setSkillNames((view.windows.skills ?? []).map((skill) => skill.name));
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setLoadError(null);
    api
      .codeAgentConfig(provider.provider)
      .then((loaded) => {
        if (!alive) return;
        const env = loaded.extraEnv
          ? Object.entries(loaded.extraEnv)
              .map(([key, value]) => `${key}=${value}`)
              .join("\n")
          : "";
        setConfig(loaded);
        setEnvDraft(env);
        setApiKey("");
        setLoading(false);
      })
      .catch((caught) => {
        if (!alive) return;
        setLoadError(friendlyError(caught, "无法读取执行手配置"));
        setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [provider.provider, reloadKey]);

  const patch = (next: Partial<CodeAgentProviderConfig>): void => {
    setConfig((current) => (current ? { ...current, ...next } : current));
  };

  const textValue = (key: keyof CodeAgentProviderConfig): string => {
    const value = config?.[key];
    return typeof value === "string" ? value : "";
  };

  const problems = envIssues(envDraft);

  async function save(): Promise<void> {
    if (!config || busy) return;
    if (problems.length > 0) {
      setError(problems[0] ?? "环境变量格式不正确");
      return;
    }
    setBusy("save");
    setError(null);
    setNotice(null);
    try {
      const input: ConfigInput = {
        apiKeyRef: config.apiKeyRef,
        baseUrl: config.baseUrl,
        defaultModel: config.defaultModel,
        taskTimeoutSeconds: config.taskTimeoutSeconds,
        idleTimeoutSeconds: config.idleTimeoutSeconds,
        extraEnv: parseEnvDraft(envDraft),
        tools: config.tools ?? null,
        mcpServers: config.mcpServers ?? null,
        skills: config.skills ?? null,
        ...(isPi
          ? { modelProvider: config.modelProvider, thinking: config.thinking }
          : {
              fallbackModel: config.fallbackModel,
              authMethod: config.authMethod,
              internetEnvironment: config.internetEnvironment,
              sandbox: config.sandbox,
            }),
      };
      if (apiKey.trim()) input.apiKey = apiKey.trim();
      const updated = await api.updateCodeAgentConfig(provider.provider, input);
      setConfig(updated);
      setApiKey("");
      setNotice("已保存，新启动的执行手会话生效");
      toast.success("执行手配置已保存");
      onSaved();
    } catch (caught) {
      const message = friendlyError(caught, "保存执行手配置失败");
      setError(message);
      toast.error(message);
    } finally {
      setBusy(null);
    }
  }

  async function clearKey(): Promise<void> {
    if (busy) return;
    setBusy("clear");
    setError(null);
    try {
      const updated = await api.updateCodeAgentConfig(provider.provider, { apiKey: "" });
      setConfig(updated);
      setApiKey("");
      setConfirmClear(false);
      setNotice("已从保管库移除密钥");
      toast.success("已移除保存的密钥");
      onSaved();
    } catch (caught) {
      const message = friendlyError(caught, "移除密钥失败");
      setError(message);
      toast.error(message);
    } finally {
      setBusy(null);
    }
  }

  async function resetConfig(): Promise<void> {
    if (busy) return;
    setBusy("reset");
    setError(null);
    try {
      await api.resetCodeAgentConfig(provider.provider);
      setConfirmReset(false);
      toast.success("已恢复默认配置");
      onSaved();
      onClose();
    } catch (caught) {
      const message = friendlyError(caught, "恢复默认配置失败");
      setError(message);
      toast.error(message);
    } finally {
      setBusy(null);
    }
  }


  return (
    <Modal
      open
      onOpenChange={(open) => {
        if (!open && busy === null) onClose();
      }}
      title={`${provider.label} 配置`}
      description="全局默认值；单个 Bot 可在助理设置的编码助手配置中覆盖。"
      size="lg"
      footer={
        <>
          <Button
            variant="ghost"
            onClick={onClose}
            disabled={busy !== null}
          >
            关闭
          </Button>
          <Button
            variant="secondary"
            onClick={() => setConfirmReset(true)}
            disabled={busy !== null || !config}
          >
            恢复默认
          </Button>
          <Button
            variant="primary"
            loading={busy === "save"}
            disabled={busy !== null || !config || problems.length > 0}
            onClick={() => void save()}
          >
            保存配置
          </Button>
        </>
      }
    >
      {loading && !config ? (
        <LoadingState label="正在读取执行手配置…" />
      ) : loadError && !config ? (
        <ErrorState
          title="无法读取执行手配置"
          message={loadError}
          onRetry={() => setReloadKey((value) => value + 1)}
        />
      ) : config ? (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5">
            <Badge tone={agentTone(provider.status)}>{agentStatusLabel(provider.status)}</Badge>
            {provider.version ? (
              <span className="font-mono text-[11.5px] text-[var(--text-3)]">
                v{provider.version}
              </span>
            ) : null}
            <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--text-3)]">
              {provider.hint ?? "配置会写入本机，密钥加密存进保管库，不落明文"}
            </span>
          </div>

          {notice ? (
            <div className="rounded-xl border border-[color-mix(in_srgb,var(--success)_28%,transparent)] bg-[color-mix(in_srgb,var(--success)_8%,transparent)] px-3 py-2 text-[12px] text-[var(--success)]">
              {notice}
            </div>
          ) : null}
          {error ? <ErrorState title="操作失败" message={error} /> : null}

          <section className="space-y-2 rounded-xl border border-[var(--hairline)] p-3">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-[12.5px] font-semibold text-[var(--text-1)]">凭据</span>
              <Badge tone={config.hasApiKey ? "success" : "neutral"}>
                {config.hasApiKey ? "已配置" : "未配置，沿用 CLI 登录态"}
              </Badge>
              {config.apiKeyLabel ? (
                <span className="text-[11.5px] text-[var(--text-3)]">
                  保管库：{config.apiKeyLabel}
                </span>
              ) : null}
            </div>
            <div className="flex flex-wrap gap-2">
              <Input
                type="password"
                aria-label="API key"
                value={apiKey}
                placeholder={config.hasApiKey ? "留空表示保持不变" : "填入 API key，加密存进保管库"}
                spellCheck={false}
                autoComplete="off"
                onChange={(event) => setApiKey(event.target.value)}
                className="min-w-[220px] flex-1"
              />
              {config.hasApiKey ? (
                <Button
                  variant="danger-ghost"
                  size="sm"
                  loading={busy === "clear"}
                  disabled={busy !== null}
                  onClick={() => setConfirmClear(true)}
                >
                  移除已保存密钥
                </Button>
              ) : null}
            </div>
            <p className="text-[11px] leading-4 text-[var(--text-3)]">
              {isPi
                ? "留空则沿用 pi 自己的登录态；填入后由宿主注入到对应 provider 的环境变量。"
                : "也可在终端运行 codebuddy 扫码登录；API key 与登录态二选一。"}
            </p>
          </section>

          {isPi ? (
            <section className="grid gap-3 rounded-xl border border-[var(--hairline)] p-3 sm:grid-cols-2">
              <div className="sm:col-span-2 text-[12.5px] font-semibold text-[var(--text-1)]">
                模型与推理
              </div>
              <div>
                <FieldLabel htmlFor="ca-model-provider">模型 Provider</FieldLabel>
                <Select
                  id="ca-model-provider"
                  value={textValue("modelProvider")}
                  onChange={(event) => patch({ modelProvider: event.target.value })}
                >
                  {withUnknown(PI_PROVIDERS, textValue("modelProvider")).map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <FieldLabel htmlFor="ca-default-model">默认模型</FieldLabel>
                <Input
                  id="ca-default-model"
                  value={textValue("defaultModel")}
                  onChange={(event) => patch({ defaultModel: event.target.value })}
                  placeholder="留空跟随各 Bot 自己的模型"
                />
              </div>
              <div className="sm:col-span-2">
                <FieldLabel htmlFor="ca-base-url">自定义端点</FieldLabel>
                <Input
                  id="ca-base-url"
                  value={textValue("baseUrl")}
                  onChange={(event) => patch({ baseUrl: event.target.value })}
                  placeholder="https://api.example.com/v1"
                  className="font-mono text-[12px]"
                />
              </div>
              <div className="sm:col-span-2">
                <FieldLabel htmlFor="ca-thinking">思考强度</FieldLabel>
                <Select
                  id="ca-thinking"
                  value={textValue("thinking")}
                  onChange={(event) => patch({ thinking: event.target.value })}
                >
                  {withUnknown(THINKING_OPTIONS, textValue("thinking")).map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              </div>
            </section>
          ) : (
            <section className="grid gap-3 rounded-xl border border-[var(--hairline)] p-3 sm:grid-cols-2">
              <div className="sm:col-span-2 text-[12.5px] font-semibold text-[var(--text-1)]">
                登录与模型
              </div>
              <div>
                <FieldLabel htmlFor="ca-auth-method">登录方式</FieldLabel>
                <Select
                  id="ca-auth-method"
                  value={textValue("authMethod")}
                  onChange={(event) => patch({ authMethod: event.target.value })}
                >
                  {withUnknown(AUTH_OPTIONS, textValue("authMethod")).map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </Select>
              </div>
              <div>
                <FieldLabel htmlFor="ca-internet-env">网络环境</FieldLabel>
                <Select
                  id="ca-internet-env"
                  value={textValue("internetEnvironment")}
                  onChange={(event) => patch({ internetEnvironment: event.target.value })}
                >
                  {withUnknown(ENVIRONMENT_OPTIONS, textValue("internetEnvironment")).map(
                    (option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ),
                  )}
                </Select>
              </div>
              <div>
                <FieldLabel htmlFor="ca-default-model">默认模型</FieldLabel>
                <Input
                  id="ca-default-model"
                  value={textValue("defaultModel")}
                  onChange={(event) => patch({ defaultModel: event.target.value })}
                  placeholder="留空用执行手内置默认"
                />
              </div>
              <div>
                <FieldLabel htmlFor="ca-fallback-model">备用模型</FieldLabel>
                <Input
                  id="ca-fallback-model"
                  value={textValue("fallbackModel")}
                  onChange={(event) => patch({ fallbackModel: event.target.value })}
                  placeholder="主模型不可用时自动切换"
                />
              </div>
              <div className="sm:col-span-2 flex items-center justify-between gap-3 rounded-lg bg-[var(--surface-2)] px-3 py-2">
                <span className="text-[11.5px] text-[var(--text-2)]">命令隔离沙箱</span>
                <Switch
                  checked={Boolean(config.sandbox)}
                  onCheckedChange={(checked) => patch({ sandbox: checked })}
                  aria-label="命令隔离沙箱"
                />
              </div>
            </section>
          )}

          <section className="grid gap-3 rounded-xl border border-[var(--hairline)] p-3 sm:grid-cols-2">
            <div className="sm:col-span-2 text-[12.5px] font-semibold text-[var(--text-1)]">
              任务超时（秒，留空使用默认）
            </div>
            <div>
              <FieldLabel htmlFor="ca-task-timeout">总时长（30–7200）</FieldLabel>
              <Input
                id="ca-task-timeout"
                type="number"
                min={30}
                max={7200}
                value={config.taskTimeoutSeconds ?? ""}
                placeholder="600"
                onChange={(event) =>
                  patch({
                    taskTimeoutSeconds: event.target.value
                      ? Number(event.target.value)
                      : undefined,
                  })
                }
              />
            </div>
            <div>
              <FieldLabel htmlFor="ca-idle-timeout">无进展（30–1800）</FieldLabel>
              <Input
                id="ca-idle-timeout"
                type="number"
                min={30}
                max={1800}
                value={config.idleTimeoutSeconds ?? ""}
                placeholder="180"
                onChange={(event) =>
                  patch({
                    idleTimeoutSeconds: event.target.value
                      ? Number(event.target.value)
                      : undefined,
                  })
                }
              />
            </div>
          </section>

          <CodeAgentCapabilitiesSection
            provider={provider}
            config={config}
            mcpNames={mcpNames}
            skillNames={skillNames}
            onPatch={patch}
          />
          <section className="space-y-2 rounded-xl border border-[var(--hairline)] p-3">
            <div className="text-[12.5px] font-semibold text-[var(--text-1)]">额外环境变量</div>
            <Textarea
              value={envDraft}
              spellCheck={false}
              rows={3}
              placeholder={
                isPi
                  ? "PI_ACP_ENABLE_EMBEDDED_CONTEXT=true"
                  : "HTTPS_PROXY=http://127.0.0.1:7890"
              }
              onChange={(event) => setEnvDraft(event.target.value)}
              className="font-mono text-[12px]"
            />
            <p
              className={
                "text-[11px] leading-4 " +
                (problems.length > 0 ? "text-[var(--danger)]" : "text-[var(--text-3)]")
              }
            >
              {problems.length > 0
                ? problems[0]
                : "每行一个 KEY=value；变量名只能是字母、数字、下划线，不要在这里放密钥。"}
            </p>
          </section>
        </div>
      ) : null}

      <ConfirmDialog
        open={confirmClear}
        onOpenChange={(open) => {
          if (!open && busy === null) setConfirmClear(false);
        }}
        title="移除已保存的 API key？"
        description="只会从保管库移除该执行手的密钥配置，不会影响 CLI 自身登录态。"
        confirmLabel="移除密钥"
        destructive
        busy={busy === "clear"}
        onConfirm={clearKey}
      />
      <ConfirmDialog
        open={confirmReset}
        onOpenChange={(open) => {
          if (!open && busy === null) setConfirmReset(false);
        }}
        title={`恢复 ${provider.label} 的默认配置？`}
        description="会清除该执行手的全局配置与保管库密钥，恢复执行手默认行为。"
        confirmLabel="恢复默认"
        destructive
        busy={busy === "reset"}
        onConfirm={resetConfig}
      />
    </Modal>
  );
}

