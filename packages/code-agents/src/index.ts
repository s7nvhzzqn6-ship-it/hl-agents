export { adapterFor, IMPLEMENTED_PROVIDERS, isProvider, listAdapters } from "./adapters.ts";
export type { CodeAgentAdapter } from "./adapters.ts";

export { AuthRequiredError, CodeAgentClient } from "./acp/client.ts";
export type {
  CodeAgentClientOptions,
  NewSessionResult,
  PromptResult,
} from "./acp/client.ts";

export { allowAllPolicy, describeRequest, readOnlyPolicy, toolNameOf } from "./acp/permission.ts";
export type {
  ApprovalPolicy,
  AuditSink,
  PermissionDecision,
  PermissionRequest,
} from "./acp/permission.ts";

export { createWorkspaceFs } from "./acp/fs.ts";

export {
  anyInstalling,
  binaryPath,
  CODE_AGENTS_HOME,
  ensureInstallHome,
  installAdapter,
  isInstalling,
  listProviderViews,
  markAuthOk,
  markNeedsAuth,
  probeAdapter,
  probeAdapterBinary,
} from "./install.ts";
export type { InstallProgress, InstallResult, ProbeResult } from "./install.ts";

export { collectChanges, ensureGitRepo, isGitRepo, snapshotRepo } from "./git.ts";
export type { RepoChanges, RepoSnapshot } from "./git.ts";

export { CodeAgentSessionStore } from "./session.ts";
export type { StoredSession, StoredUsage } from "./session.ts";
// listRuns / readRun 是实例方法，随类一起导出（见上面的 CodeAgentSessionStore 导出）

export {
  acquireWorkspaceAttach,
  activeTaskFor,
  createCodeAgentTools,
  isWorkspaceAttached,
  releaseWorkspaceAttach,
  resetCodeAgentLocks,
} from "./tools.ts";
export type { CodeAgentClientLike, CodeAgentToolsOptions } from "./tools.ts";

export { attachSession } from "./attach.ts";
export type { AttachedSession, AttachOptions } from "./attach.ts";

export {
  CodeAgentConfigStore,
  configEnv,
  configView,
  normalizeProviderConfig,
} from "./config.ts";
