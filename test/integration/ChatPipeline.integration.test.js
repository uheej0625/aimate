import { begin, issue } from "../helpers/turns.js";
import test from "node:test";
import assert from "node:assert";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const workspaceRoot = process.cwd();
const tempDir = path.join(workspaceRoot, "test", ".tmp");
const databaseFilename = `chat-pipeline-${randomUUID()}.db`;
const databasePath = path.join(tempDir, databaseFilename);
const databaseUrl = `file:../test/.tmp/${databaseFilename}`;
const prismaCliPath = path.join(
  workspaceRoot,
  "node_modules",
  "prisma",
  "build",
  "index.js",
);

await fs.mkdir(tempDir, { recursive: true });
await fs.writeFile(databasePath, "");
execFileSync(
  process.execPath,
  [
    prismaCliPath,
    "db",
    "push",
    "--skip-generate",
    "--schema",
    "prisma/schema.prisma",
  ],
  {
    cwd: workspaceRoot,
    env: { ...process.env, DATABASE_URL: databaseUrl },
    stdio: "pipe",
  },
);
process.env.DATABASE_URL = databaseUrl;

const { prisma } = await import("../../src/database/client.js");
const { UserRepository } = await import(
  "../../src/repositories/UserRepository.js"
);
const { PlatformAccountRepository } = await import(
  "../../src/repositories/PlatformAccountRepository.js"
);
const { ChannelRepository } = await import(
  "../../src/repositories/ChannelRepository.js"
);
const { ServerRepository } = await import(
  "../../src/repositories/ServerRepository.js"
);
const { MessageRepository } = await import(
  "../../src/repositories/MessageRepository.js"
);
const { ObservationRepository } = await import(
  "../../src/repositories/ObservationRepository.js"
);
const { GenerationRepository } = await import(
  "../../src/repositories/GenerationRepository.js"
);
const { MessageService } = await import("../../src/messages/MessageService.js");
const { MessageSender } = await import("../../src/messages/MessageSender.js");
const { HistoryService } = await import(
  "../../src/chat/context/HistoryService.js"
);
const { HistoryMessageFormatter } = await import(
  "../../src/chat/context/HistoryMessageFormatter.js"
);
const { CharacterContextBuilder } = await import(
  "../../src/character/CharacterContextBuilder.js"
);
const { PromptComposer } = await import(
  "../../src/chat/context/PromptComposer.js"
);
const { SequenceBuilder } = await import(
  "../../src/chat/context/SequenceBuilder.js"
);
const { ChatContextPreparer } = await import(
  "../../src/chat/context/ChatContextPreparer.js"
);
const { ChatGenerator } = await import("../../src/ai/ChatGenerator.js");
const { ToolRegistry } = await import("../../src/tools/ToolRegistry.js");
const { ToolExecutionContextFactory } = await import(
  "../../src/tools/ToolExecutionContextFactory.js"
);
const { ParticipantService } = await import(
  "../../src/chat/context/ParticipantService.js"
);
const listMembersTool = (
  await import("../../src/tools/definitions/listMembers.js")
).default;
const getMemberStatusTool = (
  await import("../../src/tools/definitions/getMemberStatus.js")
).default;
const { MessageActionService } = await import(
  "../../src/tools/MessageActionService.js"
);
const { MessageActionRepository } = await import(
  "../../src/repositories/MessageActionRepository.js"
);
const replyTool = (await import("../../src/tools/definitions/reply.js"))
  .default;
const reactTool = (await import("../../src/tools/definitions/react.js"))
  .default;
const { ChatFlow } = await import("../../src/chat/ChatFlow.js");
const { ChatGenerationLifecycle } = await import(
  "../../src/chat/generation/ChatGenerationLifecycle.js"
);
const { ChatGenerationFailureHandler } = await import(
  "../../src/chat/generation/ChatGenerationFailureHandler.js"
);
const { ChatGenerationAbortRegistry } = await import(
  "../../src/chat/generation/ChatGenerationAbortRegistry.js"
);
const { ConversationSession } = await import(
  "../../src/chat/ConversationSession.js"
);
const { MessageHandler } = await import("../../src/messages/MessageHandler.js");
const { RerollConversation } = await import(
  "../../src/application/RerollConversation.js"
);
const { AppEvents, EventBus } = await import("../../src/core/EventBus.js");
const { createMockChannel, createMockClient } = await import(
  "../../src/platforms/cli/mocks.js"
);
const { adaptMessageData } = await import("../../src/platforms/cli/adapter.js");

test.after(async () => {
  await prisma.$disconnect();
  await fs.rm(databasePath, { force: true });
  await fs.rm(`${databasePath}-journal`, { force: true });
  await fs.rm(`${databasePath}-wal`, { force: true });
  await fs.rm(`${databasePath}-shm`, { force: true });
});

test("Discord logs read existing records and API response text without changing the generation lifecycle", async (t) => {
  const { DiscordLogRepository } = await import(
    "../../src/platforms/discord/logging/DiscordLogRepository.js"
  );
  const { DiscordLogService } = await import(
    "../../src/platforms/discord/logging/DiscordLogService.js"
  );
  const { toTextResultMetadata } = await import("../../src/ai/metadata.js");
  const { generateText } = await import("ai");
  const { MockLanguageModelV3 } = await import("ai/test");
  const raw =
    "  \n## messages\nfirst[BREAK]  second\n\n## state\noriginal state  ";
  const result = await generateText({
    model: new MockLanguageModelV3({
      doGenerate: {
        content: [{ type: "text", text: raw }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: { inputTokens: { total: 1 }, outputTokens: { total: 2 } },
        warnings: [],
      },
    }),
    prompt: "local fixture",
  });
  const h = createHarness({
    generateTextFn: async () => fakeTextResult("## messages\nreply"),
  });
  const guildId = randomUUID();
  const logChannelId = randomUUID();
  const sent = [];
  const edits = [];
  const logChannel = {
    id: logChannelId,
    guildId,
    isSendable: () => true,
    send: async ({ embeds }) => {
      const id = randomUUID();
      sent.push({ id, embed: embeds[0].toJSON() });
      return { id };
    },
    messages: {
      edit: async (id, { embeds }) =>
        edits.push({ id, embed: embeds[0].toJSON() }),
    },
  };
  const buffers = new Map();
  const createLogs = () =>
    new DiscordLogService({
      client: { channels: { fetch: async () => logChannel } },
      repository: new DiscordLogRepository("fixture"),
      eventBus: h.eventBus,
      conversationBuffer: {
        waiting: () =>
          Array.from(buffers, ([key, { turnId }]) => {
            const [platform, platformChannelId] = JSON.parse(key);
            return { platform, platformChannelId, waitingId: turnId };
          }),
      },
      configManager: {
        get: (key) => (key === "character" ? "fixture" : "minimal"),
      },
    });
  const logs = createLogs();
  logs.start();
  t.after(async () => {
    await logs.close();
    await logs.configure({ guildId, channelId: logChannelId, enabled: false });
  });
  await logs.configure({
    guildId,
    channelId: logChannelId,
    enabled: true,
  });
  const logRecord = await prisma.channel.findUnique({
    where: {
      platform_platformId: { platform: "discord", platformId: logChannelId },
    },
    include: { server: true, logSubscriptions: true },
  });
  assert.equal(logRecord.logSubscriptions.length, 1);
  assert.equal(logRecord.server.platformId, guildId);
  for (const kind of ["CREATE", "UPDATE", "DELETE"]) {
    assert.deepEqual(
      await h.messageHandler.handle({
        kind,
        channel: { platform: "discord", platformChannelId: logChannelId },
        botId: h.botId,
        loadMessage: () =>
          assert.fail("A stored log channel must be filtered before hydration"),
        platformMessageIds: [randomUUID()],
      }),
      { changed: false },
    );
  }
  assert.equal(
    await prisma.message.count({ where: { channelId: logRecord.id } }),
    0,
  );
  assert.equal(
    await prisma.observation.count({ where: { channelId: logRecord.id } }),
    0,
  );
  assert.equal(h.bufferedRequests.length, 0);
  const input = {
    ...createUserMessage(h, { id: randomUUID(), content: "user[BREAK]text" }),
    platform: "discord",
    platformChannelId: randomUUID(),
    platformServerId: guildId,
  };
  const saved = await h.messageService.saveMessage(input);
  const key = JSON.stringify(["discord", input.platformChannelId]);
  buffers.set(key, { turnId: "waiting-turn" });
  await logs.refresh();
  assert.equal(
    await prisma.generation.count({ where: { channelId: saved.channel.id } }),
    0,
  );
  const pendingCard = sent.find((item) =>
    item.embed.author.name.endsWith("GENERATION"),
  );
  assert.match(pendingCard.embed.title, /대기/);
  const request = (embed) =>
    embed.fields.find((item) => item.name === "요청").value;
  assert.equal(request(pendingCard.embed), '#1 [메시지] "user[BREAK]text"');
  const secondInput = {
    ...input,
    platformMessageId: randomUUID(),
    content: "  second[BREAK]input  ",
  };
  await h.messageService.saveMessage(secondInput);
  buffers.set(key, { turnId: "replacement-turn" });
  await logs.refresh();
  const updatedPending = edits.find((item) => item.id === pendingCard.id);
  assert.match(updatedPending.embed.title, /대기/);
  assert.equal(
    request(updatedPending.embed),
    '#1 [메시지] "user[BREAK]text"\n#2 [메시지] "  second[BREAK]input  "',
  );
  await h.messageService.updateMessage(
    { ...secondInput, content: "edited[BREAK]input", editedAt: new Date() },
    { observed: true },
  );
  await h.messageService.deleteMessages(
    "discord",
    [input.platformMessageId],
    saved.channel.id,
    { observed: true },
  );
  buffers.set(key, { turnId: "edited-turn" });
  await logs.refresh();
  const pendingRequest = request(edits.at(-1).embed);
  assert.equal(
    pendingRequest,
    [
      '#1 [메시지] "user[BREAK]text"',
      '#2 [메시지] "  second[BREAK]input  "',
      '#2 [수정] "  second[BREAK]input  " → "edited[BREAK]input"',
      '#1 [삭제] "user[BREAK]text"',
    ].join("\n"),
  );
  assert.equal(edits.at(-1).id, pendingCard.id);
  const prepared = await h.historyService.fetchHistoryData(
    saved.channel.id,
    h.botId,
  );
  const generation = await h.generationRepository.create({
    channelId: saved.channel.id,
    prompt: "minimal",
    status: "PROCESSING",
    input: JSON.stringify({
      messages: prepared.inputMessages.map((content, index) => ({
        id: prepared.messageIds[index],
        content,
      })),
      observationSnapshot: prepared.observationSnapshot,
    }),
  });
  buffers.delete(key);
  await h.eventBus.emitAsync(AppEvents.GenerationStarted, { generation });
  await logs.flush();
  assert.equal(
    edits.find((item) => item.embed.author.name.endsWith("GENERATION")).id,
    pendingCard.id,
  );
  await h.generationRepository.updateDetailsAndStatusIfCurrent(
    generation.id,
    "PROCESSING",
    "GENERATED",
    {
      output: '["first","second"]',
      apiResponse: toTextResultMetadata(result),
      metadata: { timings: { generatedAt: new Date().toISOString() } },
    },
  );
  await h.generationRepository.completeChat(generation.id, new Date());
  assert.deepEqual(
    await new DiscordLogRepository("fixture").pendingObservations(
      saved.channel.id,
      "fixture",
    ),
    [],
  );
  await logs.refresh();
  const completed = edits
    .filter((item) => item.embed.author.name.endsWith("GENERATION"))
    .at(-1);
  assert.equal(completed.id, pendingCard.id);
  assert.equal(
    request(completed.embed),
    pendingRequest,
    "Waiting and stored generation views use the same observations",
  );
  assert.match(completed.embed.title, /완료/);
  const response = completed.embed.fields.find(
    (item) => item.name === "응답",
  ).value;
  assert.ok(response.includes("first[BREAK]  second"));
  assert.ok(response.startsWith("  "));
  assert.ok(response.endsWith("  "));
  const savedTiming = JSON.parse(
    (await h.generationRepository.findById(generation.id)).metadata,
  ).timings;
  assert.ok(
    Date.parse(savedTiming.completedAt) >= Date.parse(savedTiming.generatedAt),
  );
  assert.equal(
    Object.keys(savedTiming).length,
    2,
    "Only stage boundaries are stored, without duplicating request or response text",
  );
  assert.equal(
    sent.filter((item) => item.embed.author.name.endsWith("GENERATION")).length,
    1,
  );
  assert.equal(
    sent.length,
    1,
    "Message and Observation rows do not create separate logs",
  );
  assert.ok(edits.every((item) => item.id === pendingCard.id));
  await h.messageService.saveMessage({
    ...input,
    platformMessageId: randomUUID(),
    content: "next batch",
  });
  buffers.set(key, { turnId: "next-batch" });
  await logs.refresh();
  const nextCard = sent
    .filter((item) => item.embed.author.name.endsWith("GENERATION"))
    .at(-1);
  assert.notEqual(nextCard.id, pendingCard.id);
  assert.equal(request(nextCard.embed), '#3 [메시지] "next batch"');
  await logs.close();
  const restarted = createLogs();
  t.after(() => restarted.close());
  restarted.start();
  await restarted.refresh();
  assert.equal(sent.length, 3, "Stored log settings survive a service restart");
  const originals = [];
  await restarted.showOriginal({
    customId: `aimate-log:response:${generation.id}`,
    guildId,
    deferReply: async () => {},
    editReply: async (payload) => originals.push(payload),
    followUp: async (payload) => originals.push(payload),
  });
  assert.equal(originals.length, 1);
  assert.deepEqual(Object.keys(originals[0]), ["files"]);
  const fullResponse = originals[0].files[0].attachment.toString("utf8");
  assert.deepEqual(
    JSON.parse(fullResponse),
    JSON.parse(
      (await h.generationRepository.findById(generation.id)).apiResponse,
    ),
  );
  assert.equal(
    await new DiscordLogRepository("fixture").generation(
      generation.id,
      randomUUID(),
    ),
    null,
  );
  await restarted.configure({
    guildId,
    channelId: logChannelId,
    enabled: false,
  });
  await restarted.close();
  const disabled = createLogs();
  await disabled.refresh();
  await disabled.close();
  assert.equal(sent.length, 3, "Disabled log settings also survive a restart");
  const disabledRecord = await prisma.channel.findUnique({
    where: { id: logRecord.id },
  });
  assert.equal(
    await prisma.logSubscription.count({
      where: { channelId: disabledRecord.id },
    }),
    0,
  );
});

test("platform send time survives late reads, edits, deletion and replay snapshots", async () => {
  let request;
  const h = createHarness({
    generateTextFn: async (value) => {
      request = value;
      return fakeTextResult("");
    },
  });
  const sentAt = new Date("2026-09-23T15:02:00Z");
  const observedAt = new Date("2026-09-25T03:00:00Z");
  const original = createUserMessage(h, {
    id: randomUUID(),
    content: "original",
    createdAt: sentAt,
  });
  const saved = await h.messageService.saveMessage(original, null, [], {
    observedAt,
  });
  const channelId = saved.channel.id;
  assert.deepEqual(saved.message.sentAt, sentAt);
  assert.notEqual(saved.message.createdAt.getTime(), sentAt.getTime());

  await h.messageService.updateMessage({
    ...original,
    content: "read later",
    editedAt: new Date("2026-09-26T00:00:00Z"),
  });
  await h.messageService.readRecentHistory({
    ...h.channel,
    readHistory: async () => [
      {
        ...original,
        content: "read later",
        editedAt: new Date("2026-09-26T00:00:00Z"),
      },
    ],
  });
  await h.messageService.updateMessage(
    {
      ...original,
      content: "observed edit",
      editedAt: new Date("2026-09-27T00:00:00Z"),
    },
    { observed: true, observedAt: new Date("2026-09-27T01:00:00Z") },
  );
  await h.messageService.deleteMessages(
    "cli",
    [original.platformMessageId],
    channelId,
    { observed: true, observedAt: new Date("2026-09-28T00:00:00Z") },
  );

  await h.executeChat();
  const records = request.messages.filter((m) => /(?:^|\n)#1 /.test(m.content));
  assert.equal(records.length, 4);
  assert.ok(records.every((m) => m.content.includes("[00:02]")));
  assert.match(records[0].content, /2026년 9월 24일/);
  assert.match(records[1].content, /과거 내역/);
  assert.match(records[2].content, /수정 목격/);
  assert.match(records[3].content, /삭제 목격/);
  const generation = await prisma.generation.findFirst({
    where: { channelId },
  });
  assert.equal(generation.status, "COMPLETED");
  const snapshot = JSON.parse(generation.input).observationSnapshot;
  assert.ok(
    snapshot.observations.every((e) => e.sentAt === sentAt.toISOString()),
  );
  assert.equal(snapshot.observations[0].observedAt, observedAt.toISOString());
  assert.deepEqual(
    snapshot.observations.map((e) => [e.kind, e.source]),
    [
      ["READ", "LIVE"],
      ["READ", "HISTORY"],
      ["EDIT", "LIVE"],
      ["DELETE", "LIVE"],
    ],
  );
  const replayed = await h.historyService.fetchHistoryData(
    channelId,
    h.botId,
    generation.id,
  );
  assert.ok(
    replayed.pendingMessages.every((m) => m.sentAt === sentAt.toISOString()),
  );
});

test("chat pipeline persists history and multiple model-free replies", async () => {
  const modelRequests = [];
  const responses = [
    "# response\n\n## messages\n첫 답장 [BREAK] 두 번째 답장",
    "# response\n\n## messages\n이전 대화도 기억해",
  ];
  const harness = createHarness({
    generateTextFn: async (request) => {
      modelRequests.push(request);
      return fakeTextResult(responses.shift());
    },
  });

  const firstInput = createUserMessage(harness, {
    id: `user-message-${randomUUID()}`,
    content: "안녕",
  });
  await harness.messageService.saveMessage(firstInput);
  await harness.messageService.saveMessage(firstInput);
  await harness.executeChat();

  assert.deepStrictEqual(harness.sentMessages, ["첫 답장", "두 번째 답장"]);
  assert.match(modelRequests[0].instructions, /Fixture Character/);
  assert.ok(hasObservation(modelRequests[0].messages, "user", "안녕"));

  const secondInput = createUserMessage(harness, {
    id: `user-message-${randomUUID()}`,
    content: "아까 뭐라고 했지?",
  });
  await harness.messageService.saveMessage(secondInput);
  await harness.executeChat();

  assert.deepStrictEqual(harness.sentMessages, [
    "첫 답장",
    "두 번째 답장",
    "이전 대화도 기억해",
  ]);
  assert.ok(hasObservation(modelRequests[1].messages, "assistant", "첫 답장"));
  assert.ok(
    hasObservation(modelRequests[1].messages, "user", "아까 뭐라고 했지?"),
  );

  const channel = await prisma.channel.findUnique({
    where: {
      platform_platformId: {
        platform: "cli",
        platformId: harness.channel.platformChannelId,
      },
    },
  });
  const generations = await prisma.generation.findMany({
    where: { channelId: channel.id },
    orderBy: { id: "asc" },
  });
  const messages = await prisma.message.findMany({
    where: { channelId: channel.id },
    orderBy: { id: "asc" },
  });
  const observations = await prisma.observation.findMany({
    where: { channelId: channel.id },
    orderBy: { id: "asc" },
  });

  assert.strictEqual(generations.length, 2);
  assert.ok(generations.every(({ characterId }) => characterId === "fixture"));
  assert.ok(generations.every(({ status }) => status === "COMPLETED"));
  assert.ok(
    generations.every(
      ({ apiRequest, apiResponse }) => apiRequest && apiResponse,
    ),
  );
  assert.deepStrictEqual(JSON.parse(generations[0].output), [
    "첫 답장",
    "두 번째 답장",
  ]);
  assert.deepStrictEqual(JSON.parse(generations[1].output), [
    "이전 대화도 기억해",
  ]);
  assert.strictEqual(messages.length, 5);
  assert.deepEqual(
    messages.map((message) => message.channelMessageNo),
    [1, 2, 3, 4, 5],
  );
  assert.match(modelRequests[0].messages.at(-1).content, /#1 안녕$/);
  assert.strictEqual(
    messages.filter(
      ({ platformId }) => platformId === firstInput.platformMessageId,
    ).length,
    1,
  );
  assert.ok(
    messages.every(({ isBot, generationId }) =>
      isBot ? generationId !== null : generationId === null,
    ),
  );
  assert.strictEqual(observations.length, 5);
  assert.ok(observations.every(({ characterId }) => characterId === "fixture"));
  assert.ok(
    observations
      .filter(
        ({ snapshotContent }) =>
          snapshotContent === "안녕" || snapshotContent === "아까 뭐라고 했지?",
      )
      .every(({ generationId }) => generationId === null),
  );
  assert.ok(
    observations
      .filter(
        ({ snapshotContent }) =>
          !["안녕", "아까 뭐라고 했지?"].includes(snapshotContent),
      )
      .every(({ generationId }) => generationId !== null),
  );
});

for (const response of [
  "",
  " \n\t",
  "# response\n\n## messages",
  "## messages\n\n## state\ninternal",
]) {
  test(`silent response ${JSON.stringify(response)} completes and consumes input without delivery`, async () => {
    let requests = 0;
    const completed = [];
    const h = createHarness({
      generateTextFn: async () => {
        if (++requests === 1) {
          h.setTime(500_000);
          return fakeTextResult(response);
        }
        return fakeTextResult("## messages\nnext reply");
      },
    });
    h.eventBus.on(AppEvents.GenerationCompleted, ({ aiResult }) =>
      completed.push(aiResult),
    );
    h.channel.sendTyping = () =>
      assert.fail("Silent responses must not start typing");
    const channel = await h.activate();
    await h.receive("CREATE", {
      message: createUserMessage(h, {
        id: randomUUID(),
        content: "no reply needed",
      }),
    });
    await h.flush();

    const generation = await prisma.generation.findFirst({
      where: { channelId: channel.id },
    });
    assert.equal(generation.status, "COMPLETED");
    assert.equal(generation.output, "[]");
    assert.equal(generation.sentAt, null);
    assert.ok(generation.apiRequest);
    assert.ok(generation.apiResponse);
    assert.deepEqual(completed[0].messages, []);
    assert.deepEqual(h.sentMessages, []);
    assert.equal(
      await prisma.message.count({ where: { channelId: channel.id } }),
      1,
    );
    assert.equal(
      await prisma.observation.count({
        where: { channelId: channel.id, kind: "SENT" },
      }),
      0,
    );
    assert.equal(
      (await prisma.channel.findUnique({ where: { id: channel.id } }))
        .lastMessageNo,
      1,
    );
    const snapshot = JSON.parse(generation.input).observationSnapshot;
    assert.equal(
      (
        await prisma.conversationState.findFirst({
          where: { channelId: channel.id },
        })
      ).handledThroughObservationId,
      snapshot.throughInclusive,
    );
    assert.deepEqual(
      (await h.historyService.fetchHistoryData(channel.id, h.botId))
        .inputMessages,
      [],
    );

    const key = h.conversationSession.key(h.channel);
    h.setTime(1_099_999);
    assert.equal(h.conversationSession.isWatching(key), true);
    h.setTime(1_100_000);
    assert.equal(h.conversationSession.isWatching(key), false);

    h.channel.sendTyping = async () => {};
    await h.receive("CREATE", {
      message: createUserMessage(h, {
        id: randomUUID(),
        content: "please reply now",
      }),
    });
    await h.flush();
    const next = await prisma.generation.findFirst({
      where: { channelId: channel.id },
      orderBy: { id: "desc" },
    });
    assert.equal(next.status, "COMPLETED");
    assert.ok(next.sentAt instanceof Date);
    assert.deepEqual(
      JSON.parse(next.input).messages.map(({ content }) => content),
      ["please reply now"],
    );
    assert.deepEqual(h.sentMessages, ["next reply"]);
    assert.equal(completed.length, 2);
  });
}

test("silent results from an interrupted generation do not advance the cursor", async () => {
  const started = deferred();
  const release = deferred();
  const h = createHarness({
    generateTextFn: async () => {
      started.resolve();
      await release.promise;
      return fakeTextResult("");
    },
  });
  const channel = await h.activate();
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "first" }),
  });
  const pending = h.flush();
  await started.promise;
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "interrupt" }),
  });
  release.resolve();
  await pending;
  assert.equal(
    (await prisma.generation.findFirst({ where: { channelId: channel.id } }))
      .status,
    "CANCELLED",
  );
  assert.equal(
    await prisma.conversationState.count({ where: { channelId: channel.id } }),
    0,
  );
  assert.deepEqual(h.sentMessages, []);
});

