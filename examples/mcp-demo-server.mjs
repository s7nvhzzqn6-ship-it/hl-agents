#!/usr/bin/env node
// hl 的示例 MCP server：stdio + 换行分隔的 JSON-RPC，不依赖任何第三方包。
//
// 用法（在 hl Web 端「全局设置 → MCP」里添加）：
//   transport: stdio
//   command:   node            （或 which node 的绝对路径）
//   args:      ["<仓库绝对路径>/examples/mcp-demo-server.mjs"]
//
// 自检（不启动 host 也能确认可用）：
//   node examples/mcp-demo-server.mjs --selftest

import readline from "node:readline";

const TOOLS = [
  {
    name: "now",
    description: "返回当前时间（ISO、本地时间与时区）。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "calc",
    description: "计算四则表达式，支持 + - * / % 和括号，例如 (1+2)*3。",
    inputSchema: {
      type: "object",
      properties: { expression: { type: "string", description: "要计算的表达式" } },
      required: ["expression"],
      additionalProperties: false,
    },
  },
  {
    name: "roll_dice",
    description: "掷骰子：返回 count 个 1..sides 的随机点数及总和。",
    inputSchema: {
      type: "object",
      properties: {
        sides: { type: "integer", description: "面数，默认 6" },
        count: { type: "integer", description: "个数，默认 1，最多 20" },
      },
      additionalProperties: false,
    },
  },
];

/** 只支持四则运算与括号的递归下降求值，避免使用 eval */
function evaluate(source) {
  const text = String(source).replace(/\s+/g, "");
  let index = 0;
  const peek = () => text[index] ?? "";

  function parseExpression() {
    let value = parseTerm();
    while (peek() === "+" || peek() === "-") {
      const operator = text[index++];
      const right = parseTerm();
      value = operator === "+" ? value + right : value - right;
    }
    return value;
  }

  function parseTerm() {
    let value = parseFactor();
    while (peek() === "*" || peek() === "/" || peek() === "%") {
      const operator = text[index++];
      const right = parseFactor();
      if (operator === "*") value *= right;
      else if (operator === "/") {
        if (right === 0) throw new Error("除数不能为 0");
        value /= right;
      } else {
        if (right === 0) throw new Error("取模的除数不能为 0");
        value %= right;
      }
    }
    return value;
  }

  function parseFactor() {
    if (peek() === "(") {
      index += 1;
      const value = parseExpression();
      if (peek() !== ")") throw new Error("缺少右括号");
      index += 1;
      return value;
    }
    if (peek() === "-") {
      index += 1;
      return -parseFactor();
    }
    const start = index;
    while (/[0-9.]/.test(peek())) index += 1;
    if (start === index) throw new Error("表达式包含不支持的字符");
    const value = Number(text.slice(start, index));
    if (!Number.isFinite(value)) throw new Error("数字格式不正确");
    return value;
  }

  const result = parseExpression();
  if (index !== text.length) throw new Error("表达式包含不支持的字符");
  if (!Number.isFinite(result)) throw new Error("结果不是有限数");
  return result;
}

function callTool(name, args) {
  if (name === "now") {
    const now = new Date();
    return JSON.stringify(
      {
        iso: now.toISOString(),
        local: now.toLocaleString("zh-CN", { hour12: false }),
        timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      null,
      2,
    );
  }
  if (name === "calc") {
    const expression = typeof args.expression === "string" ? args.expression : "";
    if (!expression.trim()) throw new Error("expression 不能为空");
    const value = evaluate(expression);
    return `${expression} = ${value}`;
  }
  if (name === "roll_dice") {
    const sides = Number.isInteger(args.sides) ? args.sides : 6;
    const count = Number.isInteger(args.count) ? args.count : 1;
    if (sides < 2 || sides > 1000) throw new Error("sides 需在 2..1000");
    if (count < 1 || count > 20) throw new Error("count 需在 1..20");
    const rolls = Array.from({ length: count }, () => 1 + Math.floor(Math.random() * sides));
    const total = rolls.reduce((sum, value) => sum + value, 0);
    return JSON.stringify({ sides, rolls, total }, null, 2);
  }
  throw new Error("未知工具：" + name);
}

function handle(message) {
  const { id, method, params } = message;
  if (method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "hl-demo", version: "1.0.0" },
      },
    };
  }
  if (method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }
  if (method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: TOOLS } };
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments ?? {};
    try {
      const text = callTool(name, args);
      return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } };
    } catch (error) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: String(error?.message ?? error) }],
          isError: true,
        },
      };
    }
  }
  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: "method not found: " + method },
  };
}

if (process.argv.includes("--selftest")) {
  const list = handle({ id: 1, method: "tools/list" });
  const calc = handle({
    id: 2,
    method: "tools/call",
    params: { name: "calc", arguments: { expression: "(1+2)*3" } },
  });
  process.stdout.write(
    JSON.stringify(
      {
        tools: list.result.tools.map((tool) => tool.name),
        calc: calc.result.content[0].text,
        node: process.version,
      },
      null,
      2,
    ) + "\n",
  );
  process.exit(0);
}

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  // 通知（无 id）不需要响应
  if (message.id === undefined || message.id === null) return;
  process.stdout.write(JSON.stringify(handle(message)) + "\n");
});
