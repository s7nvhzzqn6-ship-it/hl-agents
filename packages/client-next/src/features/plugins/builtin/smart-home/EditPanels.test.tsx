import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { SmartHomeDevice, SmartHomeLayout, SmartHomeRoom } from "@hl/contracts";
import { ROOM_PALETTE, defaultDeviceY } from "./helpers.ts";

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock("../../../../ui/overlays/index.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../../ui/overlays/index.ts")>();
  return { ...actual, toast: toastMocks };
});

import {
  AddDeviceModal,
  AddRoomModal,
  DeviceEditPanel,
  RoomEditPanel,
} from "./EditPanels.tsx";

function makeLayout(rooms: SmartHomeRoom[] = []): SmartHomeLayout {
  return { width: 10, depth: 8, wallHeight: 2.8, rooms };
}

function makeRoom(overrides: Partial<SmartHomeRoom> & { id: string }): SmartHomeRoom {
  return {
    name: overrides.id,
    x: 0,
    z: 0,
    width: 4,
    depth: 3,
    ...overrides,
  };
}

function makeLight(overrides: Partial<SmartHomeDevice> = {}): SmartHomeDevice {
  return {
    id: "living.ceiling",
    name: "客厅主灯",
    type: "light",
    roomId: "living",
    worldPosition: [2, 2.55, 1.5],
    mount: "ceiling",
    on: true,
    brightness: 60,
    colorTempK: 4000,
    ...overrides,
  } as SmartHomeDevice;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe("AddRoomModal", () => {
  it("validates fields and does not submit invalid input", async () => {
    const onSubmit = vi.fn(async () => ({ ok: true }));
    const onOpenChange = vi.fn();
    render(
      <AddRoomModal
        open
        layout={makeLayout()}
        rooms={[]}
        busy={false}
        onOpenChange={onOpenChange}
        onSubmit={onSubmit}
      />,
    );
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("宽（米）"), { target: { value: "0" } });
    fireEvent.change(within(dialog).getByLabelText("名称"), { target: { value: "" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "添加房间" }));

    expect(await within(dialog).findByText("宽度需在 1–20 米之间")).toBeInTheDocument();
    expect(within(dialog).getByText("名称需为 1–20 个字符")).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("submits the parsed payload and closes on success", async () => {
    const onSubmit = vi.fn(async () => ({ ok: true }));
    const onOpenChange = vi.fn();
    render(
      <AddRoomModal
        open
        layout={makeLayout()}
        rooms={[]}
        busy={false}
        onOpenChange={onOpenChange}
        onSubmit={onSubmit}
      />,
    );
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("名称"), { target: { value: "书房" } });
    fireEvent.change(within(dialog).getByLabelText("宽（米）"), { target: { value: "4" } });
    fireEvent.change(within(dialog).getByLabelText("深（米）"), { target: { value: "3" } });
    fireEvent.change(within(dialog).getByLabelText("X（米）"), { target: { value: "2" } });
    fireEvent.change(within(dialog).getByLabelText("Z（米）"), { target: { value: "1.5" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "添加房间" }));

    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        name: "书房",
        x: 2,
        z: 1.5,
        width: 4,
        depth: 3,
        color: ROOM_PALETTE[0],
      }),
    );
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(toastMocks.success).toHaveBeenCalled();
  });

  it("shows backend errors inline and keeps the modal open", async () => {
    const onSubmit = vi.fn(async () => ({ ok: false, message: "房间与现有房间重叠" }));
    const onOpenChange = vi.fn();
    render(
      <AddRoomModal
        open
        layout={makeLayout()}
        rooms={[]}
        busy={false}
        onOpenChange={onOpenChange}
        onSubmit={onSubmit}
      />,
    );
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "添加房间" }));
    expect(await within(dialog).findByText("房间与现有房间重叠")).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("shows an expansion hint when the new room exceeds the canvas", () => {
    render(
      <AddRoomModal
        open
        layout={makeLayout()}
        rooms={[]}
        busy={false}
        onOpenChange={vi.fn()}
        onSubmit={vi.fn(async () => ({ ok: true }))}
      />,
    );
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("宽（米）"), { target: { value: "20" } });
    expect(within(dialog).getByText("将扩展户型画布")).toBeInTheDocument();
  });
});

