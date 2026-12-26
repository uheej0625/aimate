import { begin, enqueue } from "../helpers/turns.js";
import test from "node:test";
import assert from "node:assert";
import { readFile } from "node:fs/promises";
import { createCharacterConfigManager } from "../../src/config/index.js";
import { createContainer } from "../../src/core/container.js";
import { AppEvents } from "../../src/core/EventBus.js";
import { loadAiCredentials } from "../../src/ai/credentials.js";
import { createHost } from "../../src/core/host.js";
import { createDiscordConnection } from "../../src/platforms/discord/createDiscordApplication.js";
import { DiscordPolicyService } from "../../src/platforms/discord/policy/DiscordPolicyService.js";
import { DiscordLogService } from "../../src/platforms/discord/logging/DiscordLogService.js";
import { CharacterContextBuilder } from "../../src/character/CharacterContextBuilder.js";
import { ConversationDecider } from "../../src/ai/ConversationDecider.js";

// Runtime composition tests must not require a developer's private character files.
// Character configuration validation is covered by test/character/config.test.js.
test.beforeEach((t) => {
  t.mock.method(CharacterContextBuilder.prototype, "loadConfig", async () => ({
    timezone: "Asia/Seoul",
  }));
  t.mock.method(ConversationDecider.prototype, "loadPrompt", async function () {
    this.prompt = JSON.parse(
      await readFile(
        new URL(
          "../fixtures/prompts/minimal/decision/prompt.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    return this.prompt;
  });
});

test("createContainer exposes only application entrypoint dependencies", async (t) => {
  const configManager = createCharacterConfigManager({
    env: {
      AI_GATEWAY_API_KEY: "test-key",
      VERTEX_PROJECT_ID: "test-project",
    },
    watch: false,
  });
  t.after(() => configManager.close());

  const container = await createContainer({
    configManager,
    credentials: loadAiCredentials({ AI_GATEWAY_API_KEY: "test-key" }),
  });

  assert.deepStrictEqual(Object.keys(container).sort(), [
    "botAccountService",
    "channelCatalog",
    "characterId",
    "chatFlow",
    "close",
    "closePlatform",
    "connections",
    "conversationBuffer",
    "eventBus",
    "generationAbortRegistry",
    "generationRepository",
    "getGenerationInfo",
    "messageHandler",
    "pendingWork",
    "rerollConversation",
    "stopDisabledConversations",
    "storedMessageService",
  ]);
  assert.strictEqual(
    container.eventBus.listenerCount(AppEvents.GenerationCompleted),
    0,
  );
});

test("decision mode is composed independently and shutdown drains its active API call", async (t) => {
  const configManager = createCharacterConfigManager({
    env: { VERTEX_PROJECT_ID: "test-project" },
    watch: false,
  });
  t.after(() => configManager.close());
  configManager.setInMemory("conversation.responseMode", "decision");
  const app = await createContainer({
    configManager,
    connections: new Map([["cli", { isEnabled: () => true }]]),
    credentials: loadAiCredentials({ AI_GATEWAY_API_KEY: "test-key" }),
  });
  app.generationRepository.cancelInProgress = async () => {};
  t.after(() => app.close());
  const buffer = app.conversationBuffer;
  assert.equal(buffer.constructor.name, "DecisionBuffer");
  buffer.settings.debounceMs = 1;
  buffer.settings.maxWaitMs = 1;
  buffer.contextBuilder.build = async () => ({
    state: {},
    throughObservationId: 1,
  });
  app.generationRepository.create = async () => ({ id: 1 });
  app.generationRepository.updateDetailsAndStatusIfCurrent = async () => true;
  let entered;
  const started = new Promise((resolve) => {
    entered = resolve;
  });
  let signal;
  buffer.decider.evaluate = async (_state, abortSignal) => {
    signal = abortSignal;
    entered();
    return await new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), {
        once: true,
      });
    });
  };
  const channelPort = {
    platform: "cli",
    platformChannelId: "decision-channel",
  };
  await enqueue(buffer, {
    channelPort,
    internalChannelId: "internal",
    botId: "bot",
    changedMessageIds: ["m1"],
  });
  await started;
  assert.equal(buffer.tasks.size, 1);
  await app.close();
  assert.equal(signal.aborted, true);
  assert.equal(buffer.tasks.size, 0);
  assert.equal(buffer.buffers.size, 0);
});

test("character close aborts owned requests, blocks new work and drains before cancelling persistence", async (t) => {
  const configManager = createCharacterConfigManager({
    env: { VERTEX_PROJECT_ID: "test-project" },
    watch: false,
  });
  t.after(() => configManager.close());
  configManager.setInMemory("conversation.responseMode", "buffer");
  const app = await createContainer({
    configManager,
    credentials: loadAiCredentials({ AI_GATEWAY_API_KEY: "test-key" }),
  });
  const signal = app.generationAbortRegistry.register("channel", 99);
  const session = app.conversationBuffer.conversationSession;
  const channelPort = { platform: "cli", platformChannelId: "buffered" };
  app.generationRepository.cancelProcessing = async () => {};
  await enqueue(app.conversationBuffer, {
    channelPort,
    internalChannelId: "buffered",
  });
  const activeChannel = { platform: "cli", platformChannelId: "active" };
  const activeTurn = await begin(session, activeChannel);
  let finish;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  app.pendingWork.add(pending);
  let cancelled = false;
  app.generationRepository.cancelInProgress = async () => {
    cancelled = true;
  };
  const closing = app.close();
  assert.equal(signal.aborted, true);
  assert.equal(session.decisionState(session.key(channelPort)).active, false);
  assert.equal(session.isCurrent(session.key(activeChannel), activeTurn), true);
  assert.equal(cancelled, false);
  assert.deepEqual(await app.messageHandler.handle({}), { changed: false });
  finish();
  await closing;
  assert.equal(cancelled, true);
  assert.equal(session.isWatching(session.key(activeChannel)), false);
  assert.equal(app.close(), closing);
});

