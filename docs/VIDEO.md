# 视频理解（Agent 视频输入）

Agent 支持把用户上传的视频或工作区里的视频作为原生视频输入交给多模态模型，用于“看视频并回答问题”。没有原生视频能力时自动降级为关键帧 + 元数据，仍可配合语音 STT 做音轨转写。

## 能力概览

- **原生视频输入**：模型条目开启「支持视频输入」后，用户发来的视频会随当前消息以原生视频发送。
- **传输方式**（模型设置 → 视频传输方式）：
  - `auto`：Google/Gemini 使用 `gemini-files`，其他供应商使用 `openai-video-url`；
  - `openai-video-url`：OpenAI 兼容 `video_url` content part，本地文件转 base64 data URL（适合 vLLM / Qwen-VL / Qwen-Omni 等兼容网关）；
  - `gemini-files`：Gemini 原生 Files API 上传 + 原生 `streamGenerateContent` 的 `file_data` 引用（绕过 Gemini OpenAI 兼容端点不支持视频的限制）；
  - `none`：关闭视频输入。
- **降级**：模型未开启原生视频但开启图片输入时，视频自动抽 6 张关键帧作为图片输入（可配置 1–12 帧）；两者都未开启时只提示路径和元数据，不静默丢弃。
- **后续追问**：视频只在当前用户消息里原生发送一次；历史快照不保存视频二进制/引用，后续追问时 Agent 调用 `video_open` 重新附加历史视频（如 `.hl/video/<sha256>/video.mp4`）。
- **视频工具**：
  - `video_probe`：时长、旋转后的展示宽高、fps、编码、音轨等元数据；
  - `video_frames`：按时间点 / 范围 / 均匀采样抽帧，图片通过工具视觉输入返回；
  - `video_open`：把工作区视频重新附加为原生视频输入；
  - `video_transcribe`：抽取音轨并复用语音设置的 STT 配置转写（需配置 Base URL/Key）。

## 视频资产与 FFmpeg

- FFmpeg/ffprobe 随 `@ffmpeg-installer/ffmpeg` / `@ffprobe-installer/ffprobe` 安装；桌面端构建会把二进制复制到 `apps/desktop/dist/bin` 并作为 `resources/bin` 打包。也可在「设置 → 运行环境」填写自定义路径或设置 `HL_FFMPEG_PATH` / `HL_FFPROBE_PATH`。
- 首次处理视频时按源文件 sha256 建立缓存：

```text
<workspace>/.hl/video/<sha256>/
  asset.json      # 元数据、源文件相对路径、规范化后展示尺寸
  video.mp4       # 规范化 MP4（H.264/AAC, faststart；旋转在转码时应用并消除）
  poster.jpg      # 封面
  frames/         # 按时间点/宽度缓存的 JPEG 帧
  audio.wav       # 按需提取的 16k 单声道音频
```

- `ffprobe` 读取旋转矩阵（如竖拍 MOV 的 −90°），原始展示宽高按旋转修正；规范化为 MP4 后重新 probe，确保元数据与画面方向一致。
- 规范化限制：默认最长 10 分钟（附件路径）；超过模型 `videoMaxBytes`（默认 20 MB，模型设置可填 1–1024 MB）时自动降分辨率/码率重试（1280 → 960 → 640）。
- 源视频按路径交给 ffmpeg，不读入内存；视频附件仍保存在原有 `.hl/uploads/` 下。

## 模型配置

`ModelEntry` / `ModelEntryView` 新增字段：

| 字段 | 说明 |
|---|---|
| `supportsVideo` | 是否启用原生视频输入；默认按供应商/模型名判断（Gemini、Qwen VL/Omni） |
| `videoTransport` | `auto / openai-video-url / gemini-files / none` |
| `videoMaxBytes` | 单视频大小上限（字节，可选；默认 20 MB） |

- 模型编辑弹窗增加「支持视频输入（原生）」、传输方式与大小上限，并提供「测试视频」按钮：发一个 0.6 秒极小测试视频验证当前协议/模型是否可用。
- Provider 配置 `videoTransport` 会参与 runtime 指纹，设置改动后自动重建 runtime。
- 模型设置鸭子类型 `supportsImages` 行为保持不变；图片与视频可独立开关。

## 隐私与限制

- 原生视频会上传到配置的模型供应商（Gemini Files API 或 OpenAI 兼容网关）；Provider 文件引用按进程内缓存复用（Gemini 约 47 小时 TTL），不会随会话快照持久化。
- 当前视频工具只支持本地工作区；remote/WSL 工作区后续再接入远程节点侧处理。
- Gemini 原生适配器支持文本/图片/视频/工具调用与 usage 统计；其他 OpenAI 兼容网关的视频输入取决于其是否支持 `video_url`，用「测试视频」确认。
