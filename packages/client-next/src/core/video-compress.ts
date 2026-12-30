/**
 * 浏览器端视频压缩：使用 canvas + MediaRecorder 转码为 H.264/VP9。
 * 质量策略：长边最高 1920（1080p），按分辨率给足码率上限并保留音频；
 * 若源视频本身已是网页可播放格式且转码后反而更大，则保留原视频。
 */

export const MAX_DM_VIDEO_SOURCE_BYTES = 300 * 1024 * 1024;
export const MAX_DM_VIDEO_UPLOAD_BYTES = 64 * 1024 * 1024;
export const MAX_DM_VIDEO_DURATION_MS = 5 * 60 * 1000;

const VIDEO_MIME_BY_EXT: Record<string, string> = {
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  ogv: "video/ogg",
};

const UPLOADABLE_VIDEO_MIMES = new Set(["video/mp4", "video/webm", "video/ogg"]);

export interface CompressedVideoResult {
  blob: Blob;
  name: string;
  mime: string;
  width: number;
  height: number;
  durationMs: number;
  compressed: boolean;
  originalSize: number;
}

export function normalizeVideoMime(file: File): string | null {
  const declared = file.type.trim().toLowerCase();
  if (declared.startsWith("video/")) return declared;
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return VIDEO_MIME_BY_EXT[ext] ?? null;
}

export function isUploadableVideoMime(mime: string): boolean {
  return UPLOADABLE_VIDEO_MIMES.has(mime);
}

