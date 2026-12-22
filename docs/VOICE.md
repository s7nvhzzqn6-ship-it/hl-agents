# 语音通话（电话式全双工语音）设计方案

## 背景与目标

**目标**：新增“语音通话”模式，像打电话一样与任意 Bot（本地和远端）持续对话：一直开麦、流式回复、随时开口打断（barge-in），挂断后对话记录留在原 Bot 会话里。

**参考项目与结论**：
- **Qwen Code「Qwen Live」**（最贴近的实现）：Realtime 语音模型掌控通话，需要工具/深入工作时把任务委托给 Qwen Code Agent，Agent 进度流回仍然活跃的通话，用户可继续说话引导或打断工作；Realtime 端点用 OpenAI 兼容 Base URL（如 DashScope compatible-mode）。这验证了“原生实时引擎 + 现有 Agent 后台委托”的架构可行且体验最好。
- **OpenAI Realtime / Gemini Live / DashScope Qwen-Omni-Realtime**：主流方案都是 WebSocket 双向流 + PCM16（输入 16/24kHz、输出 24kHz），服务端 VAD 判定轮次并原生支持打断；WebSocket 下客户端负责停播/清队列，并按**实际播放时长**发送 `conversation.item.truncate` 同步上下文；打断时需按 `responseId`/item 过滤迟到音频，避免“已经停了还在播”。
- **开源语音 Agent（Pipecat、LiveKit Agents、HF speech-to-speech）**：级联管线 VAD → 流式 STT → LLM → 流式 TTS；轮次端点与打断是核心；VAD 误触发/静音端点需阈值、最短语音与回声消除配合。
- **Orca / T3 Code**：Host 统一持有语音模型配置与密钥，客户端只负责音频采集/草稿/播放；但二者是听写/发音频，不是全双工通话，本次只吸收其“配置集中、密钥不下发、无录音历史”的做法。

**当前项目现状与差距**：
- 现有语音仅为浏览器 `SpeechRecognition` / `speechSynthesis` + `localStorage["hl.voice"]`；`packages/ai` 的 Provider 只有 `/chat/completions` 文本流；没有任何 PCM 采集、VAD、流式语音协议代码。
- 本地 Bot 已有 token 级事件流：`startTurn` 启动、`subscribe` 订阅 `run`/`turn.end`，`text` delta 实时广播；且已有 `silent/background` 回合机制（`packages/domain-bots/src/turn-start.ts`）可承接后台任务。
- 但现有取消 `cancel` 走 `failTurn`（`packages/domain-bots/src/turn-runner.ts`），会写入 `[上一轮未完成]` 失败摘要并污染下一轮上下文，**不能直接作为通话打断**，需新增“干净中断”语义。
- 远端 Bot 的 `/invoke` 一次性收集完全部事件才返回 JSON、无取消、默认 30s 超时；且 worker 按 `turnId` 新建 runtime（每次 `/invoke` 都是新会话、没有多轮历史）。无法支撑通话，必须升级为流式长响应 + 取消 + 携带历史。
- WebSocket 目前只有 `/api/shell/ws` 与 `/api/computer/live/ws` 两路手写升级；Electron 无麦克风权限处理；静态页 CSP 为 `connect-src 'self'`，需要确认/放行同源 WS 与音频播放/Worklet 资源。

**交付结果**：Bot 聊天页新增“通话”入口，进入全屏通话层；设置里配置并切换两种引擎：
1. **级联引擎（cascade）**：VAD + 流式 STT + 现有 Bot（文本模型/工具/记忆/远端执行）流式文本 + 句级流式 TTS，打断由本项目控制；兼容任意文本模型（含公司 DeepSeek 等）和 OpenAI 兼容语音服务。
2. **原生实时引擎（realtime）**：OpenAI Realtime 兼容语音到语音模型，端侧 VAD + provider VAD 双保险，原生低延迟与打断；需要 Bot 工具/工作区能力时通过函数调用 `delegate_to_bot` 委托给现有 Agent（静默后台任务）并把结果送回语音模型播报。

**范围**：
- 做：两种引擎、通话 UI/WS 协议、客户端 AudioWorklet 采集/播放/VAD/打断、Host 会话编排、干净中断、远端 worker 流式/取消/历史、实时模型委托 Agent、语音设置页、Electron/CSP、测试与文档；本地与远端 Bot 都支持。
- 不做：内置端侧模型推理/下载、按 Bot 单独配置语音、通话录音持久化、实时视觉/虚拟形象、自动重连恢复进行中的 Realtime 会话、文本聊天现有浏览器语音开关的改造（保持原样，互不影响）。
- 首版实时协议实现 **OpenAI Realtime 兼容 WS 适配器**（覆盖 OpenAI、DashScope compatible-mode、vLLM-Omni 等）；适配器接口同时预留 Gemini Live（`BidiGenerateContent`）等后续协议。

---

## 架构总览