test("undeliverable image-only output still fails instead of becoming silence", async () => {
  const h = createHarness({
    generateTextFn: async () => fakeTextResult("## messages\n[IMAGE:invalid]"),
  });
  const channel = await h.activate();
  await h.receive("CREATE", {
    message: createUserMessage(h, {
      id: randomUUID(),
      content: "image please",
    }),
  });
  await h.flush();
  const generation = await prisma.generation.findFirst({
    where: { channelId: channel.id },
  });
  assert.equal(generation.status, "FAILED");
  assert.deepEqual(JSON.parse(generation.output), ["[IMAGE:invalid]"]);
  assert.equal(
    await prisma.conversationState.count({ where: { channelId: channel.id } }),
    0,
  );
  assert.equal(h.sentMessages.length, 0);
});

for (const content of ["", " \n\t"]) {
  test(`empty or whitespace input ${JSON.stringify(content)} is stored and answered`, async () => {
    const modelRequests = [];
    const h = createHarness({
      generateTextFn: async (request) => {
        modelRequests.push(request);
        return fakeTextResult("## messages\nreply to empty input");
      },
    });
    const channelRecord = await h.activate();
    const message = createUserMessage(h, { id: randomUUID(), content });

    const result = await h.receive("CREATE", { message });

    assert.equal(result.changed, true);
    assert.equal(result.refreshed, true);
    assert.equal(h.bufferedRequests.length, 1);
    await h.flush();
    assert.deepEqual(h.sentMessages, ["reply to empty input"]);
    assert.ok(hasObservation(modelRequests[0].messages, "user", content));
    const stored = await prisma.message.findFirst({
      where: { channelId: channelRecord.id, isBot: false },
      include: { observations: true, generation: true },
    });
    assert.equal(stored.content, content);
    assert.equal(stored.observations[0].kind, "READ");
    assert.equal(stored.generation, null);
    const generation = await prisma.generation.findFirst({
      where: { channelId: channelRecord.id },
    });
    assert.equal(generation.status, "COMPLETED");
    assert.equal(JSON.parse(generation.input).messages[0].id, stored.id);
  });
}

test("bot delivery is stored once and its echoed create events never schedule a reply", async () => {
  const h = createHarness({
    generateTextFn: async () => fakeTextResult("## messages\none bot reply"),
  });
  const channelRecord = await h.activate();
  const send = h.channel.send;
  let sentMessage;
  h.channel.send = async (options) => {
    sentMessage = await send(options);
    const result = await h.receive("CREATE", { message: sentMessage });
    assert.equal(result.changed, false);
    return sentMessage;
  };

  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "hello" }),
  });
  await h.flush();
  await h.receive("CREATE", { message: sentMessage });

  assert.equal(h.bufferedRequests.length, 1);
  assert.deepEqual(h.sentMessages, ["one bot reply"]);
  const replies = await prisma.message.findMany({
    where: { channelId: channelRecord.id, isBot: true },
    include: { observations: true, generation: true },
  });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].platformId, sentMessage.platformMessageId);
  assert.equal(replies[0].content, "one bot reply");
  assert.equal(replies[0].generation.status, "COMPLETED");
  assert.deepEqual(
    replies[0].observations.map((observation) => observation.kind),
    ["SENT"],
  );
});

test("message persistence records changes and retains deletion tombstones", async () => {
  const harness = createHarness({
    generateTextFn: async () =>
      fakeTextResult("# response\n\n## messages\nreply"),
  });
  const original = createUserMessage(
    harness,
    {
      id: "current-message-state",
      content: "before",
    },
    { observed: true },
  );

  const created = await harness.messageService.saveMessage(original);
  const duplicate = await harness.messageService.saveMessage(original);
  const updated = await harness.messageService.updateMessage(
    {
      ...original,
      content: "after",
      observationId: "revision-1",
    },
    { observed: true },
  );
  const unchanged = await harness.messageService.updateMessage(
    {
      ...original,
      content: "after",
      observationId: "revision-1",
    },
    { observed: true },
  );
  const reverted = await harness.messageService.updateMessage(
    {
      ...original,
      content: "before",
      observationId: "revision-2",
    },
    { observed: true },
  );
  const missing = await harness.messageService.updateMessage({
    ...original,
    platformMessageId: "missing-current-message",
    content: "ignored",
  });

  const stored = await harness.messageRepository.findByPlatformId(
    "cli",
    original.platformMessageId,
  );

  assert.strictEqual(created.changed, true);
  assert.strictEqual(duplicate.changed, false);
  assert.strictEqual(updated.changed, true);
  assert.strictEqual(unchanged.changed, false);
  assert.strictEqual(missing.changed, true);
  assert.strictEqual(reverted.changed, true);
  assert.strictEqual(stored.content, "before");

  const { deletedCount } = await harness.messageService.deleteMessages(
    "cli",
    [original.platformMessageId],
    created.channel.id,
    { observed: true },
  );
  const lateUpdate = await harness.messageService.updateMessage({
    ...original,
    content: "late update",
  });
  const lateSave = await harness.messageService.saveMessage({
    ...original,
    content: "late create",
  });
  const repeatedDelete = await harness.messageService.deleteMessages(
    "cli",
    [original.platformMessageId],
    created.channel.id,
    { observed: true },
  );
  const deleted = await harness.messageRepository.findByPlatformId(
    "cli",
    original.platformMessageId,
  );

  assert.strictEqual(deletedCount, 1);
  assert.strictEqual(lateUpdate.changed, false);
  assert.strictEqual(lateSave.changed, false);
  assert.strictEqual(repeatedDelete.deletedCount, 0);
  assert.deepStrictEqual(repeatedDelete.deletedMessages, []);
  assert.strictEqual(deleted, null);

  const observations = await prisma.observation.findMany({
    where: {
      platform: "cli",
      platformMessageId: original.platformMessageId,
    },
    include: { message: { include: { author: { include: { user: true } } } } },
    orderBy: { id: "asc" },
  });
  assert.deepStrictEqual(
    observations.map(({ kind, snapshotContent }) => [kind, snapshotContent]),
    [
      ["READ", "before"],
      ["EDIT", "after"],
      ["EDIT", "before"],
      ["DELETE", "before"],
    ],
  );
  for (const observation of observations) {
    assert.strictEqual(observation.messageId, created.message.id);
    assert.strictEqual(observation.message.content, "before");
    assert.ok(observation.message.deletedAt instanceof Date);
    assert.strictEqual(
      observation.message.author.id,
      created.platformAccount.id,
    );
    assert.strictEqual(
      observation.message.author.user.id,
      created.platformAccount.userId,
    );
  }
  assert.ok(observations.every(({ generationId }) => generationId === null));

  const unknownId = `unknown-delete-${randomUUID()}`;
  await harness.messageService.deleteMessages(
    "cli",
    [unknownId],
    created.channel.id,
    { observed: true },
  );
  await harness.messageService.deleteMessages(
    "cli",
    [unknownId],
    created.channel.id,
    { observed: true },
  );
  const unknownDeleteEvents = await prisma.observation.findMany({
    where: { platform: "cli", platformMessageId: unknownId },
  });
  assert.strictEqual(unknownDeleteEvents.length, 1);
  assert.strictEqual(unknownDeleteEvents[0].snapshotContent, null);
  const lateUnknown = await harness.messageService.saveMessage({
    ...original,
    platformMessageId: unknownId,
  });
  assert.strictEqual(lateUnknown.changed, false);
  assert.ok(lateUnknown.message.deletedAt);
});

test("soft deletion preserves references and hides messages from current queries", async (t) => {
  for (const mode of ["single", "batch", "channel"]) {
    await t.test(mode, async () => {
      const harness = createHarness({
        generateTextFn: async () => fakeTextResult("reply"),
      });
      const channel = await harness.activate();
      const original = await harness.channel.send({
        content: "retained content",
      });
      const attachments = [
        { name: "example.txt", text: "retained attachment" },
      ];
      const generation = await harness.generationRepository.create({
        channelId: channel.id,
        status: "PROCESSING",
      });
      const created = await harness.messageService.saveMessage(
        original,
        generation.id,
        attachments,
        { kind: "SENT" },
      );
      const memory = await prisma.memory.create({
        data: {
          userId: created.platformAccount.userId,
          messageId: created.message.id,
          content: "retained memory",
          category: "fact",
        },
      });
      const deleteMessage = () => {
        if (mode === "single") {
          return harness.messageService.deleteMessage(
            "cli",
            original.platformMessageId,
          );
        }
        if (mode === "batch") {
          return harness.messageService
            .deleteMessages(
              "cli",
              [original.platformMessageId],
              created.channel.id,
            )
            .then(({ deletedCount }) => deletedCount);
        }
        return harness.messageService.deleteMessagesByChannel(
          created.channel.id,
        );
      };

      assert.strictEqual(await deleteMessage(), mode === "single" ? true : 1);
      assert.strictEqual(await deleteMessage(), mode === "single" ? false : 0);
      const retained = await prisma.message.findUnique({
        where: { id: created.message.id },
        include: {
          observations: { orderBy: { id: "asc" } },
          memories: true,
          author: true,
        },
      });
      assert.ok(retained.deletedAt instanceof Date);
      assert.strictEqual(retained.content, original.content);
      assert.strictEqual(retained.attachmentsJson, JSON.stringify(attachments));
      assert.strictEqual(retained.author.id, created.platformAccount.id);
      assert.strictEqual(retained.memories[0].id, memory.id);
      assert.deepStrictEqual(
        retained.observations.map(({ kind }) => kind),
        ["SENT"],
      );
      assert.ok(
        retained.observations.every(
          (observation) =>
            observation.snapshotAttachmentsJson === JSON.stringify(attachments),
        ),
      );

      const repo = harness.messageRepository;
      assert.strictEqual(await repo.findById(created.message.id), null);
      assert.strictEqual(
        await repo.findByPlatformId("cli", original.platformMessageId),
        null,
      );
      assert.deepStrictEqual(
        await repo.findManyByPlatformIds("cli", [original.platformMessageId]),
        [],
      );
      assert.deepStrictEqual(await repo.getHistory(created.channel.id), []);
      assert.deepStrictEqual(
        await repo.getHistoryByPlatformChannelId(
          "cli",
          original.platformChannelId,
        ),
        [],
      );
      assert.deepStrictEqual(await repo.findByGenerationId(generation.id), []);

      await assert.rejects(
        harness.generationRepository.recordInputWithMessages(generation.id, {
          inputMessages: [original.content],
          messageIds: [created.message.id, 2147483647],
        }),
        /one or more messages are missing/,
      );
      assert.strictEqual(
        (await harness.generationRepository.findById(generation.id)).input,
        null,
      );
    });
  }
});

