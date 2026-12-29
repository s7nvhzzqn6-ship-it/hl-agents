import assert from "node:assert/strict";
import { createHmac, sign as cryptoSign } from "node:crypto";
import { test } from "node:test";
import {
  DEFAULT_MAX_CANDIDATE_BYTES,
  DEFAULT_MAX_SDP_BYTES,
  DEFAULT_TICKET_TTL_SECONDS,
  DEFAULT_TURN_TTL_SECONDS,
  IceConfigError,
  P2PSignalingError,
  P2PSignalingService,
  TransportTicketError,
  TransportTicketService,
  buildIceServers,
  computeTurnCredential,
  createKeyPair,
  createTurnCredentials,
  decodeTicket,
  exportKeyPairPem,
  exportKeyPairRaw,
  exportPublicKeyPem,
  exportPublicKeyRaw,
  importKeyPairPem,
  importKeyPairRaw,
  importPublicKey,
  remainingSeconds,
} from "../../packages/gateway/src/modules/transport/index.ts";
import type {
  HostP2PEvent,
  P2PSignalRecord,
} from "../../packages/gateway/src/modules/transport/index.ts";

const T0 = 1_800_000_000_000;

function base64url(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function signRawToken(
  privateKey: ReturnType<typeof createKeyPair>["privateKey"],
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
): string {
  const headerPart = base64url(header);
  const payloadPart = base64url(payload);
  const signature = cryptoSign(
    null,
    Buffer.from(`${headerPart}.${payloadPart}`, "ascii"),
    privateKey,
  ).toString("base64url");
  return `hl1.${headerPart}.${payloadPart}.${signature}`;
}

// ---------------------------------------------------------------------------
// Tickets
// ---------------------------------------------------------------------------

test("ticket：Ed25519 密钥 PEM / raw 导出导入与跨服务校验", () => {
  const pair = createKeyPair("k1");
  assert.equal(pair.kid, "k1");
  assert.equal(pair.publicKey.asymmetricKeyType, "ed25519");
  assert.equal(pair.privateKey.asymmetricKeyType, "ed25519");

  const pem = exportKeyPairPem(pair);
  assert.match(pem.publicKey, /-----BEGIN PUBLIC KEY-----/);
  assert.match(pem.privateKey, /-----BEGIN PRIVATE KEY-----/);
  const fromPem = importKeyPairPem(pem);
  assert.equal(fromPem.kid, "k1");
  assert.equal(exportPublicKeyRaw(fromPem.publicKey), exportPublicKeyRaw(pair.publicKey));

  const raw = exportKeyPairRaw(pair);
  assert.equal(raw.publicKey.length, 43);
  assert.equal(raw.privateKey.length, 43);
  const fromRaw = importKeyPairRaw(raw);
  assert.equal(exportPublicKeyPem(fromRaw.publicKey), exportPublicKeyPem(pair.publicKey));

  const signer = TransportTicketService.fromPem(pem);
  const verifier = TransportTicketService.fromRaw(raw);
  const token = signer.sign({
    userId: "u1",
    hostId: "host-a",
    sessionId: "p2p_1",
    role: "owner",
    desktopControl: true,
    scopes: ["agent:read"],
    now: T0,
  });
  const verified = verifier.verify(token, { hostId: "host-a", now: T0 });
  assert.equal(verified.ok, true);
  if (verified.ok) {
    assert.equal(verified.claims.sub, "u1");
    assert.equal(verified.header.kid, "k1");
  }

  // Verify with a raw / PEM public key override.
  const withRaw = verifier.verify(token, {
    hostId: "host-a",
    now: T0,
    publicKey: exportPublicKeyRaw(pair.publicKey),
  });
  assert.equal(withRaw.ok, true);
  const withPem = verifier.verify(token, {
    hostId: "host-a",
    now: T0,
    publicKey: exportPublicKeyPem(pair.publicKey),
  });
  assert.equal(withPem.ok, true);

  assert.throws(
    () => importPublicKey("not-a-key"),
    (error: unknown) => error instanceof TransportTicketError && error.code === "invalid_key",
  );
  assert.throws(
    () => importKeyPairRaw({ kid: "k1", publicKey: "short", privateKey: "short" }),
    (error: unknown) => error instanceof TransportTicketError && error.code === "invalid_key",
  );
});

test("ticket：签发声明、默认 TTL、校验与剩余时间", () => {
  const tickets = TransportTicketService.generate("k1");
  const issued = tickets.issue({
    userId: "u1",
    hostId: "host-a",
    sessionId: "p2p_1",
    deviceId: "dev_1",
    role: "member",
    globalAdmin: true,
    desktopControl: true,
    scopes: ["agent:read", "ws:desktop"],
    ttlSeconds: 120,
    now: T0,
    jti: "jti-1",
  });
  assert.ok(issued.token.startsWith("hl1."));
  const parts = issued.token.split(".");
  assert.equal(parts.length, 4);
  assert.equal(parts[0], "hl1");

  const decoded = decodeTicket(issued.token);
  assert.ok(decoded);
  assert.deepEqual(decoded.header, { alg: "EdDSA", typ: "hl-transport-ticket", kid: "k1" });
  assert.deepEqual(decoded.claims, {
    v: 1,
    iss: "hl-gateway",
    aud: "host:host-a",
    sub: "u1",
    sid: "p2p_1",
    userId: "u1",
    sessionId: "p2p_1",
    hostId: "host-a",
    deviceId: "dev_1",
    role: "member",
    globalAdmin: true,
    desktopControl: true,
    scopes: ["agent:read", "ws:desktop"],
    iat: Math.floor(T0 / 1000),
    exp: Math.floor(T0 / 1000) + 120,
    jti: "jti-1",
  });

  assert.equal(issued.claims.exp - issued.claims.iat, 120);

  // Default TTL is 600s.
  const defaultTtl = tickets.issue({
    userId: "u1",
    hostId: "host-a",
    sessionId: "p2p_2",
    role: "viewer",
    desktopControl: false,
    now: T0,
  });
  assert.equal(defaultTtl.claims.exp - defaultTtl.claims.iat, DEFAULT_TICKET_TTL_SECONDS);
  assert.equal(DEFAULT_TICKET_TTL_SECONDS, 600);
  assert.deepEqual(defaultTtl.claims.scopes, []);
  assert.equal(defaultTtl.claims.globalAdmin, false);

  const verified = tickets.verify(issued.token, { hostId: "host-a", now: T0 + 30_000 });
  assert.equal(verified.ok, true);
  if (verified.ok) {
    assert.equal(verified.claims.userId, "u1");
    assert.equal(verified.claims.sessionId, "p2p_1");
    assert.equal(verified.claims.desktopControl, true);
  }

  // Compact token without the `hl1.` prefix also verifies.
  const compact = parts.slice(1).join(".");
  assert.equal(tickets.verify(compact, { hostId: "host-a", now: T0 }).ok, true);

  assert.equal(remainingSeconds(issued.token, T0), 120);
  assert.equal(remainingSeconds(issued.token, T0 + 60_000), 60);
  assert.equal(remainingSeconds(issued.token, T0 + 200_000), 0);
  assert.equal(remainingSeconds(issued.claims, T0 + 60_000), 60);
  assert.equal(remainingSeconds("garbage", T0), 0);
});

test("ticket：过期、未生效、Host 不匹配、篡改与错误密钥", () => {
  const tickets = TransportTicketService.generate("k1");
  const issued = tickets.issue({
    userId: "u1",
    hostId: "host-a",
    sessionId: "p2p_1",
    role: "owner",
    desktopControl: true,
    scopes: ["agent:read"],
    ttlSeconds: 60,
    now: T0,
  });
  const expMs = issued.claims.exp * 1000;
  const iatMs = issued.claims.iat * 1000;

  // Host / audience binding.
  const wrongHost = tickets.verify(issued.token, { hostId: "host-b", now: T0 });
  assert.equal(wrongHost.ok, false);
  if (!wrongHost.ok) assert.equal(wrongHost.reason, "host_mismatch");

  // Expiry with zero skew, and default 30s skew tolerance.
  const expired = tickets.verify(issued.token, {
    hostId: "host-a",
    now: expMs + 1000,
    clockSkewSeconds: 0,
  });
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.reason, "expired");
  assert.equal(
    tickets.verify(issued.token, {
      hostId: "host-a",
      now: expMs,
      clockSkewSeconds: 0,
    }).ok,
    true,
  );
  assert.equal(
    tickets.verify(issued.token, {
      hostId: "host-a",
      now: expMs + 1000,
      clockSkewSeconds: 30,
    }).ok,
    true,
  );
  assert.equal(tickets.verify(issued.token, { hostId: "host-a", now: expMs + 29_000 }).ok, true);
  assert.equal(tickets.verify(issued.token, { hostId: "host-a", now: expMs + 31_000 }).ok, false);

  // Not yet valid (iat in the future).
  const future = tickets.verify(issued.token, {
    hostId: "host-a",
    now: iatMs - 40_000,
    clockSkewSeconds: 30,
  });
  assert.equal(future.ok, false);
  if (!future.ok) assert.equal(future.reason, "not_yet_valid");
  assert.equal(
    tickets.verify(issued.token, {
      hostId: "host-a",
      now: iatMs - 30_000,
      clockSkewSeconds: 30,
    }).ok,
    true,
  );

  // Tampered payload / signature / malformed token.
  const parts = issued.token.split(".");
  const tamperedPayload = [...parts];
  tamperedPayload[2] = base64url({ ...issued.claims, role: "owner", desktopControl: true, hostId: "host-b" });
  const tamperedPayloadResult = tickets.verify(tamperedPayload.join("."), { hostId: "host-a", now: T0 });
  assert.equal(tamperedPayloadResult.ok, false);
  if (!tamperedPayloadResult.ok) assert.equal(tamperedPayloadResult.reason, "invalid_signature");

  const tamperedSig = [...parts];
  const sig = tamperedSig[3]!;
  tamperedSig[3] = (sig[0] === "A" ? "B" : "A") + sig.slice(1);
  const tamperedSigResult = tickets.verify(tamperedSig.join("."), { hostId: "host-a", now: T0 });
  assert.equal(tamperedSigResult.ok, false);
  if (!tamperedSigResult.ok) assert.equal(tamperedSigResult.reason, "invalid_signature");

  for (const bad of ["", "not-a-token", "hl1.a.b", "a.b.c", "hl1.%%%.%%%.%%%"]) {
    const result = tickets.verify(bad, { hostId: "host-a", now: T0 });
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.reason, "malformed_token");
  }

  // Wrong public key -> invalid signature; wrong kid -> unknown key.
  const other = createKeyPair("k1");
  const wrongKey = tickets.verify(issued.token, {
    hostId: "host-a",
    now: T0,
    publicKey: exportPublicKeyPem(other.publicKey),
  });
  assert.equal(wrongKey.ok, false);
  if (!wrongKey.ok) assert.equal(wrongKey.reason, "invalid_signature");

  const rotated = TransportTicketService.generate("k2");
  const unknownKid = rotated.verify(issued.token, { hostId: "host-a", now: T0 });
  assert.equal(unknownKid.ok, false);
  if (!unknownKid.ok) assert.equal(unknownKid.reason, "unknown_key");
});

