import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { Html, RoundedBox } from "@react-three/drei";
import { useFrame, type ThreeEvent } from "@react-three/fiber";
import * as THREE from "three";
import type {
  SmartHomeAcDevice,
  SmartHomeCurtainDevice,
  SmartHomeDevice,
  SmartHomeLayout,
  SmartHomeLightDevice,
  SmartHomePlugDevice,
  SmartHomeRoom,
} from "@hl/contracts";
import { AC_MODE_COLOR, AC_MODE_LABEL, FLOOR_Y, clamp, colorTempToHex, resolveDevicePosition } from "./helpers.ts";

const DEVICE_RING_RADIUS: Record<SmartHomeDevice["type"], number> = {
  light: 0.42,
  plug: 0.3,
  ac: 0.55,
  curtain: 0.62,
};

const CURTAIN_PANEL_WIDTH = 0.8;
const CURTAIN_PANEL_HEIGHT = 1.56;
const CURTAIN_ANCHOR_X = 0.78;
const CURTAIN_OPEN_SCALE = 0.16;

/* ------------------------------ 设备 ------------------------------ */

export function DeviceObject({
  device,
  layout,
  room,
  accent,
  selected,
  onSelect,
  portalRef,
  editable = false,
  dragging = false,
  onPointerDown,
  onClick,
}: {
  device: SmartHomeDevice;
  layout: SmartHomeLayout;
  room: SmartHomeRoom | undefined;
  accent: string;
  selected: boolean;
  onSelect: (deviceId: string) => void;
  portalRef: RefObject<HTMLElement>;
  editable?: boolean;
  dragging?: boolean;
  onPointerDown?: (event: ThreeEvent<PointerEvent>) => void;
  onClick?: (event: ThreeEvent<MouseEvent>) => void;
}) {
  const [hovered, setHovered] = useState(false);
  const position = useMemo(() => resolveDevicePosition(device, room, layout), [device, room, layout]);
  const yaw = useMemo(() => {
    if (device.type === "light" || !room) return 0;
    const cx = room.x + room.width / 2;
    const cz = room.z + room.depth / 2;
    const dx = cx - position[0];
    const dz = cz - position[2];
    if (Math.abs(dx) < 0.05 && Math.abs(dz) < 0.05) return 0;
    return Math.atan2(dx, dz);
  }, [device.type, position, room]);

  useEffect(() => {
    if (!hovered && !dragging) return;
    const previous = document.body.style.cursor;
    document.body.style.cursor = dragging ? "grabbing" : editable ? "grab" : "pointer";
    return () => {
      document.body.style.cursor = previous;
    };
  }, [hovered, editable, dragging]);

  const floorOffset = FLOOR_Y - position[1];
  const markerY = device.type === "light" ? 0.32 : device.type === "curtain" ? 0.98 : device.type === "ac" ? 0.42 : 0.4;

  return (
    <group position={position}>
      <group
        rotation={[0, yaw, 0]}
        scale={dragging ? 1.08 : hovered ? 1.07 : 1}
        onPointerOver={(event) => {
          event.stopPropagation();
          setHovered(true);
        }}
        onPointerOut={(event) => {
          event.stopPropagation();
          setHovered(false);
        }}
        onPointerDown={(event) => {
          if (!editable) return;
          event.stopPropagation();
          onPointerDown?.(event);
        }}
        onClick={(event) => {
          event.stopPropagation();
          if (event.delta > 4) return;
          if (onClick) onClick(event);
          else if (!editable) onSelect(device.id);
        }}
      >
        {device.type === "light" ? <LightVisual device={device} /> : null}
        {device.type === "plug" ? <PlugVisual device={device} /> : null}
        {device.type === "ac" ? <AcVisual device={device} portalRef={portalRef} /> : null}
        {device.type === "curtain" ? <CurtainVisual device={device} /> : null}
      </group>
      {selected || hovered ? (
        <FloorRing radius={DEVICE_RING_RADIUS[device.type]} accent={accent} selected={selected} floorOffset={floorOffset} />
      ) : null}
      {selected ? <BounceMarker baseY={markerY} accent={accent} /> : null}
    </group>
  );
}

