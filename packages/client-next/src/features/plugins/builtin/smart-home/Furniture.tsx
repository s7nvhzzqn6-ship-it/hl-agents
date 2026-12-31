import { useMemo } from "react";
import type { SmartHomeFurniture, SmartHomeLayout, SmartHomeRoom } from "@hl/contracts";
import { FLOOR_Y, furnitureRotation } from "./helpers.ts";

/** 家具低多边形配色（两种主题共用，靠场景光照区分明暗）。 */
const FURN = {
  wood: "#b08a63",
  woodDark: "#8a6a4b",
  woodLight: "#c9a57c",
  fabric: "#7f8ea3",
  fabricDark: "#66758a",
  fabricLight: "#98a6ba",
  cream: "#e4ded3",
  counterTop: "#9b958b",
  metal: "#c2c7ce",
  dark: "#3a3b40",
  screen: "#1c1f26",
  tvStand: "#6f6357",
  porcelain: "#f1f0ec",
  mattress: "#f3f0e9",
  blanket: "#7d95b5",
  pillow: "#faf8f3",
  basin: "#8792a0",
  rug: "#bf9b8f",
  rugInner: "#d9c3b8",
} as const;

/* ------------------------------ 家具 ------------------------------ */

function Block({
  size,
  at,
  color,
  roughness = 0.86,
  metalness = 0,
  emissive,
  emissiveIntensity = 0,
}: {
  size: [number, number, number];
  at: [number, number, number];
  color: string;
  roughness?: number;
  metalness?: number;
  emissive?: string;
  emissiveIntensity?: number;
}) {
  return (
    <mesh position={at}>
      <boxGeometry args={size} />
      <meshStandardMaterial
        color={color}
        roughness={roughness}
        metalness={metalness}
        emissive={emissive ?? "#000000"}
        emissiveIntensity={emissiveIntensity}
      />
    </mesh>
  );
}

export function FurnitureLayer({ layout }: { layout: SmartHomeLayout }) {
  const items = useMemo(() => {
    const list: Array<{ key: string; room: SmartHomeRoom; furniture: SmartHomeFurniture }> = [];
    for (const room of layout.rooms) {
      (room.furniture ?? []).forEach((furniture, index) => {
        list.push({ key: `${room.id}-${index}`, room, furniture });
      });
    }
    return list;
  }, [layout]);

  return (
    <group>
      {items.map(({ key, room, furniture }) => (
        <group
          key={key}
          position={[room.x + furniture.x, FLOOR_Y, room.z + furniture.z]}
          rotation={[0, furnitureRotation(furniture.rotation), 0]}
        >
          <FurniturePiece furniture={furniture} />
        </group>
      ))}
    </group>
  );
}