test("ticket：声明缺失、audience / issuer 不匹配（签名有效）", () => {
  const pair = createKeyPair("k1");
  const header = { alg: "EdDSA", typ: "hl-transport-ticket", kid: "k1" };
  const tickets = TransportTicketService.fromKeyPair(pair);
  const baseClaims = {
    v: 1,
    iss: "hl-gateway",
    aud: "host:host-a",
    sub: "u1",
    sid: "p2p_1",
    hostId: "host-a",
    role: "owner",
    desktopControl: true,
    scopes: ["agent:read"],
    iat: Math.floor(T0 / 1000),
    exp: Math.floor(T0 / 1000) + 60,
    jti: "jti-1",
  };

  const missingScopes: Record<string, unknown> = { ...baseClaims };
  delete missingScopes.scopes;
  const missingResult = tickets.verify(signRawToken(pair.privateKey, header, missingScopes), {
    hostId: "host-a",
    now: T0,
  });
  assert.equal(missingResult.ok, false);
  if (!missingResult.ok) assert.equal(missingResult.reason, "missing_claim");

  const audienceResult = tickets.verify(
    signRawToken(pair.privateKey, header, { ...baseClaims, aud: "host:host-b" }),
    { hostId: "host-a", now: T0 },
  );
  assert.equal(audienceResult.ok, false);
  if (!audienceResult.ok) assert.equal(audienceResult.reason, "audience_mismatch");

  const issuerResult = tickets.verify(
    signRawToken(pair.privateKey, header, { ...baseClaims, iss: "someone-else" }),
    { hostId: "host-a", now: T0 },
  );
  assert.equal(issuerResult.ok, false);
  if (!issuerResult.ok) assert.equal(issuerResult.reason, "issuer_mismatch");

  const badAlg = tickets.verify(
    signRawToken(pair.privateKey, { ...header, alg: "HS256" }, baseClaims),
    { hostId: "host-a", now: T0 },
  );
  assert.equal(badAlg.ok, false);
  if (!badAlg.ok) assert.equal(badAlg.reason, "unsupported_algorithm");

  const mismatchedAlias = tickets.verify(
    signRawToken(pair.privateKey, header, { ...baseClaims, userId: "u2" }),
    { hostId: "host-a", now: T0 },
  );
  assert.equal(mismatchedAlias.ok, false);
  if (!mismatchedAlias.ok) assert.equal(mismatchedAlias.reason, "invalid_claim");

  assert.throws(
    () => tickets.sign({
      userId: "u1",
      hostId: "host-a",
      sessionId: "p2p_1",
      role: "not-a-role",
      desktopControl: true,
      now: T0,
    }),
    (error: unknown) => error instanceof TransportTicketError && error.code === "invalid_input",
  );
});

