import { testSession } from "../helpers/turns.js";
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Set the DB URL before importing any repositories. Never touch the service DB.
const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "aimate-vision-"));
process.env.DATABASE_URL = `file:${path.join(tempDir, "vision.db")}`;
await fs.writeFile(path.join(tempDir, "vision.db"), "");
execFileSync(
  process.execPath,
  [
    "node_modules/prisma/build/index.js",
    "db",
    "push",
    "--skip-generate",
    "--schema",
    "prisma/schema.prisma",
  ],
  {
    env: { ...process.env },
    stdio: "pipe",
  },
);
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
const { MessageService } = await import("../../src/messages/MessageService.js");
const { HistoryService } = await import(
  "../../src/chat/context/HistoryService.js"
);
const { SequenceBuilder } = await import(
  "../../src/chat/context/SequenceBuilder.js"
);
const { ChatContextPreparer } = await import(
  "../../src/chat/context/ChatContextPreparer.js"
);
const { MessageHandler } = await import("../../src/messages/MessageHandler.js");
const { DecisionContext } = await import(
  "../../src/chat/decision/DecisionContext.js"
);
const { adaptMessageData } = await import(
  "../../src/platforms/discord/adapter.js"
);
const { loadChatImages } = await import("../../src/ai/DiscordImageLoader.js");
const { toModelMessages } = await import("../../src/ai/chat.js");

test.after(async () => {
  await prisma.$disconnect();
  await fs.rm(tempDir, { recursive: true, force: true });
});

const config = (character) => ({
  get: (key) => ({ character, "ai.chat.prompt": "minimal" })[key],
});
function harness(character) {
  const cfg = config(character);
  const observations = new ObservationRepository(cfg);
  const messages = new MessageRepository(cfg);
  const service = new MessageService(
    new UserRepository(),
    new PlatformAccountRepository(),
    new ChannelRepository(),
    new ServerRepository(),
    messages,
    observations,
    cfg,
  );
  const history = new HistoryService(observations, messages);
  const builder = new SequenceBuilder(
    {
      buildContext: async () => ({
        config: {},
        system: { now: { timezone: "Asia/Seoul", raw: "now" } },
      }),
      renderFile: async () => "fixture instructions",
      render: async () => "fixture identity",
    },
    { promptsRoot: "test/fixtures/prompts" },
  );
  return {
    service,
    history,
    observations,
    preparer: new ChatContextPreparer(history, cfg, builder),
  };
}
const attachment = (id = "456") => ({
  id,
  name: "photo.png",
  url: `https://cdn.discordapp.com/attachments/123/${id}/photo.png?ex=signed`,
  contentType: "image/png",
});
function discordMessage(extra = {}) {
  return adaptMessageData({
    id: "image-only",
    channelId: "channel",
    guildId: null,
    content: "",
    createdAt: new Date("2026-12-01T03:34:00Z"),
    editedAt: null,
    attachments: new Map([["456", attachment()]]),
    author: { id: "human", username: "user", bot: false },
    ...extra,
  });
}
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8V8AAAAASUVORK5CYII=",
  "base64",
);