describe("AddDeviceModal", () => {
  const living = makeRoom({ id: "living", name: "客厅", x: 0, z: 0, width: 4, depth: 3 });
  const bed = makeRoom({ id: "bed", name: "卧室", x: 4, z: 0, width: 3, depth: 4 });

  it("submits room/type only when name and position are omitted", async () => {
    const onSubmit = vi.fn(async () => ({ ok: true }));
    const onOpenChange = vi.fn();
    render(
      <AddDeviceModal
        open
        rooms={[living, bed]}
        layout={makeLayout([living, bed])}
        defaultRoomId="living"
        busy={false}
        onOpenChange={onOpenChange}
        onSubmit={onSubmit}
      />,
    );
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByLabelText("所属房间")).toHaveValue("living");
    fireEvent.click(within(dialog).getByRole("button", { name: "添加设备" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledWith({ roomId: "living", type: "light" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(toastMocks.success).toHaveBeenCalled();
  });

  it("submits name and worldPosition with default Y when X/Z are provided", async () => {
    const onSubmit = vi.fn(async () => ({ ok: true }));
    const layout = makeLayout([living, bed]);
    render(
      <AddDeviceModal
        open
        rooms={[living, bed]}
        layout={layout}
        defaultRoomId="bed"
        busy={false}
        onOpenChange={vi.fn()}
        onSubmit={onSubmit}
      />,
    );
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByLabelText("所属房间")).toHaveValue("bed");
    fireEvent.change(within(dialog).getByLabelText("所属房间"), { target: { value: "living" } });
    fireEvent.change(within(dialog).getByLabelText("类型"), { target: { value: "ac" } });
    fireEvent.change(within(dialog).getByLabelText("名称（可选）"), { target: { value: "客厅空调" } });
    fireEvent.change(within(dialog).getByLabelText("X（可选）"), { target: { value: "2" } });
    fireEvent.change(within(dialog).getByLabelText("Z（可选）"), { target: { value: "1.5" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "添加设备" }));

    await waitFor(() =>
      expect(onSubmit).toHaveBeenCalledWith({
        roomId: "living",
        type: "ac",
        name: "客厅空调",
        worldPosition: [2, defaultDeviceY("ac", 2.8), 1.5],
      }),
    );
  });

  it("requires X and Z together", async () => {
    const onSubmit = vi.fn(async () => ({ ok: true }));
    render(
      <AddDeviceModal
        open
        rooms={[living]}
        layout={makeLayout([living])}
        defaultRoomId="living"
        busy={false}
        onOpenChange={vi.fn()}
        onSubmit={onSubmit}
      />,
    );
    const dialog = screen.getByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("X（可选）"), { target: { value: "2" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "添加设备" }));
    expect(await within(dialog).findByText("X 和 Z 需同时填写")).toBeInTheDocument();
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("shows a hint and disables submit when there are no rooms", () => {
    const onSubmit = vi.fn(async () => ({ ok: true }));
    render(
      <AddDeviceModal
        open
        rooms={[]}
        layout={makeLayout()}
        busy={false}
        onOpenChange={vi.fn()}
        onSubmit={onSubmit}
      />,
    );
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByText("暂无房间，请先点击「添加房间」创建房间后再添加设备。"),
    ).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "添加设备" })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "添加设备" }));
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("DeviceEditPanel", () => {
  const living = makeRoom({ id: "living", name: "客厅", x: 0, z: 0, width: 4, depth: 3 });
  const bed = makeRoom({ id: "bed", name: "卧室", x: 4, z: 0, width: 3, depth: 4 });
  const device = makeLight();

  it("renames, changes room, moves and deletes with confirmation", async () => {
    const onRename = vi.fn(async () => ({ ok: true }));
    const onChangeRoom = vi.fn(async () => ({ ok: true }));
    const onMove = vi.fn(async () => ({ ok: true }));
    const onDelete = vi.fn(async () => ({ ok: true }));
    render(
      <DeviceEditPanel
        device={device}
        rooms={[living, bed]}
        busy={false}
        onRename={onRename}
        onChangeRoom={onChangeRoom}
        onMove={onMove}
        onDelete={onDelete}
      />,
    );

    const saveButton = screen.getByRole("button", { name: "保存" });
    expect(saveButton).toBeDisabled();
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "客厅新灯" } });
    expect(saveButton).not.toBeDisabled();
    fireEvent.click(saveButton);
    await waitFor(() => expect(onRename).toHaveBeenCalledWith("客厅新灯"));

    fireEvent.change(screen.getByLabelText("所属房间"), { target: { value: "bed" } });
    await waitFor(() => expect(onChangeRoom).toHaveBeenCalledWith("bed"));

    fireEvent.change(screen.getByLabelText("X（米）"), { target: { value: "3.2" } });
    fireEvent.click(screen.getByRole("button", { name: "应用" }));
    await waitFor(() => expect(onMove).toHaveBeenCalledWith(3.2, 1.5));

    fireEvent.click(screen.getByRole("button", { name: "删除设备" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("删除设备「客厅主灯」？此操作可撤销。")).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole("button", { name: "删除设备" }));
    await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
  });

  it("shows inline and toast errors on failure", async () => {
    const onRename = vi.fn(async () => ({ ok: false, message: "名称已被占用" }));
    render(
      <DeviceEditPanel
        device={device}
        rooms={[living]}
        busy={false}
        onRename={onRename}
        onChangeRoom={vi.fn(async () => ({ ok: true }))}
        onMove={vi.fn(async () => ({ ok: true }))}
        onDelete={vi.fn(async () => ({ ok: true }))}
      />,
    );
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "新名字" } });
    fireEvent.click(screen.getByRole("button", { name: "保存" }));
    expect(await screen.findByText("名称已被占用")).toBeInTheDocument();
    expect(toastMocks.error).toHaveBeenCalledWith("名称已被占用");
  });
});

