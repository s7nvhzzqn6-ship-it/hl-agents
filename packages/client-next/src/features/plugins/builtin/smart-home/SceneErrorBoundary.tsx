import { Component, type ErrorInfo, type ReactNode } from "react";

interface SceneErrorBoundaryProps {
  children: ReactNode;
  onError: (error: Error) => void;
}

interface SceneErrorBoundaryState {
  error: Error | null;
}

/** 3D 场景局部错误边界：Canvas 渲染抛错时通知上层切换到 2D 列表控制。 */
export class SceneErrorBoundary extends Component<SceneErrorBoundaryProps, SceneErrorBoundaryState> {
  state: SceneErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: unknown): SceneErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("smart-home 3D scene crashed", error, info);
    this.props.onError(error);
  }

  render(): ReactNode {
    if (this.state.error) return null;
    return this.props.children;
  }
}
