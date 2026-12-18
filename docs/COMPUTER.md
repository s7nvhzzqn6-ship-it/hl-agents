# 电脑操作（computer_task 子代理）

让 Bot 像人一样操作桌面：**看屏幕 → 定位目标 → 点击 / 输入 / 按键 / 滚动 / 拖拽 → 再截图验证**。
主模型只看到一个 `computer_task` 委派工具；真正的 `computer_*` 工具由独立的电脑操作子代理在隔离上下文中执行，子代理另带只读的 `knowledge_search` / `knowledge_read` / `knowledge_list` 与 `web_search`（受工具白名单约束），遇到不认识的应用可自己查用法，
只把最终文本结果返回主对话，执行步骤可在「执行详情」里查看，中间截图与交互不会进入主 Bot 历史。

实现吸收了 DeepSeek Harness 插件 `computer-user` 的设计（MIT，见 [THIRD_PARTY.md](THIRD_PARTY.md)），
不依赖原生模块、不常驻 daemon、不调用外部服务，支持两种操作目标：

- **本机 Windows 桌面**：走 Windows 自带的 PowerShell 5.1 + GDI + SendInput + UI Automation；
- **远端 Linux 桌面**：当 Bot 的工作区设为「远端 · SSH」时，同一个 `computer_*` 工具组经该 SSH 连接操作远端 Linux 主机上的 GNOME（Wayland / X11）桌面——`gnome-screenshot` 截图、`/dev/uinput` 注入键鼠、AT-SPI 读取控件树、tkinter 显示接管提示条。

> 本机（非 SSH 工作区）后端仍仅支持 **Windows**：macOS / Linux 宿主上的本机 Bot 会返回明确的 `COMPUTER_UNSUPPORTED` 错误（远端 Linux 桌面需把 Bot 工作区设为 SSH 远端连接）。设置页仍可查看配置。

## 启用

默认 **禁用**（不向模型注册 `computer_task`，也不注册任何 `computer_*` 工具或提示词段落，不占用上下文）。到 **全局设置 → 电脑操作** 选择运行模式并保存，下一轮对话生效。

| 模式 | 行为 |
|---|---|
| `disabled` | 不注册工具，聊天中完全不可见 |
| `readonly` | 仅允许观测：截图、控件树、窗口列表、读光标、等待、自检、CDP 列表 |
| `dry-run` | 只回报“将执行哪些动作”，不注入键鼠；用于验证计划 |
| `guide` | 只读取画面/控件并在对话中指导用户，不执行任何副作用动作 |
| `background` | 后台注入：用控件动作直接操作目标应用，不移动指针、不抢前台；坐标点击/输入会被拒绝 |
| `manual`（推荐） | 有副作用的操作需要先在对话输入 `/computer` 批准当前 Bot；观测工具默认可用（可再开启「观测也需要批准」） |
| `auto` | 模型可直接调用全部工具，无需逐会话批准；仍受急停热键与提示条保护 |

工具是否对某个 Bot 生效还受每 Bot 的 **工具开关** 控制（Bot 设置 → 工具 → 电脑操作）：

- `enabledTools` 未被保存过（新 Bot）时，启用电脑操作后默认启用 `computer_task`；
- 旧 Bot 保存过显式工具白名单时，白名单里只要有 `computer_task` 或任意旧的 `computer_*` 工具名，就视为开启电脑操作；保存设置时会自动归一化为 `computer_task`；
- 子代理内部可用哪些 `computer_*` 工具由全局 `toolMode`（`all` / `lite`）决定，不再逐个暴露给主模型勾选。

Bot 设置 → 基本的「自动弹出远程桌面」（`autoOpenRemoteDesktop`）开启后，该 Bot 调用 `computer_task` 时前端会在右侧工作区自动打开只读的「远程桌面」标签实时观看画面（不接管键鼠）。

## 子代理委派与执行详情

- **主模型输入输出**：主模型只看到 `computer_task`（参数 `goal` 写明应用/窗口、操作内容与成功判据；可选 `context` 携带从知识库/技能提炼的 3–8 条经验要点）。子代理没有跨委派记忆，也看不到主 Bot 的专属知识/技能，但自带只读的 `knowledge_search` / `web_search`，遇到不认识的应用可自己查用法。主系统提示词只保留电脑操作委派说明，原本的截图/控件操作纪律全部移到子代理提示词里；mspaint 的打开、选工具、设颜色/填充、拖拽、保存另有速查手册内置在子代理提示词中。
- **隔离执行**：每次 `computer_task` 调用都会新建独立的 `AgentRuntime` 与完整的 `computer_*` 工具集，使用专用系统提示词、主 Bot 的模型/备用模型配置以及子代理步数/工具调用下限（至少 12 步 / 24 次，Bot 配置更高时沿用）。视觉模式为 `frames` 时子代理沿用流式行命令（只暴露 `computer_batch` schema，逐行输出命令、最后一行 `done` 结束），提示词会说明流式动作语法与总结要求。
- **只回传结果**：子代理最终只把文本总结作为 `computer_task` 的 `content` 返回主模型，不携带图片；子代理中间的工具消息、截图、行命令输出都不会进入主 Bot 的 `messages` 历史，也不会影响主对话上下文长度。
- **执行步骤**：子代理内部的每次 `computer_*` 调用会记录为精简步骤 `{ name, state, summary, preview, errorCode }`，通过 `meta.computerSteps` 返回并写入 `turn.tools[].steps`（随会话持久化）。前端在工具卡片上提示「子代理执行 N 步」，并可在「执行详情」对话框查看步骤列表：工具名、状态、参数摘要、前几行结果预览与错误码。步骤记录上限 80 条，摘要与预览长度也会截断。
- **失败与中止**：单个动作被门禁拒绝（如 `manual` 未批准返回 `COMPUTER_APPROVAL_REQUIRED` 并提示 `/computer`）时，该步骤标为失败并带上错误码，但子代理仍可继续或总结后正常结束，主模型只看到子代理的最终总结；模型/运行异常返回失败，用户接管或本轮取消导致中止时返回 `COMPUTER_INTERRUPTED` / `COMPUTER_TASK_ABORTED`；全局禁用时直接返回 `COMPUTER_DISABLED`，不会请求模型。
- **用户本地行命令**：用户直接在对话框输入桌面行命令（如 `click 10 20`）仍由主 runtime 本地执行，不经过模型；这些内部 `computer_*` 工具在主 runtime 中对模型隐藏，只保留执行入口。

## 使用闭环

1. `computer_screenshot`：截取整个虚拟桌面（Windows 多屏；远端 Linux 为当前桌面），保存 JPEG（默认 `.jpg`，JPEG 质量 90；`path` 也可指定 `.png`。本机 Windows 默认存到工作区 `.hl/screenshots/`，目录内自动写入 `.gitignore`，只保留最近 30 张；远端 SSH 工作区改写本机状态目录 `%TEMP%\hl-computer\remote\<连接id>\screenshots`），**同时把图片作为多模态输入随工具结果发给模型**（超过 7MB 时不内联，提示用 `scale` 缩小）。返回 `virtual_offset` 与前台窗口。远端工作区不支持 `path` 参数，截图只落在本机状态目录。
2. 需要精确操作控件时用 `computer_snapshot`：Windows 读 UI Automation 控件树，远端 Linux 读 AT-SPI 控件树，每个元素带可重放 id；按名称找按钮 / 输入框优先它，而不是猜像素。
3. `computer_invoke` / `computer_set_value` / `computer_focus` 按控件 id 操作，不移动鼠标；坐标方式则用 `computer_click` / `computer_type` / `computer_keypress` / `computer_scroll` / `computer_drag` / `computer_move_mouse`。
4. 操作后重新截图或快照验证；`computer_wait` 支持等待窗口、元素 id、标题子串出现，优先条件等待而非固定 sleep。
5. 结束后调用 `computer_stop` 收起接管提示条（`hard: true` 才会急停并拒绝后续调用）。接管提示条超时（默认 30 分钟无人按停止键）写入的 `timeout` 急停标记，在下一次电脑操作时自动清除，不需要用户再输 `/computer`；用户按热键、点停止按钮或显式硬停止产生的急停仍然需要 `/computer` 恢复。

