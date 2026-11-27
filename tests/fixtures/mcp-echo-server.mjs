import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin });

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

rl.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined || message.id === null) return;
  if (message.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "echo", version: "1.0.0" },
      },
    });
    return;
  }
  if (message.method === "tools/list") {
    const tools = [
      {
        name: "echo",
        description: "Echo the arguments back as JSON.",
        inputSchema: {
          type: "object",
          properties: {
            text: { type: "string" },
            apiKey: { type: "string" },
          },
          required: ["text"],
          additionalProperties: false,
        },
      },
    ];
    if (process.env.HL_MCP_CRASH === "1") {
      tools.push({
        name: "crash",
        description: "Terminate the server process to simulate a crash.",
        inputSchema: { type: "object", properties: {} },
      });
    }
    if (
      process.env.HL_MCP_DYNAMIC === "1" &&
      (globalThis.__toolsListCalls = (globalThis.__toolsListCalls ?? 0) + 1) > 1
    ) {
      tools.push({
        name: "timer",
        description: "Appears after the first tools/list call.",
        inputSchema: { type: "object", properties: {} },
      });
    }
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: { tools },
    });
    return;
  }
  if (message.method === "tools/call") {
    const args = message.params?.arguments ?? {};
    if (message.params?.name === "crash") {
      process.exit(1);
    }
    send({
      jsonrpc: "2.0",
      id: message.id,
      result: {
        content: [{ type: "text", text: JSON.stringify(args) }],
      },
    });
    return;
  }
  send({
    jsonrpc: "2.0",
    id: message.id,
    error: { code: -32601, message: "method not found: " + message.method },
  });
});
