import type { WorkspaceEnvironment } from "@hl/contracts";

export interface WorkspaceEnvOption {
  env: WorkspaceEnvironment;
  label: string;
}

export function nativeEnvLabel(platform?: string): string {
  if (platform === "darwin") return "macOS";
  if (platform === "linux") return "Linux";
  if (platform === "win32") return "Windows";
  return "本机";
}

export function workspaceEnvShortLabel(env: WorkspaceEnvironment, platform?: string): string {
  if (env === "remote") return "远端";
  return env === "wsl" ? "WSL" : nativeEnvLabel(platform);
}

/** 只返回宿主真正可用的环境：非 Windows 不出现 WSL；remote 默认可用。 */
export function workspaceEnvOptions(
  platform?: string,
  wslSupported?: boolean,
  remoteSupported?: boolean,
): WorkspaceEnvOption[] {
  const options: WorkspaceEnvOption[] = [{ env: "windows", label: nativeEnvLabel(platform) }];
  if (platform === "win32" && wslSupported) options.push({ env: "wsl", label: "WSL · Linux" });
  if (remoteSupported !== false) options.push({ env: "remote", label: "远端目录 · SSH" });
  return options;
}

export function workspacePathPlaceholder(
  env: WorkspaceEnvironment,
  platform?: string,
  kind: "project" | "skills" | "directory" = "project",
): string {
  if (env === "wsl" || env === "remote") return kind === "directory" ? "/home/you" : `/home/you/${kind}`;
  if (platform === "darwin") return kind === "directory" ? "/Users/you" : `/Users/you/${kind}`;
  if (platform === "linux") return kind === "directory" ? "/home/you" : `/home/you/${kind}`;
  if (platform === "win32") {
    if (kind === "skills") return "D:\\path\\to\\skills";
    if (kind === "project") return "D:\\path\\to\\workspace";
    return "D:\\path";
  }
  return kind === "directory" ? "/path/to" : `/path/to/${kind}`;
}

export function workspaceEnvHint(env: WorkspaceEnvironment, platform?: string): string {
  if (env === "remote") {
    return "远端目录：逻辑仍在本地执行；填写远端服务器上的绝对路径，文件与命令经 SSH 执行。";
  }
  if (env === "wsl") return "填写或选择 WSL 中的 Linux 绝对路径，命令在 WSL Linux 环境执行。";
  if (platform === "darwin") return "填写或选择 macOS 绝对路径，命令直接在本机执行。";
  if (platform === "linux") return "填写或选择 Linux 绝对路径，命令直接在本机执行。";
  if (platform === "win32") return "填写或选择 Windows 绝对路径，命令使用 Git Bash 执行。";
  return "填写或选择宿主机上的绝对路径，命令在本机执行。";
}
