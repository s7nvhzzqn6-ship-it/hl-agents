import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { renameWithRetry } from "@hl/harness";
import type { MemoryCategoryView } from "@hl/contracts";

export const CATEGORY_COLORS = [
  "#6366f1",
  "#0ea5e9",
  "#10b981",
  "#f59e0b",
  "#ef4444",
  "#8b5cf6",
  "#64748b",
] as const;

export const UNCATEGORIZED_ID = "uncategorized";

/** 内置分类：首次读取时按需生成，用户可改名、改色、排序、删除并迁移 */
export const BUILTIN_CATEGORIES: readonly MemoryCategoryView[] = [
  { id: "profile", name: "关于你", description: "身份、背景与长期个人信息", color: "#6366f1", order: 0, builtin: true },
  { id: "people", name: "人物与关系", description: "家人、朋友、同事与联系人", color: "#0ea5e9", order: 1, builtin: true },
  { id: "work", name: "工作与项目", description: "项目、任务、进度与协作事项", color: "#10b981", order: 2, builtin: true },
  { id: "preferences", name: "偏好与习惯", description: "沟通、饮食、工具与做事偏好", color: "#f59e0b", order: 3, builtin: true },
  { id: "events", name: "经历与事件", description: "发生过的事与时间线经历", color: "#ec4899", order: 4, builtin: true },
  { id: "decisions", name: "决定与约定", description: "已确认的决定、计划与约定", color: "#8b5cf6", order: 5, builtin: true },
  { id: "lessons", name: "经验与教训", description: "踩过的坑与可复用经验", color: "#14b8a6", order: 6, builtin: true },
  { id: UNCATEGORIZED_ID, name: "未分类", description: "等待整理归类的记忆", color: "#94a3b8", order: 99, builtin: true },
];

const MAX_CATEGORIES = 30;
const SAFE_ID = /^[A-Za-z0-9._:-]+$/;

export function defaultCategories(): MemoryCategoryView[] {
  return BUILTIN_CATEGORIES.map((category) => ({ ...category }));
}

export function categoryForFactKey(key: string): string {
  const namespace = key.split(".")[0];
  if (namespace === "contact") return "people";
  if (namespace === "project") return "work";
  if (namespace === "tool") return "preferences";
  return "profile";
}

function assertSafe(value: string): void {
  if (!SAFE_ID.test(value) || value === "." || value === "..") {
    throw new Error("invalid bot id: " + value);
  }
}

/** 校验并规范化分类列表：名字不区分大小写去重，颜色从固定色板回退，保留未分类兜底 */
export function normalizeCategories(raw: unknown): MemoryCategoryView[] {
  const input = Array.isArray(raw) ? raw : [];
  const seenNames = new Set<string>();
  const seenIds = new Set<string>();
  const result: MemoryCategoryView[] = [];
  for (const entry of input) {
    if (!entry || typeof entry !== "object") continue;
    const value = entry as Partial<MemoryCategoryView>;
    const id = typeof value.id === "string" && value.id.trim() ? value.id.trim().slice(0, 40) : "cat-" + randomUUID().slice(0, 8);
    const name = typeof value.name === "string" ? value.name.trim().slice(0, 24) : "";
    if (!name || seenIds.has(id) || seenNames.has(name.toLowerCase())) continue;
    if (id === UNCATEGORIZED_ID) continue;
    seenIds.add(id);
    seenNames.add(name.toLowerCase());
    result.push({
      id,
      name,
      ...(typeof value.description === "string" && value.description.trim()
        ? { description: value.description.trim().slice(0, 120) }
        : {}),
      color:
        typeof value.color === "string" && /^#[0-9a-fA-F]{6}$/.test(value.color)
          ? value.color
          : CATEGORY_COLORS[result.length % CATEGORY_COLORS.length]!,
      order: result.length,
      ...(value.builtin === true ? { builtin: true } : {}),
    });
    if (result.length >= MAX_CATEGORIES) break;
  }
  const fallback = BUILTIN_CATEGORIES.find((category) => category.id === UNCATEGORIZED_ID)!;
  result.push({ ...fallback, order: result.length });
  return result;
}

/** 分类存储：~/.hl/bots/<id>/memory/categories.json；缺省时返回内置分类 */
export class MemoryCategoryStore {
  private readonly botsRoot: string;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(botsRoot: string) {
    this.botsRoot = botsRoot;
  }

  filePath(botId: string): string {
    assertSafe(botId);
    return path.join(this.botsRoot, botId, "memory", "categories.json");
  }

  async list(botId: string): Promise<MemoryCategoryView[]> {
    try {
      const raw = JSON.parse(await readFile(this.filePath(botId), "utf8")) as unknown;
      if (Array.isArray(raw) && raw.length > 0) return normalizeCategories(raw);
    } catch {
      // 首次读取或损坏时回退内置分类
    }
    return defaultCategories();
  }

  async save(botId: string, categories: unknown): Promise<MemoryCategoryView[]> {
    const run = async (): Promise<MemoryCategoryView[]> => {
      const next = normalizeCategories(categories);
      const file = this.filePath(botId);
      await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      const temp = file + "." + process.pid + "." + randomUUID() + ".tmp";
      await writeFile(temp, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
      await renameWithRetry(temp, file);
      return next;
    };
    const previous = this.chains.get(botId) ?? Promise.resolve();
    const task = previous.then(run, run);
    this.chains.set(botId, task.catch(() => undefined));
    return task;
  }
}

/** 把分类 id / 名称解析成现有分类 id；找不到时返回 null */
export function resolveCategoryId(
  categories: readonly MemoryCategoryView[],
  value: unknown,
): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const key = value.trim().toLowerCase();
  const found = categories.find(
    (category) =>
      category.id.toLowerCase() === key || category.name.toLowerCase() === key,
  );
  return found?.id ?? null;
}

export function categoryLabel(
  categories: readonly MemoryCategoryView[],
  id: string | undefined,
): string {
  if (!id) return "未分类";
  return categories.find((category) => category.id === id)?.name ?? "未分类";
}
