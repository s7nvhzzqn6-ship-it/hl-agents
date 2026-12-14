import type { WorkspaceEnvironment } from "../tools/wsl.ts";
import { getRemoteConnections, type ResolvedRemoteConnection } from "./connection.ts";
import { SftpWorkspaceFs } from "./fs.ts";
import { localWorkspaceFs } from "./local.ts";
import type { WorkspaceFs } from "./types.ts";

export {
  RemoteConnectionManager,
  getRemoteConnections,
  setRemoteConnections,
  shellQuote,
  expandRemoteHome,
  REMOTE_PATH_PREFIX,
  NPM_BIN_PROBE,
  type RemoteClientFactory,
  type RemoteConnectionManagerOptions,
} from "./connection.ts";
export type { ExecResult, ResolvedRemoteConnection } from "./connection.ts";
export { SftpWorkspaceFs } from "./fs.ts";
export { LocalWorkspaceFs, localWorkspaceFs } from "./local.ts";
export type { FsDirent, FsStats, RemoteExecStream, RemoteShellStream, WorkspaceFs } from "./types.ts";

/**
 * 按运行环境解析出工具应使用的文件系统。
 * - windows / wsl：本地 fs（wsl 的 workspace 为 UNC 路径）
 * - remote：SFTP fs，连接由 ResolvedRemoteConnection 提供
 */
export function workspaceFsFor(
  environment: WorkspaceEnvironment,
  remote?: ResolvedRemoteConnection,
): WorkspaceFs {
  if (environment === "remote") {
    if (!remote) throw new Error("remote workspace requires a resolved connection");
    const manager = getRemoteConnections();
    return new SftpWorkspaceFs(() => manager.sftp(remote));
  }
  return localWorkspaceFs;
}

/**
 * 从「按需解析连接」的函数创建 SFTP fs。
 * 凭证在首次文件操作时才解析；适合 runtime 同步创建、连接异步解析的场景。
 */
export function remoteFsFromResolver(
  resolve: () => Promise<ResolvedRemoteConnection | undefined>,
): WorkspaceFs {
  const manager = getRemoteConnections();
  return new SftpWorkspaceFs(async () => {
    const config = await resolve();
    if (!config) throw new Error("remote connection is not configured");
    return await manager.sftp(config);
  });
}
