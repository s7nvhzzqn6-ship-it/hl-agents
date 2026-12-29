import { useEffect, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderOpen, RotateCw } from "lucide-react";
import type { WorkspaceEnvironment } from "@hl/contracts";
import { api } from "../../../core/index.ts";
import { Button, Card, CardContent, CardHeader, CardTitle, Input, Select } from "../../../ui/kit/index.ts";
import { ConfirmDialog, toast } from "../../../ui/overlays/index.ts";
import { useDirectoryPicker } from "../hooks/use-directory-picker.tsx";
import {
  errorMessage,
  generalDraftFrom,
  generalSchema,
  nativeEnvLabel,
  parseNumber,
  workspaceEnvHint,
  workspaceEnvLabel,
  workspaceEnvOptions,
  workspacePathPlaceholder,
  type GeneralDraft,
} from "../schema.ts";
import { Field, FormActions, FormError, type SectionProps } from "../shared.tsx";

const HOME_KEY = ["home"] as const;

function HomeDirectoryCard() {
  const queryClient = useQueryClient();
  const homeQuery = useQuery({
    queryKey: HOME_KEY,
    queryFn: () => api.home(),
    retry: false,
  });
  const [draft, setDraft] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [relaunchOpen, setRelaunchOpen] = useState(false);

  const saveHome = useMutation({
    mutationFn: (target: string) => api.setHome(target),
    onSuccess: (next) => {
      queryClient.setQueryData(HOME_KEY, next);
      setDraft(next.current || next.defaultPath || "");
      setNotice("配置目录已更新，重启应用后生效。");
      toast.success("配置目录已保存");
    },
    onError: (caught) => toast.error(`保存配置目录失败：${errorMessage(caught)}`),
  });

  const relaunch = useMutation({
    mutationFn: () => api.relaunch(),
    onSuccess: () => toast.success("已请求重启应用"),
    onError: (caught) => toast.error(`重启失败：${errorMessage(caught)}`),
  });

  const homeInfo = homeQuery.data;
  useEffect(() => {
    if (!homeInfo) return;
    setDraft(homeInfo.current || homeInfo.defaultPath || "");
  }, [homeInfo]);

  function submitHome(): void {
    const target = draft.trim();
    if (!target) {
      toast.error("请填写配置目录");
      return;
    }
    if (saveHome.isPending) return;
    saveHome.mutate(target);
  }

  const supported = homeInfo?.supported === true;
  const dirty = Boolean(homeInfo && draft.trim() !== (homeInfo.current || ""));

  return (
    <Card>
      <CardHeader>
        <div>
          <CardTitle>配置目录</CardTitle>
          <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
            配置与数据根目录（web/、bots/、skills/、logs/），默认 ~/.hl，支持 ~ 和相对路径；修改后需重启应用生效。
          </p>
        </div>
      </CardHeader>
      <CardContent className="space-y-3">
        {homeQuery.isError ? (
          <FormError message={`读取配置目录失败：${errorMessage(homeQuery.error)}`} />
        ) : null}
        <div className="flex flex-wrap items-center gap-2">
          <Input
            value={draft}
            aria-label="配置目录"
            spellCheck={false}
            disabled={!supported || saveHome.isPending}
            placeholder={homeInfo?.defaultPath ?? "~/.hl"}
            className="min-w-[200px] flex-1 font-mono text-[12px]"
            onChange={(event) => {
              setDraft(event.target.value);
              setNotice(null);
            }}
          />
          <Button
            type="button"
            variant="secondary"
            size="sm"
            loading={saveHome.isPending}
            disabled={!supported || !homeInfo || !dirty}
            onClick={submitHome}
          >
            保存
          </Button>
        </div>
        <p className="text-[11.5px] leading-4 text-[var(--text-3)]">
          {homeQuery.isError
            ? "无法读取当前配置目录信息。"
            : homeInfo?.supported === false
              ? "当前运行方式不支持在此修改，请使用环境变量 HL_HOME。"
              : "默认 ~/.hl；留空无效。修改后不会移动已有数据，请先把数据移动到新目录。"}
        </p>
        {notice ? (
          <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[color-mix(in_srgb,var(--link)_30%,transparent)] bg-[color-mix(in_srgb,var(--link)_10%,transparent)] px-3 py-2 text-[11.5px] text-[var(--link)]">
            <span className="min-w-0 flex-1">{notice}</span>
            <Button
              type="button"
              variant="outline"
              size="xs"
              icon={<RotateCw size={12} />}
              onClick={() => setRelaunchOpen(true)}
            >
              立即重启
            </Button>
          </div>
        ) : null}
        <ConfirmDialog
          open={relaunchOpen}
          onOpenChange={setRelaunchOpen}
          title="立即重启应用？"
          description="重启会中断正在进行的对话与任务；新的配置目录将在重启后生效。"
          confirmLabel="立即重启"
          destructive
          busy={relaunch.isPending}
          onConfirm={async () => {
            try {
              await relaunch.mutateAsync();
              setRelaunchOpen(false);
            } catch {
              // mutation onError 已提示
            }
          }}
        />
      </CardContent>
    </Card>
  );
}

