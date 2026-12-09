import type { Provider } from "@hl/ai";
import type { TurnView } from "@hl/protocol";
import type { BotRegistry } from "../bots.ts";
import type { ConsolidationItem, ConsolidationStore } from "../consolidation.ts";
import type { RetrievalCache } from "../context-cache.ts";
import type { EpisodeStore } from "../episodes.ts";
import { extractFactProposals, hasRememberCue } from "../fact-extractor.ts";
import { applyFactProjection, type FactStore } from "../facts.ts";
import type { KnowledgeStore } from "../knowledge.ts";
import type { ConversationState } from "../manager.ts";
import type { MemoryStore } from "../memory.ts";
import type { ModelEntry } from "../settings.ts";

/** 整合任务需要的 BotManager 能力；只声明本模块实际使用的部分。 */
interface Ctx {
  states: Map<string, ConversationState>;
  registry: BotRegistry;
  memory: MemoryStore;
  knowledge: KnowledgeStore;
  consolidation: ConsolidationStore;
  facts: FactStore;
  episodes: EpisodeStore;
  memoryCache: Map<string, string>;
  retrievalCache: RetrievalCache;
  logger?: (event: Record<string, unknown>) => void;
  isClosing(): boolean;
  track(task: Promise<unknown>): void;
  modelEntry(name: string): ModelEntry;
  providerFor(entry: ModelEntry): Provider;
  toolOutput(botId: string, callId: string): Promise<string | null>;
  refreshKnowledgeSummary(botId: string): Promise<void>;
  refreshRuntimeContext(state: ConversationState): void;
  hasOwnRunningTurn(state: ConversationState): boolean;
  scheduleConsolidation(state: ConversationState): void;
  syncMemoryProjection(state: ConversationState): Promise<void>;
}

/** 从模型输出里取出踩坑提案，容忍 Markdown 代码块包裹和多余文字 */
function parsePitfallProposals(
  text: string,
): Array<{ title: string; body: string; mode?: string; tags: string[] }> {
  const match = /\[[\s\S]*\]/.exec(text);
  if (!match) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(match[0]);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed
    .filter(
      (item): item is { title: string; body: string; mode?: unknown; tags?: unknown } =>
        Boolean(item) &&
        typeof item === "object" &&
        typeof (item as { title?: unknown }).title === "string" &&
        typeof (item as { body?: unknown }).body === "string",
    )
    .slice(0, 3)
    .map((item) => ({
      title: item.title.trim().slice(0, 80),
      body: item.body.trim().slice(0, 4_000),
      mode: typeof item.mode === "string" ? item.mode : undefined,
      tags: Array.isArray(item.tags)
        ? item.tags.filter((tag): tag is string => typeof tag === "string").slice(0, 5)
        : [],
    }))
    .filter((item) => item.title.length > 0 && item.body.length > 0);
}

function consolidate(ctx: Ctx, botId: string): Promise<void> {
  const task = runConsolidation(ctx, botId);
  ctx.track(task);
  return task;
}

function runConsolidation(ctx: Ctx, botId: string): Promise<void> {
  const state = ctx.states.get(botId);
  if (!state || state.consolidation) return Promise.resolve();
  if (ctx.hasOwnRunningTurn(state)) {
    ctx.scheduleConsolidation(state);
    return Promise.resolve();
  }
  // 同步占位：list()/maintenance() 都在任务内部 await，期间也必须被视为“正在整合”，
  // 否则回合结束会再排一轮，两个任务处理同一批条目并互相覆盖 controller。
  const controller = new AbortController();
  if (ctx.isClosing()) controller.abort();
  state.consolidationController = controller;
  let task: Promise<void>;
  task = (async () => {
    if (controller.signal.aborted) return;
    const items = await ctx.consolidation.list(botId);
    // 空闲时顺带刷新知识库整理建议缓存；只生成建议，不自动改写文档。
    // 与事实整合并行：它要跑 git，串行会拖慢队列；但仍登记为后台任务，close 会等它。
    ctx.track(ctx.knowledge.maintenance(botId).catch(() => undefined));
    if (controller.signal.aborted || items.length === 0) return;

    const done: string[] = [];
    let factsChanged = false;
    for (const item of items) {
      if (controller.signal.aborted) break;
      try {
        if (item.type === "remember") {
          factsChanged =
            (await applyRememberItem(ctx, state, item, controller.signal)) || factsChanged;
        } else {
          await applyTurnItem(ctx, state, item);
        }
        done.push(item.id);
      } catch (error) {
        if (controller.signal.aborted) break;
        ctx.logger?.({
          event: "web.consolidation.item_error",
          botId,
          itemId: item.id,
          error: error instanceof Error ? error.message : String(error),
        });
        done.push(item.id);
      }
    }
    if (done.length) await ctx.consolidation.remove(botId, done);
    if (factsChanged) {
      state.facts = await ctx.facts.active(botId);
      ctx.retrievalCache.invalidate();
      ctx.refreshRuntimeContext(state);
      await ctx.syncMemoryProjection(state);
    }
    ctx.logger?.({ event: "web.consolidation.done", botId, processed: done.length });
  })()
    .catch((error) => {
      ctx.logger?.({
        event: "web.consolidation.error",
        botId,
        error: error instanceof Error ? error.message : String(error),
      });
    })
    .finally(() => {
      // 只清自己这一轮，避免误清后来者；closing 后不再排下一轮。
      if (state.consolidation === task) {
        state.consolidation = null;
        state.consolidationController = null;
      }
      if (state.consolidationPending) {
        state.consolidationPending = false;
        ctx.scheduleConsolidation(state);
      }
    });
  state.consolidation = task;
  return task;
}

