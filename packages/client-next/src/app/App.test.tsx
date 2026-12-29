import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import { App } from "./App.tsx";

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

describe("App shell", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  it("boots, renders sidebar and page header with automatic sidebar/close buttons", async () => {
    window.history.replaceState(null, "", "/ui-kit");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/meta")) {
          return jsonResponse({
            apiVersion: 1,
            model: "fake",
            gatewayMode: false,
            host: { id: "host-1", name: "测试电脑", version: "0.0.11", os: "win32" },
            tools: [],
          });
        }
        if (url.includes("/api/bots")) {
          return jsonResponse([
            {
              id: "main",
              name: "主助手",
              status: "active",
              runtime: "local",
              phase: "idle",
              unread: 0,
              lastActiveAt: new Date().toISOString(),
              purpose: "统筹",
            },
          ]);
        }
        if (url.includes("/api/rooms")) return jsonResponse({ rooms: [] });
        return jsonResponse({});
      }),
    );

    render(<App />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "UI Kit" })).toBeInTheDocument(), { timeout: 5000 });
    expect(screen.getByRole("button", { name: "收起侧栏" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "关闭页面" })).toBeInTheDocument();
    expect(screen.getByText("主助手")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "打开 Bot 主助手" })).toBeInTheDocument();
  });

  it("renders login screen on 401 meta response", async () => {
    window.history.replaceState(null, "", "/chats");
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => jsonResponse({ error: { code: "UNAUTHENTICATED", message: "请先登录" } }, 401)),
    );
    render(<App />);
    await waitFor(() => expect(screen.getByRole("heading", { name: "登录 hl-agents" })).toBeInTheDocument(), { timeout: 5000 });
  });
});