test("host, runtime and Discord connection abort before waiting for an in-flight policy refresh", async (t) => {
  const configManager = createCharacterConfigManager({
    env: { VERTEX_PROJECT_ID: "test-project" },
    watch: false,
  });
  t.after(() => configManager.close());
  let releasePolicy;
  const policyWork = new Promise((resolve) => {
    releasePolicy = resolve;
  });
  t.mock.method(DiscordPolicyService.prototype, "start", function (reconcile) {
    this.refreshing = reconcile();
  });
  // Platform IO is fake; host orchestration, runtime abort and policy shutdown are real.
  t.mock.method(DiscordLogService.prototype, "start", () => {});
  const calls = [];
  const client = {
    commands: new Map(),
    on() {},
    once() {},
    user: { id: "bot", username: "fixture" },
    login: async () => {},
    destroy: async () => calls.push("transport"),
  };
  const { getDiscordTokenEnvKey } = await import(
    "../../src/platforms/discord/credentials.js"
  );
  const id = configManager.get("character");
  const connection = createDiscordConnection({
    configManager,
    client,
    env: { [getDiscordTokenEnvKey(id)]: "test-token" },
  });
  let app;
  const host = createHost({
    acquireOwnership: async () => async () => {},
    recoverCharacter: async () => ({ cancelled: 0, byStatus: {}, byType: {} }),
    definitions: [{ id }],
    createCharacter: async () => ({ configManager, connections: [connection] }),
    buildRuntime: async (options) => {
      app = await createContainer({
        ...options,
        credentials: loadAiCredentials({ AI_GATEWAY_API_KEY: "test-key" }),
      });
      app.botAccountService.initBotAccount = async () => {};
      app.stopDisabledConversations = () => policyWork;
      app.generationRepository.cancelInProgress = async () =>
        calls.push("cancel");
      return app;
    },
    disconnectDatabase: async () => calls.push("database"),
  });
  await host.start();
  const signal = app.generationAbortRegistry.register("channel", 99);
  const closing = host.close();
  try {
    assert.equal(connection.isReady(), false);
    assert.equal(signal.aborted, true);
    await new Promise(setImmediate);
    assert.deepEqual(calls, ["cancel"]);
    assert.deepEqual(await app.messageHandler.handle({}), { changed: false });
  } finally {
    releasePolicy();
    await closing;
  }
  assert.deepEqual(calls, ["cancel", "transport", "database"]);
});

test("a real runtime drain timeout retains ownership and DB instead of allowing replacement writers", async (t) => {
  const configManager = createCharacterConfigManager({
    env: { VERTEX_PROJECT_ID: "test-project" },
    watch: false,
  });
  t.after(() => configManager.close());
  configManager.setInMemory("conversation.responseMode", "buffer");
  const owned = new Set();
  let app,
    disconnected = false,
    cancellations = 0;
  const acquireOwnership = async ({ characterId }) => {
    if (owned.has(characterId)) throw new Error("already owned");
    owned.add(characterId);
    return async () => {
      owned.delete(characterId);
    };
  };
  const characterId = configManager.get("character");
  const host = createHost({
    definitions: [{ id: characterId }],
    acquireOwnership,
    recoverCharacter: async () => ({ cancelled: 0 }),
    createCharacter: async () => ({
      configManager,
      connections: [
        {
          platform: "cli",
          state: "idle",
          attach() {},
          prepare() {
            this.state = "ready";
          },
          activate() {},
          stopInput() {},
          close() {},
        },
      ],
    }),
    buildRuntime: async (options) => {
      app = await createContainer({
        ...options,
        shutdownTimeoutMs: 5,
        credentials: loadAiCredentials({ AI_GATEWAY_API_KEY: "test-key" }),
      });
      app.generationRepository.cancelInProgress = async () => {
        cancellations++;
      };
      return app;
    },
    disconnectDatabase: async () => {
      disconnected = true;
    },
  });
  await host.start();
  const signal = app.generationAbortRegistry.register("late-delivery", 1);
  app.pendingWork.add(new Promise(() => {}));
  const closing = host.close();
  assert.equal(signal.aborted, true);
  await assert.rejects(closing, /Shutdown incomplete/);
  await assert.rejects(app.close(), { name: "ShutdownDrainTimeoutError" });
  await assert.rejects(acquireOwnership({ characterId }), /already owned/);
  assert.equal(disconnected, false);
  assert.equal(cancellations, 0);
});
