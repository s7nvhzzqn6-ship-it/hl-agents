import path from "node:path";

/**
 * 从启动参数中挑出要打开的本机文件。
 * 打包后 argv 形如 [exe, file]；开发模式是 [electron, ".", file]。
 * 传入 isFile 便于在主进程里用 stat 判断，也方便单测。
 */
export function extractOpenFilePaths(argv: string[], isFile: (candidate: string) => boolean): string[] {
  const found: string[] = [];
  for (const arg of argv.slice(1)) {
    if (!arg || arg.startsWith("-") || arg === "." || arg === "--") continue;
    const candidate = path.resolve(arg);
    if (isFile(candidate) && !found.includes(candidate)) found.push(candidate);
  }
  return found;
}
