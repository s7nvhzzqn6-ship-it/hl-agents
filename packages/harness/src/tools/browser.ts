import type { Tool, ToolContext, ToolResult } from "@hl/agent-core";
import { fail, InputError, optionalNumber, requiredString, truncateUtf8 } from "./input.ts";
import {
  assertAllowedUrl,
  parseHeaders,
  parseVaultHeaders,
  readBody,
} from "./http.ts";
import type { VaultResolver } from "./bash.ts";
import { redactSecrets } from "./redact.ts";

const MAX_CONTENT_BYTES = 32 * 1024;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export function createBrowserTool(options: {
  resolveVault?: VaultResolver;
  allowPrivateNetwork?: boolean;
  fetchImpl?: typeof fetch;
} = {}): Tool {
  return {
    name: "browser",
    description:
      "Open a web page and read its title and readable text (HTML converted to plain text). " +
      "Use vaultRefs to inject credentials into request headers without exposing the secret. " +
      "Private and loopback addresses are blocked by default.",
    risk: "read",
    idempotent: true,
    inputSchema: {
      type: "object",
      properties: {
        url: { type: "string" },
        timeout_ms: { type: "number" },
        max_chars: { type: "number", description: "cap on extracted text length" },
        headers: { type: "object" },
        vaultRefs: {
          type: "array",
          description:
            "Inject vault secrets into request headers. The value is prefix + secret; never put secrets in headers directly.",
          items: {
            type: "object",
            properties: {
              ref: { type: "string" },
              header: { type: "string" },
              prefix: { type: "string", description: "e.g. 'Bearer '" },
            },
            required: ["ref", "header"],
            additionalProperties: false,
          },
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
    async run(raw, ctx: ToolContext): Promise<ToolResult> {
      try {
        const input = raw as Record<string, unknown>;
        const urlText = requiredString(input, "url");
        const headers = parseHeaders(input.headers);
        const bindings = parseVaultHeaders(input.vaultRefs);
        const requested = optionalNumber(input, "timeout_ms") ?? 30_000;
        const timeoutMs = Math.min(Math.max(Math.floor(requested), 1_000), 120_000);
        const maxChars = Math.min(
          Math.max(Math.floor(optionalNumber(input, "max_chars") ?? 20_000), 500),
          100_000,
        );

        let url: URL;
        try {
          url = new URL(urlText);
        } catch {
          return fail("INVALID_ARGS", "url must be a valid absolute URL");
        }

        const secrets: string[] = [];
        if (bindings.length > 0) {
          if (!options.resolveVault) {
            return fail("VAULT_UNAVAILABLE", "credential vault is not available in this runtime");
          }
          for (const binding of bindings) {
            if (hasHeader(headers, binding.header)) {
              return fail("INVALID_ARGS", "vault header already exists: " + binding.header);
            }
            const resolved = await options.resolveVault(
              { ref: binding.ref, header: binding.header },
              { purpose: "browser", target: url.toString() },
            );
            if (!resolved.ok) return fail(resolved.code, resolved.message);
            if (!resolved.value) {
              return fail("VAULT_EMPTY", "vault item resolved to an empty secret");
            }
            if (/[\r\n]/.test(resolved.value)) {
              return fail("VAULT_INVALID", "vault secret contains a newline");
            }
            secrets.push(resolved.value);
            headers.set(binding.header, (binding.prefix ?? "") + resolved.value);
          }
        }

        await assertAllowedUrl(url, options.allowPrivateNetwork === true);
        const fetchImpl = options.fetchImpl ?? fetch;
        const response = await fetchImpl(url, {
          method: "GET",
          headers: {
            accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
            "user-agent": "hl-browser/0.1",
            ...Object.fromEntries(headers),
          },
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        }).catch((error: unknown) => {
          if (error instanceof Error && error.name === "TimeoutError") {
            throw new InputError("request timed out");
          }
          throw error;
        });

        // 重定向不自动跟随：location 可能指向私网，交给模型决策并再次调用
        if (response.status >= 300 && response.status < 400) {
          const location = response.headers.get("location") ?? "";
          return {
            ok: false,
            content: "HTTP " + response.status + " redirect to: " + location,
            error: {
              code: "HTTP_REDIRECT",
              message: "page redirected; call browser again with the target URL if appropriate",
              retryable: false,
            },
            meta: { status: response.status, location },
          };
        }

        const contentType = response.headers.get("content-type") ?? "";
        const body = await readBodyWithCap(response);
        if (!response.ok) {
          const text = redactSecrets(body.text, secrets);
          return {
            ok: false,
            content: "HTTP " + response.status + " " + response.statusText + "\n\n" + text,
            error: {
              code: "HTTP_STATUS",
              message: "HTTP " + response.status,
              retryable: response.status === 429 || response.status >= 500,
            },
            meta: { status: response.status },
          };
        }
        const isHtml = contentType.includes("html") || contentType.includes("xhtml");
        const extracted = isHtml
          ? extractReadableText(body.text, maxChars)
          : { title: "", text: truncateUtf8(body.text, maxChars).text };
        const summary = redactSecrets(
          "HTTP " +
            response.status +
            (extracted.title ? "\ntitle: " + extracted.title : "") +
            (body.truncated ? "\n[truncated]" : "") +
            "\n\n" +
            (extracted.text || "(empty page)"),
          secrets,
        );
        return {
          ok: true,
          content: summary,
          truncated: body.truncated,
          meta: { status: response.status },
        };
      } catch (error) {
        if (error instanceof InputError) return fail("INVALID_ARGS", error.message);
        return fail("HTTP_ERROR", error instanceof Error ? error.message : String(error));
      }
    },
  };
}

async function readBodyWithCap(response: Response): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const remaining = MAX_BODY_BYTES - size;
    if (remaining <= 0) {
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    const slice = value.subarray(0, remaining);
    chunks.push(slice);
    size += slice.length;
    if (value.length > remaining) {
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
  }
  return { text: Buffer.concat(chunks).toString("utf8"), truncated };
}

function hasHeader(headers: Map<string, string>, name: string): boolean {
  const target = name.toLowerCase();
  for (const key of headers.keys()) {
    if (key.toLowerCase() === target) return true;
  }
  return false;
}

const BLOCK_TAGS = /<script\b[^>]*>[\s\S]*?<\/script\s*>|<style\b[^>]*>[\s\S]*?<\/style\s*>|<!--[\s\S]*?-->|<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>|<svg\b[^>]*>[\s\S]*?<\/svg\s*>/gi;
const NEWLINE_TAGS = /<\/(?:p|div|section|article|header|footer|li|tr|h[1-6]|blockquote|pre|table|ul|ol|dl|br)\s*>|<br\s*\/?>|<hr\s*\/?>/gi;
const TITLE_TAG = /<title[^>]*>([\s\S]*?)<\/title\s*>/i;

const ENTITIES: Record<string, string> = {
  "&amp;": "&",
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&#39;": "'",
  "&apos;": "'",
  "&nbsp;": " ",
};

export function extractReadableText(
  html: string,
  maxChars: number,
): { title: string; text: string } {
  const title = /<title[^>]*>([\s\S]*?)<\/title\s*>/i.exec(html)?.[1] ?? "";
  let body = html.replace(BLOCK_TAGS, " ");
  body = body.replace(NEWLINE_TAGS, "\n");
  body = body.replace(/<[^>]+>/g, " ");
  body = decodeEntities(body);
  body = body
    .split("\n")
    .map((line) => line.replace(/[\t ]+/g, " ").trim())
    .filter((line) => line.length > 0)
    .join("\n");
  if (body.length > maxChars) body = body.slice(0, maxChars) + "\n[truncated]";
  return { title: decodeEntities(title).trim().slice(0, 300), text: body };
}

function decodeEntities(value: string): string {
  let out = value;
  for (const [entity, char] of Object.entries(ENTITIES)) {
    out = out.split(entity).join(char);
  }
  out = out.replace(/&#(\d{1,7});/g, (_, code: string) => {
    const num = Number(code);
    return Number.isInteger(num) && num > 0 && num <= 0x10ffff ? String.fromCodePoint(num) : "";
  });
  return out.replace(/&[a-z#0-9]{1,10};/gi, " ");
}
