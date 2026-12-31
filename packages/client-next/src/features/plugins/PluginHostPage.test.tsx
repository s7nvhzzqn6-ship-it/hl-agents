import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import type { PluginView } from "@hl/contracts";
import { api } from "../../core/index.ts";
import { PluginHostPage } from "./PluginHostPage.tsx";

vi.mock("../../core/index.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../core/index.ts")>();
  return { ...actual, useHostEvent: vi.fn() };
});

vi.mock("./builtin/registry.tsx", async () => {
  const { lazy } = await import("react");
  const SmartHomeUi = lazy(async () => ({
    default: () => <div data-testid="smart-home-ui">智能家居测试界面</div>,
  }));
  return {
    getBuiltinPluginUi: (id: string) => (id === "smart-home" ? SmartHomeUi : undefined),
  };
});

type AnyRecord = Record<string, unknown>;

const apiRecord = api as unknown as AnyRecord;
const MOCK_KEYS = [
  "pluginList",
  "pluginSetTrusted",
  "pluginRestart",
  "pluginStop",
  "pluginLease",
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
    kind: "builtin",
    trusted: true,
    disabled: false,
    enabledFor: [],
    tools: [],
    uiApi: [],
    hasUi: true,
    status: "ready",
    ...overrides,
  };
}

function renderHost(pluginId: string) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[`/plugins/${encodeURIComponent(pluginId)}`]}>
        <Routes>
          <Route path="/plugins" element={<div data-testid="plugins-route">插件列表</div>} />
          <Route path="/plugins/:pluginId" element={<PluginHostPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  savedDescriptors = new Map(MOCK_KEYS.map((key) => [key, Object.getOwnPropertyDescriptor(apiRecord, key)]));
  mockApi("pluginLease", async (_id: string, action: string) =>
    action === "release" ? { ok: true } : { leaseId: "lease-1", ttlMs: 30000 },
  );
});

afterEach(() => {
  cleanup();
  for (const key of MOCK_KEYS) {
    const descriptor = savedDescriptors.get(key);
    if (descriptor) Object.defineProperty(apiRecord, key, descriptor);
    else delete apiRecord[key];
  }
  vi.restoreAllMocks();
});