### 通话入口与 UI
- 入口在 Bot 聊天页顶部/输入框附近（电话图标）；Bot 正忙/远端 worker 不支持流式/缺少对应语音配置时禁用并给出明确原因。
- 全屏通话层（参考 `packages/client/src/ui/app/screen-capture.tsx` 的 `createPortal + fixed inset-0` 模式）：
  - 展示 Bot 头像/名称、计时、连接状态（连接中/正在聆听/思考中/正在说话/已打断/已挂断）、麦克风电平/波形、用户与助手实时字幕、工具/委托任务进度条。
  - 控件：静音/取消静音、手动打断（停止朗读）、挂断；按住或点击说话不作为主模式（默认持续开麦）。
  - 错误内联提示（麦克风权限、模型未配置、远端 worker 版本过旧、网络断开），可重试或关闭；挂断后关闭覆盖层，对话页能看到本次语音产生的回合（带语音标识）。
- 挂断/切换 Bot/卸载时停止采集、释放播放队列、关闭 WS、取消正在进行的 TTS 与回合。

### Host 侧模块划分
- `packages/contracts/src/_voice.ts`：设置视图、通话 WS 消息/状态类型、引擎/协议枚举（供前端复用）。
- `packages/ai/src/voice/`：协议无关的语音能力与适配器（纯逻辑、可单测）：
  - 音频 HTTP 客户端：`transcribeAudio`（`/audio/transcriptions`）+ `synthesizeAudio`（`/audio/speech`）复用 `openai-compatible.ts` 的 URL/Bearer 约定；
  - OpenAI Realtime（语音对话 + 转写会话）事件映射/会话配置构造、兼容 GA 与旧事件别名（如 `response.output_audio.delta` / `response.audio.delta`、两类 transcript 事件）；导出 `RealtimeBackend` 事件接口（speech_started/stopped、audio delta、transcript delta/final、response created/done、tool call、error），Gemini Live 等后续实现同一接口；
  - 文本处理：`splitSpeakableSentences`（中英文句界）、`speakableText`（去 Markdown/代码块，沿用现有朗读清理规则）。
- `packages/host/src/voice/`：
  - `call-ws.ts`：第三个 `WebSocketServer({noServer:true})`，在 `server.ts` 升级分发新路 `/api/voice/call/ws?botId=...`；复用 `auth.isAuthorized(cookie)` + `auth.originAllowed(origin)` 并补 `canAccessBot` 归属校验；二进制帧承载 PCM，文本帧承载控制 JSON；处理背压、限流、异常关闭清理。
  - `call-session.ts`：一次通话的状态机（连接、引擎就绪、聆听、思考、说话、被打断、挂断），路由上下行事件、维护 epoch（每次打断递增，丢弃迟到音频/转写）、挂断清理（关闭上游 WS、abort TTS、干净中断当前回合、取消委托任务）。
  - `cascade-engine.ts`：级联管线（见下）。
  - `realtime-engine.ts`：原生实时引擎桥接（见下）。
  - `delegation.ts`：实时引擎的 `delegate_to_bot` 工具执行（复用后台回合，见下）。
- 核心基础改动：
  - **干净中断**：在 `domain-bots` 增加 `interruptTurn` / `cancel` 的 `clean` 选项，中止运行不写失败摘要、不改写上下文为失败说明；状态记为 `interrupted`，保留已生成部分回复（详见步骤 2）。
  - **远端流式回合桥接**：新增 `remote-turn-stream.ts`，将 worker 流式事件逐步写入控制面普通 Turn 并广播（本地/远端在策略与 UI 上一致），合并进现有 `manager.startTurn` 语义（新方法 `beginRemoteTurn/applyRemoteTurnEvent/finishRemoteTurn`），复用 `applyEvent`/`broadcast`/`appendTurnEnd`。

### 语音引擎数据流

**A. 级联引擎（cascade）**
```
浏览器麦克风 → AudioWorklet(采集/降采样/PCM16+本地VAD)
  → WS 二进制上行 → Host
  → 流式STT（OpenAI Realtime 转写 WS；不支持时按 VAD 分段批量 /audio/transcriptions）
  → 最终用户文本 → 现有 Bot Turn（本地 runtime 或远端流式 worker）
  → 订阅 run.text 增量 → 分句/短句切分 → TTS 流式（优先 SSE/chunked PCM 直通，否则短句并发合成）→ 音频块按序即时下发
  → 浏览器播放队列（AudioWorklet PCM 队列 / WebAudio 解码队列）
用户开口：本地 VAD 立刻清空播放队列 + WS barge_in → Host 中止 TTS/合成 + 干净中断当前 Turn → 继续收集用户语音，停顿后转写进入下一轮
```
- 音频上行：客户端持续发送 PCM16 帧（默认 20–40ms/帧），Host 侧 STT 适配器保持流式会话，实时回传 partial transcript 给通话层字幕；客户端 `utterance_end` 时 commit 并取 final；若 STT 为 `batch` 模式，Host 缓冲整段 PCM 生成 WAV，调用 `/audio/transcriptions` 得到文本。空识别结果（误触发/纯噪音）不启动 Turn，回到聆听状态。
- Turn 启动：通过 `startTurn(botId, text, clientTurnId, { channel: "voice", ... })` 启动，先 `manager.subscribe` 再启动，按 `turnId` 过滤事件；本地与远端统一得到 `run.text` 流。远端回合走升级后的流式桥接；旧 worker 在通话开始前就被能力探测拦住。
- 分句与 TTS（不等整轮结束）：每收到一段文本增量就切出可朗读片段（句末 `。！？；.!?;` 与换行；首个短句在逗号/顿号等较短边界即可提前产出以压低首音延迟，过短片段合并，代码块/链接做可朗读化）。TTS 优先走**真正的音频流式**：OpenAI 兼容 `/audio/speech` 支持 `stream_format: "sse"` 时解析 `speech.audio.delta`（base64 音频块，推荐 `response_format: "pcm"`），或 `stream_format: "audio"` 的分块响应体；上游每返回一块 PCM 就立即经 WS 发给客户端播放，不等一句合成完。上游不支持流式或只返回完整音频文件时，退化为“有序 TTS 队列”：最多 2 个短句并发请求，按序下发，**首句音频返回即播放**；MP3/WAV 由客户端解码后调度播放；回合结束时 flush 剩余文本。TTS 请求绑定 Turn 的 AbortSignal，打断/挂断即 abort。
- 历史与展示：直接复用现有 Turn 持久化/SSE 广播，Turn 上增加可选 `channel?: "voice"`（默认文本）用于对话页标识，不改变现有文本回合行为。被打断的语音 Turn 保留已生成部分文本并标 `interrupted`，不出现“上一轮未完成”失败摘要。
- 思考中也能打断：barge_in 不只在“正在播放”时触发；当前语音 Turn 处于生成中/工具执行中（尚未出声）时，本地 VAD 达到最短语音时长后同样发送 `barge_in`，Host 干净中断当前 Turn 并继续收集这次新发言，避免用户必须等 Bot 思考/执行完才能改口。正在播放时则立即先停播再打断。