async function applyTurnItem(
  ctx: Ctx,
  state: ConversationState,
  item: ConsolidationItem,
): Promise<void> {
  const payload = item.payload as {
    userContent?: unknown;
    userMessageId?: unknown;
    occurredAt?: unknown;
    topic?: unknown;
  };
  if (typeof payload.userContent !== "string" || !payload.userContent.trim()) return;
  if (typeof payload.userMessageId !== "string" || typeof payload.occurredAt !== "string") {
    return;
  }
  await ctx.episodes.append(state.record.botId, {
    topic: typeof payload.topic === "string" ? payload.topic : "",
    body: payload.userContent,
    occurredAt: payload.occurredAt,
    evidenceIds: [payload.userMessageId],
  });
}

async function applyRememberItem(
  ctx: Ctx,
  state: ConversationState,
  item: ConsolidationItem,
  signal: AbortSignal,
): Promise<boolean> {
  const payload = item.payload as {
    userText?: unknown;
    userMessageId?: unknown;
    observedAt?: unknown;
  };
  if (typeof payload.userText !== "string" || !payload.userText.trim()) return false;
  if (typeof payload.userMessageId !== "string") return false;
  if (typeof payload.observedAt !== "string") return false;

  const entry = ctx.modelEntry(state.profile.model);
  const active = await ctx.facts.active(state.record.botId);
  const proposals = await extractFactProposals(
    ctx.providerFor(entry),
    entry.model,
    { userText: payload.userText, activeFacts: active },
    signal,
  );
  let changed = false;
  for (const proposal of proposals) {
    const result = await ctx.facts.record(state.record.botId, {
      ...proposal,
      source: "user_explicit",
      evidenceIds: [payload.userMessageId],
      observedAt: payload.observedAt,
    });
    if (!result.created) continue;
    changed = true;
    ctx.logger?.({
      event: "web.fact.promoted",
      botId: state.record.botId,
      key: result.fact.key,
      superseded: result.superseded.length,
    });
  }
  return changed;
}

