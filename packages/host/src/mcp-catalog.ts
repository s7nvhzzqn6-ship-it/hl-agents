import type { McpCatalogEntry, McpCatalogField } from "@hl/contracts";

/**
 * 内置预设：常见的官方 MCP server。
 * 命令里的 {{key}} 由用户在页面填写，不需要为每个 server 改代码。
 * 也可以把自定义预设写进 `<dataDir>/mcp-catalog.json`，与这里按 id 合并。
 */
export const BUILTIN_MCP_CATALOG: McpCatalogEntry[] = [
  {
    id: "filesystem",
    name: "filesystem",
    title: "本地文件系统",
    description: "读写指定目录。填一个允许访问的绝对路径。",
    transport: "stdio",
    config: {
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-filesystem", "{{dir}}"],
      timeoutMs: 20_000,
    },
    fields: [{ key: "dir", label: "允许访问的目录", placeholder: "/home/me/project", required: true }],
    docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/filesystem",
  },
  {
    id: "git",
    name: "git",
    title: "Git 仓库",
    description: "查看提交、diff 与分支信息。填一个仓库绝对路径。",
    transport: "stdio",
    config: {
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-git", "--repository", "{{repo}}"],
      timeoutMs: 20_000,
    },
    fields: [{ key: "repo", label: "仓库路径", placeholder: "/home/me/repo", required: true }],
    docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/git",
  },
  {
    id: "fetch",
    name: "fetch",
    title: "网页抓取",
    description: "抓取 URL 并转成 markdown。需要本机已安装 uv（uvx）。",
    transport: "stdio",
    config: {
      transport: "stdio",
      command: "uvx",
      args: ["mcp-server-fetch"],
      timeoutMs: 20_000,
    },
    fields: [],
    docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/fetch",
  },
  {
    id: "sqlite",
    name: "sqlite",
    title: "SQLite 数据库",
    description: "查询与写入 SQLite 文件。需要本机已安装 uv（uvx）。",
    transport: "stdio",
    config: {
      transport: "stdio",
      command: "uvx",
      args: ["mcp-server-sqlite", "--db-path", "{{db}}"],
      timeoutMs: 20_000,
    },
    fields: [{ key: "db", label: "数据库文件", placeholder: "/home/me/data.db", required: true }],
    docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/sqlite",
  },
  {
    id: "memory",
    name: "memory",
    title: "知识图谱记忆",
    description: "官方 memory server，把实体与关系存到本地 JSON 文件。",
    transport: "stdio",
    config: {
      transport: "stdio",
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-memory"],
      env: { MEMORY_FILE_PATH: "{{file}}" },
      timeoutMs: 20_000,
    },
    fields: [
      {
        key: "file",
        label: "数据文件",
        placeholder: "/home/me/.hl/memory.json",
        required: true,
      },
    ],
    docs: "https://github.com/modelcontextprotocol/servers/tree/main/src/memory",
  },
];

const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeField(raw: unknown): McpCatalogField | null {
  if (!isRecord(raw)) return null;
  const key = typeof raw.key === "string" ? raw.key.trim() : "";
  const label = typeof raw.label === "string" ? raw.label.trim() : "";
  if (!key || !label) return null;
  return {
    key,
    label,
    ...(typeof raw.placeholder === "string" ? { placeholder: raw.placeholder } : {}),
    ...(raw.required === true ? { required: true } : {}),
  };
}

/** 校验用户自定义预设；坏条目直接跳过，避免挡住整个目录 */
export function normalizeCatalog(raw: unknown): McpCatalogEntry[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.presets)
      ? raw.presets
      : isRecord(raw) && Array.isArray(raw.catalog)
        ? raw.catalog
        : [];
  const out: McpCatalogEntry[] = [];
  for (const item of list) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    const name = typeof item.name === "string" ? item.name.trim() : id;
    const title = typeof item.title === "string" ? item.title.trim() : name;
    const description = typeof item.description === "string" ? item.description.trim() : "";
    const transport = item.transport === "http" ? "http" : "stdio";
    if (!id || !NAME.test(name) || !title) continue;
    if (!isRecord(item.config)) continue;
    const fields = Array.isArray(item.fields)
      ? item.fields.map(normalizeField).filter((field): field is McpCatalogField => Boolean(field))
      : [];
    if (out.some((entry) => entry.id === id)) continue;
    out.push({
      id,
      name,
      title,
      description,
      transport,
      config: item.config,
      fields,
      ...(typeof item.docs === "string" && item.docs.trim() ? { docs: item.docs.trim() } : {}),
    });
  }
  return out;
}

/** 内置 + 用户目录，按 id 去重（用户同名覆盖内置） */
export function mergeCatalog(user: McpCatalogEntry[]): McpCatalogEntry[] {
  const map = new Map<string, McpCatalogEntry>();
  for (const entry of BUILTIN_MCP_CATALOG) map.set(entry.id, entry);
  for (const entry of user) map.set(entry.id, entry);
  return [...map.values()];
}
