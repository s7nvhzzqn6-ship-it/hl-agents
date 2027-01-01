/**
 * 单轮执行路由与任务验收规则。
 *
 * 目标：
 * 1. 稳定、无需外部状态的问题走 direct，只调用一次模型、不给工具、不注入历史/记忆/摘要；
 * 2. 依赖当前外部状态的问题绝不凭旧信息直接回答；
 * 3. 委派/提及任务带可验证的能力要求，完成必须由宿主记录的实际工具执行证明。
 *
 * 这里的规则全部是宿主侧确定性逻辑，不额外调用模型。
 */

export type TurnExecutionMode = "direct" | "single_step_external" | "standard" | "complex";

export interface ActionBudget {
  /** 软步数：达到后提醒模型尽快收尾；不是硬失败（仅供参考，不再限制 Bot 配置） */
  softSteps: number;
  /** 路由规划预算（保留字段；硬上限以 Bot 配置 profile.maxSteps 为准） */
  hardSteps: number;
  /** 软工具调用数：用于提示与规划（仅供参考） */
  softToolCalls: number;
  /** 路由规划预算（保留字段；硬上限以 Bot 配置 profile.maxToolCalls 为准） */
  hardToolCalls: number;
}

/**
 * 本轮运行硬限制只跟 Bot 配置（最多 AI 轮数 / 最多操作步数），
 * 不被执行路由的固定预算截断；softSteps 仅按配置上限比例推导“尽快收尾”提醒线。
 */
export function resolveTurnLimits(profile: { maxSteps: number; maxToolCalls: number }): {
  maxSteps: number;
  maxToolCalls: number;
  softSteps: number;
} {
  const maxSteps = Math.max(1, Math.floor(profile.maxSteps));
  const maxToolCalls = Math.max(0, Math.floor(profile.maxToolCalls));
  return { maxSteps, maxToolCalls, softSteps: Math.max(1, Math.ceil(maxSteps * 0.8)) };
}

export interface CapabilityRequirement {
  id: string;
  label: string;
  description: string;
  /** 工具名/描述中必须命中的领域关键词（任一） */
  toolKeywords: string[];
  /** 工具名/描述/调用摘要中需要命中的操作关键词（任一）；为空表示不限操作 */
  operationKeywords?: string[];
  /** 任意业务工具都算（用于泛化执行任务）；元工具/委派工具永远不算 */
  anyBusinessTool?: boolean;
}

export interface TaskContract {
  objective: string;
  requiredCapabilities: CapabilityRequirement[];
  acceptance: string;
  freshness: "current" | "any";
  maxAttempts: number;
}

export type TaskLifecycleState =
  | "received"
  | "running"
  | "waiting"
  | "verified"
  | "blocked"
  | "failed";

export interface TaskEvidenceTool {
  name: string;
  state: "running" | "done" | "error";
  summary?: string;
  preview?: string;
  errorCode?: string;
}

export interface TaskEvidenceResult {
  verified: boolean;
  matchedRequirements: string[];
  missingRequirements: CapabilityRequirement[];
  matchedTools: string[];
}

export interface ExecutionPlan {
  mode: TurnExecutionMode;
  reason: string;
  budgets: ActionBudget;
  requirements: CapabilityRequirement[];
  contract: TaskContract;
  /** 宿主匹配后决定的本轮工具白名单；undefined 表示不额外收窄 */
  allowedTools?: string[];
  /** 单步外部任务在本 Bot 找不到对应工具时记录缺失能力（可用于直接说明限制） */
  missingCapabilities?: string[];
}

export interface ExecutionPlanInput {
  input: string;
  attachments?: number;
  forwardedBy?: string;
  internal?: boolean;
  background?: boolean;
  silent?: boolean;
  kind?: string;
  channel?: string;
}

