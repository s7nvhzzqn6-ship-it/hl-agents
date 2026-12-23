import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { parseRunLog } from "../../packages/client/src/ui/code-agent/run-log.ts";
import {
  buildConfig,
  commandLine,
  draftFrom,
  emptyDraft,
  parsePairs,
  splitList,
} from "../../packages/client/src/ui/mcp/draft.ts";
import { topMcpOverlay } from "../../packages/client/src/ui/mcp/overlays.ts";
import { formatHexDump, hexRows, inspectPacket, parsePcap } from "../../packages/client/src/ui/app/pcap.ts";
import { botIdFromArtifactUrl, cleanAssistantMarkdown, collectArtifacts, resolveWorkspaceMedia } from "../../packages/client/src/ui/app/artifacts.ts";
import { artifactKind, artifactKindLabel } from "../../packages/client/src/ui/app/artifact-kinds.ts";
import { normalizeModelDraft, PROACTIVE_MODEL_MAX_LENGTH } from "../../packages/client/src/ui/proactive-model.ts";
import {
  parseDelegationTask,
  splitDelegationDetail,
} from "../../packages/client/src/ui/app/delegation-detail.ts";
import { extractOpenFilePaths } from "../../apps/desktop/src/open-file.ts";
import { parseToolData, showToolDataList } from "@hl/contracts";
import { errorLabel } from "../../packages/client/src/ui/bot-settings/tool-labels.ts";
import {
  blockedCategoryLabel,
  completedOpsLine,
  userFacingError,
} from "../../packages/host/src/manager/turn-runner.ts";

test("mcp overlay: Escape 从草稿、导入、预设再到详情", () => {
  const none = { draft: false, importOpen: false, catalogOpen: false, detail: false };
  assert.equal(topMcpOverlay(none), null);
  assert.equal(topMcpOverlay({ ...none, detail: true }), "detail");
  assert.equal(topMcpOverlay({ ...none, detail: true, catalogOpen: true }), "catalog");
  assert.equal(
    topMcpOverlay({ ...none, detail: true, catalogOpen: true, importOpen: true }),
    "import",
  );
  assert.equal(
    topMcpOverlay({ draft: true, importOpen: true, catalogOpen: true, detail: true }),
    "draft",
  );
});

test("ui run-log: 合并流式片段、挂载工具结果并过滤协议噪音", () => {
  const raw = [
    JSON.stringify({
      update: { sessionUpdate: "task_brief", text: "## 目标\n修复登录" },
    }),
    JSON.stringify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "你" } }),
    JSON.stringify({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "好" } }),
    JSON.stringify({ sessionUpdate: "tool_call", toolCallId: "t1", title: "运行测试" }),
    JSON.stringify({
      sessionUpdate: "tool_call_update",
      toolCallId: "t1",
      status: "completed",
      content: [{ type: "text", text: "5 passed" }],
    }),
    JSON.stringify({ sessionUpdate: "usage_update", used: 1200, size: 200_000 }),
    JSON.stringify({ sessionUpdate: "available_commands_update" }),
    "plain noise",
  ].join("\n");

  const entries = parseRunLog(raw);
  assert.equal(entries[0]?.kind, "goal");
  assert.match(entries[0]?.text ?? "", /修复登录/);
  assert.equal(entries[1]?.kind, "message");
  assert.equal(entries[1]?.text, "你好", "连续 message chunk 应合并");
  assert.equal(entries[2]?.kind, "tool");
  assert.equal(entries[2]?.detail, "5 passed");
  assert.equal(entries[2]?.status, "done");
  assert.equal(entries[3]?.kind, "usage");
  assert.match(entries[3]?.text ?? "", /1,200/);
  assert.equal(entries[4]?.kind, "raw");
  assert.equal(entries[4]?.text, "plain noise");
});

