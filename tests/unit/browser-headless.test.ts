import { test } from "vitest";
import assert from "node:assert/strict";
import { createHeadlessBrowserControl } from "@hl/host";

test("headless browser: lists no spaces before launch", async () => {
  const handle = createHeadlessBrowserControl();
  try {
    assert.deepEqual(await handle.control.invoke("space.list"), []);
  } finally {
    await handle.close();
  }
});

test("headless browser: rejects unknown methods", async () => {
  const handle = createHeadlessBrowserControl();
  try {
    await assert.rejects(
      () => handle.control.invoke("not.a.browser.method"),
      /未知的浏览器方法/,
    );
  } finally {
    await handle.close();
  }
});
