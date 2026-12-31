import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type RefObject,
} from "react";
import { Canvas, useFrame, useThree, type RootState, type ThreeEvent } from "@react-three/fiber";
import { Html, OrbitControls, RoundedBox } from "@react-three/drei";
import * as THREE from "three";
import { GripVertical } from "lucide-react";
import type {
  SmartHomeDevice,
  SmartHomeDeviceType,
  SmartHomeLayout,
  SmartHomeRoom,
} from "@hl/contracts";
import {
  FLOOR_Y,
  buildWallSegments,
  clamp,
  clampDeviceToRoom,
  computeOverviewView,
  findRoomAt,
  resolveDevicePosition,
  roomColor,
  roomsOverlap,
  snap,
  wallCutHeight,
} from "./helpers.ts";
import { FurnitureLayer } from "./Furniture.tsx";
import { DeviceObject } from "./DeviceVisuals.tsx";

export interface SceneViewRequest {
  target: [number, number, number];
  position: [number, number, number];
  /** 递增序号：相同目标再次点击时也能触发相机动画 */
  nonce: number;
}

export interface SmartHomeSceneProps {
  layout: SmartHomeLayout;
  devices: SmartHomeDevice[];
  selectedId: string | null;
  focusedRoomId: string | null;
  theme: "light" | "dark";
  view: SceneViewRequest | null;
  onSelect: (deviceId: string | null) => void;
  onWebglContextLost: () => void;
  editMode: boolean;
  placementType: SmartHomeDeviceType | null;
  busy: boolean;
  onSelectRoom: (roomId: string | null) => void;
  onMoveDevice: (deviceId: string, worldPosition: [number, number, number], roomId: string) => void;
  onMoveRoom: (roomId: string, x: number, z: number) => void;
  onPlaceDevice: (roomId: string | null, type: SmartHomeDeviceType, x: number, z: number) => void;
}

interface ScenePalette {
  slab: string;
  wall: string;
  wallCap: string;
  accent: string;
  sky: string;
  ground: string;
  ambient: number;
  sun: number;
  fill: number;
  hemi: number;
}

const SCENE_PALETTES: Record<"light" | "dark", ScenePalette> = {
  light: {
    slab: "#d5d0c6",
    wall: "#ece9e2",
    wallCap: "#fbfaf7",
    accent: "#b56b36",
    sky: "#ffffff",
    ground: "#c7c0b4",
    ambient: 0.5,
    sun: 0.82,
    fill: 0.16,
    hemi: 0.26,
  },
  dark: {
    slab: "#26241f",
    wall: "#47443e",
    wallCap: "#5e5a52",
    accent: "#e3ae83",
    sky: "#c3cad8",
    ground: "#2a2824",
    ambient: 0.44,
    sun: 0.56,
    fill: 0.18,
    hemi: 0.22,
  },
};

const raycaster = new THREE.Raycaster();

/** 从屏幕坐标求射线与 y=0 地面平面的交点（无交点返回 null）。 */
function floorPointFromClient(
  clientX: number,
  clientY: number,
  camera: THREE.Camera,
  domElement: HTMLElement,
): THREE.Vector3 | null {
  const rect = domElement.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const ndc = new THREE.Vector2(
    ((clientX - rect.left) / rect.width) * 2 - 1,
    -((clientY - rect.top) / rect.height) * 2 + 1,
  );
  raycaster.setFromCamera(ndc, camera);
  const ray = raycaster.ray;
  if (Math.abs(ray.direction.y) < 1e-6) return null;
  const t = -ray.origin.y / ray.direction.y;
  if (!Number.isFinite(t) || t <= 0) return null;
  return new THREE.Vector3().copy(ray.origin).addScaledVector(ray.direction, t);
}