坐标约定：底层 `coordinate` 是**相对多屏虚拟屏原点的物理像素**（DPI 感知），`computer_screenshot` 返回的 `virtual_offset` 就是虚拟屏原点，裁剪 `region` 时原点会跟着偏移。发给模型的图片最长边超过 1600 时会被缩小，此时**模型按最近一张截图的图片像素给坐标**（`click` / `drag` / `move` / `scroll`），工具层自动换算到点击坐标空间（含缩放与 region 偏移），结果里也只回报图片像素坐标；`locate` / `cursor` / `click #N` 的返回位置同样按图片像素给出。没有最近截图时按虚拟屏像素处理。远端 Linux 单屏通常从 `(0, 0)` 开始，快照不返回元素坐标（模型应按截图坐标操作）。

截图在模型开启「支持图片输入」时直接可见；纯文本模型收到的是「图片未发送」的降级提示，仍可依赖 `computer_snapshot` 的控件树完成操作。

## 右侧远程桌面面板

右侧工作区面板的「远程桌面」标签用于**人工查看 Bot 正在操作的目标桌面，并在需要时亲自接管**。面板打开时先调用 `GET /api/computer/live` 自检（最近 60 秒内的结果会复用，点「重新检测」强制刷新；能力探测走轻量模式，跳过 AT-SPI 与前台窗口探测，WebSocket 重连直接复用已有缓存）；只有目标确实具备截图能力才建立 WebSocket 实时流（`/api/computer/live/ws`），不支持时只显示明确原因（例如本机不是 Windows、远端缺少 gnome-screenshot / Pillow、电脑操作被禁用），不会给出空白画面。

- 画面：通过 WebSocket 推送二进制帧（`HLF1` 头 + 负载），用 Canvas 渲染。默认「均衡」（scale 0.75 / 60fps / quality 72，960×600）；可切换「流畅」（0.5 / 30fps / 65）、「高清」（1 / 60fps / 80，原始分辨率）；进入全屏自动切到高清，退出恢复原画质。**视频流**：远端可用 H.264（`x264enc` + `h264parse`，GStreamer 内 `tune=zerolatency speed-preset=ultrafast`，constrained-baseline，单次缩放+编码）或 VP8（`vp8enc` 低延迟）时，前端通过 **WebCodecs `VideoDecoder`** 解码视频帧（H.264 优先，按 `VideoDecoder.isConfigSupported` 自动协商，失败/插件缺失回退 VP8 再到 JPEG）；H.264 随帧下发 avcC（`description`）与关键帧标记；码率由画质档位按像素数与 quality 换算（均衡约 1.5Mbps、高清约 3Mbps）。远端缺 H.264 插件时自动降级 VP8，再不行回落 JPEG，前端按每帧 `meta.mime` 自动切换渲染路径并显示当前编码（H.264 / VP8 / JPEG）。JPEG 模式下画面没有变化时不重发，只推送带最新光标位置的轻量元信息帧，远端目标帧率用令牌桶限速；视频模式由桌面损伤驱动（通常 24–60fps），不丢弃已编码帧以免破坏帧间预测。客户端解码跟不上时只保留最新帧，WS 发送端最多积压约两帧；光标元信息由输入线程立即回传，不依赖 33ms 轮询。坐标换算使用帧头里的实际宽高、缩放与虚拟屏原点。
- 常驻推流：本机 Windows 由常驻 `live.ps1` 进程（内联 C#）优先用 **DXGI Desktop Duplication**（GPU 帧，毫秒级）抓屏、`Parallel.For` 并行缩放与 BGRA→NV12 转换、**Media Foundation H.264** 编码（每帧 `COMMAND_DRAIN` 避免缓冲延迟，能力检测上报 `videoCodecs: ["h264"]`，前端用 WebCodecs 解码；编码器不可用或输出类型不受支持时回退 GDI 截屏 + JPEG），支持 60fps，并从 stdin 读取输入指令直接 SendInput，不再为每一帧 / 每个键鼠事件启动 PowerShell。远端 Linux 经 SSH 双工流运行常驻 `_live` helper：优先 Mutter ScreenCast + PipeWire + GStreamer 常驻录屏（在 GStreamer 内完成缩放到目标分辨率与 JPEG 编码，`_live` 直接转发帧字节，不再每帧 Pillow 解码重编码；`RecordMonitor` 兼容 GNOME 42 的 connector 字符串与 43+ 的索引形式，`cursor-mode=hidden` 由前端叠加光标；worker 启动探测到的首帧会放回队列，静止画面也不会空白）；不可用时回退 `gnome-screenshot` 逐帧截图 + Pillow（约 1–3fps）。输入走常驻输入服务；指针独立线程约 30fps 兜底刷新。
- 远端输入延迟：输入服务每条指令一个线程处理（accept 循环不存在队头阻塞），定位与按键合并为**一次往返**，相对移动一次写完小步事件，整串文本与组合键也都是一次往返；定位优先用 uinput 绝对指针设备（`EV_ABS` / `ABS_X` / `ABS_Y`），屏幕几何由采集侧异步下发给输入服务（不阻塞首帧），缺绝对定位设备时退回相对小步突发。输入服务带协议版本 ping（`INPUT_PROTOCOL`），版本一致直接复用，不再每次打开面板重建 uinput 设备（省去约 1.8 秒初始化），旧版本或卡死时自动重启；锁屏状态由后台线程刷新。高频 `move` 走**无锁快速路径**；SSH 连接关闭 TCP Nagle（`setNoDelay(true)`），小帧与小指令不再被延迟 ACK 卡成 ~50ms。按键路径：浏览器对可打印 ASCII 发物理 KeyDown/KeyUp（保留真实 Shift/CapsLock 状态与原生自动重复，单键只有一次往返）；修饰键按下后输入服务保留 10ms 间隔、按键保证至少 8ms 按下时长（避免极快点按/自动化丢键或丢修饰键）；自动重复用「松开再按下」模拟（GNOME Wayland/libinput 会忽略 uinput 的 value=2）。`loginctl` 会话发现改为一次批量查询所有会话属性（从 ~300ms 降到 ~60ms）。
- 接管：必须显式点击「接管桌面」；服务端会再次校验环境、模式、急停与锁屏状态（复用近期自检结果），并开启一个 15 分钟有效期的会话。输入经同一条 WebSocket 逐条校验并转发：鼠标按真实「按下 / 持续移动 / 抬起」、物理键 KeyDown/KeyUp（支持重复按键与组合键）、中键、像素累计滚轮、文本与多行粘贴；接管时隐藏系统鼠标指针，用本地指针环即时反馈，光标元信息从远端立即回传（实测指针反馈约 8–10ms）。多字符/非 ASCII 文本（粘贴、IME 组合）由 helper 走远端剪贴板粘贴：常驻焦点服务（`_focus` + AT-SPI）判断前台应用，终端用 `Ctrl+Shift+V`、普通应用用 `Ctrl+V`；点工具栏或切换画质后隐藏输入框自动重新聚焦，键盘不会“失灵”。本地输入框支持中文 IME 组合与 `Ctrl+V` 粘贴本机剪贴板文本；浏览器只带修饰键标志而不发 Shift keydown 的环境会补发合成修饰键。所有坐标按画面缩放与虚拟屏原点换算成目标桌面物理像素。前端只读或禁用按钮**不是**安全边界，服务端对每条输入重新校验模式、接管有效期与急停状态。
- 剪贴板自动同步（仅接管期间，文本 ≤ 64KB）：本机在面板接管中复制/剪切文本或 `Ctrl+V` 粘贴时，前端发 `{type:"clipboard", text}`，服务端校验接管会话与模式后写远端剪贴板（`xclip`）；远端桌面剪贴板变化由 `_live` 的 `clipboard_watch` 线程经焦点服务读取（0.45 秒轮询），变化随一条空画面元信息帧下发，宿主转成 `{type:"clipboard", text}` 文本消息，前端自动写入本机剪贴板（浏览器拒绝无手势写入时显示「远端剪贴板已更新」提示条，可点「同步到本机」）。自己写入/粘贴引起的回读会被抑制，不会循环覆盖。
- 本机自查看：在宿主本机用 Electron 窗口查看本机 Windows 桌面时，把输入注入回同一块屏幕会命中查看器自身，也无法点击被当前窗口遮住的区域，因此面板只做实时查看并提示直接操作当前桌面；从另一台设备通过浏览器访问，或接管远端 SSH Linux 桌面时功能完整可用。
- 远端 Linux 为了满足跨进程的按键 / 鼠标保持，helper 会启动一个常驻输入服务（`/tmp/hl-computer/input.sock` + `input.pid`），保持 uinput 设备打开；每次实时流启动会重建该服务以使用最新协议。工具动作与实时接管走同一套输入服务，因此两者的落点与时序一致。Windows 直接由系统维护按键状态。停止 / 急停时会释放该服务，避免按键卡住。
- 截图超时自愈（远端 Linux）：`gnome-screenshot` 41 是 GApplication，首次调用会常驻一个 `--gapplication-service` 实例，该实例一旦卡死（实测占 90%+ CPU），后续截图请求全部排队超时，表现为「第一次超时，后面全超时」。helper 的 `computer_screenshot` 与实时流采集在超时或「退出码 0 却没生成文件」时，会用 `pkill -x gnome-screenshot` 精确清理卡死实例（**不用 `-f`**，避免匹配到执行 pkill 的 shell 本身而自杀），再重试一次；仍失败才报错，恢复动作写入 `live.log`。这样 Bot 无需再手动 `pkill` 绕过。
- 远端诊断：输入服务与实时流的日志写在 `/tmp/hl-computer/input-server.log` 与 `/tmp/hl-computer/live.log`（包含 screencast 启动耗时、失败原因、回退记录、输入延迟采样）。实时流退出/异常断开会结束 `_screencast-worker`（通过 `HL_LIVE_PID` 检查父进程），下次启动也会清理孤儿 worker，避免遗留 PipeWire 流占用 CPU。`computer_doctor` 的自检结果里带 `pointer` 段：输入服务是否存活、光标起点是否已知、屏幕几何，以及最近几条日志；实时流每 50 条输入记一次延迟，便于核对「点了多久才响应」。
- 自动释放：面板关闭 / 切换 Bot 会释放接管；接管期间每分钟续期一次（续期同样复用能力自检缓存，不再触发远端 SSH 自检），急停或到期后输入立即被拒绝。只读模式下只能看画面，不能接管；已急停或远端锁屏时同样只能查看。
- 与 Bot 操作的关系：这是**用户直连目标桌面**的通道，不走电脑操作子代理的 `computer_*` 工具，也不要求 `/computer` 批准；Bot 与用户同时操作时以实际画面为准，建议接管前先让 Bot 暂停当前 Turn。面板支持全屏显示；`Esc` 在未接管时可退出全屏。

