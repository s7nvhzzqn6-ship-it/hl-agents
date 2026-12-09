import type { TurnFileView } from "@hl/protocol";

/** 产物类型：决定预览窗口的渲染方式和可用操作 */
export type ArtifactKind = "image" | "html" | "text" | "pdf" | "docx" | "xlsx" | "pcap" | "video" | "other";

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg"]);
const HTML_EXT = new Set(["html", "htm"]);
const PCAP_EXT = new Set(["pcap", "pcapng", "cap"]);
const VIDEO_EXT = new Set(["mp4", "webm", "mov", "m4v"]);
const TEXT_EXT = new Set([
  "txt", "log", "md", "markdown", "json", "yaml", "yml",
  "hex", "csv", "tsv", "xml", "js", "mjs", "css", "py", "sh",
]);

function extensionOf(file: Pick<TurnFileView, "name" | "path">): string {
  const source = file.name.includes(".") ? file.name : file.path;
  return source.split(".").pop()?.toLowerCase() ?? "";
}

/** 回复正文里可直接内联的媒体：图片与视频 */
export function inlineMediaKindOfPath(path: string): "image" | "video" | null {
  const ext = path.split(/[?#]/)[0]!.split(".").pop()?.toLowerCase() ?? "";
  if (IMAGE_EXT.has(ext)) return "image";
  if (VIDEO_EXT.has(ext)) return "video";
  return null;
}

export function artifactKind(file: Pick<TurnFileView, "name" | "path">): ArtifactKind {
  const ext = extensionOf(file);
  if (IMAGE_EXT.has(ext)) return "image";
  if (HTML_EXT.has(ext)) return "html";
  if (ext === "pdf") return "pdf";
  if (ext === "docx") return "docx";
  if (ext === "xlsx") return "xlsx";
  if (PCAP_EXT.has(ext)) return "pcap";
  if (VIDEO_EXT.has(ext)) return "video";
  if (TEXT_EXT.has(ext)) return "text";
  return "other";
}

export const artifactKindLabel: Record<ArtifactKind, string> = {
  image: "图片",
  html: "网页",
  text: "文本",
  pdf: "PDF",
  docx: "Word 文档",
  xlsx: "Excel 表格",
  pcap: "报文",
  video: "视频",
  other: "文件",
};

export function artifactCanPreview(kind: ArtifactKind): boolean {
  return kind !== "other";
}

export function artifactIsMarkdown(file: Pick<TurnFileView, "name" | "path">): boolean {
  const ext = extensionOf(file);
  return ext === "md" || ext === "markdown";
}

export function artifactIsJson(file: Pick<TurnFileView, "name" | "path">): boolean {
  return extensionOf(file) === "json";
}