// ---------------------------------------------------------------------------
// ICE / TURN
// ---------------------------------------------------------------------------

test("ice：TURN REST 凭据确定性、HMAC-SHA1 与参数校验", () => {
  const secret = "test-turn-secret";
  const creds = createTurnCredentials({
    secret,
    userId: "u_1",
    ttlSeconds: 600,
    now: T0,
  });
  const expiryUnix = Math.floor(T0 / 1000) + 600;
  const expectedUsername = `${expiryUnix}:u_1`;
  const expectedCredential = createHmac("sha1", secret).update(expectedUsername).digest("base64");

  assert.equal(creds.username, expectedUsername);
  assert.equal(creds.credential, expectedCredential);
  assert.equal(creds.credential, computeTurnCredential(secret, expectedUsername));
  assert.equal(creds.expiresAt, new Date(expiryUnix * 1000).toISOString());
  assert.deepEqual(creds, createTurnCredentials({ secret, userId: "u_1", ttlSeconds: 600, now: T0 }));

  const defaulted = createTurnCredentials({ secret, userId: "u_1", now: T0 });
  assert.equal(defaulted.username, `${Math.floor(T0 / 1000) + DEFAULT_TURN_TTL_SECONDS}:u_1`);
  assert.equal(DEFAULT_TURN_TTL_SECONDS, 600);

  const badCases: Array<[Parameters<typeof createTurnCredentials>[0], string]> = [
    [{ secret: "", userId: "u1", now: T0 }, "invalid_secret"],
    [{ secret: "   ", userId: "u1", now: T0 }, "invalid_secret"],
    [{ secret, userId: "", now: T0 }, "invalid_user_id"],
    [{ secret, userId: "u:1", now: T0 }, "invalid_user_id"],
    [{ secret, userId: "u 1", now: T0 }, "invalid_user_id"],
    [{ secret, userId: "u1", ttlSeconds: 0, now: T0 }, "invalid_ttl"],
    [{ secret, userId: "u1", ttlSeconds: -5, now: T0 }, "invalid_ttl"],
    [{ secret, userId: "u1", ttlSeconds: 1.5, now: T0 }, "invalid_ttl"],
    [{ secret, userId: "u1", now: Number.NaN }, "invalid_ttl"],
  ];
  for (const [input, code] of badCases) {
    assert.throws(
      () => createTurnCredentials(input),
      (error: unknown) => error instanceof IceConfigError && error.code === code,
    );
  }
});

