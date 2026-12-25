import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FriendContactView, FriendInviteView } from "@hl/contracts";
import qrcodeGenerator from "qrcode-generator";
import jsQR from "jsqr";
import { buildFriendInvitePayload, extractFriendInviteToken } from "../core/friend-invite.ts";
import type { GatewaySocialController } from "./app/use-gateway-social.ts";
import {
  CopyIcon,
  ImageIcon,
  LinkIcon,
  QrCodeIcon,
  RepeatIcon,
  XIcon,
} from "./icons.tsx";

function renderQrSvg(text: string, label: string): string {
  const qr = qrcodeGenerator(0, "M");
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const quiet = 4;
  const total = count + quiet * 2;
  const parts: string[] = [];
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (qr.isDark(row, col)) parts.push(`M${col + quiet} ${row + quiet}h1v1h-1z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="100%" height="100%" role="img" aria-label="${label}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#fff"/><path d="${parts.join("")}" fill="#111"/></svg>`;
}

function QrSvg({ text, label, className }: { text: string; label: string; className: string }) {
  const markup = useMemo(() => renderQrSvg(text, label), [text, label]);
  return <div className={className} dangerouslySetInnerHTML={{ __html: markup }} />;
}

const primaryBtn =
  "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg bg-zinc-900 px-2.5 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40";
const secondaryBtn =
  "inline-flex h-8 shrink-0 items-center gap-1 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12px] text-[var(--text-2)] transition hover:bg-[var(--surface-2)] hover:text-[var(--text-1)] disabled:opacity-40";
const inputCls =
  "h-8 min-w-0 rounded-lg border border-[var(--hairline)] bg-[var(--surface-1)] px-2.5 text-[12px] text-[var(--text-1)] outline-none focus:border-[var(--focus)]";
const cardCls = "rounded-2xl border border-[var(--hairline)] bg-[var(--surface-1)]";

function formatExpiry(ts: number): string {
  return new Date(ts).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function decodeQrFromImage(image: CanvasImageSource & { width: number; height: number }): string | null {
  const canvas = document.createElement("canvas");
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context) return null;
  const scale = Math.min(1, 1400 / Math.max(image.width, image.height));
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  canvas.width = width;
  canvas.height = height;
  context.drawImage(image, 0, 0, width, height);
  const pixels = context.getImageData(0, 0, width, height);
  return jsQR(pixels.data, width, height, { inversionAttempts: "attemptBoth" })?.data ?? null;
}

async function decodeQrFile(file: File): Promise<string | null> {
  if (typeof createImageBitmap === "function") {
    const bitmap = await createImageBitmap(file);
    try {
      return decodeQrFromImage(bitmap);
    } finally {
      bitmap.close();
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const image = await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error("图片读取失败"));
      img.src = url;
    });
    return decodeQrFromImage(image);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function MyFriendQrCard({ social }: { social: GatewaySocialController }) {
  const [invite, setInvite] = useState<FriendInviteView | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const socialRef = useRef(social);
  const startedRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    socialRef.current = social;
  }, [social]);

  const generate = useCallback(async () => {
    setLoading(true);
    setError(null);
    setCopied(false);
    try {
      const existing = await socialRef.current.listFriendInvites().catch(() => []);
      await Promise.allSettled(
        existing.filter((item) => item.status === "pending").map((item) => socialRef.current.revokeFriendInvite(item.id)),
      );
      const created = await socialRef.current.createFriendInvite();
      if (!mountedRef.current) return;
      setInvite(created);
    } catch (caught) {
      if (!mountedRef.current) return;
      setInvite(null);
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    if (!startedRef.current) {
      startedRef.current = true;
      void generate();
    }
    return () => {
      mountedRef.current = false;
    };
  }, [generate]);

  async function copyToken(): Promise<void> {
    if (!invite) return;
    try {
      await navigator.clipboard.writeText(invite.token);
      setCopied(true);
    } catch {
      setError("复制失败，请检查浏览器剪贴板权限。");
    }
  }

  return (
    <section className={cardCls + " qr-my-card min-w-0 overflow-hidden"}>
      <header className="border-b border-[var(--hairline)] px-4 py-3">
        <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--text-1)]">
          <QrCodeIcon size={15} />
          我的二维码
        </h3>
        <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">好友扫码即可直接添加你为好友；仅用于好友关系，不含账号密码。</p>
      </header>
      <div className="flex flex-col items-center gap-2.5 p-4 text-center">
        {loading ? (
          <div className="flex min-h-[300px] flex-col items-center justify-center gap-2 text-[12px] text-[var(--text-3)]">
            <span className="h-6 w-6 animate-spin rounded-full border-2 border-[var(--hairline)] border-t-[var(--accent)]" />
            正在生成二维码…
          </div>
        ) : invite ? (
          <>
            <QrSvg
              text={buildFriendInvitePayload(invite.token)}
              label="我的好友二维码"
              className="qr-image-wrap aspect-square w-[220px] max-w-full rounded-xl border border-[var(--hairline)] bg-white p-2.5 shadow-sm [&>svg]:block [&>svg]:h-full [&>svg]:w-full"
            />
            <div className="text-[12.5px] font-semibold text-[var(--text-1)]">@{social.user?.name || "我"}</div>
            <p className="m-0 max-w-[290px] text-[11.5px] leading-5 text-[var(--text-3)]">
              让好友在「好友 → 二维码 → 扫一扫」里扫描这张二维码，或上传这张二维码图片，扫码后直接成为好友。
            </p>
            <div className="text-[10.5px] text-[var(--text-3)]">
              有效期至 {formatExpiry(invite.expiresAt)} · 最多 {invite.maxUses} 人扫码
            </div>
            <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
              <button type="button" className={secondaryBtn} disabled={loading} onClick={() => void generate()}>
                <RepeatIcon size={13} />
                刷新二维码
              </button>
              <button type="button" className={secondaryBtn} onClick={() => void copyToken()}>
                <CopyIcon size={13} />
                {copied ? "已复制口令" : "复制口令"}
              </button>
            </div>
          </>
        ) : (
          <div className="flex min-h-[300px] flex-col items-center justify-center gap-2.5 px-3 text-center">
            <span className="flex h-10 w-10 items-center justify-center rounded-xl bg-[var(--surface-2)] text-[var(--text-3)]">
              <QrCodeIcon size={20} />
            </span>
            <div className="text-[12.5px] font-medium text-[var(--text-2)]">二维码生成失败</div>
            {error ? <p className="m-0 max-w-[280px] text-[11.5px] leading-5 text-rose-600">{error}</p> : null}
            <button type="button" className={primaryBtn} onClick={() => void generate()}>
              重试生成
            </button>
          </div>
        )}
      </div>
    </section>
  );
}