## 工具清单

主模型可见的电脑操作工具只有 `computer_task`（子代理委派入口）。下表是子代理内部使用的 `computer_*` 工具，共 26 个；`toolMode=lite` 时仅注册下表标 ★ 的常用工具（13 个）。

| 工具 | 作用 | 类型 | lite |
|---|---|---|---|
| `computer_screenshot` | 截取虚拟桌面（支持 `region` / `scale` / `expected_window` 围栏），内联图片并返回前台窗口；发给模型的图片最长边默认不超过 1600，结果给出实际图片尺寸，后续指针坐标按图片像素给出、工具层自动换算 | 只读 / 观测 | ★ |
| `computer_snapshot` | 读取指定或前台窗口的 UIA / AT-SPI 控件树（`max_depth` / `max_nodes` 限额；重复控件按 role/name/rect 合并并优先保留带 automationId 的实体节点，不可用标 `[disabled]`；过滤 `System.*` 文件列表属性格；支持 `only` / `offset` / `limit` 分页及 `brief` / `grep` 精简过滤，越界 offset 会明确提示且空结果不清空编号表） | 只读 / 观测 | ★ |
| `computer_batch` | 一次提交多条键鼠 / 控件动作（单次连接顺序执行，最多 12 条，可在末尾附带截图验证；frames 流式模式下是唯一暴露 schema 的工具） | 副作用 | ★ |
| `computer_locate_text` | 按文本定位目标坐标（优先控件树，其次本地 OCR，最后快模型视觉回退） | 只读 / 观测 | ★ |
| `computer_click_text` | 按文本定位并点击（链路同 `computer_locate_text`） | 副作用 | ★ |
| `computer_list_windows` | 列出可见顶层窗口（句柄、标题、进程、矩形、是否前台、是否最小化 `[已最小化]`） | 只读 / 观测 | |
| `computer_get_cursor_position` | 读取鼠标坐标（远端 Linux 为最近一次记录的坐标） | 只读 / 观测 | ★ |
| `computer_wait` | 固定等待或等待窗口 / 控件 / 标题出现 | 只读 | ★ |
| `computer_click` | 按坐标点击、右键或双击 | 副作用 | ★ |
| `computer_type` | 以 Unicode 方式输入任意文本（含中文），可顺带回车（远端 Linux 非 ASCII 文本走剪贴板） | 副作用 | ★ |
| `computer_keypress` | 发送组合键（如 `["ctrl","c"]`、`["alt","tab"]`） | 副作用 | ★ |
| `computer_hold` / `computer_release` | 按住/松开修饰键或鼠标键；`computer_stop` 与硬停止会统一释放 | 副作用 | |
| `computer_scroll` | 在坐标处滚动滚轮 | 副作用 | ★ |
| `computer_drag` | 从起点拖拽到终点，可按住修饰键 | 副作用 | |
| `computer_move_mouse` | 移动鼠标到坐标 | 副作用 | |
| `computer_invoke` | 触发控件默认动作（点按钮、打开链接） | 副作用 | |
| `computer_set_value` | 直接设置控件值（不碰剪贴板）；控件不支持 ValuePattern（如文件对话框的 `FileNameControlHost`）时自动点击控件中心后按焦点输入 | 副作用 | |
| `computer_focus` | 把键盘焦点移到控件 | 副作用 | |
| `computer_activate_window` | 将窗口切到前台（远端 Linux 取决于 AT-SPI 窗口动作） | 副作用 | |
| `computer_move_window` | 移动 / 缩放窗口到 `{x,y,w,h}`（远端 Linux Wayland 不支持） | 副作用 | |
| `computer_close_window` | 发送 `WM_CLOSE` / AT-SPI 关闭动作（应用可能提示保存） | 副作用 | |
| `computer_doctor` | 自检 PowerShell、UIA 或远端桌面会话 / AT-SPI / uinput、状态目录、急停、模式与前台窗口；急停后仍可调用 | 只读 / 观测 | |
| `computer_browser` | 经本机 CDP 端口只读列出 Chromium 标签页（设置里填 `cdpPort`；仅本机 Windows） | 只读 / 观测 | |
| `computer_set_mode` | 模型自行修改运行模式（仅当「允许模型自行修改运行模式」开启） | 副作用 | ★ |
| `computer_stop` | 关闭接管提示条；`hard=true` 写入急停标记 | 只读、不受门禁限制 | ★ |

