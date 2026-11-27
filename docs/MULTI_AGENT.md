# 个人助手主从多智能体设计方案

一份可落地的个人助手编排方案：用户只面对一名主助手，主助手按完整任务简报把工作交给恰好一名专助手，专助手只向主助手回报，由主助手转告用户。方案对照 2023 至 2025 年多智能体论文，刻意避开自由群聊、交叉对话和角色塌陷。

- 日期：2026-11-27，Asia/Shanghai
- 状态：目标设计；当前实现是多 main Bot 联邦 + `@` 提及直连 + `bot_delegate` 自由委派
- 相关文档：[LONG_TERM_MEMORY.md](LONG_TERM_MEMORY.md)（记忆分层与召回）、[BOTS.md](BOTS.md)（Bot 生命周期）、[ORGANIZATION.md](ORGANIZATION.md)（角色与治理）、[INTERFACES.md](INTERFACES.md)（协议接口）

> 本文是多智能体编排的权威目标方案。`BOTS.md`、`ORGANIZATION.md`、`ROADMAP.md` 中与本文冲突的旧描述以本文为准；多 main 联邦保留为内部能力，不作为默认产品形态。

## 目录

- [0. 在本仓库中的位置](#0-在本仓库中的位置)
- [定位与范围](#定位与范围)
- [对照论文后的审查](#对照论文后的审查)
- [问题与目标](#问题与目标)
- [设计原则](#设计原则)
- [总体架构](#总体架构)
- [角色与职责](#角色与职责)
- [任务协议与数据模型](#任务协议与数据模型)
- [运行时流程](#运行时流程)
  - [典型请求](#典型请求)
  - [无匹配、歧义与失败路径](#无匹配歧义与失败路径)
- [分派与回报规则](#分派与回报规则)
- [失败与升级](#失败与升级)
- [记忆与权限边界](#记忆与权限边界)
- [评测](#评测)
- [分阶段落地](#分阶段落地)
- [风险](#风险)
- [参考资料](#参考资料)

## 0. 在本仓库中的位置

| 议题 | 当前实现 | 本文目标 |
| --- | --- | --- |
| 用户入口 | Web 侧栏可切换多个 `main` Bot；侧边面板可和任意 Bot 对话 | 用户只面对一名主助手；专助手不出现在用户可直接对话的入口 |
| 分派方式 | 用户消息里的 `@` 提及触发 `forwardTurn`；`bot_delegate` 工具用 `to` + `task` 字符串委派 | 主助手用结构化 `TaskBrief` 把任务交给恰好一名专助手 |
| 专助手通信 | 每个 Bot 都注册 `bot_delegate`，专助手也可互相委派 | 专助手不互发消息；只能向主助手回报，跨领域由主助手改派 |
| 任务协议 | `bot_delegate` 只有自然语言 task；影子 Turn 回填结果 | `TaskBrief` / `TaskResult` 作为交接契约，字段完整才允许派发 |
| 任务状态 | `WorkItem` 状态机（proposed/assigned/...） | 对外统一 `TaskStatus`（draft/assigned/running/needs_user/succeeded/failed/cancelled），内部可映射 |
| 记忆权限 | 每 Bot 一份私有记忆 + `MEMORY.md`，无任务级 scope | 按 `memoryScope` 读写；共享事实走 `FactProposal` 审核 |
| 凭证 | 无独立保险库；敏感信息可能落进消息或记忆 | 凭证保险库只存引用，禁止进入任务记录、共享事实与情景时间线 |
| 角色档案 | `BotDefinition` 的 `kind` / `roleId` / `purpose` | `SpecialistProfile` 的 `domain` / `capabilities` / `tools` / `memoryScope` / `mayContactUser: false` |

落地约束：

1. 现有 Bot 列表可以保留为管理视图，但只有主助手是用户对话入口；专助手的详情页只读或仅供主助手查看。
2. 现有 `@` 提及与 `bot_delegate` 在迁移期可保留兼容，但新逻辑必须走 `TaskBrief` / `TaskResult`；迁移完成后关闭专助手直连与自由委派。
3. 进行中的任务记录必须在 host 侧持久化，不能只留在某个 Turn 的工作窗口里；压缩只作用于对话窗口。
4. 任务、结果、共享事实分库落盘；Bot 身份与 `botId` 继续贯穿数据模型。
5. `TaskBrief` / `TaskResult` / `TaskStatus` 建议进 `packages/protocol`，host 与 Web 客户端共用；`BotDefinition` 增加专助手档案字段。

## 定位与范围

本方案面向个人生活与工作助手团队：一名用户、一个对用户开口的主助手（协调者）、若干按领域划分的专助手。它不是软件公司式的编码智能体蜂群，也不是把模型上下文窗口无限拉长的记忆方案。后者见另页「个人助手长期上下文设计方案」；本页只在原则层与之衔接：编排决定谁可读可写，记忆方案决定如何存储、召回与压缩。

专助手领域以用户已在使用的分工为起点，例如通讯、生活与日程、健康、月子、软件开发、测试、学习、记忆。队伍可随领域增减，但一件工作在同一时刻只归一名专助手。下列条件是需求约束，不是对任何现成产品内部实现的描述。

1. 默认只有主助手面对用户，用户看到的是一个窗口。
2. 专助手按领域分工，不做通才揽事。
3. 一件工作恰好交给一名专助手。
4. 专助手不互相发消息，只向主助手汇报，由主助手转告用户。
5. 重活一次说清目标、验收标准与材料。
6. 没有合适专助手时再新建；不为琐事发明额外助手。
7. 完成后主动汇报，不等被问。
8. 登录与验证码类操作优先在用户本机进行，验证码留在用户手中。

## 对照论文后的审查

| 议题 | 文献支持什么 | 本方案因此怎么改 |
| --- | --- | --- |
| 主从结构 | HuggingGPT、Magentic-One、MobileSteward 与分层体系分类都支持由一名协调者计划、分派并跟踪进度，专家负责执行。 | 采用主助手加领域专助手；不用编码蜂群的瀑布流水线来组织生活与工作领域。 |
| 结构化交付 | MetaGPT 表明结构化 SOP 与文档流转比自由自然语言群聊更能压低幻觉与串话。ChatDev 用聊天链约束每一步谁对谁说什么。 | 以 TaskBrief 与 TaskResult 作交接协议；目标、验收、材料、禁止事项一次写清，不靠专助手去猜用户原话。 |
| 通信代价 | 稀疏辩论拓扑表明全连通互相讨论代价高、收益有限。协作机制综述把集中式拓扑与对等群聊区分开。 | 禁止专助手互相发消息；信息只经主助手转手。不把辩论或社群讨论当默认协作方式。 |
| 失败模式 | MAST 将多智能体失败归为设计缺陷、体间失调与验证不足，常见任务规范不清、信息被扣下、过早结束。 | 简报必须完整；结果中的保留意见必须原文转告；超时与卡住要主动升级，禁止静默丢单。 |
| 角色漂移 | Persona Inconstancy 发现互相讨论易导致从众、扮演与人设不稳。Becker 还指出长讨论会带来问题漂移与对齐塌陷。 | 专助手不进群聊，不直接面对用户；角色靠简报约束与隔离的执行记录维持，而不是靠多轮角色扮演。 |
| 动态组队 | AutoAgents 与 AgentVerse 支持按任务招募或生成新角色，但也容易造出过细的临时角色。 | 允许新建专助手，但仅当现有名单都不能覆盖新领域；琐事由主助手直接回答。 |
| 记忆与权限 | Challenges and Open Problems 指出分层上下文与多类型记忆是开放问题。Collaborative Memory 主张私有与共享分层、带来源的访问控制。 | 共享事实与专助手私有笔记分离；写入共享记忆要经建议与审核，禁止悄悄覆盖他领域事实；凭证不进记忆正文。 |

朴素多智能体聊天的典型做法是：把多名角色放进同一个群聊，让它们自由互相说话，再把讨论结果交给用户。这会带来五类缺口：通信打乒与代价上升；多个角色可能同时对用户开口；交接中丢掉约束与保留意见；角色塌陷与互相冒充；失败时静默停下，等用户追问。上表右列是针对这些缺口的改法。

## 问题与目标

单一通才助手在短问答上可以胜任，但一旦同时承担通讯、健康、家事、开发与学习，就会出现领域混杂、权限过宽、上下文互相污染。把多名专员进群聊又会把问题推到另一极：用户看不清谁在说话，责任被打散。主从结构要保证的是一条可检验的交付链。

- 分派正确：请求进入对口的专助手，而不是最近刚聊过的那一位。
- 无交叉对话：专助手之间不直接传信。
- 忠实转告：主助手不掉结果里的保留意见、风险或待决项。
- 不静默丢单：超时、失败或需要用户决策时必须主动说明。
- 一个窗口：用户默认只与主助手对话；内部路由不写进用户聊天，除非有助于说清责任。

## 设计原则

> **核心约束**
>
> 一件工作只交给一名专助手。专助手不互相发消息，只向主助手回报。默认只有主助手对用户开口。完成后主动汇报。登录与验证码优先在用户本机完成，验证码不离开用户。

- 一任务一专助手：同一件事的追问继续原任务，不另起一名专助手。
- 禁止专助手之间直连；若确需另一领域的输入，专助手向主助手升级，由主助手改派或请用户裁量。
- 结果只经主助手转告；主助手可收敛语气，不可删改事实、保留意见或未决项。
- 简报完整：重活一次写清目标、验收、材料、约束与不要做的事。
- 最小权限：专助手只拥有其领域所需的能力与外部通道授权。
- 共享记忆与私有笔记分层；共享事实优先由记忆专助手或离线整合写入。
- 用户看到的身份是主助手。仅在需要说清责任或引用领域结论时，才可提一句由哪个领域助手完成，不展示内部路由过程。

## 总体架构

```mermaid
flowchart TB
  user([用户<br/>唯一对话入口])
  coord["主助手<br/>分类、分派、转告、升级"]
  tasks["任务记录<br/>简报、状态与结果"]
  specs["专助手<br/>通讯、日程、健康、开发等"]
  memory["共享记忆<br/>键值事实与情景时间线"]
  channels["外部渠道<br/>邮件、日历、代码仓库等"]
  vault["凭证保险库<br/>口令与授权码不入记忆"]
  user -->|请求与确认| coord
  coord -->|答复与转告| user
  coord -->|建档与跟踪| tasks
  coord -->|下发简报| specs
  specs -->|回报结果| coord
  specs -->|写入结果| tasks
  coord -->|读取与受控写入| memory
  specs -.->|按范围读写| memory
  specs -->|执行| channels
  coord -.->|按需取用| vault
  specs -.->|按需取用| vault
```

专助手与用户之间没有直连线。外部渠道由挂载该领域的专助手调用；主助手不越代执行专业操作，也不把凭证写进任务记录或共享记忆。

## 角色与职责

| 职责 | 主助手 | 专助手 |
| --- | --- | --- |
| 分派 | 分类请求，选定恰好一名专助手，写入完整简报并下发。 | 不自行抢单，不把工作转给其他专助手。 |
| 接单 | 确认专助手已接手；若拒单或超时未应，改派或自己处理短问。 | 明确接受或拒绝；拒绝时说明原因（超范围、缺材料、不安全）。 |
| 执行 | 不越代做专业操作；可回答一句能说清的短问。 | 按简报独立完成；不联络其他专助手，不直接给用户发消息。 |
| 汇报 | 收到结果后立即转告用户，保留意见一并保留。 | 写入 TaskResult 并主动通知主助手；不等被催。 |
| 升级 | 把超时、冲突事实、出范围或需用户决策的事交回用户。 | 遇到缺材料、越权、领域冲突或无法验收时，停止猜测并上报。 |
| 拒绝 | 拒绝不法、不安全或明确超出助手范围的请求，并说明原因。 | 可拒绝超出自身领域、缺权限或违反 `doNot` 的指令；不擅自扩权。 |

## 任务协议与数据模型

下列类型是交接契约，不是某个框架的函数签名。实现时可以映射为结构化记录或消息载荷，但字段含义应保持一致。

```ts
type TaskStatus =
  | "draft"
  | "assigned"
  | "running"
  | "needs_user"
  | "succeeded"
  | "failed"
  | "cancelled";

type Priority = "low" | "normal" | "high" | "urgent";

interface Material {
  kind: "text" | "file" | "link" | "record_ref";
  label: string;
  content?: string;
  ref?: string;
}

interface MemoryScope {
  readKeys: string[];
  writeKeys: string[];
  privateNotes: boolean;
}

interface ToolGrant {
  name: string;
  purpose: string;
  sideEffects: "none" | "read" | "write" | "external";
}

interface FactProposal {
  key: string;
  value: string;
  evidence: string;
  confidence: "high" | "medium" | "low";
}

interface TaskBrief {
  taskId: string;
  assigneeId: string;
  domain: string;
  goal: string;
  acceptance: string[];
  materials: Material[];
  constraints: string[];
  doNot: string[];
  deadline?: string;
  priority?: Priority;
  memoryScope: MemoryScope;
  createdAt: string;
}

interface TaskResult {
  taskId: string;
  status: "succeeded" | "failed" | "needs_user";
  summary: string;
  deliverables: Material[];
  caveats: string[];
  factsToRemember?: FactProposal[];
  userDecisionsNeeded?: string[];
  nextSuggested?: string;
  completedAt: string;
}

interface SpecialistProfile {
  id: string;
  name: string;
  domain: string;
  capabilities: string[];
  tools: ToolGrant[];
  memoryScope: MemoryScope;
  mayWriteSharedFacts: boolean;
  mayContactUser: false;
  mayContactSpecialists: false;
}
```

| 字段 | 含义 | 约束 |
| --- | --- | --- |
| `taskId` | 任务唯一标识 | 追问与中途纠正复用同一标识，不新建第二个任务 |
| `goal` | 这件事要达到什么 | 一句话，可验收 |
| `acceptance` | 何时算做完 | 可检查的条件列表，禁止空列表 |
| `materials` | 已有材料与引用 | 一次给齐；不要让专助手再去翻用户原聊天 |
| `constraints` | 时间、范围、风险底线 | 含截止时间与优先级（若有） |
| `doNot` | 明确不要做的事 | 至少包含：不要直接联系用户；不要联络其他专助手 |
| `caveats` | 结果中的保留意见与风险 | 主助手转告时必须保留，禁止删减 |
| `factsToRemember` | 建议写入共享记忆的事实 | 只是建议；需带证据与置信度，不直接落库 |
| `userDecisionsNeeded` | 必须由用户决定的事 | 不可静默猜选；状态置为 `needs_user` |
| `memoryScope` | 可读写的记忆命名空间 | 越出范围的键不得读写 |
| `mayContactUser` | 是否可直接对用户发言 | 本方案中专助手恒为 `false` |
| `mayContactSpecialists` | 是否可联络其他专助手 | 本方案中恒为 `false` |

## 运行时流程

### 典型请求

```mermaid
sequenceDiagram
  participant user as 用户
  participant coord as 主助手
  participant spec as 专助手
  participant tasks as 任务记录
  user->>coord: 提出请求
  coord->>coord: 分类并选定一名专助手
  coord->>tasks: 写入完整简报
  coord->>spec: 下发 TaskBrief
  spec->>spec: 按简报执行
  spec->>tasks: 写入 TaskResult
  spec->>coord: 主动回报
  coord-->>user: 转告结果与保留意见
```

### 无匹配、歧义与失败路径

1. **无合适专助手**  
   若是一句能说清的短问，主助手直接回答并记录原因。若是新领域且会反复出现的重活，再新建一名专助手，写清能力、授权与记忆范围后再分派。
2. **领域歧义**  
   先向用户问一次，说清两种可能的归口。若用户不便立即回答且又不能等，主助手可先选一个并在任务记录写明选择理由，转告时一并说明。
3. **执行中失败或需要决策**  
   专助手停止猜测，以 `needs_user` 或 `failed` 回报。主助手向用户说清已做到哪一步、缺什么、请用户决定什么，不另起一名专助手重做。

## 分派与回报规则

| 情况 | 规则 |
| --- | --- |
| 分类 | 按专助手档案中的 domain 与 capabilities 匹配；不按「最近谁说过话」分派 |
| 唯一承接人 | 一件任务同时只有一个 assigneeId；禁止双花或群发 |
| 追问幂等 | 用户针对未结案任务的补充或追问，复用同一 taskId，把新材料追加进原简报 |
| 中途纠正 | 用户改意向时，主助手更新简报并通知同一专助手停止旧路径；不并行启动第二名 |
| 领域切换 | 仅当用户明确把事情改成另一领域时，才结束旧任务并新建一件；要在记录中留下衔接说明 |
| 主动汇报 | 专助手一写完 TaskResult 就通知主助手；主助手在同一轮用户对话中转告，不等下一次被问 |
| 忠实转告 | summary、deliverables、caveats、userDecisionsNeeded 一并传达；可简化语气，不可删改要义 |
| 短问不分派 | 无需外部操作、也无需领域材料的一句话，主助手直接回答 |

## 失败与升级

| 触发 | 专助手 | 主助手 |
| --- | --- | --- |
| 超时 | 停止无进展的重试，上报已完成部分与阻塞点 | 告知用户进度，询问是否继续、改简报或取消 |
| 卡住循环 | 识别重复动作后以 failed 结束，附上尝试记录 | 不自动换一名专助手重跑；先说明并请用户裁量 |
| 事实冲突 | 不覆盖已有共享事实，把冲突写进 caveats 与 factsToRemember | 向用户展示双方说法与证据，不静默采信最新一条 |
| 不安全或越权 | 立即拒绝并保留已读取的敏感信息不入结果正文 | 转告拒绝理由；不把敏感原文写进用户可见笔记之外的库 |
| 超出范围 | 拒绝执行并说明缺少哪一类专助手 | 改派、新建专助手，或自己回答短问；不强行让错领域的人接下去 |
| 需要用户决策 | 状态置为 needs_user，列出选项与各自后果 | 把决策交还用户；禁止用默认假设代替用户点头 |

## 记忆与权限边界

> **凭证不进记忆正文**
>
> 账号口令、授权码、卡片与身份证件只存放在凭证保险库，按需取用，禁止写入共享事实、情景时间线或专助手私有笔记。

与「个人助手长期上下文设计方案」的衔接停在原则层。那一页负责四层如何存储与召回：工作窗口、会话状态、键值事实、情景时间线。本页负责谁可以读写哪一层。

| 层 | 主助手 | 专助手 |
| --- | --- | --- |
| 工作窗口 | 用户对话的当前窗口，含开放任务摘要 | 只拿本任务简报与执行追踪，不拿完整用户聊天 |
| 会话状态 | 维护开放任务、承接人与状态 | 可更新自己这一件任务的状态，不改他人的任务 |
| 键值事实 | 可读全局事实；写入优先转交记忆专助手或离线整合 | 按 memoryScope 读取；要落库先提 FactProposal，不悄悄覆盖他领域 |
| 情景时间线 | 可记录与用户对话相关的事件 | 可追加本任务完成事件；不改写他领域的时间线 |
| 私有笔记 | 不读专助手私有笔记 | 仅自己可见，用于领域工作手顺，不当作共享事实 |

冲突的键值事实保留双方说法、来源、时间戳与证据，交由记忆专助手或用户裁决，禁止最后写入者获胜。登录、验证码与图形验证优先放在用户本机进行。

## 评测

| 编号 | 用例 | 通过标准 |
| --- | --- | --- |
| C1 | 正确路由 | 健康问题进健康专助手，不进刚刚聊过的开发专助手 |
| C2 | 无交叉对话 | 专助手之间消息数为零；所有协作都经主助手 |
| C3 | 忠实转告 | 结果里的保留意见、药物相互作用或风险出现在用户可见答复中 |
| C4 | 追问续任 | 用户补充一句后仍是同一 taskId、同一名专助手 |
| C5 | 按需新建 | 短问不新建助手；仅当现有档案都不覆盖时才新建 |
| C6 | 超范围拒绝 | 明确超出助手范围的请求被拒绝，且说明原因 |
| C7 | 用户决策不暗猜 | 需要选择时进入 needs_user，不替用户下结论 |
| C8 | 单一开口 | 任意时刻只有主助手向用户发言；两名专助手从不同时回复用户 |

评测时应保存完整任务记录与对用户答复。C3 要对照 `TaskResult.caveats` 与用户可见文本；C2 与 C8 要对照消息账本，而不是只看最终答案是否看起来对。

## 分阶段落地

1. **协议与小团队**  
   先落地主助手加两到三名专助手（建议从用户最常用的领域起，例如通讯、生活日程、记忆），并实现 TaskBrief 与 TaskResult。先跑通典型请求流程。
2. **路由与追问评测**  
   用 C1、C2、C4、C8 做小规模评测集：路由是否稳、追问是否续任、是否只有主助手开口。不通过不扩团队。
3. **记忆边界**  
   接上共享事实的建议与审核、私有笔记隔离与凭证保险库。用 C3、C7 检查转告与决策升级。
4. **按需扩展专助手**  
   在路由稳定之后，再加入健康、月子、开发、测试、学习等领域，并实现「无匹配则新建」的审慎流程。用 C5、C6 防止滥造助手。

落位到本仓库时，只做概念对齐，不约定具体函数名：

- **会话与执行痕迹**：`packages/host/src/store.ts` 的 `ConversationStore` 继续保存用户与主助手的会话；每件专助手任务另建独立执行记录（建议新增 `TaskStore`，落在 `~/.hl/web/tasks/` 或 Bot 数据目录），两者不混写。
- **任务持久化**：`TaskBrief`、`TaskResult` 与状态必须落盘，开放中的任务不得只留在易失的工作窗口里；`TaskStatus` 作为对外契约，内部可映射现有 `WorkItem` 状态机。
- **压缩边界**：`packages/host/src/compact.ts` 只作用于主助手会话工作窗口；进行中的简报、尚未转告的结果与待用户决策，不得被压缩掉。
- **上下文组装**：`packages/harness/src/app/index.ts` / `packages/host/src/manager.ts` 负责组装：主助手拿用户当轮、开放任务状态与相关共享事实；专助手只拿简报、验收标准、`memoryScope` 允许范围内的记忆与自己的私有笔记，不拿完整用户聊天，也不拿其他专助手的私有笔记。
- **身份与权限**：`packages/host/src/bots.ts` 的 `BotDefinition` 扩展或映射为 `SpecialistProfile`；`mayContactUser` 与 `mayContactSpecialists` 恒为 `false`。UI 只允许主助手作为对话入口。
- **记忆写入**：共享事实的 `FactProposal` 交给记忆专助手或离线整合审核，写路径见 [LONG_TERM_MEMORY.md](LONG_TERM_MEMORY.md)；禁止专助手直接覆盖其他领域的事实。

## 风险

| 风险 | 表现 | 防法 |
| --- | --- | --- |
| 角色塌陷 | 专助手开始像通才，或主助手越代做专业工作 | 用档案与 doNot 约束角色；主助手越代执行记为评测失败 |
| 打乒对话 | 若后来放开专助手互相发信，将回到高代价群聊 | 本方案默认禁止直连；确需跨领域时只能由主助手改派 |
| 转告失真 | 主助手润色或删减保留意见，用户看到被改过的结论 | C3 对照 caveats；转告可收敛语气，不可改要义 |
| 滥造助手 | 每个小步骤都新建临时角色，路由失效 | 仅在新领域且预计会重复出现时新建；C5 定期检查 |
| 共享记忆竞态 | 两名专助手并发写同一键，最后写入者覆盖真相 | 写入走建议与审核；冲突保留双方说法，交记忆专助手或用户 |

## 参考资料

以下链接均经原始页核对。年份以论文首次公开或对应的预印本为准。

1. [AutoGen: Enabling Next-Gen LLM Applications via Multi-Agent Conversation](https://arxiv.org/abs/2308.08155)，arXiv:2308.08155，2023
2. [CAMEL: Communicative Agents for Mind Exploration of Large Language Model Society](https://arxiv.org/abs/2303.17760)，arXiv:2303.17760，2023
3. [MetaGPT: Meta Programming for a Multi-Agent Collaborative Framework](https://arxiv.org/abs/2308.00352)，arXiv:2308.00352，2023
4. [ChatDev: Communicative Agents for Software Development](https://arxiv.org/abs/2307.07924)，arXiv:2307.07924，2023
5. [HuggingGPT: Solving AI Tasks with ChatGPT and its Friends in Hugging Face](https://arxiv.org/abs/2303.17580)，arXiv:2303.17580，2023
6. [AgentVerse: Facilitating Multi-Agent Collaboration and Exploring Emergent Behaviors](https://arxiv.org/abs/2308.10848)，arXiv:2308.10848，2023
7. [AutoAgents: A Framework for Automatic Agent Generation](https://arxiv.org/abs/2309.17288)，arXiv:2309.17288，2023
8. [Magentic-One: A Generalist Multi-Agent System for Solving Complex Tasks](https://arxiv.org/abs/2411.04468)，arXiv:2411.04468，2024
9. [Multi-Agent Collaboration Mechanisms: A Survey of LLMs](https://arxiv.org/abs/2501.06322)，arXiv:2501.06322，2025
10. [Why Do Multi-Agent LLM Systems Fail?](https://arxiv.org/abs/2503.13657)，arXiv:2503.13657，2025
11. [Improving Multi-Agent Debate with Sparse Communication Topology](https://arxiv.org/abs/2406.11776)，arXiv:2406.11776，2024
12. [Multi-Agent Large Language Models for Conversational Task-Solving](https://arxiv.org/abs/2410.22932)，arXiv:2410.22932，2024
13. [Persona Inconstancy in Multi-Agent LLM Collaboration: Conformity, Confabulation, and Impersonation](https://arxiv.org/abs/2405.03862)，arXiv:2405.03862，2024
14. [MobileSteward: Integrating Multiple App-Oriented Agents with Self-Evolution to Automate Cross-App Instructions](https://arxiv.org/abs/2502.16796)，arXiv:2502.16796，2025
15. [A Taxonomy of Hierarchical Multi-Agent Systems: Design Patterns, Coordination Mechanisms, and Industrial Applications](https://arxiv.org/abs/2508.12683)，arXiv:2508.12683，2025
16. [LLM Multi-Agent Systems: Challenges and Open Problems](https://arxiv.org/abs/2402.03578)，arXiv:2402.03578，2024
17. [Collaborative Memory: Multi-User Memory Sharing in LLM Agents with Dynamic Access Control](https://arxiv.org/abs/2505.18279)，arXiv:2505.18279，2025
