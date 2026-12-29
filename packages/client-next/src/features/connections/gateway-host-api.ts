import type { GatewayHostView } from "@hl/contracts";

/**
 * 设置主电脑。Gateway 已提供 POST /api/hosts/:id/home，但共享 gatewayApi 尚未封装，
 * 这里按同一 Gateway 错误格式直连同源代理，避免修改共享 core 文件。
 */
export async function setHomeHost(hostId: string): Promise<{
  host: GatewayHostView;
  homeHostId?: string;
}> {
  // Gateway-only `/gateway-api` path: intentionally stays on native fetch (not host-transport eligible).
  const res = await fetch(`/gateway-api/api/hosts/${encodeURIComponent(hostId)}/home`, {
    method: "POST",
    credentials: "same-origin",
  });
  const text = await res.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const error = (data as { error?: { message?: string } } | null)?.error;
    throw new Error(error?.message ?? "设置主电脑失败");
  }
  if (!data || typeof data !== "object") throw new Error("设置主电脑返回了无效响应");
  return data as { host: GatewayHostView; homeHostId?: string };
}
