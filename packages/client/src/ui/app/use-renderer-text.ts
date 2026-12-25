import { useEffect, useState } from "react";
import type { ArtifactRef } from "./artifacts.ts";

/** 面板统一读取正文，渲染器保持无状态；seq 递增可强制重新读取（保存后刷新） */
export function useRendererText(
  file: ArtifactRef | null,
  load: ((file: ArtifactRef) => Promise<string>) | undefined,
  seq: number,
  fileKey: string,
): { text: string | null; error: string | null } {
  const [state, setState] = useState<{ text: string | null; error: string | null }>({ text: null, error: null });
  useEffect(() => {
    if (!file || !load) {
      setState({ text: null, error: null });
      return;
    }
    let alive = true;
    setState({ text: null, error: null });
    void load(file)
      .then((value) => {
        if (alive) setState({ text: value, error: null });
      })
      .catch((caught: unknown) => {
        if (alive) setState({ text: null, error: caught instanceof Error ? caught.message : String(caught) });
      });
    return () => {
      alive = false;
    };
  }, [fileKey, load, seq]);
  return state;
}
