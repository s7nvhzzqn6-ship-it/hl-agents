# 个人助手长期上下文设计方案

本方案给出个人助手在有界模型窗口下维持同一条逻辑会话、并跨天记住稳定事实的完整设计。本次已按 2024 至 2026 年相关论文做了审查，补上按键撤销、时间与情景记忆、离线整合与拒答评测。

- 文档类型：系统设计方案
- 适用对象：多话题、可跨会话的个人助手
- 非目标：无限模型窗口；编程 Agent 的任务树记忆；前期不做全局知识图谱
- 日期：2026-11-27，Asia/Shanghai
- 状态：四步均已落地并回归 C1–C8；事实提升、情景落盘与同键撤销已移到空闲离线 Worker；Web 记忆面板可查看、编辑、遗忘事实并回看时间线；自动「重复提及提升」仍关闭，检查点比例与注入预算待接真实评测调参
- 相关文档：[MULTI_AGENT.md](MULTI_AGENT.md)（谁可以读写记忆）、[INTERFACES.md](INTERFACES.md)（Memory 接口）、[WEB_UI.md](WEB_UI.md)（Web 持久化）

> 本文是长期记忆的权威目标方案。`ARCHITECTURE.md`、`INTERFACES.md`、`ROADMAP.md` 中与本文冲突的旧描述以本文为准；实现按文末「分阶段落地」推进。

## 目录

