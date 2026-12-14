import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { CDNMedia } from "./types.ts";

/** aes_key 有两种形态：base64(16 原始字节) 或 base64(32 位 hex 文本)。统一解成 16 字节 key。 */
export function decodeAesKey(media: CDNMedia, imageHexKey?: string): Buffer | null {
  if (imageHexKey && /^[0-9a-fA-F]{32}$/.test(imageHexKey)) {
    return Buffer.from(imageHexKey, "hex");
  }
  const raw = media.aes_key;
  if (!raw) return null;
  let decoded: Buffer;
  try {
    decoded = Buffer.from(raw, "base64");
  } catch {
    return null;
  }
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString("ascii"))) {
    return Buffer.from(decoded.toString("ascii"), "hex");
  }
  return null;
}

/** 出站统一用 base64(hex 文本)，与腾讯官方实现一致。 */
export function encodeAesKey(key: Buffer): string {
  return Buffer.from(key.toString("hex"), "utf8").toString("base64");
}

export function newAesKey(): Buffer {
  return randomBytes(16);
}

export function encryptAesEcb(plaintext: Buffer, key: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-ecb", key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function decryptAesEcb(ciphertext: Buffer, key: Buffer): Buffer {
  const decipher = createDecipheriv("aes-128-ecb", key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** AES-128-ECB + PKCS7 的密文长度：ceil((n+1)/16)*16 */
export function cipherSize(rawSize: number): number {
  return Math.ceil((rawSize + 1) / 16) * 16;
}

export function md5Hex(data: Buffer): string {
  return createHash("md5").update(data).digest("hex");
}

/** X-WECHAT-UIN：随机 uint32 → 十进制字符串 → base64 */
export function randomWechatUin(): string {
  const value = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(value), "utf8").toString("base64");
}

export function newClientId(prefix = "hl-wechat"): string {
  return `${prefix}:${Date.now()}-${randomBytes(8).toString("hex")}`;
}

export function newFileKey(): string {
  return randomBytes(16).toString("hex");
}
