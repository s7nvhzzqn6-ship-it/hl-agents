import { useCallback, useEffect, useRef, useState } from "react";
import QRCode from "qrcode";
import type { BotSummary, WechatStatusView } from "@hl/contracts";
import { api } from "../../core/index.ts";

type StatusTone = "idle" | "ok" | "warn" | "busy";

const STATUS_LABEL: Record<string, string> = {
  disabled: "未启用",
  unbound: "未绑定微信",
  connecting: "连接中",
  connected: "已连接",
  expired: "登录已过期",
  error: "连接异常",
};

function toneOf(status: string): StatusTone {
  if (status === "connected") return "ok";
  if (status === "expired" || status === "error") return "warn";
  if (status === "connecting") return "busy";
  return "idle";
}

const TONE_COLOR: Record<StatusTone, string> = {
  idle: "bg-zinc-400",
  ok: "bg-emerald-500",
  warn: "bg-amber-500",
  busy: "bg-blue-500",
};

/**
 * 微信 iLink（个人微信私聊）通道设置。
 * 走微信官方 ClawBot 网关：扫码把 bot 绑到自己的微信，手机在「微信ClawBot」会话里发消息驱动 Agent。
 * 仅支持一对一私聊，不能进群，也不能读取其他聊天。
 */
export function WechatSection({ active }: { active?: boolean }): React.JSX.Element {
  const [status, setStatus] = useState<WechatStatusView | null>(null);
  const [bots, setBots] = useState<BotSummary[]>([]);
  const [botId, setBotId] = useState("");
  const [attachments, setAttachments] = useState(true);
  const [splitReplies, setSplitReplies] = useState(true);
  const [qrDataUrl, setQrDataUrl] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const pollingRef = useRef(false);
  const activeRef = useRef(true);

  const load = useCallback(async () => {
    try {
      const [nextStatus, nextBots] = await Promise.all([api.wechatStatus(), api.bots()]);
      setStatus(nextStatus);
      setBots(nextBots);
      // 后端已回退到默认 Bot；这里让下拉框与后端实际值一致
      const effectiveBot = nextStatus.botId || nextBots[0]?.id || "main";
      setBotId(effectiveBot);
      setAttachments(nextStatus.attachments);
      setSplitReplies(nextStatus.splitReplies);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    activeRef.current = true;
    void load();
    return () => {
      activeRef.current = false;
      pollingRef.current = false;
    };
  }, [active, load]);

  async function configure(
    patch: Partial<{ enabled: boolean; botId: string; attachments: boolean; splitReplies: boolean }>,
  ) {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const next = await api.wechatConfigure(patch);
      setStatus(next);
      setNotice(patch.enabled === true ? "微信通道已启用" : patch.enabled === false ? "微信通道已关闭" : "设置已保存");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  async function startQrLogin() {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    setQrDataUrl(null);
    try {
      const qr = await api.wechatLogin();
      const dataUrl = await QRCode.toDataURL(qr.qrcodeImgContent, {
        width: 220,
        margin: 1,
        color: { dark: "#18181b", light: "#ffffff" },
      });
      setQrDataUrl(dataUrl);
      setNotice("请用微信扫码并在手机上确认");

      // 长轮询扫码状态：每轮约 35s，直到 confirmed / expired / 取消
      pollingRef.current = true;
      while (pollingRef.current && activeRef.current) {
        const result = await api.wechatPollLogin(qr.qrcode);
        if (!pollingRef.current || !activeRef.current) break;
        if (result.status === "confirmed") {
          setQrDataUrl(null);
          setNotice("绑定成功，微信通道已连接");
          await load();
          break;
        }
        if (result.status === "expired") {
          setQrDataUrl(null);
          setNotice("二维码已过期，请重新扫码");
          break;
        }
      }
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      pollingRef.current = false;
      setBusy(false);
    }
  }

  function cancelQr() {
    pollingRef.current = false;
    setQrDataUrl(null);
    setNotice("已取消扫码");
  }

  async function logout() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const next = await api.wechatLogout();
      setStatus(next);
      setNotice("已解除微信绑定");
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      setBusy(false);
    }
  }

  const state = status?.status ?? "disabled";
  const tone = toneOf(state);
  const bound = Boolean(status?.accountId);

  return (
    <div className="flex flex-col gap-4 text-[13px] text-zinc-700">
      <section className="rounded-xl bg-white p-4 ring-1 ring-black/[0.06]">
        <div className="mb-1 flex items-center justify-between gap-3">
          <h3 className="text-[14px] font-semibold text-zinc-900">个人微信（iLink）</h3>
          <span className="inline-flex items-center gap-1.5 text-[12px] text-zinc-500">
            <span className={`inline-block h-2 w-2 rounded-full ${TONE_COLOR[tone]}`} />
            {STATUS_LABEL[state] ?? state}
          </span>
        </div>
        <p className="mb-4 leading-relaxed text-zinc-500">
          通过微信官方 ClawBot 网关，把手机上的「微信ClawBot」会话接到本机 Agent。仅一对一私聊，
          不能进群、不能被别人添加，也不读取其他聊天记录。
        </p>

        <label className="mb-3 flex items-center justify-between gap-3 rounded-lg bg-zinc-50 px-3 py-2.5">
          <span className="font-medium">启用微信通道</span>
          <input
            type="checkbox"
            checked={status?.enabled ?? false}
            disabled={busy || !botId}
            onChange={(event) => void configure({ enabled: event.target.checked })}
            className="h-4 w-4 accent-emerald-600"
          />
        </label>

        <div className="mb-3">
          <label className="mb-1.5 block font-medium" htmlFor="wechat-bot">
            接收消息的 Bot
          </label>
          <select
            id="wechat-bot"
            value={botId}
            disabled={busy}
            onChange={(event) => {
              const value = event.target.value;
              setBotId(value);
              void configure({ botId: value });
            }}
            className="w-full rounded-lg border border-black/10 bg-white px-2.5 py-2 text-[13px] outline-none focus:border-emerald-500"
          >
            {bots.length === 0 ? <option value={botId || "main"}>{botId || "main"}</option> : null}
            {bots.map((bot) => (
              <option key={bot.id} value={bot.id}>
                {bot.name || bot.id}
              </option>
            ))}
          </select>
          <p className="mt-1 text-[12px] text-zinc-500">微信里的每条消息都会交给这个 Bot 处理，回复也来自它。</p>
        </div>

        <label className="mb-4 flex items-center justify-between gap-3 rounded-lg bg-zinc-50 px-3 py-2.5">
          <span>
            <span className="font-medium">附件提示</span>
            <span className="ml-2 text-[12px] text-zinc-500">把图片 / 文件作为提示告诉 Bot</span>
          </span>
          <input
            type="checkbox"
            checked={attachments}
            disabled={busy}
            onChange={(event) => {
              const value = event.target.checked;
              setAttachments(value);
              void configure({ attachments: value });
            }}
            className="h-4 w-4 accent-emerald-600"
          />
        </label>

        <label className="mb-4 flex items-center justify-between gap-3 rounded-lg bg-zinc-50 px-3 py-2.5">
          <span>
            <span className="font-medium">回复分段发送</span>
            <span className="ml-2 text-[12px] text-zinc-500">按段落分多条发，不再挤成一条</span>
          </span>
          <input
            type="checkbox"
            checked={splitReplies}
            disabled={busy}
            onChange={(event) => {
              const value = event.target.checked;
              setSplitReplies(value);
              void configure({ splitReplies: value });
            }}
            className="h-4 w-4 accent-emerald-600"
          />
        </label>

        {qrDataUrl ? (
          <div className="mb-4 flex flex-col items-center gap-2 rounded-lg bg-amber-50 p-4 ring-1 ring-amber-200">
            <img src={qrDataUrl} alt="微信登录二维码" className="h-[220px] w-[220px] rounded bg-white" />
            <p className="text-center text-[12px] text-amber-800">用微信扫码，并在手机上点「确认」</p>
            <button
              type="button"
              onClick={cancelQr}
              className="rounded-md bg-white px-3 py-1.5 text-[12px] text-zinc-700 ring-1 ring-black/10 hover:bg-zinc-50"
            >
              取消
            </button>
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          {!bound ? (
            <button
              type="button"
              onClick={() => void startQrLogin()}
              disabled={busy}
              className="rounded-lg bg-emerald-600 px-3.5 py-2 text-[13px] font-medium text-white transition hover:bg-emerald-700 disabled:opacity-50"
            >
              {busy && qrDataUrl ? "等待扫码…" : "扫码绑定微信"}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void logout()}
              disabled={busy}
              className="rounded-lg bg-white px-3.5 py-2 text-[13px] font-medium text-zinc-700 ring-1 ring-black/10 transition hover:bg-zinc-50 disabled:opacity-50"
            >
              解除绑定
            </button>
          )}
          <button
            type="button"
            onClick={() => void load()}
            disabled={busy}
            className="rounded-lg bg-white px-3 py-2 text-[13px] text-zinc-600 ring-1 ring-black/10 transition hover:bg-zinc-50 disabled:opacity-50"
          >
            刷新状态
          </button>
        </div>

        {status?.accountId ? (
          <p className="mt-3 truncate text-[12px] text-zinc-400" title={status.accountId}>
            已绑定：{status.accountId}
          </p>
        ) : null}
        {status?.lastError ? (
          <p className="mt-2 text-[12px] text-amber-700">{status.lastError}</p>
        ) : null}
        {notice ? <p className="mt-2 text-[12px] text-emerald-700">{notice}</p> : null}
        {error ? <p className="mt-2 text-[12px] text-red-600">{error}</p> : null}
      </section>

      <section className="rounded-xl bg-zinc-50 p-4 ring-1 ring-black/[0.06]">
        <h4 className="mb-2 font-semibold text-zinc-800">使用说明与限制</h4>
        <ul className="list-disc space-y-1.5 pl-5 leading-relaxed text-[12px] text-zinc-600">
          <li>先在手机微信「设置 → 插件」里确认有「微信 ClawBot」（需要较新版本，灰度开放）。</li>
          <li>扫码绑定后，微信里会出现「微信ClawBot」会话；在里面发消息即可驱动所选 Bot。</li>
          <li>只支持一对一私聊：不能进群、别人无法添加、机器人不会读取你的其他聊天。</li>
          <li>只能回复你先发的消息，24 小时内最多 10 条；超过 24 小时需重新发消息激活。</li>
          <li>语音会按微信自带的转写文本处理；当前版本不下载图片 / 文件正文，只会告诉 Bot 用户发了什么。</li>
          <li>凭证与消息游标只存本机，任何配置/密钥都不会进入对话或日志。</li>
        </ul>
      </section>
    </div>
  );
}
