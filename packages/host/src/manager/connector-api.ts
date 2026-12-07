import type { ConnectorUpdateView, ConnectorView } from "@hl/protocol";
import type { ConnectorLibrary } from "../connector-library.ts";
import { BotSettingsStore } from "../settings.ts";
import type { BotRegistry } from "../bots.ts";
import type { ConversationStore } from "../store.ts";

type ConnectorToolPackage = { id: string };

interface Ctx {
  connectors: ConnectorLibrary;
  connectorPackagesCache: ConnectorToolPackage[];
  registry: BotRegistry;
  store: ConversationStore;
  model: string;
  maxContextChars: number;
  defaults: { workspace: string; maxSteps: number; maxToolCalls: number };
  refreshConnectorPackages(): Promise<void>;
  rebuildRuntimesFor(botIds: Iterable<string>): Promise<void>;
  botsAffectedByConnector(id?: string): string[];
  withConnectorBotCounts(views: ConnectorView[]): Promise<ConnectorView[]>;
}

/** 连接器：安装/启用/信任/更新，以及 bridge 的配对与通知。 */
export const connectorApi = {
  async withConnectorBotCounts(this: Ctx, views: ConnectorView[]): Promise<ConnectorView[]> {
    const available = new Set(this.connectorPackagesCache.map((pkg) => pkg.id));
    const counts = new Map<string, number>();
    for (const definition of await this.registry.list()) {
      const profile = await new BotSettingsStore(this.store.root, definition.id).load({
        schemaVersion: 1,
        name: definition.name,
        workspace: this.defaults.workspace,
        model: this.model,
        maxSteps: this.defaults.maxSteps,
        maxToolCalls: this.defaults.maxToolCalls,
        contextChars: this.maxContextChars,
        reasoningEffort: "auto",
      });
      const enabled =
        profile.enabledConnectors === undefined
          ? available
          : new Set(profile.enabledConnectors.filter((id) => available.has(id)));
      for (const id of enabled) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    return views.map((view) => ({ ...view, botCount: counts.get(view.id) ?? 0 }));
  },

  async connectorView(this: Ctx, includeToken = false): Promise<ConnectorView[]> {
    return await this.withConnectorBotCounts(await this.connectors.view({ includeToken }));
  },

  async connectorLocalDirs(this: Ctx, ): Promise<string[]> {
    return await this.connectors.localDirs();
  },

  async connectorInstall(this: Ctx, input: {
    url: string;
    ref?: string;
    subdir?: string;
    confirm?: boolean;
  }): Promise<{
    connectors: ConnectorView[];
    warnings: string[];
    skipped?: Array<{ id: string; reason: string }>;
  }> {
    const result = await this.connectors.install(input);
    if (input.confirm) {
      await this.refreshConnectorPackages();
      await this.rebuildRuntimesFor(this.botsAffectedByConnector());
    }
    return { ...result, connectors: await this.withConnectorBotCounts(result.connectors) };
  },

  async connectorAddLocalDir(this: Ctx, dir: string): Promise<ConnectorView[]> {
    const views = await this.connectors.addLocalDir(dir);
    await this.refreshConnectorPackages();
    await this.rebuildRuntimesFor(this.botsAffectedByConnector());
    return await this.withConnectorBotCounts(views);
  },

  async connectorRemoveLocalDir(this: Ctx, dir: string): Promise<ConnectorView[]> {
    const views = await this.connectors.removeLocalDir(dir);
    await this.refreshConnectorPackages();
    await this.rebuildRuntimesFor(this.botsAffectedByConnector());
    return await this.withConnectorBotCounts(views);
  },

  async connectorSetEnabled(this: Ctx, id: string, enabled: boolean): Promise<ConnectorView[]> {
    const views = await this.connectors.setEnabled(id, enabled);
    await this.refreshConnectorPackages();
    await this.rebuildRuntimesFor(this.botsAffectedByConnector(id));
    return await this.withConnectorBotCounts(views);
  },

  async connectorSetTrusted(this: Ctx, id: string, trusted: boolean): Promise<ConnectorView[]> {
    const views = await this.connectors.setTrusted(id, trusted);
    await this.refreshConnectorPackages();
    await this.rebuildRuntimesFor(this.botsAffectedByConnector(id));
    return await this.withConnectorBotCounts(views);
  },

  async connectorRotateToken(this: Ctx, ): Promise<ConnectorView[]> {
    await this.connectors.rotateToken();
    return await this.withConnectorBotCounts(await this.connectors.view({ includeToken: true }));
  },

  async connectorCheckUpdates(this: Ctx, ): Promise<ConnectorUpdateView[]> {
    return await this.connectors.checkUpdates();
  },

  async connectorUpdate(this: Ctx, id: string, force = false): Promise<ConnectorView> {
    const view = await this.connectors.update(id, force);
    await this.refreshConnectorPackages();
    await this.rebuildRuntimesFor(this.botsAffectedByConnector(id));
    const [counted] = await this.withConnectorBotCounts([view]);
    return counted ?? view;
  },

  async connectorRollback(this: Ctx, id: string): Promise<ConnectorView> {
    const view = await this.connectors.rollback(id);
    await this.refreshConnectorPackages();
    await this.rebuildRuntimesFor(this.botsAffectedByConnector(id));
    const [counted] = await this.withConnectorBotCounts([view]);
    return counted ?? view;
  },

  async connectorUninstall(this: Ctx, id: string): Promise<void> {
    await this.connectors.uninstall(id);
    await this.refreshConnectorPackages();
    await this.rebuildRuntimesFor(this.botsAffectedByConnector(id));
  },

  connectorVerifyBridgeToken(this: Ctx, header: string | undefined): boolean {
    return this.connectors.verifyBridgeToken(header);
  },

  connectorBridgeHello(this: Ctx, machine?: string): { sessionId: string; connected: boolean } {
    return this.connectors.bridgeHello(machine);
  },

  async connectorBridgePoll(this: Ctx, sessionId: string, timeoutMs?: number) {
    return await this.connectors.bridgePoll(sessionId, timeoutMs);
  },

  async connectorSendNotify(this: Ctx, input: { title: string; message: string }) {
    return await this.connectors.sendNotify(input);
  },
};

export type ConnectorApi = {
  [K in keyof typeof connectorApi]: (...args: Parameters<(typeof connectorApi)[K]>) => ReturnType<(typeof connectorApi)[K]>;
};
