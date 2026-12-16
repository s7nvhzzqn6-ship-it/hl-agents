import { createHash } from "node:crypto";
import type { ToolSchema } from "@hl/ai";
import type { Tool } from "../types.ts";

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();
  private cachedSchemas: ToolSchema[] | undefined;
  private schemasHash = "";

  register(tool: Tool): void {
    if (this.tools.has(tool.name)) {
      throw new Error(`duplicate tool: ${tool.name}`);
    }
    this.tools.set(tool.name, tool);
    this.cachedSchemas = undefined;
    this.schemasHash = "";
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  /**
   * 移除单个工具并使 schema 缓存失效。
   * 供插件热更新在 step 边界调用；不在线的调用返回 false。
   */
  unregister(name: string): boolean {
    const removed = this.tools.delete(name);
    if (removed) {
      this.cachedSchemas = undefined;
      this.schemasHash = "";
    }
    return removed;
  }

  /** 清空所有工具并使缓存失效 */
  clear(): void {
    if (this.tools.size === 0) return;
    this.tools.clear();
    this.cachedSchemas = undefined;
    this.schemasHash = "";
  }

  /**
   * 原子替换整个工具集：先构建新 map，全部成功后再交换。
   * 插件装卸在 step 边界用本方法一次性提交，避免中间态被模型看到。
   */
  replaceAll(tools: readonly Tool[]): void {
    const next = new Map<string, Tool>();
    for (const tool of tools) {
      if (next.has(tool.name)) {
        throw new Error(`duplicate tool: ${tool.name}`);
      }
      next.set(tool.name, tool);
    }
    this.tools.clear();
    for (const [name, tool] of next) this.tools.set(name, tool);
    this.cachedSchemas = undefined;
    this.schemasHash = "";
  }

  list(): Tool[] {
    return [...this.tools.values()];
  }

  /** 按工具名稳定排序并缓存：MCP 热更新后顺序不抖动，前缀缓存可复用 */
  schemas(): ToolSchema[] {
    if (!this.cachedSchemas) {
      this.cachedSchemas = [...this.tools.entries()]
        .filter(([, tool]) => tool.hidden !== true)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, tool]) => ({
          name: tool.name,
          description: tool.description,
          inputSchema: tool.inputSchema,
        }));
      this.schemasHash = createHash("sha256")
        .update(JSON.stringify(this.cachedSchemas))
        .digest("hex")
        .slice(0, 16);
    }
    return this.cachedSchemas;
  }

  schemaFingerprint(): string {
    this.schemas();
    return this.schemasHash;
  }
}
