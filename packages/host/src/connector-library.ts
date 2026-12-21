// 已迁至 @hl/domain-bots，此处显式重导出保持 host 引用兼容。
export {
  ConnectorLibraryError,
  parseConnectorSource,
  parseConnectorPackage,
  ConnectorLibrary,
} from "@hl/domain-bots";
export type {
  ConnectorSourceKind,
  ConnectorKind,
  ConnectorSourceSpec,
  ConnectorToolSpec,
  ConnectorRuntimeSpec,
  ConnectorPackage,
  ConnectorRecord,
  ConnectorManifest,
  ConnectorCallInput,
  ConnectorCallResult,
  ConnectorPendingMessage,
  ConnectorNotifyInput,
  ConnectorNotifyResult,
  ConnectorBridgeStatus,
  ConnectorChangeHandler,
  ConnectorLibraryOptions,
} from "@hl/domain-bots";
