import type http from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocket, WebSocketServer } from "ws";
import { canAccessBot } from "../visibility.ts";
import type { AuthService } from "../auth.ts";
import type { BotManager } from "../manager.ts";
import { VoiceCallSession } from "./call-session.ts";

/** 每 Bot 同时只允许一个活动通话 */
const activeCalls = new Map<string, VoiceCallSession>();

function currentActiveCallCount(): number {
  return activeCalls.size;
}

export function activeVoiceCallCount(): number {
  return currentActiveCallCount();
}

function safeBotId(raw: string): string | null {
  let botId: string;
  try {
    botId = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (!/^[A-Za-z0-9._:-]+$/.test(botId) || botId === "." || botId === "..") return null;
  return botId;
}

/**
 * 通话 WebSocket 握手：cookie + Origin 校验，Bot 归属校验（canAccessBot），
 * 同一 Bot 同时只允许一个活动通话。路径 /api/voice/call/ws?botId=...
 */
export async function handleVoiceCallUpgrade(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  wss: WebSocketServer,
  auth: AuthService,
  manager: BotManager,
): Promise<void> {
  let url: URL;
  try {
    url = new URL(req.url ?? "/", "http://localhost");
  } catch {
    socket.destroy();
    return;
  }
  if (url.pathname !== "/api/voice/call/ws") {
    socket.destroy();
    return;
  }
  const reject = (code: number, reason: string): void => {
    socket.write(
      `HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
    );
    socket.destroy();
  };
  if (!auth.isAuthorized(req.headers.cookie)) {
    reject(401, "Unauthorized");
    return;
  }
  if (!auth.originAllowed(req.headers.origin)) {
    reject(403, "Forbidden");
    return;
  }
  const botId = safeBotId(url.searchParams.get("botId") ?? "");
  if (!botId) {
    reject(404, "Not Found");
    return;
  }
  const principal = auth.authenticate(req.headers.cookie);
  let owner: string | undefined;
  try {
    owner = await manager.getBotOwner(botId);
  } catch {
    owner = undefined;
  }
  if (!canAccessBot(owner, principal)) {
    reject(principal ? 403 : 401, principal ? "Forbidden" : "Unauthorized");
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    runVoiceCallSocket(ws, manager, botId);
  });
}

function runVoiceCallSocket(ws: WebSocket, manager: BotManager, botId: string): void {
  const existing = activeCalls.get(botId);
  if (existing) {
    try {
      ws.send(
        JSON.stringify({
          type: "error",
          code: "CALL_BUSY",
          message: "该 Bot 已有一个正在进行的语音通话",
          recoverable: false,
        }),
      );
      ws.send(JSON.stringify({ type: "ended", reason: "call_busy" }));
      ws.close(1008, "call busy");
    } catch {
      // ignore
    }
    return;
  }
  const session = new VoiceCallSession(ws, manager, botId, (released) => {
    if (activeCalls.get(botId) === released) activeCalls.delete(botId);
  });
  activeCalls.set(botId, session);
  session.attach();
  // 客户端连接后不主动发 ready：必须收到 start 控制帧才启动通话
}
