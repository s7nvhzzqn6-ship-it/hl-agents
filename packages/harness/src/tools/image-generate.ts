import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Tool, ToolContext, ToolResult } from "@hl/agent-core";
import { asObject, fail, InputError, requiredString } from "./input.ts";
import { PathFailure, resolveWorkspacePath } from "./paths.ts";

const SIZES = new Set(["1024x1024", "1536x1024", "1024x1536"]);
const QUALITIES = new Set(["low", "medium", "high"]);
const MAX_PROMPT = 2000;

export interface ImageGenerateOptions {
  apiKey: string;
  baseUrl: string;
  model: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface ImageResponse {
  data?: Array<{ b64_json?: string; url?: string; revised_prompt?: string }>;
}

/** 通过 OpenAI 兼容 images API 生成图片，落到工作区 .hl/generated/ */
export function createImageGenerateTool(options: ImageGenerateOptions): Tool {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = Math.max(1000, Math.min(options.timeoutMs ?? 120_000, 300_000));
  return {
    name: "image_generate",
    description:
      "Generate an image from a text prompt and save it into the workspace. " +
      "Returns the saved relative path; use it in markdown or open it with the file viewer.",
    risk: "write",
    idempotent: false,
    // 多张图片可同时生成，落地文件名独立
    parallelSafe: true,
    inputSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Image description", maxLength: MAX_PROMPT },
        size: {
          type: "string",
          enum: ["1024x1024", "1536x1024", "1024x1536"],
          description: "Output size, default 1024x1024",
        },
        quality: {
          type: "string",
          enum: ["low", "medium", "high"],
          description: "Rendering quality",
        },
      },
      required: ["prompt"],
      additionalProperties: false,
    },
    async run(raw: unknown, ctx: ToolContext): Promise<ToolResult> {
      let prompt: string;
      let size: string;
      let quality: string | undefined;
      try {
        const input = asObject(raw);
        prompt = requiredString(input, "prompt").trim();
        if (!prompt || prompt.length > MAX_PROMPT) {
          throw new InputError(`prompt must be 1..${MAX_PROMPT} characters`);
        }
        size = input.size === undefined ? "1024x1024" : requiredString(input, "size");
        if (!SIZES.has(size)) throw new InputError("unsupported image size");
        if (input.quality !== undefined) {
          quality = requiredString(input, "quality");
          if (!QUALITIES.has(quality)) throw new InputError("unsupported image quality");
        }
      } catch (error) {
        return fail("INVALID_ARGS", error instanceof Error ? error.message : String(error));
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
      const forwardAbort = (): void => controller.abort(ctx.signal.reason);
      ctx.signal.addEventListener("abort", forwardAbort, { once: true });
      try {
        const base = new URL(options.baseUrl.replace(/\/+$/, ""));
        const response = await fetchImpl(base.toString() + "/images/generations", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: "Bearer " + options.apiKey,
          },
          body: JSON.stringify({
            model: options.model,
            prompt,
            n: 1,
            size,
            ...(quality ? { quality } : {}),
            response_format: "b64_json",
          }),
          signal: controller.signal,
        });
        if (!response.ok) {
          return fail("HTTP_STATUS", "image generation returned " + response.status);
        }
        const body = (await response.json()) as ImageResponse;
        const item = body.data?.[0];
        if (!item) return fail("EMPTY_RESULT", "image generation returned no image");
        let bytes: Buffer;
        if (item.b64_json) {
          bytes = Buffer.from(item.b64_json, "base64");
        } else if (item.url) {
          const image = await fetchImpl(item.url, { signal: controller.signal });
          if (!image.ok) return fail("DOWNLOAD_FAILED", "could not download generated image");
          bytes = Buffer.from(await image.arrayBuffer());
        } else {
          return fail("EMPTY_RESULT", "image generation returned no image data");
        }
        if (bytes.length === 0 || bytes.length > 20 * 1024 * 1024) {
          return fail("TOO_LARGE", "generated image is empty or exceeds 20 MB");
        }

        const relative = `.hl/generated/img-${randomUUID()}.png`;
        const target = await resolveWorkspacePath(ctx.workspace, relative, { forWrite: true });
        await mkdir(path.dirname(target.absolute), { recursive: true, mode: 0o700 });
        await writeFile(target.absolute, bytes, { mode: 0o600 });
        return {
          ok: true,
          content:
            `已生成图片：${target.relative}\n` +
            (item.revised_prompt ? `模型改写后的提示词：${item.revised_prompt}` : ""),
          meta: { path: target.relative, bytes: bytes.length },
        };
      } catch (error) {
        if (error instanceof PathFailure || error instanceof InputError) {
          return fail(
            error instanceof PathFailure ? error.code : "INVALID_ARGS",
            error.message,
          );
        }
        return fail(
          "IMAGE_GENERATION_FAILED",
          error instanceof Error ? error.message : String(error),
        );
      } finally {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", forwardAbort);
      }
    },
  };
}
