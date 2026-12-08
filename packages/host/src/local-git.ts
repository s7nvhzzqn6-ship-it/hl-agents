/**
 * 记忆和知识库是本机仓库，不能继承用户的全局 Git 配置。
 * commit.gpgsign 会让提交去等 SSH/GPG 签名，超时后基线提交丢失；
 * core.fsmonitor 会让 status 去等编辑器的文件监视。
 */
export function localGitConfig(): string[] {
  return [
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.untrackedCache=false",
  ];
}

export function transientGitError(error: unknown): boolean {
  const err = error as { message?: string; signal?: string; killed?: boolean };
  if (err.killed || err.signal === "SIGTERM" || err.signal === "SIGKILL") return true;
  const message = err.message ?? String(error);
  return /index\.lock|Unable to create|timed out|Resource temporarily unavailable/i.test(message);
}
