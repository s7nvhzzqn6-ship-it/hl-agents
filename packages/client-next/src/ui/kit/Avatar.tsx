import type { HTMLAttributes } from "react";
import { cn } from "./utils.ts";

const PALETTES = [
  "from-sky-500 to-indigo-500",
  "from-amber-500 to-orange-600",
  "from-emerald-500 to-teal-600",
  "from-violet-500 to-purple-600",
  "from-rose-500 to-pink-600",
  "from-cyan-500 to-blue-600",
];

function paletteFor(seed: string): string {
  let hash = 0;
  for (let i = 0; i < seed.length; i += 1) hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  return PALETTES[hash % PALETTES.length]!;
}

function initials(name: string): string {
  const clean = name.trim();
  if (!clean) return "?";
  const first = [...clean][0] ?? "?";
  return first.toUpperCase();
}

export interface AvatarProps extends HTMLAttributes<HTMLSpanElement> {
  name: string;
  seed?: string;
  src?: string;
  size?: number;
  square?: boolean;
}

export function Avatar({ name, seed, src, size = 32, square = false, className, ...props }: AvatarProps) {
  return (
    <span
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center overflow-hidden bg-gradient-to-br text-[11px] font-semibold text-white",
        square ? "rounded-xl" : "rounded-full",
        paletteFor(seed ?? name),
        className,
      )}
      style={{ width: size, height: size, fontSize: Math.max(9, Math.floor(size * 0.42)) }}
      aria-label={name}
      {...props}
    >
      {src ? <img src={src} alt={name} className="h-full w-full object-cover" loading="lazy" /> : initials(name)}
    </span>
  );
}