test("ui run-log: 找不到工具卡片的输出单独成条，失败状态保留", () => {
  const raw = [
    JSON.stringify({
      sessionUpdate: "tool_call_update",
      toolCallId: "missing",
      status: "failed",
      content: [{ type: "text", text: "boom" }],
    }),
    JSON.stringify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "想" } }),
    JSON.stringify({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "一下" } }),
  ].join("\n");
  const entries = parseRunLog(raw);
  assert.equal(entries[0]?.kind, "result");
  assert.match(entries[0]?.text ?? "", /boom/);
  assert.equal(entries[1]?.kind, "thought");
  assert.equal(entries[1]?.text, "想一下");
});

test("ui mcp draft: stdio 配置只带非空字段并解析列表", () => {
  const draft = {
    ...emptyDraft(),
    name: "local-echo",
    command: "node",
    args: "server.mjs\n--flag",
    env: "TOKEN=abc\nIGNORED\nEMPTY=",
    cwd: " /tmp/demo ",
    timeoutMs: "15000",
    allowTools: "read, write\nsearch",
    denyTools: "bash，delete",
    allowDestructive: false,
    allowPrivate: true,
  };
  const config = buildConfig(draft);
  assert.equal(config.name, "local-echo");
  assert.equal(config.transport, "stdio");
  assert.equal(config.command, "node");
  assert.deepEqual(config.args, ["server.mjs", "--flag"]);
  assert.deepEqual(config.env, { TOKEN: "abc" });
  assert.equal(config.cwd, "/tmp/demo");
  assert.equal(config.timeoutMs, 15_000);
  assert.deepEqual(config.allowTools, ["read", "write", "search"]);
  assert.deepEqual(config.denyTools, ["bash", "delete"]);
  assert.equal(config.allowDestructive, false);
  assert.equal(config.allowPrivate, true);
  assert.equal("url" in config, false);
});

test("ui mcp draft: http 配置、空值省略与 draftFrom 映射", () => {
  const draft = {
    ...emptyDraft(),
    name: "remote",
    transport: "http" as const,
    url: " https://example.com/mcp ",
    headers: "Authorization: Bearer x\nbad-line",
    timeoutMs: "abc",
  };
  const config = buildConfig(draft);
  assert.equal(config.transport, "http");
  assert.equal(config.url, "https://example.com/mcp");
  assert.deepEqual(config.headers, { Authorization: "Bearer x" });
  assert.equal("command" in config, false);
  assert.equal("timeoutMs" in config, false, "非法 timeout 不应写入");

  const server = draftFrom({
    name: "echo",
    transport: "stdio",
    command: "npx",
    args: ["-y", "echo"],
    cwd: "/tmp",
    timeoutMs: 30_000,
    allowTools: ["read"],
    denyTools: [],
    allowDestructive: true,
    allowPrivate: false,
    enabled: true,
    trusted: true,
    source: "web",
    state: "connected",
    toolCount: 0,
    tools: [],
  } as never);
  assert.equal(server.name, "echo");
  assert.equal(server.args, "-y\necho");
  assert.equal(server.timeoutMs, "30000");
  assert.equal(server.allowTools, "read");
  assert.equal(server.allowDestructive, true);
  assert.equal(commandLine({ transport: "http", url: "https://x/mcp" } as never), "https://x/mcp");
  assert.equal(commandLine({ transport: "stdio", command: "node", args: ["a.js"] } as never), "node a.js");
});

test("ui mcp draft: 键值/列表解析拒绝空键半行", () => {
  assert.equal(parsePairs("=x\nKEY=\nOK=1", "=")?.KEY, undefined);
  assert.deepEqual(parsePairs("=x\nKEY=\nOK=1", "="), { OK: "1" });
  assert.deepEqual(splitList("a, b\nc，d"), ["a", "b", "c", "d"]);
});

