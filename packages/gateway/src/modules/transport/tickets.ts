/**
 * Ed25519 short-lived transport tickets for P2P sessions.
 *
 * Token format (JWS-like, base64url without padding):
 *   hl1.<base64url(header)>.<base64url(payload)>.<base64url(signature)>
 * The `hl1.` prefix is optional on verification so compact 3-part tokens also work.
 *
 * All timestamps in claims (`iat`, `exp`) are Unix seconds; all `now` arguments
 * to the public API are epoch milliseconds (same convention as Date.now()).
 */
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign as cryptoSign,
  verify as cryptoVerify,
} from "node:crypto";
import type { KeyObject } from "node:crypto";

export const TICKET_TOKEN_PREFIX = "hl1";
export const TICKET_ISSUER = "hl-gateway";
export const TICKET_AUDIENCE_PREFIX = "host:";
export const TICKET_ALG = "EdDSA";
export const TICKET_TYP = "hl-transport-ticket";
export const TICKET_VERSION = 1;
export const DEFAULT_TICKET_TTL_SECONDS = 600;
export const DEFAULT_TICKET_CLOCK_SKEW_SECONDS = 30;
export const MAX_TICKET_TOKEN_BYTES = 4096;

export const TICKET_ROLES = ["owner", "admin", "member", "viewer"] as const;
export type TicketRole = (typeof TICKET_ROLES)[number];

export type TransportTicketErrorCode =
  | "invalid_key"
  | "invalid_input"
  | "token_too_large";

export class TransportTicketError extends Error {
  readonly code: TransportTicketErrorCode;

  constructor(code: TransportTicketErrorCode, message: string) {
    super(message);
    this.name = "TransportTicketError";
    this.code = code;
  }
}

export interface TicketHeader {
  alg: typeof TICKET_ALG;
  typ: typeof TICKET_TYP;
  kid: string;
}

export interface TransportTicketClaims {
  v: typeof TICKET_VERSION;
  iss: string;
  /** `host:<hostId>` */
  aud: string;
  /** userId */
  sub: string;
  /** sessionId */
  sid: string;
  /** Alias of `sub` kept for the Host ticket spec. */
  userId: string;
  /** Alias of `sid` kept for the Host ticket spec. */
  sessionId: string;
  hostId: string;
  deviceId?: string;
  role: TicketRole;
  globalAdmin?: boolean;
  desktopControl: boolean;
  scopes: string[];
  /** Unix seconds. */
  iat: number;
  /** Unix seconds. */
  exp: number;
  jti: string;
}

export interface SignTicketInput {
  userId: string;
  hostId: string;
  sessionId: string;
  role: string;
  desktopControl: boolean;
  deviceId?: string;
  globalAdmin?: boolean;
  scopes?: readonly string[];
  ttlSeconds?: number;
  /** Epoch milliseconds. */
  now?: number;
  jti?: string;
}

export interface IssuedTicket {
  token: string;
  claims: TransportTicketClaims;
  header: TicketHeader;
}

export type TicketVerifyFailureReason =
  | "malformed_token"
  | "token_too_large"
  | "invalid_header"
  | "unsupported_algorithm"
  | "unknown_key"
  | "invalid_signature"
  | "invalid_payload"
  | "missing_claim"
  | "invalid_claim"
  | "issuer_mismatch"
  | "audience_mismatch"
  | "host_mismatch"
  | "expired"
  | "not_yet_valid";

export interface TicketVerifyOptions {
  hostId: string;
  /** Epoch milliseconds. Defaults to Date.now(). */
  now?: number;
  /** Override public key (PEM, raw base64url or KeyObject), e.g. during key rotation. */
  publicKey?: KeyObject | string;
  /** Allowed clock skew in seconds; default 30. */
  clockSkewSeconds?: number;
}

export interface TicketVerifySuccess {
  ok: true;
  claims: TransportTicketClaims;
  header: TicketHeader;
}

