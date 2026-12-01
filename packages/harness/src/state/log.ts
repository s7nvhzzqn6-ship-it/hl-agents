import { appendFileSync, mkdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type Logger = (event: Record<string, unknown>) => void;

export function logDirectory(): string {
  const home = process.env.HL_HOME
    ? path.resolve(process.env.HL_HOME)
    : path.join(os.homedir(), ".hl");
  return path.join(home, "logs");
}

export function createFileLogger(directory = logDirectory()): Logger {
  let ready = false;
  const file = path.join(directory, `hl-${new Date().toISOString().slice(0, 10)}.jsonl`);

  return (event: Record<string, unknown>): void => {
    try {
      if (!ready) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        ready = true;
      }
      appendFileSync(file, JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n", {
        mode: 0o600,
      });
    } catch {
      // 日志失败不影响主流程
    }
  };
}

export function createStderrLogger(): Logger {
  return (event: Record<string, unknown>): void => {
    process.stderr.write(JSON.stringify({ ts: new Date().toISOString(), ...event }) + "\n");
  };
}