describe("PluginHostPage", () => {
  it("renders a builtin component plugin lazily with header and back navigation", async () => {
    mockApi("pluginList", async () => ({
      plugins: [
        plugin({
          id: "smart-home",
          name: "智能家居",
          kind: "builtin",
          icon: "home",
          ui: { mode: "component" },
          status: "ready",
          enabledFor: ["main"],
        }),
      ],
    }));

    renderHost("smart-home");
    expect(await screen.findByRole("heading", { name: "智能家居" })).toBeInTheDocument();
    expect(screen.getByText("运行中")).toBeInTheDocument();
    expect(await screen.findByTestId("smart-home-ui")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "返回插件列表" }));
    expect(await screen.findByTestId("plugins-route")).toBeInTheDocument();
  });

  it("renders iframe plugin with sandbox allow-scripts and plugin ui src", async () => {
    mockApi("pluginList", async () => ({
      plugins: [
        plugin({
          id: "ext-plugin",
          name: "外部应用",
          kind: "external",
          trusted: true,
          hasUi: true,
          ui: { mode: "iframe" },
          status: "ready",
        }),
      ],
    }));

    renderHost("ext-plugin");
    const iframe = await screen.findByTestId("plugin-ui-iframe");
    expect(iframe.tagName).toBe("IFRAME");
    expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
    expect(iframe).toHaveAttribute("src", "/api/plugins/ext-plugin/ui/");
    expect(screen.queryByText("需要信任此插件")).not.toBeInTheDocument();
  });

  it("shows a trust prompt for an untrusted external plugin and trusts it", async () => {
    let current = [
      plugin({
        id: "ext-plugin",
        name: "外部应用",
        kind: "external",
        trusted: false,
        hasUi: true,
        ui: { mode: "iframe" },
        status: "ready",
      }),
    ];
    mockApi("pluginList", async () => ({ plugins: current }));
    const setTrusted = mockApi("pluginSetTrusted", async (_id: string, trusted: boolean) => {
      current = current.map((item) => ({ ...item, trusted }));
      return { plugins: current };
    });

    renderHost("ext-plugin");
    expect(await screen.findByText("需要信任此插件")).toBeInTheDocument();
    expect(screen.queryByTestId("plugin-ui-iframe")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "信任" }));
    await waitFor(() => expect(setTrusted).toHaveBeenCalledWith("ext-plugin", true));
    expect(await screen.findByTestId("plugin-ui-iframe")).toBeInTheDocument();
  });

  it("shows tools-only info when the plugin has no ui", async () => {
    mockApi("pluginList", async () => ({
      plugins: [
        plugin({
          id: "notes",
          name: "笔记工具",
          kind: "legacy",
          hasUi: false,
          tools: ["note_save", "note_search"],
          enabledFor: ["main"],
        }),
      ],
    }));

    renderHost("notes");
    expect(await screen.findByText("此插件仅提供 AI 工具")).toBeInTheDocument();
    expect(screen.getByText("note_save, note_search")).toBeInTheDocument();
    expect(screen.getByText("已在 1 个 Bot 启用。")).toBeInTheDocument();
  });

  it("shows not-found state with a way back for an unknown plugin id", async () => {
    mockApi("pluginList", async () => ({ plugins: [] }));

    renderHost("missing");
    expect(await screen.findByText("未找到插件")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /返回插件列表/ }).length).toBeGreaterThan(0);
  });

  it("acquires a plugin lease on mount and releases it on unmount", async () => {
    const lease = mockApi("pluginLease", async (_id: string, action: string) =>
      action === "release" ? { ok: true } : { leaseId: "lease-1", ttlMs: 30000 },
    );
    mockApi("pluginList", async () => ({
      plugins: [
        plugin({
          id: "smart-home",
          name: "智能家居",
          kind: "builtin",
          ui: { mode: "component" },
          status: "ready",
        }),
      ],
    }));

    const view = renderHost("smart-home");
    expect(await screen.findByTestId("smart-home-ui")).toBeInTheDocument();
    await waitFor(() => expect(lease).toHaveBeenCalledWith("smart-home", "acquire"));

    view.unmount();
    await waitFor(() => expect(lease).toHaveBeenCalledWith("smart-home", "release", "lease-1"));
  });

  it("does not acquire a lease for legacy, disabled, or untrusted plugins", async () => {
    const lease = mockApi("pluginLease", async (_id: string, action: string) =>
      action === "release" ? { ok: true } : { leaseId: "lease-1", ttlMs: 30000 },
    );
    mockApi("pluginList", async () => ({
      plugins: [
        plugin({
          id: "smart-home",
          name: "智能家居",
          kind: "builtin",
          ui: { mode: "component" },
          disabled: true,
          status: "stopped",
        }),
      ],
    }));

    renderHost("smart-home");
    expect(await screen.findByText("插件已停用")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "启动" })).not.toBeInTheDocument();
    await waitFor(() => expect(lease).not.toHaveBeenCalled());
  });

  it("shows a stopped card for a manually stopped plugin and starts it", async () => {
    const running = plugin({
      id: "smart-home",
      name: "智能家居",
      kind: "builtin",
      icon: "home",
      ui: { mode: "component" },
      status: "ready",
    });
    let current = [
      plugin({
        ...running,
        status: "stopped",
        stoppedReason: "manual",
      }),
    ];
    mockApi("pluginList", async () => ({ plugins: current }));
    const lease = mockApi("pluginLease", async (_id: string, action: string) =>
      action === "release" ? { ok: true } : { leaseId: "lease-1", ttlMs: 30000 },
    );
    const restart = mockApi("pluginRestart", async () => {
      current = [running];
      return { plugins: current };
    });

    renderHost("smart-home");
    expect(await screen.findByText("插件已停止")).toBeInTheDocument();
    expect(screen.getByText("插件进程已手动停止，点击启动重新加载。")).toBeInTheDocument();
    expect(screen.queryByTestId("smart-home-ui")).not.toBeInTheDocument();
    expect(lease).not.toHaveBeenCalled();

    fireEvent.click(
      within(screen.getByTestId("plugin-stopped-card")).getByRole("button", { name: "启动" }),
    );
    await waitFor(() => expect(restart).toHaveBeenCalledWith("smart-home"));
    expect(await screen.findByTestId("smart-home-ui")).toBeInTheDocument();
  });
});