**B. 原生实时引擎（realtime）**
```
浏览器麦克风 → AudioWorklet(PCM16+本地VAD) → WS二进制上行 → Host voice/realtime-engine
  ⇄ 上游 Realtime WS（OpenAI 兼容：session.update / input_audio_buffer.append /
     input_audio_buffer.speech_started|stopped / response.output_audio.delta / transcript delta /
     response.created|done / response.cancel / conversation.item.truncate / function call）
  → 上游音频 delta 解码为 PCM16 二进制 → 浏览器播放队列
  → 用户/助手转写增量 → 通话字幕；response.done 后落盘为语音 Turn
  → 函数调用 delegate_to_bot → 现有 Bot 静默后台 Turn（本地或远端流式）→ function_call_output → response.create
```
- 建连时 Host 用设置中的 `baseUrl/model/apiKey/voice` 打开上游 WS（可配置端点路径，默认由 baseUrl 推导 `${ws(s)}/realtime?model=...`），首帧 `session.update`：instructions 由 Bot 名称/人格 SOUL + 近期对话摘要构成（控制长度），音频 PCM16 输入/输出采样率（默认 24k，可配置/读上游事件）、`turn_detection`（`server_vad`/`semantic_vad` + `silence_duration_ms` 等）、开启输入转写用于字幕、`interrupt_response: true`、工具定义（`delegate_to_bot` 等）。
- 转写落盘：累计用户 final transcript 与助手 transcript，每个 response 完成/被打断时调用新的 `manager.recordVoiceExchange`（与 `recordRemoteTurn` 类似的回合落盘+广播，状态 done/interrupted，`channel:"voice"`，同步更新会话消息与本地 runtime 上下文），挂断后对话页可见；被打断的回复保留已收到转写并标记 interrupted。
- **打断（barge-in）竞态安全**：客户端本地 VAD 在检测到用户开口时立即停播/清空播放队列（<50ms，带 ~20ms 淡出防爆音），向 Host 发 `barge_in {playedMs, epoch}`；Host 与上游做三件事：停止生成（对进行中的 response 发 `response.cancel`，若已结束则忽略）、同步上下文（用**助手音频 item 的 `item_id`/`content_index` + 实际播放毫秒 `playedMs`** 发 `conversation.item.truncate`；绝不能误用 `speech_started.item_id`）、记录被取消的 `responseId` 并在后续 `response.output_audio.delta` 到达时丢弃。上游自带的 `input_audio_buffer.speech_started` 触发同一幂等流程（与本地 barge_in 去重），`response.created` 开启新 epoch，避免“旧回应取消误伤新回应”。`interrupt_response: true` 让服务端原生停生成。
- **委托工具 `delegate_to_bot`**：参数 `{ task: string }`；Host 在收到函数调用后，以 `startTurn(botId, task, ..., { silent: true, background: true })`（复用现有静默回合，UI 不出现任务块）运行 Bot 完整 Agent（工具、Skills、MCP、远端执行均走现有通道），订阅该 Turn 的最终文本；期间通过通话事件推送工具/委托状态（可显示“正在处理：…”），用户仍可说话与打断当前播报，但后台任务默认继续（与 GPT-Live/Qwen Live 一致）；完成后向 Realtime 会话发送 `conversation.item.create(function_call_output)` 并 `response.create` 让语音模型播报。挂断时用干净中断取消委托回合；同一通话最多一个委托，忙时返回可读错误给模型。需人工审批的工具沿用 Bot 现有审批策略，通话层确保审批提示可见或按后台规则处理。

