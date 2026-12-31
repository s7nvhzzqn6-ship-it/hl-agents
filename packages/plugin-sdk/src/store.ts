import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

let tempCounter = 0;

/** 读取 JSON 文件；不存在或损坏时返回 defaults() 的结果 */
export async function readJsonFile<T>(file: string, defaults: () => T): Promise<T> {
  try {
    const raw = await readFile(file, "utf8");
    return JSON.parse(raw) as T;
  } catch {
    return defaults();
  }
}

/** 原子写 JSON：先写同目录临时文件再 rename，避免写一半崩溃留下半截文件 */
export async function writeJsonFileAtomic(file: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.${++tempCounter}.tmp`;
  await writeFile(temp, JSON.stringify(value, null, 2), "utf8");
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await rename(temp, file);
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

/** 简单的 JSON 状态文件封装；同一实例上的 update 串行执行 */
export class PluginJsonStore<T> {
  private chain: Promise<unknown> = Promise.resolve();
  private cache: T | undefined;
  private readonly file: string;
  private readonly defaults: () => T;

  constructor(file: string, defaults: () => T) {
    this.file = file;
    this.defaults = defaults;
  }

  async load(): Promise<T> {
    if (this.cache === undefined) this.cache = await readJsonFile(this.file, this.defaults);
    return this.cache;
  }

  async save(value: T): Promise<void> {
    this.cache = value;
    await writeJsonFileAtomic(this.file, value);
  }

  /** 串行更新：mutator 可以直接修改 draft 或返回新值；返回落盘后的值 */
  update(mutator: (draft: T) => T | void): Promise<T> {
    const run = async (): Promise<T> => {
      const current = await this.load();
      const draft = structuredClone(current);
      const next = mutator(draft);
      const value = next === undefined ? draft : next;
      await this.save(value);
      return value;
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }
}