test("ice：buildIceServers 组合、TURN 密钥校验与 URL 校验", () => {
  const stunUrls = ["stun:turn.example.com:3478", "stun:turn.example.com:3478"];
  const turnUrls = [
    "turn:turn.example.com:3478?transport=udp",
    "turn:turn.example.com:3478?transport=tcp",
    "turns:turn.example.com:5349?transport=tcp",
  ];
  const secret = "super-secret-turn-key";

  const stunOnly = buildIceServers({ stunUrls, turnUrls: [], userId: "u1", now: T0 });
  assert.deepEqual(stunOnly, [{ urls: ["stun:turn.example.com:3478"] }]);

  const both = buildIceServers({
    stunUrls,
    turnUrls,
    turnSecret: secret,
    userId: "u1",
    ttlSeconds: 300,
    now: T0,
  });
  assert.equal(both.length, 2);
  assert.deepEqual(both[0], { urls: ["stun:turn.example.com:3478"] });
  const expected = createTurnCredentials({ secret, userId: "u1", ttlSeconds: 300, now: T0 });
  assert.deepEqual(both[1], {
    urls: [...turnUrls],
    username: expected.username,
    credential: expected.credential,
  });
  assert.equal("username" in both[0]!, false);
  assert.equal(JSON.stringify(both).includes(secret), false);

  // TURN URLs require a non-empty secret.
  for (const turnSecret of [undefined, "", "   "]) {
    assert.throws(
      () => buildIceServers({ stunUrls: [], turnUrls, turnSecret, userId: "u1", now: T0 }),
      (error: unknown) => error instanceof IceConfigError && error.code === "missing_turn_secret",
    );
  }

  // URL scheme validation.
  assert.throws(
    () => buildIceServers({ stunUrls: ["http://example.com"], turnUrls: [], userId: "u1" }),
    (error: unknown) => error instanceof IceConfigError && error.code === "invalid_url",
  );
  assert.throws(
    () => buildIceServers({
      stunUrls: [],
      turnUrls: ["stun:example.com:3478"],
      turnSecret: secret,
      userId: "u1",
    }),
    (error: unknown) => error instanceof IceConfigError && error.code === "invalid_url",
  );

  assert.deepEqual(buildIceServers({ stunUrls: [], turnUrls: [], userId: "" }), []);
});

// ---------------------------------------------------------------------------
// Signaling
// ---------------------------------------------------------------------------

interface ServiceFixture {
  tickets: TransportTicketService;
  events: HostP2PEvent[];
  service: P2PSignalingService;
}

function makeService(
  overrides: Partial<ConstructorParameters<typeof P2PSignalingService>[0]> = {},
): ServiceFixture {
  const tickets = TransportTicketService.generate("k1");
  const events: HostP2PEvent[] = [];
  const service = new P2PSignalingService({
    tickets,
    onHostEvent: (event) => events.push(event),
    ...overrides,
  });
  return { tickets, events, service };
}

const baseCreate = {
  userId: "u1",
  hostId: "h1",
  deviceId: "dev_1",
  role: "owner",
  desktopControl: true,
  scopes: ["agent:read", "ws:desktop"],
};

test("signaling：创建会话、ticket 绑定与并发上限", () => {
  const { tickets, events, service } = makeService();

  const created = service.createSession({ ...baseCreate, ttlMs: 30_000 }, T0);
  assert.equal(created.state, "created");
  assert.ok(created.sessionId.startsWith("p2p_"));
  assert.equal(created.expiresAt, T0 + 30_000);

  const verified = tickets.verify(created.ticket, { hostId: "h1", now: T0 });
  assert.equal(verified.ok, true);
  if (verified.ok) {
    assert.equal(verified.claims.sub, "u1");
    assert.equal(verified.claims.sid, created.sessionId);
    assert.equal(verified.claims.deviceId, "dev_1");
    assert.equal(verified.claims.desktopControl, true);
    assert.deepEqual(verified.claims.scopes, ["agent:read", "ws:desktop"]);
  }
  assert.equal(tickets.verify(created.ticket, { hostId: "other-host", now: T0 }).ok, false);

  const view = service.getSession(created.sessionId);
  assert.ok(view);
  assert.equal(view.state, "created");
  assert.equal(view.signalCount, 0);
  const createdEvent = events.find((event) => event.type === "p2p.session.created");
  assert.ok(createdEvent);
  if (createdEvent.type === "p2p.session.created") {
    assert.equal(createdEvent.sessionId, created.sessionId);
    assert.equal(createdEvent.hostId, "h1");
    assert.equal(createdEvent.desktopControl, true);
  }

  assert.equal(service.snapshot().created, 1);
  assert.equal(service.snapshot().active, 1);

  // Max 2 active sessions per user/host by default.
  const second = service.createSession({ ...baseCreate }, T0 + 1);
  assert.throws(
    () => service.createSession({ ...baseCreate }, T0 + 2),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "too_many_sessions",
  );

  // Other host or other user is independent.
  const otherHost = service.createSession({ ...baseCreate, hostId: "h2" }, T0 + 3);
  const otherUser = service.createSession({ ...baseCreate, userId: "u2" }, T0 + 4);
  assert.equal(service.snapshot().created, 4);
  assert.equal(service.snapshot().active, 4);

  // Closing one session frees a slot for that user/host.
  service.close(second.sessionId, "done", T0 + 5);
  const third = service.createSession({ ...baseCreate }, T0 + 6);
  assert.equal(service.getSession(third.sessionId)?.state, "created");
  assert.equal(service.snapshot().active, 4);
  assert.equal(service.snapshot().closed, 1);

  assert.ok(otherHost.sessionId && otherUser.sessionId);

  // Input validation.
  assert.throws(
    () => service.createSession({ ...baseCreate, role: "superuser" }, T0),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_input",
  );
  assert.throws(
    () => service.createSession({ ...baseCreate, deviceId: "" }, T0),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_input",
  );
  assert.throws(
    () => service.createSession({ ...baseCreate, ttlMs: 0 }, T0),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_input",
  );
});

