export { adapterFor, IMPLEMENTED_PROVIDERS, isProvider, listAdapters } from "./adapters.ts";
export type { CodeAgentAdapter } from "./adapters.ts";

export {
  agentRuntimeEnv,
  agentSpawnSpec,
  quoteForShell,
  resolveAgentRuntimeEnv,
  runAgentCommand,
  runtimePath,
  toLinuxPath,
  wslAgentsHome,
  wslHome,
} from "./wsl-runtime.ts";
export type { AgentRunResult, AgentRuntimeEnv, AgentSpawnSpec } from "./wsl-runtime.ts";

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
  agentsHome,
  anyInstalling,
  binaryPath,
  CODE_AGENTS_HOME,
  ensureInstallHome,
  ensurePiMcpAdapter,
  installAdapter,
  isInstalling,
  isUpdating,
  latestPackageVersion,
  listProviderViews,
  markAuthOk,
  markNeedsAuth,
  piMcpAdapterEntry,
  preflightCodeAgent,
  probeAdapter,
  probeAdapterBinary,
  updateAdapter,
} from "./install.ts";
export type {
  CodeAgentPreflightResult,
  InstallProgress,
  InstallResult,
  ProbeResult,
  UpdateProgress,
  UpdateResult,
} from "./install.ts";

export { collectChanges, ensureGitRepo, gitDiff, gitStatus, isGitRepo, snapshotRepo } from "./git.ts";
export type { GitStatusChange, GitStatusResult, RepoChanges, RepoSnapshot } from "./git.ts";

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
  DEFAULT_PI_MODEL,
  normalizeProviderConfig,
  piFallbackModel,
  resolveExecutorModel,
  resolvePiModelId,
} from "./config.ts";
