/**
 * Gateway 轻量 HTTP 路由与中间件：
 * - 无框架依赖，支持 `:param` 路径段；
 * - 路由仅声明认证元数据（public/user/admin/host），鉴权由上层中间件执行；
 * - resolve 明确区分命中 / 405（附带 Allow）/ 404。
 */
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from "node:http";
import { HttpError } from "@hl/contracts";
import { createRequestId } from "../observability.ts";
import { sendError, sendMethodNotAllowed, sendNotFound } from "./errors.ts";

export type HttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE" | "OPTIONS";
export type RouteAuth = "public" | "user" | "admin" | "host";

export interface RouteMeta {
  auth?: RouteAuth;
  name?: string;
  description?: string;
}

export interface RouteContext<
  P extends Record<string, string> = Record<string, string>,
> {
  req: IncomingMessage;
  res: ServerResponse;
  method: HttpMethod;
  path: string;
  url: URL;
  headers: IncomingHttpHeaders;
  params: P;
  requestId: string;
}

export type RouteHandler = (ctx: RouteContext) => void | Promise<void>;

export interface RouteDefinition {
  readonly method: HttpMethod;
  readonly pattern: string;
  readonly auth: RouteAuth;
  readonly name?: string;
  readonly description?: string;
  readonly handler: RouteHandler;
  readonly segments: readonly RouteSegment[];
}

export interface RouteMatch {
  readonly route: RouteDefinition;
  readonly params: Record<string, string>;
}

export type RouteResolution =
  | { readonly kind: "match"; readonly route: RouteDefinition; readonly params: Record<string, string> }
  | { readonly kind: "method-not-allowed"; readonly allowed: readonly string[] }
  | { readonly kind: "not-found" };

interface RouteSegment {
  readonly literal?: string;
  readonly param?: string;
}

const METHODS: readonly HttpMethod[] = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"];

function normalizeMethod(method: string): HttpMethod {
  const upper = method.trim().toUpperCase();
  if (!(METHODS as readonly string[]).includes(upper)) {
    throw new TypeError(`Unsupported HTTP method: ${method}`);
  }
  return upper as HttpMethod;
}

function compilePattern(pattern: string): readonly RouteSegment[] {
  if (!pattern.startsWith("/")) {
    throw new TypeError(`Route pattern must start with "/": ${pattern}`);
  }
  const trimmed = pattern.length > 1 ? pattern.replace(/\/+$/, "") : "/";
  if (trimmed === "/") return [];
  const segments: RouteSegment[] = [];
  const seenParams = new Set<string>();
  for (const raw of trimmed.slice(1).split("/")) {
    if (!raw) throw new TypeError(`Route pattern contains empty segment: ${pattern}`);
    if (raw.startsWith(":")) {
      const name = raw.slice(1);
      if (!name || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new TypeError(`Invalid route parameter in pattern: ${pattern}`);
      }
      if (seenParams.has(name)) {
        throw new TypeError(`Duplicate route parameter "${name}" in pattern: ${pattern}`);
      }
      seenParams.add(name);
      segments.push({ param: name });
    } else {
      segments.push({ literal: raw });
    }
  }
  return segments;
}

function splitPathname(input: string): string[] {
  let pathname = input;
  const queryIndex = pathname.indexOf("?");
  if (queryIndex >= 0) pathname = pathname.slice(0, queryIndex);
  const hashIndex = pathname.indexOf("#");
  if (hashIndex >= 0) pathname = pathname.slice(0, hashIndex);
  if (!pathname) pathname = "/";
  if (!pathname.startsWith("/")) pathname = `/${pathname}`;
  if (pathname.length > 1) pathname = pathname.replace(/\/+$/, "") || "/";
  if (pathname === "/") return [];
  return pathname.slice(1).split("/");
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, "INVALID_PATH", "请求路径编码无效");
  }
}

function matchSegments(
  segments: readonly RouteSegment[],
  requestSegments: readonly string[],
): Record<string, string> | null {
  if (segments.length !== requestSegments.length) return null;
  const params: Record<string, string> = {};
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    const raw = requestSegments[index]!;
    if (segment.param !== undefined) {
      const decoded = decodeSegment(raw);
      if (!decoded) return null;
      params[segment.param] = decoded;
    } else if (segment.literal !== undefined) {
      if (decodeSegment(raw) !== segment.literal) return null;
    }
  }
  return params;
}