export interface TicketVerifyFailure {
  ok: false;
  reason: TicketVerifyFailureReason;
  message: string;
}

export type TicketVerifyResult = TicketVerifySuccess | TicketVerifyFailure;

export interface Ed25519KeyPair {
  kid: string;
  publicKey: KeyObject;
  privateKey: KeyObject;
}

export interface Ed25519KeyPairPem {
  kid: string;
  publicKey: string;
  privateKey: string;
}

export interface Ed25519KeyPairRaw {
  kid: string;
  /** base64url raw 32-byte public key. */
  publicKey: string;
  /** base64url raw 32-byte private key seed. */
  privateKey: string;
}

export interface TransportTicketServiceOptions {
  privateKey: KeyObject | string;
  publicKey?: KeyObject | string;
  kid?: string;
}

// Ed25519 SPKI DER prefix (302a300506032b6570032100) followed by the 32-byte raw key.
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function isKeyObject(value: unknown): value is KeyObject {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as KeyObject).type === "string" &&
    typeof (value as KeyObject).export === "function"
  );
}

function assertEd25519(key: KeyObject, expectedType: "public" | "private"): void {
  if (key.type !== expectedType) {
    throw new TransportTicketError(
      "invalid_key",
      `Expected an Ed25519 ${expectedType} key, got ${key.type}`,
    );
  }
  if (key.asymmetricKeyType !== "ed25519") {
    throw new TransportTicketError(
      "invalid_key",
      `Expected an Ed25519 key, got ${key.asymmetricKeyType ?? "unknown"}`,
    );
  }
}

function normalizeKid(kid: string | undefined): string {
  const value = kid ?? "k1";
  if (typeof value !== "string" || !/^[A-Za-z0-9_.-]{1,32}$/.test(value)) {
    throw new TransportTicketError("invalid_input", "kid must be 1-32 chars of [A-Za-z0-9_.-]");
  }
  return value;
}

export function createKeyPair(kid = "k1"): Ed25519KeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { kid: normalizeKid(kid), publicKey, privateKey };
}

export function exportPublicKeyPem(key: KeyObject): string {
  const publicKey = key.type === "public" ? key : createPublicKey(key);
  assertEd25519(publicKey, "public");
  return publicKey.export({ type: "spki", format: "pem" });
}

export function exportPrivateKeyPem(key: KeyObject): string {
  assertEd25519(key, "private");
  return key.export({ type: "pkcs8", format: "pem" });
}

export function exportPublicKeyRaw(key: KeyObject): string {
  const publicKey = key.type === "public" ? key : createPublicKey(key);
  assertEd25519(publicKey, "public");
  const der = publicKey.export({ type: "spki", format: "der" });
  const buffer = Buffer.isBuffer(der) ? der : Buffer.from(der);
  const raw = buffer.subarray(buffer.length - 32);
  if (raw.length !== 32) {
    throw new TransportTicketError("invalid_key", "Unexpected Ed25519 public key encoding");
  }
  return raw.toString("base64url");
}

export function exportPrivateKeyRaw(key: KeyObject): string {
  assertEd25519(key, "private");
  const jwk = key.export({ format: "jwk" }) as { d?: unknown };
  if (typeof jwk.d !== "string" || !jwk.d) {
    throw new TransportTicketError("invalid_key", "Ed25519 private key has no raw seed");
  }
  return jwk.d;
}

export function exportKeyPairPem(pair: Ed25519KeyPair): Ed25519KeyPairPem {
  return {
    kid: pair.kid,
    publicKey: exportPublicKeyPem(pair.publicKey),
    privateKey: exportPrivateKeyPem(pair.privateKey),
  };
}

export function exportKeyPairRaw(pair: Ed25519KeyPair): Ed25519KeyPairRaw {
  return {
    kid: pair.kid,
    publicKey: exportPublicKeyRaw(pair.publicKey),
    privateKey: exportPrivateKeyRaw(pair.privateKey),
  };
}

