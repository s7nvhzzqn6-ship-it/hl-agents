import type { Provider, ReasoningEffort, Usage, UsageCall } from "@hl/ai";
import { AgentRuntime, ToolRegistry } from "@hl/agent-core";
import type { RunEvent, RuntimeOptions, Tool, ToolResult } from "@hl/agent-core";
import {
  COMPUTER_TASK_TOOL_NAME,
  DEFAULT_COMPUTER_SETTINGS,
  summarizeToolArgs,
  type ComputerToolMode,
  type ComputerUseMode,
  type ComputerUseSettingsView,
} from "@hl/contracts";
import { asObject, fail } from "../tools/input.ts";
import type { ComputerVisualMode } from "./backend.ts";
import {
  createComputerTools,
  parseComputerActionLine,
  type ComputerToolsOptions,
} from "./tools.ts";

/** 子代理内部单步记录：随 computer_task 的 meta 返回并落盘到 turn.tools */
export interface ComputerTaskStep {
  name: string;
  state: "done" | "error";
  summary?: string;
  preview?: string;
  errorCode?: string;
}

export interface ComputerTaskToolOptions {
  /** 构造完整 computer_* 工具集（在子代理内部注册，主模型不可见） */
  computer: ComputerToolsOptions;
  /** 子代理模型：由宿主注入主 Bot 的 provider/model 与备用配置 */
  provider: Provider;
  model: string;
  /** 模型条目账单名；缺省用 model */
  modelName?: string;
  fallbackProvider?: Provider;
  fallbackModel?: string;
  /** 备用模型条目账单名；缺省用 fallbackModel */
  fallbackModelName?: string;
  /** 每次模型调用产生用量时回调（宿主据此并入主轮用量与账本） */
  onUsage?: (call: UsageCall) => void;
  authFallbackProvider?: Provider;
  workspace: string;
  maxSteps?: number;
  maxToolCalls?: number;
  maxContextChars?: number;
  temperature?: number;
  maxTokens?: number;
  reasoningEffort?: ReasoningEffort;
  logger?: (event: Record<string, unknown>) => void;
  /** 视觉输入方式：frames 时与原先一致走流式行命令且只暴露 computer_batch schema */
  visualMode?: ComputerVisualMode;
  /** 操作目标；决定子代理提示词 */
  target?: "local" | "remote-linux";
  /** 用户接管/急停检测，与主 runtime 的流式动作保持一致 */
  userInterrupt?: () => boolean | Promise<boolean>;
  /** 覆盖子代理系统提示词（测试用） */
  systemPrompt?: string;
  /** 只读检索工具（知识库 / 联网搜索）：子代理遇到不认识的应用时可自行查用法 */
  researchTools?: Tool[];
}

export interface ComputerSubAgentPromptOptions {
  mode: ComputerUseMode;
  stopHotkey: string;
  target?: "local" | "remote-linux";
  visualMode?: ComputerVisualMode;
  toolMode?: ComputerToolMode;
}

/**
 * 电脑操作子代理的专用系统提示词。
 * 原主 Bot 的电脑操作纪律全部收拢到这里，主 Bot 只保留委派说明，
 * 这样桌面操作不会偏离，也不会把截图与中间交互塞进主对话上下文。
 */
