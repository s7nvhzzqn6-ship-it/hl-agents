import type { Tool, ToolContext, ToolResult } from "@hl/agent-core";
import { InputError, asObject, fail, optionalNumber, requiredString, truncateUtf8 } from "./input.ts";
import { assertAllowedUrl } from "./http.ts";

const BING_URL = "https://cn.bing.com/search";
const DDG_URL = "https://html.duckduckgo.com/html/";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";
const MAX_QUERY = 200;
const MAX_QUERIES = 8;
const MAX_SNIPPET_CHARS = 180;
const MAX_CONTENT_BYTES = 32 * 1024;
const MAX_BATCH_CONTENT_BYTES = 24 * 1024;
const DEFAULT_TIMEOUT_MS = 20_000;
const ATTEMPT_TIMEOUT_MS = 8_000;

export interface WebSearchToolOptions {
  /** SearXNG 兼容的 JSON 搜索端点；省略时依次尝试 Bing HTML 与 DuckDuckGo HTML */
  baseUrl?: string;
  /** 允许内网 SearXNG 端点 */
  allowPrivateNetwork?: boolean;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}

interface SearchOutcome {
  ok: boolean;
  text: string;
  count: number;
  engine: string;
  code?: string;
  truncated?: boolean;
}

function decodeHtml(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_all, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&nbsp;|&ensp;|&emsp;|&thinsp;/g, " ")
    .replace(/&middot;/g, "·")
    .replace(/&hellip;/g, "…")
    .replace(/&ndash;/g, "–")
    .replace(/&mdash;/g, "—");
}

function stripTags(value: string): string {
  return decodeHtml(value.replace(/<[^>]+>/g, "")).replace(/\s+/g, " ").trim();
}

function normalizeUrl(href: string): string {
  try {
    const url = new URL(href, "https://duckduckgo.com");
    const forwarded = url.searchParams.get("uddg");
    return forwarded ? decodeURIComponent(forwarded) : url.toString();
  } catch {
    return href;
  }
}

function parseDuckDuckGo(html: string): SearchResult[] {
  const results: SearchResult[] = [];
  const anchor = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  let match: RegExpExecArray | null;
  while ((match = anchor.exec(html))) {
    const url = normalizeUrl(decodeHtml(match[1] ?? ""));
    const title = stripTags(match[2] ?? "");
    if (!url.startsWith("http") || !title) continue;
    const tail = html.slice(anchor.lastIndex, anchor.lastIndex + 3000);
    const snippet = /class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/a>/.exec(tail);
    results.push({ title, url, snippet: snippet ? stripTags(snippet[1] ?? "") : "" });
  }
  return results;
}

function parseBing(html: string): SearchResult[] {
  const results: SearchResult[] = [];
  const blockRe = /<li class="b_algo"[^>]*>([\s\S]*?)<\/li>/gi;
  let block: RegExpExecArray | null;
  while ((block = blockRe.exec(html))) {
    const body = block[1] ?? "";
    const anchor = /<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(body);
    if (!anchor) continue;
    const url = decodeHtml(anchor[1] ?? "");
    const title = stripTags(anchor[2] ?? "");
    if (!url.startsWith("http") || !title) continue;
    const paragraph = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(body);
    results.push({ title, url, snippet: paragraph ? stripTags(paragraph[1] ?? "") : "" });
  }
  return results;
}

function parseSearXng(body: string): SearchResult[] {
  const parsed = JSON.parse(body) as {
    results?: Array<{ title?: unknown; url?: unknown; content?: unknown }>;
  };
  return (parsed.results ?? [])
    .map((item) => ({
      title: typeof item.title === "string" ? item.title.trim() : "",
      url: typeof item.url === "string" ? item.url.trim() : "",
      snippet: typeof item.content === "string" ? stripTags(item.content) : "",
    }))
    .filter((item) => item.title && item.url.startsWith("http"));
}

/**
 * 联网搜索。`query` 查单条；`queries` 一次提交多条独立查询，服务端并发执行并分组返回，
 * 用来把「多来源检索」从多次 bash + 多轮模型思考压缩成一次工具调用。
 */
