import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../../../core/index.ts";
import { errorMessage } from "../schema.ts";

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

function base64ToUint8(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

/** 语音设置测试：试听 TTS 与录音转写 STT，均使用已保存配置。 */
export function useVoiceTests() {
  const [ttsBusy, setTtsBusy] = useState(false);
  const [ttsResult, setTtsResult] = useState<string | null>(null);
  const [sttBusy, setSttBusy] = useState(false);
  const [sttResult, setSttResult] = useState<string | null>(null);
  const [recording, setRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [testError, setTestError] = useState<string | null>(null);

  const audioSourceRef = useRef<AudioBufferSourceNode | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const recordStreamRef = useRef<MediaStream | null>(null);
  const recordChunksRef = useRef<Blob[]>([]);
  const recordTimerRef = useRef<number | null>(null);
  const recordStopTimerRef = useRef<number | null>(null);

  const stopTestAudio = useCallback((): void => {
    try {
      audioSourceRef.current?.stop();
    } catch {
      // ignore
    }
    audioSourceRef.current = null;
  }, []);

  const stopRecording = useCallback((): void => {
    if (recordTimerRef.current !== null) {
      window.clearInterval(recordTimerRef.current);
      recordTimerRef.current = null;
    }
    if (recordStopTimerRef.current !== null) {
      window.clearTimeout(recordStopTimerRef.current);
      recordStopTimerRef.current = null;
    }
    const recorder = recorderRef.current;
    if (recorder && recorder.state !== "inactive") {
      try {
        recorder.stop();
      } catch {
        // ignore
      }
    }
  }, []);

  useEffect(
    () => () => {
      stopTestAudio();
      stopRecording();
      for (const track of recordStreamRef.current?.getTracks() ?? []) track.stop();
      void audioCtxRef.current?.close().catch(() => undefined);
    },
    [stopRecording, stopTestAudio],
  );

  async function testTts(sampleRate?: number): Promise<void> {
    if (ttsBusy) return;
    setTtsBusy(true);
    setTestError(null);
    setTtsResult(null);
    stopTestAudio();
    try {
      const result = await api.testVoiceTts({ text: "你好，这是一段语音合成测试。" });
      const bytes = base64ToUint8(result.audioBase64);
      const ctx = audioCtxRef.current ?? new AudioContext();
      audioCtxRef.current = ctx;
      await ctx.resume().catch(() => undefined);
      let buffer: AudioBuffer;
      if (result.format === "pcm" || result.mime.toLowerCase().includes("pcm")) {
        const copy = bytes.slice();
        const samples = new Int16Array(
          copy.buffer,
          copy.byteOffset,
          Math.floor(copy.byteLength / 2),
        );
        const rate = result.sampleRate ?? sampleRate ?? 24000;
        buffer = ctx.createBuffer(1, Math.max(1, samples.length), rate);
        const channel = buffer.getChannelData(0);
        for (let i = 0; i < samples.length; i += 1) channel[i] = samples[i]! / 32768;
      } else {
        buffer = await ctx.decodeAudioData(bytes.slice().buffer);
      }
      const source = ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(ctx.destination);
      audioSourceRef.current = source;
      source.onended = () => {
        if (audioSourceRef.current === source) audioSourceRef.current = null;
      };
      source.start();
      const modeLabel =
        result.mode === "sse"
          ? "流式 SSE（speech.audio.delta）"
          : result.mode === "audio-stream"
            ? "分块音频流"
            : "整段返回";
      setTtsResult(`试听已播放（上游模式：${modeLabel}）`);
    } catch (caught) {
      setTestError(errorMessage(caught));
    } finally {
      setTtsBusy(false);
    }
  }

  async function startSttTest(): Promise<void> {
    if (sttBusy) return;
    setTestError(null);
    setSttResult(null);
    if (
      !navigator.mediaDevices?.getUserMedia ||
      typeof MediaRecorder === "undefined" ||
      !window.isSecureContext
    ) {
      setTestError(
        "当前环境无法录音：需要 localhost 或 HTTPS 安全上下文，并使用支持 MediaRecorder 的浏览器。",
      );
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      recordStreamRef.current = stream;
      const mime = MediaRecorder.isTypeSupported("audio/webm") ? "audio/webm" : "";
      const recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      recorderRef.current = recorder;
      recordChunksRef.current = [];
      recorder.ondataavailable = (event) => {
        if (event.data.size > 0) recordChunksRef.current.push(event.data);
      };
      recorder.onstop = () => {
        for (const track of stream.getTracks()) track.stop();
        recordStreamRef.current = null;
        recorderRef.current = null;
        setRecording(false);
        const blob = new Blob(recordChunksRef.current, { type: recorder.mimeType || "audio/webm" });
        recordChunksRef.current = [];
        if (blob.size === 0) {
          setTestError("没有录到音频，请检查麦克风权限后重试。");
          return;
        }
        setSttBusy(true);
        void blob
          .arrayBuffer()
          .then(async (buffer) => {
            const audioBase64 = uint8ToBase64(new Uint8Array(buffer));
            const result = await api.testVoiceStt({
              audioBase64,
              mime: blob.type || "audio/webm",
              filename: blob.type.includes("wav") ? "test.wav" : "test.webm",
            });
            setSttResult(result.text || "（未识别到文本）");
          })
          .catch((caught) => setTestError(errorMessage(caught)))
          .finally(() => setSttBusy(false));
      };
      recorder.start();
      setRecording(true);
      setRecordingSeconds(0);
      recordTimerRef.current = window.setInterval(() => {
        setRecordingSeconds((value) => value + 1);
      }, 1000);
      recordStopTimerRef.current = window.setTimeout(() => stopRecording(), 8000);
    } catch (caught) {
      setTestError(errorMessage(caught));
    }
  }

  return {
    ttsBusy,
    ttsResult,
    sttBusy,
    sttResult,
    recording,
    recordingSeconds,
    testError,
    testTts,
    startSttTest,
    stopRecording,
  };
}

export type VoiceTests = ReturnType<typeof useVoiceTests>;
