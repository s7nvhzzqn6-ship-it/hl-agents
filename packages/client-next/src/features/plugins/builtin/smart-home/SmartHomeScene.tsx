import { useCallback, useEffect, useMemo, useRef, type ComponentRef, type RefObject } from "react";
import { Canvas, useFrame, useThree, type RootState, type ThreeEvent } from "@react-three/fiber";
import { Html, OrbitControls, RoundedBox } from "@react-three/drei";
import * as THREE from "three";
import type { SmartHomeDevice, SmartHomeLayout, SmartHomeRoom } from "@hl/contracts";
import { FLOOR_Y, buildWallSegments, computeOverviewView, roomColor, wallCutHeight } from "./helpers.ts";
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
    <div ref={portalRef} className="relative h-full w-full">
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
        />
      </Canvas>
    </div>
  );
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
}: {
  layout: SmartHomeLayout;
  devices: SmartHomeDevice[];
  selectedId: string | null;
  focusedRoomId: string | null;
  theme: "light" | "dark";
  view: SceneViewRequest | null;
  onSelect: (deviceId: string | null) => void;
  portalRef: RefObject<HTMLElement>;
}) {
  const palette = SCENE_PALETTES[theme];
  const roomsById = useMemo(() => new Map(layout.rooms.map((room) => [room.id, room])), [layout.rooms]);
  const overview = useMemo(() => computeOverviewView(layout), [layout]);
  const sunPosition: [number, number, number] = [
    layout.width * 0.7 + 5,
    13,
    layout.depth * 0.6 + 6,
  ];
  const fillPosition: [number, number, number] = [-6, 8, -5];

  return (
    <>
      <ambientLight intensity={palette.ambient} />
      <hemisphereLight args={[palette.sky, palette.ground, palette.hemi]} />
      <directionalLight position={sunPosition} intensity={palette.sun} color="#fff6e8" />
      <directionalLight position={fillPosition} intensity={palette.fill} color="#cfe0ff" />
      <FloorPlan
        layout={layout}
        palette={palette}
        focusedRoomId={focusedRoomId}
        onDeselect={() => onSelect(null)}
        portalRef={portalRef}
      />
      <FurnitureLayer layout={layout} />
      {devices.map((device) => (
        <DeviceObject
          key={device.id}
          device={device}
          layout={layout}
          room={roomsById.get(device.roomId)}
          accent={palette.accent}
          selected={device.id === selectedId}
          onSelect={onSelect}
          portalRef={portalRef}
        />
      ))}
      <CameraControls
        view={view}
        initialTarget={overview.target}
        initialPosition={overview.position}
        maxDistance={Math.max(layout.width, layout.depth, 8) * 3.2 + 8}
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
}: {
  view: SceneViewRequest | null;
  initialTarget: [number, number, number];
  initialPosition: [number, number, number];
  maxDistance: number;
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
      enableDamping
      dampingFactor={0.08}
      enablePan
      minDistance={2.2}
      maxDistance={maxDistance}
      maxPolarAngle={1.45}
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
  onDeselect,
  portalRef,
}: {
  layout: SmartHomeLayout;
  palette: ScenePalette;
  focusedRoomId: string | null;
  onDeselect: () => void;
  portalRef: RefObject<HTMLElement>;
}) {
  const walls = useMemo(() => buildWallSegments(layout), [layout]);
  const wallHeight = wallCutHeight(layout.wallHeight);
  const wallThickness = 0.12;
  const capThickness = 0.035;
  const handleFloorClick = (event: ThreeEvent<MouseEvent>) => {
    event.stopPropagation();
    if (event.delta > 4) return;
    onDeselect();
  };

  return (
    <group>
      <RoundedBox
        args={[layout.width + 0.7, 0.22, layout.depth + 0.7]}
        radius={0.07}
        smoothness={4}
        position={[layout.width / 2, -0.13, layout.depth / 2]}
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
            <mesh position={[cx, FLOOR_Y - 0.02, cz]} onClick={handleFloorClick}>
              <boxGeometry args={[Math.max(room.width - 0.04, 0.05), 0.04, Math.max(room.depth - 0.04, 0.05)]} />
              <meshStandardMaterial color={color} roughness={0.92} metalness={0} transparent={dimmed} opacity={dimmed ? 0.38 : 1} />
            </mesh>
            {focused ? <RoomFocusFrame room={room} color={palette.accent} /> : null}
            <Html
              portal={portalRef}
              position={[cx, FLOOR_Y + 0.24, cz]}
              center
              pointerEvents="none"
              zIndexRange={[4, 0]}
            >
              <div className="pointer-events-none flex select-none items-center gap-1.5 whitespace-nowrap rounded-full border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--surface-1)_86%,transparent)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-2)] shadow-sm">
                <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ backgroundColor: color }} />
                {room.name}
              </div>
            </Html>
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