export function GeneralSection({ view, saving, onSave }: SectionProps) {
  const [draft, setDraft] = useState<GeneralDraft>(() => generalDraftFrom(view));
  const [error, setError] = useState<string | null>(null);
  const { pickDirectory, pickerDialog } = useDirectoryPicker();

  useEffect(() => {
    setDraft(generalDraftFrom(view));
    setError(null);
  }, [
    view.hostName,
    view.maxSteps,
    view.maxToolCalls,
    view.defaultWorkspace,
    view.defaultWorkspaceEnv,
  ]);

  const dirty =
    draft.hostName !== view.hostName ||
    draft.maxSteps.trim() !== String(view.maxSteps) ||
    draft.maxToolCalls.trim() !== String(view.maxToolCalls) ||
    draft.defaultWorkspace !== view.defaultWorkspace ||
    draft.defaultWorkspaceEnv !== view.defaultWorkspaceEnv;

  const envOptions = workspaceEnvOptions(view);
  if (!envOptions.some((option) => option.env === draft.defaultWorkspaceEnv)) {
    envOptions.push({
      env: draft.defaultWorkspaceEnv,
      label: workspaceEnvLabel(draft.defaultWorkspaceEnv, view.hostPlatform),
    });
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (saving) return;
    const maxSteps = parseNumber(draft.maxSteps);
    const maxToolCalls = parseNumber(draft.maxToolCalls);
    if (!Number.isFinite(maxSteps) || !Number.isFinite(maxToolCalls)) {
      setError("步数与工具上限必须是数字");
      return;
    }
    const parsed = generalSchema.safeParse({
      hostName: draft.hostName,
      maxSteps,
      maxToolCalls,
      defaultWorkspace: draft.defaultWorkspace,
      defaultWorkspaceEnv: draft.defaultWorkspaceEnv,
    });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "请检查输入");
      return;
    }
    setError(null);
    try {
      const updated = await onSave({
        hostName: parsed.data.hostName,
        defaultMaxSteps: parsed.data.maxSteps,
        defaultMaxToolCalls: parsed.data.maxToolCalls,
        defaultWorkspace: parsed.data.defaultWorkspace.trim(),
        defaultWorkspaceEnv: parsed.data.defaultWorkspaceEnv,
      });
      setDraft(generalDraftFrom(updated));
    } catch (caught) {
      setError(errorMessage(caught));
    }
  }

  return (
    <div className="space-y-4">
      <form onSubmit={(event) => void handleSubmit(event)} className="space-y-4">
        <Card>
          <CardHeader>
            <div>
              <CardTitle>主机与工作区</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                主机名称会显示在 API 元信息中；工作区设置用于新创建的 Bot。
              </p>
            </div>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <Field label="主机名称" hint="最多 40 个字符。">
              <Input
                value={draft.hostName}
                maxLength={40}
                disabled={saving}
                onChange={(event) => setDraft({ ...draft, hostName: event.target.value })}
              />
            </Field>
            <Field
              label="默认工作区环境"
              hint={workspaceEnvHint(draft.defaultWorkspaceEnv, view.hostPlatform)}
            >
              <Select
                value={draft.defaultWorkspaceEnv}
                disabled={saving || envOptions.length <= 1}
                onChange={(event) =>
                  setDraft({
                    ...draft,
                    defaultWorkspaceEnv: event.target.value as WorkspaceEnvironment,
                  })
                }
              >
                {envOptions.map((option) => (
                  <option key={option.env} value={option.env}>
                    {option.label}
                  </option>
                ))}
              </Select>
            </Field>
            <Field
              label="默认工作目录"
              hint="新 Bot 的初始目录，可留空使用默认值。"
              className="sm:col-span-2"
            >
              <div className="flex gap-2">
                <Input
                  value={draft.defaultWorkspace}
                  spellCheck={false}
                  disabled={saving}
                  className="min-w-0 flex-1 font-mono text-[12px]"
                  placeholder={workspacePathPlaceholder(draft.defaultWorkspaceEnv, view.hostPlatform)}
                  onChange={(event) =>
                    setDraft({ ...draft, defaultWorkspace: event.target.value })
                  }
                />
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  icon={<FolderOpen size={13} />}
                  disabled={saving}
                  onClick={() => {
                    void pickDirectory(
                      draft.defaultWorkspaceEnv,
                      draft.defaultWorkspace,
                      view.hostPlatform,
                    ).then((picked) => {
                      if (picked) setDraft((current) => ({ ...current, defaultWorkspace: picked }));
                    });
                  }}
                >
                  浏览
                </Button>
              </div>
            </Field>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <div>
              <CardTitle>运行默认值</CardTitle>
              <p className="mt-0.5 text-[11.5px] leading-4 text-[var(--text-3)]">
                新 Bot 会继承这些上限；已有 Bot 可在各自配置里调整。
              </p>
            </div>
          </CardHeader>
          <CardContent className="grid gap-4 sm:grid-cols-2">
            <Field label="最多 AI 轮数" hint="1–999 的整数。">
              <Input
                type="number"
                min={1}
                max={999}
                value={draft.maxSteps}
                disabled={saving}
                onChange={(event) => setDraft({ ...draft, maxSteps: event.target.value })}
              />
            </Field>
            <Field label="最多操作步数" hint="0–999 的整数。">
              <Input
                type="number"
                min={0}
                max={999}
                value={draft.maxToolCalls}
                disabled={saving}
                onChange={(event) => setDraft({ ...draft, maxToolCalls: event.target.value })}
              />
            </Field>
          </CardContent>
        </Card>

        <div className="rounded-xl border border-[var(--hairline)] bg-[var(--surface-2)] px-3 py-2.5 text-[11.5px] leading-5 text-[var(--text-3)]">
          宿主平台：{nativeEnvLabel(view.hostPlatform)} · 上下文策略：自动摘要
          {view.wslSupported ? " · 支持 WSL" : ""}
        </div>

        <FormError message={error} />
        <FormActions
          dirty={dirty}
          saving={saving}
          submitLabel="保存通用设置"
          onReset={() => {
            setDraft(generalDraftFrom(view));
            setError(null);
          }}
        />
      </form>

      <HomeDirectoryCard />
      {pickerDialog}
    </div>
  );
}