/** 元工具/维护工具：不能作为“实际干活”的执行证据 */
export const NON_BUSINESS_TOOLS = new Set([
  "bot_delegate",
  "tool_load",
  "skill_load",
  "skill_search",
  "context_manage",
  "update_plan",
  "history_search",
  "knowledge_search",
  "knowledge_read",
  "knowledge_list",
  "knowledge_write",
  "memory_append",
  "workspace_file_link",
  "vault_list",
  "vault_propose",
  "skill_author",
  "context_fold",
  "workspace_search_file",
  "__parallel",
  "parallel",
]);

const META_TOOL_PATTERN = /^(?:bot_delegate|tool_load|skill_(?:load|search|author)|context_manage|context_fold|update_plan|history_search|knowledge_(?:search|read|list|write)|memory_append|workspace_file_link|vault_(?:list|propose))$/;

const DIRECT_GREETING_RE =
  /^(?:你好|您好|hi|hello|hey|嗨|哈喽|谢谢|多谢|感谢|在吗|早上好|中午好|下午好|晚上好|晚安|ok|okay|好的|嗯+|哈哈+)[\s!！。.,，~～?？]*$/i;

const DIRECT_POSITIVE_RE =
  /(?:什么是|什么意思|定义|概念|解释|原理|为什么|区别|怎么理解|如何理解|举例说明|举个例子|翻译|改写|润色|续写|总结(?:一下)?(?:这段|下面|以上|上述|这篇)|计算|求解|求值|证明|推导|写一首|写个故事|讲个笑话|脑筋急转弯|^[A-Za-z0-9_.\-+ ]{2,40}(?:是什么|是啥|什么意思)[？?]?$)/i;

/** 带明确指代的“X是什么”通常依赖当前会话/外部状态，不能走直接回答 */
const CONTEXT_REFERENCE_RE = /(?:项目|任务|代号|配置|版本|刚才|之前|上次|我们|我的)/i;

/** 任何可能随时间、环境、用户状态变化的信息 */
const MUTABLE_OR_EXTERNAL_RE =
  /(?:最新|当前|现在|目前|今天|明天|昨天|实时|刚刚|近日|最近|今年|本月|几点|星期几|日期|天气|新闻|股价|价格|汇率|版本|更新|发布|状态|进度|余额|库存|热搜|邮箱|邮件|收件箱|未读|日历|日程|会议|消息|通知|聊天记录|微信|短信|电话|文件|目录|文件夹|工作区|代码库|仓库|git|配置|设置|端口|进程|服务|日志|数据库|账号|密码|订单|待办|任务列表|附件|表格|xlsx?|docx?|pdf|截图|网页|网站|搜索|查询|查一下|看看|看一下|看下|打开|读取|运行|执行|发送|发给|回复|安排|预约|修改|创建|删除|保存|记住)/i;

const PERSONAL_HISTORY_RE =
  /(?:上次|之前|刚才|前面|记得|我说过|告诉过你|我的|我们的|历史|以前|过去|偏好|习惯|记忆|摘要|继续|接着)/i;

const ACTION_RE =
  /(?:查(?:一下|看|询)?|看(?:一下|看|下)|打开|读取|读一下|列(?:一下|出)|搜索|搜一下|找一下|运行|执行|测试|构建|编译|部署|安装|下载|上传|修改|改一下|编辑|写入|写文件|创建|新建|删除|移除|发送|发给|回复|安排|预约|整理|汇总|分析|检查|确认一下|对比|生成|导出|转换|保存|记住|记录|提醒|通知|调用|启动|停止|重启|帮我(?:查|看|读|写|改|删|发|运行|执行|创建|整理|生成|处理|弄))/i;

const COMPLEX_RE =
  /(?:计划|规划|方案|多步|分阶段|全流程|端到端|重构|迁移|架构|批量|所有|整个项目|自动化|workflow|工作流|逐个|依次|先.{1,20}再.{1,20}(?:然后|最后)?|排查|定位根因|完整实现|系统性)/i;

const SINGLE_STEP_CAPABILITY_IDS = new Set([
  "email.read",
  "email.send",
  "calendar.read",
  "calendar.write",
  "messages.read",
  "messages.send",
]);

function keywordPattern(keyword: string): RegExp {
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // 英文关键词按子串匹配（mail_list / gmail_search），中文直接包含
  return new RegExp(escaped, "i");
}