控件 id 形如 `h=<hwnd>|r=<Role>|n=<Name>|i=<nth>|a=<autoId>`（短形式，脚本也接受 `hwnd=|role=|name=|nth=|auto=`）。每次动作都按当前控件树重新解析，界面变了就直接报错，**不会点到挪走后的旧位置**；`autoId` 优先级高于序号。`computer_invoke` 等默认要求目标窗口是前台（`require_foreground: false` 可关闭）。`computer_click` / `computer_type` / `computer_keypress` / `computer_invoke` / `computer_set_value` / `computer_focus` 在执行后追加「变化摘要」，对比操作前后的前台窗口标题与焦点控件（含文本/Value），看不出面板是否关闭或焦点落在哪时直接看摘要；后端未返回前后状态时会明确标注未检测到。焦点文本超过 120 字符时摘要只给首尾片段、追加/删除片段或字符数，不再整篇回传，避免长文档操作时上下文暴涨。`type #N 文本` 解析为 `computer_set_value`，遇到不支持 ValuePattern 的控件会自动回退成「点击控件中心 + 按当前焦点输入」，并在结果里标注回退方式。

### 远端 Linux 桌面（SSH 工作区）

当 Bot 工作区设为「远端 · SSH」时，运行时会自动为该 Bot 选择远端 Linux 后端（不会误操作宿主桌面）：

- helper 以单文件 Python 上传到远端 `/tmp/hl-computer/hl-computer.py`，每次动作经 SSH exec 调用、不常驻；`/tmp` 被清理后会自动重新上传一次。
- 远端隐藏状态目录为 `/tmp/hl-computer`：`stop.flag`（急停）、`guard.pid` / `guard.json`（提示条）、`cursor.json`（最近鼠标坐标，软件模拟的指针从 0,0 记忆位置）、`shots/`（临时截图，拉回宿主后立即删除）。宿主侧截图缓存位于状态目录 `remote/<connectionId>/screenshots`。
- 远端需要已登录的活动图形会话（GNOME Wayland / X11，通过 `loginctl` 发现），以及：`gnome-screenshot`、`python3` + Pillow（PIL）、`xclip`（非 ASCII 文本输入）、`pyatspi`（控件树 / 控件操作，需开启桌面辅助功能）、可写的 `/dev/uinput`（键鼠注入；通常需要 root SSH 或在远端配置 udev 规则）。helper 以 root 运行时会用 `runuser` 切到桌面会话用户执行截图、AT-SPI 与提示条。
- 远端桌面锁屏时，`computer_screenshot`、键鼠输入与窗口动作会被拒绝并提示先在远端解锁；`computer_doctor` 会报告锁屏状态。
- Wayland 桌面没有通用全局停止热键：请点远端提示条上的「停止」按钮，或调用 `computer_stop`；提示条超时同样会急停。
- `computer_move_window` 在远端不支持；`computer_snapshot` 不返回绝对坐标；`computer_browser` 不能从宿主直连远端 loopback CDP（需在远端查看或改用 `browser_*` / `bash`）。
- 远端提示条是本机桌面会话里的 tkinter 置顶小窗；无交互桌面会话时可能无法显示，但门禁与急停标记仍然生效。

## 接管提示条、急停与 /computer

- **提示条**：默认**不显示**，避免遮挡画面或出现在截图里；守护进程仍注册停止热键、维护超时与急停标记。需要可见提示时开启 `showTakeoverBanner`，Windows 的 WPF 提示条会排除截图捕获（`WDA_EXCLUDEFROMCAPTURE`），文案与热键可改；远端 Linux 上是远端桌面会话内的 tkinter 进程。
- **停止热键**：默认 `Ctrl+Alt+Esc`（可在设置中改，如 `ctrl+alt+q`；仅本机 Windows 生效）。点提示条上的「停止」按钮在两端都生效。
- **超时急停**：提示条到 `takeoverMinutes`（默认 30 分钟，0 表示不自动收起）自动关闭并急停。
- **急停标记**：热键 / 按钮 / 超时 / 硬停止都会写入 `stop.flag`（本机 Windows 在 `%TEMP%\hl-computer`，远端 Linux 在远端 `/tmp/hl-computer`），之后除 `computer_doctor`、`computer_stop` 外的调用一律返回 `COMPUTER_STOPPED`，错误文案区分原因。
- **`/computer` 命令**（按 Bot 粒度，输入即发，不进入对话 Turn）：
  - 手动批准模式下第一次输入：批准当前 Bot（并清除遗留急停），后续轮次持续有效；
  - 再次输入：撤销批准；
  - 急停后且仍已批准时输入：**恢复**（清除急停标记，保留批准），不必先撤销再批准。
  - 设置页也可直接点「清除急停」；批准状态仅存内存，重启 host 后需重新 `/computer`。
- **`approveObserve`**：开启后，`manual` 模式下截图 / 控件树 / 窗口列表 / 读光标也需要先批准（适合「看一眼屏幕本身也敏感」的场景）。

## 设置项（全局设置 → 电脑操作）

| 字段 | 默认 | 说明 |
|---|---|---|
| `mode` | `disabled` | `disabled` / `readonly` / `manual` / `auto` |
| `aiCanChangeMode` | `false` | 是否允许模型用 `computer_set_mode` 改模式（禁用模式下始终拒绝） |
| `toolMode` | `all` | `all`（26 个）或 `lite`（13 个常用） |
| `defaultScale` | `1` | 截图默认缩放 0.1–1 |
| `typingIntervalMs` | `0` | 逐字输入间隔 0–500ms（仍会乘以 `inputSpeed` 倍数） |
| `inputSpeed` | `2` | 本机键鼠拟人化速度倍数（0.5–5，支持 1.1 / 1.2 这类小数）；1 = 常速拟人节奏，越大越快，默认 2 倍速 |
| `showTakeoverBanner` | `false` | 是否显示蓝色接管提示条；默认隐藏，不遮挡画面也不进入截图，停止热键/超时急停仍然有效 |
| `scrollUnits` | `1` | 每次滚动的滚轮格数（1–20） |
| `stopHotkey` | `ctrl+alt+esc` | 提示条停止热键（1–40 字符；仅 Windows 生效） |
| `takeoverMinutes` | `30` | 提示条自动收起并急停的分钟数；0 = 不自动收起 |
| `takeoverMessage` | `HL Agents 正在操控你的电脑` | 提示条标题（≤120 字） |
| `approveObserve` | `false` | 手动批准模式下观测工具也要批准 |
| `cdpPort` | `0` | Chromium 调试端口，供 `computer_browser` 使用；0 = 关闭（仅本机 Windows） |

设置保存在 `~/.hl/web/settings.json` 的 `computer` 字段；旧配置缺少该字段时按默认值处理。`PATCH /api/settings` 的 `computer` 采用部分更新，未知字段或非法类型 / 范围返回 `422 INVALID_INPUT`。

## 安全模型

1. **默认禁用**：不启用就不会出现在任何模型的工具列表里。
2. **模式门禁**：`disabled` 全拒；`readonly` 仅观测；`manual` 要求当前 Bot 已批准（`/computer`）；`auto` 自由调用。
3. **急停优先**：`stop.flag` 存在时除自检与停止外全部拒绝；新批准会清标记。
4. **不会点到旧位置**：控件 locator 每次重新解析；`computer_screenshot` 的 `expected_window` 校验前台窗口未变化。
5. **路径边界**：本机截图只写入工作区（或状态目录兜底）并做路径越界检查、拒绝符号链接目标；远端截图只落在宿主状态目录。
6. **观测可选审批**：`approveObserve` 把批准要求扩展到观测工具。
7. **目标隔离**：本机 Bot 只操作宿主 Windows 桌面；只有工作区绑定远端 SSH 连接的 Bot 才经该连接操作远端 Linux 桌面，连接缺失或凭证失效会明确报错而不是回退到宿主桌面。
8. **提示条是本地进程**：Windows 提示条不依赖宿主 UI；热键通过 `RegisterHotKey` 注册，按钮与热键在独立进程中处理。远端提示条由远端桌面会话内的独立 Python 进程负责。

## 与内置浏览器（browser_*）的边界

