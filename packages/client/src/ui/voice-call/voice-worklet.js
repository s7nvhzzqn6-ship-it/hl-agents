/**
 * 语音通话 AudioWorklet（纯 JS，作为静态资源由 Vite 输出）：
 * - 采集：把输入音频按目标采样率降采样为 PCM16 分帧（默认 40ms），并计算 RMS 电平；
 * - 播放：接收 PCM16 音频块，重采样到 AudioContext 采样率写入队列边收边播；
 * - flush：清空队列并做约 20ms 淡出防爆音，同时上报已播放毫秒数；
 * - 通过 MessagePort 与主线程通信。
 */
class VoiceWorkletProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.inputRate = sampleRate;
    this.targetRate = 24000;
    this.frameMs = 40;
    this.frameSamples = Math.round((this.targetRate * this.frameMs) / 1000);
    this.captureResamplePos = 0;
    this.captureAcc = 0;
    this.captureAccCount = 0;
    this.captureInitialized = false;
    this.captureSamples = new Int16Array(this.frameSamples);
    this.captureCount = 0;
    this.captureEnergy = 0;
    this.captureEnergyCount = 0;
    this.prevInputSample = 0;

    // 播放队列（Float32，已重采样到 context sampleRate）
    this.playQueue = new Float32Array(0);
    this.playRead = 0;
    this.playWrite = 0;
    this.lastOutput = 0;
    this.fadeRemaining = 0;
    this.fadeTotal = Math.max(1, Math.round(sampleRate * 0.02));
    this.fadeStart = 0;
    this.playedSamples = 0;
    this.reportedAt = 0;

    this.port.onmessage = (event) => this.onMessage(event.data);
    this.port.postMessage({ type: "ready", sampleRate });
  }

  onMessage(message) {
    if (!message || typeof message !== "object") return;
    if (message.type === "config") {
      if (Number.isFinite(message.inputSampleRate) && message.inputSampleRate > 0) {
        this.targetRate = Math.max(8000, Math.min(48000, Math.round(message.inputSampleRate)));
      }
      if (Number.isFinite(message.frameMs) && message.frameMs >= 10) {
        this.frameMs = Math.max(10, Math.min(100, Math.round(message.frameMs)));
      }
      this.frameSamples = Math.max(1, Math.round((this.targetRate * this.frameMs) / 1000));
      this.captureSamples = new Int16Array(this.frameSamples);
      this.captureCount = 0;
      this.captureEnergy = 0;
      this.captureEnergyCount = 0;
      this.resetCaptureResampler();
      this.resetPlayback();
      return;
    }
    if (message.type === "play") {
      const pcm = message.pcm;
      const rate = Number.isFinite(message.sampleRate) && message.sampleRate > 0 ? message.sampleRate : 24000;
      if (!(pcm instanceof ArrayBuffer) || pcm.byteLength < 2) return;
      const samples = new Int16Array(pcm);
      const out = this.resamplePcm16(samples, rate, sampleRate);
      this.enqueuePlayback(out);
      return;
    }
    if (message.type === "flush") {
      this.port.postMessage({ type: "flushed", playedMs: this.playedMs() });
      this.resetPlayback();
      return;
    }
    if (message.type === "resetPlayed") {
      this.playedSamples = 0;
      return;
    }
  }

  resetCaptureResampler() {
    this.captureResamplePos = 0;
    this.captureAcc = 0;
    this.captureAccCount = 0;
    this.captureInitialized = false;
    this.prevInputSample = 0;
  }

  resetPlayback() {
    const last = this.lastOutput;
    // 淡出：不从队列取新数据，而是在输出端用 20ms 衰减尾音避免爆音
    this.playQueue = new Float32Array(0);
    this.playRead = 0;
    this.playWrite = 0;
    if (Math.abs(last) > 0.0005) {
      this.fadeRemaining = this.fadeTotal;
      this.fadeStart = last;
    } else {
      this.fadeRemaining = 0;
    }
    this.lastOutput = 0;
    this.playedSamples = 0;
  }

  playedMs() {
    return (this.playedSamples / sampleRate) * 1000;
  }

  enqueuePlayback(samples) {
    if (!samples || samples.length === 0) return;
    const needed = this.playWrite + samples.length;
    if (needed > this.playQueue.length) {
      const current = this.playQueue.subarray(this.playRead, this.playWrite);
      // 预分配与扩容：与已排队数据合并到更大的缓冲区
      let capacity = Math.max(1024, this.playQueue.length * 2 || 4096);
      while (capacity < current.length + samples.length) capacity *= 2;
      const next = new Float32Array(capacity);
      next.set(current, 0);
      this.playQueue = next;
      this.playRead = 0;
      this.playWrite = current.length;
    }
    this.playQueue.set(samples, this.playWrite);
    this.playWrite += samples.length;
  }

  resamplePcm16(samples, fromRate, toRate) {
    const outLength = Math.max(1, Math.round((samples.length * toRate) / fromRate));
    const out = new Float32Array(outLength);
    if (fromRate === toRate) {
      for (let i = 0; i < outLength; i += 1) out[i] = (samples[Math.min(i, samples.length - 1)] ?? 0) / 32768;
      return out;
    }
    const ratio = fromRate / toRate;
    for (let i = 0; i < outLength; i += 1) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const a = (samples[Math.min(idx, samples.length - 1)] ?? 0) / 32768;
      const b = (samples[Math.min(idx + 1, samples.length - 1)] ?? 0) / 32768;
      out[i] = a + (b - a) * frac;
    }
    return out;
  }

  capture(input) {
    const length = input.length;
    if (length === 0) return;
    // 线性插值降采样：先基于 context 输入采样率到目标采样率
    const ratio = this.inputRate / this.targetRate;
    for (let i = 0; i < length; i += 1) {
      const sample = input[i];
      if (!this.captureInitialized) {
        this.captureInitialized = true;
        this.prevInputSample = sample;
        this.captureResamplePos = 0;
      }
      // 把输入序列按 ratio 抽点：累加当前区间平均，足够平滑且开销低
      this.captureAcc += sample;
      this.captureAccCount += 1;
      this.captureResamplePos += 1;
      if (this.captureResamplePos >= ratio) {
        const avg = this.captureAcc / Math.max(1, this.captureAccCount);
        this.captureAcc = 0;
        this.captureAccCount = 0;
        this.captureResamplePos -= ratio;
        const clamped = Math.max(-1, Math.min(1, avg));
        this.captureSamples[this.captureCount++] = Math.round(clamped * 32767);
        this.captureEnergy += clamped * clamped;
        this.captureEnergyCount += 1;
        if (this.captureCount >= this.frameSamples) {
          this.flushCaptureFrame();
        }
      } else {
        // 采样保持平滑：降采样比 >1 时累加平均已实现抗混叠，这里仅更新上一个样本
        this.prevInputSample = sample;
      }
    }
  }

  flushCaptureFrame() {
    if (this.captureCount === 0) return;
    const pcm = this.captureSamples.buffer.slice(0, this.captureCount * 2);
    const rms = Math.sqrt(this.captureEnergy / Math.max(1, this.captureEnergyCount));
    this.port.postMessage(
      { type: "capture", pcm, rms, frameMs: (this.captureCount / this.targetRate) * 1000 },
      [pcm],
    );
    this.captureCount = 0;
    this.captureEnergy = 0;
    this.captureEnergyCount = 0;
  }

  readPlaybackSample() {
    if (this.fadeRemaining > 0) {
      const progress = this.fadeRemaining / this.fadeTotal;
      const value = this.fadeStart * progress;
      this.fadeRemaining -= 1;
      this.lastOutput = value;
      return value;
    }
    if (this.playRead >= this.playWrite) {
      // 队列播完：压缩已读空间，避免无限增长
      if (this.playRead > 0) {
        this.playQueue = new Float32Array(0);
        this.playRead = 0;
        this.playWrite = 0;
      }
      this.lastOutput = 0;
      return 0;
    }
    const value = this.playQueue[this.playRead++] ?? 0;
    this.lastOutput = value;
    this.playedSamples += 1;
    return value;
  }

  process(inputs, outputs) {
    const input = inputs[0] && inputs[0][0] ? inputs[0][0] : null;
    if (input) this.capture(input);
    const output = outputs[0] && outputs[0][0] ? outputs[0][0] : null;
    if (output) {
      for (let i = 0; i < output.length; i += 1) output[i] = this.readPlaybackSample();
      const queuedMs = ((this.playWrite - this.playRead + this.fadeRemaining) / sampleRate) * 1000;
      const now = currentTime;
      if (now - this.reportedAt > 0.08 || queuedMs === 0) {
        this.reportedAt = now;
        this.port.postMessage({
          type: "stats",
          playedMs: this.playedMs(),
          queuedMs,
          active: queuedMs > 0,
        });
      }
    }
    return true;
  }
}

registerProcessor("hl-voice-worklet", VoiceWorkletProcessor);