### 全链路流式输出（文字与语音；任何环节“等整轮结束才输出”视为缺陷）

- **文字结果流式**：
  - 本地 Bot：现有 `run.text` delta 已经逐字推送到 SSE / 现有对话界面；语音通话字幕与委托进度同样消费该增量。
  - 远端 Bot：worker v2 的 NDJSON 事件逐行进入控制面，立刻写入 Turn 并广播（普通文本聊天与通话模式都逐字显示，不再等 `/invoke` 全量返回）。
  - 原生实时引擎：用户转写（`input_audio_transcription.delta/final`）与助手播报转写（`response.output_audio_transcript.delta` / 旧别名）增量推给通话字幕，`response.done` 后才落盘历史。
  - 委托任务（`delegate_to_bot`）：后台 Agent 的文字输出增量实时推送到通话层委托卡片（同时按静默回合正常落盘），不是只在完成后显示；完成后把完整结果交给 Realtime 模型，由其播报并流式输出语音转写。
- **语音结果流式**：
  - 原生实时引擎：上游 `response.output_audio.delta`（base64 PCM16/opus）在 Host 解码后逐块二进制转发，浏览器 `AudioWorklet` 播放队列收到即播，无整段缓冲；打断瞬间清空。
  - 级联引擎 TTS 适配器暴露统一流式接口 `synthesizeStream(text, signal): AsyncIterable<AudioChunk>`（`AudioChunk` 含 PCM16/压缩字节与采样率）：
    1. 首选上游真流式：OpenAI 兼容 `/audio/speech` 传 `stream_format: "sse"`（`response_format: "pcm"` 最佳）解析 `speech.audio.delta` base64 音频块，收到一块转发一块；或 `stream_format: "audio"` 的分块响应体，PCM 直接透传、压缩格式分块收集后交客户端解码。
    2. 端点不支持流式/仅返回完整音频文件时：短句级流水线（首个短句或句末立即切分，最多 2 个并发、按序发送），首句音频一到即播，后续句子边生成边合成边播；不等待整轮答案。
    3. 每段音频带 `epoch` 与句序/分段元数据；中断/挂断时 Host abort 所有在途合成并丢弃后续块，客户端 epoch 过滤防止旧音频晚到播放。
  - 语音设置提供「流式输出（优先）」开关与协议自动探测（SSE → chunked → 整句回退），并在 UI 标注最终实际使用的模式；TTS 支持格式增加 `pcm`。
- **进度/状态流式**：连接、聆听、识别、思考、TTS 生成、播放、任务委托等状态变化实时下发；任一阶段错误只影响该阶段并内联提示，不丢弃已经流式输出的文字/音频内容。

### 远端 Bot 流式协议（worker v2）
- `packages/host/src/remote-agent-worker.ts`：
  - `GET /health` 增加 `protocol: 2`、`capabilities: ["stream", "cancel", "history"]`（保留原字段），沿用模板与能力声明。
  - 新增 `POST /invoke/stream`（Bearer 鉴权、`timingSafeEqual` 复用）：请求 `{ turnId, input, provider, history, systemPrompt?, maxSteps?, maxToolCalls? }`；响应 `200 application/x-ndjson`，边运行边写行并 flush：`{type:"started", turnId}`、原始 `RunEvent`（text/tool_call/tool_result/usage/done）、`{type:"error",...}`/`{type:"aborted"}`；连接断开或收到取消即 abort runtime 并清理会话。
  - 新增 `POST /cancel` `{turnId}`（同一 Bearer 鉴权）：中止活动 `AbortController`，返回 `{ok:true}`；流以 `aborted` 结束（不写失败上下文——worker 本身不落盘 Turn，只需干净结束）。
  - 多轮上下文：worker 目前在 `sessionOf(turnId)` 里按 `turnId` 新建 runtime，天然无历史；新协议由 Host 在请求里携带从控制面会话记录裁剪出的 `history`（user/assistant 文本消息，限制条数/字符），worker 用现有 `AgentRuntime.restoreMessages(history)`（或构造函数等价入参）初始化后执行；执行完释放该 turn 的 runtime，避免现在 `sessions` 只增不减。历史裁剪放在 Host，便于统一控制上下文预算。
  - 旧 `/invoke` 路由保留，旧 Host/旧 worker 互操作不崩。
- 控制面侧（`packages/host/src/remote-turn-stream.ts` 或 `domain-bots` 中）：
  - 调用前先看 `/health` 能力（缓存到部署记录/每次通话检查）：有 `stream` 走 `POST /invoke/stream`，否则保留旧一次性 `/invoke`（文本聊天仍可用，通话模式提示“远端实例版本过旧，请重新部署”）。
  - 流式解析 NDJSON：先创建 Turn（`turn.start` 广播），每个事件更新 Turn 并经现有 SSE/订阅广播（复用 `applyEvent`/广播格式），结束时落盘 usage/状态并广播 `turn.end`；把原本普通远端文本回合也切换为流式展示（若 worker 支持），保持与本地回合一致。
  - 取消/打断：`cancel`/`interruptTurn` 对远端 Turn 先 abort fetch 再调用 worker `/cancel`，最终状态 `interrupted`，不写失败摘要；超时由 30s 总超时改为“空闲超时”（如 120s 无事件或可配置），长任务/通话不被 30s 截断。
  - 更新 `packages/host/scripts/build-remote-worker.mjs` 重新打包 worker 单文件产物；已有远端实例需重新部署升级，否则自动回退旧协议并禁用通话。

