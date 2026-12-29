import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  CodeAgentConfigView,
  CodeAgentProviderConfig,
  CodeAgentProviderView,
} from "@hl/contracts";
import { api } from "../../../core/index.ts";
import { Button, ErrorState, Input, LoadingState, Textarea } from "../../../ui/kit/index.ts";
import { ConfirmDialog, Modal, toast } from "../../../ui/overlays/index.ts";
import { errorMessage } from "../schema.ts";
import { ApiKeyField, Field, Notice } from "../shared.tsx";
import {
  BuddySection,
  CapabilitiesSection,
  PI_KEY_ENV,
  PiModelSection,
  type CapabilityField,
} from "./CodeAgentConfigSections.tsx";

type CodeAgentConfigUpdate = Parameters<typeof api.updateCodeAgentConfig>[1];

function parseEnvDraft(value: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of value.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const index = trimmed.indexOf("=");
    if (index <= 0) continue;
    const key = trimmed.slice(0, index).trim();
    if (key) env[key] = trimmed.slice(index + 1).trim();
  }
  return env;
}

function envDraftFrom(config: CodeAgentConfigView): string {
  return config.extraEnv
    ? Object.entries(config.extraEnv)
        .map(([key, value]) => `${key}=${value}`)
        .join("\n")
    : "";
}

function envIssues(value: string): string[] {
  const issues: string[] = [];
  value.split("\n").forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    const eq = line.indexOf("=");
    if (eq <= 0) {
      issues.push(`第 ${index + 1} 行不是 KEY=value 格式`);
      return;
    }
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
      issues.push(`第 ${index + 1} 行变量名不合法：${key || "（空）"}`);
      return;
    }
    if (!line.slice(eq + 1).trim()) issues.push(`第 ${index + 1} 行缺少值`);
  });
  return issues;
}

function signature(
  config: CodeAgentConfigView,
  envDraft: string,
  apiKey: string,
  taskTimeout: string,
  idleTimeout: string,
): string {
  return JSON.stringify([
    config.apiKeyRef ?? "",
    config.modelProvider ?? "",
    config.baseUrl ?? "",
    config.defaultModel ?? "",
    taskTimeout,
    idleTimeout,
    config.fallbackModel ?? "",
    config.thinking ?? "",
    config.authMethod ?? "",
    config.internetEnvironment ?? "",
    config.sandbox ?? null,
    config.tools ?? null,
    config.mcpServers ?? null,
    config.skills ?? null,
    envDraft,
    apiKey,
  ]);
}

function parseTimeout(raw: string, label: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 30) {
    throw new Error(`${label}需为不小于 30 的秒数`);
  }
  return Math.floor(value);
}

