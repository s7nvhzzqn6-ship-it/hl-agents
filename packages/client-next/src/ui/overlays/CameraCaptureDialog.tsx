import { useCallback, useEffect, useRef, useState } from "react";
import { Camera, RefreshCw, Square, Video } from "lucide-react";
import { Button, Spinner, cn } from "../kit/index.ts";
import { Modal } from "./Modal.tsx";
import {
  describeMediaAccessError,
  mediaPermissionError,
  openSystemMediaSettings,
  requestMediaAccess,
  type MediaAccessErrorInfo,
  type MediaAccessKind,
} from "./media-permissions.ts";

const MAX_RECORD_MS = 3 * 60 * 1000;

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

function timestampSuffix(): string {
  const now = new Date();
  return `${now.getFullYear()}${pad2(now.getMonth() + 1)}${pad2(now.getDate())}-${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
}

function formatElapsed(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000));
  return `${pad2(Math.floor(totalSeconds / 60))}:${pad2(totalSeconds % 60)}`;
}

function pickRecorderMime(): string {
  if (typeof MediaRecorder === "undefined") return "";
  const candidates = [
    "video/mp4;codecs=avc1.640028,mp4a.40.2",
    "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
    "video/mp4",
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
  ];
  return candidates.find((candidate) => MediaRecorder.isTypeSupported(candidate)) ?? "";
}

export function CameraCaptureDialog({
  open,
  onOpenChange,
  onCapture,
  initialMode = "photo",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCapture: (file: File) => void;
  initialMode?: "photo" | "video";
}) {
  const [mode, setMode] = useState<"photo" | "video">(initialMode);
  const [facing, setFacing] = useState<"user" | "environment">("user");
  const [retryNonce, setRetryNonce] = useState(0);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [ready, setReady] = useState(false);
  const [error, setError] = useState<MediaAccessErrorInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [silentVideo, setSilentVideo] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const timerRef = useRef<number | null>(null);
  const startedAtRef = useRef(0);
  const onCaptureRef = useRef(onCapture);
  onCaptureRef.current = onCapture;
  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  const clearTimer = useCallback((): void => {
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    setMode(initialMode);
    setFacing("user");
    setRetryNonce(0);
    setError(null);
    setRecording(false);
    setSilentVideo(false);
    setElapsedMs(0);
  }, [open, initialMode]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    let activeStream: MediaStream | null = null;
    setReady(false);
    setError(null);
    setSilentVideo(false);
    setStream(null);

    const start = async (): Promise<void> => {
      if (
        typeof navigator === "undefined" ||
        typeof navigator.mediaDevices?.getUserMedia !== "function"
      ) {
        setError({
          code: "CAMERA_UNSUPPORTED",
          message: "当前环境不支持调用摄像头",
          canOpenSettings: false,
        });
        return;
      }
      const cameraAccess = await requestMediaAccess("camera");
      if (cancelled) return;
      if (!cameraAccess.granted) {
        setError(
          mediaPermissionError(
            "camera",
            cameraAccess.status === "denied" || cameraAccess.status === "restricted",
          ),
        );
        return;
      }
      let includeAudio = mode === "video";
      if (mode === "video") {
        const micAccess = await requestMediaAccess("microphone");
        if (cancelled) return;
        if (!micAccess.granted) {
          // 麦克风权限被拒或被系统拦截时仍允许录无声视频
          includeAudio = false;
          setSilentVideo(true);
        }
      }
      const videoConstraints: MediaTrackConstraints = {
        facingMode: { ideal: facing },
        width: { ideal: 1920 },
        height: { ideal: 1080 },
      };
      try {
        let media: MediaStream;
        try {
          media = await navigator.mediaDevices.getUserMedia({
            video: videoConstraints,
            audio: includeAudio,
          });
        } catch (cause) {
          if (!includeAudio || cancelled) throw cause;
          // 没有麦克风或麦克风被占用时仍允许录无声视频
          includeAudio = false;
          setSilentVideo(true);
          media = await navigator.mediaDevices.getUserMedia({
            video: videoConstraints,
            audio: false,
          });
        }
        if (cancelled) {
          media.getTracks().forEach((track) => track.stop());
          return;
        }
        activeStream = media;
        setStream(media);
        setReady(true);
      } catch (cause) {
        if (cancelled) return;
        if (cause instanceof DOMException && cause.name === "AbortError") return;
        const info = describeMediaAccessError(cause, "camera");
        // 音频回退场景：如果音频权限被拒绝但摄像头本身可用，继续提示摄像头问题
        setError(info);
      }
    };
    void start();

    return () => {
      cancelled = true;
      if (recorderRef.current) {
        recorderRef.current.onstop = null;
        if (recorderRef.current.state !== "inactive") {
          try {
            recorderRef.current.stop();
          } catch {
            // 忽略停止失败
          }
        }
        recorderRef.current = null;
      }
      clearTimer();
      activeStream?.getTracks().forEach((track) => track.stop());
      setStream(null);
    };
  }, [open, facing, mode, retryNonce, clearTimer]);

  useEffect(() => {
    const element = videoRef.current;
    if (!element) return;
    element.srcObject = stream;
    if (stream) {
      void element.play().catch(() => undefined);
    }
    return () => {
      if (element.srcObject === stream) element.srcObject = null;
    };
  }, [stream, open]);

  const close = (): void => {
    onOpenChangeRef.current(false);
  };

  const settingsKindOfError = (info: MediaAccessErrorInfo): MediaAccessKind => {
    if (info.code.startsWith("MIC_")) return "microphone";
    if (info.code.startsWith("CAMERA_")) return "camera";
    if (info.code.startsWith("SCREEN_")) return "screen";
    return mode === "video" ? "microphone" : "camera";
  };

  const capturePhoto = (): void => {
    const element = videoRef.current;
    if (!element || !element.videoWidth || !element.videoHeight || busy) return;
    setBusy(true);
    const canvas = document.createElement("canvas");
    canvas.width = element.videoWidth;
    canvas.height = element.videoHeight;
    const context = canvas.getContext("2d");
    if (!context) {
      setBusy(false);
      setError({
        code: "CAMERA_CAPTURE_FAILED",
        message: "无法创建拍照画布",
        canOpenSettings: false,
      });
      return;
    }
    context.drawImage(element, 0, 0, canvas.width, canvas.height);
    canvas.toBlob(
      (blob) => {
        setBusy(false);
        if (!blob) {
          setError({
            code: "CAMERA_CAPTURE_FAILED",
            message: "拍照失败，请重试",
            canOpenSettings: false,
          });
          return;
        }
        const file = new File([blob], `photo-${timestampSuffix()}.jpg`, {
          type: "image/jpeg",
        });
        onCaptureRef.current(file);
        close();
      },
      "image/jpeg",
      0.92,
    );
  };

  const stopRecording = useCallback((): void => {
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        setRecording(false);
        clearTimer();
      }
    }
  }, [clearTimer]);

  const startRecording = (): void => {
    if (!stream || recording || !ready) return;
    const mime = pickRecorderMime();
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, {
        ...(mime ? { mimeType: mime } : {}),
        videoBitsPerSecond: 4_000_000,
        audioBitsPerSecond: 128_000,
      });
    } catch {
      recorder = new MediaRecorder(stream);
    }
    recorderRef.current = recorder;
    chunksRef.current = [];
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunksRef.current.push(event.data);
    };
    recorder.onstop = () => {
      const type = (recorder.mimeType || mime || "video/webm").split(";")[0] || "video/webm";
      const blob = new Blob(chunksRef.current, { type });
      chunksRef.current = [];
      recorderRef.current = null;
      clearTimer();
      setRecording(false);
      if (blob.size > 0) {
        const file = new File(
          [blob],
          `video-${timestampSuffix()}.${type === "video/mp4" ? "mp4" : "webm"}`,
          { type },
        );
        onCaptureRef.current(file);
        close();
      }
    };
    recorder.start(1000);
    setRecording(true);
    startedAtRef.current = Date.now();
    setElapsedMs(0);
    clearTimer();
    timerRef.current = window.setInterval(() => {
      const elapsed = Date.now() - startedAtRef.current;
      setElapsedMs(elapsed);
      if (elapsed >= MAX_RECORD_MS) stopRecording();
    }, 250);
  };

  return (
    <Modal
      open={open}
      onOpenChange={(next) => {
        if (!next) close();
      }}
      title={mode === "photo" ? "拍照" : "录像"}
      description="使用摄像头拍照或录制视频并插入输入框"
      size="md"
      footer={
        <>
          <Button variant="ghost" onClick={close} disabled={busy}>
            取消
          </Button>
          {mode === "photo" ? (
            <Button
              variant="primary"
              loading={busy}
              disabled={!ready || Boolean(error)}
              icon={<Camera size={14} />}
              onClick={capturePhoto}
            >
              拍照
            </Button>
          ) : recording ? (
            <Button
              variant="danger"
              icon={<Square size={13} />}
              onClick={stopRecording}
            >
              停止并发送
            </Button>
          ) : (
            <Button
              variant="primary"
              disabled={!ready || Boolean(error)}
              icon={<Video size={14} />}
              onClick={startRecording}
            >
              开始录像
            </Button>
          )}
        </>
      }
    >
      <div className="space-y-3">
        <div className="inline-flex items-center gap-1 rounded-lg border border-[var(--hairline)] bg-[var(--surface-2)] p-1">
          <button
            type="button"
            disabled={recording}
            onClick={() => setMode("photo")}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-[12px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] disabled:opacity-50",
              mode === "photo"
                ? "bg-[var(--surface-1)] text-[var(--text-1)] shadow-[var(--shadow-1)]"
                : "text-[var(--text-2)] hover:text-[var(--text-1)]",
            )}
          >
            <Camera size={13} />
            照片
          </button>
          <button
            type="button"
            disabled={recording}
            onClick={() => setMode("video")}
            className={cn(
              "inline-flex h-7 items-center gap-1.5 rounded-md px-3 text-[12px] font-medium transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--focus)] disabled:opacity-50",
              mode === "video"
                ? "bg-[var(--surface-1)] text-[var(--text-1)] shadow-[var(--shadow-1)]"
                : "text-[var(--text-2)] hover:text-[var(--text-1)]",
            )}
          >
            <Video size={13} />
            录像
          </button>
        </div>

        <div className="relative aspect-video overflow-hidden rounded-xl bg-black">
          <video
            ref={videoRef}
            muted
            autoPlay
            playsInline
            className={cn(
              "h-full w-full object-cover",
              facing === "user" && "-scale-x-100",
            )}
          />
          {!ready && !error ? (
            <div className="absolute inset-0 flex items-center justify-center gap-2 text-[12px] text-white/75">
              <Spinner size={15} />
              正在打开摄像头…
            </div>
          ) : null}
          {error ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2.5 bg-black/70 px-4 text-center text-[12px] leading-5 text-white/85">
              <span>{error.message}</span>
              <div className="flex flex-wrap items-center justify-center gap-2">
                {error.canOpenSettings ? (
                  <Button
                    variant="primary"
                    size="xs"
                    onClick={() => void openSystemMediaSettings(settingsKindOfError(error))}
                  >
                    打开系统设置
                  </Button>
                ) : null}
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => setRetryNonce((value) => value + 1)}
                >
                  重试
                </Button>
              </div>
            </div>
          ) : null}
          {recording ? (
            <div className="absolute left-3 top-3 inline-flex items-center gap-1.5 rounded-full bg-black/65 px-2 py-1 text-[11px] font-medium text-white">
              <span className="h-2 w-2 animate-pulse rounded-full bg-red-500" />
              REC {formatElapsed(elapsedMs)} / 03:00
            </div>
          ) : null}
          {mode === "video" && ready && !recording ? (
            <div className="pointer-events-none absolute bottom-3 left-1/2 max-w-[90%] -translate-x-1/2 whitespace-nowrap rounded-full bg-black/55 px-2.5 py-1 text-[10.5px] text-white/80">
              {silentVideo
                ? "未获得麦克风权限，将录制无声视频 · 发送前自动压缩"
                : "最长录制 3 分钟，发送前会自动压缩"}
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-3)]">
          <Button
            variant="secondary"
            size="xs"
            icon={<RefreshCw size={12} />}
            disabled={!ready || recording}
            onClick={() => setFacing((value) => (value === "user" ? "environment" : "user"))}
          >
            切换摄像头
          </Button>
          <span>
            {mode === "photo"
              ? "拍照后直接插入输入框"
              : "录像结束后直接插入输入框，并自动压缩"}
          </span>
        </div>
      </div>
    </Modal>
  );
}
