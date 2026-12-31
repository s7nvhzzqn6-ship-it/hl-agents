
/** 从 index.ts 拆出的memory 契约（纯类型/运行时值按域分组）。 */

export interface MemoryScope {
  readKeys: string[];
  writeKeys: string[];
  privateNotes: boolean;
}

/** 共享事实建议；经审核后才落库 */
export interface FactProposal {
  key: string;
  value: string;
  evidence: string;
  confidence: "high" | "medium" | "low";
}

/** 保管库条目类型：登录、联系人、通用文本、单密钥 */
export type VaultKind = "login" | "contact" | "note" | "secret";

/** 条目字段：secret=true 时只有显式「显示」接口才返回明文 */
export interface VaultFieldView {
  key: string;
  label: string;
  secret: boolean;
  /** 字段级引用 vault://<id>/<key>；提案里的字段没有 ref */
  ref?: string;
  value?: string;
}

/** 保管库条目：默认只暴露元数据与非敏感字段，密文永不随列表返回 */
export interface VaultItemView {
  id: string;
  ref: string;
  kind: VaultKind;
  title: string;
  /** 兼容旧字段：等同 title */
  label: string;
  fields: VaultFieldView[];
  tags?: string[];
  ownerBotId?: string;
  /** 可用目标域 allowlist（精确主机或 *.后缀）；http/browser 之外的工具在设定后不可用 */
  allowedHosts?: string[];
  createdBy: "user" | "bot";
  createdAt: string;
  updatedAt: string;
}

/** Bot 提出的待确认保管库条目；用户接受后才进入保管库 */
export interface VaultProposalView {
  id: string;
  botId: string;
  conversationId?: string;
  turnId?: string;
  kind: VaultKind;
  title: string;
  fields: VaultFieldView[];
  tags?: string[];
  allowedHosts?: string[];
  status: "pending" | "accepted" | "rejected";
  createdItemId?: string;
  createdAt: string;
  updatedAt: string;
}

export type FactProposalStatus = "pending" | "accepted" | "rejected";

/** 待审核队列中的事实建议；接受后才会写入目标 Bot 的事实库 */
export interface FactProposalView {
  id: string;
  taskId: string;
  proposerId: string;
  targetBotId: string;
  key: string;
  value: string;
  evidence: string;
  confidence: "high" | "medium" | "low";
  status: FactProposalStatus;
  createdAt: string;
  updatedAt: string;
  reviewedAt?: string;
  reviewNote?: string;
  factId?: string;
}

/** 定时任务的重复方式；weekday 采用 0=周日 … 6=周六 */
/** 记忆分类：用户可见的分组，内置分类可改名、改色、删除并迁移 */
export interface MemoryCategoryView {
  id: string;
  name: string;
  description?: string;
  color: string;
  order: number;
  builtin?: boolean;
}

/** 记忆来源回合：由证据消息 id 解析出的真实对话回合 */
export interface MemorySourceView {
  turnId: string;
  userMessageId: string;
  excerpt?: string;
  createdAt?: string;
}

export interface FactView {
  id: string;
  key: string;
  body: string;
  status: "active" | "superseded";
  supersedesId?: string;
  volatility: "persistent" | "evolving";
  source: "user_explicit" | "repeated" | "inferred";
  evidenceIds: string[];
  observedAt: string;
  validFrom?: string;
  validTo?: string;
  createdAt: string;
  updatedAt: string;
  categoryId?: string;
  locked?: boolean;
  sources?: MemorySourceView[];
}

/** 长期记忆：带时间戳的情景事件 */
export interface EpisodeView {
  id: string;
  topic: string;
  body: string;
  occurredAt: string;
  evidenceIds: string[];
  relatedKeys?: string[];
  createdAt: string;
  kind?: "event" | "journal";
  title?: string;
  summary?: string;
  categoryId?: string;
  status?: "active" | "archived";
  source?: "auto" | "manual" | "tidy" | "journal" | "legacy";
  locked?: boolean;
  tidyState?: "pending" | "done";
  updatedAt?: string;
  revision?: number;
  archivedReason?: string;
  date?: string;
  sources?: MemorySourceView[];
}

export interface MemoryFactsView {
  facts: FactView[];
  pendingCount: number;
}

export interface MemoryEpisodesView {
  episodes: EpisodeView[];
}

/** 统一时间线条目：事实、情景、每日记录按发生时间合并 */
export interface MemoryTimelineItem {
  id: string;
  kind: "fact" | "episode" | "journal";
  day: string;
  occurredAt: string;
  title: string;
  summary: string;
  categoryId?: string;
  locked: boolean;
  sources: MemorySourceView[];
  fact?: FactView;
  episode?: EpisodeView;
}

