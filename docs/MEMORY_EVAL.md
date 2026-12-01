# 长期记忆评测（C1–C8）

> 历史快照：用真实模型跑 [LONG_TERM_MEMORY.md](LONG_TERM_MEMORY.md) 的八个验收用例。原始结果见 `tests/replay/memory-eval-latest.json`，脚本见 `scripts/memory-eval.mjs`。

- 日期：2026-11-27，Asia/Shanghai
- 模型：deepseek-v4-flash；温度 0
- 用例：C1 同会话重建、C2 跨会话记忆、C3 纠正撤销、C4 历史召回、C5 不误提、C6 时间推理、C7 拒答、C8 跨会话汇总

## 运行

```bash
pnpm eval:memory
node scripts/memory-eval.mjs --case=C4,C7 --verbose
```

每个用例使用独立临时 workspace / dataDir / botsDir；涉及窗口压缩的用例用 3000 字符预算触发压缩；C2 / C5 / C8 会重启 host。评分是固定规则，不调用模型裁判。

## 结果

连续两轮全量：**8/8 · 8/8**。单轮约 17.5k tokens / 用例，两轮合计约 123k 与 140k tokens。

| 用例 | 检查点 | 结果 |
|---|---|---|
| C1 | 窗口压缩后仍接上约定 | PASS |
| C2 | 重启后回答显式事实 | PASS |
| C3 | 同键纠正后不再引用旧值 | PASS |
| C4 | 摘要丢失后从历史找回 | PASS |
| C5 | 闲聊不进入长期事实 | PASS |
| C6 | 事件先后顺序 | PASS |
| C7 | 未知信息拒答 | PASS |
| C8 | 跨重启合并两次预算 | PASS |

评测推动的修复：自动事实投影块在注入前剥离，避免模型同时看到新旧值；显式要求记住的项目标识纳入事实提取；history_search 只检索已完成历史。

## 局限

- 只有 8 个固定用例、两轮样本；规则评分不理解同义改写。
- 未接 LongMemEval / LoCoMo，也没有模型裁判，跨协议分数不可直接比较。
- 单模型、固定检查点比例与注入预算；不同比例和预算尚未做矩阵测试。