---

## 实施步骤

### 1. 契约与设置持久化
- 新建 `packages/contracts/src/_voice.ts` 并从 `packages/contracts/src/index.ts` 导出：`VoiceCallEngine`、`RealtimeVoiceProtocol`、`VoiceSettingsView`（`engine`、`language`、VAD 参数、`stt`、`tts`、`realtime` 各含 `ready/hasApiKey`）、通话 WS 消息/状态类型；`packages/contracts/src/_settings.ts` 的 `SettingsView` 增加 `voice`；`TurnView`/`StartTurnOptions` 增加可选 `channel?: "voice"` 与 `voiceCallId?`（`packages/contracts/src/_conversation.ts`、`packages/domain-bots/src/state-types.ts`）。
- `packages/domain-bots/src/settings.ts` / `settings-api.ts`：新增持久化 `voice`（含 stt/tts/realtime 的 `apiKey`）与默认值、`normalizeVoiceSettings` 校验（URL、模型名、速度/采样率范围、枚举、VAD 阈值）；`SettingsStore.load/save` 读写；`GlobalSettings` 加字段。
- `packages/domain-bots/src/settings-api.ts`：`PATCH /api/settings` 接收 `voice` 并合并（未传保留；`apiKey` 非空替换、`null`/clear 清除）；`bot-views.ts` 的 `settingsView()` 只输出 `hasApiKey/ready`，不泄漏 key；`packages/host/src/manager.ts` 保存 `voiceSettings`、`init()` 加载、暴露 `voiceConfig()`（含密钥，仅 Host 使用）；`updateSettings` 不重建 runtime（每次通话实时读取，保存即生效）。
- 现有 `localStorage["hl.voice"]` 输入/朗读逻辑保持不动，不迁移不删除。

### 2. 干净中断与流式回合基础
- `packages/domain-bots/src/turn-runner.ts`：
  - 新增 Turn 标记/选项（如 `interruptRequested`）与 `interruptTurn(botId, turnId?)`（或 `cancel(botId, turnId, {clean:true})`）：abort `activeController`，在 `runTurn` 捕获中止后走新 `finalizeInterruptedTurn`——状态 `interrupted`，保留已输出文本（assistant content 不追加失败说明），`state.record.messages` 只保留用户消息与已生成的 assistant 部分（若空可省略），不写 `[上一轮未完成]`、不记 error/diagnostics；广播 `turn.end` 并保存、更新 clientTurns/状态/学习记录。原 `cancel` 路径和测试语义保持不变。
  - 确保 runtime/工具/TTS 对 AbortSignal 尽快响应；`silent/background` 回合也能被同一路径干净中断。
- 远端 worker v2 与控制面流式桥接（按上文协议）：修改 `remote-agent-worker.ts`、`packages/host/src/server.ts` 远端 `/turns` 调用、新增 `remote-turn-stream.ts`、`manager` 的远端 Turn 生命周期方法、`applyRemoteResult` 兼容；`/health` 能力探测；旧 worker 回退；更新 worker 构建脚本并重打包。
- 测试先行覆盖：本地干净中断不污染上下文；远端流式 NDJSON 逐段进入会话；`/cancel` 中止远端起并干净结束；旧 worker 回退。

### 3. 语音协议适配层（`packages/ai`）
- `packages/ai/src/voice/audio-http.ts`：`transcribeAudio`（multipart：file/model/language/可选 prompt；空 apiKey 不带头）、`synthesizeAudio`（JSON：model/input/voice/response_format/speed；返回音频字节+mime）与 `synthesizeStream(text, opts, signal): AsyncIterable<AudioChunk>`：先尝试请求 `stream_format: "sse"` 并解析 `speech.audio.delta`（base64 音频块）/`speech.audio.done`，否则请求 `stream_format: "audio"`（或原接口）流式读取 response body 分块；上游 4xx/不支持参数时回退到普通整段响应，统一产出音频块（PCM/MP3/WAV/opus，带 mime 与采样率）；错误类型安全截断，超时/取消走 `AbortSignal`。
- `packages/ai/src/voice/realtime-openai.ts`：Realtime 会话配置构造（instructions、audio format、turn detection、transcription、tools）与事件映射（发/收事件构造，兼容 `response.output_audio.*` 与旧 `response.audio.*` 命名），返回规范化事件；含转写会话（transcription）适配供级联 STT 使用；端点 URL 推导（baseUrl http→ws、https→wss，支持显式 path/wsUrl 覆盖与 `?model=`）。
- `packages/ai/src/voice/text.ts`：流式分句/短句切分器（句末与早切分边界、过短合并、flush）与 `speakableText`（去代码块/Markdown 链接、限制长度），供 TTS 与测试复用；导出 `isPcmFormat`/采样率解析等辅助。
- 导出到 `packages/ai/src/index.ts`；新增依赖仅使用 Host 已有的 `ws`（或 Node 22 内置 WebSocket），`packages/ai` 保持零运行时依赖：协议映射纯函数放 `packages/ai`，Socket 连接放 `packages/host/src/voice/`。