describe("RoomEditPanel", () => {
  const living = makeRoom({ id: "living", name: "客厅", x: 0, z: 0, width: 4, depth: 3, color: "#FFE8D6" });

  it("applies edited fields and color swatches", async () => {
    const onApply = vi.fn(async () => ({ ok: true }));
    render(
      <RoomEditPanel
        room={living}
        busy={false}
        onApply={onApply}
        onDelete={vi.fn(async () => ({ ok: true }))}
      />,
    );
    expect(screen.getByRole("button", { name: "应用" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("名称"), { target: { value: "起居室" } });
    fireEvent.change(screen.getByLabelText("宽（米）"), { target: { value: "5" } });
    fireEvent.click(screen.getByRole("button", { name: "颜色 2" }));
    fireEvent.click(screen.getByRole("button", { name: "应用" }));
    await waitFor(() =>
      expect(onApply).toHaveBeenCalledWith({
        name: "起居室",
        color: ROOM_PALETTE[1],
        x: 0,
        z: 0,
        width: 5,
        depth: 3,
      }),
    );
  });

  it("confirms delete and surfaces backend errors inline", async () => {
    const onApply = vi.fn(async () => ({ ok: false, message: "房间与其它房间重叠" }));
    const onDelete = vi.fn(async () => ({ ok: false, message: "房间内还有设备，无法删除" }));
    render(
      <RoomEditPanel
        room={living}
        busy={false}
        onApply={onApply}
        onDelete={onDelete}
      />,
    );

    fireEvent.change(screen.getByLabelText("X（米）"), { target: { value: "1" } });
    fireEvent.click(screen.getByRole("button", { name: "应用" }));
    expect(await screen.findByText("房间与其它房间重叠")).toBeInTheDocument();
    expect(toastMocks.error).toHaveBeenCalledWith("房间与其它房间重叠");

    fireEvent.click(screen.getByRole("button", { name: "删除房间" }));
    const confirm = await screen.findByRole("alertdialog");
    expect(within(confirm).getByText("删除房间「客厅」？此操作可撤销。")).toBeInTheDocument();
    fireEvent.click(within(confirm).getByRole("button", { name: "删除房间" }));
    await waitFor(() => expect(onDelete).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("房间内还有设备，无法删除")).toBeInTheDocument();
  });
});