export function formatVideoDuration(ms: number): string {
  const totalSeconds = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

function pickRecorderMime(): { recorderMime: string; baseMime: string } {
  if (typeof MediaRecorder === "undefined") {
    throw new Error("当前环境不支持视频压缩");
  }
  const candidates = [
    "video/mp4;codecs=avc1.640028,mp4a.40.2",
    "video/mp4;codecs=avc1.42E01E,mp4a.40.2",
    "video/mp4",
    "video/webm;codecs=vp9,opus",
    "video/webm;codecs=vp8,opus",
    "video/webm",
  ];
  for (const candidate of candidates) {
    if (MediaRecorder.isTypeSupported(candidate)) {
      return {
        recorderMime: candidate,
        baseMime: candidate.split(";")[0] || "video/webm",
      };
    }
  }
  throw new Error("当前环境不支持视频编码");
}

function replaceExtension(name: string, mime: string): string {
  const base = name.replace(/\.[^.]+$/, "") || "video";
  const ext = mime === "video/mp4" ? "mp4" : mime === "video/webm" ? "webm" : "ogv";
  return `${base}.${ext}`;
}

function waitForMetadata(video: HTMLVideoElement, timeoutMs = 20_000): Promise<void> {
  return new Promise((resolve, reject) => {
    let timer = 0;
    const cleanup = (): void => {
      window.clearTimeout(timer);
      video.removeEventListener("loadedmetadata", onLoaded);
      video.removeEventListener("error", onError);
    };
    const onLoaded = (): void => {
      cleanup();
      resolve();
    };
    const onError = (): void => {
      cleanup();
      reject(new Error("无法读取视频信息，可能格式不受支持"));
    };
    video.addEventListener("loadedmetadata", onLoaded);
    video.addEventListener("error", onError);
    timer = window.setTimeout(() => {
      cleanup();
      reject(new Error("读取视频信息超时"));
    }, timeoutMs);
  });
}

async function resolveDuration(video: HTMLVideoElement): Promise<number> {
  if (Number.isFinite(video.duration) && video.duration > 0) return video.duration;
  // 部分 WebM 文件的 duration 元数据缺失，跳到末尾触发 durationchange。
  await new Promise<void>((resolve) => {
    const done = (): void => {
      video.removeEventListener("durationchange", done);
      resolve();
    };
    video.addEventListener("durationchange", done);
    video.currentTime = Number.MAX_SAFE_INTEGER;
    window.setTimeout(done, 1500);
  });
  const duration = Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0;
  video.currentTime = 0;
  return duration;
}

export async function compressVideo(
  file: File,
  onProgress?: (ratio: number) => void,
  options: { maxOutputBytes?: number } = {},
): Promise<CompressedVideoResult> {
  if (typeof window === "undefined" || typeof document === "undefined") {
    throw new Error("当前环境不支持视频压缩");
  }
  const maxOutputBytes = options.maxOutputBytes ?? MAX_DM_VIDEO_UPLOAD_BYTES;
  const { recorderMime, baseMime } = pickRecorderMime();
  const objectUrl = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.preload = "auto";
  video.playsInline = true;
  video.controls = false;
  video.setAttribute("playsinline", "true");
  video.style.cssText =
    "position:fixed;left:-9999px;top:-9999px;width:1px;height:1px;opacity:0;pointer-events:none";
  video.src = objectUrl;
  document.body.appendChild(video);

  let canvasStream: MediaStream | null = null;
  let audioContext: AudioContext | null = null;
  let recorderRef: MediaRecorder | null = null;
  let raf = 0;
  let cleaned = false;

  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    cancelAnimationFrame(raf);
    if (recorderRef && recorderRef.state !== "inactive") {
      try {
        recorderRef.stop();
      } catch {
        // 忽略停止失败
      }
    }
    canvasStream?.getTracks().forEach((track) => track.stop());
    void audioContext?.close().catch(() => undefined);
    video.pause();
    video.removeAttribute("src");
    video.load();
    video.remove();
    URL.revokeObjectURL(objectUrl);
  };

  try {
    await waitForMetadata(video);
    // HTMLVideoElement 没有 VideoFrame 的 coded/display 双尺寸；浏览器解码时已按
    // MP4/MOV 旋转元数据（例如竖拍 MOV 的 −90° tkhd matrix）处理方向，
    // video.videoWidth/videoHeight 返回旋转后的展示尺寸，下面的 drawImage(video, …)
    // 也按同一展示方向绘制，所以无需再手工 rotate，也不需要读取旋转元数据。
    const sourceWidth = video.videoWidth;
    const sourceHeight = video.videoHeight;
    if (!sourceWidth || !sourceHeight) {
      throw new Error("无法识别视频画面尺寸");
    }
    const duration = await resolveDuration(video);
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new Error("无法识别视频时长");
    }
    if (duration * 1000 > MAX_DM_VIDEO_DURATION_MS) {
      throw new Error("视频时长不能超过 5 分钟");
    }

    const longEdge = Math.max(sourceWidth, sourceHeight);
    const scale = Math.min(1, 1920 / longEdge);
    const targetWidth = Math.max(2, Math.round((sourceWidth * scale) / 2) * 2);
    const targetHeight = Math.max(2, Math.round((sourceHeight * scale) / 2) * 2);
    const fps = 30;
    const pixels = targetWidth * targetHeight;
    const qualityCap =
      pixels >= 1_800_000 ? 8_000_000 : pixels >= 850_000 ? 4_000_000 : 2_500_000;
    const sourceBitrate = (file.size * 8) / duration;
    const maxBySize = Math.floor((maxOutputBytes * 0.9 * 8) / duration) - 128_000;
    const targetVideoBitrate = Math.max(
      500_000,
      Math.min(qualityCap, Math.round(sourceBitrate * 0.85), Math.max(700_000, maxBySize)),
    );

    const canvas = document.createElement("canvas");
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const context = canvas.getContext("2d", { alpha: false });
    if (!context) throw new Error("无法创建视频压缩画布");

    canvasStream = canvas.captureStream(fps);
    const tracks: MediaStreamTrack[] = [...canvasStream.getVideoTracks()];

    try {
      const AudioCtor =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (AudioCtor) {
        audioContext = new AudioCtor();
        await audioContext.resume();
        const sourceNode = audioContext.createMediaElementSource(video);
        const destination = audioContext.createMediaStreamDestination();
        sourceNode.connect(destination);
        tracks.push(...destination.stream.getAudioTracks());
      }
    } catch {
      // 无法接管音频时仍继续压缩视频画面
      audioContext = null;
    }

    const stream = new MediaStream(tracks);
    let recorder: MediaRecorder;
    try {
      recorder = new MediaRecorder(stream, {
        mimeType: recorderMime,
        videoBitsPerSecond: targetVideoBitrate,
        audioBitsPerSecond: 128_000,
      });
    } catch {
      recorder = new MediaRecorder(stream, {
        videoBitsPerSecond: targetVideoBitrate,
      });
    }
    recorderRef = recorder;

    const chunks: Blob[] = [];
    const blob = await new Promise<Blob>((resolve, reject) => {
      let settled = false;
      const fail = (error: Error): void => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) chunks.push(event.data);
      };
      recorder.onerror = () => fail(new Error("视频压缩失败"));
      recorder.onstop = () => {
        if (settled) return;
        settled = true;
        resolve(new Blob(chunks, { type: baseMime }));
      };
      video.onerror = () => fail(new Error("视频播放失败"));
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        cancelAnimationFrame(raf);
        if (video.readyState >= 2) {
          context.drawImage(video, 0, 0, targetWidth, targetHeight);
        }
        window.setTimeout(() => {
          if (recorder.state !== "inactive") {
            try {
              recorder.stop();
            } catch {
              fail(new Error("视频压缩失败"));
            }
          }
        }, 120);
      };
      video.onended = finish;

      const draw = (): void => {
        if (video.ended) return;
        if (video.readyState >= 2) {
          // 目标画布已是旋转后的展示宽高，直接按展示帧缩放绘制，不能再叠加旋转。
          context.drawImage(video, 0, 0, targetWidth, targetHeight);
          onProgress?.(Math.min(0.99, video.currentTime / duration));
        }
        raf = requestAnimationFrame(draw);
      };

      recorder.start(1000);
      void video
        .play()
        .then(() => {
          raf = requestAnimationFrame(draw);
        })
        .catch(() => {
          fail(new Error("浏览器阻止了视频播放，无法自动压缩"));
        });
    });

    cleanup();
    const originalMime = normalizeVideoMime(file);
    if (
      blob.size >= file.size &&
      originalMime &&
      isUploadableVideoMime(originalMime) &&
      file.size <= maxOutputBytes
    ) {
      return {
        blob: file,
        name: file.name || replaceExtension("video", originalMime),
        mime: originalMime,
        width: sourceWidth,
        height: sourceHeight,
        durationMs: Math.round(duration * 1000),
        compressed: false,
        originalSize: file.size,
      };
    }
    if (blob.size > maxOutputBytes) {
      throw new Error(
        `压缩后的视频仍超过 ${Math.round(maxOutputBytes / (1024 * 1024))} MB，请剪辑后再发送`,
      );
    }
    onProgress?.(1);
    return {
      blob,
      name: replaceExtension(file.name || "video", baseMime),
      mime: baseMime,
      width: targetWidth,
      height: targetHeight,
      durationMs: Math.round(duration * 1000),
      compressed: true,
      originalSize: file.size,
    };
  } catch (error) {
    cleanup();
    throw error;
  }
}
