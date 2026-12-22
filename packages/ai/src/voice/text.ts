/** 语音通话文本处理：可朗读文本清洗与流式分句。 */

const MAX_SPEAKABLE_CHARS = 1200;

/**
 * 把 Markdown / 代码块清洗成适合朗读的纯文本：
 * - 去掉围栏代码块（代码不适合直接朗读）
 * - 链接保留可读文字，图片去掉
 * - 去掉常见 Markdown 标记与多余空白
 */
export function speakableText(input: string, maxChars = MAX_SPEAKABLE_CHARS): string {
  if (!input) return "";
  let text = input.replace(/\r\n?/g, "\n");
  // 去掉围栏代码块（含未闭合的残余）
  text = text.replace(/```[\s\S]*?(?:```|$)/g, " ");
  // 行内代码去掉反引号保留内容
  text = text.replace(/`([^`\n]+)`/g, "$1");
  // 图片整体去掉，链接保留文字
  text = text.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  // 标题/引用/列表前缀
  text = text.replace(/^\s{0,3}(?:#{1,6}|>+|[-*+]|\d+\.)\s+/gm, "");
  // 粗体/斜体/删除线
  text = text.replace(/(\*\*|__)(.*?)\1/g, "$2");
  text = text.replace(/(\*|_)(.*?)\1/g, "$2");
  text = text.replace(/~~(.*?)~~/g, "$1");
  // 分隔线
  text = text.replace(/^\s*[-*_]{3,}\s*$/gm, " ");
  // 多余空白
  text = text.replace(/[ \t]+/g, " ").replace(/\n{2,}/g, "\n").trim();
  if (text.length > maxChars) {
    const cut = text.slice(0, maxChars);
    const lastStop = Math.max(
      cut.lastIndexOf("。"),
      cut.lastIndexOf("！"),
      cut.lastIndexOf("？"),
      cut.lastIndexOf("."),
      cut.lastIndexOf("!"),
      cut.lastIndexOf("?"),
      cut.lastIndexOf("\n"),
    );
    text = lastStop > maxChars * 0.5 ? cut.slice(0, lastStop + 1) : cut;
  }
  return text;
}

const STRONG_END = /[。！？；.!?;]/;
const SOFT_END = /[，,、：:\n]/;

export interface SentenceSplitterOptions {
  /** 过短片段合并阈值（字符数） */
  minLength?: number;
  /** 首个片段允许的早切分长度：到逗号且已有这么多字即可提前产出以降低首音延迟 */
  firstSoftMin?: number;
  /** 单段最大长度，超过后在空白处强制切分 */
  maxLength?: number;
}

/**
 * 流式分句器：push 文本增量，返回本次可立刻送 TTS 的片段。
 * 句末标点（中英文）与换行触发切分；首个片段在逗号/顿号处可提前切出，
 * 过短片段与下一段合并，最后由 flush() 吐出剩余文本。
 */
export class StreamingSentenceSplitter {
  private buffer = "";
  private first = true;
  private readonly minLength: number;
  private readonly firstSoftMin: number;
  private readonly maxLength: number;

  constructor(options: SentenceSplitterOptions = {}) {
    this.minLength = Math.max(1, options.minLength ?? 8);
    this.firstSoftMin = Math.max(2, options.firstSoftMin ?? 6);
    this.maxLength = Math.max(20, options.maxLength ?? 240);
  }

  push(delta: string): string[] {
    if (!delta) return [];
    this.buffer += delta;
    return this.drain(false);
  }

  flush(): string[] {
    const out = this.drain(true);
    const rest = this.buffer.trim();
    this.buffer = "";
    if (rest) out.push(rest);
    this.first = false;
    return out;
  }

  /** 当前尚未吐出的缓冲文本（打断时可用于保留未朗读部分，不常用） */
  pending(): string {
    return this.buffer;
  }

  private drain(final: boolean): string[] {
    const out: string[] = [];
    for (;;) {
      let cut = -1;
      let hard = false;
      for (let i = 0; i < this.buffer.length; i += 1) {
        const ch = this.buffer[i]!;
        if (STRONG_END.test(ch)) {
          // 连续标点（如 ？！、...）一起带上
          let end = i + 1;
          while (end < this.buffer.length && /[。！？；.!?;）)」』”"'…]/.test(this.buffer[end]!)) end += 1;
          cut = end;
          hard = true;
          break;
        }
        if (ch === "\n") {
          cut = i + 1;
          hard = true;
          break;
        }
      }
      if (cut < 0) {
        const soft = this.buffer.search(SOFT_END);
        if (soft >= 0) {
          const candidate = this.buffer.slice(0, soft + 1).trim();
          const threshold = this.first ? this.firstSoftMin : this.minLength;
          if (candidate.length >= threshold) {
            cut = soft + 1;
          }
        }
      }
      if (cut < 0) {
        // 过短片段：句末出现但整段太短且尚未 flush，继续等下一段合并
        const strong = this.buffer.search(STRONG_END);
        if (strong >= 0) {
          const candidate = this.buffer.slice(0, strong + 1).trim();
          const rest = this.buffer.slice(strong + 1);
          if (candidate.length < this.minLength && !final && !STRONG_END.test(rest.trim()[0] ?? "")) {
            // 如果已积累超过 maxLength 则强制切
            if (this.buffer.length < this.maxLength) break;
          }
          cut = strong + 1;
          hard = true;
        }
      }
      if (cut < 0 && this.buffer.length > this.maxLength) {
        // 超长无标点：在最近空白/逗号处切
        const slice = this.buffer.slice(0, this.maxLength);
        const at = Math.max(slice.lastIndexOf(" "), slice.lastIndexOf("，"), slice.lastIndexOf(","));
        cut = at > this.maxLength * 0.4 ? at + 1 : this.maxLength;
      }
      if (cut < 0) break;
      const piece = this.buffer.slice(0, cut).trim();
      this.buffer = this.buffer.slice(cut);
      if (!piece) continue;
      // 短句合并：硬切分但太短时与缓冲前缀合并为一个片段
      if (hard && piece.length < this.minLength && !final) {
        const nextHard = this.buffer.search(STRONG_END);
        if (nextHard >= 0 && nextHard < this.minLength) {
          const merged = (piece + this.buffer.slice(0, nextHard + 1)).trim();
          this.buffer = this.buffer.slice(nextHard + 1);
          out.push(merged);
          this.first = false;
          continue;
        }
        if (!this.buffer.trim()) {
          // 等更多输入
          this.buffer = piece + this.buffer;
          break;
        }
      }
      out.push(piece);
      this.first = false;
    }
    return out;
  }
}

/** 一次性切分文本（供测试/非流式场景） */
export function splitSpeakableSentences(
  input: string,
  options?: SentenceSplitterOptions,
): string[] {
  const splitter = new StreamingSentenceSplitter(options);
  const out = splitter.push(input);
  out.push(...splitter.flush());
  return out.map((piece) => piece.trim()).filter(Boolean);
}

export function isPcmFormat(format: string | undefined): boolean {
  return (format ?? "").toLowerCase() === "pcm";
}

export function mimeForAudioFormat(format: string): string {
  switch ((format || "").toLowerCase()) {
    case "pcm":
      return "audio/pcm";
    case "mp3":
      return "audio/mpeg";
    case "wav":
      return "audio/wav";
    case "opus":
    case "ogg":
      return "audio/ogg";
    default:
      return "audio/mpeg";
  }
}