test("failed input stays pending without character speech and joins new input on recovery", async () => {
  const modelRequests = [];
  const harness = createHarness({
    generateTextFn: async (request) => {
      modelRequests.push(request);
      if (modelRequests.length === 1)
        throw new Error("synthetic model failure");
      return fakeTextResult("## messages\nrecovered reply");
    },
  });
  const input = createUserMessage(harness, {
    id: `failed-user-message-${randomUUID()}`,
    content: "실패 테스트",
  });
  await harness.messageService.saveMessage(input);

  await harness.executeChat();

  const channel = await prisma.channel.findUnique({
    where: {
      platform_platformId: {
        platform: "cli",
        platformId: harness.channel.platformChannelId,
      },
    },
  });
  const generation = await prisma.generation.findFirst({
    where: { channelId: channel.id },
    orderBy: { id: "desc" },
  });

  assert.strictEqual(generation.status, "FAILED");
  assert.strictEqual(generation.output, null);
  assert.strictEqual(harness.sentMessages.length, 0);
  assert.equal(
    await prisma.message.count({
      where: { generationId: generation.id, isBot: true },
    }),
    0,
  );
  assert.equal(
    await prisma.observation.count({
      where: { generationId: generation.id, kind: "SENT" },
    }),
    0,
  );
  assert.strictEqual(
    await prisma.conversationState.count({ where: { channelId: channel.id } }),
    0,
  );

  const nextInput = createUserMessage(harness, {
    id: randomUUID(),
    content: "다시 답해줘",
  });
  await harness.messageService.saveMessage(nextInput);
  await harness.executeChat();

  const recovered = await prisma.generation.findFirst({
    where: { channelId: channel.id },
    orderBy: { id: "desc" },
  });
  assert.strictEqual(recovered.status, "COMPLETED");
  assert.deepStrictEqual(
    JSON.parse(recovered.input).messages.map((message) => message.content),
    [input.content, nextInput.content],
  );
  for (const content of [input.content, nextInput.content]) {
    assert.ok(hasObservation(modelRequests[1].messages, "user", content));
  }
  assert.strictEqual(harness.sentMessages.at(-1), "recovered reply");
  const history = await harness.historyService.fetchHistoryData(
    channel.id,
    harness.botId,
  );
  assert.deepStrictEqual(history.inputMessages, []);
});

test("chat pipeline preserves cancellation before the model call", async () => {
  let modelCalled = false;
  const harness = createHarness({
    generateTextFn: async () => {
      modelCalled = true;
      return fakeTextResult("## messages\n호출되면 안 됨");
    },
  });
  harness.eventBus.on(AppEvents.GenerationStarted, async ({ generation }) => {
    await harness.generationRepository.updateStatus(generation.id, "CANCELLED");
  });
  const input = createUserMessage(harness, {
    id: `cancelled-user-message-${randomUUID()}`,
    content: "취소 테스트",
  });
  await harness.messageService.saveMessage(input);

  await harness.executeChat();

  const channel = await prisma.channel.findUnique({
    where: {
      platform_platformId: {
        platform: "cli",
        platformId: harness.channel.platformChannelId,
      },
    },
  });
  const generation = await prisma.generation.findFirst({
    where: { channelId: channel.id },
    orderBy: { id: "desc" },
  });

  assert.strictEqual(modelCalled, false);
  assert.strictEqual(generation.status, "CANCELLED");
  assert.deepStrictEqual(harness.sentMessages, []);
});

test("chat pipeline aborts an in-flight generation when interrupted", async () => {
  let releaseFirst;
  const firstBlocked = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let modelCallCount = 0;

  const harness = createHarness({
    generateTextFn: async () => {
      modelCallCount += 1;
      if (modelCallCount === 1) {
        await firstBlocked;
        return fakeTextResult("## messages\n첫 응답");
      }

      return fakeTextResult("## messages\n두 번째 응답");
    },
  });

  const firstInput = createUserMessage(harness, {
    id: `abort-first-${randomUUID()}`,
    content: "먼저 이 메시지",
  });
  await harness.messageService.saveMessage(firstInput);

  const firstRun = harness.executeChat();

  await new Promise((resolve) => {
    const interval = setInterval(() => {
      if (modelCallCount === 1) {
        clearInterval(interval);
        resolve();
      }
    }, 10);
  });

  const channel = await prisma.channel.findUnique({
    where: {
      platform_platformId: {
        platform: "cli",
        platformId: harness.channel.platformChannelId,
      },
    },
  });

  harness.generationAbortRegistry.abortChannel(channel.id);
  await harness.generationRepository.cancelProcessing(channel.id);
  releaseFirst();
  await firstRun;

  const secondInput = createUserMessage(harness, {
    id: `abort-second-${randomUUID()}`,
    content: "두 번째 메시지",
  });
  await harness.messageService.saveMessage(secondInput);
  await harness.executeChat();

  const generations = await prisma.generation.findMany({
    where: { channelId: channel.id },
    orderBy: { id: "asc" },
  });

  assert.strictEqual(generations.length, 2);
  assert.strictEqual(generations[0].status, "CANCELLED");
  assert.strictEqual(generations[1].status, "COMPLETED");
  assert.deepStrictEqual(harness.sentMessages, ["두 번째 응답"]);
});

test("message delivery splits long text within the transport limit and stores original output separately", async () => {
  const original = "가".repeat(4600);
  const h = createHarness({
    generateTextFn: async () =>
      fakeTextResult(`## messages\n${original}[BREAK]마지막`),
  });
  const channel = await h.activate();
  await h.receive("CREATE", {
    message: createUserMessage(h, {
      id: randomUUID(),
      content: "long reply please",
    }),
  });
  await h.flush();
  assert.deepEqual(
    h.sentMessages.map((text) => text.length),
    [1900, 1900, 800, 3],
  );
  assert.equal(h.sentMessages.slice(0, -1).join(""), original);
  const generation = await prisma.generation.findFirst({
    where: { channelId: channel.id },
  });
  assert.equal(generation.status, "COMPLETED");
  assert.deepEqual(JSON.parse(generation.output), [original, "마지막"]);
  const messages = await prisma.message.findMany({
    where: { generationId: generation.id, isBot: true },
    orderBy: { id: "asc" },
  });
  assert.deepEqual(
    messages.map((message) => message.content),
    h.sentMessages,
  );
  const observations = await prisma.observation.findMany({
    where: { generationId: generation.id, kind: "SENT" },
    orderBy: { id: "asc" },
  });
  assert.deepEqual(
    observations.map((observation) => observation.snapshotContent),
    h.sentMessages,
  );
});

test("message delivery sends oversized code as independently fenced messages", async () => {
  const body = "const n = 1;\n" + "x".repeat(4500) + "\n  done();\n";
  const original = `\`\`\`js\n${body}\`\`\``;
  const h = createHarness({
    generateTextFn: async () => fakeTextResult(`## messages\n${original}`),
  });
  const channel = await h.activate();
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "code please" }),
  });
  await h.flush();
  assert.ok(h.sentMessages.length > 1);
  assert.ok(
    h.sentMessages.every(
      (text) =>
        text.length <= 1900 &&
        text.startsWith("```js\n") &&
        text.endsWith("\n```"),
    ),
  );
  assert.equal(h.sentMessages.map((text) => text.slice(6, -4)).join(""), body);
  const generation = await prisma.generation.findFirst({
    where: { channelId: channel.id },
  });
  assert.equal(generation.status, "COMPLETED");
  assert.deepEqual(JSON.parse(generation.output), [original]);
});

test("disabled humanize still splits long messages and preserves model bubble order", async () => {
  const original = "x".repeat(70);
  const h = createHarness({
    humanize: { enabled: false },
    messages: { maxLength: 32 },
    generateTextFn: async () =>
      fakeTextResult(`## messages\n${original}[BREAK]second`),
  });
  const channel = await h.activate();
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "disabled" }),
  });
  await h.flush();
  assert.deepEqual(h.sentMessages, [
    "x".repeat(32),
    "x".repeat(32),
    "x".repeat(6),
    "second",
  ]);
  const generation = await prisma.generation.findFirst({
    where: { channelId: channel.id },
  });
  assert.equal(generation.status, "COMPLETED");
  assert.deepEqual(JSON.parse(generation.output), [original, "second"]);
});

test("disabled humanize delivers text beyond the transport limit successfully", async () => {
  const original = "x".repeat(2001);
  const h = createHarness({
    humanize: { enabled: false },
    generateTextFn: async () => fakeTextResult(`## messages\n${original}`),
  });
  const channel = await h.activate();
  await h.receive("CREATE", {
    message: createUserMessage(h, {
      id: randomUUID(),
      content: "disabled oversized",
    }),
  });
  await h.flush();
  const generation = await prisma.generation.findFirst({
    where: { channelId: channel.id },
  });
  assert.equal(generation.status, "COMPLETED");
  assert.deepEqual(JSON.parse(generation.output), [original]);
  assert.deepEqual(h.sentMessages, ["x".repeat(1900), "x".repeat(101)]);
  const messages = await prisma.message.findMany({
    where: { generationId: generation.id, isBot: true },
    orderBy: { id: "asc" },
  });
  assert.deepEqual(
    messages.map((message) => message.content),
    h.sentMessages,
  );
});

test("interruption during a split chunk stops subsequent chunks and stores confirmed delivery", async () => {
  const started = deferred();
  const release = deferred();
  const original = "x".repeat(4500);
  const h = createHarness({
    generateTextFn: async () => fakeTextResult(`## messages\n${original}`),
  });
  const channel = await h.activate();
  const send = h.channel.send;
  let first = true;
  h.channel.send = async (options) => {
    if (first) {
      first = false;
      started.resolve();
      await release.promise;
    }
    return send(options);
  };
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "first turn" }),
  });
  const sending = h.flush();
  await started.promise;
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "interrupt" }),
  });
  release.resolve();
  await sending;
  assert.deepEqual(h.sentMessages, ["x".repeat(1900)]);
  const generation = await prisma.generation.findFirst({
    where: { channelId: channel.id },
  });
  assert.equal(generation.status, "CANCELLED");
  assert.deepEqual(JSON.parse(generation.output), [original]);
  const messages = await prisma.message.findMany({
    where: { generationId: generation.id, isBot: true },
  });
  assert.deepEqual(
    messages.map((message) => message.content),
    h.sentMessages,
  );
  assert.equal(
    await prisma.conversationState.count({ where: { channelId: channel.id } }),
    0,
  );
});

for (const original of ["", "x".repeat(4000)]) {
  test(`image tag policy delivers generated images with ${original.length} text characters`, async (t) => {
    const imageId = randomUUID().replaceAll("-", "").slice(0, 8);
    const filename = `${imageId}.png`;
    const imagePath = path.join(workspaceRoot, "content", "image", filename);
    await fs.mkdir(path.dirname(imagePath), { recursive: true });
    await fs.writeFile(imagePath, "test image attachment", { flag: "wx" });
    t.after(() => fs.rm(imagePath, { force: true }));
    const h = createHarness({
      generateTextFn: async () => ({
        ...fakeTextResult(`## messages\n${original}`),
        steps: [{ toolResults: [{ output: { imageId } }] }],
      }),
    });
    const channel = await h.activate();
    const imageGeneration = await prisma.generation.create({
      data: {
        characterId: "fixture",
        channelId: channel.id,
        type: "IMAGE",
        prompt: "minimal",
        status: "COMPLETED",
        output: filename,
      },
    });
    const payloads = [];
    const send = h.channel.send;
    h.channel.send = async (options) => {
      payloads.push(options);
      return send(options);
    };
    await h.receive("CREATE", {
      message: createUserMessage(h, {
        id: randomUUID(),
        content: "image please",
      }),
    });
    await h.flush();
    assert.deepEqual(
      h.sentMessages.map((text) => text.length),
      original ? [1900, 1900, 200] : [0],
    );
    assert.ok(payloads.slice(0, -1).every((payload) => !payload.files));
    assert.deepEqual(payloads.at(-1).files, [{ path: imagePath }]);
    const generation = await prisma.generation.findFirst({
      where: { channelId: channel.id, type: "CHAT" },
    });
    assert.equal(generation.status, "COMPLETED");
    assert.deepEqual(JSON.parse(generation.output), [
      `${original}\n[IMAGE:${imageId}]`.trim(),
    ]);
    const messages = await prisma.message.findMany({
      where: { generationId: generation.id, isBot: true },
      orderBy: { id: "asc" },
    });
    assert.deepEqual(
      messages.map((message) => message.content),
      h.sentMessages,
    );
    assert.deepEqual(JSON.parse(messages.at(-1).attachmentsJson), [
      {
        type: "generated_image",
        imageId,
        filename,
        generationId: imageGeneration.id,
      },
    ]);
  });
}

