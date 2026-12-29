import type { WorkflowDefinition, WorkflowStep } from "@hl/contracts";

export const STEP_LABELS: Record<WorkflowStep["type"], string> = {
  agent: "Bot 步骤",
  condition: "条件分支",
  approval: "人工卡点",
  notify: "通知",
  wait: "等待",
};

type TemplateStep = WorkflowStep extends infer T
  ? T extends { type: "agent" }
    ? Omit<T, "botId">
    : T
  : never;

export interface WorkflowTemplate {
  name: string;
  steps: TemplateStep[];
}

export const WORKFLOW_TEMPLATES: WorkflowTemplate[] = [
  {
    name: "日报汇总",
    steps: [
      {
        id: "build",
        label: "生成日报",
        type: "agent",
        prompt: "汇总今天的关键信息，生成日报",
      },
      {
        id: "check",
        label: "判断是否成功",
        type: "condition",
        expression: 'steps.build.status == "succeeded"',
        onTrue: "notify",
        onFalse: "fail_notice",
      },
      {
        id: "notify",
        label: "发送日报",
        type: "notify",
        message: "{{workflow.name}} 完成",
        channels: [{ type: "desktop" }],
      },
      {
        id: "fail_notice",
        label: "失败提醒",
        type: "notify",
        message: "日报生成失败：{{run.error}}",
        channels: [{ type: "desktop" }],
      },
    ],
  },
  {
    name: "文件到达处理",
    steps: [
      {
        id: "handle",
        label: "处理文件",
        type: "agent",
        prompt: "处理新到达的文件 {{event.path}}",
      },
      {
        id: "done",
        label: "处理结果",
        type: "notify",
        message: "文件处理完成",
        channels: [{ type: "desktop" }],
      },
    ],
  },
  {
    name: "审批后发布",
    steps: [
      { id: "draft", label: "生成草稿", type: "agent", prompt: "准备发布内容" },
      { id: "review", label: "人工确认", type: "approval", title: "确认发布内容", onReject: "abort" },
      {
        id: "publish",
        label: "发布通知",
        type: "notify",
        message: "已发布",
        channels: [{ type: "desktop" }],
      },
    ],
  },
];

export function workflowTemplateInput(
  template: WorkflowTemplate,
  botId: string,
): Partial<WorkflowDefinition> {
  return {
    name: template.name,
    botId,
    steps: template.steps.map((step) =>
      step.type === "agent" ? ({ ...step, botId } as WorkflowStep) : (step as WorkflowStep),
    ),
    enabled: true,
    draft: true,
  };
}

