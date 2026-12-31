import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { fileURLToPath } from "node:url";

// Node 22.18+ / 25 默认拒绝剥离 node_modules 下的 TypeScript。
// 工作区包在 tsconfig 里走 paths 指向源码，这里让运行时做同样的解析。
const paths = {
  "@hl/ai": "ai/src/index.ts",
  "@hl/agent-core": "agent-core/src/index.ts",
  "@hl/harness": "harness/src/index.ts",
  "@hl/code-agents": "code-agents/src/index.ts",
  "@hl/host": "host/src/index.ts",
  "@hl/gateway": "gateway/src/index.ts",
  "@hl/contracts": "contracts/src/index.ts",
  "@hl/transport": "transport/src/index.ts",
  "@hl/domain-bots": "domain-bots/src/index.ts",
  "@hl/domain-memory": "domain-memory/src/index.ts",
  "@hl/domain-intelligence": "domain-intelligence/src/index.ts",
  "@hl/domain-automation": "domain-automation/src/index.ts",
  "@hl/domain-security": "domain-security/src/index.ts",
  "@hl/domain-auth": "domain-auth/src/index.ts",
  "@hl/domain-observability": "domain-observability/src/index.ts",
  "@hl/capabilities": "capabilities/src/index.ts",
  "@hl/orchestration": "orchestration/src/index.ts",
  "@hl/plugin-sdk": "plugin-sdk/src/index.ts",
  "@hl/plugin-smart-home": "plugin-smart-home/src/index.ts",
  "@hl/client": "client/src/index.ts",
  "@hl/client/core": "client/src/core/index.ts",
  "@hl/client-next": "client-next/src/index.ts",
};

const packagesRoot = new URL("../packages/", import.meta.url);

registerHooks({
  resolve(specifier, context, nextResolve) {
    const source = paths[specifier];
    return source
      ? nextResolve(new URL(source, packagesRoot).href, context)
      : nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (/\.(py|ps1|cs|swift)$/.test(url)) {
      return {
        format: "module",
        shortCircuit: true,
        source: "export default " + JSON.stringify(readFileSync(fileURLToPath(url), "utf8")) + ";",
      };
    }
    return nextLoad(url, context);
  },
});