export function createWebSearchTool(options: WebSearchToolOptions = {}): Tool {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1000, Math.min(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 120_000));

  const attempt = async (endpoint: string, accept: string, ctx: ToolContext): Promise<string> => {
    const attemptController = new AbortController();
    const perAttemptMs = options.baseUrl ? timeoutMs : Math.min(timeoutMs, ATTEMPT_TIMEOUT_MS);
    const timer = setTimeout(() => attemptController.abort(new Error("timeout")), perAttemptMs);
    const onAbort = (): void => attemptController.abort(ctx.signal.reason);
    ctx.signal.addEventListener("abort", onAbort, { once: true });
    try {
      const response = await fetchImpl(endpoint, {
        method: "GET",
        headers: { accept, "user-agent": BROWSER_UA },
        redirect: "manual",
        signal: attemptController.signal,
      });
      if (!response.ok) throw new Error("search endpoint returned " + response.status);
      return await response.text();
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener("abort", onAbort);
    }
  };

  const formatResults = (
    results: SearchResult[],
    engine: string,
    query: string,
    limit: number,
  ): SearchOutcome => {
    if (results.length === 0) {
      return { ok: true, text: `没有找到「${query}」的搜索结果。`, count: 0, engine };
    }
    const content = results
      .slice(0, limit)
      .map(
        (item, index) =>
          `${index + 1}. ${item.title}\n   ${item.url}\n   ${item.snippet.slice(0, MAX_SNIPPET_CHARS) || "（无摘要）"}`,
      )
      .join("\n\n");
    const trimmed = truncateUtf8(content, MAX_CONTENT_BYTES);
    return {
      ok: true,
      text: trimmed.text,
      count: Math.min(results.length, limit),
      engine,
      truncated: trimmed.truncated,
    };
  };

  const searchOne = async (
    query: string,
    limit: number,
    ctx: ToolContext,
  ): Promise<SearchOutcome> => {
    try {
      if (options.baseUrl) {
        const url = new URL(options.baseUrl);
        await assertAllowedUrl(url, options.allowPrivateNetwork === true);
        url.searchParams.set("q", query);
        url.searchParams.set("format", "json");
        try {
          const body = await attempt(url.toString(), "application/json", ctx);
          return formatResults(parseSearXng(body), "searxng", query, limit);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (message.startsWith("search endpoint returned ")) {
            return { ok: false, text: message, count: 0, engine: "searxng", code: "HTTP_STATUS" };
          }
          throw error;
        }
      }
      const engines: Array<{
        name: string;
        url: string;
        parse: (html: string) => SearchResult[];
        params?: (url: URL) => void;
      }> = [
        {
          name: "bing",
          url: BING_URL,
          parse: parseBing,
          params: (url) => url.searchParams.set("setlang", "zh-CN"),
        },
        { name: "duckduckgo", url: DDG_URL, parse: parseDuckDuckGo },
      ];
      let lastError = "";
      let sawResponse = false;
      for (const engine of engines) {
        if (ctx.signal.aborted) throw ctx.signal.reason ?? new Error("aborted");
        const url = new URL(engine.url);
        url.searchParams.set("q", query);
        engine.params?.(url);
        try {
          const body = await attempt(url.toString(), "text/html", ctx);
          sawResponse = true;
          const results = engine.parse(body);
          if (results.length > 0) return formatResults(results, engine.name, query, limit);
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
        }
      }
      if (sawResponse) return formatResults([], "bing", query, limit);
      return {
        ok: false,
        text: lastError || "search failed",
        count: 0,
        engine: "",
        code: "WEB_SEARCH_FAILED",
      };
    } catch (error) {
      return {
        ok: false,
        text: error instanceof Error ? error.message : String(error),
        count: 0,
        engine: "",
        code: error instanceof InputError ? "INVALID_ARGS" : "WEB_SEARCH_FAILED",
      };
    }
  };

  return {
    name: "web_search",
    description:
      "Search the web for current information; returns compact titles, URLs and snippets. " +
      "Pass several independent queries in `queries` (max 8) to search them concurrently in one call — " +
      "prefer this over writing bash scripts or calling the tool repeatedly for multi-source research.",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Single search query (1..200 chars); optional when queries is provided",
          minLength: 1,
          maxLength: MAX_QUERY,
        },
        queries: {
          type: "array",
          description: `Independent search queries to run concurrently (1..${MAX_QUERIES})`,
          items: { type: "string", minLength: 1, maxLength: MAX_QUERY },
          minItems: 1,
          maxItems: MAX_QUERIES,
        },
        limit: { type: "number", description: "Results per query (1..10), default 5" },
      },
      additionalProperties: false,
    },
    async run(raw: unknown, ctx: ToolContext): Promise<ToolResult> {
      let queries: string[];
      let limit: number;
      try {
        const input = asObject(raw);
        const requested = optionalNumber(input, "limit");
        limit = Math.max(1, Math.min(Math.trunc(requested ?? 5), 10));
        const rawQueries = input.queries;
        if (rawQueries !== undefined) {
          if (
            !Array.isArray(rawQueries) ||
            rawQueries.length === 0 ||
            rawQueries.length > MAX_QUERIES
          ) {
            throw new InputError(`queries must be an array of 1..${MAX_QUERIES} strings`);
          }
          queries = [
            ...new Set(
              rawQueries.map((item) => {
                if (typeof item !== "string") throw new InputError("each query must be a string");
                const value = item.trim();
                if (!value || value.length > MAX_QUERY) {
                  throw new InputError(`query must be 1..${MAX_QUERY} characters`);
                }
                return value;
              }),
            ),
          ];
        } else {
          const value = requiredString(input, "query").trim();
          if (!value || value.length > MAX_QUERY) {
            throw new InputError(`query must be 1..${MAX_QUERY} characters`);
          }
          queries = [value];
        }
      } catch (error) {
        return fail("INVALID_ARGS", error instanceof Error ? error.message : String(error));
      }

      const outcomes = await Promise.all(queries.map((query) => searchOne(query, limit, ctx)));
      if (outcomes.length === 1) {
        const outcome = outcomes[0]!;
        if (!outcome.ok) return fail(outcome.code ?? "WEB_SEARCH_FAILED", outcome.text);
        return {
          ok: true,
          content: outcome.text,
          ...(outcome.truncated ? { truncated: true } : {}),
          meta: { count: outcome.count, engine: outcome.engine },
        };
      }
      if (outcomes.every((outcome) => !outcome.ok)) {
        return fail("WEB_SEARCH_FAILED", outcomes.map((outcome) => outcome.text).join("；"));
      }
      const blocks = outcomes.map((outcome, index) => {
        const title = `## ${index + 1}. ${queries[index]}`;
        return outcome.ok ? `${title}\n${outcome.text}` : `${title}\n搜索失败：${outcome.text}`;
      });
      const combined = truncateUtf8(blocks.join("\n\n"), MAX_BATCH_CONTENT_BYTES);
      return {
        ok: true,
        content: combined.text,
        truncated: combined.truncated,
        meta: {
          queries: queries.length,
          count: outcomes.reduce((sum, outcome) => sum + outcome.count, 0),
          engines: outcomes.map((outcome) => outcome.engine),
          failures: outcomes.filter((outcome) => !outcome.ok).length,
        },
      };
    },
  };
}
