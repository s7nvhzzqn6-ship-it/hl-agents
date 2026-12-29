import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const source = path.join(root, "packages/client-next/src/ui/design/tokens.css");
const target = path.join(root, "packages/gateway/public/gateway-assets/tokens.css");

if (process.argv.includes("--write")) {
  const content = await readFile(source, "utf8");
  await writeFile(target, content, "utf8");
  console.log("Gateway tokens synced from packages/client-next/src/ui/design/tokens.css");
  process.exit(0);
}

const [a, b] = await Promise.all([readFile(source, "utf8"), readFile(target, "utf8")]);
if (a !== b) {
  console.error(
    "Gateway tokens.css 与桌面端 tokens.css 不一致。\n" +
      "请运行 `pnpm tokens:sync` 同步：\n" +
      "  source: packages/client-next/src/ui/design/tokens.css\n" +
      "  target: packages/gateway/public/gateway-assets/tokens.css",
  );
  process.exit(1);
}
console.log("Gateway tokens.css 与桌面端保持一致");