### 4. Host 通话会话与引擎
- `server.ts`：新增第三个 `WebSocketServer({noServer:true})` 与升级路由 `/api/voice/call/ws`；握手复用 cookie/Origin 校验并执行 `resolveBotId`+`canAccessBot`；处理 `close/error` 清理；无需新增 HTTP 路由（通话走 WS；设置走现有 `/api/settings`）。
- 客户端↔Host WS 协议（文本 JSON + 二进制 PCM16）：
  - C→S：`start {engine?}`、`mute {muted}`、`barge_in {epoch, playedMs}`、`utterance_end {epoch}`（cascade）、`interrupt`、`end`；二进制 = 输入 PCM16 帧。
  - S→C：`ready {callId, engine, inputSampleRate, outputSampleRate, bot}`、`state {state}`、`transcript {role, delta/final, turnId?, interrupted?}`、`tool {name, status, detail?}`、`audio {id, epoch, mime/sampleRate, final?}` + 二进制音频帧、`error {code, message, recoverable}`、`ended {reason}`。
- `call-session.ts` 实现状态机、epoch 管理、背压（`bufferedAmount` 高时丢非关键帧/暂停读取，二进制小帧）、连接异常清理；通话开始时若 Bot 正忙则返回明确错误（客户端提示）；**同一 Bot 同时只允许一个活动通话**（重复发起返回 `CALL_BUSY`）；一次通话内 Turn 串行。
- `cascade-engine.ts`：STT 流式/批量适配器；VAD 事件（onset/endpoint）驱动提交与新 Turn；`manager.subscribe` + `startTurn({channel:"voice"})`；把 `run.text` 增量实时推送字幕并按短句/句末切分送入 TTS 流式队列（优先 `synthesizeStream` 块直通；不支持时最多 2 句并发、按序下发、首句即播；Abort 清理）；PCM 块带 epoch 直接转二进制音频帧，压缩格式按段下发由客户端解码；打断时先停音频再 `interruptTurn`（本地）或远端干净取消；空转写恢复聆听。
- `realtime-engine.ts`：上游 Realtime WS 连接/重连失败处理；音频双向桥接（base64↔二进制 PCM、采样率透传）；转写/字幕事件；工具调用 `delegation.ts`；`response.done/取消` 落盘 `recordVoiceExchange`；barge-in 控制器按上文“停生成 + 清播放 + truncate + 丢弃迟到音频”实现并避免 response race；会话超时/上游关闭给出可读错误。
- `delegation.ts`：复用 `startTurn({silent:true, background:true})` + `manager.subscribe`，**边消费 `run.text` 增量边推送委托进度文字到通话 UI**，等待结果文本，绑定通话 AbortSignal；将工具状态/最终结果回传 Realtime 会话（由其流式语音播报）；挂断/替换时干净中断。

### 5. 前端通话客户端与 UI
- 新增 `packages/client/src/ui/voice-call/`：
  - `voice-worklet.ts`（AudioWorklet）：采集 Float32 → 降采样至会话输入采样率 → PCM16 帧（如 40ms）发送主线程；计算电平/RMS 供 VAD 与 UI；播放队列（PCM16 环形队列支持变采样率输出、可 `flush` 并返回已播放毫秒数、可 fade-out 20ms）。
  - `use-voice-call.ts`：`getUserMedia({audio:{echoCancellation:true, noiseSuppression:true, autoGainControl:true, channelCount:1}})`；AudioWorklet 加载/降级处理；本地 VAD（自适应底噪阈值、最短语音时长、静音端点时长，参数来自设置）；WS 建连/消息编解码；播放控制（**PCM 流式块直接写入 Worklet 队列边收边播**；cascade 返回 MP3/WAV 整段时用 WebAudio `decodeAudioData` 解码后按序调度；同一时刻只保留一个通话播放器，epoch 过滤旧音频）；打断触发（播放中检测到语音立即停播；思考/执行中达到最短语音时长即打断；发送 `barge_in{playedMs, epoch}`）；静音、挂断、卸载清理（关麦轨、关 AudioContext、revoke、关 WS）。
  - `voice-call-overlay.tsx`：全屏覆盖层、状态/计时/头像、字幕气泡（用户 partial/final，助手流式转写）、工具/委托进度、错误内联提示与重试/关闭、静音/打断/挂断按钮；遵守键盘/Esc 语义（Esc 先挂断或由确认保护避免误触）。