test("signaling：信令中继、队列隔离、序列与状态机", () => {
  const { events, service } = makeService();
  const { sessionId } = service.createSession({ ...baseCreate }, T0);

  // Wrong side cannot send offer/answer.
  assert.throws(
    () => service.offer(sessionId, "host", { sdp: "v=0 host" }, T0 + 1),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "forbidden_participant",
  );
  assert.throws(
    () => service.answer(sessionId, "client", { sdp: "v=0 client" }, T0 + 1),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "forbidden_participant",
  );
  assert.throws(
    () => service.poll(sessionId, "nobody" as never, 0, T0 + 1),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "forbidden_participant",
  );
  // Host answer before offer is invalid state.
  assert.throws(
    () => service.answer(sessionId, "host", { sdp: "v=0 host" }, T0 + 1),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_state",
  );

  const offer = service.offer(sessionId, "client", { sdp: "v=0 client" }, T0 + 10);
  assert.equal(offer.seq, 1);
  assert.equal(offer.from, "client");
  assert.equal(offer.to, "host");
  assert.equal(offer.type, "offer");
  assert.deepEqual(offer.payload, { sdp: "v=0 client" });
  assert.equal(offer.createdAt, T0 + 10);
  assert.equal(service.getSession(sessionId)?.state, "connecting");

  // Host receives the offer; client cannot read its own outbound signal.
  const hostPoll = service.poll(sessionId, "host", 0, T0 + 11);
  assert.equal(hostPoll.length, 1);
  assert.equal(hostPoll[0]!.seq, 1);
  assert.deepEqual(hostPoll[0]!.payload, { sdp: "v=0 client" });
  assert.deepEqual(service.poll(sessionId, "client", 0, T0 + 11), []);
  assert.deepEqual(service.poll(sessionId, "host", 1, T0 + 11), []);

  const answer = service.answer(sessionId, "host", "v=0 host", T0 + 20);
  assert.equal(answer.seq, 2);
  assert.deepEqual(answer.payload, { sdp: "v=0 host" });
  const clientPoll = service.poll(sessionId, "client", 0, T0 + 21);
  assert.equal(clientPoll.length, 1);
  assert.equal(clientPoll[0]!.seq, 2);
  assert.deepEqual(service.poll(sessionId, "client", 2, T0 + 21), []);
  assert.deepEqual(service.poll(sessionId, "host", 1, T0 + 21), []);

  // Candidate relay in both directions.
  const hostCandidate = service.ice(
    sessionId,
    "host",
    { candidate: "candidate:1 1 udp 1 10.0.0.1 5000 typ host", sdpMid: "0", sdpMLineIndex: 0 },
    T0 + 30,
  );
  assert.equal(hostCandidate.seq, 3);
  const clientCandidate = service.ice(
    sessionId,
    "client",
    "candidate:2 1 udp 2 10.0.0.2 6000 typ host",
    T0 + 31,
  );
  assert.equal(clientCandidate.seq, 4);
  assert.equal(clientCandidate.payload, "candidate:2 1 udp 2 10.0.0.2 6000 typ host");

  const hostQueue = service.poll(sessionId, "host", 0, T0 + 32);
  assert.deepEqual(hostQueue.map((signal) => signal.seq), [1, 4]);
  assert.deepEqual(service.poll(sessionId, "host", 1, T0 + 32).map((s) => s.seq), [4]);
  const clientQueue = service.poll(sessionId, "client", 0, T0 + 32);
  assert.deepEqual(clientQueue.map((signal) => signal.seq), [2, 3]);

  // Payload validation/caps do not terminate the session.
  assert.throws(
    () => service.ice(sessionId, "client", {}, T0 + 33),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_payload",
  );
  assert.throws(
    () => service.ice(sessionId, "client", "c".repeat(DEFAULT_MAX_CANDIDATE_BYTES + 1), T0 + 33),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "payload_too_large",
  );
  assert.throws(
    () => service.offer(sessionId, "client", { sdp: "s".repeat(DEFAULT_MAX_SDP_BYTES + 1) }, T0 + 33),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "payload_too_large",
  );
  assert.throws(
    () => service.answer(sessionId, "client", "x", T0 + 33),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "forbidden_participant",
  );
  assert.throws(
    () => service.accept(sessionId, { from: "client", type: "bogus" as never, payload: {} }, T0 + 33),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_signal_type",
  );
  assert.equal(service.getSession(sessionId)?.state, "connecting");

  const connected = service.markConnected(sessionId, T0 + 40);
  assert.equal(connected.state, "connected");
  assert.equal(connected.connectedAt, T0 + 40);
  assert.equal(service.snapshot().connected, 1);
  assert.equal(service.snapshot().active, 1);

  // Offer/answer no longer allowed once connected, trickle candidates still are.
  assert.throws(
    () => service.offer(sessionId, "client", { sdp: "v=0 again" }, T0 + 41),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_state",
  );
  assert.throws(
    () => service.markConnected(sessionId, T0 + 41),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_state",
  );
  assert.equal(service.ice(sessionId, "host", "candidate:last", T0 + 42).seq, 5);

  // Terminal state rejects further signals.
  service.close(sessionId, "normal", T0 + 50);
  assert.throws(
    () => service.ice(sessionId, "host", "candidate:late", T0 + 51),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_state",
  );
  assert.throws(
    () => service.markFailed(sessionId, "late", T0 + 51),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_state",
  );

  // Events include signal notifications and state transitions.
  const stateEvents = events.filter((event) => event.type === "p2p.session.state");
  assert.deepEqual(
    stateEvents.map((event) => (event.type === "p2p.session.state" ? event.state : "")),
    ["connecting", "connected", "closed"],
  );
  const lastState = stateEvents[stateEvents.length - 1]!;
  if (lastState.type === "p2p.session.state") {
    assert.equal(lastState.previousState, "connected");
    assert.equal(lastState.reason, "normal");
  }
  assert.equal(events.filter((event) => event.type === "p2p.signal").length, 5);
});

