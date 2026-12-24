import { useEffect, useState } from "react";
import { GatewayPanel, type GatewayPanelView } from "../../gateway-panel.tsx";
import type { GatewaySocialController } from "../use-gateway-social.ts";

/** 「连接」一级页：好友与私聊直接嵌入工作区；其他连接配置由侧栏进入各自独立页面。 */
export function ConnectionsPage({
  social,
  initialFriendId,
}: {
  social: GatewaySocialController;
  /** `?dm=<userId>` 深链或路由参数：就绪后直接打开对应私聊。 */
  initialFriendId?: string;
}) {
  const [view, setView] = useState<GatewayPanelView>({ kind: "friends" });

  useEffect(() => {
    if (social.status === "unconfigured" || social.status === "signed-out") {
      setView({ kind: "friends" });
      return;
    }
    if (social.status !== "ready") return;
    if (!initialFriendId) {
      setView((current) => (current.kind === "friends" ? current : { kind: "friends" }));
      return;
    }
    const friend = social.friends.find((entry) => entry.user.id === initialFriendId);
    if (!friend) return;
    setView((current) =>
      current.kind === "dm" && current.friend.user.id === friend.user.id
        ? current
        : { kind: "dm", friend },
    );
  }, [initialFriendId, social.status, social.friends]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col">
      <GatewayPanel
        embedded
        social={social}
        view={view}
        onClose={() => undefined}
        onOpenFriends={() => setView({ kind: "friends" })}
        onOpenDm={(friend) => setView({ kind: "dm", friend })}
      />
    </div>
  );
}
