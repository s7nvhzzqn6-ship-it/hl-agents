import { useEffect, useState } from "react";
import { GatewayPanel, type GatewayPanelView } from "../../gateway-panel.tsx";
import type { GatewaySocialController } from "../use-gateway-social.ts";

/** 「连接」一级页：好友与私聊直接嵌入工作区，其余连接配置从侧栏进入全局设置。 */
export function ConnectionsPage({ social }: { social: GatewaySocialController }) {
  const [view, setView] = useState<GatewayPanelView>({ kind: "friends" });

  useEffect(() => {
    if (social.status === "unconfigured" || social.status === "signed-out") {
      setView({ kind: "friends" });
    }
  }, [social.status]);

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