/** 3D 场景入口：Canvas + 相机控制器 + 户型 / 家具 / 设备。 */
export function SmartHomeScene({
  layout,
  devices,
  selectedId,
  focusedRoomId,
  theme,
  view,
  onSelect,
  onWebglContextLost,
  editMode,
  placementType,
  busy,
  onSelectRoom,
  onMoveDevice,
  onMoveRoom,
  onPlaceDevice,
}: SmartHomeSceneProps) {
  const initialCamera = useRef<[number, number, number] | null>(null);
  if (!initialCamera.current) initialCamera.current = computeOverviewView(layout).position;
  const cameraPosition = initialCamera.current;

  // 显式指定 Html 标签的 portal 容器：避免 drei Html 在 events.connected 就绪时切换 target 触发根卸载告警
  const portalRef = useRef<HTMLDivElement>(null);
  const htmlPortalRef = portalRef as unknown as RefObject<HTMLElement>;
  const lostHandlerRef = useRef<{ element: HTMLCanvasElement; handler: EventListener } | null>(null);
  const onLostRef = useRef(onWebglContextLost);
  onLostRef.current = onWebglContextLost;

  useEffect(
    () => () => {
      const attached = lostHandlerRef.current;
      if (attached) attached.element.removeEventListener("webglcontextlost", attached.handler);
      lostHandlerRef.current = null;
    },
    [],
  );

  const handleCreated = useCallback((state: RootState) => {
    const element = state.gl.domElement;
    const handler: EventListener = (event) => {
      event.preventDefault();
      onLostRef.current();
    };
    element.addEventListener("webglcontextlost", handler, false);
    lostHandlerRef.current = { element, handler };
  }, []);

  return (
    <div
      ref={portalRef}
      className="relative h-full w-full"
      onContextMenu={(event) => event.preventDefault()}
    >
      <Canvas
        dpr={[1, 2]}
        gl={{ antialias: true, alpha: true, powerPreference: "high-performance" }}
        camera={{ position: cameraPosition, fov: 42, near: 0.1, far: 240 }}
        onCreated={handleCreated}
        onPointerMissed={() => onSelect(null)}
      >
        <SceneContents
          layout={layout}
          devices={devices}
          selectedId={selectedId}
          focusedRoomId={focusedRoomId}
          theme={theme}
          view={view}
          onSelect={onSelect}
          portalRef={htmlPortalRef}
          editMode={editMode}
          placementType={placementType}
          busy={busy}
          onSelectRoom={onSelectRoom}
          onMoveDevice={onMoveDevice}
          onMoveRoom={onMoveRoom}
          onPlaceDevice={onPlaceDevice}
        />
      </Canvas>
    </div>
  );
}

/* ------------------------------ 拖拽会话类型 ------------------------------ */

type DeviceDragSession = {
  kind: "device";
  pointerId: number;
  entityId: string;
  roomId: string;
  y: number;
  startClientX: number;
  startClientY: number;
  moved: boolean;
  grabOffset: { x: number; z: number };
  original: { x: number; z: number };
  lastValid: { x: number; z: number; roomId: string };
  pending: { clientX: number; clientY: number } | null;
  raf: number | null;
};

type RoomDragSession = {
  kind: "room";
  pointerId: number;
  entityId: string;
  startClientX: number;
  startClientY: number;
  moved: boolean;
  startWorld: { x: number; z: number };
  original: { x: number; z: number };
  width: number;
  depth: number;
  lastValid: { x: number; z: number };
  pending: { clientX: number; clientY: number } | null;
  raf: number | null;
};

type DragSession = DeviceDragSession | RoomDragSession;

interface SceneContentProps {
  layout: SmartHomeLayout;
  devices: SmartHomeDevice[];
  selectedId: string | null;
  focusedRoomId: string | null;
  theme: "light" | "dark";
  view: SceneViewRequest | null;
  onSelect: (deviceId: string | null) => void;
  portalRef: RefObject<HTMLElement>;
  editMode: boolean;
  placementType: SmartHomeDeviceType | null;
  busy: boolean;
  onSelectRoom: (roomId: string | null) => void;
  onMoveDevice: (deviceId: string, worldPosition: [number, number, number], roomId: string) => void;
  onMoveRoom: (roomId: string, x: number, z: number) => void;
  onPlaceDevice: (roomId: string | null, type: SmartHomeDeviceType, x: number, z: number) => void;
}

interface DevicePreview {
  id: string;
  x: number;
  z: number;
  roomId: string;
}

interface RoomPreview {
  id: string;
  dx: number;
  dz: number;
}

