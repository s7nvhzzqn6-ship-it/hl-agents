import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { Tool, ToolResult } from "@hl/agent-core";
import { asObject, fail, InputError, optionalNumber, requiredString, truncateUtf8 } from "./input.ts";
import type { VaultBinding, VaultResolver } from "./bash.ts";
import { redactSecrets } from "./redact.ts";

const MAX_RESPONSE_BYTES = 1024 * 1024;
// 运行时统一截断并保存完整响应，工具层不再提前砍到 64KB。
const MAX_CONTENT_BYTES = MAX_RESPONSE_BYTES;
const MAX_BODY_CHARS = 1024 * 1024;
const MAX_VAULT_REFS = 4;
const HEADER_NAME = /^[A-Za-z0-9-]{1,64}$/;
const FIELD_PATH = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const DENIED_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "proxy-connection",
  "upgrade",
]);
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

export interface HttpVaultBinding extends VaultBinding {
  header?: string;
  /** 表单字段名或 JSON 字段名（按点分路径写入） */
  body?: string;
  /** 查询参数名 */
  query?: string;
  prefix?: string;
}

export function createHttpTool(options: {
  resolveVault?: VaultResolver;
  allowPrivateNetwork?: boolean;
  fetchImpl?: typeof fetch;
} = {}): Tool {
  return {
    name: "http_request",
    description:
      "Make one HTTP request. Use vaultRefs to inject credentials into headers, form/JSON body fields or " +
      "query parameters without exposing the secret. Private and loopback addresses are blocked by default.",
    risk: "write",
    idempotent: false,
    // GET/HEAD 只读取数可与同批其他只读调用并发；POST/PUT/PATCH/DELETE 等写方法仍保持串行
    parallelSafeForInput: (input) => {
      if (!input || typeof input !== "object" || Array.isArray(input)) return false;
      const method = (input as { method?: unknown }).method;
      if (method === undefined) return true;
      return typeof method === "string" && ["GET", "HEAD"].includes(method.toUpperCase());
    },
    inputSchema: {
      type: "object",
      properties: {
        method: { type: "string", enum: [...METHODS] },
        url: { type: "string" },
        headers: { type: "object" },
        body: { type: "string" },
        timeout_ms: { type: "number" },
        vaultRefs: {
          type: "array",
          description:
            "Inject vault secrets without seeing them. Each entry targets exactly one of header / body / query. " +
            "body fields are written into the JSON body (dot path) or into a urlencoded form when body is omitted.",
          items: {
            type: "object",
            properties: {
              ref: { type: "string", description: "vault://<item-id> or vault://<item-id>/<field>" },
              header: { type: "string" },
              body: { type: "string", description: "form/JSON field name, dot path allowed" },
              query: { type: "string", description: "query parameter name" },
              prefix: { type: "string", description: "e.g. 'Bearer '" },
            },
            required: ["ref"],
            additionalProperties: false,
          },
        },
      },
      required: ["url"],
      additionalProperties: false,
    },
    async run(raw, ctx): Promise<ToolResult> {
      try {
        const input = asObject(raw);
        const urlText = requiredString(input, "url");
        const method = (typeof input.method === "string" ? input.method : "GET").toUpperCase();
        if (!METHODS.has(method)) return fail("INVALID_ARGS", "unsupported HTTP method: " + method);
        const headers = parseHeaders(input.headers);
        const bindings = parseVaultRefs(input.vaultRefs);
        const body =
          typeof input.body === "string"
            ? input.body
            : input.body === undefined
              ? undefined
              : (() => {
                  throw new InputError("body must be a string");
                })();
        if (body && body.length > MAX_BODY_CHARS) {
          return fail("INVALID_ARGS", "body exceeds " + MAX_BODY_CHARS + " characters");
        }
        if ((method === "GET" || method === "HEAD") && body !== undefined) {
          return fail("INVALID_ARGS", method + " does not accept a body");
        }
        const requested = optionalNumber(input, "timeout_ms") ?? 30_000;
        const timeoutMs = Math.min(Math.max(Math.floor(requested), 1_000), 120_000);

        let url: URL;
        try {
          url = new URL(urlText);
        } catch {
          return fail("INVALID_ARGS", "url must be a valid absolute URL");
        }

        const secrets: string[] = [];
        let finalBody = body;
        if (bindings.length > 0) {
          if (!options.resolveVault) {
            return fail("VAULT_UNAVAILABLE", "credential vault is not available in this runtime");
          }
          const resolvedValues: Array<{ binding: HttpVaultBinding; value: string }> = [];
          for (const binding of bindings) {
            if (binding.header && hasHeader(headers, binding.header)) {
              return fail("INVALID_ARGS", "vault header already exists: " + binding.header);
            }
            const resolved = await options.resolveVault(
              { ref: binding.ref, ...(binding.header ? { header: binding.header } : {}) },
              { purpose: "http", target: url.toString() },
            );
            if (!resolved.ok) return fail(resolved.code, resolved.message);
            if (!resolved.value) {
              return fail("VAULT_EMPTY", "vault item resolved to an empty secret");
            }
            if (binding.header && /[\r\n]/.test(resolved.value)) {
              return fail("VAULT_INVALID", "vault secret contains a newline");
            }
            if (binding.query && /[\r\n]/.test(resolved.value)) {
              return fail("VAULT_INVALID", "vault secret contains a newline");
            }
            secrets.push(resolved.value);
            resolvedValues.push({ binding, value: resolved.value });
          }

          for (const { binding, value } of resolvedValues) {
            if (binding.header) {
              headers.set(binding.header, (binding.prefix ?? "") + value);
            }
            if (binding.query) {
              url.searchParams.set(binding.query, (binding.prefix ?? "") + value);
            }
          }

          const bodyBindings = resolvedValues.filter((entry) => entry.binding.body);
          if (bodyBindings.length > 0) {
            if (body !== undefined) {
              let parsed: unknown;
              try {
                parsed = JSON.parse(body);
              } catch {
                return fail(
                  "INVALID_ARGS",
                  "body must be JSON when vaultRefs use body fields; omit body to send a urlencoded form",
                );
              }
              if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                return fail(
                  "INVALID_ARGS",
                  "body must be a JSON object when vaultRefs use body fields",
                );
              }
              const target = parsed as Record<string, unknown>;
              for (const { binding, value } of bodyBindings) {
                if (hasNestedKey(target, binding.body!)) {
                  return fail("INVALID_ARGS", "vault body field already exists: " + binding.body);
                }
                setNestedKey(target, binding.body!, (binding.prefix ?? "") + value);
              }
              finalBody = JSON.stringify(target);
            } else {
              const form = new URLSearchParams();
              for (const { binding, value } of bodyBindings) {
                form.append(binding.body!, (binding.prefix ?? "") + value);
              }
              finalBody = form.toString();
              if (!hasHeader(headers, "content-type")) {
                headers.set("content-type", "application/x-www-form-urlencoded");
              }
            }
            if (finalBody && finalBody.length > MAX_BODY_CHARS) {
              return fail("INVALID_ARGS", "body exceeds " + MAX_BODY_CHARS + " characters");
            }
          }
        }

        await assertAllowedUrl(url, options.allowPrivateNetwork === true);
        const fetchImpl = options.fetchImpl ?? fetch;
        const controller = new AbortController();
        const onAbort = (): void => controller.abort();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        if (ctx.signal.aborted) controller.abort();
        else ctx.signal.addEventListener("abort", onAbort, { once: true });
        let response: Response;
        try {
          response = await fetchImpl(url, {
            method,
            headers: Object.fromEntries(headers),
            ...(finalBody !== undefined ? { body: finalBody } : {}),
            redirect: "manual",
            signal: controller.signal,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return fail(
            controller.signal.aborted ? "TIMEOUT" : "HTTP_ERROR",
            redactSecrets(message, secrets),
          );
        } finally {
          clearTimeout(timer);
          ctx.signal.removeEventListener("abort", onAbort);
        }

        const text = await readBody(response);
        const content = redactSecrets(text.text, secrets);
        const contentType = response.headers.get("content-type") ?? "";
        const summary = redactSecrets(
          "HTTP " +
            response.status +
            " " +
            response.statusText +
            (contentType ? "\ncontent-type: " + contentType : "") +
            (text.truncated ? "\n[truncated]" : "") +
            (content ? "\n\n" + truncateUtf8(content, MAX_CONTENT_BYTES).text : ""),
          secrets,
        );
        if (!response.ok) {
          return {
            ok: false,
            content: summary,
            error: {
              code: "HTTP_STATUS",
              message: "HTTP " + response.status,
              retryable: response.status === 429 || response.status >= 500,
            },
            meta: { status: response.status },
          };
        }
        return {
          ok: true,
          content: summary,
          truncated: text.truncated || truncateUtf8(content, MAX_CONTENT_BYTES).truncated,
          meta: { status: response.status },
        };
      } catch (error) {
        if (error instanceof InputError) return fail("INVALID_ARGS", error.message);
        return fail("INTERNAL", error instanceof Error ? error.message : String(error));
      }
    },
  };
}

export function parseHeaders(raw: unknown): Map<string, string> {
  const headers = new Map<string, string>();
  if (raw === undefined || raw === null) return headers;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new InputError("headers must be an object");
  }
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!HEADER_NAME.test(name) || DENIED_HEADERS.has(name.toLowerCase())) {
      throw new InputError("header is not allowed: " + name);
    }
    if (typeof value !== "string" || value.includes("\n") || value.includes("\r")) {
      throw new InputError("header value must be a single-line string: " + name);
    }
    if (hasHeader(headers, name)) throw new InputError("duplicate header: " + name);
    headers.set(name, value);
  }
  return headers;
}

