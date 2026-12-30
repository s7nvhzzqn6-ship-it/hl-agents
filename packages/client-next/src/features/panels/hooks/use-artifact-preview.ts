import { useEffect, useState } from "react";
import { api } from "../../../core/index.ts";
import { errorMessage } from "../types.ts";

export type PreviewKind = "image" | "pdf" | "html" | "video" | "audio" | "markdown" | "text" | "binary";

const IMAGE_EXT = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg"]);
const VIDEO_EXT = new Set(["mp4", "webm", "mov", "m4v"]);
const AUDIO_EXT = new Set(["mp3", "wav", "ogg", "m4a", "flac"]);
const BINARY_EXT = new Set([
  "zip", "tar", "gz", "tgz", "7z", "rar", "exe", "dll", "so", "dylib",
  "woff", "woff2", "ttf", "otf", "docx", "xlsx", "pptx", "doc", "xls",
]);
const HTML_EXT = new Set(["html", "htm"]);
const MARKDOWN_EXT = new Set(["md", "markdown", "mdx"]);

export function extensionOf(path: string): string {
  const name = path.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  return dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
}

export function previewKindOf(path: string, hint?: string): PreviewKind {
  const ext = extensionOf(path);
  const normalizedHint = hint?.toLowerCase();
  if (normalizedHint === "image" || IMAGE_EXT.has(ext)) return "image";
  if (normalizedHint === "pdf" || ext === "pdf") return "pdf";
  if (normalizedHint === "html" || HTML_EXT.has(ext)) return "html";
  if (VIDEO_EXT.has(ext)) return "video";
  if (AUDIO_EXT.has(ext)) return "audio";
  if (normalizedHint === "markdown" || MARKDOWN_EXT.has(ext)) return "markdown";
  if (normalizedHint === "binary" || BINARY_EXT.has(ext)) return "binary";
  return "text";
}

export interface TextFileState {
  text: string | null;
  loading: boolean;
  error: string | null;
  reload: () => void;
}

/** 读取工作区文本内容；取消/切换路径时忽略陈旧响应，切换文件时立即丢弃旧文本。 */
export function useWorkspaceText(botId: string, path: string | null): TextFileState {
  const key = botId && path ? `${botId}\0${path}` : "";
  const [state, setState] = useState<{
    key: string;
    text: string | null;
    loading: boolean;
    error: string | null;
  }>({ key: "", text: null, loading: false, error: null });
  const [seq, setSeq] = useState(0);

  useEffect(() => {
    if (!botId || !path) {
      setState({ key: "", text: null, loading: false, error: null });
      return;
    }
    let alive = true;
    setState((previous) =>
      previous.key === key
        ? { ...previous, loading: true, error: null }
        : { key, text: null, loading: true, error: null },
    );
    void api
      .workspaceText(botId, path)
      .then((value) => {
        if (!alive) return;
        setState((previous) =>
          previous.key === key
            ? { ...previous, text: value, loading: false, error: null }
            : previous,
        );
      })
      .catch((caught: unknown) => {
        if (!alive) return;
        setState((previous) =>
          previous.key === key
            ? { ...previous, text: null, loading: false, error: errorMessage(caught) }
            : previous,
        );
      });
    return () => {
      alive = false;
    };
  }, [botId, path, key, seq]);

  const sameKey = state.key === key;
  return {
    text: sameKey ? state.text : null,
    loading: key ? (!sameKey ? true : state.loading) : false,
    error: sameKey ? state.error : null,
    reload: () => setSeq((value) => value + 1),
  };
}
