import type {
  BotSummary,
  ConversationHistoryView,
  FactView,
  KnowledgeSearchResultView,
  ScheduledTasksView,
  SearchHit,
  SearchView,
  TaskView,
} from "@hl/protocol";
import type { KnowledgeStore } from "../knowledge.ts";
import type { ConversationStore } from "../store.ts";

/** 每个资源类别的返回上限；总量另有硬上限，避免搜索框卡顿 */
const GROUP_LIMIT = 6;
const TOTAL_LIMIT = 40;
/** 单次搜索最多扫描每个 Bot 的多少条会话记录 */
const HISTORY_SCAN_LIMIT = 1000;

interface Ctx {
  store: ConversationStore;
  knowledge: KnowledgeStore;
  botSummaries(includeSpecialists?: boolean): BotSummary[];
  memoryFacts(botId: string): Promise<{ facts: FactView[]; pendingCount: number }>;
  taskViews(filter: { status?: string; assigneeId?: string; limit?: number }): Promise<TaskView[]>;
  scheduledTasksView(botId?: string): Promise<ScheduledTasksView>;
  workflowsView(botId?: string): Promise<{ workflows: Array<{ id: string; name: string; updatedAt: number; enabled: boolean }> }>;
}

function lower(text: string): string {
  return text.toLowerCase();
}

