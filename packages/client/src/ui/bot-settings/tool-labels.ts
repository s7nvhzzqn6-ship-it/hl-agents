export const TOOL_LABELS_CLIENT: Record<string, string> = {
  read: "读取文件",
  write: "写入文件",
  edit: "编辑文件",
  bash: "执行命令",
  http_request: "发送网络请求",
  browser: "浏览网页",
  web_search: "联网搜索",
  workspace_search: "搜索工作区文件",
  image_generate: "生成图片",
  history_search: "搜索历史记录",
  task_specialists: "查看可委派 Bot",
  task_assign: "分派任务",
  task_resume: "恢复任务",
  task_followup: "补充任务材料",
  task_switch: "转派任务",
  task_report: "回报任务结果",
  note_write: "写入私有笔记",
  note_read: "读取私有笔记",
  note_list: "列出私有笔记",
  bot_delegate: "委派其他 Bot",
  bot_list: "列出 Bot",
  bot_create: "创建 Bot",
  bot_configure: "配置 Bot",
};

export const TOOL_DESCRIPTIONS_CLIENT: Record<string, string> = {
  read: "读取工作区内的文件",
  write: "写入或覆盖文件",
  edit: "按唯一原文片段修改文件",
  bash: "在工作区内执行终端命令",
  http_request: "发送受控网络请求，可引用凭证",
  browser: "读取网页标题与正文，可引用凭证",
  web_search: "搜索互联网并返回标题、链接与摘要",
  workspace_search: "按关键词定位工作区里的代码与文档行",
  image_generate: "根据文字提示生成图片并保存",
  history_search: "查找已完成的历史对话和长期记录",
  task_specialists: "查看当前可接收任务的 Bot 档案",
  task_assign: "把一件完整任务交给一个 Bot 执行",
  task_resume: "带上用户决定继续一个等待中的任务",
  task_followup: "给未结案任务补充材料或约束",
  task_switch: "把开放任务改派给另一个 Bot",
  task_report: "回报任务最终结果或等待用户决定",
  note_write: "写入只属于当前 Bot 的私有笔记",
  note_read: "读取当前 Bot 的一份私有笔记",
  note_list: "列出当前 Bot 的私有笔记",
  bot_list: "列出所有 Bot 及其运行状态",
  bot_create: "创建新的主 Bot",
  bot_configure: "修改 Bot 的名字、目录或模型",
  bot_delegate: "后台委派给其他 Bot，完成后自动回填结果",
};

export const TOOL_STATE_LABELS: Record<string, string> = {
  running: "运行中",
  done: "完成",
  error: "失败",
};

export function toolLabel(name: string): string {
  const known = TOOL_LABELS_CLIENT[name];
  if (known) return known;
  // 连接器工具由各包清单自行描述，客户端不再内置具体连接器的标签。
  if (name.startsWith("connector_")) return name.slice("connector_".length).replace(/_/g, " ");
  return name;
}

export function toolDescription(name: string, fallback: string): string {
  return TOOL_DESCRIPTIONS_CLIENT[name] ?? fallback;
}

export function toolStateLabel(state: string): string {
  return TOOL_STATE_LABELS[state] ?? state;
}