function SceneContents({
  layout,
  devices,
  selectedId,
  focusedRoomId,
  theme,
  view,
  onSelect,
  portalRef,
  editMode,
  placementType,
  busy,
  onSelectRoom,
  onMoveDevice,
  onMoveRoom,
  onPlaceDevice,
}: SceneContentProps) {
  const palette = SCENE_PALETTES[theme];
  const { camera, gl } = useThree();

  const [previewDevice, setPreviewDevice] = useState<DevicePreview | null>(null);
  const [previewRoom, setPreviewRoom] = useState<RoomPreview | null>(null);
  const [roomDragInvalid, setRoomDragInvalid] = useState(false);
  const [dragState, setDragState] = useState<{ kind: "device" | "room"; id: string } | null>(null);

  const previewLayout = useMemo<SmartHomeLayout>(() => {
    if (!previewRoom) return layout;
    return {
      ...layout,
      rooms: layout.rooms.map((room) =>
        room.id === previewRoom.id ? { ...room, x: room.x + previewRoom.dx, z: room.z + previewRoom.dz } : room,
      ),
    };
  }, [layout, previewRoom]);

  const previewDevices = useMemo<SmartHomeDevice[]>(() => {
    if (!previewDevice && !previewRoom) return devices;
    return devices.map((device) => {
      if (previewDevice && device.id === previewDevice.id) {
        const nextPosition: [number, number, number] = [
          previewDevice.x,
          device.worldPosition[1],
          previewDevice.z,
        ];
        return { ...device, roomId: previewDevice.roomId, worldPosition: nextPosition };
      }
      if (previewRoom && device.roomId === previewRoom.id) {
        const nextPosition: [number, number, number] = [
          device.worldPosition[0] + previewRoom.dx,
          device.worldPosition[1],
          device.worldPosition[2] + previewRoom.dz,
        ];
        return { ...device, worldPosition: nextPosition };
      }
      return device;
    });
  }, [devices, previewDevice, previewRoom]);

  const roomsById = useMemo(() => new Map(previewLayout.rooms.map((room) => [room.id, room])), [previewLayout.rooms]);
  const overview = useMemo(() => computeOverviewView(layout), [layout]);
  const sunPosition: [number, number, number] = [
    layout.width * 0.7 + 5,
    13,
    layout.depth * 0.6 + 6,
  ];
  const fillPosition: [number, number, number] = [-6, 8, -5];

  /* ---------- 拖拽：全部通过 ref 读取最新数据，窗口监听在拖拽期间挂载 ---------- */

  const latestRef = useRef({
    layout,
    devices,
    camera,
    gl,
    editMode,
    placementType,
    busy,
    onSelect,
    onSelectRoom,
    onMoveDevice,
    onMoveRoom,
  });
  latestRef.current = {
    layout,
    devices,
    camera,
    gl,
    editMode,
    placementType,
    busy,
    onSelect,
    onSelectRoom,
    onMoveDevice,
    onMoveRoom,
  };

  const dragRef = useRef<DragSession | null>(null);
  const listenersRef = useRef<{
    move: (event: PointerEvent) => void;
    up: (event: PointerEvent) => void;
    cancel: (event: PointerEvent) => void;
    key: (event: KeyboardEvent) => void;
  } | null>(null);

  function detachListeners() {
    const listeners = listenersRef.current;
    if (!listeners) return;
    window.removeEventListener("pointermove", listeners.move, true);
    window.removeEventListener("pointerup", listeners.up, true);
    window.removeEventListener("pointercancel", listeners.cancel, true);
    window.removeEventListener("keydown", listeners.key, true);
    listenersRef.current = null;
  }

  function endDrag(cancelled: boolean) {
    const session = dragRef.current;
    if (session?.raf != null) {
      window.cancelAnimationFrame(session.raf);
      session.raf = null;
    }
    detachListeners();
    dragRef.current = null;
    setDragState(null);
    setPreviewDevice(null);
    setPreviewRoom(null);
    setRoomDragInvalid(false);
    if (!session || cancelled) return;
    const latest = latestRef.current;
    if (session.kind === "device") {
      if (session.moved) {
        const last = session.lastValid;
        if (
          last.x !== session.original.x ||
          last.z !== session.original.z ||
          last.roomId !== session.roomId
        ) {
          latest.onMoveDevice(session.entityId, [last.x, session.y, last.z], last.roomId);
        }
      } else {
        latest.onSelect(session.entityId);
      }
    } else if (session.moved) {
      const last = session.lastValid;
      if (last.x !== session.original.x || last.z !== session.original.z) {
        latest.onMoveRoom(session.entityId, last.x, last.z);
      }
    } else {
      latest.onSelectRoom(session.entityId);
    }
  }

  function processMove(session: DragSession, clientX: number, clientY: number) {
    const latest = latestRef.current;
    const point = floorPointFromClient(clientX, clientY, latest.camera, latest.gl.domElement);
    if (!point) return;
    if (session.kind === "device") {
      const rawX = snap(point.x - session.grabOffset.x, 0.1);
      const rawZ = snap(point.z - session.grabOffset.z, 0.1);
      const room = findRoomAt(latest.layout.rooms, rawX, rawZ);
      if (!room) return;
      const clamped = clampDeviceToRoom(room, { x: rawX, z: rawZ });
      session.lastValid = { x: clamped.x, z: clamped.z, roomId: room.id };
      setPreviewDevice({ id: session.entityId, x: clamped.x, z: clamped.z, roomId: room.id });
    } else {
      const dx = snap(point.x - session.startWorld.x, 0.1);
      const dz = snap(point.z - session.startWorld.z, 0.1);
      const maxX = Math.max(0, latest.layout.width - session.width);
      const maxZ = Math.max(0, latest.layout.depth - session.depth);
      const candX = Number(clamp(session.original.x + dx, 0, maxX).toFixed(4));
      const candZ = Number(clamp(session.original.z + dz, 0, maxZ).toFixed(4));
      const currentRoom = latest.layout.rooms.find((room) => room.id === session.entityId);
      if (!currentRoom) return;
      const candidate = { ...currentRoom, x: candX, z: candZ };
      const overlap = latest.layout.rooms.some(
        (room) => room.id !== session.entityId && roomsOverlap(candidate, room),
      );
      if (overlap) {
        setRoomDragInvalid(true);
        return;
      }
      session.lastValid = { x: candX, z: candZ };
      setRoomDragInvalid(false);
      setPreviewRoom({
        id: session.entityId,
        dx: candX - session.original.x,
        dz: candZ - session.original.z,
      });
    }
  }

  function attachSession(session: DragSession) {
    dragRef.current = session;
    const move = (event: PointerEvent) => {
      const active = dragRef.current;
      if (!active || event.pointerId !== active.pointerId) return;
      if (event.pointerType !== "mouse" && event.cancelable) event.preventDefault();
      const distance = Math.hypot(
        event.clientX - active.startClientX,
        event.clientY - active.startClientY,
      );
      if (!active.moved && distance <= 4) return;
      active.moved = true;
      active.pending = { clientX: event.clientX, clientY: event.clientY };
      if (active.raf !== null) return;
      active.raf = window.requestAnimationFrame(() => {
        const current = dragRef.current;
        if (!current) return;
        current.raf = null;
        const pending = current.pending;
        if (!pending) return;
        current.pending = null;
        processMove(current, pending.clientX, pending.clientY);
      });
    };
    const up = (event: PointerEvent) => {
      const active = dragRef.current;
      if (!active || event.pointerId !== active.pointerId) return;
      endDrag(false);
    };
    const cancel = (event: PointerEvent) => {
      const active = dragRef.current;
      if (!active || event.pointerId !== active.pointerId) return;
      endDrag(true);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      endDrag(true);
    };
    listenersRef.current = { move, up, cancel, key };
    window.addEventListener("pointermove", move, true);
    window.addEventListener("pointerup", up, true);
    window.addEventListener("pointercancel", cancel, true);
    window.addEventListener("keydown", key, true);
    setDragState({ kind: session.kind, id: session.entityId });
  }

  useEffect(
    () => () => {
      const session = dragRef.current;
      if (session?.raf != null) window.cancelAnimationFrame(session.raf);
      detachListeners();
      dragRef.current = null;
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  function handleDevicePointerDown(device: SmartHomeDevice, event: ThreeEvent<PointerEvent>) {
    const latest = latestRef.current;
    if (!latest.editMode || latest.placementType || latest.busy) return;
    const native = event.nativeEvent;
    if (native.button !== 0) return;
    event.stopPropagation();
    const room =
      latest.layout.rooms.find((item) => item.id === device.roomId) ??
      findRoomAt(latest.layout.rooms, device.worldPosition[0], device.worldPosition[2]) ??
      undefined;
    const resolved = resolveDevicePosition(device, room, latest.layout);
    const position = { x: resolved[0], z: resolved[2] };
    const origin =
      floorPointFromClient(native.clientX, native.clientY, latest.camera, latest.gl.domElement) ?? null;
    const base = origin ? { x: origin.x, z: origin.z } : position;
    const target = native.target as Element | null;
    try {
      target?.setPointerCapture?.(native.pointerId);
    } catch {
      /* 某些环境不支持 pointer capture，忽略 */
    }
    attachSession({
      kind: "device",
      pointerId: native.pointerId,
      entityId: device.id,
      roomId: room?.id ?? device.roomId,
      y: resolved[1],
      startClientX: native.clientX,
      startClientY: native.clientY,
      moved: false,
      grabOffset: { x: base.x - position.x, z: base.z - position.z },
      original: position,
      lastValid: { x: position.x, z: position.z, roomId: room?.id ?? device.roomId },
      pending: null,
      raf: null,
    });
  }

  function handleRoomPointerDown(room: SmartHomeRoom, event: ThreeEvent<PointerEvent>) {
    const latest = latestRef.current;
    if (!latest.editMode || latest.placementType || latest.busy) return;
    const native = event.nativeEvent;
    if (native.button !== 0) return;
    event.stopPropagation();
    const startPoint = floorPointFromClient(
      native.clientX,
      native.clientY,
      latest.camera,
      latest.gl.domElement,
    );
    if (!startPoint) return;
    const fresh = latest.layout.rooms.find((item) => item.id === room.id) ?? room;
    const target = native.target as Element | null;
    try {
      target?.setPointerCapture?.(native.pointerId);
    } catch {
      /* 忽略 */
    }
    attachSession({
      kind: "room",
      pointerId: native.pointerId,
      entityId: fresh.id,
      startClientX: native.clientX,
      startClientY: native.clientY,
      moved: false,
      startWorld: { x: startPoint.x, z: startPoint.z },
      original: { x: fresh.x, z: fresh.z },
      width: fresh.width,
      depth: fresh.depth,
      lastValid: { x: fresh.x, z: fresh.z },
      pending: null,
      raf: null,
    });
  }

  return (
    <>
      <ambientLight intensity={palette.ambient} />
      <hemisphereLight args={[palette.sky, palette.ground, palette.hemi]} />
      <directionalLight position={sunPosition} intensity={palette.sun} color="#fff6e8" />
      <directionalLight position={fillPosition} intensity={palette.fill} color="#cfe0ff" />
      <FloorPlan
        layout={previewLayout}
        palette={palette}
        focusedRoomId={focusedRoomId}
        editMode={editMode}
        placementType={placementType}
        onDeselect={() => onSelect(null)}
        onSelectRoom={onSelectRoom}
        onPlaceDevice={onPlaceDevice}
        onRoomPointerDown={handleRoomPointerDown}
        invalidRoomId={roomDragInvalid ? dragState?.id ?? previewRoom?.id ?? null : null}
        draggingRoomId={dragState?.kind === "room" ? dragState.id : null}
        portalRef={portalRef}
      />
      <FurnitureLayer layout={previewLayout} />
      {previewDevices.map((device) => (
        <DeviceObject
          key={device.id}
          device={device}
          layout={previewLayout}
          room={roomsById.get(device.roomId)}
          accent={palette.accent}
          selected={device.id === selectedId}
          onSelect={onSelect}
          portalRef={portalRef}
          editable={editMode}
          dragging={dragState?.kind === "device" && dragState.id === device.id}
          onPointerDown={editMode ? (event) => handleDevicePointerDown(device, event) : undefined}
        />
      ))}
      <CameraControls
        view={view}
        initialTarget={overview.target}
        initialPosition={overview.position}
        maxDistance={Math.max(layout.width, layout.depth, 8) * 3.2 + 8}
        controlsEnabled={dragState === null}
      />
    </>
  );
}

/* ------------------------------ 相机控制 ------------------------------ */

type OrbitControlsHandle = ComponentRef<typeof OrbitControls>;

function CameraControls({
  view,
  initialTarget,
  initialPosition,
  maxDistance,
  controlsEnabled,
}: {
  view: SceneViewRequest | null;
  initialTarget: [number, number, number];
  initialPosition: [number, number, number];
  maxDistance: number;
  controlsEnabled: boolean;
}) {
  const controlsRef = useRef<OrbitControlsHandle>(null);
  const camera = useThree((state) => state.camera);
  const animation = useRef({
    target: new THREE.Vector3(),
    position: new THREE.Vector3(),
    active: false,
  });
  const initialized = useRef(false);

  useEffect(() => {
    const controls = controlsRef.current;
    if (!controls || initialized.current) return;
    initialized.current = true;
    controls.target.set(initialTarget[0], initialTarget[1], initialTarget[2]);
    camera.position.set(initialPosition[0], initialPosition[1], initialPosition[2]);
    controls.update();
  }, [camera, initialTarget, initialPosition]);

  useEffect(() => {
    if (!controlsRef.current) return;
    controlsRef.current.enabled = controlsEnabled;
  }, [controlsEnabled]);

  useEffect(() => {
    if (!view) return;
    animation.current.target.set(view.target[0], view.target[1], view.target[2]);
    animation.current.position.set(view.position[0], view.position[1], view.position[2]);
    animation.current.active = true;
  }, [view]);

  useFrame((_, delta) => {
    if (!animation.current.active) return;
    const controls = controlsRef.current;
    if (!controls) return;
    const t = 1 - Math.exp(-Math.min(delta, 0.1) * 5.5);
    camera.position.lerp(animation.current.position, t);
    controls.target.lerp(animation.current.target, t);
    const settled =
      camera.position.distanceTo(animation.current.position) < 0.02 &&
      controls.target.distanceTo(animation.current.target) < 0.02;
    if (settled) {
      camera.position.copy(animation.current.position);
      controls.target.copy(animation.current.target);
      animation.current.active = false;
    }
    controls.update();
  });

  return (
    <OrbitControls
      ref={controlsRef}
      makeDefault
      enabled={controlsEnabled}
      enableDamping
      dampingFactor={0.08}
      enablePan
      screenSpacePanning
      zoomToCursor
      minDistance={1.8}
      maxDistance={maxDistance}
      minPolarAngle={0.05}
      maxPolarAngle={1.55}
      rotateSpeed={0.85}
      panSpeed={0.9}
      zoomSpeed={0.9}
      mouseButtons={{ LEFT: THREE.MOUSE.ROTATE, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN }}
      touches={{ ONE: THREE.TOUCH.ROTATE, TWO: THREE.TOUCH.DOLLY_PAN }}
      onStart={() => {
        animation.current.active = false;
      }}
    />
  );
}

/* ------------------------------ 户型与墙体 ------------------------------ */

function FloorPlan({
  layout,
  palette,
  focusedRoomId,
  editMode,
  placementType,
  onDeselect,
  onSelectRoom,
  onPlaceDevice,
  onRoomPointerDown,
  invalidRoomId,
  draggingRoomId,
  portalRef,
}: {
  layout: SmartHomeLayout;
  palette: ScenePalette;
  focusedRoomId: string | null;
  editMode: boolean;
  placementType: SmartHomeDeviceType | null;
  onDeselect: () => void;
  onSelectRoom: (roomId: string | null) => void;
  onPlaceDevice: (roomId: string | null, type: SmartHomeDeviceType, x: number, z: number) => void;
  onRoomPointerDown: (room: SmartHomeRoom, event: ThreeEvent<PointerEvent>) => void;
  invalidRoomId: string | null;
  draggingRoomId: string | null;
  portalRef: RefObject<HTMLElement>;
}) {
  const walls = useMemo(() => buildWallSegments(layout), [layout]);
  const wallHeight = wallCutHeight(layout.wallHeight);
  const wallThickness = 0.12;
  const capThickness = 0.035;

  const handleSlabClick = (event: ThreeEvent<MouseEvent>) => {
    event.stopPropagation();
    if (event.delta > 4) return;
    if (placementType) {
      onPlaceDevice(null, placementType, snap(event.point.x), snap(event.point.z));
      return;
    }
    if (editMode) {
      onSelectRoom(null);
      onDeselect();
      return;
    }
    onDeselect();
  };

  const handleRoomClick = (event: ThreeEvent<MouseEvent>, room: SmartHomeRoom) => {
    event.stopPropagation();
    if (event.delta > 4) return;
    if (placementType) {
      const target = findRoomAt(layout.rooms, event.point.x, event.point.z) ?? room;
      const clamped = clampDeviceToRoom(
        target,
        { x: snap(event.point.x, 0.1), z: snap(event.point.z, 0.1) },
      );
      onPlaceDevice(target.id, placementType, clamped.x, clamped.z);
      return;
    }
    if (editMode) {
      onSelectRoom(room.id);
      return;
    }
    onDeselect();
  };

  return (
    <group>
      <RoundedBox
        args={[layout.width + 0.7, 0.22, layout.depth + 0.7]}
        radius={0.07}
        smoothness={4}
        position={[layout.width / 2, -0.13, layout.depth / 2]}
        onClick={handleSlabClick}
      >
        <meshStandardMaterial color={palette.slab} roughness={0.95} metalness={0} />
      </RoundedBox>

      {layout.rooms.map((room, index) => {
        const color = roomColor(room, index);
        const focused = focusedRoomId === room.id;
        const dimmed = focusedRoomId !== null && !focused;
        const cx = room.x + room.width / 2;
        const cz = room.z + room.depth / 2;
        return (
          <group key={room.id}>
            <mesh position={[cx, FLOOR_Y - 0.02, cz]} onClick={(event) => handleRoomClick(event, room)}>
              <boxGeometry args={[Math.max(room.width - 0.04, 0.05), 0.04, Math.max(room.depth - 0.04, 0.05)]} />
              <meshStandardMaterial color={color} roughness={0.92} metalness={0} transparent={dimmed} opacity={dimmed ? 0.38 : 1} />
            </mesh>
            {focused ? <RoomFocusFrame room={room} color={palette.accent} /> : null}
            <Html
              portal={portalRef}
              position={[cx, FLOOR_Y + 0.24, editMode ? room.z + 0.3 : cz]}
              center
              pointerEvents="none"
              zIndexRange={[4, 0]}
            >
              <div className="pointer-events-none flex select-none items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--surface-1)_86%,transparent)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-2)] shadow-sm">
                <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ backgroundColor: color }} />
                {room.name}
              </div>
            </Html>
            {editMode && !placementType ? (
              <RoomDragHandle
                room={room}
                color={palette.accent}
                invalid={invalidRoomId === room.id}
                dragging={draggingRoomId === room.id}
                portalRef={portalRef}
                onPointerDown={onRoomPointerDown}
              />
            ) : null}
          </group>
        );
      })}

      {walls.map((segment, index) => {
        const length = segment.end - segment.start + wallThickness;
        const mid = (segment.start + segment.end) / 2;
        const isX = segment.axis === "x";
        const bodySize: [number, number, number] = isX
          ? [length, wallHeight, wallThickness]
          : [wallThickness, wallHeight, length];
        const capSize: [number, number, number] = isX
          ? [length + 0.02, capThickness, wallThickness + 0.03]
          : [wallThickness + 0.03, capThickness, length + 0.02];
        const bodyPosition: [number, number, number] = isX ? [mid, wallHeight / 2, segment.fixed] : [segment.fixed, wallHeight / 2, mid];
        const capPosition: [number, number, number] = isX
          ? [mid, wallHeight + capThickness / 2, segment.fixed]
          : [segment.fixed, wallHeight + capThickness / 2, mid];
        return (
          <group key={`${segment.axis}-${segment.fixed}-${segment.start}-${segment.end}-${index}`}>
            <mesh position={bodyPosition}>
              <boxGeometry args={bodySize} />
              <meshStandardMaterial color={palette.wall} roughness={0.9} metalness={0} />
            </mesh>
            <mesh position={capPosition}>
              <boxGeometry args={capSize} />
              <meshStandardMaterial color={palette.wallCap} roughness={0.8} metalness={0} />
            </mesh>
          </group>
        );
      })}
    </group>
  );
}