function matchesAny(haystack: string, keywords: readonly string[]): boolean {
  return keywords.some((keyword) => keyword.trim() && keywordPattern(keyword.trim()).test(haystack));
}

function toolHaystack(input: { name: string; description?: string }): string {
  return (input.name + " " + (input.description ?? "")).toLowerCase();
}

/**
 * 从任务文本推断必须由真实工具执行的能力。
 * 只做保守的确定性匹配；识别不到具体能力时，若明显是动作任务，退回“至少一次业务工具调用”。
 */
export function inferCapabilityRequirements(input: string): CapabilityRequirement[] {
  const raw = input ?? "";
  const text = raw.toLowerCase();
  if (!text.trim()) return [];
  const requirements: CapabilityRequirement[] = [];
  const add = (req: CapabilityRequirement): void => {
    if (!requirements.some((entry) => entry.id === req.id)) requirements.push(req);
  };

  if (/(?:邮箱|邮件|收件箱|未读|email|e-mail|\bmail\b)/i.test(raw)) {
    const sending =
      /(?:(?:发送|发|回复|转发).{0,12}(?:邮件|邮箱|email|mail)|(?:send|reply|forward).{0,24}(?:email|mail))/i.test(raw);
    if (sending) {
      add({
        id: "email.send",
        label: "发送/回复邮件",
        description: "实际调用邮箱工具发送或回复邮件",
        toolKeywords: ["mail", "email", "imap", "smtp", "outlook", "gmail", "邮箱", "邮件"],
        operationKeywords: ["send", "reply", "forward", "compose", "发送", "回复", "转发"],
      });
    } else {
      add({
        id: "email.read",
        label: "读取当前邮箱",
        description: "实际调用邮箱工具读取/查询当前收件箱或未读邮件",
        toolKeywords: ["mail", "email", "imap", "outlook", "gmail", "邮箱", "邮件", "收件箱", "inbox"],
        operationKeywords: [
          "list",
          "inbox",
          "unread",
          "read",
          "search",
          "query",
          "get",
          "fetch",
          "recent",
          "check",
          "收件箱",
          "未读",
          "列表",
          "查询",
          "读取",
          "最近",
        ],
      });
    }
  }

  if (/(?:日历|日程|会议|calendar|schedule)/i.test(raw)) {
    const writing = /(?:添加|新增|创建|取消|删除|修改|安排|预约|create|add|delete|cancel|update)/i.test(raw);
    add(
      writing
        ? {
            id: "calendar.write",
            label: "修改日历/日程",
            description: "实际调用日历工具创建、修改或取消日程",
            toolKeywords: ["calendar", "schedule", "event", "日历", "日程", "会议"],
            operationKeywords: ["create", "add", "update", "delete", "cancel", "创建", "新增", "取消", "修改", "安排"],
          }
        : {
            id: "calendar.read",
            label: "读取当前日历",
            description: "实际调用日历工具查询当前日程",
            toolKeywords: ["calendar", "schedule", "event", "日历", "日程", "会议"],
            operationKeywords: ["list", "read", "search", "query", "get", "fetch", "today", "upcoming", "列表", "查询", "读取", "今天", "日程"],
          },
    );
  }

  const emailMatched = requirements.some((req) => req.id.startsWith("email."));
  const explicitMessage =
    /(?:发|发送|发给|回复|转发).{0,10}(?:消息|私聊|短信|微信)|(?:消息|私聊|短信|微信).{0,6}(?:列表|记录|未读|通知)|私聊|聊天记录|短信|微信|\bmessage|\bchat\b|\bdm\b/i.test(
      raw,
    );
  if ((!emailMatched || explicitMessage) && /(?:消息|私聊|聊天记录|通知|短信|微信|message|chat|dm)/i.test(raw)) {
    const sending =
      /(?:发|发送|发给|回复|转发|弹|推送).{0,10}(?:消息|私聊|短信|微信|通知)|(?:send|reply|forward|push|notify).{0,20}(?:message|chat|dm|sms|notification)/i.test(
        raw,
      );
    add(
      sending
        ? {
            id: "messages.send",
            label: "发送消息",
            description: "实际调用消息/私聊工具发送内容",
            toolKeywords: ["message", "chat", "dm", "im", "notify", "消息", "私聊", "短信", "微信", "通知"],
            operationKeywords: ["send", "reply", "post", "发送", "回复", "发给"],
          }
        : {
            id: "messages.read",
            label: "读取当前消息",
            description: "实际调用消息工具查询当前会话/未读消息",
            toolKeywords: ["message", "chat", "dm", "im", "inbox", "消息", "私聊", "聊天", "未读", "通知"],
            operationKeywords: ["list", "read", "search", "query", "get", "fetch", "unread", "recent", "列表", "查询", "读取", "未读", "最近"],
          },
    );
  }

  if (/(?:文件|目录|文件夹|工作区|代码库|仓库|git|配置|笔记|文档|file|directory|workspace|repo|config)/i.test(raw)) {
    const writing = /(?:修改|改一下|编辑|写入|写文件|创建|新建|删除|移除|保存|生成|导出|替换|write|edit|create|delete|remove|save)/i.test(raw);
    add(
      writing
        ? {
            id: "workspace.write",
            label: "修改工作区文件",
            description: "实际调用文件/命令工具完成工作区修改",
            toolKeywords: ["write", "edit", "bash", "file", "workspace", "shell", "文件", "写", "编辑", "目录"],
            operationKeywords: ["write", "edit", "create", "delete", "remove", "save", "bash", "shell", "写入", "编辑", "创建", "删除", "保存"],
          }
        : {
            id: "workspace.read",
            label: "读取当前工作区",
            description: "实际调用文件/命令工具查看当前工作区内容",
            toolKeywords: ["read", "bash", "file", "workspace", "grep", "ls", "search", "shell", "文件", "目录", "读取", "查看"],
          },
    );
  }

  if (/(?:进程|端口|服务|运行状态|日志|系统信息|主机|内存|cpu|磁盘|process|port|service|log|runtime)/i.test(raw)) {
    add({
      id: "runtime.read",
      label: "读取当前运行状态",
      description: "实际调用命令/系统工具查询当前运行状态",
      toolKeywords: ["bash", "shell", "http", "process", "service", "system", "runtime", "日志", "进程", "服务", "端口"],
    });
  }

  if (/(?:网页|网站|联网|网上|搜索资料|搜一下|百度|google|bing|web_search|browser)/i.test(raw)) {
    add({
      id: "web.read",
      label: "查询当前网络信息",
      description: "实际调用搜索或浏览器/HTTP 工具读取当前网页信息",
      toolKeywords: ["web_search", "search", "browser", "http", "fetch", "网页", "搜索", "网站"],
    });
  }

  // 没有识别到具体能力域时不强行要求“任意业务工具”：
  // 例如“分析这段话”确实不需要工具，乱加要求会把正常委托误判为未执行。
  // 具体外部状态/文件/消息/邮箱等能力域的要求仍由上面的确定性规则覆盖。
  return requirements;
}