test("signaling：发送方序号校验与重复 seq 幂等", () => {
  const { service } = makeService();
  const { sessionId } = service.createSession({ ...baseCreate }, T0);

  const offer = service.accept(
    sessionId,
    { from: "client", type: "offer", payload: { sdp: "v=0 a" }, seq: 1 },
    T0 + 1,
  );
  assert.equal(offer.seq, 1);
  assert.equal(offer.senderSeq, 1);

  // Duplicate sender seq is idempotent and returns the original record.
  const duplicate = service.accept(
    sessionId,
    { from: "client", type: "candidate", payload: "candidate:ignored", seq: 1 },
    T0 + 2,
  );
  assert.equal(duplicate.seq, offer.seq);
  assert.equal(duplicate.type, "offer");
  assert.equal(service.getSession(sessionId)?.signalCount, 1);

  const second = service.accept(
    sessionId,
    { from: "client", type: "candidate", payload: "candidate:a", seq: 2 },
    T0 + 3,
  );
  assert.equal(second.seq, 2);

  // Each side has an independent sender sequence; server seq stays global.
  const hostFirst = service.accept(
    sessionId,
    { from: "host", type: "candidate", payload: "candidate:h", seq: 1 },
    T0 + 4,
  );
  assert.equal(hostFirst.seq, 3);
  assert.equal(hostFirst.senderSeq, 1);

  assert.throws(
    () => service.accept(sessionId, { from: "client", type: "candidate", payload: "c", seq: 0 }, T0 + 5),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_sequence",
  );
  assert.throws(
    () => service.accept(sessionId, { from: "client", type: "candidate", payload: "c", seq: 1.5 }, T0 + 5),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_sequence",
  );
  // Gaps are allowed as long as the sender sequence strictly increases.
  const gap = service.accept(
    sessionId,
    { from: "client", type: "candidate", payload: "c", seq: 9 },
    T0 + 5,
  );
  assert.equal(gap.seq, 4);
  assert.equal(gap.senderSeq, 9);
  assert.throws(
    () => service.accept(sessionId, { from: "client", type: "candidate", payload: "c", seq: 8 }, T0 + 6),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_sequence",
  );
});

test("signaling：byes / error / fallback / failed / close 状态迁移", () => {
  const { service } = makeService();

  // bye -> fallback with reason from payload.
  const s1 = service.createSession({ ...baseCreate }, T0);
  service.offer(s1.sessionId, "client", { sdp: "v=0" }, T0 + 1);
  const bye = service.accept(
    s1.sessionId,
    { from: "client", type: "bye", payload: { reason: "timeout" } },
    T0 + 2,
  );
  assert.equal(bye.type, "bye");
  assert.equal(bye.to, "host");
  const view1 = service.getSession(s1.sessionId);
  assert.equal(view1?.state, "fallback");
  assert.equal(view1?.reason, "timeout");
  assert.equal(view1?.endedAt, T0 + 2);
  assert.deepEqual(service.poll(s1.sessionId, "host", 0, T0 + 3).map((s) => s.type), ["offer", "bye"]);
  assert.throws(
    () => service.reportFallback(s1.sessionId, "again", T0 + 4),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_state",
  );

  // error signal -> failed.
  const s2 = service.createSession({ ...baseCreate }, T0 + 10);
  service.offer(s2.sessionId, "client", { sdp: "v=0" }, T0 + 11);
  service.accept(s2.sessionId, { from: "host", type: "error", payload: "ice_failed" }, T0 + 12);
  assert.equal(service.getSession(s2.sessionId)?.state, "failed");
  assert.equal(service.getSession(s2.sessionId)?.reason, "ice_failed");

  // explicit fallback / failed / close transitions.
  const s3 = service.createSession({ ...baseCreate }, T0 + 20);
  service.offer(s3.sessionId, "client", { sdp: "v=0" }, T0 + 21);
  const fallbackView = service.reportFallback(s3.sessionId, "permission_denied", T0 + 22);
  assert.equal(fallbackView.state, "fallback");
  assert.equal(fallbackView.reason, "permission_denied");
  assert.throws(
    () => service.close(s3.sessionId, "late", T0 + 23),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_state",
  );

  const s4 = service.createSession({ ...baseCreate }, T0 + 30);
  service.offer(s4.sessionId, "client", { sdp: "v=0" }, T0 + 31);
  const failedView = service.markFailed(s4.sessionId, "ice_failed", T0 + 32);
  assert.equal(failedView.state, "failed");
  assert.equal(failedView.reason, "ice_failed");

  const s5 = service.createSession({ ...baseCreate }, T0 + 40);
  service.offer(s5.sessionId, "client", { sdp: "v=0" }, T0 + 41);
  const closedView = service.close(s5.sessionId, "user_closed", T0 + 42);
  assert.equal(closedView.state, "closed");
  assert.equal(closedView.reason, "user_closed");

  const snapshot = service.snapshot();
  assert.equal(snapshot.created, 5);
  assert.equal(snapshot.fallback, 2);
  assert.equal(snapshot.failed, 2);
  assert.equal(snapshot.closed, 1);
  assert.equal(snapshot.active, 0);
});