export function CodeAgentConfigModal({
  provider,
  onClose,
  onSaved,
}: {
  provider: CodeAgentProviderView;
  onClose: () => void;
  onSaved: () => void;
}) {
  const queryClient = useQueryClient();
  const configKey = ["settings", "code-agent-config", provider.provider] as const;
  const configQuery = useQuery({
    queryKey: configKey,
    queryFn: () => api.codeAgentConfig(provider.provider),
    retry: false,
  });
  const mcpQuery = useQuery({
    queryKey: ["settings", "code-agent-mcp"],
    queryFn: () => api.mcpList(),
    retry: false,
  });
  const skillsQuery = useQuery({
    queryKey: ["settings", "code-agent-skills"],
    queryFn: () => api.skills(),
    retry: false,
  });

  const [config, setConfig] = useState<CodeAgentConfigView | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [clearKey, setClearKey] = useState(false);
  const [envDraft, setEnvDraft] = useState("");
  const [taskTimeout, setTaskTimeout] = useState("");
  const [idleTimeout, setIdleTimeout] = useState("");
  const [snapshot, setSnapshot] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [closeAsk, setCloseAsk] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);

  useEffect(() => {
    const loaded = configQuery.data;
    if (!loaded) return;
    const env = envDraftFrom(loaded);
    const task = loaded.taskTimeoutSeconds !== undefined ? String(loaded.taskTimeoutSeconds) : "";
    const idle = loaded.idleTimeoutSeconds !== undefined ? String(loaded.idleTimeoutSeconds) : "";
    setConfig(loaded);
    setEnvDraft(env);
    setApiKey("");
    setClearKey(false);
    setTaskTimeout(task);
    setIdleTimeout(idle);
    setSnapshot(signature(loaded, env, "", task, idle));
    setError(null);
  }, [configQuery.data]);

  const saveMutation = useMutation({
    mutationFn: (input: CodeAgentConfigUpdate) =>
      api.updateCodeAgentConfig(provider.provider, input),
    onSuccess: (updated) => {
      queryClient.setQueryData(configKey, updated);
      const env = envDraftFrom(updated);
      const task = updated.taskTimeoutSeconds !== undefined ? String(updated.taskTimeoutSeconds) : "";
      const idle = updated.idleTimeoutSeconds !== undefined ? String(updated.idleTimeoutSeconds) : "";
      setConfig(updated);
      setEnvDraft(env);
      setApiKey("");
      setClearKey(false);
      setTaskTimeout(task);
      setIdleTimeout(idle);
      setSnapshot(signature(updated, env, "", task, idle));
      setError(null);
      toast.success("执行手配置已保存，新启动的会话生效");
      onSaved();
      onClose();
    },
    onError: (caught) => setError(errorMessage(caught)),
  });

  const resetMutation = useMutation({
    mutationFn: () => api.resetCodeAgentConfig(provider.provider),
    onSuccess: (updated) => {
      queryClient.setQueryData(configKey, updated);
      toast.success("已恢复执行手默认配置");
      onSaved();
      onClose();
    },
    onError: (caught) => {
      setError(errorMessage(caught));
      setResetOpen(false);
    },
  });

  const isPi = provider.provider === "pi";
  const dirty =
    config !== null &&
    snapshot !== null &&
    signature(config, envDraft, apiKey, taskTimeout, idleTimeout) !== snapshot;
  const problems = envIssues(envDraft);
  const envCount = Object.keys(parseEnvDraft(envDraft)).length;
  const modelProvider = typeof config?.modelProvider === "string" ? config.modelProvider : "";
  const keyEnv = PI_KEY_ENV[modelProvider] ?? "DEEPSEEK_API_KEY";

  const mcpNames = (mcpQuery.data?.servers ?? [])
    .filter((server) => server.enabled)
    .map((server) => server.name);
  const skillNames = (skillsQuery.data?.windows.skills ?? []).map((skill) => skill.name);

  function setField(key: keyof CodeAgentProviderConfig, value: string | boolean): void {
    setConfig((current) =>
      current ? ({ ...current, [key]: value } as CodeAgentConfigView) : current,
    );
  }

  function setCapability(field: CapabilityField, value: string[] | undefined): void {
    setConfig((current) =>
      current ? ({ ...current, [field]: value } as CodeAgentConfigView) : current,
    );
  }

  function requestClose(): void {
    if (dirty) {
      setCloseAsk(true);
      return;
    }
    onClose();
  }

  async function submit(): Promise<void> {
    if (!config || saveMutation.isPending) return;
    if (problems.length > 0) {
      setError(problems[0] ?? "环境变量格式不正确");
      return;
    }
    let taskValue: number | undefined;
    let idleValue: number | undefined;
    try {
      taskValue = parseTimeout(taskTimeout, "任务总时长");
      idleValue = parseTimeout(idleTimeout, "无进展超时");
    } catch (caught) {
      setError(errorMessage(caught));
      return;
    }
    const input: CodeAgentConfigUpdate = {
      apiKeyRef: config.apiKeyRef ?? "",
      baseUrl: config.baseUrl ?? "",
      defaultModel: config.defaultModel ?? "",
      taskTimeoutSeconds: taskValue,
      idleTimeoutSeconds: idleValue,
      extraEnv: parseEnvDraft(envDraft),
      tools: config.tools ?? null,
      mcpServers: config.mcpServers ?? null,
      skills: config.skills ?? null,
      ...(isPi
        ? { modelProvider: config.modelProvider ?? "", thinking: config.thinking ?? "" }
        : {
            fallbackModel: config.fallbackModel ?? "",
            authMethod: config.authMethod ?? "",
            internetEnvironment: config.internetEnvironment ?? "",
            sandbox: Boolean(config.sandbox),
          }),
    };
    if (apiKey.trim()) input.apiKey = apiKey.trim();
    else if (clearKey) input.apiKey = "";
    setError(null);
    saveMutation.mutate(input);
  }

  return (
    <>
      <Modal
        open
        onOpenChange={(open) => {
          if (!open) requestClose();
        }}
        title={`${provider.label} 配置`}
        description="全局默认值；单个 Bot 可在各自配置里覆盖"
        size="lg"
        footer={
          config ? (
            <>
              <Button
                variant="ghost"
                className="min-h-10 sm:min-h-8"
                disabled={saveMutation.isPending}
                onClick={() => setResetOpen(true)}
              >
                恢复默认
              </Button>
              <Button
                variant="secondary"
                className="min-h-10 sm:min-h-8"
                disabled={saveMutation.isPending}
                onClick={requestClose}
              >
                取消
              </Button>
              <Button
                variant="primary"
                className="min-h-10 sm:min-h-8"
                loading={saveMutation.isPending}
                disabled={!dirty || saveMutation.isPending || problems.length > 0}
                onClick={() => void submit()}
              >
                保存配置
              </Button>
            </>
          ) : undefined
        }
      >
        {configQuery.isError ? (
          <ErrorState
            title="无法加载执行手配置"
            message={errorMessage(configQuery.error)}
            onRetry={() => void configQuery.refetch()}
          />
        ) : !config ? (
          <LoadingState label="正在加载执行手配置…" />
        ) : (
          <div className="space-y-4">
            {config.updatedAt ? (
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11.5px] text-[var(--text-3)]">
                <span>上次保存：{new Date(config.updatedAt).toLocaleString()}</span>
                <span>{config.effective ? "已在运行实例中生效" : "配置已落盘，新会话生效"}</span>
              </div>
            ) : null}
            {provider.status === "needs-auth" ? (
              <Notice tone="warning">
                先在终端运行 <code className="font-mono">{provider.provider}</code>
                {isPi ? " 完成登录" : " 扫码登录"}，或直接填写 API key。两者二选一即可。
              </Notice>
            ) : null}

            <section className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3.5">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[13px] font-medium text-[var(--text-1)]">凭据</span>
                <span className="rounded-full bg-[var(--surface-3)] px-1.5 py-0.5 text-[11px] text-[var(--text-2)]">
                  {config.hasApiKey ? "已配置" : "未配置，沿用 CLI 登录态"}
                </span>
              </div>
              {config.apiKeyLabel ? (
                <div className="mt-1 text-[11.5px] text-[var(--text-3)]">
                  保管库条目：{config.apiKeyLabel}
                </div>
              ) : null}
              <div className="mt-2">
                <ApiKeyField
                  label="API Key"
                  value={apiKey}
                  onChange={setApiKey}
                  hasSaved={config.hasApiKey}
                  clear={clearKey}
                  onClear={setClearKey}
                  disabled={saveMutation.isPending}
                />
              </div>
              <p className="mt-1.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                {isPi
                  ? `留空沿用 pi 自己的登录态；填入后由宿主注入 ${keyEnv}。`
                  : "也可在终端运行 codebuddy 扫码登录；API key 与登录态二选一。"}
              </p>
            </section>

            {isPi ? (
              <PiModelSection
                config={config}
                disabled={saveMutation.isPending}
                onFieldChange={setField}
              />
            ) : (
              <BuddySection
                config={config}
                disabled={saveMutation.isPending}
                onFieldChange={setField}
              />
            )}

            <section className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3.5">
              <div className="text-[13px] font-medium text-[var(--text-1)]">任务超时</div>
              <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                长编译或大仓库任务可以调大；留空使用执行手默认值。
              </div>
              <div className="mt-3 grid gap-3 sm:grid-cols-2">
                <Field label="总时长（秒）" hint="默认 600 秒，范围 30–7200。">
                  <Input
                    type="number"
                    min={30}
                    max={7200}
                    value={taskTimeout}
                    disabled={saveMutation.isPending}
                    placeholder="600"
                    onChange={(event) => setTaskTimeout(event.target.value)}
                  />
                </Field>
                <Field label="无进展（秒）" hint="默认 180 秒，范围 30–1800。">
                  <Input
                    type="number"
                    min={30}
                    max={1800}
                    value={idleTimeout}
                    disabled={saveMutation.isPending}
                    placeholder="180"
                    onChange={(event) => setIdleTimeout(event.target.value)}
                  />
                </Field>
              </div>
            </section>

            <CapabilitiesSection
              provider={provider}
              config={config}
              disabled={saveMutation.isPending}
              mcpNames={mcpNames}
              skillNames={skillNames}
              onCapabilityChange={setCapability}
            />

            <section className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] p-3.5">
              <div className="text-[13px] font-medium text-[var(--text-1)]">
                额外环境变量
                {envCount > 0 ? (
                  <span className="ml-1 font-normal text-[var(--text-3)]">（{envCount} 个）</span>
                ) : null}
              </div>
              <div className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                {isPi
                  ? "追加给 pi 的进程环境变量，例如打开内嵌上下文。"
                  : "追加给 CodeBuddy 的进程环境变量，例如代理或企业网关。"}
              </div>
              <div className="mt-3">
                <Textarea
                  value={envDraft}
                  spellCheck={false}
                  rows={3}
                  disabled={saveMutation.isPending}
                  className="font-mono text-[12px]"
                  placeholder={
                    isPi ? "PI_ACP_ENABLE_EMBEDDED_CONTEXT=true" : "HTTPS_PROXY=http://127.0.0.1:7890"
                  }
                  onChange={(event) => setEnvDraft(event.target.value)}
                />
                {problems.length > 0 ? (
                  <p className="mt-1 text-[11.5px] text-[var(--danger)]">{problems[0]}</p>
                ) : (
                  <p className="mt-1 text-[11.5px] text-[var(--text-3)]">
                    每行一个 KEY=value；变量名只能是字母、数字、下划线，不要在这里放密钥。
                  </p>
                )}
              </div>
            </section>

            {error ? <Notice tone="danger">{error}</Notice> : null}
          </div>
        )}
      </Modal>

      <ConfirmDialog
        open={closeAsk}
        onOpenChange={setCloseAsk}
        title="放弃未保存的修改？"
        description="关闭后本次修改将丢失。"
        confirmLabel="放弃修改"
        destructive
        onConfirm={() => {
          setCloseAsk(false);
          onClose();
        }}
      />

      <ConfirmDialog
        open={resetOpen}
        onOpenChange={(open) => {
          if (!resetMutation.isPending) setResetOpen(open);
        }}
        title="恢复执行手默认配置？"
        description="将清除该执行手的全局 API Key 引用、模型端点与能力白名单配置，此操作不可撤销。"
        confirmLabel="恢复默认"
        destructive
        busy={resetMutation.isPending}
        onConfirm={() => resetMutation.mutate()}
      />
    </>
  );
}