- `browser_*` 工具操作的是本项目共享浏览器（桌面端可见标签页 / 无头 Playwright 运行时），适合网页抓取、自动化与登录表单；
- `computer_*` 工具操作的是**目标电脑的真实桌面**：任意桌面应用窗口、系统对话框、Electron/游戏/自绘界面。能用 `browser_*`、HTTP API、文件或命令完成的任务优先用它们（系统提示词也这样引导模型）。
- `computer_browser` 只是可选的只读 CDP 列表（连接本机开启 `--remote-debugging-port` 的 Chrome/Edge），不驱动浏览器，也不支持远端 loopback。

## API

都需要正常认证（cookie）。`botId` 缺省为 `main`；目标后端按该 Bot 的工作区环境选择（远端 SSH 工作区 → 对应连接的远端 Linux 桌面）。

| 方法与路径 | 说明 |
|---|---|
| `GET /api/computer/status?botId=` | 当前模式、目标平台与连接、该 Bot 是否已批准、急停与提示条状态、远端桌面锁屏状态 `sessionLocked` |
| `POST /api/computer/command` `{ botId }` | `/computer`：批准 / 撤销 / 恢复，返回 `{ approved, resumed, message }` |
| `POST /api/computer/clear-stop` `{ botId }` | 清除急停标记，返回最新状态 |
| `POST /api/computer/doctor?botId=`（也支持 `GET`） | 环境自检：本机 Windows 的 PowerShell / UI Automation，或该 Bot 远端 Linux 桌面的会话 / AT-SPI / uinput / 工具可用性 |
| `GET /api/computer/live?botId=&refresh=1` | 右侧远程桌面连接前能力检测，返回 `supported / canView / canInput / reason`、`videoCodecs`（可用视频编码）等；默认复用 60 秒内自检缓存（轻量探测，跳过 AT-SPI 与前台窗口），`refresh=1` 强制重新探测；WS 重连可直接复用缓存 |
| `WS /api/computer/live/ws?botId=&scale=&fps=&quality=&codec=` | 右侧远程桌面实时流：同源 cookie + origin 认证；`codec=jpeg|h264|vp8`（缺省 jpeg）；服务器推送 `HLF1` 二进制帧（JPEG 或 H.264/VP8 视频帧，元信息含 `mime/codec/keyframe/description`），客户端发送 `{type:"config"}`、`{type:"input", event}`、`{type:"clipboard", text}`；远端剪贴板变化以下行文本消息 `{type:"clipboard", text}` 推回 |
| `GET /api/computer/frame?botId=&scale=` | 拉取一帧实时画面（二进制 JPEG，兼容/回退接口），宽高 / 缩放 / 虚拟屏原点放在响应头里 |
| `POST /api/computer/takeover` `{ botId, active }` | 开启或释放用户接管会话（15 分钟有效期），服务端强制校验环境、模式与急停；能力校验复用短缓存 |
| `POST /api/computer/input` `{ botId, event }` | HTTP 兼容输入通道；必须先开启接管会话，非法事件返回 422 |

## 实现位置

- `packages/harness/src/computer/tools.ts`：26 个 `computer_*` 工具定义、模式 / 批准 / 急停门禁、`probeComputer`、工具摘要。
- `packages/harness/src/computer/subagent.ts`：`computer_task` 委派工具与电脑操作子代理（独立 runtime / 工具集 / 系统提示词，只返回最终文本与精简步骤）。
- `packages/harness/src/computer/backend.ts`：本机 Windows 后端（PowerShell 调用、常驻 `live.ps1` 推流入口、提示条进程与停止、状态目录脚本缓存 UTF-8 BOM）。
- `packages/harness/src/computer/live-script.ts`：内联 `live.ps1`（常驻 C# 采集线程 + 输入主循环：GDI 截屏、画面变化检测、JPEG 编码、SendInput 键鼠 / Unicode）。
- `packages/harness/src/computer/live-stream.ts`：二进制帧解码 / 编码、输入事件到行协议映射（含滚轮像素累计）、子进程与 SSH 双工流包装。
- `packages/harness/src/computer/remote-linux.ts`：远端 Linux 后端（复用 SSH 连接执行 helper、SFTP 上传、截图拉回本机缓存、实时流 SSH 双工通道、急停 / 提示条 / 自检映射）。
- `packages/harness/src/computer/linux-helper.py`：远端 Python helper 源码（会话发现、gnome-screenshot、uinput 相对 / 绝对指针与键盘、`_inputserver` 常驻输入服务、`_live` 常驻实时流、AT-SPI、tkinter 提示条、急停状态）。**这是唯一需要手工编辑的入口**，可用 Python 工具链查看与格式化。
- `packages/harness/src/computer/linux-helper.ts`：由 `pnpm helper:sync` 从上面的 `.py` 生成的 TS 包装（多行模板字面量，便于阅读）。**不要手工编辑**，改完 `.py` 重新生成即可；`tests/unit/computer-remote-input.test.ts` 会校验两者一致。
- `packages/harness/src/computer/state.ts`：本机急停标记、提示条 pid / 锁、锁定与清理。
- `packages/harness/src/computer/live.ts`：远程桌面按需抓帧与 HTTP 输入事件到 `input.ps1` 协议的映射。
- `packages/harness/src/computer/local-ocr.ts`：本地 OCR 定位（RapidOCR / PP-OCRv4 ONNX 常驻 Python 子进程，逐行 JSON 协议，空闲 2 分钟退出、缺失时冷却回退）。
- `packages/harness/src/computer/scripts.ts`：内联的 `capture.ps1` / `input.ps1` / `observe.ps1` / `guard.ps1`（内联成字符串，桌面端 esbuild 打包与 Web 端直接运行都不需要额外资源文件）；其中 `CUI` 为 Windows 拟人化键鼠注入（内联进 `input.ps1` 与 `worker.ps1` 一起编译）。
- `packages/host/src/manager/computer-api.ts`：`/computer` 命令、状态、自检、能力探测短缓存、实时流会话与接管 / 输入门禁、`computer_set_mode` 持久化（按 Bot 工作区选本机或远端后端）。
- `packages/host/src/server.ts`：`/api/computer/live/ws` WebSocket 鉴权、二进制帧推送与输入转发、断线关闭流。
- `packages/host/src/manager/runtime.ts`：运行时注入电脑操作工具、系统提示词与远端后端。
- `packages/client/src/ui/global-settings/computer-section.tsx`：设置卡。
- `packages/client/src/ui/remote-desktop-panel.tsx`：右侧工作区「远程桌面」面板（能力检测、WebSocket + Canvas 实时渲染、WebCodecs 视频解码、全屏、画质切换、接管与键鼠 / 滚轮 / IME / 粘贴 / 剪贴板同步）。

本机运行期临时文件默认在 `%TEMP%\hl-computer`（可用 `HL_COMPUTER_STATE_DIR` 覆盖，测试隔离用）：`stop.flag`、`guard.pid`、`guard.json`、`guard.lock`、`scripts/*.ps1`；远端 SSH 工作区的本机缓存目录为 `%TEMP%\hl-computer\remote\<connectionId>`。提示条进程在停止后由 `stopGuard` 终止，不常驻。

## 测试与验证

