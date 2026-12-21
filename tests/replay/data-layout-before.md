# hl-agents 基线数据目录布局（重构前记录，2026-12-21）
# 来源：docs/ARCHITECTURE.md 与 packages/host/src/server.ts:158-162
home = config.home ?? HL_HOME ?? ~/.hl
dataDir  = <home>/web
botsDir  = <home>/bots
skillsDir = <home>/skills
workspace = config.workspace ?? .

<home>/web/:
  settings.json, admin-token, host.lock, instance-id(无)
  bots/<id>/{settings.json,conversation.json,log.jsonl,uploads/}
  inbox.json, notification-preferences.json, scheduled-tasks.json, workflows.json
  fact-proposals.jsonl, guard-rewrite.json
  mcp.json, mcp.d/, mcp-catalog.json
  connectors/, vault/, wechat/, code-agents/, usage/, metrics/
  plugins/, restore-pending.json(按需)

<home>/bots/<id>/:
  bot.json, SOUL.md, memory/, knowledge/, notes/, learning/, proactive/

启动命令: pnpm web [--port n] [--lan] [--config path] [--no-bash] [--no-bridge]
