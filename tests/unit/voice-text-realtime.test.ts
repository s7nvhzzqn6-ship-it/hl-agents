import { test } from "vitest";
import assert from "node:assert/strict";
import {
  buildConversationItemTruncate,
  buildFunctionCallOutput,
  buildRealtimeSessionUpdate,
  buildResponseCancel,
  buildTranscriptionSessionUpdate,
  isPcmFormat,
  mapRealtimeServerEvent,
  mimeForAudioFormat,
  RealtimeBargeInController,
  realtimeWsUrl,
  speakableText,
  splitSpeakableSentences,
  StreamingSentenceSplitter,
} from "@hl/ai";

test("voice text: speakableText 清理 Markdown 与代码块", () => {
  const input = [
    "# 标题",
    "看这个 [链接](https://example.com) 和 ![图片](x.png)。",
    "```ts",
    "const answer = 42;",
    "```",
    "**重点** 是 `inline` 与 ~~删除~~。",
  ].join("\n");
  const spoken = speakableText(input);
  assert.ok(spoken.includes("标题"));
  assert.ok(spoken.includes("链接"));
  assert.ok(!spoken.includes("https://example.com"));
  assert.ok(!spoken.includes("const answer"));
  assert.ok(!spoken.includes("```"));
  assert.ok(!spoken.includes("**"));
  assert.ok(!spoken.includes("~~"));
  assert.ok(spoken.includes("重点"));
  assert.ok(spoken.includes("inline"));
  assert.ok(!spoken.includes("图片"));

  assert.equal(speakableText(""), "");
  assert.ok(speakableText("一".repeat(50), 20).length <= 20);
});

test("voice text: 流式分句器按句末/早切分并 flush 残余", () => {
  const splitter = new StreamingSentenceSplitter();
  // 首个片段在逗号处可提前切出，降低首音延迟
  assert.deepEqual(splitter.push("第一句话已经有了，"), ["第一句话已经有了，"]);
  assert.deepEqual(splitter.push("后面还在生成"), []);
  const rest = splitter.push("。第二句！");
  // 7 字的短句未达 minLength(8)，与下一句直接合并为一个片段
  assert.deepEqual(rest, ["后面还在生成。第二句！"]);
  assert.deepEqual(splitter.flush(), []);

  const streamed: string[] = [];
  const s2 = new StreamingSentenceSplitter();
  for (const delta of ["你好", "，今天", "天气不错。", "要出门吗？"]) {
    streamed.push(...s2.push(delta));
  }
  streamed.push(...s2.flush());
  assert.deepEqual(streamed, ["你好，今天天气不错。", "要出门吗？"]);

  assert.deepEqual(splitSpeakableSentences("第一句。第二句！第三句？", { minLength: 1 }), [
    "第一句。",
    "第二句！",
    "第三句？",
  ]);
  assert.deepEqual(splitSpeakableSentences("Good morning. How are you?", { minLength: 4 }), [
    "Good morning.",
    "How are you?",
  ]);
  // 无标点超长文本按 maxLength 强制切分
  const long = splitSpeakableSentences("字".repeat(100), { maxLength: 40 });
  assert.ok(long.length >= 3);
  assert.ok(long.every((piece) => piece.length <= 40));
});

test("voice text: PCM 格式与 MIME 映射", () => {
  assert.equal(isPcmFormat("pcm"), true);
  assert.equal(isPcmFormat("PCM"), true);
  assert.equal(isPcmFormat("mp3"), false);
  assert.equal(isPcmFormat(undefined), false);
  assert.equal(mimeForAudioFormat("pcm"), "audio/pcm");
  assert.equal(mimeForAudioFormat("mp3"), "audio/mpeg");
  assert.equal(mimeForAudioFormat("wav"), "audio/wav");
  assert.equal(mimeForAudioFormat("opus"), "audio/ogg");
});