function RoomDragHandle({
  room,
  color,
  invalid,
  dragging,
  portalRef,
  onPointerDown,
}: {
  room: SmartHomeRoom;
  color: string;
  invalid: boolean;
  dragging: boolean;
  portalRef: RefObject<HTMLElement>;
  onPointerDown: (room: SmartHomeRoom, event: ThreeEvent<PointerEvent>) => void;
}) {
  const [hovered, setHovered] = useState(false);

  useEffect(() => {
    if (!hovered && !dragging) return;
    const previous = document.body.style.cursor;
    document.body.style.cursor = dragging ? "grabbing" : "grab";
    return () => {
      document.body.style.cursor = previous;
    };
  }, [hovered, dragging]);

  const cx = room.x + room.width / 2;
  const cz = room.z + room.depth / 2;
  const y = FLOOR_Y + 0.25;
  const handleColor = invalid ? "#dc2626" : color;

  return (
    <group position={[cx, y, cz]}>
      <mesh position={[0, 0.06, 0]}>
        <cylinderGeometry args={[0.16, 0.19, 0.14, 20]} />
        <meshStandardMaterial color={handleColor} roughness={0.5} metalness={0.12} />
      </mesh>
      <mesh position={[0, 0.135, 0]} rotation={[-Math.PI / 2, 0, 0]}>
        <ringGeometry args={[0.2, 0.25, 24]} />
        <meshBasicMaterial color={handleColor} transparent opacity={dragging || hovered ? 0.85 : 0.45} side={THREE.DoubleSide} />
      </mesh>
      <Html portal={portalRef} position={[0, 0.34, 0]} center pointerEvents="none" zIndexRange={[7, 0]}>
        <div className="pointer-events-none flex h-5 w-5 select-none items-center justify-center rounded-full border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--surface-1)_90%,transparent)] text-[var(--text-2)] shadow-sm">
          <GripVertical size={11} />
        </div>
      </Html>
      <mesh
        position={[0, 0.06, 0]}
        onPointerDown={(event) => {
          event.stopPropagation();
          onPointerDown(room, event);
        }}
        onPointerOver={(event) => {
          event.stopPropagation();
          setHovered(true);
        }}
        onPointerOut={(event) => {
          event.stopPropagation();
          setHovered(false);
        }}
      >
        <boxGeometry args={[1.2, 0.4, 1.2]} />
        <meshBasicMaterial transparent opacity={0} depthWrite={false} />
      </mesh>
    </group>
  );
}

function RoomFocusFrame({ room, color }: { room: SmartHomeRoom; color: string }) {
  const t = 0.07;
  const y = FLOOR_Y + 0.015;
  const w = room.width;
  const d = room.depth;
  const bars: Array<{ size: [number, number, number]; position: [number, number, number] }> = [
    { size: [w + t * 2, 0.03, t], position: [room.x + w / 2, y, room.z - t / 2] },
    { size: [w + t * 2, 0.03, t], position: [room.x + w / 2, y, room.z + d + t / 2] },
    { size: [t, 0.03, d], position: [room.x - t / 2, y, room.z + d / 2] },
    { size: [t, 0.03, d], position: [room.x + w + t / 2, y, room.z + d / 2] },
  ];
  return (
    <group>
      {bars.map((bar, index) => (
        <mesh key={index} position={bar.position}>
          <boxGeometry args={bar.size} />
          <meshBasicMaterial color={color} toneMapped={false} transparent opacity={0.9} />
        </mesh>
      ))}
    </group>
  );
}