function routeMeta(meta?: RouteAuth | RouteMeta): RouteMeta {
  if (typeof meta === "string") return { auth: meta };
  return meta ?? {};
}

export interface RouterOptions {
  /** 每次 handle 前按顺序执行的中间件 */
  middleware?: readonly Middleware[];
  /** 默认认证策略（默认 public） */
  defaultAuth?: RouteAuth;
}

export class Router {
  private readonly routes: RouteDefinition[] = [];
  private readonly middleware: readonly Middleware[];
  private readonly defaultAuth: RouteAuth;

  constructor(options: RouterOptions = {}) {
    this.middleware = options.middleware ? [...options.middleware] : [];
    this.defaultAuth = options.defaultAuth ?? "public";
  }

  add(
    method: string | HttpMethod,
    pattern: string,
    meta: RouteAuth | RouteMeta,
    handler: RouteHandler,
  ): this {
    const normalizedMethod = normalizeMethod(method);
    const resolvedMeta = routeMeta(meta);
    const auth = resolvedMeta.auth ?? this.defaultAuth;
    const route: RouteDefinition = Object.freeze({
      method: normalizedMethod,
      pattern,
      auth,
      ...(resolvedMeta.name !== undefined ? { name: resolvedMeta.name } : {}),
      ...(resolvedMeta.description !== undefined ? { description: resolvedMeta.description } : {}),
      handler,
      segments: compilePattern(pattern),
    });
    this.routes.push(route);
    return this;
  }

  route(
    method: string | HttpMethod,
    pattern: string,
    meta: RouteAuth | RouteMeta | undefined,
    handler: RouteHandler,
  ): this {
    return this.add(method, pattern, meta ?? {}, handler);
  }

  get(pattern: string, meta: RouteAuth | RouteMeta, handler: RouteHandler): this;
  get(pattern: string, handler: RouteHandler): this;
  get(pattern: string, metaOrHandler: RouteAuth | RouteMeta | RouteHandler, handler?: RouteHandler): this {
    return this.registerConvenience("GET", pattern, metaOrHandler, handler);
  }

  head(pattern: string, meta: RouteAuth | RouteMeta, handler: RouteHandler): this;
  head(pattern: string, handler: RouteHandler): this;
  head(pattern: string, metaOrHandler: RouteAuth | RouteMeta | RouteHandler, handler?: RouteHandler): this {
    return this.registerConvenience("HEAD", pattern, metaOrHandler, handler);
  }

  post(pattern: string, meta: RouteAuth | RouteMeta, handler: RouteHandler): this;
  post(pattern: string, handler: RouteHandler): this;
  post(pattern: string, metaOrHandler: RouteAuth | RouteMeta | RouteHandler, handler?: RouteHandler): this {
    return this.registerConvenience("POST", pattern, metaOrHandler, handler);
  }

  put(pattern: string, meta: RouteAuth | RouteMeta, handler: RouteHandler): this;
  put(pattern: string, handler: RouteHandler): this;
  put(pattern: string, metaOrHandler: RouteAuth | RouteMeta | RouteHandler, handler?: RouteHandler): this {
    return this.registerConvenience("PUT", pattern, metaOrHandler, handler);
  }

  patch(pattern: string, meta: RouteAuth | RouteMeta, handler: RouteHandler): this;
  patch(pattern: string, handler: RouteHandler): this;
  patch(pattern: string, metaOrHandler: RouteAuth | RouteMeta | RouteHandler, handler?: RouteHandler): this {
    return this.registerConvenience("PATCH", pattern, metaOrHandler, handler);
  }

  delete(pattern: string, meta: RouteAuth | RouteMeta, handler: RouteHandler): this;
  delete(pattern: string, handler: RouteHandler): this;
  delete(pattern: string, metaOrHandler: RouteAuth | RouteMeta | RouteHandler, handler?: RouteHandler): this {
    return this.registerConvenience("DELETE", pattern, metaOrHandler, handler);
  }

  options(pattern: string, meta: RouteAuth | RouteMeta, handler: RouteHandler): this;
  options(pattern: string, handler: RouteHandler): this;
  options(pattern: string, metaOrHandler: RouteAuth | RouteMeta | RouteHandler, handler?: RouteHandler): this {
    return this.registerConvenience("OPTIONS", pattern, metaOrHandler, handler);
  }