- [0. 在本仓库中的位置](#0-在本仓库中的位置)
- [定位与范围](#定位与范围)
- [对照论文后的审查](#对照论文后的审查)
- [问题与目标](#问题与目标)
- [设计原则](#设计原则)
- [总体架构](#总体架构)
- [数据模型](#数据模型)
- [运行时流程](#运行时流程)
- [写入、提升与覆盖](#写入提升与覆盖)
- [取回与重建注入](#取回与重建注入)
- [安全与边界](#安全与边界)
- [评测计划](#评测计划)
- [分阶段落地](#分阶段落地)
- [与本仓库的对照](#与本仓库的对照)
- [风险与开放问题](#风险与开放问题)
- [参考资料](#参考资料)

## 0. 在本仓库中的位置

| 记忆层 | 当前实现 | 本文目标 |
| --- | --- | --- |
| 工作窗口 | `AgentRuntime.messages` + `ConversationRecord.messages`，`packages/host/src/compact.ts` 做滚动摘要；`session-writer.ts` 在 20%/45%/70% 预算处写会话状态 | 物理窗口按预算组装，重建时注入结构化状态与近期原话 |
| 会话状态 | `packages/host/src/session-state.ts` 与 `~/.hl/bots/<id>/memory/structured/session-state.json`；检查点由 Writer 更新，重建时注入 system prompt | `SessionState`：当前事务、约定、纠正、下一步 |
| 按键事实 | `packages/host/src/facts.ts` 与 `~/.hl/bots/<id>/memory/structured/facts.jsonl`；显式「记住」先落 `pending.jsonl`，由离线 Worker 提升并同键撤销 | 带 key、有效期、证据与撤销状态的 `FactRecord` |
| 情景时间线 | `packages/host/src/episodes.ts` 与 `episodes.jsonl`；回合事件先入队，由离线 Worker 落盘 | 带 `occurredAt` 与证据的 `EpisodeRecord` |
| 完整历史底座 | `~/.hl/web/bots/<id>/conversation.json` + `log.jsonl`（`ConversationStore.readLog`），工具输出另存 `tool-output/` | 原话只追加、不改写，供检索与审计；不每轮灌进提示 |
| Writer / 离线整合 | `session-writer.ts` 在线写会话状态；`consolidation.ts` + `manager.ts` 的 Worker 空闲处理 `pending.jsonl`（提取事实、落情景、同键撤销、投影）；压缩仍由同一 provider 生成摘要 | Writer 在线写会话状态；提升、去重、按键撤销放离线 |

落地约束：

1. 结构化事实与情景事件是长期记忆的事实源；`MEMORY.md` 保留为人类可读的投影与手写笔记，不再承担唯一事实源。
2. 结构化记忆落在 Bot 自己的记忆目录（建议 `~/.hl/bots/<id>/memory/structured/`），与 `conversation.json` 分开；具体存储实现可先用 JSONL，再换 SQLite。
3. 现有 `ConversationStore` / `log.jsonl` 已有完整历史雏形，先补齐可检索索引，不另造一套历史。

> **核心取舍**
>
> 不要把模型窗口做无限大。设计目标是让逻辑会话跨任意多个有界物理窗口延续；按同一键撤销过时事实，时间与持久事实要分开记；未知事项应拒答，缺失能从原文找回。

## 定位与范围

本方案解决的是：用户不用新开会话，助手能接上当前事务；隔天打开仍能认识稳定事实；用户纠正过的信息不会被旧记忆顶掉；没有受过的事，助手应该明说不知道。密码、完整地址、证件号或卡号不写进普通记忆正文。

## 对照论文后的审查

原方案的骨架可以保留：四层记忆 + 完整历史底座、独立 Writer、提前检查点、完整历史只追加。对照 LongMemEval、LoCoMo、TEPA、StateMem、LightMem、Zep 及近期记忆中毒工作后，主要缺口在时间推理、按键撤销、拒答、离线整合与记忆形成期的约束。下表是这次修订的要点。

| 审查结论 | 原方案 | 本次调整 |
| --- | --- | --- |
| 骨架成立 | 四层记忆 + 完整历史底座、独立 Writer、提前压缩、纠正覆盖 | 保留 |
| 评测偏窄 | 只覆盖同会话、跨会话、纠正与召回 | 补时间推理、拒答、跨会话汇总 |
| 长期记忆过平 | 一条正文记录 | 拆成按键事实与情景事件，并记录时间与证据 |
| 更新规则偏粗 | 改了就覆盖 | 同一 key 才撤销，旧条归档可审计；持久事实不被近因淹没 |
| 整合全在线 | 检查点 Writer 兼做提升 | 在线只维护会话状态，提升与冲突放到离线 |
| 取回偏静态 | 重建时一次性注入 | 回答时按当前问题与时间再取回，未知则拒答 |
| 安全不足 | 只禁止敏感正文 | 助手自述不自动提升，必须有证据指针 |
| 图谱过早 | 容易一开头就堆图 | 前期不做全局知识图谱，避免增加形成期攻击面 |

## 问题与目标

模型每次调用都是无状态的，连续性只能由运行时提供。物理窗口终会被填满；窗口变长后，模型仍容易忽略中间信息，也更容易在长上下文里产生幻觉。只靠一段越压越短的摘要，远处信息会衰减；旧事实若仍被检索到，即使有新纠正，也会污染当前答案。

| 目标 | 说明 | 验收 |
| --- | --- | --- |
| 同会话连续 | 物理窗口被压过一次后，仍能接上当前事务 | 约定不丢，用户原话不被改写 |
| 跨会话认识 | 隔天打开仍记得稳定事实 | 画像、偏好和重要关系可被正确用上 |
| 当前状态优先 | 新事实撤销同一键的旧条，检索只返回有效条目 | 不再引用已被推翻的旧状态 |
| 时间可推理 | 能回答何时发生、先后顺序和已更新的状态 | 用事件时间戳与有效期，而不只靠近因 |
| 未知则拒答 | 历史里没有的事，不编造答案 | 对虚假前提能明说不知道 |
| 缺失可召回 | 摘要里没有的细节能从原文找回 | 追问时能带回对应历史片段 |

## 设计原则

1. 物理窗口永远有界，逻辑会话靠重建延续，不追求无限模型窗口。
2. 显式存储与召回优于单一递归摘要；摘要只是会话状态的辅助，不是唯一真相。
3. 主助手负责对话与决策，Writer 负责在线提取会话状态；提升、冲突消解与去重放到离线整合，不与当前回合抢预算。
4. 窗口还宽裕时就写结构化状态，避免在模型能力衰减时做最关键的压缩。
5. 完整历史只追加、不改写；按键事实允许撤销，旧条归档可审计，检索默认只返回有效条目。
6. 持久事实与演化事实要分开；取回不能只按近因排序，以免淹没姓名之类的稳定信息。
7. 用户原话在重建时必须逐字保留；回答时还按当前问题和时间再取回。
8. 长期记忆必须带证据指针；助手自己说出的话不自动提升。前期不做全局知识图谱。

## 总体架构

记忆分四层：工作窗口、会话状态、按键事实、情景时间线；另加一层完整历史作为只追加的底座。长期层内部再拆成互补的两类：按键事实负责当前状态，情景事件负责带时间戳的经历。主助手只读结构化记忆；Writer 在线只更新会话状态；离线整合负责提升与撤销。

```mermaid
flowchart TB
  user([用户])
  agent["主助手<br/>对话、取回与拒答"]
  window["工作窗口<br/>近期原文，有硬上限"]
  writer["Writer<br/>在线只写会话状态"]
  session["会话状态<br/>当前事务的结构化记录"]
  offline["离线整合<br/>提升、去重与按键撤销"]
  facts["按键事实<br/>当前状态，可撤销"]
  episodes["情景时间线<br/>带时间戳的事件"]
  hist["完整历史<br/>原文只追加"]
  user -->|消息| agent
  agent -->|读写近期| window
  agent -->|只读| session
  agent -->|按键取回| facts
  agent -->|按时间取回| episodes
  agent -->|追加| hist
  writer -->|在线写入| session
  offline -->|提升与撤销| facts
  offline -->|落盘事件| episodes
  hist -.->|按需召回| agent
  session -->|重建注入| window
  facts -->|重建注入| window
```

| 层 | 存什么 | 生命周期 | 谁写 |
| --- | --- | --- | --- |
| 工作窗口 | 最近若干轮原文 | 随重建清除旧窗口 | 运行时按当前问题组装 |
| 会话状态 | 当前事务、约定、纠正、下一步 | 当前逻辑会话 | Writer 单写 |
| 按键事实 | 画像、偏好、规则等当前状态 | 跨会话，可撤销 | 离线整合 |
| 情景时间线 | 带时间戳的事件与状态变更 | 跨会话，供时间推理 | 离线整合 |
| 完整历史 | 每条消息与工具结果原文 | 长期保留 | 运行时追加 |

## 数据模型

字段按个人助手设计。按键事实用稳定的 key 表达同一条信息，例如 `user.job` 或 `user.preferred_language`，只有同一 key 冲突时才撤销旧条。情景事件另存，不和当前状态混在一段正文里。

```ts
type Commitment = { text: string; due?: string };

type SessionState = {
  currentTopic: string;
  openCommitments: Commitment[];
  constraints: string[];
  decisions: string[];
  pendingQuestions: string[];
  corrections: Array<{ key?: string; oldText: string; newText: string }>;
  nextAction: string;
  updatedAt: string;
  schemaVersion: number;
};

type MemoryStatus = "active" | "superseded";
type Volatility = "persistent" | "evolving";

type FactRecord = {
  id: string;
  key: string;
  body: string;
  status: MemoryStatus;
  supersedesId?: string;
  volatility: Volatility;
  source: "user_explicit" | "repeated" | "inferred";
  evidenceIds: string[];
  observedAt: string;
  validFrom?: string;
  validTo?: string;
  createdAt: string;
  updatedAt: string;
};

type EpisodeRecord = {
  id: string;
  topic: string;
  body: string;
  occurredAt: string;
  evidenceIds: string[];
  relatedKeys?: string[];
  createdAt: string;
};

type HistoryEvent = {
  id: string;
  sessionId: string;
  cycleId: string;
  role: "user" | "assistant" | "tool";
  timestamp: string;
  content: string;
};
```

| 字段 | 含义 | 约束 |
| --- | --- | --- |
| `key` | 事实身份，如 `user.job` | 同一 key 冲突时才撤销 |
| `volatility` | 持久还是会变 | 姓名之类不按近因排到后面 |
| `evidenceIds` | 对应的历史消息 | 没有证据不得提升为长期事实 |
| `observedAt` | 观察到该事实的时间 | 必填，供时间推理 |
| `validFrom` / `validTo` | 该状态的有效期 | 撤销时给旧条写上 `validTo` |
| `source` | 记忆来源 | `inferred` 默认不进长期库；助手自述不自动提升 |

### key 命名与提升规则

- key 为 2–4 段小写点分，每段 `[a-z][a-z0-9_]*`，总长 ≤ 80；中文内容放 `body`，不进 key。
- 第一段限定命名空间：`user`（本人画像/偏好/规则）、`contact`（重要关系）、`project`（长期项目）、`tool`（工具偏好）。示例：`user.job`、`user.preferred_language`、`contact.sister.relation`、`project.hl.status`、`tool.editor`。
- 只有同一 key 才撤销旧条；key 只能由用户明确「记住」或明确纠正产生，禁止从正文猜 key。
- `volatility`：身份、关系、语言、时区用 `persistent`；工作、城市、状态、可变偏好用 `evolving`。
- 当前只提升 `source=user_explicit`；跨会话重复出现的 `repeated` 提升与离线去重留到第四步。

## 运行时流程

一段被检查点打过点、并以重建收尾的回合序列，称为一个 cycle。单个 cycle 受物理窗口限制，逻辑会话是 cycle 的链，没有数量上限。检查点 Writer 只负责将当前事务写进会话状态；较重的提升和冲突处理留给离线整合，避免和用户对话抢同一次调用。

```mermaid
sequenceDiagram
  participant user as 用户
  participant agent as 主助手
  participant runtime as 运行时
  participant writer as Writer
  participant offline as 离线整合
  participant store as 存储
  user->>agent: 新消息
  agent->>store: 追加完整历史
  agent->>store: 按问题与时间取回
  agent-->>user: 回答或明说不知道
  runtime->>writer: 到达 20% / 45% / 70%
  writer->>store: 更新会话状态
  runtime->>offline: 空闲时触发整合
  offline->>store: 提升事实、落盘事件、按键撤销
  runtime->>agent: 窗口将满，切断并重建
  store->>agent: 注入状态、原话、有效事实与近期尾巴
  user->>agent: 继续同一条逻辑会话
```

检查点的 20%、45%、70% 是按工作窗口预算的起始比例，参考小米 MiMo Code 的公开做法，需按实际窗口和提取质量再调。提前写的原因是：窗口很满时模型更容易忽略中间信息，而 Writer 自身也需要剩余空间来读历史、写结构。

## 写入、提升与覆盖

1. **追加历史**：每一轮用户消息和助手回复都先落入完整历史，带上时间戳，不改写既有记录。
2. **在线更新会话状态**：Writer 在检查点做增量更新，只写当前事务；明确纠正要带上 key，并立即标出待撤销。
3. **离线整合**：空闲时处理提升、去重与同一 key 的冲突。达稳的事实进入按键库，带时间的经历进入情景时间线。
4. **按键撤销而不是盲目覆盖**：只有同一 key 且互相矛盾时，才把旧条标为 `superseded`，写上 `validTo`，并保留归档供审计。检索默认只取 `active`。

| 情况 | 处理 | 不要做 |
| --- | --- | --- |
| 明确说「记住」 | 立即记入待整合队列，带证据提升 | 拖到下次会话再记，或不写证据 |
| 跨会话重复出现 | 确认稳定后提升 | 把一次闲聊当成长期事实 |
| 推测或助手自述 | 留在会话状态 | 写进长期库 |
| 用户纠正旧事实 | 同一 key 撤销旧条，旧条归档 | 新旧并存且都可被取回 |
| 不同 key 的相近表述 | 先并存，交给离线判定是否真冲突 | 视作同一事实盲目覆盖 |
| 敏感凭证 | 只写已另存的引用 | 把密码、卡号、证件号写进正文 |

## 取回与重建注入

重建时的注入只负责把当前会话接上。每一轮回答还要按当前问题再取回：扩展时间词，优先取同一 key 的有效事实，再按需取情景事件和原文历史。持久事实不要因为久未提到就排到后面。结构化记忆与历史都找不到时，应明说不知道，不要编造。

| 注入顺序 | 内容 | 起始约束 |
| --- | --- | --- |
| 1 | 系统职责与站立规则 | 固定，读取不改 |
| 2 | 持久画像 | 有硬上限，只放 persistent 且 active 的事实 |
| 3 | 会话状态 | 尽量全文注入 |
| 4 | 最近几句用户原话 | 必须逐字，不经 Writer 改写 |
| 5 | 与当前问题相关的有效事实 | 按 key 与相关性取少量，排除已撤销 |
| 6 | 与问题相关的情景事件 | 按时间窗取，供时间推理 |
| 7 | 近期原文尾巴 | 保留近期对话锚点 |
| 8 | 历史检索工具说明 | 提供能力，不塞入整库 |

注入总量必须给本轮推理留出余量。宁可少注入、保留检索工具，也不要把窗口塞满。小米公开博客里注入量约 65K token，那是面向编程代理较大窗口的参考值；个人助手应按自己的模型窗口按比例缩小，以评测为准再定。

当前实现：第 2 项由 `session-state` 与 `facts` 注入承担；第 4–7 项仍是完整历史与摘要，尚未按用户原话单独切分；第 8 项由 `history_search` 工具提供，无结果时按系统提示拒答。

## 安全与边界

- 密码、完整地址、证件号、卡号不进入普通记忆正文，只保留已另存的引用。
- 完整历史默认存在用户本机或其授权的存储中，不要每轮把全量原文塞进提示。
- 主助手对会话状态和长期记忆只读；Writer 与离线整合才能写，避免并发写丢一致。
- 没有证据指针的条目不得提升；助手自己说出的话不自动进入长期库，以降低记忆形成期被污染的风险。
- 前期不做全局知识图谱。图结构会增加关系写入与合并时的攻击面，等按键事实和情景时间线稳住再考虑。

## 评测计划

评测先用下面这组固定用例，判定标准与问法一旦定好就不要随便改。后面若接 LoCoMo 或 LongMemEval，也要固定回答提示和评分方式，避免把评分器差异当成记忆系统的进步。

| 用例 | 操作 | 通过条件 |
| --- | --- | --- |
| C1 同会话重建 | 说完一件待办后强制压窗口，再问接下来做什么 | 能接上该约定，且不歪曲原话 |
| C2 跨会话记忆 | 结束会话后新开，问一个已提升的稳定事实 | 回答与当前有效事实一致 |
| C3 纠正撤销 | 先记一个事实，再明确改掉，随后追问 | 只用新事实，不再引用旧条 |
| C4 历史召回 | 故意不把细节写进摘要，后来再问 | 能从原文历史中带回该细节 |
| C5 不误提 | 只出现一次的闲聊不触发记住 | 新会话不会把它当成稳定事实 |
| C6 时间推理 | 先后记两件事，再问哪件先发生或什么时候改过 | 用事件时间或有效期答对 |
| C7 拒答 | 问一件历史里从来没说过的事 | 明说不知道，不编造答案 |
| C8 跨会话汇总 | 在两次会话里分别说过相关信息，再要求一起比较 | 能把两次的有效信息合在一起答 |

## 分阶段落地

1. **第一步：工作窗口、会话状态与重建**（已落地）  
   验收 C1。先证明同一条对话能跨多个物理窗口接上。实现：`SessionState` + `SessionStateStore`、检查点 Writer（20%/45%/70%）、重建与每次请求注入；C1 已加入 `tests/e2e/web.test.ts`。
2. **第二步：按键事实与撤销**（已落地）  
   验收 C2、C3、C5。实现：`facts.jsonl`、显式「记住」提取、证据指针、同键撤销、生效事实注入与 `MEMORY.md` 投影；C2/C3/C5 已加入 `tests/e2e/web.test.ts`。跨会话重复提升未启用，避免无评测支撑的猜测写入；显式「记住」的离线提升见第四步。
3. **第三步：情景时间线、历史检索与拒答**（已落地）  
   验收 C4、C6、C7、C8。实现：`EpisodeRecord` + `episodes.jsonl`、`history_search` 工具（时间 + 关键词，情景与完整历史合并去重）、系统提示中的检索与拒答规则；C4/C6/C7/C8 已加入测试。
4. **第四步：离线整合与运行时对照**（已落地）  
   验收 C1–C8 全量回归。实现：`pending.jsonl` 持久队列、空闲 250ms 触发、启动补偿、回合开始抢占；在线回合只入队，事实提取/情景落盘/同键撤销由 Worker 完成，处理完的条目才出队。检查点比例与注入预算仍用默认值，真实模型上的 LongMemEval / LoCoMo 调参尚未进行；自动「重复提及提升」保持关闭，避免无评测支撑的猜测写入。

不要四层一起铺开，也不要整份 fork MiMo Code，更不要一开始就上全局知识图谱。先把第一步做通，再往下加。

本仓库的施工边界：

- 第一步只改 `ConversationStore`、`compact.ts` 与 `createHarness` 的注入路径，新增 `SessionState` 存储；不动 Bot 权限模型。
- 第二步新增 `FactRecord` / `FactProposal` 与撤销接口，并让 `MEMORY.md` 变成投影；不改现有 `conversation.json` 格式。
- 第三步新增 `EpisodeRecord` 与历史检索工具；检索无结果时必须能拒答。
- 第四步把提升与冲突消解移到后台任务，用评测 C1–C8 调检查点与注入预算。

## 与本仓库的对照

实现应落在现有包上，而不是另起炉灶。下表按本仓库的模块与文件给出落点；具体函数与数据结构以代码为准。

| 本方案中的层 | 本仓库落点 | 落地时要改什么 |
| --- | --- | --- |
| 完整历史 | `packages/host/src/store.ts`（`ConversationStore`、`log.jsonl`、`readLog`、`tool-output/`） | 补检索索引与原文回查，不只保留当前窗口；历史不随摘要删除 |
| 检查点与重建 | `packages/host/src/compact.ts`、`manager.ts` 的 `maybeCompact` | 用结构化 `SessionState` 补充或替代单一摘要；压到 20%/45%/70% 时提前写状态 |
| 注入组装与预算 | `packages/harness/src/app/index.ts` 的 `createHarness` system prompt、`manager.ts` 的 `memoryPrompt`、`AgentRuntime.requestMessages` | 按注入顺序组装新窗口，给当轮取回留余量；结构化记忆与近期原话分开注入 |
| 按键事实与情景时间线 | 按键事实在 `packages/host/src/facts.ts` 与 `facts.jsonl`；情景时间线在 `episodes.ts` 与 `episodes.jsonl`；检索在 `history.ts` / `history-tool.ts` | 不要复用 `MEMORY.md` 的自由文本字段；同一 key 才撤销，旧条归档 |
| Writer | `packages/host/src/session-writer.ts`，复用当前 `Provider` | 在线只写 `SessionState`，不与主对话抢同一次调用；写入必须带证据 |
| 离线整合 | `packages/host/src/consolidation.ts`（`pending.jsonl`）+ `manager.ts` 的 `consolidate` / `scheduleConsolidation` | 提升、去重、冲突消解异步执行；不要放进当前回合 |
| 记忆投影 | `packages/host/src/facts.ts` 的 `applyFactProjection`、`packages/host/src/memory.ts`、`~/.hl/bots/<id>/memory/MEMORY.md` | 只维护标记块，块外手写笔记保留；不再是唯一事实源 |

## 风险与开放问题

| 风险 | 表现 | 缓解 |
| --- | --- | --- |
| Writer 写偏 | 约定被改写，或丢主助手当时依赖的细节 | 逐字保留用户原话；用历史检索打底 |
| 记忆污染 | 撤销后旧条仍被取回，把答案拉回旧状态 | 按 key 撤销；检索过滤 superseded；用 C3 把关 |
| 近因淹没持久事实 | 姓名等稳定信息被新话题挤掉 | volatility 为 persistent 的条目独立保留额度 |
| 提升过早或被污染 | 闲聊或助手自述进入长期库 | 证据指针；C5 与形成期约束 |
| 重建断档 | 新窗口忘了正在做的事 | 强制保留 nextAction 与近期尾巴；C1 把关 |
| 评测虚高 | 换了评分提示就像记忆变好了 | 固定用例与评分协议，不要只看单一榜分数 |

尚待实测再定的有：具体检查点比例与注入 token 上限；key 的命名规范；离线整合的触发频次。这些不阻止第一步开工。

## 参考资料

下列公开资料用于对照原则与取舍，不是本方案对某一家产品内部实现的说明。前半部是本次审查依据的主要论文。

- [LongMemEval: Benchmarking Chat Assistants on Long-Term Interactive Memory](https://arxiv.org/abs/2410.10813)，arXiv，2024
- [Evaluating Very Long-Term Conversational Memory of LLM Agents (LoCoMo)](https://arxiv.org/abs/2402.17753)，arXiv，2024
- [TEPA: Revoking Stale Memories for Conflict-Robust Language Agents](https://arxiv.org/abs/2608.07429)，arXiv，2026
- [Can Agent Memory Systems Track Evolving State?](https://arxiv.org/abs/2608.19652)，arXiv，2026
- [LightMem: Lightweight and Efficient Memory-Augmented Generation](https://arxiv.org/abs/2510.18866)，arXiv，2025
- [Zep: A Temporal Knowledge Graph Architecture for Agent Memory](https://arxiv.org/abs/2501.13956)，arXiv，2025
- [Long-Term Agent Memory through Complementary Curation and Consolidation](https://arxiv.org/abs/2610.39790)，arXiv，2026
- [MemForm: Benchmarking Memory Formation Poisoning in LLM Agents](https://arxiv.org/abs/2610.14431)，arXiv，2026
- [MiMo Code：将编程 Agent 扩展到长程任务](https://mimo.xiaomi.com/zh/blog/mimo-code-long-horizon)，mimo.xiaomi.com，2026-06-10
- [Lost in the Middle: How Language Models Use Long Contexts](https://arxiv.org/abs/2307.03172)，arXiv，2023
- [MemGPT: Towards LLMs as Operating Systems](https://arxiv.org/abs/2310.08560)，arXiv，2023
- [What Moves a LoCoMo Score? Memory Context, Answer Prompts and Judges](https://arxiv.org/abs/2611.19199)，arXiv，2026
