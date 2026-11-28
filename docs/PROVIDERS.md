# 模型供应商插件

> 统一 Provider 契约见 [INTERFACES.md](INTERFACES.md) 第 1 节。本文定义插件机制与第一个实现 DeepSeek。

## 1. 插件模型

每个供应商实现一个 ProviderPlugin：插件 id、配置 schema、工厂函数。

- **v1 编译期注册**：内置插件表，启动时按配置实例化。不做运行时动态加载第三方代码。
- 动态插件后置：若以后需要，采用显式 allowlist + 独立进程 + 权限声明，逐步放开。

~~~ts
interface ProviderPlugin {
  id: string                                  // deepseek / openai / ollama ...
  configSchema: ZodType
  create(cfg: unknown, deps: ProviderDeps): Provider
}
~~~

## 2. 能力声明

Provider 必须声明 streaming / toolUse / vision / reasoning / maxContext。Runtime 只按声明使用能力，不猜。

## 3. 档位（tier）与模型

角色配置写意图（tier），供应商插件把 tier 映射到具体模型：

| tier | 用途 | DeepSeek 映射 |
|---|---|---|
| strong | 主 Bot、审阅 | deepseek-v4-pro，reasoning_effort=high |
| mid | 职能 Bot | deepseek-v4-flash，reasoning_effort=medium |
| cheap | 临时工、抽取 | deepseek-v4-flash，reasoning_effort=off |

解析后得到具体 model 与 reasoning_effort，写入 config_hash。角色也可以跳过 tier 直接写 model.name。

## 4. DeepSeek 适配

- **协议**：OpenAI 兼容，base_url 为 https://api.deepseek.com。v1 只走 OpenAI 兼容端点，不用 Anthropic 兼容端点。
- **模型**：deepseek-v4-pro / deepseek-v4-flash。deepseek-chat 与 deepseek-reasoner 已于 2026-07-24 弃用，不得作为默认值；模型清单可配置，以官方文档为准。
- **思考模式**：请求带 thinking: { type: "enabled" } 与 reasoning_effort；流式响应中 reasoning_content 归一化为 thinking delta，content 归一化为 text delta。Host 的每 Bot 设置 `reasoningEffort` 为 `auto` / `off` / `low` / `medium` / `high`：`auto` 不下发，`off` 下发 thinking disabled，其余下发 thinking enabled + 对应 effort。
- **工具调用**：标准 function calling；流式 tool_calls 按 index 聚合后再产出完整调用。
- **用量**：usage 随最后一个 chunk 返回，没有单独的 usage-only chunk；缓存命中看 prompt_cache_hit_tokens。
- **服务端工具**：DeepSeek 自带 web_search / read_url，属于供应商侧能力，v1 不启用，统一走本地工具层。
- **错误映射**：401/403 → fatal（密钥问题）；429/5xx → retryable（指数退避）；400 超长上下文 → user_fixable（裁剪或换更长上下文模型）。

## 5. 新增一个供应商

1. 实现 Provider：协议转换、流式归一化、错误映射、用量统计。
2. 写 ProviderPlugin：id + zod 配置 schema + 工厂。
3. 在 app 的内置插件表注册。
4. 跑同一套 contract 测试（断言事件序列与工具调用归一化）。
5. 在本文补 tier 映射与已知限制。

不需要改 core、org、Tool 接口。

## 6. 配置示例

~~~yaml
providers:
  deepseek:
    kind: deepseek
    base_url: https://api.deepseek.com
    api_key_env: DEEPSEEK_API_KEY
    models: [deepseek-v4-pro, deepseek-v4-flash]
    tiers:
      strong: { model: deepseek-v4-pro, reasoning_effort: high }
      mid:    { model: deepseek-v4-flash, reasoning_effort: medium }
      cheap:  { model: deepseek-v4-flash, reasoning_effort: off }
    timeout_ms: 120000
~~~

密钥只写环境变量名，配置与日志中不出现明文。

## 7. 多供应商共存

- 不同角色可以指向不同 provider，例如主 Bot 用 DeepSeek、检索员用本地 Ollama。
- 跨供应商 fallback 只在能力兼容时发生：toolUse 与 maxContext 必须满足当前请求。
- 限流、预算、成本按 provider 独立统计。