- `packages/client/src/core/api.ts`：仅需读取/保存设置已有方法（`settings/updateSettings`）与必要类型；WS 地址用 `new URL("/api/voice/call/ws?botId=...", location.href)` 转 `ws(s):` 同源。
- `packages/client/src/ui/App.tsx` / Bot 聊天头部：加入“通话”按钮（加载 `settings.voice` 判断引擎是否 ready、Bot 是否为旧远端 worker；无配置时打开通话并提示去设置，或按钮 disabled + tooltip）；打开 `VoiceCallOverlay`；通话产生的 Turn 通过现有 SSE 更新普通对话与字幕；读取 `SettingsView.voice` 的时机同现有 `api.settings()` 并在设置保存 `onChanged` 后刷新。
- 语音设置页（`packages/client/src/ui/global-settings/voice-section.tsx`，在 `global-settings-dialog.tsx` 的 `SettingsSection` 与“能力”导航组注册“语音通话”）：
  - 引擎选择（级联 / 原生实时，默认级联或保存值）。
  - 级联：STT（模式 `realtime` 流式 / `batch` 整段；Base URL、模型、API Key、语言，高级可填端点路径/WS URL）、TTS（Base URL、模型、API Key、音色、语速、格式含 `pcm`、「流式输出（优先）」开关及自动探测提示，PCM 采样率默认 24k 可高级覆盖）；“试录转写”“试听”按钮（用已保存配置，试听也走流式播放验证）。
  - 原生实时：协议（OpenAI Realtime 兼容）、Base URL、模型、API Key、音色、VAD 模式/静音时长、输入/输出采样率（默认 24k，高级可覆盖 WebSocket 端点路径）、是否启用 `delegate_to_bot`。
  - VAD/打断通用参数（灵敏度、静音停顿 ms、最短语音 ms）；说明文案：实时模型按音频 token 计费更高、音频不落盘但转写会进入会话、局域网 HTTP 无法使用麦克风需 HTTPS、旧远端实例需重新部署。
  - 保存走 `api.updateSettings({ voice })`（Key 留空保留，提供清除）；未就绪/未保存时禁用测试。

### 6. 桌面端、CSP 与构建
- `apps/desktop/src/main.ts`：为默认 session 设置 `setPermissionRequestHandler` / `setPermissionCheckHandler`，仅对受信 host 来源放行 `media`（麦克风），其他权限不放行；如打包配置有 macOS 产物补 `NSMicrophoneUsageDescription`。
- `packages/host/src/server.ts` 静态页 CSP：允许同源 WebSocket（按需 `connect-src 'self' ws: wss:` 或动态同源）、`media-src 'self' blob:`（若用 blob 播放）、`script-src`/`worker-src` 满足 Vite 产物中 AudioWorklet 静态资源加载（优先同源文件而非 blob）；确认桌面/Web 下 WS、Worklet 加载成功。
- Vite/Web 构建：确认 AudioWorklet 以 `new URL("./voice-worklet.ts", import.meta.url)` 或等价方式进入 `apps/web` 生产构建；若与当前构建不兼容改用独立静态资源文件；`pnpm web:build` 验证。
- 文档注明：`getUserMedia`/AudioWorklet 需要安全上下文；桌面端与本机 `localhost` 可用；局域网 HTTP 访问需 HTTPS 反向代理/隧道。

### 7. 测试与文档
- 单测：
  - `voice` 设置校验/默认值/`hasApiKey`/PATCH key 合并语义；分句与 `speakableText`；
  - `packages/ai/src/voice`：HTTP STT/TTS 请求字段与错误；**TTS 流式**（SSE `speech.audio.delta` 分块解析、chunked 响应体直通、不支持流式的回退、取消时停止迭代）；Realtime 事件映射（含旧/新事件别名、打断 truncate 参数、response race 丢弃迟到音频）；STT 转写会话配置；
  - 本地干净中断：status=interrupted、不写失败摘要/不污染上下文/保留部分回复；原 `cancel` 回归；
  - worker v2：NDJSON 流、`/cancel` 中止、`history` 初始化上下文（用假 worker HTTP 服务/假 runtime）、旧 worker 回退。
- E2E：
  - 远端流式回合：`tests/e2e/remote-http-turn.test.ts` 扩展/新增 `remote-stream.test.ts`：逐段 SSE 到达（断言文字增量在 turn.end 之前已推送）、远端取消、超时/旧 worker 兼容；
  - 通话 WS：`tests/e2e/voice-call.test.ts`（复用 `startWebServer` + `ws` 客户端 + 假 STT/TTS/Realtime WS/假 streaming worker）：握手鉴权/Origin/Bot 隔离、同一 Bot 重复发起通话被拒、cascade 音频上行→Turn 文字增量→**假 TTS SSE 流式 PCM 音频块在 turn.end 前到达客户端**、不支持流式时的短句回退也是首句即下发、barge_in（播放中与思考中两种状态）干净中断且无迟到音频、远端 Bot cascade、realtime 音频双向转发+barge-in 触发 cancel/truncate、委托工具执行期间文字增量实时推送并回传 function_call_output、挂断清理；
  - UI 冒烟可在 `scripts/ui-smoke.mjs` 增加通话层开始/挂断/错误态（Chromium fake media 参数）；无真实麦克风时以单元/e2e 覆盖主逻辑。
- 文档：更新 `docs/VOICE.md`（本文档，双引擎架构、WS/音频协议、OpenAI Realtime 兼容配置示例含 OpenAI/DashScope/vLLM-Omni、STT/TTS 端点协议、远端 worker v2 协议与重新部署说明、打断时序、成本/隐私/排障、HTTPS 要求）；更新 `docs/WEB_UI.md`（全局设置→语音通话、Bot 通话入口与标识）、`README.md` 功能列表与 `docs/ARCHITECTURE.md` 模块说明。

---

## 关键取舍与风险