function ScanFriendQrCard({
  social,
  onAccepted,
}: {
  social: GatewaySocialController;
  onAccepted: (friend: FriendContactView) => void;
}) {
  const [scanning, setScanning] = useState(false);
  const [status, setStatus] = useState("也可以让对方保存二维码图片后上传识别；摄像头需要 HTTPS 与授权。");
  const [error, setError] = useState<string | null>(null);
  const [accepting, setAccepting] = useState(false);
  const [manualCode, setManualCode] = useState("");
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const timerRef = useRef<number | null>(null);
  const acceptingRef = useRef(false);
  const socialRef = useRef(social);
  const onAcceptedRef = useRef(onAccepted);
  const mountedRef = useRef(true);
  useEffect(() => {
    socialRef.current = social;
    onAcceptedRef.current = onAccepted;
  }, [social, onAccepted]);

  const teardownCamera = useCallback(() => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
    const stream = streamRef.current;
    streamRef.current = null;
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
    }
    const video = videoRef.current;
    if (video) {
      try {
        video.pause();
        video.srcObject = null;
      } catch {
        // ignore
      }
    }
  }, []);

  const stopCamera = useCallback(() => {
    teardownCamera();
    setScanning(false);
  }, [teardownCamera]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      teardownCamera();
    };
  }, [teardownCamera]);

  const handleCode = useCallback(
    async (raw: string): Promise<void> => {
      if (acceptingRef.current) return;
      const token = extractFriendInviteToken(raw);
      if (!token) {
        setError("这不是有效的好友邀请二维码或口令，请确认使用了对方「我的二维码」生成的内容。");
        return;
      }
      acceptingRef.current = true;
      teardownCamera();
      setScanning(false);
      setAccepting(true);
      setError(null);
      setStatus("正在验证邀请并添加好友…");
      try {
        const friend = await socialRef.current.acceptFriendInvite(token);
        if (!mountedRef.current) return;
        onAcceptedRef.current(friend);
      } catch (caught) {
        if (!mountedRef.current) return;
        const message = caught instanceof Error ? caught.message : String(caught);
        setError(message);
        setStatus("添加失败，可以重新扫码或换一个邀请口令。");
      } finally {
        acceptingRef.current = false;
        if (mountedRef.current) setAccepting(false);
      }
    },
    [teardownCamera],
  );

  const startCamera = useCallback(async () => {
    if (scanning || acceptingRef.current) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      setError("当前浏览器无法使用摄像头（需要 HTTPS 或 localhost），请改用上传二维码图片或粘贴邀请口令。");
      return;
    }
    setError(null);
    setStatus("正在请求摄像头权限…");
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
    } catch (caught) {
      const name = caught instanceof DOMException ? caught.name : "";
      const message =
        name === "NotAllowedError" || name === "SecurityError"
          ? "未获得摄像头权限。可在浏览器地址栏允许摄像头，或改用上传二维码图片 / 粘贴邀请口令。"
          : name === "NotFoundError" || name === "OverconstrainedError"
            ? "没有找到可用的摄像头，请改用上传二维码图片 / 粘贴邀请口令。"
            : "无法打开摄像头，请改用上传二维码图片 / 粘贴邀请口令。";
      setError(message);
      setStatus("摄像头未启动。");
      return;
    }
    const video = videoRef.current;
    if (!video || !mountedRef.current) {
      for (const track of stream.getTracks()) track.stop();
      return;
    }
    streamRef.current = stream;
    video.srcObject = stream;
    try {
      await video.play();
    } catch {
      // 静音视频通常可自动播放；若被策略阻止，仍尝试取帧
    }
    if (!mountedRef.current) {
      teardownCamera();
      return;
    }
    setScanning(true);
    setStatus("将二维码放入取景框内，识别成功后会自动添加好友…");
    const canvas = document.createElement("canvas");
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) {
      teardownCamera();
      setScanning(false);
      setError("当前浏览器无法处理摄像头画面，请改用上传二维码图片。");
      return;
    }
    timerRef.current = window.setInterval(() => {
      const node = videoRef.current;
      if (!node || acceptingRef.current) return;
      if (node.readyState < 2 || !node.videoWidth || !node.videoHeight) return;
      const scale = Math.min(1, 720 / Math.max(node.videoWidth, node.videoHeight));
      const width = Math.max(1, Math.round(node.videoWidth * scale));
      const height = Math.max(1, Math.round(node.videoHeight * scale));
      canvas.width = width;
      canvas.height = height;
      try {
        context.drawImage(node, 0, 0, width, height);
        const pixels = context.getImageData(0, 0, width, height);
        const result = jsQR(pixels.data, width, height, { inversionAttempts: "attemptBoth" });
        if (result?.data) {
          void handleCode(result.data);
        }
      } catch {
        // 单帧解码失败下一轮重试
      }
    }, 180);
  }, [handleCode, scanning, teardownCamera]);

  async function handleUpload(file: File): Promise<void> {
    if (acceptingRef.current) return;
    if (!file.type.startsWith("image/")) {
      setError("请选择二维码图片文件。");
      return;
    }
    teardownCamera();
    setScanning(false);
    setError(null);
    setStatus("正在识别图片中的二维码…");
    try {
      const data = await decodeQrFile(file);
      if (!mountedRef.current) return;
      if (!data) {
        setError("未识别到二维码，请换一张更清晰、完整的二维码图片重试。");
        setStatus("未识别到二维码。");
        return;
      }
      await handleCode(data);
    } catch (caught) {
      if (!mountedRef.current) return;
      setError(caught instanceof Error ? caught.message : String(caught));
      setStatus("图片识别失败。");
    }
  }

  return (
    <section className={cardCls + " qr-scan-card min-w-0 overflow-hidden"}>
      <header className="border-b border-[var(--hairline)] px-4 py-3">
        <h3 className="flex items-center gap-1.5 text-[13px] font-semibold text-[var(--text-1)]">
          <ImageIcon size={15} />
          扫一扫
        </h3>
        <p className="mt-0.5 text-[11.5px] text-[var(--text-3)]">用摄像头扫描对方二维码，或上传二维码图片 / 粘贴邀请口令。</p>
      </header>
      <div className="flex flex-col gap-3 p-4">
        {error ? (
          <div className="rounded-xl border border-rose-500/20 bg-rose-500/[0.06] px-3 py-2 text-[12px] leading-5 text-rose-600">
            {error}
          </div>
        ) : null}
        <div className="relative mx-auto flex aspect-[4/3] w-full max-w-[440px] items-center justify-center overflow-hidden rounded-xl border border-dashed border-[var(--hairline-strong)] bg-[color-mix(in_srgb,var(--surface-2)_52%,var(--surface-1))] text-[var(--text-3)]">
          <video
            ref={videoRef}
            muted
            playsInline
            className={(scanning ? "block" : "hidden") + " h-full w-full bg-black object-cover"}
          />
          {!scanning ? (
            <div className="flex flex-col items-center gap-2 p-4 text-center text-[11.5px] leading-5">
              <QrCodeIcon size={28} />
              <span>点击下方按钮开启摄像头扫码</span>
            </div>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center justify-center gap-2">
          {scanning ? (
            <button type="button" className={secondaryBtn} onClick={stopCamera} disabled={accepting}>
              <XIcon size={13} />
              停止扫码
            </button>
          ) : (
            <button type="button" className={primaryBtn} onClick={() => void startCamera()} disabled={accepting}>
              <QrCodeIcon size={13} />
              开启摄像头扫码
            </button>
          )}
          <label className={secondaryBtn + " cursor-pointer"}>
            <ImageIcon size={13} />
            上传二维码图片
            <input
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(event) => {
                const file = event.target.files?.[0];
                event.target.value = "";
                if (file) void handleUpload(file);
              }}
            />
          </label>
        </div>
        <div className="min-h-[18px] text-center text-[11.5px] leading-5 text-[var(--text-3)]">
          {accepting ? "正在验证邀请并添加好友…" : status}
        </div>
        <form
          className="flex flex-wrap items-end gap-2 border-t border-[var(--hairline)] pt-3"
          onSubmit={(event) => {
            event.preventDefault();
            const code = manualCode.trim();
            if (!code || accepting) return;
            setManualCode("");
            void handleCode(code);
          }}
        >
          <label className="min-w-[200px] flex-1">
            <span className="text-[11.5px] text-[var(--text-3)]">邀请口令 / 二维码内容</span>
            <input
              value={manualCode}
              onChange={(event) => setManualCode(event.target.value)}
              placeholder="粘贴 hl-agents://friend-invite/… 或邀请口令"
              aria-label="好友邀请口令"
              autoComplete="off"
              spellCheck={false}
              className={inputCls + " mt-1 h-9 w-full"}
            />
          </label>
          <button type="submit" className={secondaryBtn + " h-9"} disabled={accepting || !manualCode.trim()}>
            <LinkIcon size={13} />
            用口令添加
          </button>
        </form>
      </div>
    </section>
  );
}

export function FriendsQrPanel({
  social,
  onAccepted,
}: {
  social: GatewaySocialController;
  onAccepted: (friend: FriendContactView) => void;
}) {
  return (
    <div className="grid items-start gap-3 md:grid-cols-2">
      <MyFriendQrCard social={social} />
      <ScanFriendQrCard social={social} onAccepted={onAccepted} />
    </div>
  );
}
