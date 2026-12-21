import { watch, type FSWatcher } from "node:fs";
import path from "node:path";
import type { HostEvent } from "@hl/contracts";
import type { BotRegistry } from "./bots.ts";
import type { RetrievalCache } from "@hl/domain-memory";
import { stripFactProjection } from "@hl/domain-memory";
import type { KnowledgeStore } from "@hl/domain-memory";
import type { ConversationState } from "@hl/domain-bots";

/** 外部修改 Bot 上下文文件时，只刷新真正变化的部分。 */
export type BotContextPart = "soul" | "memory" | "knowledge";
const ALL_BOT_CONTEXT_PARTS: ReadonlySet<BotContextPart> = new Set([
  "soul",
  "memory",
  "knowledge",
]);

/** 上下文重载需要的 BotManager 能力；只声明本模块实际使用的部分。 */
export interface BotContextReloadCtx {
  registry: BotRegistry;
  states: Map<string, ConversationState>;
  knowledge: KnowledgeStore;
  soulCache: Map<string, string>;
  memoryCache: Map<string, string>;
  knowledgeSummaryCache: Map<string, string>;
  retrievalCache: RetrievalCache;
  logger?: (event: Record<string, unknown>) => void;
  isClosing(): boolean;
  loadIdentity(botId: string): Promise<void>;
  refreshKnowledgeSummary(botId: string): Promise<void>;
  replaceRuntime(state: ConversationState): void;
  broadcastHost(event: HostEvent): void;
}

/** 监听 bots 目录：外部编辑 SOUL/MEMORY/知识库后，自动刷新当前长期会话。 */
export class BotContextReloader {
  private watcher: FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly pending = new Map<string, Set<BotContextPart>>();
  /** 当前平台是否支持递归 watch；不支持时改为每轮开始前兜底检查 */
  private recursive = false;

  private readonly ctx: BotContextReloadCtx;

  constructor(ctx: BotContextReloadCtx) {
    this.ctx = ctx;
  }

  /** 当前是否在使用递归 watch；false 时由 startTurn 兜底刷新。 */
  get hasRecursiveWatch(): boolean {
    return this.recursive;
  }

  start(): void {
    // recursive watch 只在 Windows/macOS 稳定支持；其它平台由 startTurn 兜底检查。
    if (process.platform !== "win32" && process.platform !== "darwin") {
      this.recursive = false;
      return;
    }
    try {
      this.watcher = watch(
        this.ctx.registry.root,
        { recursive: true, persistent: false },
        (_event, filename) => {
          if (!filename) return;
          const absolute = path.isAbsolute(String(filename))
            ? String(filename)
            : path.join(this.ctx.registry.root, String(filename));
          const relative = path.relative(this.ctx.registry.root, absolute);
          if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return;
          const parts = relative.split(/[\\/]+/);
          if (parts.length < 2) return;
          const botId = parts[0]!;
          if (!this.ctx.states.has(botId)) return;
          const file = parts[parts.length - 1]!;
          let part: BotContextPart | null = null;
          if (parts.length === 2 && file === "SOUL.md") {
            part = "soul";
          } else if (parts.length === 3 && parts[1] === "memory" && file === "MEMORY.md") {
            part = "memory";
          } else if (
            parts.length >= 3 &&
            parts[1] === "knowledge" &&
            !file.startsWith(".") &&
            !parts.slice(2).some((segment) => segment === ".git" || segment === ".hl-embeddings")
          ) {
            part = "knowledge";
          }
          if (part) this.schedule(botId, part);
        },
      );
      this.watcher.on("error", (error) => {
        this.ctx.logger?.({
          event: "web.bot.context.watch.failed",
          error: error instanceof Error ? error.message : String(error),
        });
        this.stop();
        this.recursive = false;
      });
      this.watcher.unref?.();
      this.recursive = true;
    } catch (error) {
      this.watcher = null;
      this.recursive = false;
      this.ctx.logger?.({
        event: "web.bot.context.watch.failed",
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  stop(): void {
    this.watcher?.close();
    this.watcher = null;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.pending.clear();
  }

  /** 编辑器保存会连续触发多个事件，合并后每类文件只刷新一次。 */
  private schedule(botId: string, part: BotContextPart, delayMs = 400): void {
    if (this.ctx.isClosing()) return;
    let parts = this.pending.get(botId);
    if (!parts) {
      parts = new Set();
      this.pending.set(botId, parts);
    }
    parts.add(part);
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = null;
      const pending = new Map(this.pending);
      this.pending.clear();
      void this.reloadPending(pending);
    }, delayMs);
    this.timer.unref?.();
  }

  private async reloadPending(pending: Map<string, Set<BotContextPart>>): Promise<void> {
    for (const [botId, parts] of pending) {
      if (this.ctx.isClosing()) return;
      try {
        await this.reloadBotContext(botId, parts);
      } catch (error) {
        this.ctx.logger?.({
          event: "web.bot.context.reload.failed",
          botId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  /** 不支持递归 watch 时，由每轮开始前的兜底逻辑刷新全部上下文。 */
  async reloadAll(botId: string): Promise<void> {
    await this.reloadBotContext(botId, ALL_BOT_CONTEXT_PARTS);
  }

  /**
   * 从磁盘重新读取指定的上下文部分。只有真正影响 system prompt 的内容变化才重建 runtime；
   * 知识库正文变化即使不影响摘要，也会清空检索缓存，让 knowledge_search 立即读到新内容。
   */
  private async reloadBotContext(
    botId: string,
    parts: ReadonlySet<BotContextPart>,
  ): Promise<boolean> {
    const state = this.ctx.states.get(botId);
    if (!state) return false;
    let changed = false;

    if (parts.has("soul")) {
      try {
        const before = this.ctx.soulCache.get(botId) ?? "";
        await this.ctx.loadIdentity(botId);
        if ((this.ctx.soulCache.get(botId) ?? "") !== before) changed = true;
      } catch (error) {
        this.ctx.logger?.({
          event: "web.bot.context.reload.failed",
          botId,
          part: "soul",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (parts.has("memory")) {
      try {
        const next = await this.ctx.registry.readMemory(botId);
        const before = this.ctx.memoryCache.get(botId) ?? "";
        if (next !== before) {
          this.ctx.memoryCache.set(botId, next);
          // 自动同步块只给人看；只有手写部分变化才需要重写 system prompt。
          if (stripFactProjection(next) !== stripFactProjection(before)) changed = true;
        }
      } catch (error) {
        this.ctx.logger?.({
          event: "web.bot.context.reload.failed",
          botId,
          part: "memory",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (parts.has("knowledge")) {
      this.ctx.retrievalCache.invalidate();
      this.ctx.knowledge.invalidateCache(botId);
      try {
        const before = this.ctx.knowledgeSummaryCache.get(botId) ?? "";
        await this.ctx.refreshKnowledgeSummary(botId);
        if ((this.ctx.knowledgeSummaryCache.get(botId) ?? "") !== before) changed = true;
      } catch (error) {
        this.ctx.logger?.({
          event: "web.bot.context.reload.failed",
          botId,
          part: "knowledge",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (!changed) return false;
    try {
      this.ctx.replaceRuntime(state);
      this.ctx.broadcastHost({ type: "bot.changed", id: botId, action: "updated" });
    } catch (error) {
      this.ctx.logger?.({
        event: "web.bot.context.reload.failed",
        botId,
        part: "runtime",
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
    this.ctx.logger?.({ event: "web.bot.context.reloaded", botId, parts: [...parts] });
    return true;
  }
}
