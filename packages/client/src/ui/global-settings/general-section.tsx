import type { HomeInfo, SettingsView } from "@hl/protocol";
import type { api } from "../../core/index.ts";
import {
  nativeEnvLabel,
  type VoiceSettings,
  workspaceEnvHint,
  workspaceEnvOptions,
  workspacePathPlaceholder,
} from "../app/helpers.ts";
import { Toggle } from "../dialog-shell.tsx";
import { useDirectoryPicker } from "../use-directory-picker.tsx";

/** 通用默认值：默认模型、步数/工具上限、工作区、主机名与字号 */
export function GeneralSection({
  view,
  saving,
  patch,
  steps,
  onSteps,
  tools,
  onTools,
  workspace,
  onWorkspace,
  workspaceEnv,
  onWorkspaceEnv,
  hostName,
  onHostName,
  fontSize,
  onFontSize,
  uiTheme,
  onTheme,
  voice,
  onVoice,
  onSave,
  home,
  onHome,
  homeInfo,
  homeBusy,
  homeNotice,
  onSaveHome,
  onRelaunch,
}: {
  view: SettingsView | null;
  saving: boolean;
  patch: (input: Parameters<typeof api.updateSettings>[0]) => Promise<boolean>;
  steps: string;
  onSteps: (value: string) => void;
  tools: string;
  onTools: (value: string) => void;
  workspace: string;
  onWorkspace: (value: string) => void;
  workspaceEnv: SettingsView["defaultWorkspaceEnv"];
  onWorkspaceEnv: (value: SettingsView["defaultWorkspaceEnv"]) => void;
  hostName: string;
  onHostName: (value: string) => void;
  fontSize: SettingsView["uiFontSize"];
  onFontSize: (value: SettingsView["uiFontSize"]) => void;
  uiTheme: SettingsView["uiTheme"];
  onTheme: (value: SettingsView["uiTheme"]) => void;
  voice: VoiceSettings;
  onVoice: (value: VoiceSettings) => void;
  onSave: () => void;
  home: string;
  onHome: (value: string) => void;
  homeInfo: HomeInfo | null;
  homeBusy: boolean;
  homeNotice: string | null;
  onSaveHome: () => void;
  onRelaunch: () => void;
}) {
  const { pickDirectory, pickerDialog } = useDirectoryPicker();
  const envOptions = workspaceEnvOptions(view?.hostPlatform, view?.wslSupported);
  return (
  <>
    <section className="rounded-xl bg-black/[0.03] p-4">
      <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
        默认模型
      </div>
      <select
        value={view?.model ?? ""}
        onChange={(event) => void patch({ model: event.target.value })}
        disabled={saving || !view}
        className="mt-2 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 focus:border-black/[0.18] focus:outline-none disabled:opacity-50"
      >
        {(view?.models ?? []).map((entry) => (
          <option key={entry.name} value={entry.name}>
            {entry.name}
          </option>
        ))}
      </select>
      <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">
        新 Bot 默认使用；已有 Bot 在各自配置里选择。
      </p>
    </section>

    <section className="rounded-xl bg-black/[0.03] p-4">
      <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
        运行默认值（新 Bot 继承）
      </div>
      <div className="mt-3 grid grid-cols-2 gap-3">
        <label className="block rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.07]">
          <span className="text-[11px] text-zinc-500">每轮步数</span>
          <input
            type="number"
            min={1}
            max={999}
            value={steps}
            onChange={(event) => onSteps(event.target.value)}
            className="mt-1 h-8 w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[18px] text-zinc-900 focus:outline-none"
          />
        </label>
        <label className="block rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.07]">
          <span className="text-[11px] text-zinc-500">工具调用上限</span>
          <input
            type="number"
            min={0}
            max={200}
            value={tools}
            onChange={(event) => onTools(event.target.value)}
            className="mt-1 h-8 w-full min-w-0 border-0 bg-transparent p-0 font-mono text-[18px] text-zinc-900 focus:outline-none"
          />
        </label>
      </div>
    </section>

    <section className="rounded-xl bg-black/[0.03] p-4">
      <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
        默认工作区
      </div>
      <div className="mt-2">
        {envOptions.length > 1 ? (
          <div className="flex gap-1 rounded-lg bg-black/[0.05] p-1">
            {envOptions.map(({ env, label }) => {
              const active = workspaceEnv === env;
              return (
                <button
                  key={env}
                  type="button"
                  onClick={() => {
                    if (active) return;
                    onWorkspaceEnv(env);
                    onWorkspace("");
                  }}
                  className={`h-7 flex-1 rounded-md text-[11px] transition ${
                    active
                      ? "bg-white font-medium text-zinc-900 shadow-sm"
                      : "text-zinc-500 hover:text-zinc-800"
                  }`}
                >
                  {label}
                </button>
              );
            })}
          </div>
        ) : (
          <div className="text-[11px] text-zinc-500">
            当前宿主：{envOptions[0]?.label ?? nativeEnvLabel(view?.hostPlatform)} 本机环境
          </div>
        )}
      </div>
      <div className="mt-2 flex gap-2">
        <input
          value={workspace}
          onChange={(event) => onWorkspace(event.target.value)}
          spellCheck={false}
          placeholder={workspacePathPlaceholder(workspaceEnv, view?.hostPlatform)}
          className="h-9 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none"
        />
        <button
          type="button"
          onClick={() => {
            void pickDirectory(workspaceEnv, workspace, view?.hostPlatform).then((picked) => {
              if (picked) onWorkspace(picked);
            });
          }}
          className="h-9 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 hover:bg-black/[0.05]"
        >
          浏览
        </button>
      </div>
      <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">
        {workspaceEnvHint(workspaceEnv, view?.hostPlatform)}
        新 Bot 的初始目录，可填写或选择；切换环境后请重新选择。
      </p>
      {pickerDialog}
    </section>

    <section className="rounded-xl bg-black/[0.03] p-4">
      <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
        配置目录
      </div>
      <div className="mt-2 flex items-center gap-2">
        <input
          value={home}
          onChange={(event) => onHome(event.target.value)}
          spellCheck={false}
          disabled={!homeInfo?.supported}
          placeholder={homeInfo?.defaultPath ?? "~/.hl"}
          className="h-9 min-w-0 flex-1 rounded-lg border border-black/[0.08] bg-white px-2.5 font-mono text-[12px] text-zinc-900 placeholder:text-zinc-400 focus:border-black/[0.18] focus:outline-none disabled:opacity-50"
        />
        <button
          type="button"
          onClick={onSaveHome}
          disabled={homeBusy || !homeInfo?.supported}
          className="h-9 shrink-0 rounded-lg border border-black/10 px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-50"
        >
          {homeBusy ? "保存中…" : "保存"}
        </button>
      </div>
      <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">
        配置与数据根目录（web/、bots/、skills/、logs/），默认 ~/.hl，支持 ~
        和相对路径。修改后需重启应用生效。
        {homeInfo?.supported ? null : " Web 版请用环境变量 HL_HOME 修改。"}
      </p>
      {homeNotice ? (
        <div className="mt-2 flex items-center gap-2 text-[11px] text-sky-700">
          <span>{homeNotice}</span>
          <button
            type="button"
            onClick={onRelaunch}
            className="rounded-lg border border-sky-700/30 bg-white/70 px-2 py-1 text-[11px] text-sky-800 transition hover:bg-white"
          >
            立即重启
          </button>
        </div>
      ) : null}
    </section>

    <section className="rounded-xl bg-black/[0.03] p-4">
      <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
        主机名称
      </div>
      <input
        value={hostName}
        onChange={(event) => onHostName(event.target.value)}
        maxLength={40}
        className="mt-2 h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2.5 text-[13px] text-zinc-900 focus:border-black/[0.18] focus:outline-none"
      />
      <p className="mt-1.5 text-[11px] leading-4 text-zinc-500">
        显示在「关于」与 API 元信息里。
      </p>
    </section>

    <section className="rounded-xl bg-black/[0.03] p-4">
      <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
        界面字号
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2">
        {[
          { value: "sm" as const, label: "标准" },
          { value: "md" as const, label: "较大" },
          { value: "lg" as const, label: "特大" },
        ].map((option) => (
          <button
            key={option.value}
            type="button"
            onClick={() => {
              onFontSize(option.value);
              void patch({ uiFontSize: option.value });
            }}
            disabled={saving}
            className={
              "rounded-xl px-3 py-2.5 text-[12px] transition disabled:opacity-40 " +
              (fontSize === option.value
                ? "bg-white font-medium text-zinc-900 ring-1 ring-black/[0.12] shadow-sm"
                : "bg-white/60 text-zinc-600 ring-1 ring-black/[0.06] hover:bg-white")
            }
          >
            {option.label}
          </button>
        ))}
      </div>
      <p className="mt-2 text-[11px] leading-4 text-zinc-500">
        同时作用于电脑和手机，选中即保存。标准为当前大小，较大约 +8%，特大 约 +16%。
      </p>
    </section>

    <section className="rounded-xl bg-black/[0.03] p-4">
      <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
        界面主题
      </div>
      <div className="mt-3 grid grid-cols-3 gap-2">
        {[
          { value: "light" as const, label: "浅色" },
          { value: "dark" as const, label: "深色" },
          { value: "system" as const, label: "跟随系统" },
        ].map((option) => (
          <button
            key={option.value}
            type="button"
            onClick={() => onTheme(option.value)}
            disabled={saving}
            className={
              "rounded-xl px-3 py-2.5 text-[12px] transition disabled:opacity-40 " +
              (uiTheme === option.value
                ? "bg-white font-medium text-zinc-900 ring-1 ring-black/[0.12] shadow-sm"
                : "bg-white/60 text-zinc-600 ring-1 ring-black/[0.06] hover:bg-white")
            }
          >
            {option.label}
          </button>
        ))}
      </div>
      <p className="mt-2 text-[11px] leading-4 text-zinc-500">
        选中即保存。深色模式会同时调整桌面端标题栏；跟随系统会随操作系统切换。
      </p>
    </section>

    <section className="rounded-xl bg-black/[0.03] p-4">
      <div className="text-[10px] font-medium uppercase tracking-[0.14em] text-zinc-500">
        语音
      </div>
      <div className="mt-3 space-y-3">
        <label className="flex items-center justify-between gap-3 rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.06]">
          <span>
            <span className="block text-[12px] font-medium text-zinc-700">语音输入</span>
            <span className="mt-0.5 block text-[10.5px] text-zinc-500">
              在输入框显示麦克风按钮，使用浏览器语音识别
            </span>
          </span>
          <Toggle
            checked={voice.input}
            label="语音输入"
            onChange={(next) => onVoice({ ...voice, input: next })}
          />
        </label>
        <label className="flex items-center justify-between gap-3 rounded-xl bg-white px-3 py-2.5 ring-1 ring-black/[0.06]">
          <span>
            <span className="block text-[12px] font-medium text-zinc-700">朗读回复</span>
            <span className="mt-0.5 block text-[10.5px] text-zinc-500">
              在每条助手回复上显示朗读按钮
            </span>
          </span>
          <Toggle
            checked={voice.output}
            label="朗读回复"
            onChange={(next) => onVoice({ ...voice, output: next })}
          />
        </label>
      </div>
      <p className="mt-2 text-[11px] leading-4 text-zinc-500">
        语音功能依赖浏览器支持；设置只保存在本机。
      </p>
    </section>

    <button
      type="button"
      onClick={onSave}
      disabled={saving || !view}
      className="h-9 w-full rounded-lg bg-zinc-900 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40 sm:w-auto sm:px-4"
    >
      {saving ? "保存中" : "保存通用配置"}
    </button>
  </>
  );
}