function FloorRing({
  radius,
  accent,
  selected,
  floorOffset,
}: {
  radius: number;
  accent: string;
  selected: boolean;
  floorOffset: number;
}) {
  const ringRef = useRef<THREE.Mesh>(null);
  useFrame(({ clock }) => {
    const mesh = ringRef.current;
    if (!mesh) return;
    const pulse = selected ? 1 + Math.sin(clock.getElapsedTime() * 3.2) * 0.06 : 1;
    mesh.scale.setScalar(pulse);
  });
  return (
    <mesh ref={ringRef} position={[0, floorOffset + 0.014, 0]} rotation={[-Math.PI / 2, 0, 0]} renderOrder={5}>
      <ringGeometry args={[radius - 0.05, radius, 48]} />
      <meshBasicMaterial
        color={accent}
        transparent
        opacity={selected ? 0.95 : 0.4}
        side={THREE.DoubleSide}
        depthWrite={false}
        depthTest={false}
        toneMapped={false}
      />
    </mesh>
  );
}

function BounceMarker({ baseY, accent }: { baseY: number; accent: string }) {
  const markerRef = useRef<THREE.Mesh>(null);
  useFrame(({ clock }) => {
    const mesh = markerRef.current;
    if (!mesh) return;
    const t = clock.getElapsedTime();
    mesh.position.y = baseY + Math.sin(t * 3.4) * 0.09;
    mesh.rotation.y = t * 1.4;
  });
  return (
    <mesh ref={markerRef} position={[0, baseY, 0]}>
      <octahedronGeometry args={[0.13, 0]} />
      <meshBasicMaterial color={accent} toneMapped={false} />
    </mesh>
  );
}

function LightVisual({ device }: { device: SmartHomeLightDevice }) {
  const lightRef = useRef<THREE.PointLight>(null);
  const bulbMatRef = useRef<THREE.MeshStandardMaterial>(null);
  const haloMatRef = useRef<THREE.MeshBasicMaterial>(null);
  const targetColor = useMemo(() => new THREE.Color(colorTempToHex(device.colorTempK)), [device.colorTempK]);
  const currentColor = useRef<THREE.Color>(new THREE.Color(colorTempToHex(device.colorTempK)));
  const brightness = clamp(device.brightness, 0, 100) / 100;
  const targetIntensity = device.on ? 0.25 + brightness * 8 : 0;
  const targetEmissive = device.on ? 0.5 + brightness * 1.15 : 0;
  const targetHalo = device.on ? 0.02 + brightness * 0.1 : 0;

  useFrame((_, delta) => {
    const k = 1 - Math.exp(-Math.min(delta, 0.1) * 6);
    currentColor.current.lerp(targetColor, k);
    if (lightRef.current) {
      lightRef.current.color.copy(currentColor.current);
      lightRef.current.intensity = THREE.MathUtils.lerp(lightRef.current.intensity, targetIntensity, k);
    }
    if (bulbMatRef.current) {
      bulbMatRef.current.emissive.copy(currentColor.current);
      bulbMatRef.current.emissiveIntensity = THREE.MathUtils.lerp(
        bulbMatRef.current.emissiveIntensity,
        targetEmissive,
        k,
      );
    }
    if (haloMatRef.current) {
      haloMatRef.current.color.copy(currentColor.current);
      haloMatRef.current.opacity = THREE.MathUtils.lerp(haloMatRef.current.opacity, targetHalo, k);
    }
  });

  return (
    <group>
      <mesh position={[0, -0.02, 0]}>
        <cylinderGeometry args={[0.12, 0.15, 0.055, 20]} />
        <meshStandardMaterial color="#d8d4cc" roughness={0.65} metalness={0.1} />
      </mesh>
      <mesh position={[0, -0.11, 0]}>
        <cylinderGeometry args={[0.018, 0.018, 0.16, 8]} />
        <meshStandardMaterial color="#8c8880" roughness={0.6} metalness={0.3} />
      </mesh>
      <mesh position={[0, -0.25, 0]}>
        <sphereGeometry args={[0.15, 20, 14]} />
        <meshStandardMaterial
          ref={bulbMatRef}
          color="#b8b5ad"
          emissive="#000000"
          emissiveIntensity={0}
          roughness={0.45}
          metalness={0}
        />
      </mesh>
      <mesh position={[0, -0.25, 0]}>
        <sphereGeometry args={[0.4, 20, 14]} />
        <meshBasicMaterial
          ref={haloMatRef}
          color="#000000"
          transparent
          opacity={0}
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </mesh>
      <pointLight ref={lightRef} position={[0, -0.3, 0]} color="#ffffff" intensity={0} distance={9} decay={2} />
    </group>
  );
}