export function buildTaskContract(input: {
  objective: string;
  requirements?: CapabilityRequirement[];
  maxAttempts?: number;
}): TaskContract {
  const objective = input.objective.trim();
  const requirements = input.requirements ?? inferCapabilityRequirements(objective);
  const labels = requirements.map((req) => req.label).join("、");
  return {
    objective,
    requiredCapabilities: requirements,
    acceptance: requirements.length
      ? `宿主必须看到本次任务内成功的工具执行证据：${labels}；工具报错、未授权、超时或仅文字回复都不算完成。`
      : "直接给出基于本次任务内容的结论；不得编造外部事实。",
    freshness: "current",
    maxAttempts: Math.max(1, Math.min(3, Math.floor(input.maxAttempts ?? 2))),
  };
}

/** 用于通知/回填的一句话验收提示 */
export function taskContractNote(contract: TaskContract): string {
  if (contract.requiredCapabilities.length === 0) return "";
  const names = contract.requiredCapabilities.map((req) => `${req.label}（${req.description}）`).join("；");
  return `[执行验收] 必须实际调用具备以下能力的工具完成任务：${names}。仅文字回复、只回复“好的/查过了”或没有成功执行记录都不算完成；查询结果为零条时也必须来自一次成功的查询。`;
}

export function isBusinessToolName(name: string): boolean {
  if (!name) return false;
  if (NON_BUSINESS_TOOLS.has(name)) return false;
  return !META_TOOL_PATTERN.test(name);
}