export function buildComputerSubAgentPrompt(input: ComputerSubAgentPromptOptions): string {
  const { mode, stopHotkey } = input;
  const remoteLinux = input.target === "remote-linux";
  const frames = (input.visualMode ?? "frames") === "frames";
  const lines: string[] = [
    "你是主助手委派的电脑操作执行子代理：只负责完成本轮桌面任务，自己观察、定位、操作并验证。完成或确认无法完成后，用简洁可核对的话总结（做了什么、看到什么、是否成功、还缺什么）；不要编造未执行或未验证的操作。",
    remoteLinux
      ? "## 电脑操作（computer_*，操作远端 Linux 桌面）"
      : "## 电脑操作（computer_*，操作本机桌面）",
    remoteLinux
      ? "目标是通过 SSH 连接的远端 Linux（GNOME Wayland）桌面，所有截图、键鼠与控件操作都在远端。按名称找控件优先 snapshot + computer_invoke / computer_set_value / computer_focus，不要凭像素猜；Linux 快照不返回绝对坐标，坐标点击用 screenshot 上的图片像素（工具自动换算）。窗口切换/关闭在 Wayland 下有限，优先控件动作与键盘快捷键。桌面锁屏时停止尝试并提示用户先在远端解锁。"
      : "目标是本机桌面：启动/切换应用优先用键鼠和系统快捷键，先看结果里的前台应用名确认已切换。按名称找控件优先 snapshot（行命令 `snapshot`），再用 click #N / press #N / type #N / focus #N（编号来自最近一次 snapshot）；目标文字明确但坐标不确定时用 `click_text 文本` 或 `locate 文本`。坐标用 screenshot / computer_batch 截图上的图片像素 [x, y]，工具会按缩放与 region 自动换算，不要乘倍数；绝不能用 bash screencapture 的坐标去点 computer 工具。",
    "- 需要看画面时才在 computer_batch 末尾放一个 screenshot（结果自带图片，直接分析，不要重复 image_view）；只需留档用 `screenshot --no-context`。控件树过长用 `snapshot --only buttons|inputs|text --offset N --limit N --brief --grep 关键词` 分页/筛选；可在 computer_screenshot 传 expected_window 做前台窗口围栏。",
    "- computer_batch 每批最多 12 条；click/type/press 连着写，只在整批末尾放一个 screenshot 验证，中间不要每步 wait/截图（本机键鼠有拟人停顿，连写即可）。页面跳转/应用启动后只在末尾放 800–1500ms wait，不要用 3000–5000ms 长等待。",
    "- 等窗口/控件出现用 computer_wait 条件等待，少用固定 sleep；同一动作失败两次或连续 2 次截图无实质变化就换思路或收尾，不要原样重试；完成前确认结果符合任务目标。",
    "绘图任务：用户明确要求用鼠标键盘在画图软件里画/验证电脑操作时，必须用 computer_* 完成，不要偷换成 Python；只有目标仅是产出图片文件时才优先用 bash+Python（PIL / matplotlib / svgwrite）或 HTML+SVG 生成 PNG/SVG。",
    "画图软件（mspaint）速查手册（目标应用是画图时直接用）：① 打开：Win+R 输入 mspaint 回车，Win+Up 最大化；② 找工具：`snapshot --brief --only buttons --grep 椭圆|直线|铅笔|填充|橡皮`，用 `click #N` 或 `click_text 工具名`，不要凭像素猜；③ 颜色：左键色块设颜色 1（前景色 / 铅笔），右键色块设颜色 2（形状填充色），用 `snapshot --brief --grep 颜色` 找到「粉色/红色/黑色」后 `right_click #N`；④ 形状：填充下拉选「纯色填充」（绝不能「无填充」，无填充+无边框会透明），轮廓选「无边框」，设完 Escape 关菜单；⑤ 绘制：drag 起终点都在白色画布内，批次末尾 screenshot 验证；⑥ 选区虚线没消失：Escape 或点画布空白处；⑦ 保存：Ctrl+S 打开另存为，输入文件名回车并截图确认。",
    "mspaint 硬规则：drag 前先 `press Escape` 关菜单并截图确认；同一颜色/状态最多确认 2 次，不反复进「编辑颜色」改 RGB；严禁『画一笔→Ctrl+Z→换色→再画』循环，连续撤销或重画超过 2 次就停止并用当前最好结果收尾；drag 后画布无新增颜色先查菜单/填充/边界，不要直接撤销，连续 2 次 drag 无变化就停止报告。",
    "- 效率优先：computer_batch ≤12 条（宁可拆成 2 批 6–8 条，塞多了整批被拒）；连续 2 次截图无变化就改动作或收尾；完成度优先于美观，先把主要形状画上画布并保存，不为「像」耗几十步。",
    "- 遇到不认识的菜单/按钮/软件，可先用 knowledge_search / web_search 查简明要点（最多 2 次，知识库优先），拿到就回桌面，不复制整篇教程；检索不能替代看当前屏幕。",
    mode === "manual"
      ? "当前为手动批准模式：有副作用的操作需要用户先在对话框输入 /computer 批准当前 Bot；被拒绝时把原因写进最终结果，提示用户输入 /computer，不要反复重试。"
      : mode === "readonly"
        ? "当前为只读模式：只能截图、控件快照、窗口列表、读光标与等待；需要操作时在最终结果里说明并提示用户到「全局设置 → 电脑操作」切换模式。"
        : mode === "dry-run"
          ? "当前为干跑模式：键鼠动作不会真正落地，工具会回报将执行的动作；据此验证计划并在结果里说明。"
          : mode === "guide"
            ? "当前为引导模式：只读取屏幕与控件并在最终结果里给出用户可照做的分步指导，不要尝试调用有副作用的 computer_* 工具。"
            : mode === "background"
              ? "当前为后台注入模式：只用 computer_snapshot 定位元素，再用 computer_invoke / computer_set_value / computer_focus 操作目标应用；不要移动指针或抢占前台，坐标点击与坐标输入会被拒绝。"
              : "当前为自动模式：可直接调用全部 computer_* 工具，危险上下文也不会拦截，由你自行判断并安排操作（误操作可用撤销等普通操作恢复）。",
    remoteLinux
      ? "接管提示条显示在远端桌面顶部，点「停止」或调用 computer_stop 可急停（Wayland 不支持通用全局热键）；急停后除 computer_doctor 外都会被拒绝。结束或暂时不用时调用 computer_stop 收起提示条（hard=true 仅在用户要求停止时使用）。"
      : `接管提示条显示在屏幕顶部，用户可按 ${stopHotkey} 或点「停止」急停；急停后除 computer_doctor 外都会被拒绝。结束或暂时不用时调用 computer_stop 收起提示条（hard=true 仅在用户要求停止时使用）。`,
  ];
  if (frames) {
    lines.push(
      "## 流式电脑操作（逐行命令）",
      "当前为流式动作模式：每行一条命令立即执行；推荐用 computer_batch 一次提交 2..12 条行命令数组，按顺序执行并只回最后一张截图，减少模型往返。除 computer_batch 外的 computer_* 不暴露 JSON tool_call，控件与键鼠动作一律用行命令表达。",
      "每批动作前先用 1–2 句纯文字写清计划（对象的画布坐标、尺寸、顺序、颜色，例如『头部椭圆：中心 700,500，宽 300 高 220，粉色；鼻子：中心 480,520，宽 120 高 90』），再输出命令；不要边看边试探或反复点同一坐标。坐标算定就执行，错了只 Ctrl+Z 撤刚画的一笔，不连按清空重来。",
      "语法：click x y / right_click x y / double_click x y / click #N / right_click #N / double_click #N / click_text 文本 / locate 文本 / move x y / drag x1 y1 x2 y2 / type 文本 / type #N 文本 / press ctrl+c / press #N / focus #N / hold ctrl / release ctrl / hold mouse left / release mouse / scroll x y down 3（最多 20 格，超过自动截到 20）/ screenshot / screenshot --no-context / snapshot [--depth N] [--nodes N] [--only buttons|inputs|text] [--offset N] [--limit N] [--brief] [--grep 关键词] / windows / cursor / activate <hwnd> / close_window <hwnd> / move_window <hwnd> x y w h / wait 1000 / doctor / stop / done；#N 来自最近一次 snapshot，编号过期需重新 snapshot；computer_batch 每批最多 12 条，直接逐行输出每轮最多立即执行 8 条。",
      "先 screenshot 看屏幕，之后一批动作只在末尾 screenshot 验证一次；只读检查用 snapshot；不要重复已执行过的动作。完成或确认无法完成后停止输出命令，用 1–3 句话总结，并在最后单独一行输出 done（不能只输出 done 无总结）。",
      input.visualMode === "video-stream"
        ? "当前模型支持连续视频流，按画面变化连续推进，仍用行命令落地动作。"
        : "当前模型不支持连续视频流，使用离散截图；尽量裁剪 region 并降低 scale 控制开销。",
    );
  } else {
    lines.push(
      "用 JSON tool_call 调用 computer_* 工具：优先控制树定位（computer_snapshot + computer_invoke / computer_set_value / computer_focus），需要看画面时再用 computer_screenshot，动作后重新截图或快照验证。",
      input.visualMode === "text-only"
        ? "当前模型不接收截图图片：截图只返回文件路径与文字信息，优先用控件树、窗口列表、computer_locate_text / computer_click_text 与文字观测。"
        : "当前可直接查看工具结果里的截图图片。",
    );
  }
  if (input.toolMode === "lite") {
    lines.push(
      "当前为精简工具档：只注册了截图、快照、批量命令（computer_batch）、点击、输入、按键、滚动、等待、读光标、文字定位/点击、停止与切换模式等常用工具；computer_invoke / computer_set_value / computer_focus / 窗口类工具不在 JSON tool_call 里，控件操作请改用 computer_batch 行命令（如 press #N / type #N / focus #N / activate <hwnd>）或键盘方式完成。",
    );
  }
  return lines.join("\n");
}

