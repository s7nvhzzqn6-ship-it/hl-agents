import { describe, expect, it } from "vitest";
import type {
  SmartHomeDevice,
  SmartHomeLayout,
  SmartHomeRoom,
} from "@hl/contracts";
import {
  clampDeviceToRoom,
  computeTopView,
  defaultDeviceY,
  findRoomAt,
  resolveDeviceDrop,
  roomsOverlap,
  sanitizeState,
  snap,
  suggestRoomPlacement,
} from "./helpers.ts";

function room(overrides: Partial<SmartHomeRoom> & { id: string }): SmartHomeRoom {
  return {
    name: overrides.id,
    x: 0,
    z: 0,
    width: 4,
    depth: 3,
    ...overrides,
  };
}

function layout(overrides: Partial<SmartHomeLayout> = {}): SmartHomeLayout {
  return {
    width: 10,
    depth: 8,
    wallHeight: 2.8,
    rooms: [],
    ...overrides,
  };
}

function lightDevice(overrides: Partial<SmartHomeDevice> = {}): SmartHomeDevice {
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

describe("smart-home edit geometry helpers", () => {
  it("findRoomAt matches inside and inclusive boundaries, rejects outside", () => {
    const living = room({ id: "living", x: 0, z: 0, width: 4, depth: 3 });
    const bed = room({ id: "bed", x: 5, z: 0, width: 3, depth: 4 });
    const rooms = [living, bed];

    expect(findRoomAt(rooms, 2, 1.5)?.id).toBe("living");
    expect(findRoomAt(rooms, 0, 0)?.id).toBe("living");
    expect(findRoomAt(rooms, 4, 3)?.id).toBe("living");
    expect(findRoomAt(rooms, 5, 1)?.id).toBe("bed");
    expect(findRoomAt(rooms, 8, 4)?.id).toBe("bed");
    expect(findRoomAt(rooms, 8.01, 1)).toBeNull();
    expect(findRoomAt(rooms, -0.01, 1)).toBeNull();
    expect(findRoomAt(rooms, 1, 4.01)).toBeNull();
  });

  it("roomsOverlap treats touching edges as allowed and true overlaps as conflicts", () => {
    const a = { x: 0, z: 0, width: 2, depth: 2 };
    expect(roomsOverlap(a, { x: 2, z: 0, width: 2, depth: 2 })).toBe(false);
    expect(roomsOverlap(a, { x: 0, z: 2, width: 2, depth: 2 })).toBe(false);
    expect(roomsOverlap(a, { x: 2.005, z: 0, width: 2, depth: 2 })).toBe(false);
    expect(roomsOverlap(a, { x: 1.5, z: 0, width: 2, depth: 2 })).toBe(true);
    expect(roomsOverlap(a, { x: 0, z: 1.9, width: 2, depth: 2 })).toBe(true);
    expect(roomsOverlap(a, { x: 3, z: 3, width: 1, depth: 1 })).toBe(false);
  });

  it("clampDeviceToRoom keeps positions inside with a safety margin", () => {
    const living = room({ id: "living", x: 1, z: 2, width: 4, depth: 2 });
    expect(clampDeviceToRoom(living, { x: 0, z: 0 })).toEqual({ x: 1.05, z: 2.05 });
    expect(clampDeviceToRoom(living, { x: 10, z: 10 })).toEqual({ x: 4.95, z: 3.95 });
    expect(clampDeviceToRoom(living, { x: 2.5, z: 3 })).toEqual({ x: 2.5, z: 3 });

    const tiny = room({ id: "tiny", x: 0, z: 0, width: 0.05, depth: 0.05 });
    expect(clampDeviceToRoom(tiny, { x: 1, z: 1 })).toEqual({ x: 0.025, z: 0.025 });
  });

  it("snap rounds to the configured step without float tails", () => {
    expect(snap(1.234)).toBe(1.2);
    expect(snap(1.26)).toBe(1.3);
    expect(snap(1.25, 0.5)).toBe(1.5);
    expect(snap(-0.26)).toBe(-0.3);
    expect(snap(0.3 + 0.6)).toBe(0.9);
  });

  it("defaultDeviceY returns per-type mounting heights clamped to wall height", () => {
    expect(defaultDeviceY("light", 2.8)).toBeCloseTo(2.68);
    expect(defaultDeviceY("ac", 2.8)).toBe(2.3);
    expect(defaultDeviceY("curtain", 2.8)).toBe(1.5);
    expect(defaultDeviceY("plug", 2.8)).toBe(0.35);

    for (const type of ["light", "plug", "ac", "curtain"] as const) {
      expect(defaultDeviceY(type, 0.5)).toBeLessThanOrEqual(0.5);
      expect(defaultDeviceY(type, 0.5)).toBeGreaterThan(0);
    }
    expect(defaultDeviceY("light", 2)).toBeCloseTo(1.88);
    expect(defaultDeviceY("light", 1.8)).toBe(1.8);
    expect(defaultDeviceY("plug", 2.8)).toBeLessThan(2.8);
  });

  it("suggestRoomPlacement finds a non-overlapping spot, or expands to the right", () => {
    const living = room({ id: "living", x: 0, z: 0, width: 4, depth: 4 });
    const base = layout({ width: 10, depth: 8, rooms: [living] });
    const spot = suggestRoomPlacement(base, 3, 3);
    expect(spot.x).toBeGreaterThanOrEqual(0);
    expect(spot.z).toBeGreaterThanOrEqual(0);
    expect(spot.x + 3).toBeLessThanOrEqual(10);
    expect(spot.z + 3).toBeLessThanOrEqual(8);
    expect(roomsOverlap({ x: spot.x, z: spot.z, width: 3, depth: 3 }, living)).toBe(false);

    const full = layout({
      width: 4,
      depth: 4,
      rooms: [room({ id: "full", x: 0, z: 0, width: 4, depth: 4 })],
    });
    expect(suggestRoomPlacement(full, 3, 3)).toEqual({ x: 4, z: 0 });
    expect(suggestRoomPlacement(layout({ width: 2, depth: 2 }), 3, 3)).toEqual({ x: 2, z: 0 });
  });

  it("resolveDeviceDrop snaps, finds the target room and clamps into bounds", () => {
    const living = room({ id: "living", x: 0, z: 0, width: 4, depth: 3 });
    const bed = room({ id: "bed", x: 4, z: 0, width: 3, depth: 4 });
    const base = layout({ rooms: [living, bed] });
    const device = lightDevice();

    expect(
      resolveDeviceDrop({
        rooms: base.rooms,
        layout: base,
        device,
        point: { x: 2.04, z: 1.46 },
        grabOffset: { x: 0, z: 0 },
      }),
    ).toEqual({ x: 2, z: 1.5, roomId: "living" });

    expect(
      resolveDeviceDrop({
        rooms: base.rooms,
        layout: base,
        device,
        point: { x: 3.99, z: 2.99 },
        grabOffset: { x: 0, z: 0 },
      }),
    ).toEqual({ x: 3.95, z: 2.95, roomId: "living" });

    expect(
      resolveDeviceDrop({
        rooms: base.rooms,
        layout: base,
        device,
        point: { x: 5, z: 1 },
        grabOffset: { x: 0, z: 0 },
      }),
    ).toEqual({ x: 5, z: 1, roomId: "bed" });

    expect(
      resolveDeviceDrop({
        rooms: base.rooms,
        layout: base,
        device,
        point: { x: 20, z: 20 },
      }),
    ).toBeNull();
  });

  it("computeTopView looks straight down at the layout center", () => {
    expect(computeTopView(layout({ width: 10, depth: 8 }))).toEqual({
      target: [5, 0.35, 4],
      position: [5, 13.5, 4.01],
    });
    const square = computeTopView(layout({ width: 12, depth: 6 }));
    expect(square.position).toEqual([6, 12 * 1.35, 3.01]);
    expect(square.target).toEqual([6, 0.35, 3]);
  });

  it("sanitizeState allows empty rooms/devices and preserves revision fields", () => {
    const raw = {
      schemaVersion: 2,
      version: 3,
      structuralRevision: 7,
      layout: { width: 10, depth: 8, wallHeight: 2.8, rooms: [] },
      devices: [],
      updatedAt: 123,
    };
    const state = sanitizeState(raw);
    expect(state).not.toBeNull();
    expect(state?.schemaVersion).toBe(2);
    expect(state?.structuralRevision).toBe(7);
    expect(state?.layout.rooms).toEqual([]);
    expect(state?.devices).toEqual([]);

    const missingRevision = sanitizeState({
      version: 1,
      layout: { width: 10, depth: 8, wallHeight: 2.8, rooms: [] },
      devices: [],
    });
    expect(missingRevision?.structuralRevision).toBe(0);
    expect(missingRevision?.schemaVersion).toBeUndefined();

    expect(sanitizeState({ version: 1, layout: null })).toBeNull();
  });
});
