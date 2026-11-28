# 第三方组件

## GrokBot 状态头像

本项目在 `packages/client/src/ui/grokbot/` 中使用并改造了 `dsh-grok-buddy` 的纯渲染模块：

- `engine.js`
- `motion.js`
- `data.js`
- `reference-motion.js`
- `reference-geometry.js`

来源：<https://github.com/devzer0o0/dsh-grok-buddy>

许可：BSD-3-Clause。完整许可文本见 `packages/client/src/ui/grokbot/LICENSE`。

这些模块中的头像几何、表情、体形与动作数据来源于 `nasawz/GrokBot`（Copyright (c) 2026 nasawz，BSD-3-Clause），并经 `dsh-thought-buddy` 移植。本项目只移植浏览器端 SVG 渲染与动画采样部分，状态判定与宿主注入逻辑自行实现。

本项目与 xAI 无隶属或背书关系。