- `tests/unit/computer-tools.test.ts`：门禁、急停、提示条参数、各工具参数与返回值、截图内联与 `expected_window`、lite 分档、平台不支持（使用假后端，不依赖桌面）；含本地 OCR 定位匹配 / 坐标换算 / 回退快模型用例。
- `tests/unit/computer-settings.test.ts`：设置归一化、范围夹紧、旧配置兼容与持久化。
- `tests/unit/host-computer-api.test.ts`：设置 PATCH 校验、`/api/computer/*` 接口、Bot 可选工具与 `/computer` 批准 / 恢复 / 撤销、WebSocket 实时流（首帧、未接管拒绝输入、非法输入校验）。
- `tests/unit/computer-remote-input.test.ts`：远端输入服务的契约与行为用例（相对移动事件流精确且无 sleep、定位与按键一次往返、输入服务并发、锁屏刷新移出输入线程、采集占空比降载、helper 源码与生成物同步）。
- `tests/unit/computer-remote-linux.test.ts`：远端 Linux 后端的 helper 上传 / 丢失重传、截图拉回与内联、键鼠 / 控件树 / 提示条协议、急停恢复、自检字段与连接缺失报错。
- `tests/unit/computer-live.test.ts`：实时抓帧的二进制返回与临时文件清理、输入事件协议映射与非法参数校验、拆包 / 重同步帧解码、流命令映射（物理键 / 滚轮累计 / 多行文本）与远端 SSH 实时流收发。
- `tests/e2e/computer-runtime.test.ts`：禁用不注入工具；启用后工具与提示词注入；未批准调用被拒并提示 `/computer`；lite 生效。

本地验证命令：`pnpm check`、`pnpm check:web`，以及 `node --import ./scripts/workspace-ts-loader.mjs --test tests/unit/computer-*.test.ts tests/unit/host-computer-api.test.ts tests/e2e/computer-runtime.test.ts`。

启用后可在对话里让 Bot 调用 `computer_doctor`，或到「全局设置 → 电脑操作」点「检测环境」，应显示 PowerShell 版本、`UI Automation：可用`、状态目录可写与当前前台窗口；远端工作区 Bot 的检测接口（`/api/computer/doctor?botId=` 或 `computer_doctor`）会显示远端系统、桌面会话与锁屏状态、`AT-SPI：可用`、`uinput：可用`与远端前台窗口。手动冒烟时不要直接验证点击类工具，可用 `computer_list_windows`、`computer_get_cursor_position`、`computer_screenshot` 与 `computer_snapshot`。

## 已知限制

- 本机后端按平台选择：Windows 走 PowerShell/GDI/SendInput/UIA；macOS v1 走 `screencapture` + CoreGraphics JXA（截图、键鼠、窗口列表与基础自检，控件树仅列窗口，不支持实时流）；Linux 本机复用远端 Python helper 的 X11 路径（Wayland Portal 仍属实验性，未接实时流）。远端 Linux 桌面仍需 SSH 远端工作区。
- macOS v1 需要屏幕录制与辅助功能权限；`computer_snapshot` 的控件树尚未完整实现，复杂界面退回截图坐标。本机实时桌面流目前仅 Windows 与 SSH 远端 Linux 支持。
- 远端 Linux 后端依赖已登录的 GNOME Wayland / X11 桌面与上述外部工具（`gnome-screenshot`、Pillow、`xclip`、`pyatspi`、可写 `/dev/uinput`）；无图形会话、锁屏或缺少依赖时会返回明确错误。
- 远端 Wayland 不支持全局停止热键与 `computer_move_window`；窗口激活 / 关闭依赖 AT-SPI 动作；`computer_snapshot` 不返回绝对坐标；`computer_browser` 仅支持本机 Windows loopback CDP。
- 远端键盘与控件动作同样走常驻输入服务：定位与按键一次往返完成，相对移动一次写完小步事件；多屏 / 非整数缩放布局下坐标可能与像素略有偏差，操作后请截图核对。
- 远端采集后端（Linux）：优先使用 **Mutter ScreenCast + PipeWire + GStreamer** 常驻录屏——由合成器持续推帧（GNOME 自带录屏的同一接口，无授权弹窗、能抓 Wayland 原生窗口），在 GStreamer 侧直接编码 JPEG，实测可达约 30–60fps，每帧不再启动进程。该后端以桌面用户身份经 `runuser` 常驻运行（`_screencast-worker`），帧以 `[uint32 长度][JPEG]` 经管道回传 `_live`；需 `python3-gi` 与 GStreamer 的 `pipewiresrc`/`jpegenc`/`videoconvert`。不可用（缺插件、非 GNOME、起流失败）时自动回退到逐帧 `gnome-screenshot`（仍保留占空比降载、降优先级与卡死自愈）。静止画面不重发、光标由独立元数据帧刷新，所以观察侧仍很省带宽。后端选择写入 `live.log`，`computer_doctor` 的 `tools.screencast` 反映静态能力。
- 右侧远程桌面的传输层仍是 WebSocket 二进制帧（不是 ICE/DTLS 的真正 WebRTC），但远端 Linux 支持时使用 **WebCodecs 视频编码**（H.264 优先、VP8 兜底、JPEG 最终回退），已具备商用远程桌面级别的压缩与动态范围：在 1280×800 虚拟机上实测 H.264「均衡」约 42fps、约 0.9Mbps，「高清」约 40fps、约 1.6Mbps（同样动画下 JPEG 需约 11–20Mbps），首帧约 0.6–0.8 秒；H.264 需要远端安装 GStreamer 插件（`gstreamer1.0-plugins-ugly` 提供 `x264enc`，`gstreamer1.0-plugins-bad` 提供 `h264parse`；缺失时自动使用 `vp8enc`，再缺失回退 JPEG/`gnome-screenshot` 约 1–3fps）。本机 Windows 仍是 JPEG/`live.ps1`，约 15fps 左右。视频模式由桌面损伤驱动，不严格按预设 fps 丢帧（丢编码帧会破坏预测），带宽由目标码率约束；接管时面板会画一个本地指针环，位置不依赖远端帧。默认画质为「均衡」，全屏自动切「高清」；适合桌面操作与观察 Bot，不适合高速游戏或视频剪辑。本机 Windows 桌面从本机窗口查看时无法在面板内接管（自回声），请从另一台设备访问或改用远端 Linux 桌面；复杂 IME 组合使用面板隐藏输入框提交，或在对话里用 `computer_type`。
- 远程桌面接管会话只保存在当前 host 进程内存中（15 分钟），重启 host 后需要重新点「接管桌面」。
- 剪贴板同步仅覆盖文本（≤ 64KB）且只在接管期间生效；图片/文件剪贴板不支持，远端没有 `xclip` 或焦点服务不可用时不显示/不读取远端剪贴板。
- 控件树只覆盖暴露 UI Automation / AT-SPI 的应用；自绘界面请退回截图 + 坐标。
- `computer_stop` 的热键 / 提示条按钮依赖 Windows 桌面会话，无交互桌面的服务环境可能无法显示提示条（动作本身仍受门禁与急停标记约束）；远端同理依赖桌面会话。
- 未吸收 `computer-user` 的 `output_guard`（把伪工具调用文本打回）：本项目走标准 tool calling，未配置该过滤。

## 视觉输入模式与流式动作（仅文字，无语音）

- 工具层与后端之间新增平台无关的动作抽象（`ComputerAction` / `executeComputerAction`）：`tools.ts` 的调用不再绑定 `runPs` 脚本名。Windows 本机与远端 SSH Linux 通过兼容层保持原行为；未来 macOS / Linux 本机后端实现 `execute` 即可接入，不需要再改工具层。
- 视觉输入模式由 `resolveComputerVisualMode()` 按模型决定：优先 `video-stream`（连续视频流进模型），模型不支持时回退 `frames`（离散截图）。DeepSeek Flash 目前走 `frames`；`text-only` 模型只能依赖控件树。连续视频流目前是协议位与提示词分支，尚未接入 Realtime 供应商，接入后在此处打开。
- `frames` 模式启用流式动作：模型用纯文本逐行输出命令，`AgentRuntime` 在每行结束时立即执行，不必等整段回复生成完。语法：`click x y`、`right_click x y`、`double_click x y`、`move x y`、`type 文本`、`press ctrl+c`、`scroll x y down 3`、`screenshot`、`snapshot`、`wait 1000`、`done`。每条命令都走正常工具门禁与审批；结果在批次结束后作为观察消息回给模型。
- 流式动作与既有 `computer_*` tool calling 可并存；提示词会明确当前模式。先 `screenshot` 看画面，再输出动作，并在动作后用 `screenshot` 验证。
- 本阶段不做语音输入，也不把连续视频流送进 DeepSeek Flash；动态视觉反应仍受离散截图频率限制，不等同于官方 Skydive 的实时视频代理。`video-stream` 分支保留给后续接入支持实时视频的供应商。