/** 子代理单轮最多执行多少批动作：避免无进展时耗满主 Bot 传进来的 999 步 */
export const COMPUTER_SUBAGENT_MAX_STEPS = 48;
/** 连续多少批只观察（截图 / 快照 / 窗口 / 等待）不动作，就判定为无进展并提前终止 */
export const COMPUTER_SUBAGENT_NO_PROGRESS_BATCHES = 6;
const MUTATING_TOOL_NAMES = new Set([
  "computer_click", "computer_drag", "computer_move_mouse", "computer_scroll",
  "computer_type", "computer_keypress", "computer_hold", "computer_release",
  "computer_invoke", "computer_set_value", "computer_focus", "computer_click_text",
]);
/** 查资料是有效进展：既不算动作也不算“只观察不动作”，避免查两次就触发熔断 */
const NEUTRAL_TOOL_NAMES = new Set([
  "knowledge_search", "knowledge_read", "knowledge_list", "web_search",
]);
/** 判断一次工具调用是否真正动了界面：computer_batch 需要逐条解析行命令 */
function toolHasMutatingAction(name: string, args: unknown): boolean {
  if (MUTATING_TOOL_NAMES.has(name)) return true;
  if (name !== "computer_batch") return false;
  let commands: unknown;
  try {
    const parsedArgs = typeof args === "string" ? JSON.parse(args) : args;
    commands = asObject(parsedArgs ?? {}).commands;
  } catch {
    return false;
  }
  if (!Array.isArray(commands)) return false;
  return commands.some((command) => {
    if (typeof command !== "string") return false;
    const parsed = parseComputerActionLine(command);
    return Boolean(parsed && MUTATING_TOOL_NAMES.has(parsed.name));
  });
}