test("realtime: 会话配置与 URL 推导", () => {
  const update = buildRealtimeSessionUpdate({
    instructions: "你是助手",
    voice: "alloy",
    model: "gpt-realtime",
    inputSampleRate: 24000,
    outputSampleRate: 24000,
    turnDetection: "server_vad",
    silenceDurationMs: 500,
    threshold: 0.45,
    language: "zh",
    tools: [
      {
        name: "delegate_to_bot",
        description: "delegate",
        parameters: { type: "object", properties: {} },
      },
    ],
  }) as { type: string; session: Record<string, any> };
  assert.equal(update.type, "session.update");
  assert.equal(update.session.instructions, "你是助手");
  assert.equal(update.session.voice, "alloy");
  assert.equal(update.session.input_audio_format, "pcm16");
  assert.equal(update.session.output_audio_format, "pcm16");
  assert.equal(update.session.input_audio_transcription.language, "zh");
  assert.equal(update.session.turn_detection.type, "server_vad");
  assert.equal(update.session.turn_detection.silence_duration_ms, 500);
  assert.equal(update.session.turn_detection.interrupt_response, true);
  assert.equal(update.session.tools[0].name, "delegate_to_bot");
  assert.equal(update.session.tool_choice, "auto");

  const noVad = buildRealtimeSessionUpdate({
    instructions: "",
    voice: "alloy",
    model: "m",
    inputSampleRate: 24000,
    outputSampleRate: 24000,
    turnDetection: null,
  }) as { session: Record<string, unknown> };
  assert.equal(noVad.session.turn_detection, null);
  assert.equal("tools" in noVad.session, false);

  const transcription = buildTranscriptionSessionUpdate({
    transcriptionModel: "whisper-1",
    language: "zh",
  }) as { session: Record<string, any> };
  assert.equal(transcription.session.modalities[0], "text");
  assert.equal(transcription.session.turn_detection, null);
  const transcriptionVad = buildTranscriptionSessionUpdate({
    transcriptionModel: "whisper-1",
    silenceDurationMs: 700,
  }) as { session: Record<string, any> };
  assert.equal(transcriptionVad.session.turn_detection.create_response, false);
  assert.equal(transcriptionVad.session.turn_detection.interrupt_response, false);

  assert.equal(
    realtimeWsUrl({ baseUrl: "https://api.openai.com/v1", model: "gpt-realtime" }),
    "wss://api.openai.com/v1/realtime?model=gpt-realtime",
  );
  assert.equal(
    realtimeWsUrl({ baseUrl: "http://127.0.0.1:8000", model: "m", path: "/v1/realtime" }),
    "ws://127.0.0.1:8000/v1/realtime?model=m",
  );
  assert.equal(
    realtimeWsUrl({ baseUrl: "https://api.openai.com/v1", model: "gpt-realtime" }),
    "wss://api.openai.com/v1/realtime?model=gpt-realtime",
  );
  assert.equal(
    realtimeWsUrl({
      baseUrl: "https://ignored.example",
      wsUrl: "wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen",
      model: "other",
      intent: "transcription",
    }),
    "wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen&intent=transcription",
  );
  assert.throws(() => realtimeWsUrl({ baseUrl: "" }), /baseUrl/);
});