- `snapshot --brief` 只输出 `#N 名称` 两列（去掉坐标、标记与 locator，并按 name+rect 合并跨角色的同名重复项），`snapshot --grep 关键词` 按 name/role/id/value 大小写不敏感过滤；两者可与 `--only` / `--offset` / `--limit` 组合。文件对话框 Details 视图里 `System.ItemNameDisplay` 等属性格会被过滤掉；`offset` 超过总数时只提示「offset 超出范围」而不颠倒起止；某次筛选 0 匹配时保留上一张有效编号表，避免同批后面的 `#N` 全部失效。

- 截图发给模型前会先自检实际图片尺寸：最长边超过 1600 时先自动按比例重拍（如 2560x1600 → 1600x1000）。工具层记住这张截图的图片尺寸与点击坐标空间的关系，后续 `click` / `drag` / `move` / `scroll` 直接按图片像素给坐标即可，自动换算；`locate` / `cursor` / `click #N` 的返回位置也统一成图片像素，避免模型在不同坐标系之间来回换算。坐标基准只在当前轮内有效。

- 远端 Linux 截图快路径：helper 在首次 `computer_screenshot` 时启动常驻 `_agent-capture`（Mutter ScreenCast + PipeWire，JPEG，12fps），把最新帧缓存到 `/tmp/hl-computer/shots/agent-latest.jpg`；后续截图直接读缓存并做 region/scale 处理，不再每次启动 `gnome-screenshot`。缓存失效、采集器未启动或 screencast 不可用时自动回退原路径。进程由 `/tmp/hl-computer/agent-capture.pid` 管理。
- 本地命令 fast path：当全局电脑操作启用且视觉模式为 `frames` 时，用户在对话里直接输入一条行命令（如 `screenshot`、`click 412 88`、`press ctrl+c`），`AgentRuntime` 会在本地执行对应工具，不请求模型；模型输出的逐行命令同样在行结束时立即执行。

- 帧变化门控（对齐 OpenSky）：同一 Bot、同一截图路径/取景参数下，若图片字节哈希与上一次相同，`computer_screenshot` 不再重复附加图片，只返回“画面未变化”与 `meta.unchanged=true`，减少每轮发给模型的 token。
- OpenSky 风格元素动词：行命令支持 `press #N`、`type #N 文本`、`focus #N`（`#N` 对应 `computer_snapshot` 的元素序号），以及 `drag x1 y1 x2 y2`；每轮最多立即执行 8 条流式动作，超出直接报 `TOOL_BUDGET`。

- OpenSky 风格的安全与打断：新增 `dry-run` / `guide` 模式；`hold KEY` / `release KEY` / `hold mouse left` 行命令会调用按住/松开工具，停止时统一释放，避免卡键；`AgentRuntime` 增加用户接管回调与 generation 计数，用户接管时在途流式动作被丢弃，旧轮结果不再写回。

- 动作级危险门（对齐 OpenSky）：除工具级模式门外，`define` 包装器对每条动作的参数做确定性检测——支付/密码/凭证为 `critical`，发送/提交/删除为 `sensitive`，`ctrl+enter` 视为提交。危险文本匹配只看 `text` / `value` / `target` 等自然语言字段，`keys` / `key` 里的物理按键名（如 `delete`、`ctrl+a`）不参与文本匹配，仅 `ctrl/control/cmd/command + enter/return` 作为提交快捷键单独判定。自动 / 后台模式下危险上下文不拦截，由模型自行安排动作；手动批准模式下未批准时返回 `COMPUTER_DANGER_APPROVAL_REQUIRED` 与批准键，输入 `/computer` 批准当前 Bot 后重试；宿主也可通过 `isDangerApproved` 回调做逐动作审批。同一动作被拒绝两次后返回 `COMPUTER_DANGER_BLOCKED`，不再重试；硬停止清空计数。`computer_snapshot` 筛选结果为空时保留上一次编号表并只输出无匹配提示，不再追加「显示第 0-0 个」的分页行。
- 归一化坐标与严格校验：行命令支持 `@` 前缀表示 0..1000 归一化坐标（如 `click @500 300`），工具层按最近一次 `computer_screenshot` 的画面尺寸换算成像素；未截图时拒绝执行。行命令的参数个数、数值范围、方向枚举与按键白名单都严格校验，非法行直接忽略。
- 边说边执行：开启流式动作时 `AgentRuntime` 让动作在后台串行执行，模型文本事件继续实时输出；工具调用/结果按顺序补发到事件流，用户接管或 generation 变化会丢弃旧轮结果。

- 三平台接管监听全部接入：Windows 用低层键盘/鼠标 hook（已修正 PowerShell here-string 终止符与 `UIntPtr.ToUInt64()` 标记比较，实机验证拟人化注入事件带标记被忽略、真实无标记者触发接管）；macOS 用 listen-only CGEventTap；Linux 本机与 SSH 远端直接读 `/dev/input/event*` 原始 evdev 事件，每 100ms 重扫设备（适配临时 uinput 设备）。Agent 注入事件按设备名（`hl-computer*`）或 `EVENT_TAG` 识别并忽略；真实用户输入在 Agent 忙时按键/点击/滚轮或 250ms 内三次移动即打断，Esc 两次硬停。远端监听脚本经 SSH 流式通道运行，停止接管时关闭。

## 后续计划

1. Windows 本机 / 远端 Linux：完成动作抽象迁移，保持现有能力与安全语义不变（本阶段已完成）。
2. macOS / Linux 本机后端：macOS 用 `screencapture` + CGEvent + AXUIElement 先行，Linux 复用现有 helper 的 X11 路径；Wayland Portal 标实验性。
3. 安全增强：危险上下文动作级拦截与显式批准、用户夺回控制权即中断（本阶段已完成）。
4. 实时视觉：当模型供应商提供连续视频 token 流时，接通 `video-stream` 模式，替换离散截图闭环。

## 端到端实测（远端 Linux + DeepSeek Flash，2026-12-16）

- 任务：截图 → `press ctrl+alt+t` 打开终端 → 截图 → `press alt+f4` 关闭 → 截图 → `done`。远端 Ubuntu 22.04 / Wayland，走真实 SSH + helper。
- 优化前：11.6 秒，5 步；模型仍用 JSON tool_call，提示词里的行命令没有生效；每个工具都远程查急停、拉提示条。
- 优化后区间：3.4 秒（模型一次输出全部 6 行）～13 秒（模型每次只输出一行，8 次模型往返）。工具执行约 0.6–1.6 秒/次（截图最慢），模型 TTFT 约 0.2–0.5 秒。
- 结论：瓶颈是**模型往返次数**，不是截图或输入本身。已做的优化：行命令模式下 tool schema 对模型隐藏、planner 循环带观察结果继续、尾行无换行也能执行、急停/提示条检查改为共享 Promise（并发动作只走一次 SSH 往返）、远端 helper 创建后端时预热、提示词鼓励一次输出完整命令序列。
- 仍无法消除：DeepSeek Flash 没有连续视频 token 流，且每次回复都有 TTFT；动态视觉反应仍达不到官方 Skydive 的实时水平。
## 端到端优化补充（2026-12-16）

