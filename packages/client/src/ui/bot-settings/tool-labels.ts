import { COMPUTER_TASK_TOOL_NAME, errorLabelOf, PLAN_TOOL_NAME } from "@hl/contracts";

export const TOOL_LABELS_CLIENT: Record<string, string> = {
  read: "读取文件",
  [PLAN_TOOL_NAME]: "更新任务计划",
  write: "写入文件",
  edit: "编辑文件",
  bash: "执行命令",
  http_request: "发送网络请求",
  browser: "浏览网页",
  browser_open: "打开网页",
  browser_snapshot: "读取页面快照",
  browser_screenshot: "截取页面",
  browser_act: "操作页面",
  browser_read: "读取页面文本",
  browser_observe: "读取浏览器日志",
  browser_wait: "等待页面状态",
  browser_tabs: "管理浏览器标签",
  browser_handoff: "请求人工操作",
  browser_script: "执行浏览器脚本",
  browser_space_create: "创建浏览器 Space",
  browser_space_list: "列出浏览器 Space",
  browser_space_select: "切换浏览器 Space",
  browser_space_close: "关闭浏览器 Space",
  browser_space_control: "控制浏览器 Space",
  web_search: "联网搜索",
  workspace_search: "搜索工作区文件",
  workspace_file_link: "生成文件下载链接",
  image_generate: "生成图片",
  history_search: "搜索历史记录",
  note_write: "写入私有笔记",
  note_read: "读取私有笔记",
  note_list: "列出私有笔记",
  memory_append: "写入长期记忆",
  run_script: "执行封装脚本",
  bug_list: "Bug 单列表",
  issue_list: "问题列表",
  bot_delegate: "委派其他 Bot",
  bot_list: "列出 Bot",
  bot_create: "创建 Bot",
  bot_configure: "配置 Bot",
  [COMPUTER_TASK_TOOL_NAME]: "电脑操作（子代理）",
  computer_screenshot: "截取桌面",
  computer_snapshot: "读取控件树",
  computer_list_windows: "列出窗口",
  computer_get_cursor_position: "读取鼠标位置",
  computer_wait: "等待界面状态",
  computer_click: "点击桌面",
  computer_type: "输入文字",
  computer_keypress: "按下快捷键",
  computer_scroll: "滚动桌面",
  computer_drag: "拖拽桌面",
  computer_move_mouse: "移动鼠标",
  computer_invoke: "触发控件",
  computer_set_value: "设置控件值",
  computer_focus: "聚焦控件",
  computer_activate_window: "激活窗口",
  computer_move_window: "移动窗口",
  computer_close_window: "关闭窗口",
  computer_doctor: "电脑操作自检",
  computer_browser: "列出调试页面",
  computer_set_mode: "修改电脑操作模式",
  computer_stop: "结束电脑接管",
};

export const TOOL_DESCRIPTIONS_CLIENT: Record<string, string> = {
  read: "读取工作区内的文件",
  [PLAN_TOOL_NAME]: "维护复杂任务的步骤清单与完成进度",
  write: "写入或覆盖文件",
  edit: "按唯一原文片段修改文件",
  bash: "在工作区内执行终端命令",
  http_request: "发送受控网络请求，可引用凭证",
  browser: "读取网页标题与正文，可引用凭证",
  browser_open: "在共享浏览器打开网页并返回语义快照",
  browser_snapshot: "读取当前页面的可交互元素与可见文本",
  browser_screenshot: "截取页面图像并作为多模态输入查看",
  browser_act: "点击、填写、按键、滚动、选择或悬停页面元素",
  browser_read: "读取当前页面或指定元素的可见文本",
  browser_observe: "读取 console 日志与网络请求记录（不含响应体）",
  browser_wait: "等待页面加载、元素出现或元素包含指定文本",
  browser_tabs: "列出、新建、切换或关闭共享浏览器标签页",
  browser_handoff: "自动化多次失败后请求用户亲自操作浏览器并等待确认",
  browser_script: "一次执行多步浏览器操作；默认受控 helper，底层 evaluate/cdp 需显式开启",
  browser_space_create: "创建独立的浏览器任务空间",
  browser_space_list: "查看 Space、状态与页面数量",
  browser_space_select: "切换当前 Agent 操作的 Space",
  browser_space_close: "关闭非默认 Space 与其页面",
  browser_space_control: "暂停、继续或请求用户接管 Space",
  web_search: "搜索互联网并返回标题、链接与摘要",
  workspace_search: "按关键词定位工作区里的代码与文档行",
  workspace_file_link: "为工作区文件生成可直接下载的页面链接",
  image_generate: "根据文字提示生成图片并保存",
  history_search: "查找已完成的历史对话和长期记录",
  note_write: "写入只属于当前 Bot 的私有笔记",
  note_read: "读取当前 Bot 的一份私有笔记",
  note_list: "列出当前 Bot 的私有笔记",
  memory_append: "把长期教训/偏好追加到本 Bot 的 MEMORY.md，自动去重并刷新上下文",
  run_script: "列出或直接执行工作区 scripts/ 下的可复用脚本，自动转义参数",
  bot_list: "列出所有 Bot 及其运行状态",
  bot_create: "创建新的 Bot",
  bot_configure: "修改 Bot 的名字、目录或模型",
  bot_delegate: "后台委派给其他 Bot，完成后自动回填结果",
  [COMPUTER_TASK_TOOL_NAME]: "把桌面 GUI 操作委派给独立子代理，只返回最终结果，执行步骤可在执行详情查看",
  computer_screenshot: "截取多屏桌面并作为图片返回，同时返回前台窗口与坐标原点",
  computer_snapshot: "读取窗口的 UI Automation 控件树（远端 Linux 为 AT-SPI），返回可按 id 操作的控件列表",
  computer_list_windows: "列出可见顶层窗口及其句柄、位置与进程",
  computer_get_cursor_position: "读取当前鼠标在虚拟屏上的坐标",
  computer_wait: "固定等待，或等待窗口、控件、标题出现",
  computer_click: "按虚拟屏坐标点击、右键或双击",
  computer_type: "在当前焦点输入任意文本（含中文）",
  computer_keypress: "发送组合键，如 ctrl+c、alt+tab",
  computer_scroll: "在指定坐标滚动鼠标滚轮",
  computer_drag: "从起点拖拽到终点，可按住修饰键",
  computer_move_mouse: "移动鼠标到指定坐标",
  computer_invoke: "触发控件的默认动作（点按钮、打开链接）",
  computer_set_value: "直接设置输入框等控件的值",
  computer_focus: "把键盘焦点移到控件",
  computer_activate_window: "将窗口切到前台",
  computer_move_window: "移动或缩放窗口到指定矩形（远端 Linux Wayland 不支持）",
  computer_close_window: "请求窗口关闭（应用可能提示保存）",
  computer_doctor: "自检 PowerShell / UI Automation 或远端 AT-SPI、状态目录与当前模式",
  computer_browser: "通过本机 CDP 端口只读列出 Chromium 标签页（仅本机 Windows）",
  computer_set_mode: "在允许时修改电脑操作运行模式",
  computer_stop: "关闭接管提示条；hard=true 会急停并拒绝后续调用",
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

/**
 * 错误码换成中文文案；未收录的码降级为「执行失败（原码）」，既不显示裸英文码，
 * 也保留原码便于反馈与排查。宿主与前端共用 @hl/contracts 的同一份映射。
 */
export function errorLabel(code: string): string {
  return errorLabelOf(code) || `执行失败（${code}）`;
}