function PlugVisual({ device }: { device: SmartHomePlugDevice }) {
  const ledMatRef = useRef<THREE.MeshStandardMaterial>(null);
  const glowMatRef = useRef<THREE.MeshBasicMaterial>(null);

  useFrame((_, delta) => {
    const k = 1 - Math.exp(-Math.min(delta, 0.1) * 8);
    if (ledMatRef.current) {
      ledMatRef.current.emissiveIntensity = THREE.MathUtils.lerp(ledMatRef.current.emissiveIntensity, device.on ? 2.4 : 0, k);
    }
    if (glowMatRef.current) {
      glowMatRef.current.opacity = THREE.MathUtils.lerp(glowMatRef.current.opacity, device.on ? 0.45 : 0, k);
    }
  });

  return (
    <group>
      <RoundedBox args={[0.3, 0.36, 0.09]} radius={0.035} smoothness={3}>
        <meshStandardMaterial color="#e7e4dd" roughness={0.5} metalness={0.08} />
      </RoundedBox>
      <mesh position={[0, 0.035, 0.048]}>
        <boxGeometry args={[0.1, 0.05, 0.01]} />
        <meshStandardMaterial color="#4c4a46" roughness={0.7} />
      </mesh>
      <mesh position={[0, -0.06, 0.048]}>
        <boxGeometry args={[0.1, 0.05, 0.01]} />
        <meshStandardMaterial color="#4c4a46" roughness={0.7} />
      </mesh>
      <mesh position={[0.09, 0.12, 0.05]}>
        <sphereGeometry args={[0.026, 12, 12]} />
        <meshStandardMaterial ref={ledMatRef} color="#7fe0b0" emissive="#34d399" emissiveIntensity={0} roughness={0.35} />
      </mesh>
      <mesh position={[0.09, 0.12, 0.058]}>
        <sphereGeometry args={[0.075, 12, 12]} />
        <meshBasicMaterial
          ref={glowMatRef}
          color="#34d399"
          transparent
          opacity={0}
          depthWrite={false}
          blending={THREE.AdditiveBlending}
        />
      </mesh>
    </group>
  );
}

function AcVisual({ device, portalRef }: { device: SmartHomeAcDevice; portalRef: RefObject<HTMLElement> }) {
  const bodyMatRef = useRef<THREE.MeshStandardMaterial>(null);
  const modeColor = AC_MODE_COLOR[device.mode];
  const modeLabel = AC_MODE_LABEL[device.mode];

  useFrame((_, delta) => {
    const mat = bodyMatRef.current;
    if (!mat) return;
    const k = 1 - Math.exp(-Math.min(delta, 0.1) * 6);
    mat.emissiveIntensity = THREE.MathUtils.lerp(mat.emissiveIntensity, device.on ? 0.42 : 0, k);
  });

  return (
    <group>
      <RoundedBox args={[1.0, 0.3, 0.2]} radius={0.06} smoothness={3}>
        <meshStandardMaterial
          ref={bodyMatRef}
          color="#f0eee9"
          emissive={modeColor}
          emissiveIntensity={0}
          roughness={0.45}
          metalness={0.05}
        />
      </RoundedBox>
      <mesh position={[0, -0.105, 0.096]}>
        <boxGeometry args={[0.82, 0.04, 0.03]} />
        <meshStandardMaterial color="#8e9196" roughness={0.6} />
      </mesh>
      <mesh position={[0, 0.02, 0.102]}>
        <boxGeometry args={[0.25, 0.07, 0.012]} />
        <meshStandardMaterial color="#1f262d" emissive={modeColor} emissiveIntensity={device.on ? 1.2 : 0} roughness={0.3} />
      </mesh>
      {device.on ? (
        <Html portal={portalRef} position={[0, 0.34, 0]} center pointerEvents="none" zIndexRange={[6, 0]}>
          <div className="pointer-events-none flex select-none items-center gap-1 whitespace-nowrap rounded-full border border-[var(--hairline)] bg-[color-mix(in_srgb,var(--surface-1)_90%,transparent)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-1)] shadow-sm">
            <span className="inline-block h-1.5 w-1.5 rounded-full" style={{ backgroundColor: modeColor }} />
            {Math.round(device.targetTemp)}℃ · {modeLabel}
          </div>
        </Html>
      ) : null}
    </group>
  );
}

