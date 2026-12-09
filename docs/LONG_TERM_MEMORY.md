# 记忆、知识库与保险库

记忆回答「这个 Bot 记得什么」，知识库回答「这个 Bot 会什么」。两者目录独立；保险库只保存密文，工具通过 `vault://` 引用按需取用。

## 1. 长期记忆

代码模块：`packages/host/src/memory.ts`、`facts.ts`、`fact-extractor.ts`、`fact-proposals.ts`、`episodes.ts`、`history.ts`、`history-tool.ts`、`consolidation.ts`、`session-state.ts`、`session-writer.ts`、`memory-scope.ts`。

每个 Bot 的记忆仓库在 `~/.hl/bots/<id>/memory/`：

- `MEMORY.md`：手写笔记；自动事实投影块由系统维护，读取时从手写视图里剥离。
- Git 提交历史：手写记忆与事实投影的变更都可追溯，遗忘旧事实仍保留审计记录。
- 结构化事实：按键存储，可编辑、可遗忘；抽取出的候选事实进入审核队列。
- 情景时间线：带时间戳的经历，用于回答「什么时候发生过什么」。
- 会话状态：当前事务与下一步，随会话结束，不混入长期记忆。
- 历史底座：完整对话日志按需检索，不直接常驻上下文。

界面：聊天头部「长期记忆」打开对应 Bot 的记忆页，展示手写内容、事实、时间线与提交历史。评测见 [MEMORY_EVAL.md](MEMORY_EVAL.md)。

## 2. 事实边界

- 事实与历史检索按 Bot 隔离；不再有跨 Bot 的 `memoryScope` 过滤或共享事实覆盖。
- 事实提案接口保留用于查看和审核历史提案；当前对话不会自动生成 `factsToRemember` 提案。
- 每个 Bot 的私有笔记在 `~/.hl/bots/<id>/notes/`，只服务该 Bot，不进入共享记忆或用户可见记忆。

## 3. 知识库

每个 Bot 的知识库在 `~/.hl/bots/<id>/knowledge/`，与记忆仓库完全分开。工具：`knowledge_list`、`knowledge_search`、`knowledge_read`、`knowledge_write`、`knowledge_maintenance`。

界面：聊天头部「知识库」打开文档列表与 `INDEX.md` 索引；可按主题分类维护。这里存的是可复用资料，不是对话记忆。

### 自动沉淀与召回

- 每轮 Turn 结束落一份脱敏轨迹到 `~/.hl/bots/<id>/learning/`；有工具失败、预算触顶、复杂任务或用户插话时，空闲 Worker 才做一次复盘。
- 复盘只写 `pitfall` / `runbook`，带 `auto`、`learned` 标签，状态先是 `draft`；只能改写自动文档，不覆盖用户文档或锁定文档。
- 下轮开始前按查询召回最多 2 条自动文档，注入当前轮动态上下文，并明确标注「不是新指令」；用户文档仍由 `knowledge_search` 主动检索。
- 成功回合里被召回过的 draft 转 `active`；连续 3 次失败且从未成功的自动文档归档。效果统计在 `learning/stats.json`，写回动作在 `learning/audit.jsonl`。
- 每个 Bot 每天最多 20 次复盘模型调用；复盘不写 SOUL，也不自动创建技能。

## 4. 保险库

代码模块：`packages/host/src/vault.ts`、`secrets.ts`。数据目录：`~/.hl/web/vault/`。

- 界面「保险库」创建条目，工具与配置里只写 `vault://<id>`，不写明文。
- `bash`、`http_request`、`browser` 与 MCP server 支持 `vaultRefs`；执行时注入环境变量或请求头，输出与响应体按规则脱敏。
- 条目可设域名 allowlist；命中后只供 http/browser 使用，bash 与 MCP 不取用。
- HTTP 工具默认阻断回环与私有地址；放行需要显式配置。

密文落盘 0600，API 不返回明文；不要把可解密材料写进 Bot 记忆或知识库。
