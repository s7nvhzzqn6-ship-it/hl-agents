import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { app } from "electron";

/**
 * 用 Electron 主进程 spawn 的 CGEvent 注入器执行键鼠动作。
 * 关键点：主进程（及它 fork 的子进程）继承 app 的 TCC 辅助功能授权，
 * 而嵌在 utilityProcess 里直接 post 的 CGEvent 会被系统静默丢弃。
 */
export function injectMacInput(action: Record<string, unknown>): { ok: boolean; error?: string; [key: string]: unknown } {
  try {
    const dir = join(app.getPath("userData"), "computer");
    mkdirSync(dir, { recursive: true });
    const bin = join(dir, "hl-mac-input");
    const src = join(dir, "hl-mac-input.swift");

    // 源码来自打包资源或仓库 resources
    const bundledSources = [
      join(process.resourcesPath ?? "", "mac-input.swift"),
      join(app.getAppPath(), "apps/desktop/resources/mac-input.swift"),
      join(app.getAppPath(), "resources/mac-input.swift"),
    ];
    const source = bundledSources.find((p) => existsSync(p));
    if (!source) return { ok: false, error: "找不到 mac-input.swift 资源" };
    const sourceText = readFileSync(source, "utf8");
    if (!existsSync(src) || readFileSync(src, "utf8") !== sourceText) {
      writeFileSync(src, sourceText, "utf8");
    }
    if (!existsSync(bin) || statSync(src).mtimeMs > statSync(bin).mtimeMs) {
      const compiled = spawnSync("swiftc", ["-O", src, "-o", bin], { encoding: "utf8", timeout: 120000 });
      if (compiled.status !== 0 || !existsSync(bin)) {
        return { ok: false, error: "swiftc 编译失败：" + (compiled.stderr || "").trim().slice(0, 300) };
      }
    }
    const encoded = Buffer.from(JSON.stringify(action), "utf8").toString("base64");
    const result = spawnSync(bin, [encoded], { encoding: "utf8", timeout: 10000 });
    if (result.status !== 0) return { ok: false, error: (result.stderr || "注入器退出异常").trim().slice(0, 300) };
    const line = (result.stdout || "").trim().split(/\r?\n/).filter(Boolean).pop() ?? "";
    const parsed = JSON.parse(line) as Record<string, unknown>;
    if (parsed && typeof parsed.ok === "boolean") return parsed as { ok: boolean; error?: string; [key: string]: unknown };
    return { ok: false, error: "注入器返回格式错误" };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
