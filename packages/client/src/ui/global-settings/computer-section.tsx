import { useCallback, useEffect, useState } from "react";
import {
  DEFAULT_COMPUTER_SETTINGS,
  type ComputerDoctorView,
  type ComputerStatusView,
  type ComputerUseMode,
  type ComputerUseSettingsView,
} from "@hl/contracts";
import { api } from "../../core/index.ts";
import { Toggle } from "../dialog-shell.tsx";

const MODE_LABEL: Record<ComputerUseMode, string> = {
  disabled: "已禁用",
  readonly: "只读",
  "dry-run": "干跑（不落地）",
  guide: "引导（只讲解不动手）",
  background: "后台注入（不抢前台）",
  manual: "手动批准",
  auto: "自动",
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
  // 本地 OCR 属于运行环境设置，但按语义放在电脑操作页；仅改这项时也随本页保存
  const [ocrSaved, setOcrSaved] = useState({ enabled: true, python: "" });
  const [ocrEnabled, setOcrEnabled] = useState(true);
  const [ocrPython, setOcrPython] = useState("");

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
      const ocr = {
        enabled: settings.runtime ? settings.runtime.ocrEnabled : true,
        python: settings.runtime?.ocrPython ?? "",
      };
      setOcrSaved(ocr);
      setOcrEnabled(ocr.enabled);
      setOcrPython(ocr.python);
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

  const ocrDirty =
    ocrSaved.enabled !== ocrEnabled || ocrSaved.python !== ocrPython.trim();
  const dirty = Boolean(
    saved && draft && (JSON.stringify(saved) !== JSON.stringify(draft) || ocrDirty),
  );

  async function save() {
    if (!draft || busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const ocrChanged = ocrSaved.enabled !== ocrEnabled || ocrSaved.python !== ocrPython.trim();
      const next = await api.updateSettings({
        computer: draft,
        ...(ocrChanged
          ? { runtime: { ocrEnabled, ocrPython: ocrPython.trim() } }
          : {}),
      });
      const merged: ComputerUseSettingsView = {
        ...DEFAULT_COMPUTER_SETTINGS,
        ...(next.computer ?? draft),
      };
      setSaved(merged);
      setDraft(merged);
      setSpeedText(String(merged.inputSpeed));
      if (next.runtime) {
        const ocr = { enabled: next.runtime.ocrEnabled, python: next.runtime.ocrPython };
        setOcrSaved(ocr);
        setOcrEnabled(ocr.enabled);
        setOcrPython(ocr.python);
      }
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

        <label className="mb-3 flex items-center justify-between gap-3 rounded-lg bg-zinc-50 px-3 py-2.5">
          <span>
            <span className="font-medium">启用电脑操作</span>
            <span className="ml-2 text-[12px] text-zinc-500">
              开启后子代理按自动模式直接操作桌面，无需逐次批准；关闭后不向模型提供任何电脑工具
            </span>
          </span>
          <input
            type="checkbox"
            checked={draft.mode !== "disabled"}
            disabled={busy}
            onChange={(event) => update("mode", event.target.checked ? "auto" : "disabled")}
            className="h-4 w-4 accent-emerald-600"
          />
        </label>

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
            自动模式下无需逐次批准；需要中止时按停止热键或点提示条停止按钮，再点下方「清除急停」恢复。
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
          <div>
            <label className="mb-1.5 block font-medium" htmlFor="computer-ocr-python">
              本地 OCR Python 路径（空 = 自动探测）
            </label>
            <input
              id="computer-ocr-python"
              value={ocrPython}
              disabled={busy}
              spellCheck={false}
              placeholder="python"
              onChange={(event) => setOcrPython(event.target.value)}
              className={FIELD_CLASS}
            />
            <p className="mt-1 text-[12px] text-zinc-500">
              用于 computer_locate_text / computer_click_text 的本地文字定位；需安装 rapidocr-onnxruntime。
              旧环境变量 HL_OCR_PYTHON 仅在未保存配置时作为默认值。
            </p>
          </div>
        </div>
        <div className="mt-3 flex items-center justify-between gap-3 rounded-xl bg-black/[0.03] px-3 py-2.5">
          <span>
            <span className="block text-[12px] font-medium text-zinc-700">启用本地 OCR</span>
            <span className="mt-0.5 block text-[11.5px] text-zinc-500">
              关闭后跳过本地文字识别，直接回退快模型视觉定位；旧环境变量 HL_OCR_DISABLED=1 仅在未保存配置时作为默认值。
            </span>
          </span>
          <Toggle
            checked={ocrEnabled}
            disabled={busy}
            label="启用本地 OCR"
            onChange={setOcrEnabled}
          />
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
                setOcrEnabled(ocrSaved.enabled);
                setOcrPython(ocrSaved.python);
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