test("ui pcap: 解析经典 pcap 包记录并生成十六进制视图", () => {
  const bytes = new Uint8Array(24 + 16 + 4 + 16 + 2);
  const view = new DataView(bytes.buffer);
  [0xd4, 0xc3, 0xb2, 0xa1].forEach((value, index) => {
    bytes[index] = value;
  });
  view.setUint16(4, 2, true);
  view.setUint16(6, 4, true);
  view.setUint32(16, 65_535, true);
  view.setUint32(20, 1, true);

  let offset = 24;
  view.setUint32(offset, 1000, true);
  view.setUint32(offset + 4, 500_000, true);
  view.setUint32(offset + 8, 4, true);
  view.setUint32(offset + 12, 4, true);
  bytes.set([0x45, 0x00, 0x00, 0x1c], offset + 16);
  offset += 16 + 4;

  view.setUint32(offset, 1001, true);
  view.setUint32(offset + 8, 2, true);
  view.setUint32(offset + 12, 2, true);
  bytes.set([0xff, 0xfe], offset + 16);

  const info = parsePcap(bytes);
  assert.equal(info.format, "pcap");
  assert.equal(info.version, "2.4");
  assert.equal(info.linkType, 1);
  assert.equal(info.packets.length, 2);
  assert.equal(info.packets[0]?.capturedLength, 4);
  assert.equal(info.packets[1]?.offset, 24 + 16 + 4 + 16);
  assert.match(formatHexDump(bytes, info.packets[0]!.offset, 4), /45 00 00 1c/);
  assert.match(formatHexDump(bytes, info.packets[0]!.offset, 4), /\|E\.\.\.\|/);
  // 分栏面板里用 8 列，保证十六进制与 ASCII 在同一行且不被裁掉
  assert.ok(formatHexDump(bytes, info.packets[0]!.offset, 4, 8).split("\n")[0]!.length <= 45);
  assert.equal(parsePcap(new Uint8Array([0x0a, 0x0d, 0x0d, 0x0a, 0, 0, 0, 0])).format, "pcapng");
});

test("ui pcap: 解析协议树与包摘要，支持逐字节高亮", () => {
  const payload = Buffer.from("INVITE sip:bob@example.com SIP/2.0", "utf8");
  const frame = Buffer.alloc(14 + 20 + 8 + payload.length);
  // Ethernet II
  frame.set([0x00, 0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb], 0);
  frame.writeUInt16BE(0x0800, 12);
  // IPv4: 20 字节，UDP 载荷
  const ipv4Offset = 14;
  frame[ipv4Offset] = 0x45;
  frame.writeUInt16BE(frame.length - ipv4Offset, ipv4Offset + 2);
  frame[ipv4Offset + 8] = 64;
  frame[ipv4Offset + 9] = 17;
  frame.set([10, 0, 0, 1], ipv4Offset + 12);
  frame.set([10, 0, 0, 2], ipv4Offset + 16);
  // UDP
  frame.writeUInt16BE(5060, 34);
  frame.writeUInt16BE(5060, 36);
  frame.writeUInt16BE(8 + payload.length, 38);
  payload.copy(frame, 42);

  const file = Buffer.alloc(24 + 16 + frame.length);
  file.writeUInt32LE(0xa1b2c3d4, 0);
  file.writeUInt16LE(2, 4);
  file.writeUInt16LE(4, 6);
  file.writeUInt32LE(0xffff, 16);
  file.writeUInt32LE(1, 20);
  file.writeUInt32LE(1767225600, 24);
  file.writeUInt32LE(0, 28);
  file.writeUInt32LE(frame.length, 32);
  file.writeUInt32LE(frame.length, 36);
  frame.copy(file, 40);

  const info = parsePcap(file);
  assert.equal(info.format, "pcap");
  const packet = info.packets[0]!;
  const inspected = inspectPacket(file, packet, info.linkType);
  assert.equal(inspected.protocol, "UDP");
  assert.equal(inspected.source, "10.0.0.1:5060");
  assert.equal(inspected.destination, "10.0.0.2:5060");
  assert.match(inspected.info, /5060 → 5060 Len=34/);
  assert.ok(inspected.tree.some((entry) => entry.label === "Ethernet II"));
  const udp = inspected.tree.find((entry) => entry.label === "User Datagram Protocol");
  assert.equal(udp?.children?.find((entry) => entry.label === "Source Port")?.value, "5060");

  const rows = hexRows(file, packet.offset, packet.capturedLength, 8);
  assert.equal(rows[0]?.cells.length, 8);
  assert.equal(rows[0]?.cells[0]?.offset, packet.offset);
});