test("Discord attachment-only input is accepted, snapshotted, visible to Decision and passed through context to SDK parts", async () => {
  const h = harness("vision-a");
  const queued = [];
  const channel = { platform: "discord", platformChannelId: "channel" };
  const session = testSession();
  const handler = new MessageHandler(
    h.service,
    {
      add: (request) => queued.push(request),
    },
    new ChannelRepository(),
    session,
    { isEnabled: async () => true },
  );
  const message = discordMessage();
  await handler.handle({ kind: "CREATE", message, channel, botId: "bot" });
  assert.equal(queued.length, 1);
  assert.equal(queued[0].message.content, "");
  const channelRecord = await prisma.channel.findUnique({
    where: {
      platform_platformId: { platform: "discord", platformId: "channel" },
    },
  });
  const observed = await prisma.observation.findFirst({
    where: { characterId: "vision-a" },
  });
  assert.equal(observed.snapshotContent, "");
  assert.deepEqual(
    JSON.parse(observed.snapshotAttachmentsJson),
    message.attachments,
  );
  const prepared = await h.preparer.prepare(
    channelRecord.id,
    "bot",
    channelRecord,
  );
  assert.deepEqual(prepared.observationSnapshot.inputObservationIds, [
    observed.id,
  ]);
  assert.match(prepared.inputMessages[0], /첨부파일 1개/);
  const imageMessage = prepared.context.find(
    (item) => item.imageInputs?.length,
  );
  assert.match(imageMessage.content, /\[12:34\]/);
  assert.match(imageMessage.content, /#1/);
  const loaded = await loadChatImages(prepared.context, {
    fetchFn: async () =>
      new Response(png, { headers: { "content-type": "image/png" } }),
  });
  const sdkImage = toModelMessages(loaded).find((item) =>
    Array.isArray(item.content),
  );
  assert.deepEqual(sdkImage.content[1].data.data, png);
  assert.match(sdkImage.content[0].text, /\[12:34\]/);
  assert.doesNotMatch(
    JSON.stringify(prepared.observationSnapshot),
    /base64|"type":"Buffer"/,
  );
  const decision = new DecisionContext(
    h.observations,
    {
      maxContextMessages: 20,
      maxContextTokens: 4000,
      character: "fixture",
      rules: "fixture",
    },
    { isEnabled: async () => true },
    { timeZone: "Asia/Seoul" },
  );
  const { state } = await decision.build(
    queued[0],
    {
      ids: new Set([message.platformMessageId]),
      metadata: new Map(),
      throughObservationId: 0,
      lastAt: performance.now(),
      rechecks: 0,
      omitted: 0,
    },
    { active: false, inputThroughObservationId: 0 },
    new AbortController().signal,
  );
  assert.ok(state.messages[0].tags.includes("첨부"));
  assert.ok(state.messages[0].tags.includes("새 입력"));

  // The ordinary buffer path also accepts empty text without special casing it.
  handler.conversationBuffer.add = async (input, scope) =>
    queued.push(await scope.replace(input, input.receivedAt));
  await handler.handle({
    kind: "CREATE",
    message: discordMessage({ id: "buffer-image" }),
    channel,
    botId: "bot",
  });
  assert.equal(queued.length, 2);
  assert.ok(queued[1].turnId);
});

test("edits, unobserved updates, deletion and reroll use each character's immutable attachment snapshots", async () => {
  const a = harness("vision-edit-a");
  const b = harness("vision-edit-b");
  const original = discordMessage({
    id: "edited-image",
    channelId: "edited-channel",
    content: "원문",
  });
  const { channel } = await a.service.saveMessage(original);
  await b.service.saveMessage(original);
  const first = await a.history.fetchHistoryData(channel.id, "bot");
  const generation = await prisma.generation.create({
    data: {
      characterId: "vision-edit-a",
      channelId: channel.id,
      type: "CHAT",
      status: "COMPLETED",
      input: JSON.stringify({ observationSnapshot: first.observationSnapshot }),
    },
  });
  const edited = {
    ...original,
    content: "수정문",
    editedAt: new Date("2026-12-01T04:00:00Z"),
    attachments: [attachment("789")],
  };
  await a.service.updateMessage(edited, { observed: true });
  const aRead = await a.history.fetchHistoryData(channel.id, "bot");
  assert.equal(aRead.pendingMessages[0].imageInputs[0].url, attachment().url);
  assert.equal(
    aRead.pendingMessages[1].imageInputs[0].url,
    attachment("789").url,
  );
  assert.match(aRead.pendingMessages[1].content, /수정 목격/);
  const bRead = await b.history.fetchHistoryData(channel.id, "bot");
  assert.equal(bRead.pendingMessages.length, 1);
  assert.equal(bRead.pendingMessages[0].imageInputs[0].url, attachment().url);
  // A later unobserved update must not leak into B's deletion observation.
  await a.service.updateMessage(
    {
      ...edited,
      content: "보지 못한 변경",
      editedAt: new Date("2026-12-01T05:00:00Z"),
      attachments: [],
    },
    { observed: false },
  );
  await b.service.deleteMessages(
    "discord",
    [original.platformMessageId],
    channel.id,
    { observed: true },
  );
  const deleted = await b.history.fetchHistoryData(channel.id, "bot");
  assert.match(deleted.pendingMessages[1].content, /삭제 목격/);
  assert.equal(deleted.pendingMessages[1].imageInputs[0].url, attachment().url);
  const replayed = await a.history.fetchHistoryData(
    channel.id,
    "bot",
    generation.id,
  );
  assert.equal(
    replayed.pendingMessages[0].imageInputs[0].url,
    attachment().url,
  );
  assert.ok(
    replayed.observationSnapshot.inputObservationIds.includes(
      first.observationSnapshot.observations[0].id,
    ),
  );
  assert.deepEqual(
    JSON.parse(
      (await prisma.generation.findUnique({ where: { id: generation.id } }))
        .input,
    ).observationSnapshot,
    JSON.parse(JSON.stringify(first.observationSnapshot)),
  );
});

test("historical attachment reads provide context without becoming new input", async () => {
  const h = harness("vision-history");
  const message = discordMessage({
    id: "historical",
    channelId: "history-channel",
    editedAt: new Date(),
  });
  const { channel } = await h.service.saveMessage(message, null, undefined, {
    source: "HISTORY",
  });
  const prepared = await h.preparer.prepare(channel.id, "bot", channel);
  assert.deepEqual(prepared.messageIds, []);
  assert.deepEqual(prepared.observationSnapshot.inputObservationIds, []);
  const image = prepared.context.find((item) => item.imageInputs?.length);
  assert.match(image.content, /과거 내역/);
  assert.match(image.content, /편집 시점은 목격하지 않음/);
  assert.equal(image.imageInputs[0].url, attachment().url);
});
