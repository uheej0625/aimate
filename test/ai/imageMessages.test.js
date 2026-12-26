import test from "node:test";
import assert from "node:assert/strict";
import { MockLanguageModelV4 } from "ai/test";
import { generateChatReply, toModelMessages } from "../../src/ai/chat.js";
import { loadChatImages } from "../../src/ai/DiscordImageLoader.js";

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8V8AAAAASUVORK5CYII=",
  "base64",
);
const attachment = {
  url: "https://cdn.discordapp.com/attachments/1/2/photo.png?ex=signed",
  contentType: "image/png",
};
const configManager = {
  get: (key) =>
    key === "ai.chat"
      ? { provider: "gateway", model: "mock/vision" }
      : undefined,
};
const loadChatImagesFn = (context, options) =>
  loadChatImages(context, {
    ...options,
    fetchFn: async () =>
      new Response(png, { headers: { "content-type": "image/png" } }),
  });

test("model conversion uses byte-backed SDK 7 image parts and preserves formatted prompt text", () => {
  const images = [{ data: png, mediaType: "image/png" }];
  const text = "--- 2026년 12월 1일 ---\n[12:34] 사용자\n#7 사진을 봐줘";
  assert.deepEqual(toModelMessages([{ role: "user", content: text, images }]), [
    {
      role: "user",
      content: [
        { type: "text", text },
        {
          type: "file",
          mediaType: "image/png",
          data: { type: "data", data: png },
        },
      ],
    },
  ]);
  assert.deepEqual(
    toModelMessages([{ role: "user", content: "", images }])[0].content[1].data
      .data,
    png,
  );
  assert.deepEqual(
    toModelMessages([
      { role: "assistant", content: "[IMAGE:abcd1234]", images },
    ]),
    [{ role: "assistant", content: "[IMAGE:abcd1234]" }],
  );
  assert.equal(
    toModelMessages([
      { content: "text", images: [{ data: new URL(attachment.url) }] },
    ])[0].content,
    "text",
  );
});

test("real SDK receives image bytes through a mock model without remote downloads", async () => {
  const model = new MockLanguageModelV4({
    doGenerate: {
      content: [{ type: "text", text: "## messages\n사진을 확인했어" }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: { inputTokens: { total: 1 }, outputTokens: { total: 1 } },
      warnings: [],
    },
  });
  const result = await generateChatReply({
    configManager,
    credentials: {},
    context: [{ role: "user", content: "", imageInputs: [attachment] }],
    createLanguageModelFn: () => model,
    loadChatImagesFn,
  });
  const image = model.doGenerateCalls[0].prompt[0].content.find(
    (part) => part.type === "file",
  );
  assert.equal(image.mediaType, "image/png");
  assert.equal(image.data.type, "data");
  assert.deepEqual(image.data.data, png);
  assert.deepEqual(result.messages, ["사진을 확인했어"]);
  assert.equal(
    result.apiRequests[0].messages[0].attachments[0].url,
    attachment.url,
  );
  assert.equal(
    result.apiRequests[0].messages[0].loadedImages[0].byteLength,
    png.byteLength,
  );
  assert.doesNotMatch(
    JSON.stringify([result.apiRequests, result.apiResponses]),
    new RegExp(png.toString("base64")),
  );
});

test("image metadata records descriptors and omits echoed provider request and response bodies on every step", async () => {
  let request;
  const body = JSON.stringify({ inlineData: { data: png.toString("base64") } });
  const result = await generateChatReply({
    configManager,
    credentials: {},
    context: [{ role: "user", content: "본문", imageInputs: [attachment] }],
    createLanguageModelFn: () => ({}),
    loadChatImagesFn,
    generateTextFn: async (value) => {
      request = value;
      return {
        text: "## messages\n응답",
        finishReason: "stop",
        usage: { inputTokens: 10 },
        request: { body },
        response: { id: "response-id", body },
        steps: [
          {
            request: { body },
            response: { body },
            toolCalls: [],
            toolResults: [],
          },
        ],
      };
    },
  });
  assert.deepEqual(request.include, {
    requestBody: false,
    responseBody: false,
  });
  assert.deepEqual(request.messages[0].content[1].data.data, png);
  const stored = JSON.stringify([result.apiRequests, result.apiResponses]);
  assert.doesNotMatch(
    stored,
    /inlineData|base64|"type":"Buffer"|"type":"data"/,
  );
  assert.doesNotMatch(stored, new RegExp(png.toString("base64")));
  assert.equal(result.apiResponses[0].response.id, "response-id");
  assert.equal(result.apiResponses[0].usage.inputTokens, 10);
  assert.equal(
    result.apiResponses[0].steps[0].request.body,
    "[image turn body omitted]",
  );
});

test("cancelled image loading never invokes the chat model", async () => {
  const controller = new AbortController();
  await assert.rejects(
    generateChatReply({
      configManager,
      credentials: {},
      context: [{ role: "user", content: "", imageInputs: [attachment] }],
      abortSignal: controller.signal,
      createLanguageModelFn: () => ({}),
      loadChatImagesFn: (context, options) =>
        loadChatImages(context, {
          ...options,
          fetchFn: async () => {
            controller.abort();
            throw controller.signal.reason;
          },
        }),
      generateTextFn: () =>
        assert.fail("cancelled input must not invoke model"),
    }),
    { name: "AbortError" },
  );
});

test("failed image sources still send prompt text and an honest unavailable notice", async () => {
  let request;
  await generateChatReply({
    configManager,
    credentials: {},
    context: [{ role: "user", content: "원문", imageInputs: [attachment] }],
    createLanguageModelFn: () => ({}),
    loadChatImagesFn: (context, options) =>
      loadChatImages(context, {
        ...options,
        fetchFn: async () => new Response(null, { status: 403 }),
      }),
    generateTextFn: async (value) => {
      request = value;
      return { text: "", steps: [] };
    },
  });
  assert.equal(typeof request.messages[0].content, "string");
  assert.match(request.messages[0].content, /원문\n.*확인할 수 없음/);
});