test("signaling：信令数量与字节配额超限后终止会话", () => {
  const { service } = makeService({
    maxSignalsPerSession: 2,
    maxSignalBytesPerSession: 10_000,
  });
  const { sessionId } = service.createSession({ ...baseCreate }, T0);
  service.offer(sessionId, "client", { sdp: "v=0" }, T0 + 1);
  service.ice(sessionId, "host", "candidate:1", T0 + 2);

  assert.throws(
    () => service.ice(sessionId, "client", "candidate:2", T0 + 3),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "signal_quota_exceeded",
  );
  const view = service.getSession(sessionId);
  assert.equal(view?.state, "failed");
  assert.equal(view?.reason, "signal_quota_exceeded");
  assert.equal(view?.endedAt, T0 + 3);
  assert.equal(service.snapshot().failed, 1);
  assert.equal(service.snapshot().active, 0);
  assert.throws(
    () => service.ice(sessionId, "client", "candidate:3", T0 + 4),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_state",
  );

  const bytesService = makeService({
    maxSignalsPerSession: 10,
    maxSignalBytesPerSession: 30,
  });
  const s2 = bytesService.service.createSession({ ...baseCreate }, T0);
  assert.throws(
    () =>
      bytesService.service.offer(s2.sessionId, "client", { sdp: "123456789012345678901234567890" }, T0 + 1),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "signal_quota_exceeded",
  );
  assert.equal(bytesService.service.getSession(s2.sessionId)?.state, "failed");
  assert.equal(bytesService.service.getSession(s2.sessionId)?.reason, "signal_quota_exceeded");
});

test("signaling：sweep 过期清理、空闲超时与创建时自动清理", () => {
  const { events, service } = makeService({ sessionTtlMs: 1000, idleTimeoutMs: 500 });

  const first = service.createSession({ ...baseCreate, ttlMs: 1000 }, T0);
  assert.deepEqual(service.sweep(T0 + 999), {
    expiredSessionIds: [],
    idleFallbackSessionIds: [],
    removedSessionIds: [],
  });
  assert.equal(service.getSession(first.sessionId)?.state, "created");

  // Created sessions do not hit the signaling idle timeout, only TTL expiry.
  const sweepExpired = service.sweep(T0 + 1000);
  assert.deepEqual(sweepExpired.expiredSessionIds, [first.sessionId]);
  assert.deepEqual(sweepExpired.removedSessionIds, [first.sessionId]);
  assert.equal(service.getSession(first.sessionId), null);
  const snap1 = service.snapshot();
  assert.equal(snap1.failed, 1);
  assert.equal(snap1.expired, 1);
  assert.equal(snap1.active, 0);
  const expiredEvent = events.find(
    (event) =>
      event.type === "p2p.session.state" &&
      event.sessionId === first.sessionId &&
      event.state === "failed",
  );
  assert.ok(expiredEvent);
  if (expiredEvent.type === "p2p.session.state") {
    assert.equal(expiredEvent.reason, "timeout");
    assert.equal(expiredEvent.at, T0 + 1000);
  }

  // Connecting session with no signals for idleTimeoutMs falls back to relay.
  const second = service.createSession({ ...baseCreate, ttlMs: 1000 }, T0 + 2000);
  service.offer(second.sessionId, "client", { sdp: "v=0" }, T0 + 2010);
  assert.deepEqual(service.sweep(T0 + 2510 - 1).idleFallbackSessionIds, []);
  const idleSweep = service.sweep(T0 + 2510);
  assert.deepEqual(idleSweep.idleFallbackSessionIds, [second.sessionId]);
  const idleView = service.getSession(second.sessionId);
  assert.equal(idleView?.state, "fallback");
  assert.equal(idleView?.reason, "timeout");
  assert.equal(service.snapshot().fallback, 1);
  assert.equal(service.snapshot().active, 0);
  // Terminal records stay until their session TTL expires.
  const removed = service.sweep(T0 + 3000);
  assert.ok(removed.removedSessionIds.includes(second.sessionId));
  assert.equal(service.getSession(second.sessionId), null);

  // createSession sweeps expired sessions before enforcing the active cap.
  const capService = makeService({ maxActiveSessionsPerUserHost: 1 });
  const a = capService.service.createSession({ ...baseCreate, ttlMs: 1000 }, T0);
  assert.throws(
    () => capService.service.createSession({ ...baseCreate, ttlMs: 1000 }, T0 + 1),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "too_many_sessions",
  );
  const b = capService.service.createSession({ ...baseCreate, ttlMs: 1000 }, T0 + 1000);
  assert.equal(capService.service.getSession(a.sessionId), null);
  assert.equal(capService.service.getSession(b.sessionId)?.state, "created");
  assert.equal(capService.service.snapshot().active, 1);
});

