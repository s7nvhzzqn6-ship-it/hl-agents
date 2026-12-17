import { useCallback, useEffect, useState } from "react";
import {
  DEFAULT_COMPUTER_SETTINGS,
  type ComputerDoctorView,
  type ComputerStatusView,
  type ComputerUseMode,
  type ComputerUseSettingsView,
} from "@hl/protocol";
import { api } from "../../core/index.ts";

const MODE_LABEL: Record<ComputerUseMode, string> = {
  disabled: "已禁用",
  readonly: "只读",
  "dry-run": "干跑（不落地）",
  guide: "引导（只讲解不动手）",
  background: "后台注入（不抢前台）",
  manual: "手动批准",
  auto: "自动",
};

const MODE_HINT: Record<ComputerUseMode, string> = {
  disabled: "不向主模型提供 computer_task 委派工具，聊天中看不到、也调用不了。",
  readonly: "只允许截图、控件快照、窗口列表、读光标与等待；点击、输入、窗口操作都会被拒绝。",
  "dry-run": "与只读类似，但会明确回报模型“将执行哪些动作”，不实际注入键鼠；用于演练和验证计划。",
  guide: "只读取屏幕与控件并在对话中指导用户操作，不注入任何键鼠事件。",
  background: "后台注入：通过控件动作直接操作目标应用，不移动系统指针、不抢焦点；坐标点击会被拒绝。",
  manual: "有副作用的操作需要用户在对话框输入 /computer 批准当前 Bot；截图等观测默认可用。",
  auto: "子代理可直接调用全部 computer_* 工具，无需逐会话批准；仍受急停热键与接管提示条保护。",
};

const STOP_REASON_LABEL: Record<string, string> = {
  timeout: "接管超时自动急停",
  hotkey: "用户按下了停止热键",
  button: "用户点了提示条上的停止按钮",
  tool: "调用了 computer_stop 硬停止",
  external: "收到外部停止请求",
  error: "提示条进程异常退出",
};

const FIELD_CLASS =
  "w-full rounded-lg border border-black/10 bg-white px-2.5 py-2 text-[13px] outline-none focus:border-emerald-500";

/**
 * 全局设置 → 电脑操作。
 * 控制是否向模型提供 computer_task 委派工具、运行模式、接管提示条与急停；
 * 本机 Bot 使用 Windows 后端，远端 SSH 工作区的 Bot 使用远端 Linux 桌面后端。
 */