- **双引擎并存**：级联引擎保证任意文本模型/工具/远端 Bot 可用；原生实时引擎提供电话级延迟与打断。两者共用通话 UI、WS 传输、VAD/播放层与设置页，差异封装在 Host 引擎实现与适配器层。首版实时协议先做 OpenAI Realtime 兼容（DashScope/vLLM 均可接入），Gemini Live 后续按同一 `RealtimeBackend` 接口补适配器。
- **打断必须“干净”**：不能复用现有 `cancel`（会写失败摘要污染上下文）；新增 `interruptTurn` 路径并同时支持本地与远端 worker 取消，保证下一轮上下文自然。打断时保留已生成部分回复，不捏造失败信息。
- **打断竞态与回声**：服务端 VAD 与客户端本地 VAD 双触发需幂等；`responseId`/`itemId`/`playedMs` 必须精确记录，丢弃被取消回应的迟到音频；绝不能把 `speech_started.item_id` 当作助手 item 去 truncate。依赖浏览器 AEC，建议戴耳机；本地 VAD 需最短语音时长/自适应底噪阈值降低误打断，误触发后回到聆听等待下一句。
- **远端 worker 升级与兼容**：流式/取消/历史是新协议，旧实例必须重新部署；控制面要探测能力并回退旧 `/invoke`，避免破坏现有文本远端 Bot。流式回合去掉 30s 总超时（改空闲超时），并修正当前每 turn 新建 runtime 导致无多轮记忆的问题（由 Host 传裁剪历史）。
- **实时模型委托**：复用现有 `silent/background` 后台回合与工具审批策略，不把全部工具 schema 塞进语音模型；挂断/替换时干净取消后台任务，打断播报不自动取消后台任务（与 Qwen Live / GPT-Live 实践一致）。
- **延迟与音质**：级联首包受 STT/TTS 接口影响，但**全链路不允许整轮聚合**：TTS 优先 SSE/chunked PCM 块级直通，其次短句/句级并发流水线（首句即播）；实时模型本身 PCM 增量播放但按音频 token 计费更贵。设置页明确流式模式探测结果与成本/隐私提示。
- **隐私与安全**：密钥只存宿主 `settings.json`（与模型池同级），设置视图仅返回 `hasApiKey/ready`；语音设置写操作要求 `node:manage`，通话 WS 复用登录+Origin 并补 Bot 归属校验；音频不落盘、不写录音历史/日志，仅转写文本进入会话；请求只发往用户配置的上游端点，不接受客户端传入任意 URL；限制音频帧/文本长度/并发会话与超时。
- **运行环境**：麦克风/AudioWorklet 需要安全上下文，局域网 HTTP 无法使用，需 HTTPS（文档提示）；Electron 需显式放行麦克风；CSP/Vite 构建需验证 AudioWorklet 资源；`packages/host` 现有 `ws` 依赖即可，不引入原生依赖。

---

## 验证

1. 静态检查与自动化测试：
```bash
pnpm check:web && pnpm check && pnpm arch:check
node --import ./scripts/workspace-ts-loader.mjs --test tests/unit/voice-*.test.ts tests/unit/remote-stream.test.ts tests/e2e/voice-call.test.ts tests/e2e/remote-http-turn.test.ts tests/e2e/remote-stream.test.ts
pnpm test
pnpm web:build
```
2. 手动端到端：
   - 重新部署带有 worker v2 的远端实例（如 `jd-2002`），确认 `/health` 含 stream/cancel 能力；旧实例仍然文本可用但通话入口提示重新部署。
   - 设置 → 语音通话：分别配置级联（OpenAI 兼容 STT + TTS）与原生实时（OpenAI Realtime 兼容 / DashScope compatible-mode / 本地 vLLM-Omni 任一可用端点），保存后测试按钮可用。
   - 对本地 Bot 与远端 Bot 各发起通话：连续说话无需按键，**文字字幕与语音播报都随生成增量出现/播放**（远端普通文本聊天也应逐字流式）；在回复中途开口立即停播并转入聆听，随后新问题走新回合；打断后旧回合状态为 interrupted 且下一轮上下文无失败摘要；挂断后对话页能看到语音回合。
   - 流式验证：在级联 TTS 端点支持 SSE/PCM 时确认音频块在整轮回复结束前就开始播放；使用仅支持完整文件的 TTS 时确认首句完成即播放而非等整句长回复；委托任务进行中确认通话界面持续显示任务文字增量，完成后语音播报结果。
   - 原生实时：确认打断时上游收到 `response.cancel`+`conversation.item.truncate`（用假服务日志验证），迟到旧音频不播放；委托任务（如“帮我看下工作区里的 xxx 文件”）走后台 Agent 并语音播报结果。
   - 切换静音、挂断、刷新/切换 Bot，确认麦克风轨道、AudioContext、WS、后台任务全部释放；Electron 桌面端与本机浏览器麦克风授权正常，局域网 HTTP 下显示明确提示。
3. 若暂无真实实时语音模型/麦克风，需用假 STT/TTS/Realtime WS/streaming worker 的自动化测试覆盖握手、字幕、打断、取消与技能委托，并至少完成 UI 层打开/关闭/错误态验证。
