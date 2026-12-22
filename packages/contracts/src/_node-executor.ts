/**
 * 控制面 ↔ 节点 Bot 子进程执行器协议（阶段 2b）。
 *
 * AgentRuntime 留在控制面运行，节点子进程只提供受控工具执行与工作区 FS RPC：
 * 不再下发模型密钥、不再持有会话/记忆。所有端点通过节点凭证 Bearer 鉴权。
 */

/** 节点执行器声明的能力（GET /health）。 */
export interface NodeExecutorHealth {
  ok: boolean;
  instanceId: string;
  /** 协议版本；2 = 执行器模式 */
  protocolVersion: 2;
  /** 支持的工具名 */
  tools: string[];
  /** 是否为执行器模式（非内置 AgentRuntime） */
  executor: true;
}

/** 序列化的工具执行结果；与 @hl/agent-core 的 ToolResult 字段对齐。 */
export interface RemoteToolResult {
  ok: boolean;
  content: string;
  error?: { code: string; message: string; retryable?: boolean };
  meta?: Record<string, unknown>;
  truncated?: boolean;
  images?: Array<{ mimeType: string; data: string }>;
}

/** POST /tools/:name 请求体。 */
export interface RemoteToolExecRequest {
  /** 工具名：bash/read/write/edit/list */
  tool: string;
  /** 工具入参（JSON 对象） */
  input: Record<string, unknown>;
  /** 工作区绝对路径（POSIX）；执行器校验必须在允许根内 */
  workspace: string;
  /** 执行超时毫秒；上限由执行器裁剪 */
  timeoutMs?: number;
  /** 请求 ID，用于取消与幂等追踪 */
  requestId?: string;
}

/** POST /exec 命令执行请求（供 bash 工具路由）。 */
export interface RemoteExecRequest {
  command: string;
  cwd: string;
  timeoutMs?: number;
  /** 由 vault 解析后短时注入的环境变量；不落盘 */
  env?: Record<string, string>;
  requestId?: string;
}

export interface RemoteExecResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  error?: string;
}

/** FS RPC 操作名，覆盖 WorkspaceFs 接口。 */
export type NodeFsOp =
  | "stat"
  | "lstat"
  | "realpath"
  | "readFile"
  | "readFileBuffer"
  | "writeFile"
  | "readdir"
  | "mkdir"
  | "rename"
  | "rm"
  | "chmod"
  | "isDirectory";

/** POST /fs 请求体。data 为 base64；返回体 data 亦为 base64。 */
export interface NodeFsRequest {
  op: NodeFsOp;
  path: string;
  /** rename 的目标路径 */
  newPath?: string;
  /** writeFile 的内容（base64） */
  data?: string;
  encoding?: BufferEncoding;
  /** writeFile 权限 */
  mode?: number;
  /** readdir 是否带类型 */
  withFileTypes?: boolean;
  /** mkdir 是否递归 */
  recursive?: boolean;
  /** rm 选项 */
  force?: boolean;
}

export interface NodeFsStats {
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  size: number;
  mode: number;
  mtimeMs: number;
}

export interface NodeFsDirent {
  name: string;
  isFile: boolean;
  isDirectory: boolean;
  isSymbolicLink: boolean;
  size?: number;
}

export interface NodeFsResult {
  ok: boolean;
  error?: { code: string; message: string };
  stats?: NodeFsStats;
  realpath?: string;
  /** readFile / readFileBuffer 的内容（base64） */
  data?: string;
  /** readdir 的字符串列表 */
  entries?: string[];
  /** readdir withFileTypes 的条目 */
  dirents?: NodeFsDirent[];
}
