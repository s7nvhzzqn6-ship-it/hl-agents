/**
 * STUN/TURN ICE configuration helpers.
 *
 * TURN REST credentials follow coturn's `use-auth-secret` mechanism:
 *   username   = "<expiryUnix>:<userId>"
 *   credential = base64(HMAC-SHA1(staticAuthSecret, username))
 *
 * No network access is performed here; these are pure functions.
 */
import { createHmac } from "node:crypto";

export const DEFAULT_TURN_TTL_SECONDS = 600;
export const MAX_TURN_TTL_SECONDS = 86_400;

export type IceConfigErrorCode =
  | "invalid_secret"
  | "invalid_user_id"
  | "invalid_ttl"
  | "invalid_url"
  | "missing_turn_secret";

export class IceConfigError extends Error {
  readonly code: IceConfigErrorCode;

  constructor(code: IceConfigErrorCode, message: string) {
    super(message);
    this.name = "IceConfigError";
    this.code = code;
  }
}

export interface CreateTurnCredentialsInput {
  secret: string;
  userId: string;
  ttlSeconds?: number;
  /** Epoch milliseconds; defaults to Date.now(). */
  now?: number;
}

export interface TurnCredentials {
  username: string;
  credential: string;
  /** ISO-8601 timestamp of the credential expiry. */
  expiresAt: string;
}

export interface IceServerEntry {
  urls: string[];
  username?: string;
  credential?: string;
}

export interface BuildIceServersConfig {
  stunUrls: readonly string[];
  turnUrls: readonly string[];
  turnSecret?: string;
  userId: string;
  ttlSeconds?: number;
  /** Epoch milliseconds; defaults to Date.now(). */
  now?: number;
}

const STUN_URL_PATTERN = /^stuns?:\S+$/i;
const TURN_URL_PATTERN = /^turns?:\S+$/i;

function validateSecret(secret: unknown): string {
  if (typeof secret !== "string" || secret.trim().length === 0) {
    throw new IceConfigError("invalid_secret", "TURN secret must be a non-empty string");
  }
  return secret;
}

function hasForbiddenUserIdChar(userId: string): boolean {
  if (/[\s:]/.test(userId)) return true;
  for (let index = 0; index < userId.length; index += 1) {
    const code = userId.charCodeAt(index);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

function validateUserId(userId: unknown): string {
  if (
    typeof userId !== "string" ||
    userId.length === 0 ||
    userId.length > 128 ||
    hasForbiddenUserIdChar(userId)
  ) {
    throw new IceConfigError(
      "invalid_user_id",
      "userId must be 1-128 chars without whitespace, control characters or ':'",
    );
  }
  return userId;
}

function validateTtl(ttlSeconds: unknown): number {
  const ttl = ttlSeconds ?? DEFAULT_TURN_TTL_SECONDS;
  if (!Number.isInteger(ttl) || (ttl as number) <= 0 || (ttl as number) > MAX_TURN_TTL_SECONDS) {
    throw new IceConfigError(
      "invalid_ttl",
      `ttlSeconds must be an integer between 1 and ${MAX_TURN_TTL_SECONDS}`,
    );
  }
  return ttl as number;
}

function validateNow(now: unknown): number {
  const value = now ?? Date.now();
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new IceConfigError("invalid_ttl", "now must be a non-negative finite epoch ms value");
  }
  return value;
}

function validateUrlList(
  urls: unknown,
  pattern: RegExp,
  label: string,
): string[] {
  if (!Array.isArray(urls)) {
    throw new IceConfigError("invalid_url", `${label} must be an array of URLs`);
  }
  const out: string[] = [];
  for (const url of urls) {
    if (typeof url !== "string" || !pattern.test(url) || /\s/.test(url)) {
      throw new IceConfigError("invalid_url", `Invalid ${label} entry: ${String(url)}`);
    }
    if (!out.includes(url)) out.push(url);
  }
  return out;
}

/** Compute the coturn REST credential for a given username. */
export function computeTurnCredential(secret: string, username: string): string {
  return createHmac("sha1", secret).update(username).digest("base64");
}

export function createTurnCredentials(input: CreateTurnCredentialsInput): TurnCredentials {
  const secret = validateSecret(input.secret);
  const userId = validateUserId(input.userId);
  const ttlSeconds = validateTtl(input.ttlSeconds);
  const now = validateNow(input.now);
  const expiresAtUnix = Math.floor(now / 1000) + ttlSeconds;
  const username = `${expiresAtUnix}:${userId}`;
  const credential = computeTurnCredential(secret, username);
  return {
    username,
    credential,
    expiresAt: new Date(expiresAtUnix * 1000).toISOString(),
  };
}

export function buildIceServers(config: BuildIceServersConfig): IceServerEntry[] {
  const stunUrls = validateUrlList(config.stunUrls, STUN_URL_PATTERN, "STUN URL");
  const turnUrls = validateUrlList(config.turnUrls, TURN_URL_PATTERN, "TURN URL");
  const servers: IceServerEntry[] = [];
  if (stunUrls.length > 0) {
    servers.push({ urls: stunUrls });
  }
  if (turnUrls.length > 0) {
    let secret: string;
    if (config.turnSecret === undefined) {
      throw new IceConfigError(
        "missing_turn_secret",
        "TURN URLs are configured but turnSecret is missing",
      );
    }
    try {
      secret = validateSecret(config.turnSecret);
    } catch {
      throw new IceConfigError(
        "missing_turn_secret",
        "TURN URLs are configured but turnSecret is empty",
      );
    }
    const userId = validateUserId(config.userId);
    const credentials = createTurnCredentials({
      secret,
      userId,
      ttlSeconds: config.ttlSeconds,
      now: config.now,
    });
    servers.push({
      urls: turnUrls,
      username: credentials.username,
      credential: credentials.credential,
    });
  }
  return servers;
}