test("realtime: 事件映射兼容新旧命名", () => {
  const pcm = Buffer.from([1, 2, 3, 4]).toString("base64");
  for (const type of ["response.output_audio.delta", "response.audio.delta"]) {
    const event = mapRealtimeServerEvent({
      type,
      delta: pcm,
      response_id: "resp_1",
      item_id: "item_a",
      content_index: 0,
    });
    assert.equal(event?.type, "audio_delta");
    if (event?.type === "audio_delta") {
      assert.deepEqual([...event.audio], [1, 2, 3, 4]);
      assert.equal(event.responseId, "resp_1");
      assert.equal(event.itemId, "item_a");
      assert.equal(event.contentIndex, 0);
    }
  }
  for (const type of ["response.output_audio_transcript.delta", "response.audio_transcript.delta"]) {
    const event = mapRealtimeServerEvent({ type, delta: "你好", response_id: "r1", item_id: "i1" });
    assert.deepEqual(event, {
      type: "transcript_delta",
      role: "assistant",
      itemId: "i1",
      responseId: "r1",
      delta: "你好",
    });
  }
  for (const type of ["response.output_audio_transcript.done", "response.audio_transcript.done"]) {
    const event = mapRealtimeServerEvent({ type, transcript: "完整回复", response_id: "r1" });
    assert.deepEqual(event, {
      type: "transcript_final",
      role: "assistant",
      itemId: undefined,
      responseId: "r1",
      text: "完整回复",
    });
  }
  assert.deepEqual(
    mapRealtimeServerEvent({
      type: "conversation.item.input_audio_transcription.completed",
      transcript: "用户说了什么",
      item_id: "user-item",
    }),
    {
      type: "transcript_final",
      role: "user",
      itemId: "user-item",
      text: "用户说了什么",
    },
  );
  assert.deepEqual(
    mapRealtimeServerEvent({
      type: "conversation.item.input_audio_transcription.delta",
      delta: "片段",
      item_id: "user-item",
    }),
    { type: "transcript_delta", role: "user", itemId: "user-item", delta: "片段" },
  );
  assert.deepEqual(
    mapRealtimeServerEvent({
      type: "response.output_item.done",
      item: { type: "function_call", call_id: "call_1", name: "delegate_to_bot", arguments: '{"task":"x"}' },
    }),
    { type: "tool_call", callId: "call_1", name: "delegate_to_bot", arguments: '{"task":"x"}' },
  );
  assert.deepEqual(
    mapRealtimeServerEvent({
      type: "response.function_call_arguments.done",
      call_id: "call_2",
      name: "delegate_to_bot",
      arguments: "{}",
    }),
    { type: "tool_call", callId: "call_2", name: "delegate_to_bot", arguments: "{}" },
  );
  assert.deepEqual(
    mapRealtimeServerEvent({ type: "input_audio_buffer.speech_started", item_id: "speech_item" }),
    { type: "speech_started", itemId: "speech_item" },
  );
  const error = mapRealtimeServerEvent({ type: "error", error: { message: "boom", code: "bad" } });
  assert.deepEqual(error, { type: "error", message: "boom", code: "bad" });
  assert.equal(mapRealtimeServerEvent({ type: "unknown.event" }), null);
  assert.equal(mapRealtimeServerEvent({ type: "response.output_audio.delta" }), null);
});

test("realtime: BargeInController 幂等取消、按播放毫秒 truncate、丢弃迟到音频", () => {
  const controller = new RealtimeBargeInController();
  controller.noteResponseCreated("resp_1");
  assert.equal(controller.noteAudioDelta("resp_1", "assistant_item_1", 0), true);
  assert.equal(controller.canCancel(), true);

  const events = controller.cancel(1250.4);
  assert.equal(events.length, 2);
  assert.deepEqual(events[0], buildResponseCancel("resp_1"));
  assert.deepEqual(events[1], {
    type: "conversation.item.truncate",
    item_id: "assistant_item_1",
    content_index: 0,
    audio_end_ms: 1250,
  });
  // 幂等：同一 response 重复取消返回空
  assert.deepEqual(controller.cancel(1250), []);
  // 已取消 response 的迟到音频被丢弃
  assert.equal(controller.noteAudioDelta("resp_1", "assistant_item_1", 0), false);
  assert.equal(controller.isCancelled("resp_1"), true);
  assert.equal(controller.canCancel(), false);

  // 新 response 开启新纪元：旧 response 迟到音频仍被丢弃
  controller.noteResponseCreated("resp_2");
  assert.equal(controller.noteAudioDelta("resp_1", "assistant_item_1", 0), false);
  assert.equal(controller.noteAudioDelta("resp_2", "assistant_item_2", 1), true);
  controller.noteResponseDone("resp_2");
  assert.equal(controller.canCancel(), false);
  assert.deepEqual(controller.cancel(500), []);

  // speech_started.item_id 绝不用于 truncate：没有助手音频 item 时只发 response.cancel
  const c2 = new RealtimeBargeInController();
  c2.noteResponseCreated("resp_x");
  const speechEvents = c2.onSpeechStarted(300);
  assert.equal(speechEvents.length, 1);
  assert.deepEqual(speechEvents[0], buildResponseCancel("resp_x"));
  assert.equal(
    JSON.stringify(speechEvents).includes("speech_item"),
    false,
  );
});

test("realtime: truncate 与 function_call_output 构造", () => {
  assert.deepEqual(
    buildConversationItemTruncate({ itemId: "item_1", contentIndex: 0, audioEndMs: 0 }),
    { type: "conversation.item.truncate", item_id: "item_1", content_index: 0, audio_end_ms: 0 },
  );
  assert.deepEqual(
    buildFunctionCallOutput("call_1", "任务完成"),
    {
      type: "conversation.item.create",
      item: { type: "function_call_output", call_id: "call_1", output: "任务完成" },
    },
  );
});
