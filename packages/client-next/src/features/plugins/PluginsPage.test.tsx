import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { PluginView } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { AppShell } from "../../ui/layout/index.ts";
import { PluginsPage } from "./PluginsPage.tsx";

vi.mock("../../core/index.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../core/index.ts")>();
  return { ...actual, useHostEvent: vi.fn() };
});

type AnyRecord = Record<string, unknown>;

const apiRecord = api as unknown as AnyRecord;
const MOCK_KEYS = [
  "bots",
  "pluginList",
  "pluginInstall",
  "pluginUninstall",
  "pluginSetTrusted",
  "pluginSetEnabled",
  "pluginRestart",
  "pluginLogs",
  "pluginRpc",
] as const;

let savedDescriptors = new Map<string, PropertyDescriptor | undefined>();

function mockApi<TArgs extends unknown[]>(
  key: (typeof MOCK_KEYS)[number],
  impl: (...args: TArgs) => unknown,
) {
  const fn = vi.fn(impl);
  apiRecord[key] = fn;
  return fn;
}

function plugin(overrides: Partial<PluginView> & { id: string }): PluginView {
  return {
    name: overrides.id,
    version: "1.0.0",
    description: "",
    kind: "legacy",
    trusted: true,
    enabledFor: [],
    tools: [],
    uiApi: [],
    hasUi: false,
    status: "ready",
    ...overrides,
  };
}

const bot = {
  id: "main",
  name: "主助手",
  alias: "main",
  status: "active",
  runtime: "local",
  phase: "idle",
  unread: 0,
  lastActiveAt: new Date().toISOString(),
  purpose: "统筹",
};

function renderPage(initialEntry = "/plugins") {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <AppShell
          value={{
            sidebarCollapsed: false,
            mobileSidebarOpen: false,
            toggleSidebar: () => undefined,
            openMobileSidebar: () => undefined,
            closeMobileSidebar: () => undefined,
            closePage: () => undefined,
          }}
          sidebar={<div>侧栏</div>}
        >
          <Routes>
            <Route path="/plugins" element={<PluginsPage />} />
            <Route path="/plugins/:pluginId" element={<div data-testid="plugin-host-route">host route</div>} />
          </Routes>
        </AppShell>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  savedDescriptors = new Map(MOCK_KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(apiRecord, key)]));
  window.localStorage.clear();
  mockApi("bots", async () => [bot]);
});

afterEach(() => {
  for (const key of MOCK_KEYS) {
    const descriptor = savedDescriptors.get(key);
    if (descriptor) Object.defineProperty(apiRecord, key, descriptor);
    else delete apiRecord[key];
  }
  vi.restoreAllMocks();
});

describe("PluginsPage", () => {
  it("renders plugin cards with name/status/open button and opens the plugin host", async () => {
    mockApi("pluginList", async () => ({
      plugins: [
        plugin({
          id: "smart-home",
          name: "智能家居",
          kind: "builtin",
          icon: "home",
          hasUi: true,
          ui: { mode: "component" },
          description: "控制家中的灯光与空调",
          tools: ["light_control"],
          uiApi: ["listDevices"],
          status: "ready",
          enabledFor: ["main"],
        }),
        plugin({
          id: "notes",
          name: "笔记工具",
          kind: "legacy",
          hasUi: false,
          tools: ["note_save"],
          status: "failed",
          runtimeError: "进程异常退出",
        }),
      ],
    }));

    renderPage();
    expect(await screen.findByText("智能家居")).toBeInTheDocument();
    expect(screen.getByTestId("plugins-page")).toBeInTheDocument();
    expect(screen.getByText("运行中")).toBeInTheDocument();
    expect(screen.getByText("失败")).toBeInTheDocument();
    expect(screen.getByText("控制家中的灯光与空调")).toBeInTheDocument();
    expect(screen.getByText("light_control")).toBeInTheDocument();
    expect(screen.getByText("listDevices")).toBeInTheDocument();
    expect(screen.getByText("进程异常退出")).toBeInTheDocument();

    const builtinCard = screen.getByTestId("plugin-card-smart-home");
    expect(within(builtinCard).getByText("内置")).toBeInTheDocument();
    expect(within(builtinCard).getByText("已信任")).toBeInTheDocument();
    expect(within(builtinCard).getByRole("button", { name: "打开" })).toBeInTheDocument();
    expect(within(builtinCard).queryByRole("button", { name: "取消信任" })).not.toBeInTheDocument();
    expect(within(builtinCard).queryByRole("button", { name: /卸载插件/ })).not.toBeInTheDocument();

    const legacyCard = screen.getByTestId("plugin-card-notes");
    expect(within(legacyCard).getAllByText("工具").length).toBeGreaterThan(0);
    expect(within(legacyCard).getByText("note_save")).toBeInTheDocument();
    expect(within(legacyCard).getByRole("button", { name: "重试" })).toBeInTheDocument();
    expect(within(legacyCard).getByRole("button", { name: "查看日志" })).toBeInTheDocument();
    expect(within(legacyCard).getByRole("button", { name: "卸载插件 notes" })).toBeInTheDocument();

    fireEvent.click(within(builtinCard).getByRole("button", { name: "打开" }));
    expect(await screen.findByTestId("plugin-host-route")).toBeInTheDocument();
  });

  it("restarts a failed plugin and shows its logs from the modal", async () => {
    const failed = plugin({
      id: "notes",
      name: "笔记工具",
      kind: "legacy",
      status: "failed",
      tools: ["note_save"],
    });
    const restarted = { ...failed, status: "ready" as const };
    let current = [failed];
    const restart = mockApi("pluginRestart", async () => {
      current = [restarted];
      return { plugins: current };
    });
    const logs = mockApi("pluginLogs", async () => ({ logs: ["boot ok", "plugin failed"] }));
    mockApi("pluginList", async () => ({ plugins: current }));

    renderPage();
    expect(await screen.findByText("笔记工具")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "查看日志" }));
    await waitFor(() => expect(logs).toHaveBeenCalledWith("notes"));
    expect(await screen.findByText(/plugin failed/)).toBeInTheDocument();

    const closeButtons = screen.getAllByRole("button", { name: "关闭" });
    fireEvent.click(closeButtons[closeButtons.length - 1]!);

    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(restart).toHaveBeenCalledWith("notes"));
    await waitFor(() => expect(screen.queryByText("失败")).not.toBeInTheDocument());
    expect(screen.getByText("运行中")).toBeInTheDocument();
  });
});
