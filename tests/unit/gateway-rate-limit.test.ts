import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError } from "@hl/contracts";
import { RateLimiter } from "../../packages/gateway/src/maintenance.ts";

test("RateLimiter: 固定窗口内超过上限抛 429，窗口过期后恢复", () => {
  const limiter = new RateLimiter(2, 1000, "TEST_LIMITED", "too many");
  limiter.consume("u1", 100);
  limiter.consume("u1", 200);
  assert.throws(
    () => limiter.consume("u1", 300),
    (error: unknown) => error instanceof HttpError && error.status === 429 && error.code === "TEST_LIMITED",
  );
  limiter.consume("u2", 300);
  limiter.consume("u1", 1500);
  limiter.consume("u1", 1600);
  assert.throws(() => limiter.consume("u1", 1700), /too many/);
});