- `computer_batch`：一次 tool_call 提交最多 12 条行命令，逐条走同一门禁与危险检测，只回最后一帧图片，避免每步一次模型往返。行命令模式下除它以外的 `computer_*` 工具不进入模型 schema，提示词要求优先用它批量提交。
- 截图并行：无 `expected_window` 时前台窗口查询与抓屏并行发起；有围栏时仍先确认再抓屏，并复用已查到的前台结果，省掉一次远端往返。
- Linux 接管监听用 inotify 监听 `/dev/input` 目录，新 uinput 设备一创建就注册（轮询降为 1 秒兜底），实测非 Agent 设备事件 `tagged:false`、Agent uinput 事件 `tagged:true`，与仲裁器语义一致。
- XI2 实测结论：Wayland 下 XTEST 事件出现在 Xwayland 的虚拟 XTEST 设备上，而物理键鼠与 Agent 的 uinput 注入都显示为 `xwayland-pointer`，XI2 无法区分后者，接入会把 Agent 自己注入误判为用户。因此真实用户接管仍以 evdev 原始事件为唯一来源；XTEST 看不到不是缺陷——它不是真实用户输入。
### computer_batch 实测（同任务复测）

- 模型 2 次调用（第 1 次 1.4 秒纯 tool_call、第 2 次 2.4 秒总结），1 次 `computer_batch` 调用完成全部 6 条命令，批量调用本身 3.6 秒，端到端 7.4 秒。
- 与逐行模式对比：批量时每条动作 0.4–0.7 秒（截图约 0.63 秒，截图并行化后比之前的约 1.0 秒下降），不再出现每条命令一次模型往返；剩余耗时主要在批量调用内部串行执行 5 步。
### 截图内联回传与一次 SSH 批量执行（2026-12-16）

- 远端 helper 的 `capture_action` 支持 `inlineBase64`：把 screencast 缓存帧（`agent-latest.jpg`）编码后直接随 JSON 结果回传，宿主不再走 SFTP `readFile` + `unlink` 两次往返。真机实测 helper 内截图稳定态 63–83ms（首帧 worker 启动 747ms）。
- Python helper 新增 `batch` 子命令：`{"ok":true,"batch":true,"results":[...]}`，一次 exec 顺序执行多条动作。远端 SSH 后端实现 `executeBatch`，`computer_batch` 检测到后一次下发全部动作，图片用内联 base64 直接构造视觉输入。
- 同任务（截图→ctrl+alt+t→截图→alt+f4→截图→done）端到端实测：批量前 7.4s，批量后 **2.83s**（模型 2 次调用 751ms+388ms，`computer_batch` 单次连接 1.69s）。
- 关于“为什么不直接截视频流帧”：helper 早已复用 screencast 最新帧，之前的 ~0.5s 不是抓屏而是 SFTP 回传；现已消除。连续视频 token 流进模型仍需支持 Realtime 的供应商，DeepSeek Flash 做不到。

## 速度优化补充（2026-12-17）

- Windows 常驻 PowerShell worker（`worker.ps1`）：程序集与 Win32 桥接只初始化一次，键鼠、截图、窗口、UIA `snapshot` / 控件 `invoke/set_value/focus` / 条件 `wait` 全部走同一进程；空闲 5 分钟自动退出，硬停止/超时/取消可打断。输入到观测之间保留 150ms 让界面刷新。
- 截图快路径：单屏缩放用一次 `StretchBlt` 直接生成目标尺寸（不再先抓全尺寸再缩），默认输出 JPEG 90（1280×800 约 40–200ms、~0.2MB），大幅减少编码与上传量；`maxEdge=1280` 在抓屏前生效，不再二次重拍。
- 快慢模型分离：全局设置新增 `fastModel`（模型池条目，空则复用当前模型并关闭思考/`reasoningEffort: off`；本机未装本地模型时可复用网关 deepseek-flash，或接入 Ollama/Claude Haiku 等）。用于会话检查点写入，以及 `computer_locate_text` / `computer_click_text`（行命令 `locate 文本` / `click_text 文本`）。
- `click_text` / `locate_text` 先查前台窗口 UIA 元素表（名称唯一匹配时直接取 rect 中心，精确且约 0.4s）；无匹配再用快模型看截图，快模型返回 0..1000 归一化坐标（比直接报像素坐标误差小很多），换算回点击坐标空间。
- 用户可直接在对话输入单行或多行（2..12 行，可带结尾 `done`）合法电脑行命令，本地合并为 `computer_batch` 立即执行，不调用模型。

## 键鼠拟人化与本地 OCR（2026-12-17）

- **Windows 拟人化键鼠**：`worker.ps1` 内置 C# `CUI`（与 macOS `mac-input.swift` 的 `Pace` 对齐，参考开源实现 ghost-cursor / HumanCursor / WindMouse）：鼠标走三次贝塞尔弧线 + easeInOutCubic 缓动 + 末段 3% 过冲回拉 + 渐弱随机抖动，步间隔约 7–13ms 随机，总时长按距离 170–620ms；点击前 45–80ms 瞄准停顿、按压 52–88ms、双击间隔 95–132ms；滚轮按格分 1–8 小步；拖拽（含按住修饰键）走缓动轨迹且不做过冲；打字按 42ms/字基准（`typingIntervalMs>0` 时覆盖）、按下 14–30ms、字间随机 0.68–1.34 倍、标点/换行后额外 55–115ms 停顿、累计 3 秒预算后快速补完剩余字符；组合键按「修饰键按下 → 主键按下 → 保持 → 抬起 → 修饰键抬起」节奏发送。以上为 **1 倍速（常速拟人节奏）** 的基准耗时，实际延迟统一除以 `inputSpeed` 倍数（默认 **2 倍速**，即基准耗时减半；支持 0.5–5 与 1.1 / 1.2 这类小数，设置页「电脑操作 → 键鼠拟人化速度倍数」修改），按压等极短动作保留下限（鼠标 10ms、按键 12ms）避免丢事件。窗口激活参考 pywinauto / AutoHotkey 的 `AttachThreadInput + BringWindowToTop + SwitchToThisWindow + SetForegroundWindow` 组合（并回退子窗口），避免 UWP/多窗口场景“返回成功但没置顶”；提示条参考 dsh-computer-use 的可配置 overlay / 空闲隐藏思路，默认不占画面。
- **不误判用户接管**：拟人移动全部走 `SendInput` 绝对坐标（`MOUSEEVENTF_MOVE|ABSOLUTE|VIRTUALDESK`，支持多屏 / 负坐标），并带 `dwExtraInfo=0x05C7D1FE` 事件标记；Windows 低层 hook 监听会将其视为 Agent 注入并忽略，不会触发「三连移动即用户接管」。`input.ps1` 默认非拟人（远程桌面面板接管要求低延迟），可传 `"human": true` 开启拟人节奏。
- **本地 OCR 定位**（可选安装）：`python -m pip install rapidocr-onnxruntime` 后自动生效——模型为 PP-OCRv4 det/rec/cls（合计约 15MB，纯 CPU）；常驻子进程首次加载 + 首次推理预热约 2–8 秒（视文字密度与磁盘缓存），后续 1280 宽截图约 0.4–2.2 秒（文字越密越慢）；空闲 2 分钟自动退出。`computer_locate_text` / `computer_click_text` 的定位顺序变为：前台窗口 UIA 控件表 → 本地 OCR 文本框匹配（默认只接受**前台窗口矩形内**的文字框，避免点到后台同名文字，思路参考 OmniParser / ScreenSpot 的区域化落地；去空格小写化，精确匹配优先，其次互相包含且文字更短更贴近者优先）→ 快模型看截图。行命令 `press add/subtract/multiply/divide/decimal` 可发送小键盘运算符。未安装 Python / `rapidocr_onnxruntime` 时静默跳过并冷却 10 分钟再试，不影响原有路径。环境变量：`HL_OCR_PYTHON` 指定解释器、`HL_OCR_DISABLED=1` 完全关闭。
- **本地更小 VLM 备选**：若需要按外观/图标语义定位（而非文字），本机 RTX 5070 Laptop（8GB 显存）可跑 Ollama / llama.cpp 暴露 OpenAI 兼容接口，把模型条目设为 `supportsImages: true` 并选作「快模型」（`fastModel`）即可复用现有 `fastVision` 链路；纯文字定位优先用上面的 15MB OCR，成本最低。