export function importPublicKey(input: KeyObject | string): KeyObject {
  if (isKeyObject(input)) {
    assertEd25519(input, "public");
    return input;
  }
  if (typeof input !== "string" || !input.trim()) {
    throw new TransportTicketError("invalid_key", "Public key must be a PEM/raw string or KeyObject");
  }
  const trimmed = input.trim();
  let key: KeyObject;
  try {
    if (trimmed.startsWith("-----BEGIN")) {
      key = createPublicKey(trimmed);
    } else if (/^[A-Za-z0-9_-]{43}$/.test(trimmed)) {
      const raw = Buffer.from(trimmed, "base64url");
      if (raw.length !== 32) {
        throw new Error("raw key length mismatch");
      }
      key = createPublicKey({
        key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
        format: "der",
        type: "spki",
      });
    } else {
      throw new Error("unrecognized public key format");
    }
  } catch (error) {
    throw new TransportTicketError(
      "invalid_key",
      `Invalid Ed25519 public key: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  assertEd25519(key, "public");
  return key;
}

export function importPrivateKey(input: KeyObject | string): KeyObject {
  if (isKeyObject(input)) {
    assertEd25519(input, "private");
    return input;
  }
  if (typeof input !== "string" || !input.trim()) {
    throw new TransportTicketError("invalid_key", "Private key must be a PEM string or KeyObject");
  }
  let key: KeyObject;
  try {
    key = createPrivateKey(input.trim());
  } catch (error) {
    throw new TransportTicketError(
      "invalid_key",
      `Invalid Ed25519 private key: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  assertEd25519(key, "private");
  return key;
}

export function importKeyPairPem(pem: Ed25519KeyPairPem): Ed25519KeyPair {
  const publicKey = importPublicKey(pem.publicKey);
  const privateKey = importPrivateKey(pem.privateKey);
  return { kid: normalizeKid(pem.kid), publicKey, privateKey };
}

export function importKeyPairRaw(raw: Ed25519KeyPairRaw): Ed25519KeyPair {
  const seed = raw.privateKey;
  const pub = raw.publicKey;
  if (!/^[A-Za-z0-9_-]{43}$/.test(seed) || !/^[A-Za-z0-9_-]{43}$/.test(pub)) {
    throw new TransportTicketError("invalid_key", "Raw Ed25519 keys must be 32-byte base64url strings");
  }
  let privateKey: KeyObject;
  let publicKey: KeyObject;
  try {
    privateKey = createPrivateKey({
      key: { kty: "OKP", crv: "Ed25519", d: seed, x: pub },
      format: "jwk",
    });
    publicKey = createPublicKey(privateKey);
  } catch (error) {
    throw new TransportTicketError(
      "invalid_key",
      `Invalid raw Ed25519 key pair: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  assertEd25519(privateKey, "private");
  assertEd25519(publicKey, "public");
  return { kid: normalizeKid(raw.kid), publicKey, privateKey };
}

function encodeBase64Url(value: Buffer | string): string {
  return Buffer.from(value).toString("base64url");
}

function decodeBase64UrlStrict(part: string): Buffer | null {
  if (!part || !/^[A-Za-z0-9_-]+$/.test(part) || part.length % 4 === 1) return null;
  return Buffer.from(part, "base64url");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isTicketRole(value: unknown): value is TicketRole {
  return typeof value === "string" && (TICKET_ROLES as readonly string[]).includes(value);
}

function fail(reason: TicketVerifyFailureReason, message: string): TicketVerifyFailure {
  return { ok: false, reason, message };
}

function validateClaims(payload: Record<string, unknown>): TransportTicketClaims | TicketVerifyFailure {
  if (payload.v !== TICKET_VERSION) {
    return payload.v === undefined
      ? fail("missing_claim", "Missing claim: v")
      : fail("invalid_claim", "Unsupported ticket version");
  }
  for (const name of ["iss", "aud", "sub", "sid", "hostId", "role", "jti"] as const) {
    if (payload[name] === undefined) return fail("missing_claim", `Missing claim: ${name}`);
    if (!isNonEmptyString(payload[name])) {
      return fail("invalid_claim", `Invalid claim: ${name}`);
    }
  }
  if (payload.userId !== undefined) {
    if (!isNonEmptyString(payload.userId) || payload.userId !== payload.sub) {
      return fail("invalid_claim", "Claim userId must equal sub");
    }
  }
  if (payload.sessionId !== undefined) {
    if (!isNonEmptyString(payload.sessionId) || payload.sessionId !== payload.sid) {
      return fail("invalid_claim", "Claim sessionId must equal sid");
    }
  }
  if (!isTicketRole(payload.role)) {
    return fail("invalid_claim", "Invalid claim: role");
  }
  if (payload.deviceId !== undefined) {
    if (typeof payload.deviceId !== "string" || payload.deviceId.length > 64) {
      return fail("invalid_claim", "Invalid claim: deviceId");
    }
  }
  if (payload.globalAdmin !== undefined && typeof payload.globalAdmin !== "boolean") {
    return fail("invalid_claim", "Invalid claim: globalAdmin");
  }
  if (payload.desktopControl === undefined) {
    return fail("missing_claim", "Missing claim: desktopControl");
  }
  if (typeof payload.desktopControl !== "boolean") {
    return fail("invalid_claim", "Invalid claim: desktopControl");
  }
  if (payload.scopes === undefined) {
    return fail("missing_claim", "Missing claim: scopes");
  }
  if (
    !Array.isArray(payload.scopes) ||
    payload.scopes.length > 64 ||
    !payload.scopes.every((scope) => typeof scope === "string" && scope.length > 0 && scope.length <= 128)
  ) {
    return fail("invalid_claim", "Invalid claim: scopes");
  }
  if (payload.iat === undefined) return fail("missing_claim", "Missing claim: iat");
  if (payload.exp === undefined) return fail("missing_claim", "Missing claim: exp");
  if (
    typeof payload.iat !== "number" ||
    !Number.isFinite(payload.iat) ||
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp)
  ) {
    return fail("invalid_claim", "Invalid time claims");
  }
  if (payload.exp <= payload.iat) {
    return fail("invalid_claim", "exp must be greater than iat");
  }

  const claims: TransportTicketClaims = {
    v: TICKET_VERSION,
    iss: payload.iss as string,
    aud: payload.aud as string,
    sub: payload.sub as string,
    sid: payload.sid as string,
    userId: payload.sub as string,
    sessionId: payload.sid as string,
    hostId: payload.hostId as string,
    ...(typeof payload.deviceId === "string" ? { deviceId: payload.deviceId } : {}),
    role: payload.role as TicketRole,
    ...(typeof payload.globalAdmin === "boolean" ? { globalAdmin: payload.globalAdmin } : {}),
    desktopControl: payload.desktopControl as boolean,
    scopes: [...(payload.scopes as string[])],
    iat: payload.iat,
    exp: payload.exp,
    jti: payload.jti as string,
  };
  return claims;
}

function isVerifyFailure(value: unknown): value is TicketVerifyFailure {
  return isRecord(value) && value.ok === false;
}

export function decodeTicket(token: string): { header: TicketHeader; claims: TransportTicketClaims } | null {
  const parsed = splitToken(token);
  if (!parsed) return null;
  const headerBuffer = decodeBase64UrlStrict(parsed.headerPart);
  const payloadBuffer = decodeBase64UrlStrict(parsed.payloadPart);
  if (!headerBuffer || !payloadBuffer) return null;
  try {
    const header = JSON.parse(headerBuffer.toString("utf8")) as unknown;
    const payload = JSON.parse(payloadBuffer.toString("utf8")) as unknown;
    if (
      !isRecord(header) ||
      header.alg !== TICKET_ALG ||
      header.typ !== TICKET_TYP ||
      !isNonEmptyString(header.kid) ||
      !isRecord(payload)
    ) {
      return null;
    }
    const claims = validateClaims(payload);
    if (isVerifyFailure(claims)) return null;
    return { header: header as unknown as TicketHeader, claims };
  } catch {
    return null;
  }
}

function splitToken(token: unknown): { headerPart: string; payloadPart: string; signaturePart: string } | null {
  if (typeof token !== "string" || !token) return null;
  if (Buffer.byteLength(token, "utf8") > MAX_TICKET_TOKEN_BYTES) return null;
  const parts = token.split(".");
  let headerPart: string | undefined;
  let payloadPart: string | undefined;
  let signaturePart: string | undefined;
  if (parts.length === 4) {
    if (parts[0] !== TICKET_TOKEN_PREFIX) return null;
    headerPart = parts[1];
    payloadPart = parts[2];
    signaturePart = parts[3];
  } else if (parts.length === 3) {
    headerPart = parts[0];
    payloadPart = parts[1];
    signaturePart = parts[2];
  } else {
    return null;
  }
  if (!headerPart || !payloadPart || !signaturePart) return null;
  return { headerPart, payloadPart, signaturePart };
}

export class TransportTicketService {
  readonly kid: string;
  private readonly privateKey: KeyObject;
  private readonly publicKey: KeyObject;

  constructor(options: TransportTicketServiceOptions) {
    const privateKey = importPrivateKey(options.privateKey);
    const publicKey = options.publicKey !== undefined
      ? importPublicKey(options.publicKey)
      : createPublicKey(privateKey);
    assertEd25519(publicKey, "public");
    this.privateKey = privateKey;
    this.publicKey = publicKey;
    this.kid = normalizeKid(options.kid);
  }

  static createKeyPair(kid = "k1"): Ed25519KeyPair {
    return createKeyPair(kid);
  }

  static generate(kid = "k1"): TransportTicketService {
    const pair = createKeyPair(kid);
    return TransportTicketService.fromKeyPair(pair);
  }

  static fromKeyPair(pair: Ed25519KeyPair): TransportTicketService {
    return new TransportTicketService({
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      kid: pair.kid,
    });
  }

  static fromPem(pem: Ed25519KeyPairPem): TransportTicketService {
    return TransportTicketService.fromKeyPair(importKeyPairPem(pem));
  }

  static fromRaw(raw: Ed25519KeyPairRaw): TransportTicketService {
    return TransportTicketService.fromKeyPair(importKeyPairRaw(raw));
  }

  exportPublicKeyPem(): string {
    return exportPublicKeyPem(this.publicKey);
  }

  exportPrivateKeyPem(): string {
    return exportPrivateKeyPem(this.privateKey);
  }

  exportPublicKeyRaw(): string {
    return exportPublicKeyRaw(this.publicKey);
  }

  exportKeyPairRaw(): Ed25519KeyPairRaw {
    return {
      kid: this.kid,
      publicKey: exportPublicKeyRaw(this.publicKey),
      privateKey: exportPrivateKeyRaw(this.privateKey),
    };
  }

  private buildClaims(input: SignTicketInput): { claims: TransportTicketClaims; header: TicketHeader } {
    if (!isNonEmptyString(input.userId)) {
      throw new TransportTicketError("invalid_input", "userId is required");
    }
    if (!isNonEmptyString(input.hostId)) {
      throw new TransportTicketError("invalid_input", "hostId is required");
    }
    if (!isNonEmptyString(input.sessionId)) {
      throw new TransportTicketError("invalid_input", "sessionId is required");
    }
    if (!isTicketRole(input.role)) {
      throw new TransportTicketError(
        "invalid_input",
        `role must be one of ${TICKET_ROLES.join(", ")}`,
      );
    }
    if (typeof input.desktopControl !== "boolean") {
      throw new TransportTicketError("invalid_input", "desktopControl must be a boolean");
    }
    if (input.deviceId !== undefined) {
      if (typeof input.deviceId !== "string" || input.deviceId.length > 64) {
        throw new TransportTicketError("invalid_input", "deviceId must be a string of at most 64 chars");
      }
    }
    if (input.globalAdmin !== undefined && typeof input.globalAdmin !== "boolean") {
      throw new TransportTicketError("invalid_input", "globalAdmin must be a boolean");
    }
    const scopes = input.scopes === undefined ? [] : [...input.scopes];
    if (
      scopes.length > 64 ||
      !scopes.every((scope) => typeof scope === "string" && scope.length > 0 && scope.length <= 128)
    ) {
      throw new TransportTicketError("invalid_input", "scopes must be an array of short non-empty strings");
    }
    const ttlSeconds = input.ttlSeconds ?? DEFAULT_TICKET_TTL_SECONDS;
    if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > 86_400) {
      throw new TransportTicketError("invalid_input", "ttlSeconds must be an integer between 1 and 86400");
    }
    const now = input.now ?? Date.now();
    if (typeof now !== "number" || !Number.isFinite(now) || now < 0) {
      throw new TransportTicketError("invalid_input", "now must be a non-negative finite epoch ms value");
    }
    const iat = Math.floor(now / 1000);
    const exp = iat + ttlSeconds;
    const jti = input.jti ?? randomUUID();
    if (!isNonEmptyString(jti) || jti.length > 128) {
      throw new TransportTicketError("invalid_input", "jti must be a non-empty string of at most 128 chars");
    }
    const claims: TransportTicketClaims = {
      v: TICKET_VERSION,
      iss: TICKET_ISSUER,
      aud: `${TICKET_AUDIENCE_PREFIX}${input.hostId}`,
      sub: input.userId,
      sid: input.sessionId,
      userId: input.userId,
      sessionId: input.sessionId,
      hostId: input.hostId,
      ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
      role: input.role,
      globalAdmin: input.globalAdmin ?? false,
      desktopControl: input.desktopControl,
      scopes,
      iat,
      exp,
      jti,
    };
    const header: TicketHeader = { alg: TICKET_ALG, typ: TICKET_TYP, kid: this.kid };
    return { claims, header };
  }

  issue(input: SignTicketInput): IssuedTicket {
    const { claims, header } = this.buildClaims(input);
    const headerPart = encodeBase64Url(JSON.stringify(header));
    const payloadPart = encodeBase64Url(JSON.stringify(claims));
    const signingInput = `${headerPart}.${payloadPart}`;
    const signature = cryptoSign(null, Buffer.from(signingInput, "ascii"), this.privateKey);
    const token = `${TICKET_TOKEN_PREFIX}.${signingInput}.${encodeBase64Url(signature)}`;
    if (Buffer.byteLength(token, "utf8") > MAX_TICKET_TOKEN_BYTES) {
      throw new TransportTicketError("token_too_large", "Signed ticket exceeds 4 KiB");
    }
    return { token, claims, header };
  }

  sign(input: SignTicketInput): string {
    return this.issue(input).token;
  }

  verify(token: string, options: TicketVerifyOptions): TicketVerifyResult {
    if (typeof token === "string" && Buffer.byteLength(token, "utf8") > MAX_TICKET_TOKEN_BYTES) {
      return fail("token_too_large", "Ticket exceeds 4 KiB");
    }
    const parsed = splitToken(token);
    if (!parsed) return fail("malformed_token", "Ticket is not a compact header.payload.signature token");

    const headerBuffer = decodeBase64UrlStrict(parsed.headerPart);
    const payloadBuffer = decodeBase64UrlStrict(parsed.payloadPart);
    const signatureBuffer = decodeBase64UrlStrict(parsed.signaturePart);
    if (!headerBuffer || !payloadBuffer || !signatureBuffer) {
      return fail("malformed_token", "Ticket contains invalid base64url segments");
    }

    let rawHeader: unknown;
    let rawPayload: unknown;
    try {
      rawHeader = JSON.parse(headerBuffer.toString("utf8"));
    } catch {
      return fail("invalid_header", "Ticket header is not valid JSON");
    }
    if (!isRecord(rawHeader)) return fail("invalid_header", "Ticket header must be an object");
    if (rawHeader.alg !== TICKET_ALG) return fail("unsupported_algorithm", "Unsupported ticket algorithm");
    if (rawHeader.typ !== TICKET_TYP) return fail("invalid_header", "Invalid ticket typ");
    if (!isNonEmptyString(rawHeader.kid)) return fail("invalid_header", "Missing ticket kid");
    const header = rawHeader as unknown as TicketHeader;

    let publicKey: KeyObject;
    try {
      publicKey = options.publicKey !== undefined ? importPublicKey(options.publicKey) : this.publicKey;
    } catch (error) {
      return fail(
        "unknown_key",
        error instanceof Error ? error.message : "Invalid verification key",
      );
    }
    if (options.publicKey === undefined && header.kid !== this.kid) {
      return fail("unknown_key", `Unknown ticket key id: ${header.kid}`);
    }

    if (signatureBuffer.length !== 64) {
      return fail("invalid_signature", "Ed25519 signature must be 64 bytes");
    }
    const signingInput = `${parsed.headerPart}.${parsed.payloadPart}`;
    let signatureValid = false;
    try {
      signatureValid = cryptoVerify(
        null,
        Buffer.from(signingInput, "ascii"),
        publicKey,
        signatureBuffer,
      );
    } catch {
      signatureValid = false;
    }
    if (!signatureValid) return fail("invalid_signature", "Ticket signature verification failed");

    try {
      rawPayload = JSON.parse(payloadBuffer.toString("utf8"));
    } catch {
      return fail("invalid_payload", "Ticket payload is not valid JSON");
    }
    if (!isRecord(rawPayload)) return fail("invalid_payload", "Ticket payload must be an object");

    const validated = validateClaims(rawPayload);
    if (isVerifyFailure(validated)) return validated;
    const claims = validated;

    if (claims.iss !== TICKET_ISSUER) {
      return fail("issuer_mismatch", "Ticket issuer is not hl-gateway");
    }

    if (claims.hostId !== options.hostId) {
      return fail("host_mismatch", "Ticket hostId does not match the target host");
    }
    const expectedAudience = `${TICKET_AUDIENCE_PREFIX}${options.hostId}`;
    if (claims.aud !== expectedAudience) {
      return fail("audience_mismatch", "Ticket audience is not bound to the target host");
    }

    const nowMs = options.now ?? Date.now();
    if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
      return fail("invalid_claim", "Invalid verification time");
    }
    const skew = options.clockSkewSeconds ?? DEFAULT_TICKET_CLOCK_SKEW_SECONDS;
    if (typeof skew !== "number" || !Number.isFinite(skew) || skew < 0) {
      return fail("invalid_claim", "Invalid clock skew");
    }
    const nowSeconds = nowMs / 1000;
    if (nowSeconds > claims.exp + skew) {
      return fail("expired", "Ticket has expired");
    }
    if (claims.iat > nowSeconds + skew) {
      return fail("not_yet_valid", "Ticket is not valid yet");
    }

    return { ok: true, claims, header };
  }
}

/** Remaining ticket lifetime in whole seconds (never negative). Accepts a token or verified claims. */
export function remainingSeconds(
  tokenOrClaims: string | Pick<TransportTicketClaims, "exp">,
  now: number = Date.now(),
): number {
  let exp: number | undefined;
  if (typeof tokenOrClaims === "string") {
    const decoded = decodeTicket(tokenOrClaims);
    exp = decoded?.claims.exp;
  } else if (typeof tokenOrClaims?.exp === "number") {
    exp = tokenOrClaims.exp;
  }
  if (typeof exp !== "number" || !Number.isFinite(exp) || !Number.isFinite(now)) return 0;
  return Math.max(0, Math.floor(exp - now / 1000));
}