export const consolidationRunner = {
  /** Turn 结束：Bot 可能改了记忆文件 → 刷新缓存 + git commit（一次 Turn 一个 commit） */
  async afterTurnMemory(this: Ctx, state: ConversationState, turn: TurnView): Promise<void> {
    const botId = state.record.botId;
    await this.memory
      .commit(
        botId,
        "turn: " +
          (turn.user.content.split("\n")[0].trim() ||
            turn.user.attachments?.[0]?.name ||
            "附件").slice(0, 120),
      )
      .catch(() => undefined);
    this.memoryCache.set(botId, await this.registry.readMemory(botId));
  },

  /**
   * 把本轮失败工具里的可复用教训自动沉淀到该 Bot 知识库的 pitfalls。
   * 记录「错误现象 → 原因 → 可执行的解决步骤」；同一坑出现更有效的解法时更新原记录并保留历史解法。
   */
  async capturePitfalls(this: Ctx, state: ConversationState, turn: TurnView): Promise<void> {
    // 影子 Turn 和内部 Turn 不是 Bot 自己干活，不产生它的踩坑经验。
    if (turn.forwardedTo || turn.internal) return;
    const failed = turn.tools.filter((tool) => tool.state === "error" && tool.preview?.trim());
    if (failed.length === 0) return;
    const botId = state.record.botId;
    const snippets: string[] = [];
    for (const tool of failed.slice(0, 6)) {
      const output = await this.toolOutput(botId, tool.callId).catch(() => null);
      snippets.push(
        "工具：" +
          tool.name +
          "\n调用：" +
          (tool.summary ?? "").slice(0, 300) +
          "\n错误输出：\n" +
          ((output && output.trim()) || tool.preview || "").slice(0, 1_500),
      );
    }
    // 带上已有记录：既能避免重复建档，也能在旧解法失效时更新它。
    const view = await this.knowledge.view(botId).catch(() => null);
    const existing = (view?.docs ?? []).filter(
      (doc) => doc.type === "pitfall" && doc.status !== "archived",
    );
    const knownByTitle = new Map(existing.map((doc) => [doc.title, doc]));
    const knownText = existing
      .slice(0, 5)
      .map((doc) => "标题：" + doc.title + "\n现有正文：\n" + doc.body.slice(0, 800))
      .join("\n\n---\n\n");
    let text = "";
    try {
      const entry = this.modelEntry(state.profile.model);
      for await (const event of this.providerFor(entry).complete({
        model: entry.model,
        messages: [
          {
            role: "system",
            content:
              "你是踩坑记录员。用户给出的失败工具调用与错误输出来自一次实操任务。" +
              "只提取下次能避免的可复用经验，不要记录任务结论、用户指令、一次性网络抖动或偶发故障。" +
              "不要只描述坑：必须写清可以照着做的解决步骤（具体命令、参数、库或代码）。" +
              "只输出 JSON 数组，最多 3 项，不要任何解释文字。每项格式：" +
              '{"title":"简短具体，含工具或库名，不超过30字","body":"## 现象\\n...\\n## 原因\\n...\\n## 正确做法\\n1. 可执行步骤\\n...","mode":"create 或 replace","tags":["标签"]}' +
              "。若已有记录的同类坑这次出现了不同且更有效的解法（旧解法失效），mode 用 replace，并在 body 末尾保留「## 历史解法」段说明旧做法与失效原因；若解法与已有记录相同，输出 []。",
          },
          {
            role: "user",
            content:
              "任务：" +
              (turn.user.content || "").slice(0, 800) +
              "\n\n失败的工具调用：\n\n" +
              snippets.join("\n\n---\n\n") +
              "\n\n已有踩坑记录：\n" +
              (knownText || "（暂无）"),
          },
        ],
        tools: [],
        maxTokens: 1_000,
      })) {
        if (event.type === "text") text += event.delta;
      }
    } catch {
      return;
    }
    const proposals = parsePitfallProposals(text);
    let written = 0;
    for (const item of proposals) {
      const known = knownByTitle.get(item.title);
      const replace = item.mode === "replace" && Boolean(known);
      try {
        await this.knowledge.write(botId, {
          ...(replace ? { id: known!.id } : {}),
          title: item.title,
          type: "pitfall",
          tags: ["auto", ...item.tags],
          body: item.body,
          mode: replace ? "replace" : "create",
          actor: "bot",
          sourceTurns: [turn.id],
          sourceTools: failed.map((tool) => tool.callId),
        });
        written += 1;
      } catch {
        // 同标题已存在或内容不合法：跳过，不覆盖用户改过的文档
      }
    }
    if (written > 0) await this.refreshKnowledgeSummary(botId);
  },

  /** 在线只落队列：回合事件 +（用户明确记住时）事实提取请求 */
  async enqueueConsolidation(this: Ctx, state: ConversationState, turn: TurnView): Promise<void> {
    if (turn.forwardedTo) return;
    // 编码执行手的完整过程只存在 code-agents/<botId>/runs/*.log，never 进这里：
    // 这里只处理 turn.user.content（用户输入），且只入队非 internal 的 Turn。
    // 所以「只有输入输出进 Bot，执行细节不进记忆」是结构性保证，不靠约定。
    if (turn.internal) return;
    const text = turn.user.content?.trim();
    if (!text) return;
    const botId = state.record.botId;
    const occurredAt = new Date(turn.user.createdAt).toISOString();
    try {
      await this.consolidation.enqueue(botId, {
        type: "turn",
        payload: {
          userContent: text,
          userMessageId: turn.user.id,
          occurredAt,
          topic: state.sessionState?.currentTopic ?? "",
        },
      });
      if (hasRememberCue(text)) {
        await this.consolidation.enqueue(botId, {
          type: "remember",
          payload: { userText: text, userMessageId: turn.user.id, observedAt: occurredAt },
        });
      }
    } catch (error) {
      this.logger?.({
        event: "web.consolidation.enqueue_error",
        botId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  },

  /** 空闲时触发整合；有回合在跑时留到下一次 */
  scheduleConsolidation(this: Ctx, state: ConversationState): void {
    if (this.isClosing()) return;
    if (state.consolidation) {
      state.consolidationPending = true;
      return;
    }
    if (state.consolidationTimer) return;
    state.consolidationTimer = setTimeout(() => {
      state.consolidationTimer = null;
      void consolidate(this, state.record.botId);
    }, 250);
    state.consolidationTimer.unref?.();
  },

  /** 新回合开始：让出资源给主对话，未处理条目留给下次空闲 */
  preemptConsolidation(this: Ctx, state: ConversationState): void {
    state.consolidationController?.abort();
    if (state.consolidationTimer) {
      clearTimeout(state.consolidationTimer);
      state.consolidationTimer = null;
    }
  },

  /** 把生效事实投影到 MEMORY.md 的宿主块；块外的手写笔记原样保留 */
  async syncMemoryProjection(this: Ctx, state: ConversationState): Promise<void> {
    const botId = state.record.botId;
    const current = await this.registry.readMemory(botId);
    const next = applyFactProjection(current, state.facts);
    if (next === current) return;
    await this.registry.writeMemory(botId, next);
    this.memoryCache.set(botId, next);
  },
};

export type ConsolidationRunner = {
  [K in keyof typeof consolidationRunner]: (
    ...args: Parameters<(typeof consolidationRunner)[K]>
  ) => ReturnType<(typeof consolidationRunner)[K]>;
};