test("observed identities and raw mentions survive storage while model and member tools share names", async () => {
  const participants = [
    {
      id: "111111111111111111",
      handle: "alice",
      displayName: "global A",
      nickname: "하늘",
      status: "online",
      activities: ["Minecraft"],
    },
    {
      id: "222222222222222222",
      handle: "bob",
      displayName: "global B",
      nickname: "하늘",
      status: "unknown",
      activities: [],
    },
  ];
  let lookupId;
  const h = createHarness({
    participantSource: {
      getProfiles: async (_channel, ids) =>
        participants.filter((p) => ids.includes(p.id)),
      listMembers: async () => ({ profiles: participants, source: "test" }),
      getStatus: async (_channel, id) => {
        lookupId = id;
        return participants.find((p) => p.id === id);
      },
    },
    generateTextFn: async (request) => {
      const observations = request.messages.filter((m) =>
        /#\d+ /.test(m.content),
      );
      assert.equal(observations.length, 2);
      assert.ok(observations.every((m) => m.role === "user"));
      assert.match(
        observations[0].content,
        /하늘 \(@alice\)\n#1 hello @하늘 \(@bob\)$/,
      );
      assert.match(observations[1].content, /하늘 \(@bob\)\n#2 hi$/);
      const status = await request.tools.get_member_status.execute(
        { user: "alice" },
        { toolCallId: "status" },
      );
      assert.equal(status.name, "하늘 (@alice)");
      assert.equal(status.status, "online");
      const ambiguous = await request.tools.get_member_status.execute(
        { user: "하늘" },
        { toolCallId: "ambiguous" },
      );
      assert.equal(ambiguous.error, "ambiguous");
      const list = await request.tools.list_members.execute(
        {},
        { toolCallId: "list" },
      );
      assert.equal(list.complete, false);
      assert.deepEqual(
        list.members.map((p) => p.username),
        ["alice", "bob"],
      );
      assert.doesNotMatch(
        JSON.stringify([list, status, ambiguous]),
        /111111111111111111|222222222222222222/,
      );
      return fakeTextResult("## messages\nhello");
    },
  });
  for (const [index, participant] of participants.entries()) {
    const input = createUserMessage(h, {
      id: randomUUID(),
      content: index ? "hi" : "hello <@222222222222222222>",
    });
    input.platformServerId = "test-server";
    input.author = {
      platformUserId: participant.id,
      handle: participant.handle,
      displayName: participant.displayName,
      isBot: false,
    };
    await h.messageService.saveMessage(input);
  }
  await h.executeChat();
  assert.equal(lookupId, participants[0].id);
  assert.deepEqual(h.sentMessages, ["hello"]);
  const original = await prisma.message.findFirst({
    where: {
      platform: "cli",
      channel: { platformId: h.channel.platformChannelId },
      isBot: false,
    },
    orderBy: { id: "asc" },
  });
  assert.equal(original.content, "hello <@222222222222222222>");
  const generation = await prisma.generation.findFirst({
    where: { channelId: original.channelId },
    orderBy: { id: "desc" },
  });
  assert.equal(generation.status, "COMPLETED");
  const snapshots = JSON.parse(generation.input).observationSnapshot
    .observations;
  assert.deepEqual(
    snapshots.map((e) => e.authorHandle),
    ["alice", "bob"],
  );
});

test("typed policies persist bases, replace temporary overrides and expire after restart", async () => {
  const { PolicyRepository } = await import(
    "../../src/repositories/PolicyRepository.js"
  );
  const { resolvePolicy } = await import("../../src/policies/Policy.js");
  const repository = new PolicyRepository("fixture");
  const platformServerId = randomUUID();
  const context = {
    platform: "discord",
    platformServerId,
    type: "conversation",
  };
  const request = {
    ...context,
    scope: "server",
    targetId: platformServerId,
    updatedBy: "admin",
  };
  const chain = [{ scope: request.scope, targetId: request.targetId }];
  await repository.set({ ...request, effect: "allow" });
  await repository.set({
    ...request,
    effect: "deny",
    expiresAt: new Date("2026-11-02T01:00:00Z"),
  });
  let [saved] = await repository.list(context);
  assert.equal(saved.effect, "allow");
  assert.equal(saved.temporaryEffect, "deny");
  assert.equal(saved.updatedBy, "admin");
  await repository.set({
    ...request,
    effect: "allow",
    expiresAt: new Date("2026-11-02T03:00:00Z"),
  });
  [saved] = await repository.list(context);
  assert.equal(saved.expiresAt.toISOString(), "2026-11-02T03:00:00.000Z");
  assert.equal((await repository.list(context)).length, 1);
  const status = resolvePolicy({
    policies: await new PolicyRepository("fixture").list(context),
    type: context.type,
    chain,
    now: new Date("2026-11-02T03:00:00Z"),
  });
  assert.equal(status.allowed, true);
  assert.equal(status.source.temporary, false);
  assert.deepEqual(
    await repository.list({ ...context, platformServerId: randomUUID() }),
    [],
  );
  await repository.set({ ...request, effect: "deny" });
  [saved] = await repository.list(context);
  assert.equal(saved.effect, "deny");
  assert.equal(saved.temporaryEffect, null);
  assert.equal(saved.expiresAt, null);
  await repository.remove(request);
  assert.deepEqual(await repository.list(context), []);
});

test("policies isolate types and platforms and support serverless contexts", async () => {
  const { PolicyRepository } = await import(
    "../../src/repositories/PolicyRepository.js"
  );
  const repository = new PolicyRepository("fixture");
  const targetId = randomUUID();
  const platformServerId = randomUUID();
  const subject = {
    type: "conversation",
    scope: "channel",
    targetId,
    updatedBy: "operator",
  };
  const discordContext = {
    platform: "discord",
    platformServerId,
    type: "conversation",
  };
  const profileContext = { ...discordContext, type: "profile.view" };
  await repository.set({ ...subject, ...discordContext, effect: "allow" });
  await repository.set({ ...subject, ...profileContext, effect: "deny" });
  await repository.set({ ...subject, platform: "cli", effect: "deny" });
  await repository.set({ ...subject, platform: "other", effect: "allow" });
  const cliContext = { platform: "cli", type: "conversation" };
  const [cli] = await repository.list(cliContext);
  assert.equal(cli.effect, "deny");
  assert.equal(cli.platformServerId, null);
  const [discord] = await repository.list(discordContext);
  assert.equal(discord.effect, "allow");
  const [profile] = await repository.list(profileContext);
  assert.equal(profile.effect, "deny");
  assert.deepEqual(
    await repository.list({ platform: "discord", type: "conversation" }),
    [],
  );
  await repository.remove({ ...subject, platform: "cli" });
  assert.deepEqual(await repository.list(cliContext), []);
  assert.equal((await repository.list(discordContext)).length, 1);
  assert.equal(
    (await repository.list({ platform: "other", type: "conversation" })).length,
    1,
  );
  await repository.remove({ ...subject, platform: "discord" });
  assert.deepEqual(await repository.list(discordContext), []);
  assert.equal(
    (await repository.list(profileContext)).length,
    1,
    "Inheritance removes only the selected policy type",
  );
  await assert.rejects(
    repository.remove({ scope: "channel", targetId }),
    /requires platform/,
  );
  await assert.rejects(
    repository.remove({ platform: "discord", scope: "channel", targetId }),
    /type/,
  );
  await assert.rejects(repository.list({}), /Platform and policy type/);
  await assert.rejects(repository.list({ platform: "discord" }), /policy type/);
  await assert.rejects(
    repository.set({ ...subject, platform: "cli", effect: "unknown" }),
    /must be allow or deny/,
  );
});

async function discordConversationHarness(options = {}) {
  const { ChannelType } = await import("discord.js");
  const { PolicyRepository } = await import(
    "../../src/repositories/PolicyRepository.js"
  );
  const { DiscordPolicyService } = await import(
    "../../src/platforms/discord/policy/DiscordPolicyService.js"
  );
  const h = createHarness({
    humanize: { enabled: false },
    generateTextFn: async () => fakeTextResult("## messages\nreply"),
    ...options,
  });
  const guildId = randomUUID();
  const rawChannel = {
    id: h.channel.platformChannelId,
    guildId,
    type: ChannelType.GuildText,
    parentId: randomUUID(),
  };
  const originalSend = h.channel.send;
  h.channel.platform = "discord";
  h.channel.send = async (payload) => ({
    ...(await originalSend(payload)),
    platform: "discord",
    platformServerId: guildId,
  });
  let time = new Date("2026-11-02T00:00:00Z");
  const service = new DiscordPolicyService({
    client: {
      channels: {
        cache: new Map([[rawChannel.id, rawChannel]]),
        fetch: async () => rawChannel,
      },
    },
    repository: new PolicyRepository("fixture"),
    channelRepository: new ChannelRepository(),
    now: () => time,
  });
  const conversationPolicy = {
    isEnabled: (channel) => service.isAllowed(channel, "conversation"),
  };
  h.messageHandler.conversationPolicy = conversationPolicy;
  h.chatFlow.conversationPolicy = conversationPolicy;
  h.messageHandler.conversationBuffer.clear = () => {
    h.bufferedRequests.length = 0;
  };
  service.reconcile = () =>
    h.conversationSession.closeChannels({
      policy: h.messageHandler.conversationPolicy,
      buffer: h.messageHandler.conversationBuffer,
    });
  return {
    ...h,
    service,
    rawChannel,
    guildId,
    setPolicyTime: (value) => {
      time = new Date(value);
    },
    configure: (state, hours = null) =>
      service.configure({
        guildId,
        type: "conversation",
        scope: "server",
        channel: null,
        state,
        hours,
        updatedBy: "admin",
      }),
    message: (content) => ({
      ...createUserMessage(h, { id: randomUUID(), content }),
      platform: "discord",
      platformServerId: guildId,
    }),
  };
}

test("Discord policy registers inherited channels, ignores disabled input and preserves only stored edits/deletions", async () => {
  const h = await discordConversationHarness();
  const ignored = h.message("never stored");
  await h.receive("CREATE", { message: ignored });
  assert.equal(
    await h.messageRepository.findByPlatformId(
      "discord",
      ignored.platformMessageId,
    ),
    null,
  );
  assert.equal(
    await prisma.channel.count({
      where: { platformId: h.channel.platformChannelId },
    }),
    0,
  );
  await h.configure("allow");
  const original = h.message("accepted");
  await h.receive("CREATE", { message: original });
  const stored = await h.messageRepository.findByPlatformId(
    "discord",
    original.platformMessageId,
  );
  assert.ok(stored.channelId);
  assert.equal(h.bufferedRequests.length, 1);
  await h.configure("deny");
  assert.equal(h.bufferedRequests.length, 0);
  const off = h.message("off input");
  await h.receive("CREATE", { message: off });
  await h.receive("UPDATE", {
    platformMessageId: "unknown",
    loadMessage: () => assert.fail("Unknown disabled edits must not fetch"),
  });
  await h.receive("UPDATE", {
    message: { ...original, content: "edited while off", editedAt: new Date() },
  });
  assert.equal(
    (
      await h.messageRepository.findByPlatformId(
        "discord",
        original.platformMessageId,
      )
    ).content,
    "edited while off",
  );
  assert.equal(
    await prisma.observation.count({
      where: { channelId: stored.channelId, kind: "EDIT" },
    }),
    0,
  );
  await h.receive("DELETE", {
    platformMessageIds: [original.platformMessageId],
  });
  assert.ok(
    (await prisma.message.findUnique({ where: { id: stored.id } })).deletedAt,
  );
  await h.configure("allow");
  await h.receive("CREATE", { message: h.message("new input") });
  await h.flush();
  assert.deepEqual(h.sentMessages, ["reply"]);
  assert.equal(
    await h.messageRepository.findByPlatformId(
      "discord",
      off.platformMessageId,
    ),
    null,
  );
  const generation = await prisma.generation.findFirst({
    where: { channelId: stored.channelId },
    orderBy: { createdAt: "desc" },
  });
  assert.equal(generation.status, "COMPLETED");
  assert.doesNotMatch(generation.input, /off input|never stored/);
});

test("Discord disable aborts an in-flight model and never delivers its late result", async () => {
  let started;
  const modelStarted = new Promise((resolve) => {
    started = resolve;
  });
  let finish;
  let signal;
  const h = await discordConversationHarness({
    generateTextFn: async (request) => {
      signal = request.abortSignal;
      started();
      return new Promise((resolve) => {
        finish = () => resolve(fakeTextResult("## messages\nlate result"));
      });
    },
  });
  await h.configure("allow");
  await h.receive("CREATE", { message: h.message("start generation") });
  const execution = h.flush();
  await modelStarted;
  await h.configure("deny");
  assert.equal(signal.aborted, true);
  finish();
  await execution;
  assert.deepEqual(h.sentMessages, []);
  const record = await prisma.channel.findUnique({
    where: {
      platform_platformId: {
        platform: "discord",
        platformId: h.channel.platformChannelId,
      },
    },
  });
  const generation = await prisma.generation.findFirst({
    where: { channelId: record.id },
  });
  assert.equal(generation.status, "CANCELLED");
  assert.equal(
    h.conversationSession.isWatching(h.conversationSession.key(h.channel)),
    false,
  );
});

test("Discord expiry cancels a silent result without advancing completed state", async () => {
  const h = await discordConversationHarness({
    generateTextFn: async () => {
      h.setPolicyTime("2026-11-02T01:00:00Z");
      return fakeTextResult("## messages\n");
    },
  });
  await h.configure("allow", 1);
  await h.receive("CREATE", { message: h.message("accepted before expiry") });
  await h.flush();
  const record = await prisma.channel.findUnique({
    where: {
      platform_platformId: {
        platform: "discord",
        platformId: h.channel.platformChannelId,
      },
    },
  });
  const generation = await prisma.generation.findFirst({
    where: { channelId: record.id },
  });
  assert.equal(generation.status, "CANCELLED");
  assert.equal(
    await prisma.conversationState.count({ where: { channelId: record.id } }),
    0,
  );
  assert.deepEqual(h.sentMessages, []);
});

test("expired Discord activation stops buffered work and the runtime timer reconciles without new input", async (t) => {
  const h = await discordConversationHarness({
    generateTextFn: () => assert.fail("Expired buffer must not generate"),
  });
  await h.configure("allow", 1);
  await h.receive("CREATE", { message: h.message("waiting") });
  assert.equal(h.bufferedRequests.length, 1);
  const pending = h.bufferedRequests[0];
  h.setPolicyTime("2026-11-02T01:00:00Z");
  await h.chatFlow.execute(pending);
  assert.deepEqual(h.sentMessages, []);
  // Exercise the timer against a fresh live turn, with the persisted deadline already elapsed.
  await begin(h.conversationSession, h.channel, (await h.activate()).id);
  let reconciled;
  const stopped = new Promise((resolve, reject) => {
    const timeout = setTimeout(
      () => reject(new Error("Reconciliation timer did not run")),
      5000,
    );
    reconciled = () => {
      clearTimeout(timeout);
      resolve();
    };
  });
  h.service.start(async () => {
    await h.conversationSession.closeChannels({
      policy: h.messageHandler.conversationPolicy,
      buffer: h.messageHandler.conversationBuffer,
    });
    reconciled();
  });
  t.after(() => h.service.close());
  await stopped;
  assert.equal(h.bufferedRequests.length, 0);
  assert.equal(
    h.conversationSession.isWatching(h.conversationSession.key(h.channel)),
    false,
  );
});

test("decision ignore preserves observations without consuming generation input; respond uses the latest batch", async (t) => {
  const requests = [];
  const states = [];
  const h = createHarness({
    generateTextFn: async (request) => {
      requests.push(request);
      return fakeTextResult("## messages\n답변이야");
    },
  });
  const channelRecord = await h.activate();
  const { buffer, decideNow } = await attachDecision(h, async (request) => {
    states.push(request.state);
    return fakeDecisionResult(states.length === 1 ? "ignore" : "respond");
  });
  t.after(() => buffer.clearAll());
  const first = createUserMessage(h, {
    id: randomUUID(),
    content: "친구끼리 하는 이야기",
  });
  await h.receive("CREATE", { message: first });
  await decideNow();
  assert.equal(requests.length, 0);
  assert.equal(h.sentMessages.length, 0);
  const unhandled = await h.observationRepository.snapshot(channelRecord.id);
  assert.equal(unhandled.fromExclusive, 0);
  const ignored = await prisma.generation.findFirst({
    where: { channelId: channelRecord.id, type: "DECISION" },
  });
  assert.equal(ignored.status, "COMPLETED");
  assert.equal(ignored.prompt, "minimal");
  assert.equal(JSON.parse(ignored.output).action, "ignore");
  assert.deepEqual(JSON.parse(ignored.metadata).application, {
    applied: true,
    reason: null,
  });
  const apiRequest = JSON.parse(ignored.apiRequest);
  assert.equal(apiRequest.provider, "gateway");
  assert.equal(apiRequest.model, "parallel/parallel-decisions-fast");
  assert.ok(apiRequest.questions.action.instructions);
  assert.equal(JSON.parse(ignored.apiResponse).usage.inputTokens, 123);
  assert.deepEqual(JSON.parse(ignored.metadata).usage, {
    inputTokens: 123,
    outputTokens: 0,
    totalTokens: 123,
  });
  assert.deepEqual(
    JSON.parse(ignored.input).state,
    JSON.parse(JSON.stringify(states[0])),
  );
  assert.equal(
    JSON.parse(ignored.input).throughObservationId,
    unhandled.throughInclusive,
  );
  assert.equal(ignored.sentAt, null);
  assert.doesNotMatch(ignored.apiRequest, /apiKey|Bearer|fixture-key/);
  assert.ok(
    unhandled.observations.every(
      (observation) => observation.generationId === null,
    ),
  );
  assert.ok(
    unhandled.observations.some(
      (e) => e.platformMessageId === first.platformMessageId,
    ),
  );
  const second = createUserMessage(h, {
    id: randomUUID(),
    content: "너도 의견을 말해줘",
  });
  await h.receive("CREATE", { message: second });
  await decideNow();
  const [history, pending] = states[1].messages;
  assert.match(history.content, /친구끼리 하는 이야기$/);
  assert.equal(history.tags, undefined);
  assert.match(pending.content, /너도 의견을 말해줘$/);
  assert.deepEqual(pending.tags, ["새 입력"]);
  assert.equal(requests.length, 1);
  assert.match(JSON.stringify(requests[0].messages), /친구끼리 하는 이야기/);
  assert.match(JSON.stringify(requests[0].messages), /너도 의견을 말해줘/);
  assert.deepEqual(h.sentMessages, ["답변이야"]);
  assert.equal(
    await prisma.generation.count({
      where: {
        channelId: channelRecord.id,
        type: "DECISION",
        status: "COMPLETED",
      },
    }),
    2,
  );
  const handled = await h.observationRepository.snapshot(channelRecord.id);
  assert.ok(handled.fromExclusive >= unhandled.throughInclusive);
  const nextContext = await h.observationRepository.decisionContext(
    channelRecord.id,
    h.botId,
    1,
  );
  assert.ok(nextContext.lastSentId);
  assert.ok(
    nextContext.observations.some(
      (e) => e.id === nextContext.lastSentId && e.kind === "SENT",
    ),
  );
  const foreign = new ObservationRepository({ get: () => "another-character" });
  assert.deepEqual(
    (await foreign.decisionContext(channelRecord.id, h.botId, 20)).observations,
    [],
  );
});

test("a direct conversation rechecks the same input with the dedicated prompt", async (t) => {
  const requests = [];
  const h = createHarness({
    generateTextFn: async () => fakeTextResult("## messages\n답변이야"),
  });
  h.channel.isDirect = true;
  await h.activate();
  const { buffer, decideNow } = await attachDecision(h, async (request) => {
    requests.push(request);
    return fakeDecisionResult(requests.length === 1 ? "wait" : "respond");
  });
  t.after(() => buffer.clearAll());

  const message = createUserMessage(h, {
    id: randomUUID(),
    content: "질문이 있어",
  });
  await h.receive("CREATE", { message });
  await decideNow();
  assert.equal(h.sentMessages.length, 0);
  await decideNow();

  const [initial, recheck] = requests;
  assert.equal(initial.state.isDirect, true);
  assert.match(initial.questions.action.criteria.respond, /1:1/);
  assert.deepEqual(
    recheck.questions.action.criteria,
    initial.questions.action.criteria,
  );
  assert.match(recheck.questions.action.instructions, /직전 판단은 wait였다/);
  assert.equal(recheck.state.recheckCount, 1);
  assert.deepEqual(recheck.state.messages, initial.state.messages);
  assert.deepEqual(h.sentMessages, ["답변이야"]);
});

test("a stale successful Decision is persisted without creating a chat or consuming observations", async (t) => {
  const h = createHarness({
    generateTextFn: async () => {
      throw new Error("must not generate");
    },
  });
  const channelRecord = await h.activate();
  let entered, finish;
  const called = new Promise((resolve) => {
    entered = resolve;
  });
  const { buffer, decideNow } = await attachDecision(h, async () => {
    entered();
    return await new Promise((resolve) => {
      finish = resolve;
    });
  });
  t.after(() => buffer.clearAll());
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "첫 질문" }),
  });
  const deciding = decideNow();
  await called;
  const pending = await prisma.generation.findFirst({
    where: { channelId: channelRecord.id, type: "DECISION" },
  });
  assert.equal(pending.status, "PROCESSING");
  assert.ok(JSON.parse(pending.apiRequest).questions.action);
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "정정한 질문" }),
  });
  finish(fakeDecisionResult("respond"));
  await deciding;
  const record = await h.generationRepository.findById(pending.id);
  assert.equal(record.status, "COMPLETED");
  assert.equal(JSON.parse(record.output).action, "respond");
  assert.deepEqual(JSON.parse(record.metadata).application, {
    applied: false,
    reason: "new_input",
  });
  assert.equal(
    await prisma.generation.count({
      where: { channelId: channelRecord.id, type: "CHAT" },
    }),
    0,
  );
  assert.equal(
    (await h.observationRepository.snapshot(channelRecord.id)).fromExclusive,
    0,
  );
});

