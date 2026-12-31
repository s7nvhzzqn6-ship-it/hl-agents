# 文档索引

本目录按“先理解整体，再按需查阅”的顺序组织。

## 入门与架构

1. [ARCHITECTURE.md](ARCHITECTURE.md) — 包职责、运行链路、数据位置与边界
2. [CONFIG.md](CONFIG.md) — 本地配置、模型池、每 Bot 设置
3. [WEB_UI.md](WEB_UI.md) — Web / 桌面界面、认证、开关语义与 API 概览

## 能力专题

- [MULTI_AGENT.md](MULTI_AGENT.md) — 多 Bot 协作、分组、归档与委派
- [GROUP_CHAT.md](GROUP_CHAT.md) — Bot 群聊（Room）：共享时间线、成员独立会话、自动接龙与审批边界
- [CODE_AGENTS.md](CODE_AGENTS.md) — 编码执行手挂载、派活提示词与全权委托
- [LONG_TERM_MEMORY.md](LONG_TERM_MEMORY.md) — 记忆、知识库、自学习、主动思考、事实提案与保管库
- [MCP.md](MCP.md) — MCP server 配置与热加载
- [SKILLS.md](SKILLS.md) — 技能安装、更新与启用（含远端扫描）
- [CONNECTORS.md](CONNECTORS.md) — 连接器安装、信任与启用
- [PLUGINS.md](PLUGINS.md) — 应用型插件（manifest、stdio 协议、Supervisor 故障隔离、UI Bridge、智能家居 3D 示例）
- [COMPUTER.md](COMPUTER.md) — 电脑操作（computer_*）：桌面截图、UI Automation / AT-SPI 控件、键鼠输入、急停与远程桌面
- [SCHEDULING.md](SCHEDULING.md) — 定时任务存储、执行路径、事件触发与工作流

## 评测与其他

- [MEMORY_EVAL.md](MEMORY_EVAL.md) — C1–C8 记忆评测快照
- [THIRD_PARTY.md](THIRD_PARTY.md) — 第三方组件与许可

文档以当前代码为准；接口细节以 `packages/host/src/server.ts` 和共享契约 `packages/contracts` 为准。