function clean(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** 取命中位置前后的一小段，避免把整段内容塞进搜索结果 */
function snippetOf(text: string, query: string, radius = 60): string {
  const body = clean(text);
  if (!body) return "";
  const index = lower(body).indexOf(lower(query));
  if (index < 0) return body.slice(0, radius * 2) + (body.length > radius * 2 ? "…" : "");
  const start = Math.max(0, index - radius);
  const end = Math.min(body.length, index + query.length + radius);
  return (start > 0 ? "…" : "") + body.slice(start, end) + (end < body.length ? "…" : "");
}

function matches(haystack: string, query: string): boolean {
  return lower(haystack).includes(lower(query));
}

function botLabel(names: Map<string, string>, botId: string): string {
  return names.get(botId) ?? botId;
}

function firstLine(text: string): string {
  const line = (text.split(/\r?\n/)[0] ?? "").trim() || clean(text);
  return line.length > 60 ? line.slice(0, 60) + "…" : line;
}

function pushCapped(target: SearchHit[], hit: SearchHit, limit: number): void {
  if (target.length >= limit) return;
  target.push(hit);
}

export interface HistoryApi {
  /** 会话记录：append-only 日志中的 turn，按时间倒序 */
  conversationHistory(
    botId: string,
    limit?: number,
    before?: number,
  ): Promise<ConversationHistoryView>;
  /** 全局搜索：会话记录、记忆、知识库、任务、定时任务与 Bot */
  searchAll(query: string, options?: { botId?: string; limit?: number }): Promise<SearchView>;
}

export const historyApi: HistoryApi = {
  async conversationHistory(
    this: Ctx,
    botId: string,
    limit = 50,
    before?: number,
  ): Promise<ConversationHistoryView> {
    return await this.store.history(botId, limit, before);
  },

  async searchAll(
    this: Ctx,
    query: string,
    options: { botId?: string; limit?: number } = {},
  ): Promise<SearchView> {
    const text = query.trim();
    if (!text) return { query: "", hits: [] };
    const limit = Math.max(1, Math.min(Math.trunc(options.limit ?? GROUP_LIMIT), 20));
    const bots = this.botSummaries(true).filter((bot) => bot.status !== "retired");
    const names = new Map(bots.map((bot) => [bot.id, bot.name]));
    const botIds = options.botId ? [options.botId] : bots.map((bot) => bot.id);
    const hits: SearchHit[] = [];
    const conversationHits: SearchHit[] = [];
    const memoryHits: SearchHit[] = [];
    const knowledgeHits: SearchHit[] = [];
    const taskHits: SearchHit[] = [];
    const scheduledHits: SearchHit[] = [];
    const workflowHits: SearchHit[] = [];
    const botHits: SearchHit[] = [];

    // 1) 会话记录：log.jsonl 保留了压缩前的完整交流
    for (const botId of botIds) {
      try {
        const history = await this.store.history(botId, HISTORY_SCAN_LIMIT);
        for (const entry of history.entries) {
          if (conversationHits.length >= limit) break;
          const user = entry.user.content ?? "";
          const assistant = entry.turn?.assistant?.content ?? "";
          const matchedUser = matches(user, text);
          if (!matchedUser && !matches(assistant, text)) continue;
          pushCapped(
            conversationHits,
            {
              kind: "conversation",
              id: entry.turnId,
              botId,
              title: firstLine(user) || "（无文字）",
              snippet: snippetOf(matchedUser ? user : assistant, text),
              meta: botLabel(names, botId) + " · 会话记录",
              at: entry.startedAt,
            },
            limit,
          );
        }
      } catch {
        // 单个 Bot 的日志损坏不影响其它结果
      }
    }

    // 2) 记忆事实
    for (const botId of botIds) {
      if (memoryHits.length >= limit) break;
      try {
        const { facts } = await this.memoryFacts(botId);
        for (const fact of facts) {
          if (memoryHits.length >= limit) break;
          if (fact.status !== "active") continue;
          if (!matches(fact.key + " " + fact.body, text)) continue;
          pushCapped(
            memoryHits,
            {
              kind: "memory",
              id: fact.id,
              botId,
              title: fact.key,
              snippet: snippetOf(fact.body, text),
              meta: botLabel(names, botId) + " · 记忆",
              at: fact.updatedAt,
            },
            limit,
          );
        }
      } catch {
        // 该 Bot 还没有记忆文件
      }
    }

    // 3) 知识库
    for (const botId of botIds) {
      if (knowledgeHits.length >= limit) break;
      try {
        const results: KnowledgeSearchResultView[] = await this.knowledge.search(botId, text, {
          limit,
        });
        for (const result of results) {
          pushCapped(
            knowledgeHits,
            {
              kind: "knowledge",
              id: result.id,
              botId,
              title: result.title,
              snippet: snippetOf(result.snippet, text),
              meta: botLabel(names, botId) + " · 知识库",
            },
            limit,
          );
        }
      } catch {
        // 没有知识库的 Bot 直接跳过
      }
    }

    // 4) 任务
    try {
      const tasks = await this.taskViews({ limit: 200 });
      for (const task of tasks) {
        if (taskHits.length >= limit) break;
        if (!matches(task.goal + " " + task.domain, text)) continue;
        pushCapped(
          taskHits,
          {
            kind: "task",
            id: task.taskId,
            botId: task.assigneeId,
            title: task.goal,
            snippet: snippetOf(task.goal, text),
            meta: `${botLabel(names, task.assigneeId)} · ${task.status}`,
            at: task.updatedAt,
          },
          limit,
        );
      }
    } catch {
      // 任务存储不可用时忽略
    }

    // 5) 定时任务
    try {
      const view = await this.scheduledTasksView(options.botId);
      for (const task of view.tasks) {
        if (scheduledHits.length >= limit) break;
        if (!matches(task.name + " " + (task.prompt ?? ""), text)) continue;
        pushCapped(
          scheduledHits,
          {
            kind: "scheduled",
            id: task.id,
            botId: task.botId ?? "",
            title: task.name,
            snippet: snippetOf(task.prompt ?? "", text),
            meta: `${botLabel(names, task.botId ?? "")} · ${task.enabled ? "已启用" : "已暂停"}`,
            at: task.updatedAt,
          },
          limit,
        );
      }
    } catch {
      // 定时任务存储不可用时忽略
    }

    // 6) 工作流
    try {
      const view = await this.workflowsView(options.botId);
      for (const workflow of view.workflows) {
        if (workflowHits.length >= limit) break;
        if (!matches(workflow.name, text)) continue;
        pushCapped(
          workflowHits,
          {
            kind: "workflow",
            id: workflow.id,
            title: workflow.name,
            snippet: "固定步骤流程",
            meta: workflow.enabled ? "已启用" : "已暂停",
            at: workflow.updatedAt,
          },
          limit,
        );
      }
    } catch {
      // 工作流存储不可用时忽略
    }

    // 7) Bot
    for (const bot of bots) {
      if (botHits.length >= limit) break;
      const haystack = [bot.name, bot.alias ?? "", bot.purpose ?? "", bot.group ?? ""].join(" ");
      if (!matches(haystack, text)) continue;
      pushCapped(
        botHits,
        {
          kind: "bot",
          id: bot.id,
          botId: bot.id,
          title: bot.name,
          snippet: bot.purpose || "Bot",
          meta: bot.kind === "main" ? "主 Bot" : "专助手",
        },
        limit,
      );
    }

    hits.push(
      ...conversationHits,
      ...memoryHits,
      ...knowledgeHits,
      ...taskHits,
      ...scheduledHits,
      ...workflowHits,
      ...botHits,
    );
    return { query: text, hits: hits.slice(0, TOTAL_LIMIT) };
  },
};