export interface MemoryTimelineView {
  items: MemoryTimelineItem[];
  nextCursor: string | null;
  total: number;
}

export type MemoryHistoryActor = "user" | "tidy" | "undo" | "system";

export interface MemoryHistoryChangeView {
  entity: "fact" | "episode" | "category" | "memory";
  id: string;
  action: "create" | "update" | "archive" | "restore" | "delete" | "lock";
  summary: string;
  beforeText?: string;
  afterText?: string;
}

export interface MemoryHistoryRowView {
  id: string;
  at: string;
  actor: MemoryHistoryActor;
  summary: string;
  changes: MemoryHistoryChangeView[];
  undoable: boolean;
  undoOf?: string;
  undone?: boolean;
  runId?: string;
  skipped?: string[];
}

export interface MemoryHistoryView {
  rows: MemoryHistoryRowView[];
  nextCursor: string | null;
}

export interface MemoryTidyConfigView {
  enabled: boolean;
  model: string;
  callBudget: number;
  tokenBudget: number;
  hour: number;
}

export interface MemoryTidySummaryView {
  learned: number;
  updated: number;
  merged: number;
  archived: number;
  classified: number;
  skipped: number;
}

export interface MemoryTidyView {
  config: MemoryTidyConfigView;
  running: boolean;
  pendingCount: number;
  lastRunAt?: string;
  lastError?: string;
  lastSummary?: MemoryTidySummaryView;
  nextRunAt?: string;
  todayCalls: number;
  todayTokens: number;
}

export interface MemoryCategoryListView {
  categories: MemoryCategoryView[];
}

export type MemoryBatchAction = "classify" | "lock" | "unlock" | "forget" | "archive" | "restore";

/** 专属知识库（独立于 memory）：可复用的经验、做法、坑与判断规则 */
export type KnowledgeType = "pitfall" | "runbook" | "concept" | "tool" | "project";
export type KnowledgeStatus = "active" | "draft" | "archived";
export type KnowledgeConfidence = "high" | "medium" | "low";

export interface KnowledgeDocView {
  id: string;
  title: string;
  type: KnowledgeType;
  tags: string[];
  status: KnowledgeStatus;
  confidence: KnowledgeConfidence;
  createdAt: string;
  updatedAt: string;
  createdBy: "bot" | "user";
  updatedBy: "bot" | "user";
  userEdited: boolean;
  lockedByUser: boolean;
  sourceTurns: string[];
  sourceTools: string[];
  supersedes: string[];
  body: string;
}

export interface KnowledgeSummaryView {
  total: number;
  active: number;
  draft: number;
  archived: number;
  byType: Record<KnowledgeType, number>;
  updatedAt?: string;
}

export interface KnowledgeFolderView {
  /** 完整目录 id，例如 pitfalls/deepseek/sse */
  id: string;
  type: KnowledgeType | "_archive";
  /** 相对一级类型目录的显示路径 */
  path: string;
  docCount: number;
}

/** 整理建议：只给出待确认的动作，不自动改写正文 */
export type KnowledgeSuggestionKind = "duplicate" | "stale" | "fragment";
export interface KnowledgeSuggestionView {
  id: string;
  kind: KnowledgeSuggestionKind;
  title: string;
  reason: string;
  docIds: string[];
}

export interface KnowledgeView {
  summary: KnowledgeSummaryView;
  docs: KnowledgeDocView[];
  folders: KnowledgeFolderView[];
  index: string;
}

export interface KnowledgeSearchResultView {
  id: string;
  title: string;
  type: KnowledgeType;
  tags: string[];
  status: KnowledgeStatus;
  score: number;
  snippet: string;
}

export interface KnowledgeCommitView {
  hash: string;
  subject: string;
  date: string;
}

/** 技能来源：受管安装 / 本地只读 / 内置 */
export interface LearningConfigView {
  /** 是否允许沉淀 pitfall / runbook，并在后续回合召回 */
  knowledge: boolean;
  /** 是否允许生成、注入、物化试用规则 */
  rules: boolean;
  /** 是否允许把成功的 runbook 升级为自建技能，并继续改写该技能 */
  autoSkills: boolean;
  /** 每个 Bot 每天允许外环复盘的次数；-1 表示不限 */
  callBudget: number;
  /** 每个 Bot 每天允许外环复盘消耗的最大 token 数；-1 表示不限 */
  tokenBudget: number;
  /** 外环复盘使用的模型名；空字符串表示跟随 Bot 当前模型 */
  model: string;
}