export function ComputerSection({
  active,
  onChanged,
}: {
  active?: boolean;
  onChanged?: () => void;
}): React.JSX.Element {
  const [saved, setSaved] = useState<ComputerUseSettingsView | null>(null);
  const [draft, setDraft] = useState<ComputerUseSettingsView | null>(null);
  const [status, setStatus] = useState<ComputerStatusView | null>(null);
  const [doctor, setDoctor] = useState<ComputerDoctorView | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // 速度倍数允许输入 1.1 / 1.2 这类小数，用字符串草稿避免受控 number 输入框丢小数点
  const [speedText, setSpeedText] = useState(String(DEFAULT_COMPUTER_SETTINGS.inputSpeed));

  const load = useCallback(async () => {
    try {
      const [settings, nextStatus] = await Promise.all([
        api.settings(),
        api.computerStatus("main"),
      ]);
      // 连接旧版远程 host 时响应可能没有 computer 字段或新字段：按默认值补齐后再展示
      const computer: ComputerUseSettingsView = {
        ...DEFAULT_COMPUTER_SETTINGS,
        ...(settings.computer ?? {}),
      };
      setSaved(computer);
      setDraft(computer);
      setSpeedText(String(computer.inputSpeed));
      setStatus(nextStatus);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void load();
  }, [active, load]);

  const refreshStatus = useCallback(async () => {
    try {
      setStatus(await api.computerStatus("main"));
    } catch {
      // 状态刷新失败不打断保存结果
    }
  }, []);

  const dirty = Boolean(saved && draft && JSON.stringify(saved) !== JSON.stringify(draft));

  async function save() {
    if (!draft || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await api.updateSettings({ computer: draft });
      const merged: ComputerUseSettingsView = {
        ...DEFAULT_COMPUTER_SETTINGS,
        ...(next.computer ?? draft),
      };
      setSaved(merged);
      setDraft(merged);
      setSpeedText(String(merged.inputSpeed));
      await refreshStatus();
      setNotice("电脑操作设置已保存，下一轮对话起生效。");
      onChanged?.();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function runDoctor() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setDoctor(await api.computerDoctor());
      await refreshStatus();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function clearStop() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      setStatus(await api.computerClearStop("main"));
      setNotice("已清除急停标记；已批准的 Bot 可以直接继续使用。");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  if (!draft) {
    return (
      <div className="text-[13px] text-zinc-500">{error ?? "加载中…"}</div>
    );
  }

  const update = <K extends keyof ComputerUseSettingsView>(
    key: K,
    value: ComputerUseSettingsView[K],
  ): void => {
    setDraft((current) => (current ? { ...current, [key]: value } : current));
  };

  const updateNumber = (key: keyof ComputerUseSettingsView, raw: string): void => {
    const parsed = Number(raw);
    if (!Number.isFinite(parsed)) return;
    setDraft((current) => (current ? { ...current, [key]: parsed } : current));
  };

  const updateSpeed = (raw: string): void => {
    setSpeedText(raw);
    const parsed = Number(raw);
    if (!raw.trim() || !Number.isFinite(parsed)) return;
    setDraft((current) => (current ? { ...current, inputSpeed: parsed } : current));
  };

  const supported = status?.supported ?? true;

  return (
    <div className="flex flex-col gap-4 text-[13px] text-zinc-700">
      {error ? (
        <div className="rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
          {error}
        </div>
      ) : null}
      {notice ? (
        <div className="rounded-lg border border-emerald-500/25 bg-emerald-500/10 px-3 py-2 text-[12px] text-emerald-700">
          {notice}
        </div>
      ) : null}

      <section className="rounded-xl bg-white p-4 ring-1 ring-black/[0.06]">
        <div className="mb-1 flex items-center justify-between gap-3">
          <h3 className="text-[14px] font-semibold text-zinc-900">电脑操作（computer_task 子代理）</h3>
          <span className="inline-flex items-center gap-1.5 text-[12px] text-zinc-500">
            <span
              className={`inline-block h-2 w-2 rounded-full ${
                status?.mode === "disabled" || !status
                  ? "bg-zinc-400"
                  : status.stopped
                    ? "bg-rose-500"
                    : status.mode === "auto"
                      ? "bg-emerald-500"
                      : "bg-blue-500"
              }`}
            />
            {status ? MODE_LABEL[status.mode] : "…"}
          </span>
        </div>
        <p className="mb-4 leading-relaxed text-zinc-500">
          让 Agent 看屏幕、点鼠标、敲键盘，并按控件名称操作：主模型只看到一个{" "}
          <code className="rounded bg-black/[0.05] px-1">computer_task</code> 工具，实际桌面动作由独立子代理在隔离上下文中执行{" "}
          <code className="rounded bg-black/[0.05] px-1">computer_*</code> 工具，只把最终结果返回主对话；子代理的执行步骤可在「执行详情」中查看，中间截图与交互不会进入主 Bot 历史。
          本机 Bot 使用 Windows 自带 PowerShell + GDI + SendInput + UI Automation；工作区设为
          SSH 远端的 Bot 会自动改为操作对应 Linux 主机的桌面（GNOME Wayland / X11，经 SSH 执行
          gnome-screenshot、uinput 与 AT-SPI），不依赖原生模块，也不调用外部服务。
        </p>
        {status?.error ? (
          <div className="mb-3 rounded-lg border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700">
            {status.error}
          </div>
        ) : null}
        {!supported && !status?.error ? (
          <div className="mb-3 rounded-lg border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-[12px] text-amber-700">
            当前宿主平台为 {status?.platform ?? "未知"}：本机电脑操作仅支持 Windows；远端 Linux 桌面需把 Bot 的工作区设为 SSH 远端连接。
          </div>
        ) : null}

        <div className="mb-3">
          <label className="mb-1.5 block font-medium" htmlFor="computer-mode">
            运行模式
          </label>
          <select
            id="computer-mode"
            value={draft.mode}
            disabled={busy}
            onChange={(event) => update("mode", event.target.value as ComputerUseMode)}
            className={FIELD_CLASS}
          >
            <option value="disabled">已禁用（不向模型提供任何电脑工具）</option>
            <option value="readonly">只读（仅观测：截图 / 控件树 / 窗口列表 / 等待）</option>
            <option value="dry-run">干跑（只报告将执行的动作，不实际注入键鼠）</option>
            <option value="guide">引导（只讲解步骤，不操作电脑）</option>
            <option value="background">后台注入（只做控件操作，不移动指针、不抢焦点）</option>
            <option value="manual">手动批准（需在对话输入 /computer 批准当前 Bot）</option>
            <option value="auto">自动（模型可直接调用全部工具）</option>
          </select>
          <p className="mt-1 text-[12px] leading-5 text-zinc-500">{MODE_HINT[draft.mode]}</p>
        </div>

        <div className="mb-3">
          <label className="mb-1.5 block font-medium" htmlFor="computer-tool-mode">
            工具分档
          </label>
          <select
            id="computer-tool-mode"
            value={draft.toolMode}
            disabled={busy}
            onChange={(event) =>
              update("toolMode", event.target.value as ComputerUseSettingsView["toolMode"])
            }
            className={FIELD_CLASS}
          >
            <option value="all">全部 26 个工具</option>
            <option value="lite">常用精简（截图、控件树、点击输入滚动、等待、停止等）</option>
          </select>
          <p className="mt-1 text-[12px] text-zinc-500">
            精简档可减少工具定义占用的上下文；需要控件级操作时切回全部。
          </p>
        </div>

        <div className="rounded-lg bg-zinc-50 px-3 py-2.5 text-[12px] leading-5 text-zinc-600">
          {status?.target === "remote" ? (
            <div className="mb-1">
              目标：远端 Linux 桌面{status.remoteConnectionId ? `（连接 ${status.remoteConnectionId}）` : ""}
              ；桌面锁屏时输入类工具会拒绝执行。
            </div>
          ) : null}
          <div>
            急停：{status?.stopped ? (
              <span className="text-rose-600">
                已急停（{STOP_REASON_LABEL[status.stopReason ?? ""] ?? status.stopReason ?? "未知原因"}）
              </span>
            ) : (
              "未急停"
            )}
            ；接管提示条：{status?.guardRunning ? "运行中" : "未运行"}
            {typeof status?.sessionLocked === "boolean"
              ? `；远端桌面：${status.sessionLocked ? "已锁屏" : "未锁屏"}`
              : null}
          </div>
          <div className="mt-1">
            手动批准模式下在对话框输入 <code className="rounded bg-black/[0.06] px-1">/computer</code>{" "}
            批准或撤销当前 Bot；急停后输入一次即可恢复。
          </div>
          <div className="mt-2 flex flex-wrap gap-2">
            <button
              type="button"
              disabled={busy || !status?.stopped}
              onClick={() => void clearStop()}
              className="rounded-md border border-black/10 px-2.5 py-1 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
            >
              清除急停
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void runDoctor()}
              className="rounded-md border border-black/10 px-2.5 py-1 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
            >
              检测环境
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void refreshStatus()}
              className="rounded-md border border-black/10 px-2.5 py-1 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40"
            >
              刷新状态
            </button>
          </div>
          {doctor ? (
            <div className="mt-2 rounded-md bg-white px-2.5 py-2 ring-1 ring-black/[0.06]">
              {doctor.supported ? (
                doctor.platform === "linux" || doctor.os || doctor.atspi !== undefined ? (
                  <>
                    {doctor.os ? <div>系统：{doctor.os}</div> : null}
                    {doctor.sessionUser ? (
                      <div>
                        桌面会话：{doctor.sessionUser}（{doctor.sessionType ?? "?"}）
                        {doctor.sessionLocked ? " · 已锁屏" : " · 未锁屏"}
                      </div>
                    ) : null}
                    {doctor.atspi !== undefined ? (
                      <div>
                        AT-SPI 控件树：
                        {doctor.atspi
                          ? "可用"
                          : `不可用${doctor.atspiError ? `：${doctor.atspiError}` : ""}`}
                      </div>
                    ) : null}
                    {doctor.uinput !== undefined ? (
                      <div>uinput 键鼠注入：{doctor.uinput ? "可用" : "不可用"}</div>
                    ) : null}
                    <div>
                      状态目录可写：{doctor.tempWritable ? "是" : "否"}
                      {doctor.stateDir ? `（${doctor.stateDir}）` : ""}
                    </div>
                    {doctor.foreground ? (
                      <div>
                        前台窗口：handle={doctor.foreground.handle}「{doctor.foreground.title}」
                      </div>
                    ) : null}
                  </>
                ) : (
                  <>
                    <div>
                      PowerShell：{doctor.powershell ?? "?"}（{doctor.edition ?? "?"}）
                    </div>
                    <div>
                      UI Automation：
                      {doctor.uia
                        ? "可用"
                        : `不可用${doctor.uiaError ? `：${doctor.uiaError}` : ""}`}
                    </div>
                    <div>
                      状态目录可写：{doctor.tempWritable ? "是" : "否"}
                      {doctor.stateDir ? `（${doctor.stateDir}）` : ""}
                    </div>
                    {doctor.foreground ? (
                      <div>
                        前台窗口：hwnd={doctor.foreground.handle}「{doctor.foreground.title}」
                      </div>
                    ) : null}
                  </>
                )
              ) : null}
              {doctor.error ? <div className="text-rose-600">{doctor.error}</div> : null}
            </div>
          ) : null}
        </div>
      </section>

      <section className="rounded-xl bg-white p-4 ring-1 ring-black/[0.06]">
        <h3 className="mb-3 text-[14px] font-semibold text-zinc-900">安全与接管</h3>
        <label className="mb-3 flex items-center justify-between gap-3 rounded-lg bg-zinc-50 px-3 py-2.5">
          <span>
            <span className="font-medium">允许模型自行修改运行模式</span>
            <span className="ml-2 text-[12px] text-zinc-500">
              开启后 computer_set_mode 可改模式；禁用模式下仍被拒绝
            </span>
          </span>
          <input
            type="checkbox"
            checked={draft.aiCanChangeMode}
            disabled={busy}
            onChange={(event) => update("aiCanChangeMode", event.target.checked)}
            className="h-4 w-4 accent-emerald-600"
          />
        </label>
        <label className="mb-3 flex items-center justify-between gap-3 rounded-lg bg-zinc-50 px-3 py-2.5">
          <span>
            <span className="font-medium">观测也需要批准</span>
            <span className="ml-2 text-[12px] text-zinc-500">
              手动批准模式下，截图、控件树、窗口列表同样需要先 /computer
            </span>
          </span>
          <input
            type="checkbox"
            checked={draft.approveObserve}
            disabled={busy}
            onChange={(event) => update("approveObserve", event.target.checked)}
            className="h-4 w-4 accent-emerald-600"
          />
        </label>
        <label className="mb-3 flex items-center justify-between gap-3 rounded-lg bg-zinc-50 px-3 py-2.5">
          <span>
            <span className="font-medium">显示接管提示条</span>
            <span className="ml-2 text-[12px] text-zinc-500">
              默认关闭：不再遮挡画面、也不会出现在截图里；停止热键与急停仍然有效
            </span>
          </span>
          <input
            type="checkbox"
            checked={draft.showTakeoverBanner}
            disabled={busy}
            onChange={(event) => update("showTakeoverBanner", event.target.checked)}
            className="h-4 w-4 accent-emerald-600"
          />
        </label>
        <div className="mb-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1.5 block font-medium" htmlFor="computer-hotkey">
              停止热键
            </label>
            <input
              id="computer-hotkey"
              value={draft.stopHotkey}
              disabled={busy}
              onChange={(event) => update("stopHotkey", event.target.value)}
              placeholder="ctrl+alt+esc"
              className={FIELD_CLASS}
            />
            <p className="mt-1 text-[12px] text-zinc-500">
              Windows 接管提示条显示期间按下即急停（如 ctrl+alt+esc）；远端 Linux Wayland 桌面无全局热键，请点提示条「停止」按钮或调用 computer_stop。
            </p>
          </div>
          <div>
            <label className="mb-1.5 block font-medium" htmlFor="computer-takeover-minutes">
              提示条自动收起（分钟）
            </label>
            <input
              id="computer-takeover-minutes"
              type="number"
              min={0}
              max={1440}
              value={draft.takeoverMinutes}
              disabled={busy}
              onChange={(event) => updateNumber("takeoverMinutes", event.target.value)}
              className={FIELD_CLASS}
            />
            <p className="mt-1 text-[12px] text-zinc-500">
              到点自动急停；0 表示不自动收起。
            </p>
          </div>
        </div>
        <div>
          <label className="mb-1.5 block font-medium" htmlFor="computer-takeover-message">
            提示条文案
          </label>
          <input
            id="computer-takeover-message"
            value={draft.takeoverMessage}
            maxLength={120}
            disabled={busy}
            onChange={(event) => update("takeoverMessage", event.target.value)}
            placeholder="HL Agents 正在操控你的电脑"
            className={FIELD_CLASS}
          />
        </div>
      </section>

      <section className="rounded-xl bg-white p-4 ring-1 ring-black/[0.06]">
        <h3 className="mb-3 text-[14px] font-semibold text-zinc-900">截图与输入</h3>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <div>
            <label className="mb-1.5 block font-medium" htmlFor="computer-scale">
              默认截图缩放（0.1–1）
            </label>
            <input
              id="computer-scale"
              type="number"
              min={0.1}
              max={1}
              step={0.05}
              value={draft.defaultScale}
              disabled={busy}
              onChange={(event) => updateNumber("defaultScale", event.target.value)}
              className={FIELD_CLASS}
            />
          </div>
          <div>
            <label className="mb-1.5 block font-medium" htmlFor="computer-typing-interval">
              逐字输入间隔（毫秒）
            </label>
            <input
              id="computer-typing-interval"
              type="number"
              min={0}
              max={500}
              value={draft.typingIntervalMs}
              disabled={busy}
              onChange={(event) => updateNumber("typingIntervalMs", event.target.value)}
              className={FIELD_CLASS}
            />
          </div>
          <div>
            <label className="mb-1.5 block font-medium" htmlFor="computer-input-speed">
              键鼠拟人化速度倍数（1–5，默认 2）
            </label>
            <input
              id="computer-input-speed"
              type="text"
              inputMode="decimal"
              value={speedText}
              disabled={busy}
              onChange={(event) => updateSpeed(event.target.value)}
              onBlur={() => {
                const parsed = Number(speedText);
                if (!speedText.trim() || !Number.isFinite(parsed)) {
                  setSpeedText(String(draft.inputSpeed));
                }
              }}
              className={FIELD_CLASS}
            />
            <p className="mt-1 text-[12px] text-zinc-500">
              1 = 常速拟人节奏，数值越大越快；支持 1.1、1.2 这类小数微调。默认 2 倍速，鼠标移动、点击、拖拽、滚动与打字节奏（含逐字输入间隔）都会按该倍数缩放。
            </p>
          </div>
          <div>
            <label className="mb-1.5 block font-medium" htmlFor="computer-scroll-units">
              每次滚动格数
            </label>
            <input
              id="computer-scroll-units"
              type="number"
              min={1}
              max={20}
              value={draft.scrollUnits}
              disabled={busy}
              onChange={(event) => updateNumber("scrollUnits", event.target.value)}
              className={FIELD_CLASS}
            />
          </div>
          <div>
            <label className="mb-1.5 block font-medium" htmlFor="computer-cdp-port">
              Chromium 调试端口（CDP）
            </label>
            <input
              id="computer-cdp-port"
              type="number"
              min={0}
              max={65535}
              value={draft.cdpPort}
              disabled={busy}
              onChange={(event) => updateNumber("cdpPort", event.target.value)}
              className={FIELD_CLASS}
            />
            <p className="mt-1 text-[12px] text-zinc-500">
              供 computer_browser 只读列出标签页；0 表示关闭（本项目的 browser_* 工具走自己的浏览器运行时）。
            </p>
          </div>
        </div>
        <div className="mt-4 flex items-center gap-3">
          <button
            type="button"
            disabled={busy || !dirty}
            onClick={() => void save()}
            className="rounded-lg bg-zinc-900 px-4 py-2 text-[13px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
          >
            {busy ? "保存中…" : "保存电脑操作设置"}
          </button>
          {dirty ? (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                const restored = saved ? { ...saved } : draft;
                setDraft(restored);
                setSpeedText(String(restored.inputSpeed));
              }}
              className="text-[12px] text-zinc-500 underline-offset-2 hover:underline"
            >
              放弃修改
            </button>
          ) : null}
          <span className="text-[12px] text-zinc-500">
            工具开关仍按 Bot 单独控制（Bot 设置 → 工具 → 电脑操作）。
          </span>
        </div>
      </section>
    </div>
  );
}
