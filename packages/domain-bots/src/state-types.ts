/**
 * 会话运行时共享类型层（从 host/src/manager.ts、settings.ts、store.ts、session-state.ts 下沉）。
 *
 * 目的：消除 manager.ts 巨型文件对 14 个子模块的反向 type 依赖环。
 * 全部为纯类型 / 结构化接口，零运行时依赖；domain 包可安全依赖本文件。
 * 运行时类（BotSettingsStore/SessionStateStore）以结构化接口声明，host 实现满足之。
 */
import type { Message, ReasoningEffort, Usage } from "@hl/ai";
import type { AgentRuntime } from "@hl/agent-core";
import type { ImageInput } from "@hl/ai";
import type { AttachmentView, BotAvatarStyle, BotUiDescriptor, BotStatus, CodeAgentCapabilitySettings, CodeAgentProvider, CodeAgentSettings, ConversationStatus, MessageView, ModelProvider, ReasoningEffortSetting, ServerEvent, TurnView, UsagePricing, WorkspaceEnvironment } from "@hl/contracts";
import type { SkillRegistry } from "@hl/harness";
import type { FactRecord, ContextPlan } from "@hl/domain-memory";
import type { LearningPhase, LearningRecallHit } from "@hl/domain-intelligence";

/** 模型条目：一个可调用的模型（支持多供应商） */
export interface ModelEntry {
  name: string;
  provider: ModelProvider;
  model: string;
  baseUrl: string;
  apiKey?: string;
  fallbackApiKeyRef?: string;
  supportsImages?: boolean;
  supportsVideo?: boolean;
  /** 原生视频传输方式；缺省按供应商自动选择 */
  videoTransport?: import("@hl/contracts").VideoTransport;
  /** 视频文件大小上限（字节）；缺省 20MB */
  videoMaxBytes?: number;
  /** 模型上下文窗口（tokens）；用于压缩阈值/上下文预算估算 */
  contextWindow?: number;
  pricing?: UsagePricing;
  /** 附加请求头（如 OpenCode Go 必须的 x-opencode-session） */
  headers?: Record<string, string>;
}

/** 每 Bot 配置（右键 Bot 卡片）：名字、工作目录、选用模型、运行限制 */
export interface BotSettings {
  schemaVersion: 1;
  name: string;
  avatar?: BotAvatarStyle;
  workspace: string;
  workspaceEnv?: WorkspaceEnvironment;
  model: string;
  computerModel?: string;
  maxSteps: number;
  maxToolCalls: number;
  contextChars: number;
  enabledTools?: string[];
  enabledSkills?: string[];
  enabledSkillsWsl?: string[];
  skillDirs?: string[];
  skillDirsWsl?: string[];
  enabledConnectors?: string[];
  enabledMcpServers?: string[];
  enabledMcpTools?: string[];
  reasoningEffort: ReasoningEffortSetting;
  codeAgent?: CodeAgentSettings;
  codeAgentCapabilities?: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>;
  codeAgentCapabilitiesWsl?: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>;
  workspaceConnectionId?: string;
  enabledSkillsRemote?: string[];
  skillDirsRemote?: string[];
  codeAgentCapabilitiesRemote?: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>;
  autoOpenRemoteDesktop?: boolean;
  /** 是否允许从主 Bot/其他 Bot 委派来的任务中沉淀学习经验（默认 true；不写用户个人事实、不自动改 SOUL） */
  learnFromDelegation?: boolean;
  /** UI 描述符：身份色/图标/配置 Tab 形态（商用级 Bot 差异化） */
  ui?: BotUiDescriptor;
  /** 创建时套用的 Bot 模板来源（仅展示用） */
  botTemplateId?: string;
  botTemplateName?: string;
}

/** BotSettingsStore 的结构化契约（host 的 BotSettingsStore 类满足此接口） */
export interface BotSettingsStoreLike {
  load(fallback: BotSettings): Promise<BotSettings>;
  save(settings: BotSettings): Promise<void>;
  loadEnabledConnectors(): Promise<string[] | undefined>;
}

/** 会话记录（conversation.json 的结构） */
export interface ConversationRecord {
  schemaVersion: 1;
  botId: string;
  createdAt: string;
  updatedAt: string;
  status: ConversationStatus;
  usage: Usage;
  summary?: string;
  checkpoint?: { covered: number; fired: number[] };
  contextTurnSeq?: number;
  lastCompactTurn?: number;
  /** 最近一次自动/手动压缩结果，供 UI 展示 */
  lastCompaction?: {
    at: number;
    before: number;
    after: number;
    summaryChars: number;
    reason: string;
  };
  /** 最近一次自动压缩失败（UI 提示，不阻塞对话） */
  lastCompactionError?: { at: number; message: string };
  messages: Message[];
  turns: TurnView[];
  clientTurns: Record<
    string,
    { turnId: string; status: TurnView["status"]; retryable?: boolean }
  >;
}

export type Commitment = { text: string; due?: string };

export interface Correction {
  key?: string;
  oldText: string;
  newText: string;
}

