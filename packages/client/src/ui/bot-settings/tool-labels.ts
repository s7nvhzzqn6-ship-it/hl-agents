import { PLAN_TOOL_NAME } from "@hl/protocol";

export const TOOL_LABELS_CLIENT: Record<string, string> = {
  read: "读取文件",
  [PLAN_TOOL_NAME]: "更新任务计划",
  write: "写入文件",
  edit: "编辑文件",
  bash: "执行命令",
  http_request: "发送网络请求",
  browser: "浏览网页",
  web_search: "联网搜索",
  workspace_search: "搜索工作区文件",
  workspace_file_link: "生成文件下载链接",
  image_generate: "生成图片",
  history_search: "搜索历史记录",
  note_write: "写入私有笔记",
  note_read: "读取私有笔记",
  note_list: "列出私有笔记",
  bug_list: "Bug 单列表",
  issue_list: "问题列表",
  bot_delegate: "委派其他 Bot",
  bot_list: "列出 Bot",
  bot_create: "创建 Bot",
  bot_configure: "配置 Bot",
};

export const TOOL_DESCRIPTIONS_CLIENT: Record<string, string> = {
  read: "读取工作区内的文件",
  [PLAN_TOOL_NAME]: "维护复杂任务的步骤清单与完成进度",
  write: "写入或覆盖文件",
  edit: "按唯一原文片段修改文件",
  bash: "在工作区内执行终端命令",
  http_request: "发送受控网络请求，可引用凭证",
  browser: "读取网页标题与正文，可引用凭证",
  web_search: "搜索互联网并返回标题、链接与摘要",
  workspace_search: "按关键词定位工作区里的代码与文档行",
  workspace_file_link: "为工作区文件生成可直接下载的页面链接",
  image_generate: "根据文字提示生成图片并保存",
  history_search: "查找已完成的历史对话和长期记录",
  note_write: "写入只属于当前 Bot 的私有笔记",
  note_read: "读取当前 Bot 的一份私有笔记",
  note_list: "列出当前 Bot 的私有笔记",
  bot_list: "列出所有 Bot 及其运行状态",
  bot_create: "创建新的 Bot",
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
