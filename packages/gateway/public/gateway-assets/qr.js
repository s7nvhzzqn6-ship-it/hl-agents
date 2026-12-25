import qrcode from "./qr-generate.js";

export const FRIEND_INVITE_PREFIX = "hl-agents://friend-invite/";

export function buildFriendInvitePayload(token) {
  return FRIEND_INVITE_PREFIX + String(token || "").trim();
}

/** 从扫描内容、粘贴文本或邀请链接中提取好友邀请 token */
export function parseFriendInviteCode(raw) {
  let value = String(raw || "").trim();
  if (!value) return "";
  if (value.startsWith(FRIEND_INVITE_PREFIX)) {
    value = value.slice(FRIEND_INVITE_PREFIX.length);
  } else if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      const query = url.searchParams.get("friend_invite") || url.searchParams.get("friendInvite");
      const pathMatch = /\/friend-invite\/([^/]+)\/?$/.exec(url.pathname);
      value = query || (pathMatch ? decodeURIComponent(pathMatch[1]) : "");
    } catch {
      value = "";
    }
  }
  value = value.trim().replace(/^\/+|\/+$/g, "");
  return /^[A-Za-z0-9_-]{16,128}$/.test(value) ? value : "";
}

/** 生成适合直接插入页面的 QR SVG（固定白底黑码，深色主题下也可扫描） */
export function renderQrSvg(text, label = "二维码") {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  const count = qr.getModuleCount();
  const quiet = 4;
  const total = count + quiet * 2;
  const parts = [];
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (qr.isDark(row, col)) parts.push(`M${col + quiet} ${row + quiet}h1v1h-1z`);
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" width="100%" height="100%" role="img" aria-label="${label}" shape-rendering="crispEdges"><rect width="${total}" height="${total}" fill="#fff"/><path d="${parts.join("")}" fill="#111"/></svg>`;
}