/** 只允许 header 注入的解析（browser 工具复用） */
export function parseVaultHeaders(raw: unknown): Array<HttpVaultBinding & { header: string }> {
  return parseVaultRefs(raw).filter(
    (binding): binding is HttpVaultBinding & { header: string } => binding.header !== undefined,
  );
}

export function parseVaultRefs(raw: unknown): HttpVaultBinding[] {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) throw new InputError("vaultRefs must be an array");
  if (raw.length > MAX_VAULT_REFS) {
    throw new InputError("vaultRefs supports at most " + MAX_VAULT_REFS + " entries");
  }
  const bindings: HttpVaultBinding[] = [];
  const headers = new Set<string>();
  const bodyFields = new Set<string>();
  const queryFields = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new InputError("vaultRefs entries must be objects");
    }
    const value = entry as {
      ref?: unknown;
      header?: unknown;
      body?: unknown;
      query?: unknown;
      prefix?: unknown;
    };
    if (typeof value.ref !== "string" || !value.ref.startsWith("vault://")) {
      throw new InputError("vaultRefs[].ref must be vault://<id>");
    }
    const targets = [value.header, value.body, value.query].filter(
      (item) => item !== undefined,
    ).length;
    if (targets !== 1) {
      throw new InputError("vaultRefs[] needs exactly one of header, body or query");
    }
    if (value.prefix !== undefined && typeof value.prefix !== "string") {
      throw new InputError("vaultRefs[].prefix must be a string");
    }
    const prefix = typeof value.prefix === "string" ? value.prefix : undefined;
    if (prefix && (prefix.length > 64 || /[\r\n]/.test(prefix))) {
      throw new InputError("vaultRefs[].prefix is invalid");
    }
    if (typeof value.header === "string") {
      if (!HEADER_NAME.test(value.header)) throw new InputError("vaultRefs[].header is invalid");
      const header = value.header.toLowerCase();
      if (DENIED_HEADERS.has(header)) {
        throw new InputError("vaultRefs[].header is not allowed: " + value.header);
      }
      if (headers.has(header)) throw new InputError("duplicate vault header: " + value.header);
      headers.add(header);
      bindings.push({ ref: value.ref, header: value.header, ...(prefix ? { prefix } : {}) });
      continue;
    }
    if (typeof value.body === "string") {
      const field = value.body.trim();
      if (!FIELD_PATH.test(field)) throw new InputError("vaultRefs[].body is invalid");
      if (bodyFields.has(field)) throw new InputError("duplicate vault body field: " + field);
      bodyFields.add(field);
      bindings.push({ ref: value.ref, body: field, ...(prefix ? { prefix } : {}) });
      continue;
    }
    if (typeof value.query === "string") {
      const field = value.query.trim();
      if (!FIELD_PATH.test(field)) throw new InputError("vaultRefs[].query is invalid");
      if (queryFields.has(field)) throw new InputError("duplicate vault query field: " + field);
      queryFields.add(field);
      bindings.push({ ref: value.ref, query: field, ...(prefix ? { prefix } : {}) });
    }
  }
  return bindings;
}

