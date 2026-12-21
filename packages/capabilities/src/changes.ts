import type { HostEvent, WorkspaceEnvironment } from "@hl/contracts";

/** 能力种类：新增能力在此登记 */
export type CapabilityKind = "mcp" | "skill" | "connector" | "plugin";

/** 能力变更描述（控制面与节点之间传递的契约） */
export interface CapabilityChange {
  kind: CapabilityKind;
  /** 能力项标识（server 名 / 技能名 / 连接器 id / 插件 id）；省略表示整类变化 */
  id?: string;
  action: "created" | "updated" | "removed" | "toggled" | "refreshed" | "installed" | "uninstalled" | "enabled" | "disabled" | "status" | "token";
  env?: WorkspaceEnvironment;
}

/** 协调器选项契约（rebuild/broadcast 由宿主注入） */
export interface CapabilityCoordinatorOptions {
  rebuild: (botIds: Iterable<string>) => void | Promise<void>;
  broadcast: (event: HostEvent) => void;
  debounceMs?: number;
}

function connectorActionOf(action: CapabilityChange["action"]): "enabled" | "disabled" | "token" | "status" {
  if (action === "installed" || action === "created" || action === "toggled" || action === "updated") return "enabled";
  if (action === "uninstalled" || action === "removed") return "disabled";
  if (action === "token") return "token";
  return "status";
}

/** 把能力变更转成对外广播的 HostEvent；集中类型映射，避免各 API 各写一套 */
export function hostEventForChange(change: CapabilityChange): HostEvent | null {
  const { kind, id, action } = change;
  switch (kind) {
    case "mcp":
      return { type: "mcp.changed", action: action === "installed" ? "created" : action === "uninstalled" ? "removed" : (action as "created" | "updated" | "removed" | "toggled" | "restarted" | "refreshed") };
    case "skill":
      return { type: "skill.changed", id: id ?? "", action: action as "installed" | "removed" | "updated" | "refreshed" };
    case "connector":
      return { type: "connector.changed", action: connectorActionOf(action) };
    case "plugin":
      return { type: "plugin.changed", id, action: action as "installed" | "removed" | "updated" | "refreshed" };
    default:
      return null;
  }
}
