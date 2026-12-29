import { BOT_AVATAR_COLORS, type BotAvatarStyle } from "@hl/contracts";

/** 与旧端保持一致的默认身份顺序（引用契约色板常量，不在本文件写字面色值）。 */
const IDENTITIES = [
  { shape: "blob", ink: BOT_AVATAR_COLORS[7] },
  { shape: "hex", ink: BOT_AVATAR_COLORS[8] },
  { shape: "cloud", ink: BOT_AVATAR_COLORS[4] },
  { shape: "wedge", ink: BOT_AVATAR_COLORS[9] },
  { shape: "pebble", ink: BOT_AVATAR_COLORS[3] },
  { shape: "teardrop", ink: BOT_AVATAR_COLORS[1] },
  { shape: "squircle", ink: BOT_AVATAR_COLORS[5] },
  { shape: "tablet", ink: BOT_AVATAR_COLORS[2] },
] as const;

function hashSeed(value: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function identityOf(seed: string): (typeof IDENTITIES)[number] {
  if (seed === "main") return IDENTITIES[0];
  return IDENTITIES[hashSeed(seed) % IDENTITIES.length]!;
}

/** 未显式设置头像时的默认身份，与旧端保持一致的哈希规则。 */
export function defaultAvatar(seed: string): BotAvatarStyle {
  const identity = identityOf(seed);
  return {
    shape: identity.shape as BotAvatarStyle["shape"],
    color: identity.ink as BotAvatarStyle["color"],
  };
}