for (const reason of ["failed", "timeout", "cancelled"]) {
  test(`Decision ${reason} persists its terminal status without consuming input`, async (t) => {
    const h = createHarness({
      generateTextFn: async () => {
        throw new Error("must not generate");
      },
    });
    const channelRecord = await h.activate();
    let entered;
    const called = new Promise((resolve) => {
      entered = resolve;
    });
    const { buffer, decideNow } = await attachDecision(
      h,
      async ({ abortSignal }) => {
        entered();
        if (reason === "cancelled")
          return await new Promise((_resolve, reject) => {
            abortSignal.addEventListener(
              "abort",
              () => reject(abortSignal.reason),
              { once: true },
            );
          });
        if (reason === "timeout")
          throw new DOMException("timeout", "TimeoutError");
        throw new Error("provider failed");
      },
    );
    t.after(() => buffer.clearAll());
    await h.receive("CREATE", {
      message: createUserMessage(h, { id: randomUUID(), content: "새 질문" }),
    });
    const deciding = decideNow();
    await called;
    if (reason === "cancelled") buffer.clear(h.channel);
    await deciding;
    const record = await prisma.generation.findFirst({
      where: { channelId: channelRecord.id, type: "DECISION" },
    });
    assert.equal(
      record.status,
      reason === "cancelled" ? "CANCELLED" : "FAILED",
    );
    assert.equal(JSON.parse(record.metadata).application.reason, reason);
    assert.equal(JSON.parse(record.metadata).application.applied, false);
    assert.ok(JSON.parse(record.apiRequest).state.messages.length);
    assert.equal(record.output, null);
    assert.equal(
      (await h.observationRepository.snapshot(channelRecord.id)).fromExclusive,
      0,
    );
    assert.equal(h.sentMessages.length, 0);
  });
}

test("Decision stop cancels only the active CHAT, not its own generation record", async (t) => {
  const h = createHarness({
    generateTextFn: async () => {
      throw new Error("must not generate");
    },
  });
  const channelRecord = await h.activate();
  const turn = await begin(h.conversationSession, h.channel, channelRecord.id);
  const chat = await h.generationRepository.create({
    channelId: channelRecord.id,
    type: "CHAT",
    status: "PROCESSING",
    prompt: "minimal",
  });
  const { buffer, decideNow } = await attachDecision(h, async () =>
    fakeDecisionResult("stop"),
  );
  t.after(() => buffer.clearAll());
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "답변 멈춰" }),
  });
  await decideNow();
  assert.equal(
    (await h.generationRepository.findById(chat.id)).status,
    "CANCELLED",
  );
  const record = await prisma.generation.findFirst({
    where: { channelId: channelRecord.id, type: "DECISION" },
  });
  assert.equal(record.status, "COMPLETED");
  assert.deepEqual(JSON.parse(record.metadata).application, {
    applied: true,
    reason: null,
  });
  assert.equal(
    h.conversationSession.isCurrent(h.conversationSession.key(h.channel), turn),
    false,
  );
  assert.equal(
    (await h.observationRepository.snapshot(channelRecord.id)).fromExclusive,
    0,
  );
});

async function attachDecision(h, decide) {
  const [{ DecisionBuffer }, { DecisionContext }, { ConversationDecider }] =
    await Promise.all([
      import("../../src/chat/decision/DecisionBuffer.js"),
      import("../../src/chat/decision/DecisionContext.js"),
      import("../../src/ai/ConversationDecider.js"),
    ]);
  const settings = {
    debounceMs: 60_000,
    maxWaitMs: 60_000,
    recheckMs: 5000,
    recheckMultiplier: 2,
    maxRecheckMs: 30000,
    maxContextMessages: 20,
    maxContextTokens: 4000,
    character: "",
    rules: "직접 질문에 응답",
  };
  const decider = new ConversationDecider(
    {
      get: () => ({
        provider: "gateway",
        model: "parallel/parallel-decisions-fast",
        prompt: "minimal",
        timeoutMs: 1000,
      }),
    },
    { aiGatewayApiKey: "fixture-key" },
    decide,
    { promptsRoot: "test/fixtures/prompts" },
  );
  await decider.loadPrompt();
  const buffer = new DecisionBuffer({
    settings,
    decider,
    chatFlow: h.chatFlow,
    conversationSession: h.conversationSession,
    generationRepository: h.generationRepository,
    contextBuilder: new DecisionContext(h.observationRepository, settings),
  });
  h.messageHandler.conversationBuffer = buffer;
  return {
    buffer,
    decideNow: async () => {
      const key = h.conversationSession.key(h.channel);
      const entry = buffer.buffers.get(key);
      clearTimeout(entry.timer);
      await buffer.run(key, entry);
      await Promise.all(h.chatFlow.tasks.keys());
    },
  };
}

function fakeDecisionResult(action) {
  return {
    answers: { action: { choice: action, probabilities: { [action]: 1 } } },
    usage: { inputTokens: 123, outputTokens: 0, totalTokens: 123 },
    response: { modelId: "parallel/parallel-decisions-fast" },
  };
}

function createHarness({
  generateTextFn,
  characterId = "fixture",
  platformChannelId = null,
  messageTools = false,
  historyLimit = null,
  participantSource = null,
  humanize = { enabled: true },
  messages = { maxLength: 1900 },
}) {
  let now = 0;
  const bufferedRequests = [];
  const generationAbortRegistry = new ChatGenerationAbortRegistry();
  const id = randomUUID();
  const botId = `bot-${id}`;
  const mockClient = createMockClient({ botId });
  const sentMessages = [];
  const channel = createMockChannel({
    channelId: platformChannelId ?? `channel-${id}`,
    mockClient,
    onSend: (content) => {
      assert.ok(
        content.length <= 2000,
        "Transport content exceeded 2000 characters",
      );
      sentMessages.push(content);
    },
  });
  channel.constraints.attachments = true; // This fake transport accepts files for delivery regression tests.
  const config = {
    app: { language: "ko-KR" },
    character: characterId,
    ai: {
      chat: {
        provider: "openai",
        model: "fake-model",
        prompt: "minimal",
      },
    },
    conversation: {
      maxContextMessages: 50,
      historyLimit,
    },
    tools: { maxSteps: 5 },
    messages,
    humanize: {
      typingDelayMin: 0,
      typingDelayMax: 0,
      typingDelayPerChar: 0,
      ...humanize,
    },
  };
  const configManager = {
    get: (key) => key.split(".").reduce((value, part) => value?.[part], config),
    getAll: () => config,
  };
  const userRepository = new UserRepository();
  const platformAccountRepository = new PlatformAccountRepository();
  const channelRepository = new ChannelRepository();
  const serverRepository = new ServerRepository();
  const messageRepository = new MessageRepository(configManager);
  const observationRepository = new ObservationRepository(configManager);
  const generationRepository = new GenerationRepository(configManager);
  const eventBus = new EventBus();
  const messageService = new MessageService(
    userRepository,
    platformAccountRepository,
    channelRepository,
    serverRepository,
    messageRepository,
    observationRepository,
    configManager,
  );
  const historyService = new HistoryService(
    observationRepository,
    messageRepository,
    new HistoryMessageFormatter(),
  );
  const characterContextBuilder = new CharacterContextBuilder({
    identityPath: "test/fixtures/character/identity.md",
    variablesPath: "test/fixtures/character/variables.json",
  });
  const promptComposer = new PromptComposer(
    configManager,
    characterContextBuilder,
  );
  const sequenceBuilder = new SequenceBuilder(promptComposer, {
    promptsRoot: "test/fixtures/prompts",
    participantService: new ParticipantService(
      participantSource ? new Map([["cli", participantSource]]) : new Map(),
    ),
  });
  const chatContextPreparer = new ChatContextPreparer(
    historyService,
    configManager,
    sequenceBuilder,
  );
  const actionRepository = new MessageActionRepository();
  const messageActionService = new MessageActionService({
    messageRepository,
    messageService,
    generationRepository,
    actionRepository,
  });
  const toolRegistry = new ToolRegistry(configManager);
  if (participantSource)
    toolRegistry.registerAll([
      { ...listMembersTool, platforms: ["cli"] },
      { ...getMemberStatusTool, platforms: ["cli"] },
    ]);
  // Exercise the real definitions on the test channel without exposing them in the CLI app.
  if (messageTools)
    toolRegistry.registerAll([
      { ...replyTool, platforms: ["cli"] },
      { ...reactTool, platforms: ["cli"] },
    ]);
  const chatGenerator = new ChatGenerator({
    configManager,
    generateTextFn,
    createLanguageModelFn: () => ({ modelId: "fake-model" }),
    toolRegistry,
    toolContextFactory: new ToolExecutionContextFactory({
      configManager,
      generationRepository,
      messageActionService,
      participantService: new ParticipantService(
        participantSource ? new Map([["cli", participantSource]]) : new Map(),
      ),
    }),
  });
  const messageSender = new MessageSender(
    messageService,
    generationRepository,
    configManager,
  );
  const generationLifecycle = new ChatGenerationLifecycle(
    generationRepository,
    configManager,
  );
  const failureHandler = new ChatGenerationFailureHandler(
    generationLifecycle,
    eventBus,
  );
  const conversationSession = new ConversationSession({
    now: () => now,
    generationLifecycle,
    generationAbortRegistry,
  });
  const chatFlow = new ChatFlow({
    chatContextPreparer,
    channelRepository,
    chatGenerator,
    messageSender,
    generationLifecycle,
    failureHandler,
    eventBus,
    conversationSession,
  });
  const messageHandler = new MessageHandler(
    messageService,
    {
      add: async (input, scope) =>
        bufferedRequests.push(await scope.replace(input, input.receivedAt)),
      clear: () => {
        bufferedRequests.length = 0;
      },
      has: () => bufferedRequests.length > 0,
    },
    channelRepository,
    conversationSession,
  );
  const rerollConversation = new RerollConversation({
    messageRepository,
    messageService,
    chatFlow,
    generationLifecycle,
    conversationSession,
    conversationBuffer: {
      clear: (...args) => messageHandler.conversationBuffer.clear(...args),
    },
    conversationPolicy: {
      isEnabled: (channel) =>
        messageHandler.conversationPolicy?.isEnabled(channel) ?? true,
    },
  });
  const executeChat = async () => {
    const channelRecord = await channelRepository.findByPlatformId(
      channel.platform,
      channel.platformChannelId,
    );
    return await chatFlow.execute(
      await issue(conversationSession, {
        channelPort: channel,
        internalChannelId: channelRecord.id,
        botId,
      }),
    );
  };

  return {
    botId,
    channel,
    mockClient,
    sentMessages,
    eventBus,
    generationRepository,
    generationAbortRegistry,
    messageService,
    messageRepository,
    messageActionService,
    actionRepository,
    chatFlow,
    executeChat,
    historyService,
    observationRepository,
    messageHandler,
    conversationSession,
    bufferedRequests,
    rerollConversation,
    setTime: (value) => {
      now = value;
    },
    activate: () =>
      channelRepository.upsert({
        platform: channel.platform,
        platformId: channel.platformChannelId,
      }),
    receive: (kind, data) =>
      messageHandler.handle({ kind, channel, botId, ...data }),
    flush: () => chatFlow.execute(bufferedRequests.at(-1)),
  };
}

function createUserMessage(harness, { id, content, createdAt = new Date() }) {
  return adaptMessageData({
    id,
    content,
    createdAt,
    channelId: harness.channel.platformChannelId,
    guildId: null,
    author: {
      id: `user-${harness.channel.platformChannelId}`,
      username: "integration-user",
      globalName: "Integration User",
      bot: false,
    },
    channel: harness.channel,
    client: harness.mockClient,
  });
}

function fakeTextResult(text) {
  return {
    text,
    finishReason: "stop",
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    totalUsage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    warnings: [],
    request: {},
    response: {},
    providerMetadata: {},
    steps: [],
    toolResults: [],
  };
}

function hasObservation(messages, role, content) {
  return messages.some(
    (entry) =>
      entry.role === role &&
      entry.content
        .replace(/^--- [^\n]+ ---\n/, "")
        .replace(/^\[\d{2}:\d{2}\](?: [^\n]*)?\n/, "")
        .replace(/^#\d+ /, "") === content,
  );
}

test("observed edit and deletion reach the model even after an earlier response", async () => {
  const requests = [];
  const h = createHarness({
    generateTextFn: async (request) => {
      requests.push(request);
      return fakeTextResult("## messages\n알겠어");
    },
  });
  const channelRecord = await h.activate();
  const message = createUserMessage(h, {
    id: randomUUID(),
    content: "하 시발",
  });
  await h.receive("CREATE", { message });
  await h.receive("UPDATE", {
    message: {
      ...message,
      content: "아 그게",
      editedAt: new Date("2026-09-20T01:00:00Z"),
    },
  });
  await h.flush();
  const firstContext = JSON.stringify(requests[0].messages);
  assert.match(firstContext, /하 시발/);
  assert.match(firstContext, /아 그게/);
  assert.match(firstContext, /수정 목격/);
  const firstState = await prisma.conversationState.findUnique({
    where: {
      characterId_channelId: {
        characterId: "fixture",
        channelId: channelRecord.id,
      },
    },
  });
  h.setTime(599_999);
  const deleted = await h.receive("DELETE", {
    platformMessageIds: [message.platformMessageId],
  });
  assert.equal(deleted.refreshed, true);
  await h.flush();
  assert.match(JSON.stringify(requests[1].messages), /삭제 목격/);
  const generations = await prisma.generation.findMany({
    where: { channelId: channelRecord.id },
    orderBy: { id: "asc" },
  });
  const input = JSON.parse(generations[1].input);
  assert.equal(input.messages.length, 1);
  assert.match(input.messages[0].content, /아 그게/);
  assert.ok(
    input.observationSnapshot.throughInclusive >
      firstState.handledThroughObservationId,
  );
  assert.ok(
    generations.every((generation) => generation.status === "COMPLETED"),
  );
});

test("idle edits and deletions remain unobserved; a later edit marker is a historical read", async () => {
  const h = createHarness({
    generateTextFn: async () => fakeTextResult("## messages\nreply"),
  });
  const channelRecord = await h.activate();
  const original = createUserMessage(h, { id: randomUUID(), content: "A" });
  const other = createUserMessage(h, {
    id: randomUUID(),
    content: "delete me quietly",
  });
  await h.receive("CREATE", { message: original });
  await h.receive("CREATE", { message: other });
  await h.flush();
  h.setTime(600_000);
  const before = await prisma.observation.count({
    where: { channelId: channelRecord.id },
  });
  await h.receive("UPDATE", {
    message: {
      ...original,
      content: "B",
      editedAt: new Date("2026-09-20T02:00:00Z"),
    },
  });
  await h.receive("DELETE", { platformMessageIds: [other.platformMessageId] });
  assert.equal(
    await prisma.observation.count({ where: { channelId: channelRecord.id } }),
    before,
  );
  assert.equal(h.bufferedRequests.length, 2);
  const next = createUserMessage(h, {
    id: randomUUID(),
    content: "new conversation",
  });
  h.channel.readHistory = async ({ limit, before }) => {
    assert.equal(limit, 50);
    assert.equal(before, next.platformMessageId);
    return [
      { ...original, content: "B", editedAt: new Date("2026-09-20T02:00:00Z") },
    ];
  };
  await h.receive("CREATE", { message: next });
  await h.flush();
  const generation = await prisma.generation.findFirst({
    where: { channelId: channelRecord.id },
    orderBy: { id: "desc" },
  });
  const input = JSON.parse(generation.input);
  const read = input.observationSnapshot.observations.find(
    (observation) =>
      observation.source === "HISTORY" && observation.snapshotContent === "B",
  );
  assert.ok(read.editedAt);
  assert.equal(
    input.observationSnapshot.inputObservationIds.includes(read.id),
    false,
  );
  assert.equal(
    input.observationSnapshot.observations.some(
      (observation) =>
        observation.kind === "EDIT" || observation.kind === "DELETE",
    ),
    false,
  );
  assert.equal(input.messages.length, 1);
});

test("deletion while watching never reveals an intermediate edit made while idle", async () => {
  const h = createHarness({
    generateTextFn: async () => fakeTextResult("## messages\nreply"),
  });
  const channelRecord = await h.activate();
  const original = createUserMessage(h, {
    id: randomUUID(),
    content: "seen A",
  });
  await h.receive("CREATE", { message: original });
  await h.flush();
  h.setTime(3_600_000);
  await h.receive("UPDATE", {
    message: { ...original, content: "unseen B", editedAt: new Date() },
  });
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "look here" }),
  });
  await h.receive("DELETE", {
    platformMessageIds: [original.platformMessageId],
  });
  await h.flush();
  const observations = await prisma.observation.findMany({
    where: { channelId: channelRecord.id },
    orderBy: { id: "asc" },
  });
  assert.equal(
    observations.find((observation) => observation.kind === "DELETE")
      .snapshotContent,
    "seen A",
  );
  assert.equal(JSON.stringify(observations).includes("unseen B"), false);
});

test("an edit interrupts in-flight generation and stale completion cannot advance the cursor", async () => {
  const started = deferred();
  const release = deferred();
  let calls = 0;
  const h = createHarness({
    generateTextFn: async () => {
      if (++calls === 1) {
        started.resolve();
        await release.promise;
        return fakeTextResult("## messages\nstale");
      }
      return fakeTextResult("## messages\ncurrent");
    },
  });
  const channelRecord = await h.activate();
  const original = createUserMessage(h, {
    id: randomUUID(),
    content: "before",
  });
  await h.receive("CREATE", { message: original });
  const first = h.flush();
  await started.promise;
  await h.receive("UPDATE", {
    message: { ...original, content: "after", editedAt: new Date() },
  });
  await h.flush();
  const completedState = await prisma.conversationState.findUnique({
    where: {
      characterId_channelId: {
        characterId: "fixture",
        channelId: channelRecord.id,
      },
    },
  });
  release.resolve();
  await first;
  assert.deepEqual(h.sentMessages, ["current"]);
  const generations = await prisma.generation.findMany({
    where: { channelId: channelRecord.id },
    orderBy: { id: "asc" },
  });
  assert.deepEqual(
    generations.map((generation) => generation.status),
    ["CANCELLED", "COMPLETED"],
  );
  assert.match(generations[1].input, /before/);
  assert.match(generations[1].input, /after/);
  assert.equal(
    (
      await prisma.conversationState.findUnique({
        where: {
          characterId_channelId: {
            characterId: "fixture",
            channelId: channelRecord.id,
          },
        },
      })
    ).handledThroughObservationId,
    completedState.handledThroughObservationId,
  );
});

