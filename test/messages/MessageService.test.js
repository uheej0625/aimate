import test from "node:test";
import assert from "node:assert";
const observedAt = new Date("2026-09-20T00:00:00Z");
const sentAt = new Date("2026-09-19T23:00:00Z");

import { MessageService } from "../../src/messages/MessageService.js";

function createService({
  userRepository = {},
  platformAccountRepository = {},
  messageRepository = {},
  observationRepository = {},
} = {}) {
  const observations = [];
  const defaults = {
    transaction: async (callback) => await callback({}),
    findByPlatformIdInTransaction: async () => null,
    upsertInTransaction: async (_tx, data) => ({ id: 1, ...data }),
    findByPlatformIdsInTransaction: async () => [],
    findActiveByChannelInTransaction: async () => [],
    softDeleteByIdsInTransaction: async (_tx, ids) => ids.length,
  };
  const observationDefaults = {
    findObservation: async () => null,
    findLatestForMessage: async () => null,
    create: async (_tx, data) => {
      observations.push(data);
      return data;
    },
  };

  return {
    observations,
    service: new MessageService(
      { create: async () => ({ id: "user-123" }), ...userRepository },
      {
        findByPlatformId: async () => null,
        upsert: async (data) => ({ id: "account-123", ...data }),
        ...platformAccountRepository,
      },
      { upsert: async (data) => ({ id: "channel-123", ...data }) },
      { upsert: async (data) => ({ id: "server-123", ...data }) },
      { ...defaults, ...messageRepository },
      { ...observationDefaults, ...observationRepository },
      { get: (key) => (key === "character" ? "fixture" : undefined) },
    ),
  };
}

function normalizedMessage(overrides = {}) {
  return {
    platform: "discord",
    platformMessageId: "message-1",
    platformChannelId: "channel-1",
    platformServerId: "server-1",
    author: {
      platformUserId: "author-1",
      handle: "user",
      displayName: "User",
      isBot: false,
    },
    content: "Hello",
    sentAt,
    ...overrides,
  };
}

test("saveMessage creates only missing users and refreshes the account through one upsert", async (t) => {
  for (const existing of [
    null,
    {
      id: "existing-account",
      userId: "existing-user",
      user: { characterId: "other-character" },
    },
  ]) {
    const create = t.mock.fn(async () => ({ id: "new-user" }));
    const upsert = t.mock.fn(async (data) => ({
      id: "saved-account",
      ...data,
    }));
    const { service } = createService({
      userRepository: { create },
      platformAccountRepository: {
        findByPlatformId: async () => existing,
        upsert,
      },
    });

    const result = await service.saveMessage(normalizedMessage());

    assert.equal(create.mock.callCount(), existing ? 0 : 1);
    assert.equal(upsert.mock.callCount(), 1);
    assert.deepStrictEqual(upsert.mock.calls[0].arguments, [
      {
        platform: "discord",
        platformId: "author-1",
        userId: existing?.userId ?? "new-user",
        handle: "user",
        displayName: "User",
      },
    ]);
    assert.equal(result.authorCharacterId, existing?.user.characterId ?? null);
    assert.equal(result.message.authorId, "saved-account");
  }
});

test("MessageService saves a message and records its observed state", async () => {
  let savedData;
  const { service, observations } = createService({
    messageRepository: {
      upsertInTransaction: async (_tx, data) => {
        savedData = data;
        return { id: 1, ...data };
      },
    },
  });

  const result = await service.saveMessage(
    normalizedMessage(),
    null,
    [{ name: "note.txt" }],
    { observedAt },
  );

  assert.strictEqual(result.message.content, "Hello");
  assert.strictEqual(result.channel.id, "channel-123");
  assert.strictEqual(result.platformAccount.id, "account-123");
  assert.strictEqual(result.changed, true);
  assert.strictEqual(savedData.generationId, null);
  assert.strictEqual(savedData.sentAt, sentAt);
  assert.deepStrictEqual(observations, [
    {
      characterId: "fixture",
      channelId: "channel-123",
      messageId: 1,
      platform: "discord",
      platformMessageId: "message-1",
      kind: "READ",
      source: "LIVE",
      observationKey: "CREATE",
      editedAt: null,
      observedAt,
      snapshotContent: "Hello",
      snapshotAttachmentsJson: JSON.stringify([{ name: "note.txt" }]),
      generationId: null,
    },
  ]);
});

test("MessageService stores the current state of a first-seen edit without inventing an observation", async () => {
  const { service, observations } = createService();

  const result = await service.updateMessage(
    normalizedMessage({ platformMessageId: "missing", content: "edited" }),
  );

  assert.equal(result.changed, true);
  assert.equal(result.message.content, "edited");
  assert.deepStrictEqual(observations, []);
});

test("MessageService records an update with the post-update snapshot", async () => {
  const existing = {
    id: 1,
    channelId: "channel-123",
    platform: "discord",
    platformId: "message-1",
    editedAt: null,
    content: "before",
    attachmentsJson: "[]",
    generationId: "generation-1",
  };
  const { service, observations } = createService({
    messageRepository: {
      findByPlatformIdInTransaction: async () => existing,
    },
    observationRepository: {
      findLatestForMessage: async () => ({ generationId: "generation-1" }),
    },
  });

  const result = await service.updateMessage(
    normalizedMessage({ content: "after", observationId: "revision-1" }),
    { observed: true, observedAt },
  );

  assert.strictEqual(result.changed, true);
  assert.deepStrictEqual(observations, [
    {
      characterId: "fixture",
      channelId: "channel-123",
      messageId: 1,
      platform: "discord",
      platformMessageId: "message-1",
      kind: "EDIT",
      source: "LIVE",
      observationKey: "EDIT:revision-1",
      previousContent: null,
      editedAt: null,
      observedAt,
      snapshotContent: "after",
      snapshotAttachmentsJson: null,
      generationId: "generation-1",
    },
  ]);
});

test("MessageService soft deletes rows after recording delete observations", async () => {
  const messages = [
    {
      id: 1,
      channelId: "channel-123",
      platform: "discord",
      platformId: "one",
      content: "first",
      attachmentsJson: null,
    },
    {
      id: 2,
      channelId: "channel-123",
      platform: "discord",
      platformId: "two",
      content: "second",
      attachmentsJson: "[]",
    },
  ];
  let deletedIds;
  const { service, observations } = createService({
    messageRepository: {
      findByPlatformIdsInTransaction: async () => messages,
      softDeleteByIdsInTransaction: async (_tx, ids) => {
        deletedIds = ids;
        return ids.length;
      },
    },
  });

  const result = await service.deleteMessages("discord", ["one", "two"], null, {
    observed: true,
    observedAt,
  });

  assert.deepStrictEqual(result, {
    deletedCount: 2,
    deletedMessages: messages,
    observedMessages: messages,
  });
  assert.deepStrictEqual(deletedIds, [1, 2]);
  assert.deepStrictEqual(
    observations.map((observation) => [
      observation.kind,
      observation.snapshotContent,
    ]),
    [
      ["DELETE", null],
      ["DELETE", null],
    ],
  );
});
