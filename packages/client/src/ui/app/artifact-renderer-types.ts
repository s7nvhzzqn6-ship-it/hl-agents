import type { ArtifactRef } from "./artifacts.ts";

/** 渲染器统一入参；编辑态的草稿由面板持有，渲染器只负责展示与录入 */
export interface ArtifactRendererProps {
  file: ArtifactRef;
  zoom: number;
  wrap: boolean;
  /** 已加载的正文（文本类渲染器使用） */
  text?: string | null;
  error?: string | null;
  editing?: boolean;
  draft?: string;
  onDraftChange?: (value: string) => void;
}