export interface LearningBudgetView {
  date: string;
  count: number;
  tokens: number;
  /** -1 表示不限次数 */
  callLimit: number;
  /** -1 表示不限 token */
  tokenLimit: number;
}

export interface LearningRuleView {
  id: string;
  trigger: string;
  action: string;
  evidence: number;
  successes: number;
  failures: number;
  status: string;
  lastAt: string;
}

export interface LearningSkillOutcomeView {
  skill: string;
  successes: number;
  failures: number;
  status: string;
  lastAt: string;
}

export interface LearningPreferenceView {
  id: string;
  kind: "prefer" | "avoid";
  text: string;
  evidence: number;
  successes: number;
  failures: number;
  status: string;
  lastAt: string;
}

export interface LearningPromotionView {
  docId: string;
  skill: string;
  revisions: number;
  at: string;
  /** 该自建技能可用的快照数 */
  snapshots: number;
}

export interface LearningSoulRuleView {
  trigger: string;
  action: string;
  evidence: number;
}

export interface LearningSoulView {
  /** SOUL 受管区块内已物化的规则数 */
  managed: number;
  /** 受管区块标记是否损坏 */
  malformed: boolean;
  /** 可回滚快照数 */
  snapshots: number;
  /** 受管区块内的规则正文 */
  rules: LearningSoulRuleView[];
}

/** 一组轨迹的效率统计（用于对比学习召回前后的轮次/工具/耗时/成功率） */
export interface LearningEfficiencyStatsView {
  turns: number;
  avgSteps: number;
  avgToolCalls: number;
  avgDurationMs: number;
  /** 平均 token 用量（输入+输出）；旧轨迹未记录时为 0 */
  avgTokens: number;
  /** 平均估算费用（未配置单价或旧轨迹为 0） */
  avgCost: number;
  /** 0~1，status=done 的占比 */
  successRate: number;
}

export interface LearningEfficiencyGroupView {
  kind: "rule" | "preference" | "skill";
  id: string;
  turns: number;
  with: LearningEfficiencyStatsView;
  without: LearningEfficiencyStatsView;
}

export interface LearningEffectView {
  /** 自动文档总数 */
  docs: number;
  active: number;
  draft: number;
  recalls: number;
  successes: number;
  failures: number;
  /** 有召回（注入经验/规则/偏好）与无召回轨迹的粗粒度效率对比 */
  comparison?: {
    withRecall: LearningEfficiencyStatsView;
    withoutRecall: LearningEfficiencyStatsView;
    /** 按规则/偏好/技能分组的横向对比（有该注入 vs 无该注入） */
    groups?: LearningEfficiencyGroupView[];
  };
}

export interface LearningTraceView {
  turnId: string;
  at: number;
  status: string;
  source: string;
  steps: number;
  toolCalls: number;
  toolErrors: number;
  steerCount: number;
  signals: string[];
  recallHits: number;
  ruleHits: number;
  /** 用户否定片段数 / 完整纠正指令数 */
  corrections: number;
  correctionInstructions: number;
}

export interface LearningVerificationView {
  source: "mdrun" | "test-command";
  executed: boolean;
  ok?: boolean;
  passedSteps?: number;
  failedSteps?: number;
  abortedSteps?: number;
  reportDone?: boolean;
  reportPath?: string;
}

export interface LearningTraceDetailView extends LearningTraceView {
  user: string;
  assistant: string;
  durationMs: number;
  correctionsText: string[];
  correctionInstructionsText: string[];
  verification?: LearningVerificationView;
  tools: Array<{ name: string; state: string; summary?: string; errorCode?: string }>;
}

export interface LearningAuditView {
  at: string;
  turnId: string;
  action: string;
  kind?: string;
  target?: string;
  title?: string;
  confidence?: string;
  reason?: string;
  evidence?: string[];
}

export interface LearningDeadLetterView {
  id: string;
  type: string;
  createdAt: string;
  status: string;
  attempts: number;
  lastError?: string;
  nextAttemptAt?: string;
  /** 只含 Turn / 消息 id 的摘要；不含队列原始 payload 里的用户原话 */
  detail?: string;
}

/** AI 在环诊断的深度：规则快筛 → 轻度 LLM 诊断 → 深度复盘 */
export type DiagnosisDepth = "screen" | "light" | "deep";
/** 单指标判定，沿用最小事实口径：bad > failed > good */
export type DiagnosisVerdict = "good" | "bad" | "failed";