export function toolMatchesRequirement(
  requirement: CapabilityRequirement,
  tool: { name: string; description?: string; summary?: string; preview?: string },
): boolean {
  if (!isBusinessToolName(tool.name)) return false;
  const base = toolHaystack({ name: tool.name, description: tool.description });
  const evidenceText = (base + " " + (tool.summary ?? "") + " " + (tool.preview ?? "")).toLowerCase();
  if (requirement.anyBusinessTool) return true;
  if (requirement.toolKeywords.length > 0 && !matchesAny(base, requirement.toolKeywords)) {
    // 工具描述可能缺失（历史快照只有调用摘要/结果），再给一次机会从证据文本匹配领域词
    if (!matchesAny(evidenceText, requirement.toolKeywords)) return false;
  }
  if (requirement.operationKeywords?.length) {
    // 操作证据只看工具名/描述/调用参数摘要；结果预览里的文本可能恰好含“回复/发送”等词，不能当作执行了发送操作
    const opText = (base + " " + (tool.summary ?? "")).toLowerCase();
    if (!matchesAny(opText, requirement.operationKeywords)) return false;
  }
  return true;
}

export interface ToolCatalogEntry {
  name: string;
  description?: string;
  risk?: string;
}

/** 返回能完成这些能力要求的可用工具名（用于单步任务收窄 schema） */
export function matchCapabilityTools(
  catalog: readonly ToolCatalogEntry[],
  requirements: readonly CapabilityRequirement[],
): string[] {
  const names: string[] = [];
  for (const entry of catalog) {
    if (
      requirements.some((requirement) =>
        toolMatchesRequirement(requirement, {
          name: entry.name,
          description: entry.description,
        }),
      ) &&
      !names.includes(entry.name)
    ) {
      names.push(entry.name);
    }
  }
  return names;
}

/**
 * 单步外部任务的最终工具白名单：在能力匹配结果之外，始终保留 Bot 已启用的通用执行/读取工具。
 *
 * 很多 Bot 没有专用邮箱/IM 连接器，外部状态查询是按职责写好的脚本，必须经 bash/read 执行；
 * 若只按关键词匹配收窄，会把用户明确开启的 bash 误锁，导致 `TOOL_NOT_ALLOWED`。
 * 单步的步数约束仍由预算（maxSteps/maxToolCalls）控制，不依赖砍掉执行工具。
 */
export function singleStepAllowedTools(
  catalog: readonly ToolCatalogEntry[],
  requirements: readonly CapabilityRequirement[],
): string[] {
  const matched = matchCapabilityTools(catalog, requirements);
  if (matched.length === 0) return [];
  const general = catalog
    .filter((entry) => entry.name === "bash" || entry.name === "read")
    .map((entry) => entry.name);
  return Array.from(new Set([...matched, ...general]));
}

/** 启动委派前检查：目标 Bot 是否有具体能力对应的工具（泛化执行要求不在此拦截） */
export function missingSpecificRequirements(
  catalog: readonly ToolCatalogEntry[],
  requirements: readonly CapabilityRequirement[],
): CapabilityRequirement[] {
  return requirements.filter(
    (requirement) =>
      !requirement.anyBusinessTool && matchCapabilityTools(catalog, [requirement]).length === 0,
  );
}