test("ui artifacts: 识别 Office 产物类型", () => {
  assert.equal(artifactKind({ name: "合同.docx", path: "合同.docx" }), "docx");
  assert.equal(artifactKind({ name: "报表.xlsx", path: "报表.xlsx" }), "xlsx");
  assert.equal(artifactKindLabel.docx, "Word 文档");
  assert.equal(artifactKindLabel.xlsx, "Excel 表格");
  assert.equal(artifactKind({ name: "clip.mp4", path: "clip.mp4" }), "video");
  assert.equal(artifactKindLabel.video, "视频");
});

test("ui artifacts: 委托产物按 URL 中的 Bot 找工作区", () => {
  const file = {
    name: "signaling-sample.pcap",
    path: "signaling-sample.pcap",
    url: "/api/bots/bot/workspace/file?path=signaling-sample.pcap",
  };
  assert.equal(botIdFromArtifactUrl(file, "main"), "bot");
  assert.equal(botIdFromArtifactUrl({ url: "" }, "main"), "main");

  const snapshot = {
    turns: [
      {
        id: "t1",
        botId: "main",
        startedAt: 1,
        files: [file],
      },
    ],
  } as never;
  const [artifact] = collectArtifacts(snapshot, null);
  assert.equal(artifact?.botId, "bot");
  assert.equal(artifact?.path, "signaling-sample.pcap");
});

test("ui artifacts: 正文里的图片与视频链接解析为工作区媒体", () => {
  const link = (botId: string, file: string): string =>
    "/api/bots/" + botId + "/workspace/file?path=" + encodeURIComponent(file);

  assert.deepEqual(resolveWorkspaceMedia(link("bot-a", "images/图 1.png"), "main"), {
    botId: "bot-a",
    path: "images/图 1.png",
    kind: "image",
  });
  assert.deepEqual(resolveWorkspaceMedia("videos/demo.mp4", "main"), {
    botId: "main",
    path: "videos/demo.mp4",
    kind: "video",
  });
  assert.deepEqual(resolveWorkspaceMedia("workspace:images/a.webp", "main"), {
    botId: "main",
    path: "images/a.webp",
    kind: "image",
  });
  assert.deepEqual(resolveWorkspaceMedia(link("bot-b", "docs/report.pdf"), "main"), null);
  assert.deepEqual(resolveWorkspaceMedia("https://example.com/a.png", "main"), null);
  assert.deepEqual(resolveWorkspaceMedia("/api/other", "main"), null);
});

test("desktop open-file: 从 argv 中提取真实文件路径", () => {
  const report = path.resolve("report.txt");
  const clip = path.resolve("clip.mp4");
  const files = new Set([report, clip]);
  const picked = extractOpenFilePaths(
    ["electron", ".", "--flag", "report.txt", "missing.txt", "clip.mp4"],
    (candidate) => files.has(candidate),
  );
  assert.deepEqual(picked, [report, clip]);
});

test("ui markdown: 清理 workspace_file_link 占位文本但保留代码块内容", () => {
  const raw = [
    "[下载 math_demo.py](workspace_file_link 生成中)——文件在工作区根目录。",
    "",
    "```python",
    "[下载 x.py](workspace_file_link 生成中)",
    "```",
    "",
    "[下载 math_demo.py](/api/bots/demo/workspace/file?path=math_demo.py)",
  ].join("\n");
  const cleaned = cleanAssistantMarkdown(raw);
  assert.match(cleaned, /——文件在工作区根目录。/);
  assert.doesNotMatch(cleaned.split("```python")[0], /workspace_file_link 生成中/);
  assert.match(cleaned, /```python\n\[下载 x\.py\]\(workspace_file_link 生成中\)\n```/);
  assert.match(cleaned, /\/api\/bots\/demo\/workspace\/file\?path=math_demo\.py/);
});