/** 单条诊断指标；verdict 与 reason/evidence 是唯一事实，不存分数与阈值 */
export interface DiagnosisMetricView {
  name: string;
  verdict: DiagnosisVerdict;
  reason: string;
  evidence: Record<string, unknown>;
}

/** 一次深度切换：从哪层切到哪层、为什么 */
export interface DiagnosisRouteView {
  from: DiagnosisDepth | "start";
  to: DiagnosisDepth;
  reason: string;
  at: number;
}

/** 隐式验证状态：由后续用户 replayed/纠正反馈驱动 */
export type DiagnosisVerification = "pending" | "confirmed" | "rejected";

/** 一次 AI 在环诊断的完整记录，以 turnId 为唯一键 */
export interface DiagnosisView {
  turnId: string;
  botId: string;
  at: number;
  /** 最终停留的深度 */
  depth: DiagnosisDepth;
  /** 记录 verdict，从 metrics 派生 */
  verdict: DiagnosisVerdict;
  reason: string;
  metrics: DiagnosisMetricView[];
  /** 深度双向切换历史 */
  routes: DiagnosisRouteView[];
  /** 深度复盘的模型自评（仅 deep 层有） */
  selfAssessment?: string;
  verification: DiagnosisVerification;
  verificationAt?: number;
  verificationNote?: string;
  /** 本次诊断写入的知识/规则/偏好/技能，验证失败时用于自动回滚 */
  writes: Array<{ kind: "knowledge" | "rule" | "preference" | "skill"; id: string }>;
  usage: { inputTokens: number; outputTokens: number };
}

export interface LearningImprovementView {
  id: string;
  kind: string;
  targetId: string;
  title: string;
  status: string;
  sourceTurnIds: string[];
  createdAt: string;
  updatedAt: string;
  retiredReason?: string;
  evaluation?: {
    before: number;
    after: number;
    delta: number;
    cases: number;
    passed: boolean;
    source: string;
    reason?: string;
    at: string;
  };
  trial?: {
    successes: number;
    failures: number;
    netScore: number;
    startedAt: string;
    lastAt?: string;
  };
}

/** 复盘识别到的能力缺口（缺少可复用技能/工具/脚本），用于在学习页提示补齐。 */
export interface CapabilityGapView {
  id: string;
  summary: string;
  missingCapability: string;
  suggestedSkill?: string;
  evidence?: string;
  turnId: string;
  firstSeenAt: string;
  lastSeenAt: string;
  count: number;
  status: "open" | "dismissed";
  /** 已由该缺口自动创建的自建技能草稿名 */
  draftedSkill?: string;
}

/** 从子代理脚本中沉淀出的可复用 helper 资产（重复出现 ≥2 次才展示） */
export interface LearningHelperAssetView {
  name: string;
  path: string;
  count: number;
  chars: number;
  updatedAt: string;
}

/** 能力缺口生成的技能草稿（发布前可编辑/忽略） */
export interface LearningSkillDraftAssetView {
  name: string;
  kind?: "script" | "template";
  content: string;
}

export interface LearningSkillDraftView {
  id: string;
  gapId: string;
  name: string;
  description: string;
  triggers: string[];
  body: string;
  assets?: LearningSkillDraftAssetView[];
  status: "pending" | "approved" | "dismissed";
  createdAt: string;
  updatedAt: string;
  skill?: string;
  /** create=新建技能草稿；improve=针对已有技能元数据的改进草稿 */
  kind?: "create" | "improve";
  /** improve 草稿对应的目标技能 */
  targetSkill?: string;
}

export interface LearningView {
  config: LearningConfigView;
  budget: LearningBudgetView;
  effect: LearningEffectView;
  rules: LearningRuleView[];
  preferences: LearningPreferenceView[];
  improvements: LearningImprovementView[];
  skillOutcomes: LearningSkillOutcomeView[];
  promotions: LearningPromotionView[];
  soul: LearningSoulView;
  traces: LearningTraceView[];
  audit: LearningAuditView[];
  deadLetters: LearningDeadLetterView[];
  /** 最近的能力缺口；可选以兼容旧视图构造方 */
  capabilityGaps?: CapabilityGapView[];
  /** 从子代理脚本沉淀出的可复用 helper 资产；可选以兼容旧视图构造方 */
  helperAssets?: LearningHelperAssetView[];
  /** 能力缺口生成的待确认技能草稿；可选以兼容旧视图构造方 */
  skillDrafts?: LearningSkillDraftView[];
  /** 最近的 AI 诊断记录，供设置页排查判定与验证状态 */
  diagnosis: DiagnosisView[];
}