test("signaling：撤销用户 / Host 关闭活跃会话", () => {
  const { events, service } = makeService();
  const a = service.createSession({ ...baseCreate, userId: "u1", hostId: "h1" }, T0);
  const b = service.createSession({ ...baseCreate, userId: "u1", hostId: "h2" }, T0 + 1);
  const c = service.createSession({ ...baseCreate, userId: "u2", hostId: "h1" }, T0 + 2);
  const d = service.createSession({ ...baseCreate, userId: "u2", hostId: "h2" }, T0 + 3);
  service.offer(d.sessionId, "client", { sdp: "v=0" }, T0 + 4);
  service.markConnected(d.sessionId, T0 + 5);
  assert.equal(service.snapshot().active, 4);

  const revokedUser = service.revokeUser("u1", T0 + 100);
  assert.deepEqual(revokedUser.sort(), [a.sessionId, b.sessionId].sort());
  assert.equal(service.getSession(a.sessionId)?.state, "closed");
  assert.equal(service.getSession(a.sessionId)?.reason, "revoked:user");
  assert.equal(service.getSession(b.sessionId)?.state, "closed");
  assert.equal(service.getSession(c.sessionId)?.state, "created");
  assert.equal(service.getSession(d.sessionId)?.state, "connected");
  assert.equal(service.snapshot().active, 2);
  assert.equal(service.snapshot().revoked, 2);
  assert.deepEqual(service.revokeUser("u1", T0 + 101), []);

  const revokeEvents = events.filter(
    (event) =>
      event.type === "p2p.session.state" &&
      event.state === "closed" &&
      event.reason === "revoked:user",
  );
  assert.equal(revokeEvents.length, 2);

  const revokedHost = service.revokeHost("h1", T0 + 110);
  assert.deepEqual(revokedHost, [c.sessionId]);
  assert.equal(service.getSession(c.sessionId)?.state, "closed");
  assert.equal(service.getSession(c.sessionId)?.reason, "revoked:host");
  assert.equal(service.getSession(d.sessionId)?.state, "connected");

  const remaining = service.revokeHost("h2", T0 + 120);
  assert.deepEqual(remaining, [d.sessionId]);
  assert.equal(service.getSession(d.sessionId)?.state, "closed");
  assert.equal(service.getSession(d.sessionId)?.reason, "revoked:host");
  assert.equal(service.snapshot().active, 0);
  assert.equal(service.snapshot().revoked, 4);
  assert.ok(service.listSessions({ userId: "u2", hostId: "h2" }).length === 1);
});

test("signaling：snapshot 指标与 snapshot 不可变性", () => {
  const { service } = makeService();

  const s1 = service.createSession({ ...baseCreate }, T0);
  service.offer(s1.sessionId, "client", { sdp: "v=0" }, T0 + 1);
  service.answer(s1.sessionId, "host", { sdp: "v=0" }, T0 + 2);
  service.markConnected(s1.sessionId, T0 + 3);
  service.close(s1.sessionId, "done", T0 + 4);

  const s2 = service.createSession({ ...baseCreate }, T0 + 10);
  service.offer(s2.sessionId, "client", { sdp: "v=0" }, T0 + 11);
  service.reportFallback(s2.sessionId, "ice_failed", T0 + 12);

  const s3 = service.createSession({ ...baseCreate }, T0 + 20);
  service.offer(s3.sessionId, "client", { sdp: "v=0" }, T0 + 21);
  service.markFailed(s3.sessionId, "timeout", T0 + 22);

  const s4 = service.createSession({ ...baseCreate }, T0 + 30);
  service.offer(s4.sessionId, "client", { sdp: "v=0" }, T0 + 31);

  const snapshot = service.snapshot();
  assert.equal(snapshot.created, 4);
  assert.equal(snapshot.connected, 1);
  assert.equal(snapshot.fallback, 1);
  assert.equal(snapshot.failed, 1);
  assert.equal(snapshot.closed, 1);
  assert.equal(snapshot.active, 1);
  assert.equal(snapshot.signalsAccepted, 5);
  assert.ok(snapshot.signalBytes > 0);

  // Mutating a returned snapshot must not affect service state.
  snapshot.created = 999;
  assert.equal(service.snapshot().created, 4);

  // Returned session views / signal records are defensive copies where practical.
  const view = service.getSession(s4.sessionId)!;
  view.scopes.push("tampered");
  assert.deepEqual(service.getSession(s4.sessionId)?.scopes, ["agent:read", "ws:desktop"]);
  const signals: P2PSignalRecord[] = service.poll(s4.sessionId, "host", 0, T0 + 32);
  assert.equal(signals.length, 1);
});

test("signaling：onHostEvent 回调异常不影响状态机", () => {
  const tickets = TransportTicketService.generate("k1");
  const service = new P2PSignalingService({
    tickets,
    onHostEvent: () => {
      throw new Error("host tunnel down");
    },
  });
  const created = service.createSession({ ...baseCreate }, T0);
  const offer = service.offer(created.sessionId, "client", { sdp: "v=0" }, T0 + 1);
  assert.equal(offer.seq, 1);
  assert.equal(service.getSession(created.sessionId)?.state, "connecting");
  assert.equal(service.markConnected(created.sessionId, T0 + 2).state, "connected");
});

test("signaling：未知会话与无效参数错误", () => {
  const { service } = makeService();
  assert.throws(
    () => service.offer("p2p_missing", "client", { sdp: "v=0" }, T0),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "session_not_found",
  );
  assert.throws(
    () => service.poll("p2p_missing", "client", 0, T0),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "session_not_found",
  );
  // getSession is a plain lookup and returns null for unknown/empty ids.
  assert.equal(service.getSession(""), null);
  assert.throws(
    () => service.accept("p2p_missing", { from: "client", type: "offer", payload: { sdp: "v=0" } }, T0),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "session_not_found",
  );
  assert.throws(
    () => service.poll("p2p_missing", "client", -1, T0),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "session_not_found",
  );
  const created = service.createSession({ ...baseCreate }, T0);
  assert.throws(
    () => service.poll(created.sessionId, "client", -1, T0),
    (error: unknown) => error instanceof P2PSignalingError && error.code === "invalid_input",
  );
});
