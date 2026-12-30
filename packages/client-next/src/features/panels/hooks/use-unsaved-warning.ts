import { useEffect, useRef } from "react";

/**
 * 将编辑器脏状态同步给父级，并在有未保存修改时拦截页面卸载；
 * 卸载时确保把脏状态复位，避免父级保留过期的未保存标记。
 */
export function useUnsavedWarning(
  dirty: boolean,
  onDirtyChange?: (dirty: boolean) => void,
): void {
  const callbackRef = useRef(onDirtyChange);
  callbackRef.current = onDirtyChange;
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  useEffect(() => {
    callbackRef.current?.(dirty);
  }, [dirty]);

  useEffect(() => {
    if (!dirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [dirty]);

  useEffect(
    () => () => {
      if (dirtyRef.current) {
        dirtyRef.current = false;
        callbackRef.current?.(false);
      }
    },
    [],
  );
}
