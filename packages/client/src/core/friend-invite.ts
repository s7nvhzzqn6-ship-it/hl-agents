/** 好友二维码邀请：二维码中携带的短文本格式与解析（只包含一次性邀请 token）。 */

export const FRIEND_INVITE_PREFIX = "hl-agents://friend-invite/";

export function buildFriendInvitePayload(token: string): string {
  return FRIEND_INVITE_PREFIX + token.trim();
}

/** 从扫描结果、上传图片识别内容或粘贴文本中提取好友邀请 token */
export function extractFriendInviteToken(raw: string): string | null {
  let value = raw.trim();
  if (!value) return null;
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
  return /^[A-Za-z0-9_-]{16,128}$/.test(value) ? value : null;
}