test("a change during delivery preserves the confirmed chunk but cancels remaining chunks", async () => {
  const started = deferred();
  const release = deferred();
  let calls = 0;
  const h = createHarness({
    generateTextFn: async () =>
      fakeTextResult(
        ++calls === 1
          ? "## messages\npartial[BREAK]never sent"
          : "## messages\nreplacement",
      ),
  });
  const channelRecord = await h.activate();
  const send = h.channel.send;
  let firstSend = true;
  h.channel.send = async (options) => {
    if (firstSend) {
      firstSend = false;
      started.resolve();
      await release.promise;
    }
    return await send(options);
  };
  const original = createUserMessage(h, {
    id: randomUUID(),
    content: "before send",
  });
  await h.receive("CREATE", { message: original });
  const first = h.flush();
  await started.promise;
  await h.receive("DELETE", {
    platformMessageIds: [original.platformMessageId],
  });
  release.resolve();
  await first;
  assert.deepEqual(h.sentMessages, ["partial"]);
  assert.equal(
    await prisma.conversationState.count({
      where: { channelId: channelRecord.id },
    }),
    0,
  );
  await h.flush();
  assert.deepEqual(h.sentMessages, ["partial", "replacement"]);
  const last = await prisma.generation.findFirst({
    where: { channelId: channelRecord.id },
    orderBy: { id: "desc" },
  });
  const input = JSON.parse(last.input);
  assert.equal(
    input.observationSnapshot.observations.some(
      (observation) =>
        observation.kind === "SENT" &&
        observation.snapshotContent === "partial",
    ),
    true,
  );
  assert.equal(input.messages.length, 2);
});

test("reroll reuses inputs beyond historyLimit repeatedly and excludes discarded output without rewinding progress", async () => {
  let calls = 0;
  const h = createHarness({
    historyLimit: 1,
    generateTextFn: async () => fakeTextResult(`## messages\nreply ${++calls}`),
  });
  const channelRecord = await h.activate();
  const originals = ["original input", "second input"];
  for (const content of originals) {
    await h.receive("CREATE", {
      message: createUserMessage(h, { id: randomUUID(), content }),
    });
  }
  await h.flush();
  let previousCursor = 0;
  for (let i = 0; i < 2; i++) {
    const output = await prisma.message.findFirst({
      where: { channelId: channelRecord.id, isBot: true, deletedAt: null },
      orderBy: { id: "desc" },
    });
    const plan = await h.rerollConversation.prepare({
      platform: "cli",
      platformMessageId: output.platformId,
    });
    assert.equal(plan.status, "READY");
    assert.deepEqual(plan.platformMessageIds, [output.platformId]);
    // Gateway deletion may finish before the command applies its own confirmed deletion.
    await h.messageService.deleteMessages(
      "cli",
      plan.platformMessageIds,
      channelRecord.id,
      { observed: true },
    );
    await h.rerollConversation.execute({
      platform: "cli",
      generationId: plan.generationId,
      platformMessageIds: plan.platformMessageIds,
      conversationRequest: {
        channelPort: h.channel,
        internalChannelId: channelRecord.id,
        botId: h.botId,
      },
    });
    const last = await prisma.generation.findFirst({
      where: { channelId: channelRecord.id },
      orderBy: { id: "desc" },
    });
    const input = JSON.parse(last.input);
    assert.equal(last.status, "COMPLETED");
    assert.deepEqual(
      input.messages.map((message) => message.content),
      originals,
    );
    assert.equal(
      input.observationSnapshot.observations.some(
        (observation) => observation.snapshotContent === output.content,
      ),
      false,
    );
    const state = await prisma.conversationState.findUnique({
      where: {
        characterId_channelId: {
          characterId: "fixture",
          channelId: channelRecord.id,
        },
      },
    });
    assert.ok(state.handledThroughObservationId >= previousCursor);
    previousCursor = state.handledThroughObservationId;
  }
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

test("a failed observation write rolls back the message change", async () => {
  const h = createHarness({
    generateTextFn: async () => fakeTextResult("## messages\nreply"),
  });
  await h.activate();
  const original = createUserMessage(h, {
    id: randomUUID(),
    content: "atomic original",
  });
  await h.receive("CREATE", { message: original });
  const create = h.observationRepository.create.bind(h.observationRepository);
  h.observationRepository.create = async () => {
    throw new Error("observation insert failed");
  };
  await assert.rejects(
    h.receive("UPDATE", {
      message: {
        ...original,
        content: "must roll back",
        observationId: "rollback-revision",
      },
    }),
    /observation insert failed/,
  );
  h.observationRepository.create = create;
  assert.equal(
    (
      await h.messageRepository.findByPlatformId(
        "cli",
        original.platformMessageId,
      )
    ).content,
    "atomic original",
  );
  assert.equal(h.bufferedRequests.length, 1);
});

test("watch grace starts at delivery confirmation even when persistence finishes later", async () => {
  const h = createHarness({
    generateTextFn: async () => fakeTextResult("## messages\nreply"),
  });
  await h.activate();
  const save = h.messageService.saveMessage.bind(h.messageService);
  h.messageService.saveMessage = async (message, ...args) => {
    if (message.author.isBot) h.setTime(500_000);
    return await save(message, ...args);
  };
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "hello" }),
  });
  await h.flush();
  const key = h.conversationSession.key(h.channel);
  h.setTime(599_999);
  assert.equal(h.conversationSession.isWatching(key), true);
  h.setTime(600_000);
  assert.equal(h.conversationSession.isWatching(key), false);
});

test("mixed bulk deletion records one batch and schedules only once", async () => {
  const h = createHarness({
    generateTextFn: async () => fakeTextResult("## messages\nreply"),
  });
  const channelRecord = await h.activate();
  const first = createUserMessage(h, { id: randomUUID(), content: "first" });
  const second = createUserMessage(h, { id: randomUUID(), content: "second" });
  await h.receive("CREATE", { message: first });
  await h.receive("CREATE", { message: second });
  await h.flush();
  const output = await prisma.message.findFirst({
    where: { channelId: channelRecord.id, isBot: true },
  });
  const ids = [
    first.platformMessageId,
    second.platformMessageId,
    output.platformId,
    randomUUID(),
  ];
  const before = h.bufferedRequests.length;
  await h.receive("DELETE", { platformMessageIds: ids });
  await h.receive("DELETE", { platformMessageIds: ids });
  assert.equal(h.bufferedRequests.length, before + 1);
  const deleted = await prisma.observation.findMany({
    where: { channelId: channelRecord.id, kind: "DELETE" },
  });
  assert.equal(deleted.length, 4);
  assert.ok(
    deleted.some((observation) => observation.snapshotContent === null),
  );
  assert.equal(
    new Set(deleted.map((observation) => observation.batchId)).size,
    1,
  );
  assert.ok(deleted[0].batchId);
});

test("older edit versions and duplicate create cannot roll back the current message", async () => {
  const h = createHarness({
    generateTextFn: async () => fakeTextResult("## messages\nreply"),
  });
  await h.activate();
  const original = createUserMessage(h, {
    id: randomUUID(),
    content: "original",
  });
  await h.receive("CREATE", { message: original });
  await h.receive("UPDATE", {
    message: {
      ...original,
      content: "newest",
      editedAt: new Date("2026-09-20T02:00:00Z"),
    },
  });
  const before = h.bufferedRequests.length;
  await h.receive("UPDATE", {
    message: {
      ...original,
      content: "older",
      editedAt: new Date("2026-09-20T01:00:00Z"),
    },
  });
  await h.receive("CREATE", { message: original });
  assert.equal(
    (
      await h.messageRepository.findByPlatformId(
        "cli",
        original.platformMessageId,
      )
    ).content,
    "newest",
  );
  assert.equal(h.bufferedRequests.length, before + 1);
});

test("a confirmed output can fill a deletion tombstone without restoring the message", async () => {
  const h = createHarness({
    generateTextFn: async () => fakeTextResult("## messages\nreply"),
  });
  await h.activate();
  await begin(h.conversationSession, h.channel, (await h.activate()).id);
  const output = await h.channel.send({ content: "actually delivered" });
  await h.receive("DELETE", { platformMessageIds: [output.platformMessageId] });
  const saved = await h.messageService.saveMessage(output, null, undefined, {
    kind: "SENT",
  });
  assert.ok(saved.message.deletedAt);
  assert.ok(saved.message.authorId);
  assert.equal(saved.message.isBot, true);
  const observations = await prisma.observation.findMany({
    where: { messageId: saved.message.id },
  });
  assert.deepEqual(
    observations.map((observation) => observation.kind),
    ["DELETE", "SENT"],
  );
  assert.equal(observations[1].snapshotContent, "actually delivered");
  assert.equal(
    await h.messageRepository.findByPlatformId("cli", output.platformMessageId),
    null,
  );
});

test("storage retry after confirmed delivery does not send the response twice", async () => {
  const h = createHarness({
    generateTextFn: async () => fakeTextResult("## messages\none reply"),
  });
  const channelRecord = await h.activate();
  const save = h.messageService.saveMessage.bind(h.messageService);
  let failed = false;
  h.messageService.saveMessage = async (message, ...args) => {
    if (message.author.isBot && !failed) {
      failed = true;
      throw new Error("temporary write failure");
    }
    return await save(message, ...args);
  };
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "hello" }),
  });
  await h.flush();
  assert.deepEqual(h.sentMessages, ["one reply"]);
  const generation = await prisma.generation.findFirst({
    where: { channelId: channelRecord.id },
  });
  assert.equal(generation.status, "COMPLETED");
  assert.equal(
    await prisma.observation.count({
      where: { channelId: channelRecord.id, kind: "SENT" },
    }),
    1,
  );
});

test("replaying an older snapshot does not resurrect outputs discarded since it was captured", async () => {
  let calls = 0;
  const h = createHarness({
    generateTextFn: async () =>
      fakeTextResult(`## messages\noutput ${++calls}`),
  });
  const channelRecord = await h.activate();
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "first turn" }),
  });
  await h.flush();
  const first = await prisma.generation.findFirst({
    where: { channelId: channelRecord.id },
    orderBy: { id: "desc" },
  });
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "second turn" }),
  });
  await h.flush();
  const second = await prisma.generation.findFirst({
    where: { channelId: channelRecord.id },
    orderBy: { id: "desc" },
  });
  assert.equal(
    JSON.parse(second.input).observationSnapshot.observations.some(
      (observation) => observation.snapshotContent === "output 1",
    ),
    true,
  );
  await h.generationRepository.discard(first.id);
  await h.generationRepository.discard(second.id);
  const input = await h.historyService.fetchHistoryData(
    channelRecord.id,
    h.botId,
    second.id,
  );
  assert.deepEqual(input.inputMessages, ["second turn"]);
  assert.equal(
    input.observationSnapshot.observations.some(
      (observation) => observation.snapshotContent === "output 1",
    ),
    false,
  );
  assert.deepEqual(input.historyMessages, []);
  assert.equal(input.pendingMessages.length, 2);
});

test("context includes all observed messages and handled observations beyond the configured limit", async () => {
  const requests = [];
  const h = createHarness({
    generateTextFn: async (request) => {
      requests.push(request);
      return fakeTextResult("## messages\nall history received");
    },
  });
  const channel = await h.activate();
  // Already observed experiences remain available beyond the platform read limit.
  for (let i = 0; i < 55; i++) {
    await h.messageService.saveMessage(
      createUserMessage(h, {
        id: randomUUID(),
        content: `historical ${i}`,
      }),
      null,
      [],
      { observed: true },
    );
  }
  const initial = await h.observationRepository.snapshot(channel.id);
  assert.equal(initial.observations.length, 55);
  assert.equal(initial.observations[0].snapshotContent, "historical 0");
  assert.ok(
    initial.observations.every((observation) => observation.source === "LIVE"),
  );
  await h.executeChat();
  await h.receive("CREATE", {
    message: createUserMessage(h, {
      id: randomUUID(),
      content: "latest input",
    }),
  });
  await h.flush();
  const messages = requests[1].messages;
  const instructions = messages.findIndex((item) =>
    item.content.includes("## Current Time"),
  );
  assert.equal(instructions, 57); // Identity, 55 historical reads, one delivered reply.
  for (let i = 0; i < 55; i++) {
    assert.match(messages[i + 1].content, new RegExp(`historical ${i}$`));
    assert.deepEqual(messages[i + 1], requests[0].messages[i + 2]);
  }
  assert.equal(messages[56].role, "assistant");
  assert.ok(
    hasObservation(messages.slice(instructions + 1), "user", "latest input"),
  );
  assert.equal(messages.length, 59);
});

test("fixed numbers survive observation gaps, late history, edits, deletion and repository recreation", async () => {
  const h = createHarness({
    generateTextFn: async () => fakeTextResult("## messages\nreply"),
  });
  const channel = await h.activate();
  const save = async (content, observed = true) =>
    h.messageService.saveMessage(
      createUserMessage(h, { id: randomUUID(), content }),
      null,
      [],
      { observed },
    );
  const first = await save("chat 1");
  const resumed = await save("chat 101"); // Nothing was stored during the offline interval.
  const unseen = await save("stored but not read", false);
  assert.equal(unseen.message.channelMessageNo, 3);
  assert.equal(
    await prisma.observation.count({ where: { messageId: unseen.message.id } }),
    0,
  );
  const late = await save("chat 11, discovered later", false);
  assert.deepEqual(
    [first, resumed, late].map((item) => item.message.channelMessageNo),
    [1, 2, 4],
  );
  await h.messageService.updateMessage(
    {
      ...createUserMessage(h, {
        id: resumed.message.platformId,
        content: "edited 101",
      }),
      observationId: "fixed-number-edit",
    },
    { observed: true },
  );
  await h.messageService.deleteMessages(
    "cli",
    [resumed.message.platformId],
    channel.id,
    { observed: true },
  );
  const duplicate = await h.messageService.saveMessage(
    createUserMessage(h, {
      id: first.message.platformId,
      content: "late duplicate",
    }),
  );
  assert.equal(duplicate.message.channelMessageNo, 1);
  const repository = new MessageRepository({ get: () => 50 });
  const newMessage = await repository.transaction((tx) =>
    repository.upsertInTransaction(tx, {
      platform: "cli",
      platformId: randomUUID(),
      channelId: channel.id,
      content: "after restart",
    }),
  );
  assert.equal(newMessage.channelMessageNo, 5);
  const { readCliHistory } = await import("../../src/platforms/cli/history.js");
  await h.messageService.readRecentHistory({
    ...h.channel,
    readHistory: (options) =>
      readCliHistory(repository, h.channel.platformChannelId, options),
  });
  const snapshot = await h.observationRepository.snapshot(channel.id);
  assert.deepEqual(
    snapshot.observations
      .filter((observation) => observation.messageId === resumed.message.id)
      .map((observation) => observation.channelMessageNo),
    [2, 2, 2],
  );
  const prepared = await new ChatContextPreparer(
    h.historyService,
    {
      get: () => "minimal",
    },
    {
      loadSequence: async () => [],
      build: async (_sequence, input) => ({
        systemInstruction: "",
        context: input.pendingMessages,
        selectedIds: new Set(
          input.pendingMessages.map((row) => row.observationId),
        ),
      }),
    },
  ).prepare(channel.id, h.botId);
  assert.equal(
    prepared.context.find((message) => message.id === late.message.id)
      .channelMessageNo,
    4,
  );
  const other = createHarness({
    generateTextFn: async () => fakeTextResult(""),
  });
  const otherFirst = await other.messageService.saveMessage(
    createUserMessage(other, { id: randomUUID(), content: "other" }),
  );
  assert.equal(otherFirst.message.channelMessageNo, 1);
  assert.equal(
    (await repository.findByChannelMessageNo(channel.id, 1)).id,
    first.message.id,
  );
});

test("concurrent message storage issues unique numbers and deduplicates platform deliveries", async () => {
  const h = createHarness({ generateTextFn: async () => fakeTextResult("") });
  const channel = await h.activate();
  const records = Array.from({ length: 6 }, () => ({
    platform: "cli",
    platformId: randomUUID(),
    channelId: channel.id,
    content: "concurrent",
  }));
  const saved = await Promise.all(
    [...records, records[0]].map((data) =>
      h.messageService.recordMessageObservation(data),
    ),
  );
  assert.equal(
    saved[0].message.channelMessageNo,
    saved.at(-1).message.channelMessageNo,
  );
  assert.deepEqual(
    [...new Set(saved.map((item) => item.message.channelMessageNo))].sort(),
    [1, 2, 3, 4, 5, 6],
  );
  assert.equal(
    (await prisma.channel.findUnique({ where: { id: channel.id } }))
      .lastMessageNo,
    6,
  );
});