/** 宿主验收：只有目标 Turn 中宿主记录的成功工具调用能作为证据，回复文本不参与判断 */
export function verifyTaskEvidence(
  contract: TaskContract,
  tools: readonly TaskEvidenceTool[],
): TaskEvidenceResult {
  const matchedRequirements: string[] = [];
  const missingRequirements: CapabilityRequirement[] = [];
  const matchedTools: string[] = [];
  for (const requirement of contract.requiredCapabilities) {
    const match = tools.find(
      (tool) =>
        tool.state === "done" &&
        toolMatchesRequirement(requirement, {
          name: tool.name,
          description: "",
          summary: tool.summary,
          preview: tool.preview,
        }),
    );
    if (match) {
      matchedRequirements.push(requirement.id);
      if (!matchedTools.includes(match.name)) matchedTools.push(match.name);
    } else {
      missingRequirements.push(requirement);
    }
  }
  return {
    verified: missingRequirements.length === 0,
    matchedRequirements,
    missingRequirements,
    matchedTools,
  };
}

export function describeMissingCapabilities(result: TaskEvidenceResult): string {
  return result.missingRequirements.map((req) => `${req.label}（${req.description}）`).join("；");
}

function isDirectEligible(input: ExecutionPlanInput): boolean {
  const text = (input.input ?? "").trim();
  if (!text) return false;
  if ((input.attachments ?? 0) > 0) return false;
  if (input.forwardedBy || input.internal || input.background || input.silent || input.kind) return false;
  if (text.length > 2_000) return false;
  if (text.includes("@")) return false;
  if (MUTABLE_OR_EXTERNAL_RE.test(text)) return false;
  if (PERSONAL_HISTORY_RE.test(text)) return false;
  if (ACTION_RE.test(text)) return false;
  if (DIRECT_GREETING_RE.test(text)) return true;
  if (DIRECT_POSITIVE_RE.test(text) && !CONTEXT_REFERENCE_RE.test(text)) return true;
  return false;
}

export function planTurnExecution(input: ExecutionPlanInput): ExecutionPlan {
  const text = (input.input ?? "").trim();
  const requirements = inferCapabilityRequirements(text);
  const contract = buildTaskContract({ objective: text, requirements });
  const forwarded = Boolean(input.forwardedBy);

  if (!forwarded && isDirectEligible(input)) {
    return {
      mode: "direct",
      reason: "stable_request",
      budgets: { softSteps: 1, hardSteps: 1, softToolCalls: 0, hardToolCalls: 0 },
      requirements: [],
      contract: buildTaskContract({ objective: text, requirements: [] }),
    };
  }

  const specificSingleStep = requirements.filter(
    (req) => !req.anyBusinessTool && SINGLE_STEP_CAPABILITY_IDS.has(req.id),
  );
  const complex =
    text.length >= 320 ||
    COMPLEX_RE.test(text) ||
    requirements.length >= 3 ||
    (requirements.some((req) => req.id === "workspace.write" || req.id === "general.execute") &&
      /(?:然后|再.{1,30}(?:然后|最后)|并且|同时|顺便|多个|全部|所有|逐个|依次)/i.test(text));

  if (specificSingleStep.length > 0 && !complex && requirements.length === specificSingleStep.length) {
    // 多步动作（“查邮件然后回复”）不压缩成单步
    const multiAction = /(?:然后|接着|再.{1,20}(?:发|回复|改|删|写|整理|保存)|并(?:且)?(?:回复|转发|发送|整理|保存))/i.test(text);
    if (!multiAction) {
      return {
        mode: "single_step_external",
        reason: "single_capability_external_state",
        budgets: { softSteps: 2, hardSteps: 3, softToolCalls: 1, hardToolCalls: 2 },
        requirements,
        contract,
      };
    }
  }

  if (complex) {
    return {
      mode: "complex",
      reason: "multi_step_or_complex_request",
      budgets: { softSteps: 8, hardSteps: 24, softToolCalls: 16, hardToolCalls: 48 },
      requirements,
      contract,
    };
  }

  return {
    mode: "standard",
    reason: forwarded ? "delegated_task" : requirements.length > 0 ? "external_or_action_request" : "default_task",
    budgets: { softSteps: 4, hardSteps: 8, softToolCalls: 8, hardToolCalls: 16 },
    requirements,
    contract,
  };
}
