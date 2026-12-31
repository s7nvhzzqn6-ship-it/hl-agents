import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { SmartHomeDevice, SmartHomeHistorySummary, SmartHomeState } from "@hl/contracts";
import SmartHomePluginUi from "./index.tsx";

const mocks = vi.hoisted(() => ({
  detectWebGLSupport: vi.fn(() => false),
  store: null as ReturnType<typeof makeStore> | null,
}));

vi.mock("./useSmartHomeStore.ts", () => ({
  useSmartHomeStore: () => mocks.store,
}));

vi.mock("../../bridge.tsx", () => ({
  usePluginBridge: () => ({ host: { theme: "light" } }),
  usePluginStatus: () => "ready",
}));

vi.mock("./helpers.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./helpers.ts")>();
  return { ...actual, detectWebGLSupport: () => mocks.detectWebGLSupport() };
});

vi.mock("./SmartHomeScene.tsx", () => ({
  SmartHomeScene: () => null,
}));

function makeStore() {
  const room = { id: "living", name: "客厅", x: 0, z: 0, width: 4, depth: 3 };
  const device: SmartHomeDevice = {
    id: "living.ceiling",
    name: "客厅主灯",
    type: "light",
    roomId: "living",
    worldPosition: [2, 2.55, 1.5],
    mount: "ceiling",
    on: true,
    brightness: 60,
    colorTempK: 4000,
  };
  const state: SmartHomeState = {
    schemaVersion: 2,
    version: 1,
    structuralRevision: 2,
    layout: { width: 10, depth: 8, wallHeight: 2.8, rooms: [room] },
    devices: [device],
    updatedAt: 0,
  };
  const history: SmartHomeHistorySummary = {
    structuralRevision: 2,
    canUndo: true,
    canRedo: false,
    undoLabel: "添加设备",
  };
  return {
    state,
    devices: [device],
    history,
    phase: "ready" as const,
    loadError: null,
    structuralBusy: false,
    reload: vi.fn(async () => undefined),
    setDevice: vi.fn(async () => null),
    addDevice: vi.fn(async () => ({ ok: true })),
    updateDevice: vi.fn(async () => ({ ok: true })),
    removeDevice: vi.fn(async () => ({ ok: true })),
    addRoom: vi.fn(async () => ({ ok: true })),
    updateRoom: vi.fn(async () => ({ ok: true })),
    removeRoom: vi.fn(async () => ({ ok: true })),
    undo: vi.fn(async () => ({ ok: true })),
    redo: vi.fn(async () => ({ ok: true })),
    resetDefault: vi.fn(async () => ({ ok: true })),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.detectWebGLSupport.mockReturnValue(false);
  mocks.store = makeStore();
});

describe("SmartHome fallback edit mode", () => {
  it("keeps list controls and opens AddDeviceModal directly from the edit toolbar", async () => {
    render(<SmartHomePluginUi />);
    expect(screen.getByTestId("smart-home-fallback")).toBeInTheDocument();
    expect(screen.getByTestId("smart-home-device-living.ceiling")).toHaveTextContent("开 · 60%");
    // fallback 不显示相机按钮
    expect(screen.queryByRole("button", { name: "俯视" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "重置视角" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    const undoButton = screen.getByRole("button", { name: "撤销：添加设备" });
    expect(undoButton).not.toBeDisabled();
    expect(screen.getByRole("button", { name: "重做" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "添加设备" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("heading", { name: "添加设备" })).toBeInTheDocument();
    expect(within(dialog).getByLabelText("所属房间")).toHaveValue("living");
    fireEvent.click(within(dialog).getByRole("button", { name: "添加设备" }));
    await waitFor(() =>
      expect(mocks.store?.addDevice).toHaveBeenCalledWith({ roomId: "living", type: "light" }),
    );
  });

  it("triggers undo/redo from toolbar and keyboard shortcuts in edit mode", async () => {
    render(<SmartHomePluginUi />);
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));

    fireEvent.click(screen.getByRole("button", { name: "撤销：添加设备" }));
    await waitFor(() => expect(mocks.store?.undo).toHaveBeenCalledTimes(1));

    fireEvent.keyDown(window, { key: "z", ctrlKey: true });
    await waitFor(() => expect(mocks.store?.undo).toHaveBeenCalledTimes(2));

    fireEvent.keyDown(window, { key: "y", ctrlKey: true });
    expect(mocks.store?.redo).not.toHaveBeenCalled();
  });

  it("selects a room from the list in edit mode and shows the room edit panel", async () => {
    render(<SmartHomePluginUi />);
    fireEvent.click(screen.getByRole("button", { name: "编辑" }));
    // 房间 chip 在设备列表顶部（全部房间之外）
    const roomButton = screen.getAllByRole("button", { name: /客厅/ })[0];
    fireEvent.click(roomButton);
    expect(await screen.findByTestId("smart-home-room-edit-panel")).toBeInTheDocument();
    expect(screen.getByLabelText("名称")).toHaveValue("客厅");
  });
});
