import type { TurnFileView } from "@hl/contracts";

/** 产物类型：决定预览窗口的渲染方式和可用操作 */
export type ArtifactKind = "image" | "html" | "text" | "pdf" | "docx" | "xlsx" | "pcap" | "video" | "other";

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg"]);
const HTML_EXT = new Set(["html", "htm"]);
const PCAP_EXT = new Set(["pcap", "pcapng", "cap"]);
const VIDEO_EXT = new Set(["mp4", "webm", "mov", "m4v"]);
const TEXT_EXT = new Set([
  "txt", "log", "md", "markdown", "json", "jsonc", "yaml", "yml",
  "hex", "csv", "tsv", "xml", "svg",
  // 脚本 / 代码
  "js", "jsx", "mjs", "cjs", "ts", "tsx", "mts", "cts",
  "css", "scss", "sass", "less", "styl",
  "py", "rb", "php", "pl", "lua", "r", "jl", "scala", "groovy",
  "java", "kt", "kts", "go", "rs", "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "hxx",
  "cs", "swift", "m", "mm", "dart", "ex", "exs", "erl", "hs", "clj", "cljs", "cljc", "edn",
  "vue", "svelte", "astro", "sql", "graphql", "gql", "proto", "tf", "hcl",
  "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  // 配置 / 其它
  "toml", "ini", "cfg", "conf", "properties", "env", "gitignore", "editorconfig",
  "dockerfile", "makefile", "cmake", "gradle", "patch", "diff", "lock",
]);

function extensionOf(file: Pick<TurnFileView, "name" | "path">): string {
  // 只取最后一段文件名，避免目录名里的点被误当扩展名；无扩展名时返回文件名本身，
  // 以便 Dockerfile / Makefile 这类约定名能命中 TEXT_EXT。
  const source = file.name.includes(".") ? file.name : file.path;
  const base = source.split(/[\\/]/).at(-1) ?? source;
  const dot = base.lastIndexOf(".");
  return (dot > 0 ? base.slice(dot + 1) : base).toLowerCase();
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

/** 扩展名 → highlight.js 语言名，用于纯文本/代码文件的语法高亮 */
const LANGUAGE_BY_EXT: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  json: "json", jsonc: "json", yaml: "yaml", yml: "yaml",
  xml: "xml", svg: "xml", html: "xml", htm: "xml",
  css: "css", scss: "css", sass: "css", less: "css",
  py: "python", rb: "ruby", php: "php", pl: "perl", lua: "lua", r: "r",
  java: "java", kt: "kotlin", kts: "kotlin", go: "go", rs: "rust",
  c: "c", h: "c", cc: "cpp", cpp: "cpp", cxx: "cpp", hpp: "cpp", hh: "cpp", hxx: "cpp",
  cs: "csharp", swift: "swift", dart: "dart", scala: "scala",
  sh: "bash", bash: "bash", zsh: "bash", fish: "bash", ps1: "powershell", bat: "dos", cmd: "dos",
  sql: "sql", graphql: "graphql", gql: "graphql", proto: "protobuf",
  toml: "ini", ini: "ini", cfg: "ini", conf: "ini", properties: "ini", env: "ini",
  dockerfile: "dockerfile", makefile: "makefile", cmake: "cmake", gradle: "gradle",
  md: "markdown", markdown: "markdown", patch: "diff", diff: "diff",
  graphqls: "graphql", tf: "terraform", hcl: "terraform",
};

export function artifactLanguage(file: Pick<TurnFileView, "name" | "path">): string | null {
  return LANGUAGE_BY_EXT[extensionOf(file)] ?? null;
}