function cleanSubAgentText(text: string, streaming: boolean): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  if (!streaming) return trimmed;
  const kept: string[] = [];
  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.toLowerCase() === "done") continue;
    // 流式模式下动作命令也以文本形式出现在回复里，不要当成结果
    if (parseComputerActionLine(line)) continue;
    kept.push(rawLine);
  }
  return kept.join("\n").trim();
}

function previewResult(result: ToolResult): { preview?: string; errorCode?: string } {
  const raw = result.ok ? result.content : result.content || result.error?.message || "";
  const text = raw.trim();
  const preview = text ? text.split(/\r?\n/).slice(0, 3).join("\n").slice(0, 400) : "";
  return {
    ...(preview ? { preview } : {}),
    ...(result.error?.code ? { errorCode: result.error.code } : {}),
  };
}

/**
 * 构造主模型可见的 computer_task 工具：
 * 每次调用新建独立的 AgentRuntime 与完整 computer_* 工具集，子代理的消息历史在任务结束后丢弃，
 * 只把最终文本结果（content）与精简步骤（meta.computerSteps）返回给主 Bot。
 */
export function createComputerTaskTool(options: ComputerTaskToolOptions): Tool {
  if (!options || !options.computer || typeof options.computer.getConfig !== "function") {
    throw new Error("createComputerTaskTool: computer options are required");
  }
  const visualMode: ComputerVisualMode = options.visualMode ?? "frames";
  const frames = visualMode === "frames";
  return {
    name: COMPUTER_TASK_TOOL_NAME,
    description:
      "把桌面 GUI 操作委派给独立子代理：它自己截图、定位、操作并验证，只返回最终文本结果（中间步骤不进当前上下文）。" +
      "需要操作本机桌面或远端 Linux 桌面时调用；goal 写清应用/窗口、目标、输入内容与成功判据；context 可传 3–8 条相关踩坑要点，不要塞整篇文档或坐标。子代理自带只读检索工具，可自己查不认识的软件用法。",
    risk: "write",
    idempotent: false,
    parallelSafe: false,
    inputSchema: {
      type: "object",
      properties: {
        goal: {
          type: "string",
          description:
            "要完成的桌面任务目标：应用/窗口、要执行的操作与输入内容、完成判据；一次只写一个明确任务。",
        },
        context: {
          type: "string",
          description:
            "可选：从知识库 / 技能中提炼的相关经验要点，帮助子代理避免重复踩坑（例如『画图里无填充+无边框形状不可见』）。只写要点，不写整篇文档或具体坐标。",
        },
      },
      required: ["goal"],
      additionalProperties: false,
    },
    async run(raw, ctx): Promise<ToolResult> {
      let goal = "";
      let context = "";
      try {
        const input = asObject(raw ?? {});
        goal = typeof input.goal === "string" ? input.goal.trim() : "";
        context = typeof input.context === "string" ? input.context.trim() : "";
      } catch (error) {
        return fail("INVALID_ARGS", error instanceof Error ? error.message : String(error));
      }
      if (!goal) return fail("INVALID_ARGS", "goal must be a non-empty string");
      if (goal.length > 4000) goal = goal.slice(0, 4000);
      if (context.length > 4000) context = context.slice(0, 4000);
      // 主助手把知识库/技能里提炼过的经验带进来：子代理没有跨委派记忆
      const taskGoal = context
        ? `${goal}\n\n## 主助手提供的背景经验（仅供参考，按实际画面判断）\n${context}`
        : goal;

      const config: ComputerUseSettingsView = {
        ...DEFAULT_COMPUTER_SETTINGS,
        ...options.computer.getConfig(),
      };
      if (config.mode === "disabled") {
        return fail(
          "COMPUTER_DISABLED",
          "电脑操作已禁用：请在「全局设置 → 电脑操作」启用并选择模式后再试",
        );
      }
      if (ctx.signal.aborted) {
        return {
          ok: false,
          content: "电脑操作子代理已中止：本轮已取消。",
          error: { code: "COMPUTER_TASK_ABORTED", message: "电脑操作子代理已中止", retryable: false },
        };
      }

      const tools = createComputerTools(options.computer);
      const registry = new ToolRegistry();
      for (const tool of tools) {
        // frames 模式与原先主 runtime 一致：只暴露 computer_batch，其余通过行式流式动作执行
        registry.register(frames && tool.name !== "computer_batch" ? { ...tool, hidden: true } : tool);
      }
      // 检索工具始终可见（含 frames 模式）：子代理可以自己查“这个软件怎么用”，不靠主 Bot 喂答案
      for (const tool of options.researchTools ?? []) {
        registry.register(tool);
      }
      const systemPrompt =
        options.systemPrompt ??
        buildComputerSubAgentPrompt({
          mode: config.mode,
          stopHotkey: config.stopHotkey,
          target: options.target,
          visualMode,
          toolMode: config.toolMode,
        });
      const maxSteps = Math.max(1, options.maxSteps ?? 12);
      const maxToolCalls = Math.max(1, options.maxToolCalls ?? 32);
      const runtimeOptions: RuntimeOptions = {
        provider: options.provider,
        model: options.model,
        ...(options.modelName ? { modelName: options.modelName } : {}),
        ...(options.fallbackProvider ? { fallbackProvider: options.fallbackProvider } : {}),
        ...(options.fallbackModel ? { fallbackModel: options.fallbackModel } : {}),
        ...(options.fallbackModelName ? { fallbackModelName: options.fallbackModelName } : {}),
        ...(options.onUsage ? { onUsage: options.onUsage } : {}),
        ...(options.authFallbackProvider
          ? { authFallbackProvider: options.authFallbackProvider }
          : {}),
        tools: registry,
        systemPrompt,
        workspace: options.workspace,
        maxSteps,
        maxToolCalls,
        ...(options.maxContextChars !== undefined
          ? { maxContextChars: options.maxContextChars }
          : {}),
        ...(options.temperature !== undefined ? { temperature: options.temperature } : {}),
        ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
        ...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
        ...(options.logger ? { logger: options.logger } : {}),
        ...(options.userInterrupt ? { userInterrupt: options.userInterrupt } : {}),
        ...(frames
          ? {
              streamActionLine: parseComputerActionLine,
              concurrentStreamActions: true,
              streamDoneLine: (line: string) => line.trim() === "done",
              streamPlannerLoop: true,
            }
          : {}),
      };
      const runtime = new AgentRuntime(runtimeOptions);

      const started = Date.now();
      const steps: ComputerTaskStep[] = [];
      const pending = new Set<ComputerTaskStep>();
      const byCallId = new Map<string, ComputerTaskStep>();
      const controller = new AbortController();
      const onParentAbort = () => controller.abort();
      if (ctx.signal.aborted) controller.abort();
      else ctx.signal.addEventListener("abort", onParentAbort, { once: true });
      const stream = runtime.run(taskGoal, controller.signal);
      let currentStepText = "";
      let lastText = "";
      let errorInfo: { code?: string; message: string } | undefined;
      let usage: Usage | undefined;
      let aborted = false;
      let breakerReason: string | undefined;
      let observationStreak = 0;
      try {
        for await (const event of stream as AsyncIterable<RunEvent>) {
          if (event.type === "step") {
            if (currentStepText.trim()) lastText = currentStepText;
            currentStepText = "";
          } else if (event.type === "text") {
            currentStepText += event.delta;
          } else if (event.type === "tool_call") {
            const summary = summarizeToolArgs(event.call.name, event.call.arguments);
            const step: ComputerTaskStep = {
              name: event.call.name,
              state: "done",
              ...(summary ? { summary } : {}),
            };
            steps.push(step);
            pending.add(step);
            byCallId.set(event.call.id, step);
            if (NEUTRAL_TOOL_NAMES.has(event.call.name)) {
              // 查资料是进展，不改变观察计数
            } else if (toolHasMutatingAction(event.call.name, event.call.arguments)) {
              observationStreak = 0;
            } else {
              observationStreak += 1;
              if (
                observationStreak >= COMPUTER_SUBAGENT_NO_PROGRESS_BATCHES &&
                !breakerReason
              ) {
                breakerReason = `连续 ${observationStreak} 批只截图 / 快照，没有执行任何操作`;
                controller.abort();
              }
            }
          } else if (event.type === "tool_result") {
            const step = byCallId.get(event.call.id);
            if (step) {
              pending.delete(step);
              step.state = event.result.ok ? "done" : "error";
              Object.assign(step, previewResult(event.result));
              if (!step.summary) {
                const summary = summarizeToolArgs(event.call.name, event.call.arguments);
                if (summary) step.summary = summary;
              }
            }
          } else if (event.type === "done") {
            if (currentStepText.trim()) lastText = currentStepText;
            usage = event.usage;
            break;
          } else if (event.type === "error") {
            if (currentStepText.trim()) lastText = currentStepText;
            if (event.code === "ABORTED" || event.code === "INTERRUPTED") aborted = true;
            errorInfo = { code: event.code, message: event.message };
            break;
          }
        }
      } finally {
        ctx.signal.removeEventListener("abort", onParentAbort);
        // 中止时未收到结果的步骤按失败收尾，避免展示成已完成
        for (const step of pending) {
          step.state = "error";
          if (!step.preview) step.preview = "未返回结果（已中止）";
        }
        pending.clear();
      }
      if (ctx.signal.aborted || controller.signal.aborted) aborted = true;

      const streaming = frames;
      const cleaned = cleanSubAgentText(lastText, streaming);
      const resultCode = breakerReason
        ? "COMPUTER_NO_PROGRESS"
        : errorInfo?.code === "MAX_STEPS"
          ? "COMPUTER_STEP_LIMIT"
          : errorInfo?.code;
      const meta = {
        computerSteps: steps,
        ...(usage ? { usage } : {}),
        ...(resultCode ? { errorCode: resultCode } : {}),
      };
      options.logger?.({
        event: "computer_task.finish",
        botId: options.computer.botId,
        steps: steps.length,
        aborted,
        durationMs: Date.now() - started,
        ...(resultCode ? { code: resultCode } : {}),
        ...(breakerReason ? { reason: breakerReason } : {}),
        ...(usage ? { usage } : {}),
      });

      if (aborted) {
        if (breakerReason) {
          const message = `电脑操作子代理已提前终止：${breakerReason}。请换用控件树 / 快捷键，或把任务拆成更小的目标后重试。`;
          return {
            ok: false,
            content: message,
            error: { code: "COMPUTER_NO_PROGRESS", message, retryable: false },
            meta,
          };
        }
        const interrupted = errorInfo?.code === "INTERRUPTED";
        const code = interrupted ? "COMPUTER_INTERRUPTED" : "COMPUTER_TASK_ABORTED";
        const message = interrupted
          ? "电脑操作子代理已停止：用户接管或请求停止电脑操作。"
          : "电脑操作子代理已中止：本轮已取消或收到停止请求。";
        return {
          ok: false,
          content: message,
          error: { code, message, retryable: false },
          meta,
        };
      }
      if (errorInfo) {
        const code = resultCode ?? "COMPUTER_FAILED";
        const content =
          errorInfo.code === "MAX_STEPS"
            ? `${cleaned ? `${cleaned}\n\n` : ""}电脑操作子代理已达到 ${steps.length} 步上限并停止；请把任务拆成更小的目标后继续。`
            : cleaned
              ? `${cleaned}\n\n（子代理异常结束：${errorInfo.message}）`
              : `电脑操作子代理执行失败：${errorInfo.message}`;
        return {
          ok: false,
          content,
          error: { code, message: errorInfo.message, retryable: false },
          meta,
        };
      }
      const content =
        cleaned ||
        `电脑操作子代理已结束（共执行 ${steps.length} 步），但没有返回文字总结。`;
      return { ok: true, content, meta };
    },
  };
}