  private registerConvenience(
    method: HttpMethod,
    pattern: string,
    metaOrHandler: RouteAuth | RouteMeta | RouteHandler,
    handler?: RouteHandler,
  ): this {
    if (typeof metaOrHandler === "function") {
      return this.add(method, pattern, {}, metaOrHandler);
    }
    if (!handler) {
      throw new TypeError("Route handler is required");
    }
    return this.add(method, pattern, metaOrHandler, handler);
  }

  /** 返回全部已注册路由（只读快照）。 */
  list(): readonly RouteDefinition[] {
    return [...this.routes];
  }

  /** 只匹配指定方法；未命中返回 null。 */
  match(method: string, pathname: string): RouteMatch | null {
    const normalizedMethod = normalizeMethod(method);
    const requestSegments = splitPathname(pathname);
    for (const route of this.routes) {
      if (route.method !== normalizedMethod) continue;
      const params = matchSegments(route.segments, requestSegments);
      if (params) return { route, params };
    }
    return null;
  }

  /** 返回该路径允许的 HTTP 方法（去重并排序）。 */
  allowedMethods(pathname: string): string[] {
    const requestSegments = splitPathname(pathname);
    const allowed = new Set<string>();
    for (const route of this.routes) {
      if (matchSegments(route.segments, requestSegments)) allowed.add(route.method);
    }
    return [...allowed].sort();
  }

  /** 完整解析：命中 / 405（路径存在但方法不允许）/ 404。 */
  resolve(method: string, pathname: string): RouteResolution {
    const normalizedMethod = normalizeMethod(method);
    const requestSegments = splitPathname(pathname);
    let pathMatched = false;
    const allowed = new Set<string>();
    for (const route of this.routes) {
      const params = matchSegments(route.segments, requestSegments);
      if (!params) continue;
      pathMatched = true;
      allowed.add(route.method);
      if (route.method === normalizedMethod) {
        return { kind: "match", route, params };
      }
    }
    if (pathMatched) {
      return { kind: "method-not-allowed", allowed: [...allowed].sort() };
    }
    return { kind: "not-found" };
  }

  /**
   * 解析并执行路由（含中间件、404/405 响应与错误响应）。
   * 返回是否已处理该请求。
   */
  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    options: { requestId?: string } = {},
  ): Promise<boolean> {
    const requestId = options.requestId ?? createRequestId();
    res.setHeader("X-Request-Id", requestId);
    const method = normalizeMethod(req.method ?? "GET");
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      url = new URL("/", "http://localhost");
    }
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const resolution = this.resolve(method, path);
    if (resolution.kind === "not-found") {
      sendNotFound(res, requestId);
      return false;
    }
    if (resolution.kind === "method-not-allowed") {
      sendMethodNotAllowed(res, resolution.allowed, requestId);
      return false;
    }
    const context: RouteContext = {
      req,
      res,
      method,
      path,
      url,
      headers: req.headers,
      params: resolution.params,
      requestId,
    };
    const contextWithState: MiddlewareContext = {
      ...context,
      state: {},
    };
    try {
      const terminal: Middleware = async () => {
        await resolution.route.handler({
          ...context,
          params: contextWithState.params,
        });
      };
      const pipeline = composeMiddleware([...this.middleware, terminal]);
      await pipeline(contextWithState);
    } catch (error) {
      if (!res.headersSent) sendError(res, error, { requestId });
      else if (!res.writableEnded) res.end();
    }
    return true;
  }
}

export function createRouter(options?: RouterOptions): Router {
  return new Router(options);
}

// ---------------------------------------------------------------------------
// Middleware pipeline
// ---------------------------------------------------------------------------

export interface MiddlewareContext extends RouteContext {
  readonly state: Record<string, unknown>;
}

export type Middleware = (
  ctx: MiddlewareContext,
  next: () => Promise<void>,
) => void | Promise<void>;

/**
 * 按数组顺序组合中间件（Koa 风格）：中间件调用 next() 才进入下一个；
 * 不调用 next() 即可短路后续处理。禁止重复调用 next()。
 */
export function composeMiddleware(
  middlewares: readonly Middleware[],
): (ctx: MiddlewareContext) => Promise<void> {
  return async function runMiddleware(ctx: MiddlewareContext): Promise<void> {
    let index = -1;
    const dispatch = async (position: number): Promise<void> => {
      if (position <= index) throw new Error("next() called multiple times");
      index = position;
      const middleware = middlewares[position];
      if (!middleware) return;
      await middleware(ctx, () => dispatch(position + 1));
    };
    await dispatch(0);
  };
}