function FurniturePiece({ furniture: f }: { furniture: SmartHomeFurniture }) {
  const w = Math.max(f.width, 0.08);
  const d = Math.max(f.depth, 0.08);
  const h = f.height;

  switch (f.kind) {
    case "sofa": {
      const sh = Math.max(h ?? 0.85, 0.4);
      return (
        <group>
          <Block size={[w, sh * 0.45, d]} at={[0, sh * 0.225, 0]} color={FURN.fabric} />
          <Block size={[w, sh * 0.55, d * 0.22]} at={[0, sh * 0.725, -d * 0.39]} color={FURN.fabricDark} />
          <Block size={[w * 0.12, sh * 0.64, d]} at={[-w * 0.44, sh * 0.32, 0]} color={FURN.fabricDark} />
          <Block size={[w * 0.12, sh * 0.64, d]} at={[w * 0.44, sh * 0.32, 0]} color={FURN.fabricDark} />
          <Block size={[w * 0.35, 0.07, d * 0.62]} at={[-w * 0.19, sh * 0.45 + 0.035, d * 0.1]} color={FURN.fabricLight} />
          <Block size={[w * 0.35, 0.07, d * 0.62]} at={[w * 0.19, sh * 0.45 + 0.035, d * 0.1]} color={FURN.fabricLight} />
        </group>
      );
    }
    case "table": {
      const th = Math.max(h ?? 0.75, 0.25);
      const legHeight = Math.max(th - 0.06, 0.05);
      const lx = Math.max(w / 2 - 0.1, 0.05);
      const lz = Math.max(d / 2 - 0.1, 0.05);
      const legs: Array<[number, number]> = [
        [-lx, -lz],
        [lx, -lz],
        [-lx, lz],
        [lx, lz],
      ];
      return (
        <group>
          <Block size={[w, 0.06, d]} at={[0, th - 0.03, 0]} color={FURN.wood} />
          {legs.map(([x, z], index) => (
            <Block key={index} size={[0.07, legHeight, 0.07]} at={[x, legHeight / 2, z]} color={FURN.woodDark} />
          ))}
        </group>
      );
    }
    case "bed": {
      const headHeight = Math.max(h ?? 0.95, 0.55);
      return (
        <group>
          <Block size={[w, 0.24, d]} at={[0, 0.12, 0]} color={FURN.woodDark} />
          <Block size={[w * 0.94, 0.2, d * 0.94]} at={[0, 0.34, 0]} color={FURN.mattress} />
          <Block size={[w * 0.95, 0.07, d * 0.54]} at={[0, 0.47, d * 0.19]} color={FURN.blanket} />
          <Block size={[w * 0.5, 0.11, d * 0.15]} at={[0, 0.49, -d * 0.33]} color={FURN.pillow} />
          <Block size={[w, headHeight, 0.08]} at={[0, headHeight / 2, -d / 2 + 0.04]} color={FURN.woodDark} />
        </group>
      );
    }
    case "desk": {
      const deskHeight = Math.max(h ?? 0.75, 0.3);
      const sideHeight = Math.max(deskHeight - 0.05, 0.1);
      return (
        <group>
          <Block size={[w, 0.05, d]} at={[0, deskHeight - 0.025, 0]} color={FURN.wood} />
          <Block size={[0.055, sideHeight, d * 0.9]} at={[-w / 2 + 0.04, sideHeight / 2, 0]} color={FURN.woodDark} />
          <Block size={[0.055, sideHeight, d * 0.9]} at={[w / 2 - 0.04, sideHeight / 2, 0]} color={FURN.woodDark} />
          <Block size={[w * 0.86, deskHeight * 0.32, 0.03]} at={[0, deskHeight * 0.66, -d / 2 + 0.06]} color={FURN.woodDark} />
        </group>
      );
    }
    case "counter": {
      const counterHeight = Math.max(h ?? 0.9, 0.3);
      return (
        <group>
          <Block size={[w, counterHeight - 0.05, d]} at={[0, (counterHeight - 0.05) / 2, 0]} color={FURN.cream} />
          <Block size={[w + 0.04, 0.05, d + 0.04]} at={[0, counterHeight - 0.025, 0]} color={FURN.counterTop} />
          <Block size={[w * 0.9, 0.025, 0.02]} at={[0, counterHeight * 0.52, d / 2 + 0.005]} color={FURN.woodDark} />
        </group>
      );
    }
    case "fridge": {
      const fridgeHeight = Math.max(h ?? 1.8, 0.8);
      return (
        <group>
          <Block
            size={[w, fridgeHeight, d]}
            at={[0, fridgeHeight / 2, 0]}
            color={FURN.metal}
            roughness={0.45}
            metalness={0.35}
          />
          <Block size={[w * 0.98, 0.025, 0.014]} at={[0, fridgeHeight * 0.66, d / 2 + 0.007]} color={FURN.dark} />
          <Block size={[0.035, fridgeHeight * 0.24, 0.03]} at={[w / 2 - 0.07, fridgeHeight * 0.5, d / 2 + 0.025]} color={FURN.dark} />
          <Block size={[0.035, fridgeHeight * 0.16, 0.03]} at={[w / 2 - 0.07, fridgeHeight * 0.82, d / 2 + 0.025]} color={FURN.dark} />
        </group>
      );
    }
    case "toilet": {
      const toiletHeight = Math.max(h ?? 0.75, 0.4);
      const r = Math.min(w * 0.36, d * 0.3);
      return (
        <group>
          <Block
            size={[w, toiletHeight * 0.55, d * 0.26]}
            at={[0, toiletHeight * 0.275, -d / 2 + d * 0.13]}
            color={FURN.porcelain}
            roughness={0.35}
          />
          <mesh position={[0, toiletHeight * 0.24, d * 0.1]}>
            <cylinderGeometry args={[r * 0.92, r * 0.72, toiletHeight * 0.48, 16]} />
            <meshStandardMaterial color={FURN.porcelain} roughness={0.35} />
          </mesh>
          <mesh position={[0, toiletHeight * 0.5, d * 0.1]}>
            <cylinderGeometry args={[r, r, 0.05, 16]} />
            <meshStandardMaterial color={FURN.porcelain} roughness={0.3} />
          </mesh>
        </group>
      );
    }
    case "sink": {
      const sinkHeight = Math.max(h ?? 0.85, 0.4);
      return (
        <group>
          <Block size={[w, sinkHeight - 0.08, d]} at={[0, (sinkHeight - 0.08) / 2, 0]} color={FURN.cream} />
          <Block size={[w, 0.06, d]} at={[0, sinkHeight - 0.03, 0]} color={FURN.counterTop} />
          <Block
            size={[w * 0.56, 0.03, d * 0.56]}
            at={[0, sinkHeight + 0.005, d * 0.06]}
            color={FURN.basin}
            roughness={0.3}
            metalness={0.2}
          />
          <Block
            size={[0.04, 0.2, 0.04]}
            at={[0, sinkHeight + 0.1, -d * 0.32]}
            color={FURN.metal}
            roughness={0.3}
            metalness={0.5}
          />
          <Block
            size={[0.04, 0.04, 0.16]}
            at={[0, sinkHeight + 0.19, -d * 0.32 + 0.06]}
            color={FURN.metal}
            roughness={0.3}
            metalness={0.5}
          />
        </group>
      );
    }
    case "wardrobe": {
      const wardrobeHeight = Math.max(h ?? 2.0, 0.8);
      return (
        <group>
          <Block size={[w, wardrobeHeight, d]} at={[0, wardrobeHeight / 2, 0]} color={FURN.wood} />
          <Block
            size={[w * 0.47, wardrobeHeight * 0.94, 0.03]}
            at={[-w * 0.245, wardrobeHeight / 2, d / 2 + 0.015]}
            color={FURN.woodLight}
          />
          <Block
            size={[w * 0.47, wardrobeHeight * 0.94, 0.03]}
            at={[w * 0.245, wardrobeHeight / 2, d / 2 + 0.015]}
            color={FURN.woodLight}
          />
          <Block size={[0.03, wardrobeHeight * 0.14, 0.03]} at={[-0.045, wardrobeHeight * 0.5, d / 2 + 0.045]} color={FURN.dark} />
          <Block size={[0.03, wardrobeHeight * 0.14, 0.03]} at={[0.045, wardrobeHeight * 0.5, d / 2 + 0.045]} color={FURN.dark} />
        </group>
      );
    }
    case "tv": {
      const tvHeight = Math.max(h ?? 1.15, 0.5);
      const standHeight = 0.05;
      const neckHeight = tvHeight * 0.18;
      const screenHeight = Math.max(tvHeight - standHeight - neckHeight, 0.25);
      const screenCenterY = standHeight + neckHeight + screenHeight / 2;
      return (
        <group>
          <Block size={[w * 0.5, standHeight, d * 0.5]} at={[0, standHeight / 2, 0]} color={FURN.tvStand} />
          <Block size={[0.09, neckHeight, 0.07]} at={[0, standHeight + neckHeight / 2, 0]} color={FURN.dark} />
          <Block
            size={[w, screenHeight, 0.06]}
            at={[0, screenCenterY, 0]}
            color={FURN.screen}
            roughness={0.35}
            metalness={0.2}
          />
          <mesh position={[0, screenCenterY, 0.033]}>
            <boxGeometry args={[w * 0.93, screenHeight * 0.86, 0.01]} />
            <meshStandardMaterial color="#2b3648" emissive="#3b4d6b" emissiveIntensity={0.45} roughness={0.25} />
          </mesh>
        </group>
      );
    }
    case "rug": {
      return (
        <group>
          <mesh position={[0, 0.011, 0]}>
            <boxGeometry args={[w, 0.02, d]} />
            <meshStandardMaterial color={FURN.rug} roughness={0.98} />
          </mesh>
          <mesh position={[0, 0.013, 0]}>
            <boxGeometry args={[w * 0.82, 0.022, d * 0.78]} />
            <meshStandardMaterial color={FURN.rugInner} roughness={0.98} />
          </mesh>
        </group>
      );
    }
    default:
      return null;
  }
}
