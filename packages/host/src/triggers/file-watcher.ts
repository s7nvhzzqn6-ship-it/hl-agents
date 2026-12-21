import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import type { TaskTrigger } from "@hl/contracts";
import type { ScheduledTaskRecord } from "../scheduled-tasks.ts";

const IGNORED = new Set([".git", "node_modules", "dist", "build", "tmp", ".hl"]);

export interface FileTriggerEvent {
  type: "file";
  path: string;
  event: string;
  at: number;
}

interface WatchEntry {
  watchers: FSWatcher[];
  timer: NodeJS.Timeout | null;
  signature: string;
}

export interface FileTriggerWatcherOptions {
  /** 允许监视的根目录；任务路径必须落在其中之一 */
  roots: string[];
  onTrigger: (taskId: string, event: FileTriggerEvent) => void;
  logger?: (event: Record<string, unknown>) => void;
}

function insideRoots(target: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    const base = path.resolve(root);
    return target === base || target.startsWith(base + path.sep);
  });
}

function hasIgnoredSegment(target: string, roots: readonly string[]): boolean {
  for (const root of roots) {
    const relative = path.relative(path.resolve(root), target);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) continue;
    if (relative.split(path.sep).some((segment) => IGNORED.has(segment))) return true;
  }
  return false;
}

/** 文件变化触发器：按任务配置 fs.watch，debounce 后回调宿主执行。 */
export class FileTriggerWatcher {
  private readonly entries = new Map<string, WatchEntry>();
  private readonly roots: string[];
  private readonly options: FileTriggerWatcherOptions;

  constructor(options: FileTriggerWatcherOptions) {
    this.options = options;
    this.roots = options.roots.map((root) => path.resolve(root));
  }

  /** 用当前任务列表对齐 watcher：新增的启动，变更的重建，删除的关闭。 */
  sync(tasks: readonly ScheduledTaskRecord[]): void {
    const wanted = new Map<string, { signature: string; trigger: Extract<TaskTrigger, { type: "file" }> }>();
    for (const task of tasks) {
      if (!task.enabled || task.trigger?.type !== "file") continue;
      const trigger = task.trigger;
      const signature = JSON.stringify(trigger);
      wanted.set(task.id, { signature, trigger });
    }
    for (const [id, entry] of [...this.entries]) {
      const next = wanted.get(id);
      if (!next || next.signature !== entry.signature) this.stop(id);
    }
    for (const [id, next] of wanted) {
      if (this.entries.has(id)) continue;
      this.start(id, next.trigger, next.signature);
    }
  }

  private start(id: string, trigger: Extract<TaskTrigger, { type: "file" }>, signature: string): void {
    const paths = trigger.paths
      .map((value) => path.resolve(value))
      .filter((value) => insideRoots(value, this.roots) && !hasIgnoredSegment(value, this.roots));
    if (paths.length === 0) {
      this.options.logger?.({ event: "web.trigger.file.invalid", taskId: id });
      return;
    }
    const events = new Set(trigger.events ?? ["add", "change", "unlink"]);
    const debounceMs = Math.min(Math.max(trigger.debounceMs ?? 1_000, 0), 60_000);
    let last: FileTriggerEvent | null = null;
    const fire = (): void => {
      const event = last;
      last = null;
      if (event) this.options.onTrigger(id, event);
    };
    const watchers = paths.map((target) => {
      const watcher = watch(
        target,
        {
          recursive: process.platform === "win32" || process.platform === "darwin",
          persistent: false,
        },
        (eventType, filename) => {
          const mapped = eventType === "rename" ? "add" : "change";
          if (!events.has(mapped)) return;
          last = {
            type: "file",
            path: filename
              ? path.isAbsolute(String(filename))
                ? String(filename)
                : path.resolve(target, String(filename))
              : target,
            event: mapped,
            at: Date.now(),
          };
          const entry = this.entries.get(id);
          if (entry?.timer) clearTimeout(entry.timer);
          const timer = setTimeout(fire, debounceMs);
          timer.unref?.();
          if (entry) entry.timer = timer;
        },
      );
      watcher.on("error", (error) => {
        this.options.logger?.({
          event: "web.trigger.file.error",
          taskId: id,
          error: error instanceof Error ? error.message : String(error),
        });
        this.stop(id);
      });
      watcher.unref?.();
      return watcher;
    });
    this.entries.set(id, { watchers, timer: null, signature });
  }

  private stop(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    for (const watcher of entry.watchers) watcher.close();
    this.entries.delete(id);
  }

  close(): void {
    for (const id of [...this.entries.keys()]) this.stop(id);
  }
}