test("ui tool data: 顶层 JSON 数组生成可展示列与行", () => {
  const data = parseToolData(
    JSON.stringify([
      { id: "BUG-1", title: "登录报错", status: "待修复", priority: "高" },
      { id: "BUG-2", title: "导出失败", status: "处理中", priority: "中" },
    ]),
  );
  assert.ok(data);
  assert.deepEqual(data.columns, ["ID", "标题", "状态", "优先级"]);
  assert.deepEqual(data.rows[0], ["BUG-1", "登录报错", "待修复", "高"]);
  assert.equal(data.total, 2);
  assert.equal(data.truncated, false);
});

test("ui tool data: 支持 bugs/data 包装对象并忽略普通文本", () => {
  const wrapped = parseToolData(
    JSON.stringify({ bugs: [{ bug_id: "BUG-9", title: "筛选器失效", status: "已修复" }] }),
  );
  assert.ok(wrapped);
  assert.deepEqual(wrapped.columns, ["ID", "标题", "状态"]);
  assert.equal(wrapped.rows[0][0], "BUG-9");
  assert.equal(parseToolData("工具执行完成"), undefined);
});

test("ui tool data: 内部检索工具结果不渲染成数据列表", () => {
  const content = JSON.stringify([
    { id: "pitfalls/a", title: "踩坑 A", type: "pitfall", status: "active" },
  ]);
  // 业务数据列表照常渲染
  assert.ok(parseToolData(content, "workspace_search"));
  assert.ok(parseToolData(content, "bot_list"));
  // 知识库/历史检索属于模型内部参考，不在聊天正文刷表格
  for (const name of ["knowledge_search", "knowledge_read", "knowledge_list", "history_search"]) {
    assert.equal(parseToolData(content, name), undefined, name + " 不应生成数据列表");
    assert.equal(showToolDataList(name), false);
  }
  assert.equal(showToolDataList("knowledge_write"), true);
});

test("ui proactive model: 校验与后端归一化规则一致", () => {
  assert.equal(normalizeModelDraft("  deepseek-flash  "), "deepseek-flash");
  assert.equal(normalizeModelDraft(""), "");
  assert.equal(normalizeModelDraft("a".repeat(PROACTIVE_MODEL_MAX_LENGTH)), "a".repeat(PROACTIVE_MODEL_MAX_LENGTH));
  assert.equal(normalizeModelDraft("a".repeat(PROACTIVE_MODEL_MAX_LENGTH + 1)), null);
  assert.equal(normalizeModelDraft("deep\nseek"), null);
  assert.equal(normalizeModelDraft("deep\rseek"), null);
});

