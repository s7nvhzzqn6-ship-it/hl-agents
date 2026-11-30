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

  list(): Tool[] {
    return [...this.tools.values()];
  }

  /** 按工具名稳定排序并缓存：MCP 热更新后顺序不抖动，前缀缓存可复用 */
  schemas(): ToolSchema[] {
    if (!this.cachedSchemas) {
      this.cachedSchemas = [...this.tools.entries()]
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
