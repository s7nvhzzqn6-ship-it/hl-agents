/** 简报与安静时段设置（按 host 保存；用于“今天”页的简报偏好与后续推送调度）。 */
import path from "node:path";
import { atomicWriteJson, loadJsonState } from "@hl/harness";

export interface DigestSettings {
  /** 每天简报时间 HH:mm（本地时间） */
  digestTime: string;
  /** 安静时段（本地时间），此区间内非紧急事项只进入“今天”，不即时推送 */
  quietStart: string;
  quietEnd: string;
  /** 是否为“主助理简报”附带一段模型摘要（关闭则只显示结构化汇总） */
  narrative: boolean;
}

const DEFAULT_SETTINGS: DigestSettings = {
  digestTime: "09:00",
  quietStart: "22:00",
  quietEnd: "08:00",
  narrative: false,
};

function timeOr(value: unknown, fallback: string): string {
  return typeof value === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : fallback;
}

export class DigestSettingsStore {
  private readonly file: string;
  private settings: DigestSettings = { ...DEFAULT_SETTINGS };
  private loaded = false;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, "digest-settings.json");
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    const loaded = await loadJsonState<Partial<DigestSettings>>(
      this.file,
      (raw) => (raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Partial<DigestSettings>) : null),
    );
    if (!loaded.data) return;
    this.settings = {
      digestTime: timeOr(loaded.data.digestTime, DEFAULT_SETTINGS.digestTime),
      quietStart: timeOr(loaded.data.quietStart, DEFAULT_SETTINGS.quietStart),
      quietEnd: timeOr(loaded.data.quietEnd, DEFAULT_SETTINGS.quietEnd),
      narrative: loaded.data.narrative === true,
    };
  }

  get(): DigestSettings {
    return { ...this.settings };
  }

  async update(patch: Partial<DigestSettings>): Promise<DigestSettings> {
    await this.load();
    this.settings = {
      digestTime: timeOr(patch.digestTime, this.settings.digestTime),
      quietStart: timeOr(patch.quietStart, this.settings.quietStart),
      quietEnd: timeOr(patch.quietEnd, this.settings.quietEnd),
      narrative: patch.narrative !== undefined ? patch.narrative === true : this.settings.narrative,
    };
    await atomicWriteJson(this.file, this.settings);
    return this.get();
  }
}