function curtainScaleAt(position: number): { open: number; scaleX: number } {
  const open = clamp(position, 0, 100) / 100;
  const scaleX = THREE.MathUtils.lerp(1, CURTAIN_OPEN_SCALE, open);
  return { open, scaleX };
}

function curtainCenterX(side: -1 | 1, scaleX: number): number {
  return side * (CURTAIN_ANCHOR_X - (CURTAIN_PANEL_WIDTH * scaleX) / 2);
}

function CurtainVisual({ device }: { device: SmartHomeCurtainDevice }) {
  const leftRef = useRef<THREE.Group>(null);
  const rightRef = useRef<THREE.Group>(null);
  const initialRef = useRef<{ open: number; scaleX: number } | null>(null);
  if (!initialRef.current) initialRef.current = curtainScaleAt(device.position);
  const initial = initialRef.current;
  const openRef = useRef(initial.open);
  const targetOpen = clamp(device.position, 0, 100) / 100;

  useFrame((_, delta) => {
    const k = 1 - Math.exp(-Math.min(delta, 0.1) * 8);
    openRef.current = THREE.MathUtils.lerp(openRef.current, targetOpen, k);
    const scaleX = THREE.MathUtils.lerp(1, CURTAIN_OPEN_SCALE, openRef.current);
    if (leftRef.current) {
      leftRef.current.scale.x = scaleX;
      leftRef.current.position.x = curtainCenterX(-1, scaleX);
    }
    if (rightRef.current) {
      rightRef.current.scale.x = scaleX;
      rightRef.current.position.x = curtainCenterX(1, scaleX);
    }
  });

  const renderPanel = (side: -1 | 1, color: string) => (
    <group
      ref={side === -1 ? leftRef : rightRef}
      position={[curtainCenterX(side, initial.scaleX), 0, 0.07]}
      scale={[initial.scaleX, 1, 1]}
    >
      <mesh position={[0, -0.02, 0]}>
        <boxGeometry args={[CURTAIN_PANEL_WIDTH, CURTAIN_PANEL_HEIGHT, 0.035]} />
        <meshStandardMaterial color={color} roughness={0.92} />
      </mesh>
      <mesh position={[-0.16, -0.02, 0.02]}>
        <boxGeometry args={[0.02, CURTAIN_PANEL_HEIGHT * 0.96, 0.01]} />
        <meshStandardMaterial color="#63768f" roughness={0.9} />
      </mesh>
      <mesh position={[0.16, -0.02, 0.02]}>
        <boxGeometry args={[0.02, CURTAIN_PANEL_HEIGHT * 0.96, 0.01]} />
        <meshStandardMaterial color="#63768f" roughness={0.9} />
      </mesh>
    </group>
  );

  return (
    <group>
      <mesh position={[0, -0.04, 0]}>
        <boxGeometry args={[1.5, 1.58, 0.07]} />
        <meshStandardMaterial color="#d9d5ce" roughness={0.7} />
      </mesh>
      <mesh position={[0, -0.04, 0.04]}>
        <boxGeometry args={[1.3, 1.38, 0.02]} />
        <meshStandardMaterial color="#9fc2dd" emissive="#6f9cc0" emissiveIntensity={0.18} roughness={0.15} metalness={0.15} />
      </mesh>
      <mesh position={[0, -0.04, 0.052]}>
        <boxGeometry args={[0.04, 1.38, 0.02]} />
        <meshStandardMaterial color="#e6e3dd" roughness={0.6} />
      </mesh>
      <mesh position={[0, -0.04, 0.052]}>
        <boxGeometry args={[1.3, 0.04, 0.02]} />
        <meshStandardMaterial color="#e6e3dd" roughness={0.6} />
      </mesh>
      <mesh position={[0, 0.82, 0.12]} rotation={[0, 0, Math.PI / 2]}>
        <cylinderGeometry args={[0.025, 0.025, 1.72, 10]} />
        <meshStandardMaterial color="#8a8378" roughness={0.5} metalness={0.35} />
      </mesh>
      {renderPanel(-1, "#7b8fa8")}
      {renderPanel(1, "#8ea2bb")}
    </group>
  );
}