/** 当前逻辑会话的结构化状态 */
export interface SessionState {
  currentTopic: string;
  openCommitments: Commitment[];
  constraints: string[];
  decisions: string[];
  pendingQuestions: string[];
  corrections: Correction[];
  nextAction: string;
  updatedAt: string;
  schemaVersion: number;
}

/** SessionStateStore 的结构化契约（host 的 SessionStateStore 类满足此接口） */

/** 已预处理的附件内容 */
export interface PreparedAttachmentContent {
  text: string;
  images: ImageInput[];
  /** 原生视频输入（仅当前模型支持视频时生成；持久化时不保存 base64） */
  videos?: import("@hl/ai").VideoInput[];
}

/** 创建 Bot runtime 所需的全部输入 */
export type RuntimeOptions = {
  botId: string;
  workspace: string;
  model: string;
  computerModel?: string;
  maxSteps: number;
  maxToolCalls: number;
  enabledTools?: string[];
  reasoningEffort?: ReasoningEffort;
  /** 自适应思考强度：规划/纠错 high、常规执行 low */
  adaptiveReasoning?: boolean;
  contextChars?: number;
  enabledSkills?: string[];
  enabledMcpServers?: string[];
  enabledMcpTools?: string[];
  enabledConnectors?: string[];
  codeAgent?: CodeAgentSettings;
  codeAgentCapabilities?: Partial<Record<CodeAgentProvider, CodeAgentCapabilitySettings>>;
  workspaceEnv?: WorkspaceEnvironment;
  workspaceConnectionId?: string;
  skillRegistry?: SkillRegistry;
  /** 群聊成员会话：禁用跨作用域/私有状态写入工具，不复用私聊 steer、不自动写记忆 */
  roomMode?: boolean;
};

/** 排队等待执行的新任务 */
export interface QueuedTurn {
  turn: TurnView;
  clientTurnId: string;
  text: string;
  attachments: AttachmentView[];
  attachmentContent: PreparedAttachmentContent;
  /** 其他 Bot 委派/提及的排队任务：恢复执行时仍按委派轮处理，不进入目标 Bot 学习 */
  forwardedBy?: string;
  /** 委派任务正文与显式补充；与 turn 上的字段一致，便于排队恢复 */
  forwardedTask?: string;
  forwardedContext?: string;
  /** 后台/静默任务排队后恢复执行时必须保留，否则会变成用户可见 Turn */
  silent?: boolean;
  background?: boolean;
  kind?: "notice" | "scheduled";
  taskName?: string;
  matterId?: string;
  matterTitle?: string;
  matterKind?: "answer" | "wake" | "synthesis";
  channel?: "voice";
  voiceCallId?: string;
}

/** 单个 Bot 的会话可变状态（编排层核心结构） */
export interface ConversationState {
  record: ConversationRecord;
  group?: string;
  status: BotStatus;
  profile: BotSettings;
  botSettings: BotSettingsStoreLike;
  runtime: AgentRuntime;
  activeController: AbortController | null;
  activeTurnId: string | null;
  activeRun: Promise<void> | null;
  seq: number;
  ring: ServerEvent[];
  subscribers: Set<(event: ServerEvent) => void>;
  saveTimer: NodeJS.Timeout | null;
  saveChain: Promise<void>;
  sessionState: SessionState | null;
  facts: FactRecord[];
  consolidationTimer: NodeJS.Timeout | null;
  consolidation: Promise<void> | null;
  consolidationController: AbortController | null;
  consolidationPending: boolean;
  /** 后台预压缩：已生成但尚未应用的摘要（按 head 签名校验） */
  pendingSummary?: { summary: string; headHash: string; at: number };
  precomputing?: boolean;
  /** 本回合开始时刚做过上下文压缩；本回合结束不再额外跑隐藏的会话状态 Writer */
  compactedThisTurn?: boolean;
  /** 最近一次主模型调用是否命中输入前缀缓存；软压缩只在缓存已冷时触发，避免中途破坏稳定前缀 */
  contextCacheWarm?: boolean;
  /** 记录 contextCacheWarm 对应的主模型条目名；切换模型视为缓存已冷 */
  contextCacheModel?: string;
  /** 当前正在执行的 Turn id（含静默回合），供上下文投影增量同步使用 */
  contextActiveTurnId?: string;
  /** runtime 消息中已经追加进事件日志的前缀长度（含 system） */
  contextSyncedMessageCount?: number;
  learningPhases: Map<string, LearningPhase>;
  pendingSteer: MessageView[];
  steerTurns: Map<string, string>;
  queuedTurns: QueuedTurn[];
  queuedLaunching: boolean;
  recallByTurn: Map<string, LearningRecallHit[]>;
  rulesByTurn: Map<string, string[]>;
  preferencesByTurn: Map<string, string[]>;
  contextPlan?: ContextPlan;
  outerContextPlan?: ContextPlan;
  /** 干净中断（语音打断）：本轮中止时走 interrupted 路径，不写失败摘要/不污染上下文 */
  cleanInterruptTurnId?: string | null;
}
