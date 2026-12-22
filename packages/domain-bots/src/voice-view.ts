import type { VoiceSettings, VoiceSettingsView } from "@hl/contracts";

function isLocalUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0";
  } catch {
    return false;
  }
}

function authOk(baseUrl: string, apiKey?: string): boolean {
  return Boolean(apiKey && apiKey.trim()) || isLocalUrl(baseUrl);
}

/** 构造对外语音设置视图：不泄漏 key，只给 hasApiKey/ready 与生效值 */
export function availableVoiceView(settings: VoiceSettings): VoiceSettingsView {
  const { stt, tts, realtime } = settings;
  const { apiKey: sttKey, ...sttRest } = stt;
  const { apiKey: ttsKey, ...ttsRest } = tts;
  const { apiKey: rtKey, ...rtRest } = realtime;
  const sttReady = Boolean(sttRest.baseUrl && sttRest.model && authOk(sttRest.baseUrl, sttKey));
  const ttsReady = Boolean(ttsRest.baseUrl && ttsRest.model && ttsRest.voice && authOk(ttsRest.baseUrl, ttsKey));
  const rtReady = Boolean(rtRest.baseUrl && rtRest.model && authOk(rtRest.baseUrl, rtKey));
  return {
    engine: settings.engine,
    language: settings.language,
    vad: { ...settings.vad },
    stt: { ...sttRest, hasApiKey: Boolean(sttKey), ready: sttReady },
    tts: { ...ttsRest, hasApiKey: Boolean(ttsKey), ready: ttsReady },
    realtime: { ...rtRest, hasApiKey: Boolean(rtKey), ready: rtReady },
  };
}