test("failed first observation rolls back number allocation and tombstones keep their numbers", async () => {
  const h = createHarness({ generateTextFn: async () => fakeTextResult("") });
  const channel = await h.activate();
  const create = h.observationRepository.create.bind(h.observationRepository);
  h.observationRepository.create = async () => {
    throw new Error("observation failed");
  };
  await assert.rejects(
    h.messageService.saveMessage(
      createUserMessage(h, {
        id: randomUUID(),
        content: "must roll back",
      }),
    ),
    /observation failed/,
  );
  assert.equal(
    (await prisma.channel.findUnique({ where: { id: channel.id } }))
      .lastMessageNo,
    0,
  );
  h.observationRepository.create = create;
  const output = await h.channel.send({ content: "confirmed output" });
  await h.messageService.deleteMessages(
    "cli",
    [output.platformMessageId],
    channel.id,
  );
  const tombstone = await h.messageRepository.findByChannelMessageNo(
    channel.id,
    1,
  );
  assert.ok(tombstone.deletedAt);
  const confirmed = await h.messageService.saveMessage(
    output,
    null,
    undefined,
    { kind: "SENT" },
  );
  assert.equal(confirmed.message.channelMessageNo, 1);
  assert.equal(
    (await prisma.channel.findUnique({ where: { id: channel.id } }))
      .lastMessageNo,
    1,
  );
});

test("reply-only generations persist numbered output once, recover storage and support reroll", async () => {
  const replies = [];
  const results = [];
  let call = 0;
  const h = createHarness({
    messageTools: true,
    generateTextFn: async (request) => {
      const input = { targetMessageNo: 1, text: `tool reply ${++call}` };
      const [first, duplicate] = await Promise.all([
        request.tools.reply.execute(input, { toolCallId: "first" }),
        request.tools.reply.execute(input, { toolCallId: "duplicate" }),
      ]);
      results.push(first);
      assert.deepEqual(first, duplicate);
      assert.equal(first.success, true);
      const receipt = await request.tools.reply.execute(input, {
        toolCallId: "repeat",
      });
      assert.deepEqual(receipt, first);
      return {
        ...fakeTextResult(""),
        steps: [
          {
            toolCalls: [{ toolName: "reply" }],
            toolResults: [{ output: first }],
          },
        ],
      };
    },
  });
  h.channel.reply = async (id, payload) => {
    replies.push(id);
    return h.channel.send(payload);
  };
  const save = h.messageService.saveMessage.bind(h.messageService);
  let failed = false;
  h.messageService.saveMessage = async (message, ...args) => {
    if (message.author.isBot && !failed) {
      failed = true;
      throw new Error("temporary storage failure");
    }
    return save(message, ...args);
  };
  const channel = await h.activate();
  const original = createUserMessage(h, {
    id: randomUUID(),
    content: "reply to me",
  });
  await h.receive("CREATE", { message: original });
  await h.flush();
  assert.deepEqual(h.sentMessages, ["tool reply 1"]);
  assert.deepEqual(results[0], {
    success: true,
    action: "reply",
    targetMessageNo: 1,
    messageNo: 2,
  });
  const generation = await prisma.generation.findFirst({
    where: { channelId: channel.id },
  });
  assert.equal(generation.status, "COMPLETED");
  assert.ok(generation.sentAt instanceof Date);
  assert.equal(
    await prisma.messageAction.count({
      where: { generationId: generation.id },
    }),
    1,
  );
  const output = await h.messageRepository.findByChannelMessageNo(
    channel.id,
    2,
  );
  assert.equal(output.generationId, generation.id);
  const plan = await h.rerollConversation.prepare({
    platform: "cli",
    platformMessageId: output.platformId,
  });
  assert.equal(plan.status, "READY");
  await h.rerollConversation.execute({
    platform: "cli",
    generationId: plan.generationId,
    platformMessageIds: plan.platformMessageIds,
    conversationRequest: {
      channelPort: h.channel,
      internalChannelId: channel.id,
      botId: h.botId,
    },
  });
  assert.deepEqual(replies, [
    original.platformMessageId,
    original.platformMessageId,
  ]);
  assert.equal(results[1].messageNo, 3);
  assert.ok(
    (await h.messageRepository.findByChannelMessageNo(channel.id, 2)).deletedAt,
  );
});

test("react-only generations finish without issuing a message number", async () => {
  let reactions = 0;
  const h = createHarness({
    messageTools: true,
    generateTextFn: async (request) => {
      const output = await request.tools.react.execute({
        targetMessageNo: 1,
        emoji: "👍",
      });
      assert.equal(output.success, true);
      return {
        ...fakeTextResult(""),
        steps: [
          { toolCalls: [{ toolName: "react" }], toolResults: [{ output }] },
        ],
      };
    },
  });
  h.channel.react = async () => {
    reactions++;
  };
  const channel = await h.activate();
  await h.receive("CREATE", {
    message: createUserMessage(h, {
      id: randomUUID(),
      content: "react please",
    }),
  });
  await h.flush();
  assert.equal(reactions, 1);
  assert.deepEqual(h.sentMessages, []);
  assert.equal(
    (await prisma.channel.findUnique({ where: { id: channel.id } }))
      .lastMessageNo,
    1,
  );
  const generation = await prisma.generation.findFirst({
    where: { channelId: channel.id },
  });
  assert.equal(generation.status, "COMPLETED");
  assert.ok(generation.sentAt instanceof Date);
  assert.equal(
    (
      await prisma.conversationState.findFirst({
        where: { channelId: channel.id },
      })
    ).handledThroughObservationId,
    (await prisma.observation.findFirst({ where: { channelId: channel.id } }))
      .id,
  );
});

test("recovered reply calls do not send a second acknowledgement", async () => {
  const h = createHarness({
    messageTools: true,
    generateTextFn: async () =>
      fakeTextResult(
        '{"name":"reply","arguments":{"targetMessageNo":1,"text":"just this reply"}}',
      ),
  });
  h.channel.reply = async (_id, payload) => h.channel.send(payload);
  await h.activate();
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "reply" }),
  });
  await h.flush();
  assert.deepEqual(h.sentMessages, ["just this reply"]);
});

test("interruption during a tool reply preserves confirmed delivery and cancels the remaining output", async () => {
  const started = deferred();
  const release = deferred();
  let requests = 0;
  const h = createHarness({
    messageTools: true,
    generateTextFn: async (request) => {
      if (++requests > 1) return fakeTextResult("## messages\nfresh response");
      await request.tools.reply.execute({
        targetMessageNo: 1,
        text: "confirmed tool reply",
      });
      return fakeTextResult("## messages\nstale remainder");
    },
  });
  h.channel.reply = async (_id, payload) => {
    started.resolve();
    await release.promise;
    return h.channel.send(payload);
  };
  const channel = await h.activate();
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "first" }),
  });
  const first = h.flush();
  await started.promise;
  // Receiving this input must not wait for the tool's external delivery.
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "interrupt" }),
  });
  release.resolve();
  await first;
  assert.deepEqual(h.sentMessages, ["confirmed tool reply"]);
  const generation = await prisma.generation.findFirst({
    where: { channelId: channel.id },
  });
  assert.equal(generation.status, "CANCELLED");
  const output = await prisma.message.findFirst({
    where: { channelId: channel.id, isBot: true },
  });
  assert.equal(output.generationId, generation.id);
  assert.equal(output.channelMessageNo, 3);
  await h.flush();
  assert.deepEqual(h.sentMessages, ["confirmed tool reply", "fresh response"]);
});

function observerPair() {
  const platformChannelId = randomUUID();
  const generateTextFn = async () => fakeTextResult("");
  return ["observer-a", "observer-b"].map((characterId) =>
    createHarness({ characterId, platformChannelId, generateTextFn }),
  );
}

test("characters independently deduplicate CREATE and EDIT deliveries and retain their own knowledge", async () => {
  const [a, b] = observerPair();
  const original = createUserMessage(a, {
    id: randomUUID(),
    content: "tomorrow",
  });
  const first = await a.messageService.saveMessage(original);
  const second = await b.messageService.saveMessage(original);
  assert.equal(second.changed, false);
  assert.equal(second.observedChanged, true);
  assert.equal(
    (await b.messageService.saveMessage(original)).observedChanged,
    false,
  );
  assert.equal(first.message.id, second.message.id);
  assert.equal(
    (await prisma.channel.findUnique({ where: { id: first.channel.id } }))
      .lastMessageNo,
    1,
  );

  const edited = {
    ...original,
    content: "today",
    editedAt: new Date("2026-11-08T01:00:00Z"),
  };
  await a.messageService.updateMessage(edited, { observed: true });
  const count = await prisma.observation.count({
    where: { channelId: first.channel.id },
  });
  for (let i = 0; i < 2; i++) {
    const context = await b.historyService.fetchHistoryData(
      first.channel.id,
      b.botId,
    );
    assert.deepEqual(
      context.observationSnapshot.observations.map(
        (observation) => observation.snapshotContent,
      ),
      ["tomorrow"],
    );
  }
  assert.equal(
    await prisma.observation.count({ where: { channelId: first.channel.id } }),
    count,
  );
  const witnessed = await b.messageService.updateMessage(edited, {
    observed: true,
  });
  assert.equal(witnessed.changed, false);
  assert.equal(witnessed.observedChanged, true);
  assert.equal(
    (await b.messageService.updateMessage(edited, { observed: true }))
      .observedChanged,
    false,
  );
  const observation = await prisma.observation.findFirst({
    where: {
      characterId: "observer-b",
      messageId: first.message.id,
      kind: "EDIT",
    },
  });
  assert.equal(observation.previousContent, "tomorrow");
});

test("reverting edits and late versions preserve received snapshots without rolling shared state back", async () => {
  const [a, b] = observerPair();
  const original = createUserMessage(a, {
    id: randomUUID(),
    content: "original",
  });
  const saved = await a.messageService.saveMessage(original);
  await b.messageService.saveMessage(original);
  const middle = {
    ...original,
    content: "middle",
    editedAt: new Date("2026-11-08T01:00:00Z"),
  };
  const reverted = { ...original, editedAt: new Date("2026-11-08T02:00:00Z") };
  await a.messageService.updateMessage(middle, { observed: true });
  await a.messageService.updateMessage(reverted, { observed: true });
  await b.messageService.updateMessage(middle, { observed: true });
  await b.messageService.updateMessage(reverted, { observed: true });
  await b.messageService.updateMessage(middle, { observed: true });
  const observations = await prisma.observation.findMany({
    where: { characterId: "observer-b", messageId: saved.message.id },
    orderBy: { id: "asc" },
  });
  assert.deepEqual(
    observations.map((observation) => observation.snapshotContent),
    ["original", "middle", "original"],
  );
  assert.equal(
    (await a.messageRepository.findById(saved.message.id)).content,
    "original",
  );
  assert.equal(
    (await a.messageRepository.findById(saved.message.id)).editedAt.getTime(),
    reverted.editedAt.getTime(),
  );
});

test("DELETE remains observable by each character after another observer already stored deletion", async () => {
  const [a, b] = observerPair();
  const original = createUserMessage(a, { id: randomUUID(), content: "known" });
  const saved = await a.messageService.saveMessage(original);
  await b.messageService.saveMessage(original);
  await a.messageService.updateMessage(
    { ...original, content: "only a knows", editedAt: new Date() },
    { observed: true },
  );
  const args = [
    "cli",
    [original.platformMessageId],
    saved.channel.id,
    { observed: true },
  ];
  assert.equal(
    (await a.messageService.deleteMessages(...args)).deletedCount,
    1,
  );
  const result = await b.messageService.deleteMessages(...args);
  assert.equal(result.deletedCount, 0);
  assert.equal(result.observedMessages.length, 1);
  assert.equal(
    (await b.messageService.deleteMessages(...args)).observedMessages.length,
    0,
  );
  const deletion = await prisma.observation.findFirst({
    where: {
      characterId: "observer-b",
      messageId: saved.message.id,
      kind: "DELETE",
    },
  });
  assert.equal(deletion.snapshotContent, "known");
});

test("explicit history reads use only authorized platform snapshots, never the shared message body", async () => {
  const [a, b] = observerPair();
  const original = createUserMessage(a, { id: randomUUID(), content: "old" });
  const saved = await a.messageService.saveMessage(original);
  const newest = {
    ...original,
    content: "shared newest",
    editedAt: new Date("2026-11-08T02:00:00Z"),
  };
  await a.messageService.updateMessage(newest, { observed: true });
  const history = {
    ...original,
    content: "platform snapshot",
    editedAt: new Date("2026-11-08T01:00:00Z"),
  };
  const channel = {
    ...b.channel,
    readHistory: async ({ limit }) => {
      assert.equal(limit, 50);
      return [history];
    },
  };
  await b.messageService.readRecentHistory(channel);
  const input = await b.historyService.fetchHistoryData(
    saved.channel.id,
    b.botId,
  );
  assert.deepEqual(
    input.observationSnapshot.observations.map((observation) => [
      observation.kind,
      observation.source,
      observation.snapshotContent,
    ]),
    [["READ", "HISTORY", "platform snapshot"]],
  );
  assert.deepEqual(input.inputMessages, []);
  assert.equal(
    (await a.messageRepository.findById(saved.message.id)).content,
    "shared newest",
  );
  await b.messageService.readRecentHistory(
    {
      ...channel,
      readHistory: () => assert.fail("Must not read without permission"),
    },
    { canRead: async () => false },
  );
  assert.equal(
    await prisma.observation.count({
      where: { characterId: "observer-b", channelId: saved.channel.id },
    }),
    1,
  );
});

test("a received output is linked by its sender later and shared inputs never overwrite output ownership", async () => {
  const [a, b] = observerPair();
  const input = createUserMessage(a, {
    id: randomUUID(),
    content: "shared input",
  });
  const saved = await a.messageService.saveMessage(input);
  await b.messageService.saveMessage(input);
  const ga = await a.generationRepository.create({
    channelId: saved.channel.id,
    status: "PROCESSING",
  });
  const gb = await b.generationRepository.create({
    channelId: saved.channel.id,
    status: "PROCESSING",
  });
  const record = {
    inputMessages: ["shared input"],
    messageIds: [saved.message.id],
  };
  await a.generationRepository.recordInputWithMessages(ga.id, record);
  await b.generationRepository.recordInputWithMessages(gb.id, record);
  assert.equal(
    (await a.messageRepository.findById(saved.message.id)).generationId,
    null,
  );
  const output = {
    ...(await a.channel.send({ content: "delivered" })),
    author: { platformUserId: a.botId, handle: "a", isBot: false },
  };
  const received = await b.messageService.saveMessage(output);
  await b.messageService.updateMessage(
    { ...output, content: "edited before confirmation", editedAt: new Date() },
    { observed: true },
  );
  const confirmed = await a.messageService.saveMessage(output, ga.id, [], {
    kind: "SENT",
  });
  assert.equal(confirmed.message.id, received.message.id);
  assert.equal(confirmed.message.content, "edited before confirmation");
  assert.equal(confirmed.message.generationId, ga.id);
  assert.equal(
    (
      await a.rerollConversation.prepare({
        platform: "cli",
        platformMessageId: output.platformMessageId,
      })
    ).status,
    "READY",
  );
  assert.equal(
    (await b.messageRepository.findById(received.message.id)).generationId,
    ga.id,
  );
  await b.generationRepository.recordInputWithMessages(gb.id, {
    inputMessages: ["delivered"],
    messageIds: [received.message.id],
  });
  assert.equal(
    (await a.messageRepository.findById(received.message.id)).generationId,
    ga.id,
  );
  await a.messageService.saveMessage(output, ga.id, [], { kind: "SENT" });
  assert.equal(
    await prisma.observation.count({
      where: { messageId: received.message.id, kind: "SENT" },
    }),
    1,
  );
  await b.messageService.readRecentHistory({
    ...b.channel,
    readHistory: async () => [output],
  });
  assert.equal(
    (
      await prisma.observation.findFirst({
        where: { messageId: received.message.id, kind: "SENT" },
      })
    ).snapshotContent,
    "delivered",
  );
  await a.generationRepository.discard(ga.id);
  assert.ok(
    (
      await b.observationRepository.snapshot(saved.channel.id)
    ).observations.some(
      (observation) =>
        observation.source === "HISTORY" && observation.generationId === ga.id,
    ),
  );
  assert.ok(
    (
      await b.observationRepository.snapshot(saved.channel.id)
    ).observations.some(
      (observation) => observation.messageId === received.message.id,
    ),
  );
  assert.ok(
    !(
      await a.observationRepository.snapshot(saved.channel.id)
    ).observations.some(
      (observation) => observation.messageId === received.message.id,
    ),
  );
});

test("new sessions read the last 50 CLI messages once, exclude triggering input and never reread mid-session", async () => {
  const { readCliHistory } = await import("../../src/platforms/cli/history.js");
  const h = createHarness({ generateTextFn: async () => fakeTextResult("") });
  const channel = await h.activate();
  for (let i = 0; i < 55; i++) {
    await h.messageService.saveMessage(
      createUserMessage(h, { id: randomUUID(), content: `past ${i}` }),
      null,
      [],
      { observed: false },
    );
  }
  assert.deepEqual(
    (await h.observationRepository.snapshot(channel.id)).observations,
    [],
  );
  let reads = 0;
  h.channel.readHistory = async (options) => {
    reads++;
    assert.equal(options.limit, 50);
    return readCliHistory(
      h.messageRepository,
      h.channel.platformChannelId,
      options,
    );
  };
  const message = createUserMessage(h, { id: randomUUID(), content: "start" });
  await h.receive("CREATE", { message });
  await h.receive("CREATE", { message });
  assert.equal(reads, 1);
  const snapshot = await h.observationRepository.snapshot(channel.id);
  assert.equal(
    snapshot.observations.filter(
      (observation) => observation.source === "HISTORY",
    ).length,
    50,
  );
  assert.deepEqual(
    snapshot.observations
      .filter((observation) => observation.source === "HISTORY")
      .map((observation) => observation.snapshotContent),
    Array.from({ length: 50 }, (_, i) => `past ${i + 5}`),
  );
  assert.deepEqual(
    (await h.historyService.fetchHistoryData(channel.id, h.botId))
      .inputMessages,
    ["start"],
  );
  await h.flush();
  await h.receive("CREATE", {
    message: createUserMessage(h, {
      id: randomUUID(),
      content: "same session",
    }),
  });
  assert.equal(reads, 1);
  await h.flush();
  h.setTime(600_000);
  await h.receive("CREATE", {
    message: createUserMessage(h, { id: randomUUID(), content: "new session" }),
  });
  assert.equal(reads, 2);
  assert.equal(h.bufferedRequests.length, 3);
});