function hasNestedKey(target: Record<string, unknown>, path: string): boolean {
  const parts = path.split(".");
  let cursor: unknown = target;
  for (let index = 0; index < parts.length; index += 1) {
    if (!cursor || typeof cursor !== "object" || Array.isArray(cursor)) return false;
    const record = cursor as Record<string, unknown>;
    if (!(parts[index]! in record)) return false;
    cursor = record[parts[index]!];
  }
  return true;
}

function setNestedKey(target: Record<string, unknown>, path: string, value: string): void {
  const parts = path.split(".");
  let cursor: Record<string, unknown> = target;
  for (let index = 0; index < parts.length - 1; index += 1) {
    const key = parts[index]!;
    const next = cursor[key];
    if (!next || typeof next !== "object" || Array.isArray(next)) {
      const created: Record<string, unknown> = {};
      cursor[key] = created;
      cursor = created;
      continue;
    }
    cursor = next as Record<string, unknown>;
  }
  cursor[parts[parts.length - 1]!] = value;
}

function hasHeader(headers: Map<string, string>, name: string): boolean {
  const target = name.toLowerCase();
  for (const key of headers.keys()) {
    if (key.toLowerCase() === target) return true;
  }
  return false;
}

export async function assertAllowedUrl(url: URL, allowPrivate: boolean): Promise<void> {
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new InputError("url must use http or https");
  }
  if (allowPrivate) return;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host === "metadata.google.internal" ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    throw new InputError("url host is not allowed");
  }
  const ipVersion = isIP(host);
  if (ipVersion === 4 && isPrivateIpv4(host)) throw new InputError("url host is not allowed");
  if (ipVersion === 6 && isPrivateIpv6(host)) throw new InputError("url host is not allowed");
  if (ipVersion === 0) {
    let addresses: Array<{ address: string; family: number }>;
    try {
      addresses = await lookup(host, { all: true });
    } catch {
      throw new InputError("url host could not be resolved");
    }
    if (addresses.length === 0) throw new InputError("url host could not be resolved");
    for (const address of addresses) {
      if (address.family === 4 && isPrivateIpv4(address.address)) {
        throw new InputError("url host resolves to a private address");
      }
      if (address.family === 6 && isPrivateIpv6(address.address)) {
        throw new InputError("url host resolves to a private address");
      }
    }
  }
}

function isPrivateIpv4(value: string): boolean {
  const parts = value.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateIpv6(value: string): boolean {
  const host = value.toLowerCase();
  if (host === "::" || host === "::1") return true;
  if (host.startsWith("fc") || host.startsWith("fd")) return true;
  if (/^fe[89ab]/.test(host)) return true;
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice("::ffff:".length);
    return isIP(mapped) === 4 ? isPrivateIpv4(mapped) : true;
  }
  return false;
}

export async function readBody(response: Response): Promise<{ text: string; truncated: boolean }> {
  if (!response.body) return { text: "", truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const remaining = MAX_RESPONSE_BYTES - size;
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
