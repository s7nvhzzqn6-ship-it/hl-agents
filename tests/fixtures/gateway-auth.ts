/** 测试用：启动真实 Gateway 作为 Host 统一账号身份源。 */
import { startGateway, type RunningGateway } from "@hl/gateway";

export interface TestGateway {
  gateway: RunningGateway;
  gwBase: string;
}

export async function startTestGateway(
  dir: string,
  admin: { username: string; password: string } = { username: "root", password: "rootpass" },
): Promise<TestGateway> {
  const gateway = await startGateway({
    dataDir: dir + "/gateway",
    port: 0,
    admin,
  });
  return { gateway, gwBase: gateway.url.replace(/\/$/, "") };
}

export async function gatewayLogin(base: string, username: string, password: string): Promise<string> {
  const res = await fetch(base + "/api/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password }),
  });
  if (!res.ok) throw new Error("gateway login failed: " + res.status + " " + (await res.text()));
  return res.headers.get("set-cookie")?.split(";")[0] ?? "";
}

export async function createGatewayUser(
  base: string,
  adminCookie: string,
  username: string,
  password: string,
  role: "owner" | "admin" | "member" | "viewer" = "member",
): Promise<{ id: string }> {
  const res = await fetch(base + "/api/auth/users", {
    method: "POST",
    headers: { "content-type": "application/json", cookie: adminCookie },
    body: JSON.stringify({ username, password, role }),
  });
  if (!res.ok) throw new Error("gateway create user failed: " + res.status + " " + (await res.text()));
  const data = (await res.json()) as { user: { id: string } };
  return data.user;
}