test("history read failures, revoked access and foreign channel snapshots never fall back to shared rows", async () => {
  const [a, b] = observerPair();
  const original = createUserMessage(a, {
    id: randomUUID(),
    content: "shared secret",
  });
  const saved = await a.messageService.saveMessage(original);
  const failed = {
    ...b.channel,
    readHistory: async () => {
      throw new Error("History access denied");
    },
  };
  assert.equal(await b.messageService.readRecentHistory(failed), 0);
  assert.deepEqual(
    (await b.observationRepository.snapshot(saved.channel.id)).observations,
    [],
  );
  let allowed = true;
  const revoked = {
    ...b.channel,
    readHistory: async () => {
      allowed = false;
      return [original];
    },
  };
  await b.messageService.readRecentHistory(revoked, {
    canRead: async () => allowed,
  });
  assert.deepEqual(
    (await b.observationRepository.snapshot(saved.channel.id)).observations,
    [],
  );
  const foreign = { ...original, platformChannelId: randomUUID() };
  await assert.rejects(
    b.messageService.readRecentHistory({
      ...b.channel,
      readHistory: async () => [foreign],
    }),
    /authorized channel/,
  );
  assert.deepEqual(
    (await b.observationRepository.snapshot(saved.channel.id)).observations,
    [],
  );
});

test("attachment revisions are received snapshots and missing revision identity rolls back an observed edit", async () => {
  const [a, b] = observerPair();
  const original = {
    ...createUserMessage(a, { id: randomUUID(), content: "same text" }),
    attachments: [{ name: "old.png" }],
  };
  const saved = await a.messageService.saveMessage(original);
  await b.messageService.saveMessage(original);
  assert.equal(
    (await b.messageService.updateMessage(original, { observed: true }))
      .observedChanged,
    false,
  );
  const version = {
    ...original,
    attachments: [{ name: "new.png" }],
    editedAt: new Date(),
  };
  await a.messageService.updateMessage(version, { observed: true });
  const context = await b.observationRepository.snapshot(saved.channel.id);
  assert.equal(
    context.observations[0].snapshotAttachmentsJson,
    JSON.stringify(original.attachments),
  );
  await assert.rejects(
    b.messageService.updateMessage(
      { ...original, content: "invalid revision" },
      { observed: true },
    ),
    /observationId or editedAt/,
  );
  assert.equal(
    (await b.messageRepository.findById(saved.message.id)).content,
    "same text",
  );
  const witnessed = await b.messageService.updateMessage(version, {
    observed: true,
  });
  assert.equal(witnessed.observedChanged, true);
  const observed = (
    await b.observationRepository.snapshot(saved.channel.id)
  ).observations.at(-1);
  assert.equal(
    observed.snapshotAttachmentsJson,
    JSON.stringify(version.attachments),
  );
});

test("characters converse as owned bots while cancellation, reroll, policies and log subscriptions stay scoped", async () => {
  const { BotAccountService } = await import(
    "../../src/accounts/BotAccountService.js"
  );
  const { PolicyRepository } = await import(
    "../../src/repositories/PolicyRepository.js"
  );
  const { DiscordLogRepository } = await import(
    "../../src/platforms/discord/logging/DiscordLogRepository.js"
  );
  const { GetGenerationInfo } = await import(
    "../../src/application/GetGenerationInfo.js"
  );
  const { ChannelCatalog } = await import(
    "../../src/application/ChannelCatalog.js"
  );
  const suffix = randomUUID(),
    platformChannelId = randomUUID();
  const started = deferred(),
    release = deferred();
  let calls = 0;
  const a = createHarness({
    characterId: `a-${suffix}`,
    platformChannelId,
    generateTextFn: async () => fakeTextResult("## messages\nA says hello"),
  });
  const b = createHarness({
    characterId: `b-${suffix}`,
    platformChannelId,
    generateTextFn: async () => {
      if (++calls === 1) {
        started.resolve();
        await release.promise;
        return fakeTextResult("## messages\nstale B");
      }
      return fakeTextResult("## messages\nB answers A");
    },
  });
  for (const h of [a, b])
    await new BotAccountService(new PlatformAccountRepository(), {
      get: () => h.messageService.characterId,
    }).initBotAccount({ platform: "cli", platformId: h.botId });
  const channel = await a.activate();
  const human = createUserMessage(a, {
    id: randomUUID(),
    content: "talk together",
  });
  await a.receive("CREATE", { message: human });
  await b.receive("CREATE", { message: human });
  const pendingB = b.flush();
  await started.promise;
  await a.flush();
  const bFirst = await prisma.generation.findFirst({
    where: { characterId: b.messageService.characterId, channelId: channel.id },
  });
  assert.equal(bFirst.status, "PROCESSING", "A's generation must not cancel B");
  const aGeneration = await prisma.generation.findFirst({
    where: { characterId: a.messageService.characterId, channelId: channel.id },
  });
  const aOutput = (
    await a.messageRepository.findByGenerationId(aGeneration.id)
  )[0];
  const normalized = (h, output) => ({
    platform: "cli",
    platformMessageId: output.platformId,
    platformChannelId,
    platformServerId: null,
    content: output.content,
    sentAt: output.sentAt,
    author: { platformUserId: h.botId, handle: h.botId, isBot: true },
  });
  await b.receive("CREATE", { message: normalized(a, aOutput) });
  release.resolve();
  await pendingB;
  await b.flush();
  assert.deepEqual(b.sentMessages, ["B answers A"]);
  const bGeneration = await prisma.generation.findFirst({
    where: {
      characterId: b.messageService.characterId,
      channelId: channel.id,
      status: "COMPLETED",
    },
  });
  assert.ok(
    JSON.parse(bGeneration.input).messages.some(
      (message) => message.content === "A says hello",
    ),
  );
  const bOutput = (
    await b.messageRepository.findByGenerationId(bGeneration.id)
  )[0];
  await a.receive("CREATE", { message: normalized(b, bOutput) });
  assert.ok(
    (
      await a.historyService.fetchHistoryData(channel.id, a.botId)
    ).inputMessages.includes("B answers A"),
  );
  assert.equal(
    (
      await a.rerollConversation.prepare({
        platform: "cli",
        platformMessageId: bOutput.platformId,
      })
    ).status,
    "NOT_REROLLABLE",
  );
  assert.equal(
    await new GetGenerationInfo(
      a.messageRepository,
      a.messageService.characterId,
    ).execute({ platform: "cli", platformMessageId: bOutput.platformId }),
    null,
  );
  assert.equal(await a.generationRepository.findById(bGeneration.id), null);
  const privateImage = await b.generationRepository.create({
    channelId: channel.id,
    type: "IMAGE",
    status: "COMPLETED",
    input: "private image prompt",
  });
  assert.equal(
    (await a.messageRepository.findGenerationInputsByIds([privateImage.id]))
      .size,
    0,
  );
  assert.equal(
    (
      await b.messageRepository.findGenerationInputsByIds([privateImage.id])
    ).get(privateImage.id),
    "private image prompt",
  );
  await assert.rejects(a.generationRepository.discard(bGeneration.id));

  const pa = new PolicyRepository(a.messageService.characterId),
    pb = new PolicyRepository(b.messageService.characterId);
  const policy = {
    platform: "discord",
    type: "conversation",
    scope: "server",
    targetId: suffix,
    platformServerId: suffix,
    updatedBy: "fixture",
  };
  await pa.set({ ...policy, effect: "allow" });
  await pb.set({ ...policy, effect: "deny" });
  assert.equal((await pa.list(policy))[0].effect, "allow");
  assert.equal((await pb.list(policy))[0].effect, "deny");
  const logsA = new DiscordLogRepository(a.messageService.characterId),
    logsB = new DiscordLogRepository(b.messageService.characterId);
  const ownDeletion = await prisma.observation.create({
    data: {
      characterId: a.messageService.characterId,
      channelId: channel.id,
      messageId: aOutput.id,
      platform: "cli",
      platformMessageId: aOutput.platformId,
      kind: "DELETE",
      source: "LIVE",
    },
  });
  const pendingInputs = await logsA.pendingObservations(channel.id);
  assert.equal(
    pendingInputs.some(({ id }) => id === ownDeletion.id),
    false,
  );
  assert.ok(
    pendingInputs.some(
      ({ channelMessageNo }) => channelMessageNo === bOutput.channelMessageNo,
    ),
    "Other characters remain pending inputs while self deletions do not",
  );
  const logId = randomUUID();
  await logsA.configure({ guildId: suffix, channelId: logId, enabled: true });
  const logChannel = await new ChannelRepository().findByPlatformId(
    "discord",
    logId,
  );
  assert.equal((await logsA.destinations()).length, 1);
  assert.equal((await logsB.destinations()).length, 0);
  for (const h of [a, b])
    assert.deepEqual(
      await h.receive("CREATE", {
        channel: { platform: "discord", platformChannelId: logId },
        message: undefined,
        loadMessage: () => assert.fail("No log-channel observation"),
      }),
      { changed: false },
    );
  const logGenerationA = await a.generationRepository.create({
    channelId: logChannel.id,
    status: "PROCESSING",
  });
  const logGenerationB = await b.generationRepository.create({
    channelId: logChannel.id,
    status: "PROCESSING",
  });
  assert.equal(
    (await logsA.generation(logGenerationA.id, suffix)).id,
    logGenerationA.id,
  );
  assert.equal(await logsA.generation(logGenerationB.id, suffix), null);
  await a.generationRepository.cancelInProgress();
  assert.equal(
    (await b.generationRepository.findById(logGenerationB.id)).status,
    "PROCESSING",
  );
  await logsB.configure({ guildId: suffix, channelId: logId, enabled: true });
  await logsA.configure({ guildId: suffix, channelId: logId, enabled: false });
  assert.equal(
    (await new ChannelRepository().findByPlatformId("discord", logId))
      .logEnabled,
    true,
  );
  await logsB.configure({ guildId: suffix, channelId: logId, enabled: false });
  assert.equal(
    (await new ChannelRepository().findByPlatformId("discord", logId))
      .logEnabled,
    false,
  );
  const catalogA = new ChannelCatalog(
    new ChannelRepository(),
    a.messageRepository,
    pa,
  );
  const catalogB = new ChannelCatalog(
    new ChannelRepository(),
    b.messageRepository,
    pb,
  );
  const localId = randomUUID();
  await catalogA.create({ platform: "cli", platformChannelId: localId });
  assert.ok(
    (await catalogA.list({ platform: "cli" })).some(
      (entry) => entry.id === localId,
    ),
  );
  assert.equal(
    (await catalogB.list({ platform: "cli" })).some(
      (entry) => entry.id === localId,
    ),
    false,
  );
});

test("one character runs two platform conversations concurrently with separate cursors and the correct sending account", async () => {
  const id = `multi-${randomUUID()}`;
  const started = deferred(),
    release = deferred();
  const h = createHarness({
    characterId: id,
    generateTextFn: async (request) => {
      if (
        request.messages.some((message) =>
          message.content.includes("first platform input"),
        )
      ) {
        started.resolve();
        await release.promise;
        return fakeTextResult("## messages\nfirst reply");
      }
      return fakeTextResult("## messages\nsecond reply");
    },
  });
  const secondChannelId = randomUUID(),
    secondSelf = `self-${randomUUID()}`;
  const sent = [];
  const second = {
    platform: "test",
    platformChannelId: secondChannelId,
    constraints: { maxTextLength: 80, attachments: false },
    async send({ content }) {
      sent.push(content);
      return {
        platform: "test",
        platformMessageId: randomUUID(),
        platformChannelId: secondChannelId,
        platformServerId: null,
        content,
        sentAt: new Date(),
        author: { platformUserId: secondSelf, handle: "self", isBot: false },
      };
    },
  };
  const firstChannel = await h.activate();
  const secondChannel = await new ChannelRepository().upsert({
    platform: "test",
    platformId: secondChannelId,
  });
  await h.receive("CREATE", {
    message: createUserMessage(h, {
      id: randomUUID(),
      content: "first platform input",
    }),
  });
  const firstRequest = h.bufferedRequests.at(-1);
  await h.messageHandler.handle({
    kind: "CREATE",
    channel: second,
    botId: secondSelf,
    message: {
      platform: "test",
      platformMessageId: randomUUID(),
      platformChannelId: secondChannelId,
      content: "second platform input",
      author: { platformUserId: "human-test", handle: "human", isBot: false },
    },
  });
  const secondRequest = h.bufferedRequests.at(-1);
  const pending = h.chatFlow.execute(firstRequest);
  await started.promise;
  await h.chatFlow.execute(secondRequest);
  assert.deepEqual(sent, ["second reply"]);
  assert.deepEqual(h.sentMessages, []);
  const firstGeneration = await prisma.generation.findFirst({
    where: { characterId: id, channelId: firstChannel.id },
  });
  assert.equal(firstGeneration.status, "PROCESSING");
  release.resolve();
  await pending;
  assert.deepEqual(h.sentMessages, ["first reply"]);
  const states = await prisma.conversationState.findMany({
    where: { characterId: id },
  });
  assert.equal(states.length, 2);
  assert.deepEqual(
    new Set(states.map((state) => state.channelId)),
    new Set([firstChannel.id, secondChannel.id]),
  );
  const secondOutput = await prisma.message.findFirst({
    where: { channelId: secondChannel.id, generationId: { not: null } },
    include: { author: true },
  });
  assert.equal(secondOutput.author.platformId, secondSelf);
  assert.equal(secondOutput.isBot, false);
});

test("historyLimit bounds only handled observations, keeps all 21 inputs and rejects hidden action targets", async () => {
  const modelCalls = [];
  let reaction,
    dispatched = 0;
  const h = createHarness({
    historyLimit: 20,
    messageTools: true,
    humanize: { enabled: false },
    generateTextFn: async (request) => {
      modelCalls.push(request);
      if (modelCalls.length === 2)
        reaction = await request.tools.react.execute({
          targetMessageNo: 1,
          emoji: "👍",
        });
      return fakeTextResult("## messages\nreceived");
    },
  });
  h.channel.react = async () => {
    dispatched++;
  };
  const channel = await h.activate();
  const add = async (content) =>
    h.messageService.saveMessage(
      createUserMessage(h, { id: randomUUID(), content }),
    );
  for (let i = 1; i <= 25; i++) await add("past " + i);
  await h.executeChat();
  for (let i = 1; i <= 21; i++) await add("new " + i);
  await h.executeChat();
  const [first, second] = await prisma.generation.findMany({
    where: { channelId: channel.id, type: "CHAT" },
    orderBy: { id: "asc" },
  });
  assert.equal(second.status, "COMPLETED");
  const input = JSON.parse(second.input);
  const snapshot = input.observationSnapshot;
  assert.equal(
    snapshot.fromExclusive,
    JSON.parse(first.input).observationSnapshot.throughInclusive,
  );
  // The first reply (SENT) was confirmed after the original input snapshot.
  assert.equal(snapshot.observations.length, 20 + 1 + 21);
  assert.equal(snapshot.observations[0].snapshotContent, "past 6");
  assert.equal(snapshot.inputObservationIds.length, 21);
  assert.deepEqual(
    input.messages.map((row) => row.content),
    Array.from({ length: 21 }, (_, i) => "new " + (i + 1)),
  );
  assert.equal(hasObservation(modelCalls[1].messages, "user", "past 1"), false);
  for (let i = 1; i <= 21; i++)
    assert.ok(hasObservation(modelCalls[1].messages, "user", "new " + i));
  assert.match(reaction.error, /has not been observed/);
  assert.equal(dispatched, 0);
  const next = await h.observationRepository.snapshot(channel.id);
  assert.equal(next.fromExclusive, snapshot.throughInclusive);
  assert.equal(next.observations.length, 21);
});

test("duplicate start cannot finish the real turn, and stale timers cannot supersede a reroll", async () => {
  const started = deferred(),
    finish = deferred();
  let calls = 0;
  const h = createHarness({
    humanize: { enabled: false },
    generateTextFn: async () => {
      calls++;
      if (calls === 1) {
        started.resolve();
        await finish.promise;
      }
      return fakeTextResult("## messages\nanswer " + calls);
    },
  });
  const channel = await h.activate();
  const receive = (content) =>
    h.receive("CREATE", {
      message: createUserMessage(h, { id: randomUUID(), content }),
    });
  await receive("original");
  const running = h.flush();
  await started.promise;
  await h.flush();
  assert.equal(calls, 1);
  finish.resolve();
  await running;
  assert.deepEqual(h.sentMessages, ["answer 1"]);
  const output = await prisma.message.findFirst({
    where: { channelId: channel.id, isBot: true },
  });
  await receive("additional");
  const stale = h.bufferedRequests.at(-1);
  await h.rerollConversation.execute({
    platform: "cli",
    generationId: output.generationId,
    platformMessageIds: [output.platformId],
    conversationRequest: {
      channelPort: h.channel,
      internalChannelId: channel.id,
      botId: h.botId,
    },
  });
  await h.chatFlow.execute(stale);
  assert.equal(calls, 2);
  const latest = await prisma.generation.findFirst({
    where: { channelId: channel.id },
    orderBy: { id: "desc" },
  });
  assert.deepEqual(
    JSON.parse(latest.input).messages.map((m) => m.content),
    ["original", "additional"],
  );
  assert.equal(latest.status, "COMPLETED");
});