test("错误显示：所有错误码都有中文文案，上游原始错误不进对话正文", () => {
  const raw = 'DeepSeek 400: {"error":{"message":"litellm.BadRequestError: insufficient tool messages"}}';
  const shown = userFacingError("PROVIDER_ERROR", raw);
  assert.ok(!shown.includes("400"), "不应回显上游状态码");
  assert.ok(!shown.includes("{"), "不应回显 JSON 原文");
  assert.match(shown, /模型服务/);

  // 所有已知错误码都换成中文，对话正文不再出现裸英文码
  for (const code of [
    "TOOL_BUDGET",
    "MAX_STEPS",
    "ABORTED",
    "DELEGATE_FAILED",
    "TURN_BUSY",
    "VAULT_NOT_FOUND",
    "MCP_TOOL_ERROR",
  ]) {
    const label = errorLabel(code);
    assert.ok(!/^[A-Z_]+$/.test(label), `${code} 应有中文文案，实际为 ${label}`);
    assert.match(userFacingError(code, "some raw reason"), new RegExp(label));
  }
  // 具体原因仍附上，便于定位
  assert.equal(
    userFacingError("TOOL_BUDGET", "tool call budget exceeded"),
    "工具调用次数超限：tool call budget exceeded",
  );
  // 未知码保留原码，便于反馈与排查
  assert.equal(errorLabel("SOME_FUTURE_CODE"), "执行失败（SOME_FUTURE_CODE）");
  assert.equal(userFacingError("SOME_FUTURE_CODE", ""), "执行失败");

  // 内容审核：只展示安全类别，不回显命中词与上游原文
  const blocked = userFacingError("CONTENT_BLOCKED", "上游 400：命中敏感词 禁词XYZ", {
    blockedCategory: "政治敏感",
  });
  assert.equal(blocked, "内容未通过安全审核（命中类别：政治敏感）");
  assert.ok(!blocked.includes("禁词XYZ"));
  assert.equal(
    userFacingError("CONTENT_BLOCKED", "上游 400：命中敏感词 禁词XYZ"),
    "内容未通过安全审核",
  );
  assert.equal(
    blockedCategoryLabel({ guardrail: "content-block-guard", keyword: "禁词XYZ" }, "禁词XYZ"),
    "content-block-guard",
  );
  // 原因里包含命中词时回退到规则类型，不带出关键词
  assert.equal(
    blockedCategoryLabel({ reason: "命中敏感词 禁词XYZ", mode: "pre_call" }, "禁词XYZ"),
    "规则触发(pre_call)",
  );
  const blockedOps = completedOpsLine({
    id: "t1",
    botId: "main",
    clientTurnId: "c1",
    status: "failed",
    startedAt: 1,
    user: { id: "u", role: "user", content: "x", createdAt: 1 },
    tools: [
      { callId: "1", name: "read", state: "done", summary: "a.txt" },
      { callId: "2", name: "read", state: "done", summary: "b.txt" },
      { callId: "3", name: "bash", state: "done", summary: "ls" },
    ],
  });
  assert.match(blockedOps, /被拦轮次已完成的操作：read×2、bash×1/);
  assert.match(blockedOps, /最后一步：bash ls/);
  assert.match(
    completedOpsLine({
      id: "t2",
      botId: "main",
      clientTurnId: "c2",
      status: "failed",
      startedAt: 1,
      user: { id: "u", role: "user", content: "x", createdAt: 1 },
      tools: [],
    }),
    /拦截发生在工具执行前/,
  );
});

test("ui delegation: 尾注 [委派详情] 拆成元信息并聚合旧箭头工具序列", () => {
  const old = splitDelegationDetail(
    "全部 PASS\n\n[委派详情] 目标 Bot：流量筛选项目-测试（bot） · 耗时 3min24s · 工具调用 5 次：bash → bash → read → edit → edit · 产出 1 个文件",
  );
  assert.equal(old.body, "全部 PASS");
  assert.equal(old.detail?.target, "流量筛选项目-测试");
  assert.equal(old.detail?.targetId, "bot");
  assert.equal(old.detail?.duration, "3min24s");
  assert.equal(old.detail?.toolCount, 5);
  assert.deepEqual(old.detail?.tools, [
    { name: "bash", count: 2 },
    { name: "edit", count: 2 },
    { name: "read", count: 1 },
  ]);
  assert.equal(old.detail?.files, "产出 1 个文件");

  const grouped = splitDelegationDetail(
    "结论\n\n[委派详情] 目标 Bot：通信（mail） · 耗时 12s · 工具调用 3 次（read×2、http_request×1）",
  );
  assert.equal(grouped.body, "结论");
  assert.deepEqual(grouped.detail?.tools, [
    { name: "read", count: 2 },
    { name: "http_request", count: 1 },
  ]);

  // 普通正文里提到 [委派详情] 不是尾注时不误拆
  const inline = splitDelegationDetail("说明里提到 [委派详情] 这个词");
  assert.equal(inline.detail, null);
  assert.equal(inline.body, "说明里提到 [委派详情] 这个词");

  const task = parseDelegationTask(
    "委派 流量筛选项目-测试：收尾今天「未闭环项 2」\n\n具体要落的三件事：\n1. 补上延长抓包等待",
  );
  assert.equal(task?.target, "流量筛选项目-测试");
  assert.match(task?.task ?? "", /收尾今天「未闭环项 2」/);
  assert.equal(parseDelegationTask("普通用户消息：不是委派"), null);
});
