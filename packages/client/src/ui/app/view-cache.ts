/**
 * 面板最近一次成功拉取的视图缓存（仅进程内，不落盘）。
 * 面板重新打开时先用它渲染，再在后台刷新，避免二次进入先空一屏。
 */
const views = new Map<string, unknown>();

export function readViewCache<T>(key: string): T | null {
  return (views.get(key) as T | undefined) ?? null;
}

export function writeViewCache<T>(key: string, value: T): T {
  views.set(key, value);
  return value;
}
