import { testSession, begin } from "../helpers/turns.js";
import test from "node:test";
import assert from "node:assert/strict";
import { MessageHandler } from "../../src/messages/MessageHandler.js";

function harness(overrides = {}) {
  let now = 0;
  const session = testSession({
    now: () => now,
    generationLifecycle: {
      cancelActiveForChannel: async () => calls.push("cancel"),
    },
    generationAbortRegistry: { abortChannel: () => calls.push("abort") },
  });
  const calls = [];
  const requests = [];
  const channel = { platform: "discord", platformChannelId: "channel" };
  const service = {
    hasStoredMessage: async () => true,
    saveMessage: async () => ({ changed: true, observedChanged: true }),
    updateMessage: async (_message, options) => {
      calls.push(["update", options.observed]);
      return { changed: true, observedChanged: options.observed };
    },
    deleteMessages: async (_platform, _ids, _channelId, options) => {
      calls.push(["delete", options.observed]);
      return {
        deletedCount: 1,
        deletedMessages: [
          { authorId: "user", isBot: false, author: { platformId: "user" } },
        ],
        observedMessages: options.observed
          ? [{ authorId: "user", isBot: false, author: { platformId: "user" } }]
          : [],
      };
    },
    ...overrides,
  };
  const handler = new MessageHandler(
    service,
    {
      add: async (input, scope) =>
        requests.push(await scope.replace(input, input.receivedAt)),
      clear: () => calls.push("clear"),
    },
    { findByPlatformId: async () => ({ id: "internal" }) },
    session,
  );
  const message = {
    platform: "discord",
    platformMessageId: "m1",
    platformChannelId: "channel",
    content: "hello",
    author: { platformUserId: "user", isBot: false },
  };
  return {
    handler,
    session,
    channel,
    calls,
    requests,
    message,
    key: session.key(channel),
    setTime: (value) => {
      now = value;
    },
    handle: (kind, extra = {}) =>
      handler.handle({
        kind,
        channel,
        botId: "bot",
        message,
        platformMessageIds: ["m1"],
        ...extra,
      }),
  };
}

test("decision mode observes and queues input without replacing or aborting the active generation", async () => {
  const h = harness();
  h.handler.conversationBuffer.add = (input, scope) => {
    scope.observe(input);
    h.requests.push(input);
  };
  const turn = await begin(h.session, h.channel);
  h.calls.length = 0;
  await h.handle("CREATE");
  assert.equal(h.session.isCurrent(h.key, turn), true);
  assert.deepEqual(h.calls, []);
  assert.equal(h.requests.length, 1);
  assert.equal(h.requests[0].turnId, undefined);
  assert.deepEqual(h.requests[0].changedMessageIds, ["m1"]);
  assert.equal(h.requests[0].message.content, "hello");
  h.session.settle(h.key, turn);
  h.setTime(700_000);
  await h.handle("CREATE");
  assert.equal(h.session.isWatching(h.key), true);
  assert.equal(h.session.decisionState(h.key).active, false);
});

test("disabled channels ignore new and unknown partial messages but maintain existing edits and deletes without observing", async () => {
  const h = harness({
    saveMessage: () => assert.fail("Disabled input must not be stored"),
  });
  h.handler.conversationPolicy = { isEnabled: async () => false };
  await begin(h.session, h.channel);
  h.calls.length = 0;
  assert.deepEqual(
    await h.handle("CREATE", {
      message: undefined,
      loadMessage: () => assert.fail("Must not hydrate"),
    }),
    { changed: false },
  );
  await h.handle("UPDATE");
  await h.handle("DELETE");
  assert.deepEqual(h.calls, [
    ["update", false],
    ["delete", false],
  ]);
  assert.equal(h.requests.length, 0);
  h.handler.messageService.hasStoredMessage = async () => false;
  assert.deepEqual(
    await h.handle("UPDATE", {
      message: undefined,
      platformMessageId: "unknown",
      loadMessage: () => assert.fail("Must not hydrate unknown edits"),
    }),
    { changed: false },
  );
});

test("disabling clears buffered work, invalidates the turn and aborts active generation", async () => {
  const h = harness();
  await h.handle("CREATE");
  const turn = h.requests[0].turnId;
  h.handler.conversationPolicy = { isEnabled: async () => false };
  h.calls.length = 0;
  await h.session.closeChannels({
    policy: h.handler.conversationPolicy,
    buffer: h.handler.conversationBuffer,
  });
  assert.deepEqual(h.calls, ["clear", "abort", "cancel"]);
  assert.equal(h.session.isCurrent(h.key, turn), false);
  assert.equal(h.session.isWatching(h.key), false);
});

test("new input starts watching and cancels active generation before buffering", async () => {
  const h = harness();
  await h.handle("CREATE");
  assert.deepEqual(h.calls, ["abort", "cancel"]);
  assert.equal(h.requests.length, 1);
  assert.equal(h.session.isCurrent(h.key, h.requests[0].turnId), true);
});

test("a new character observation schedules even when shared message storage did not change", async () => {
  const h = harness({
    saveMessage: async () => ({ changed: false, observedChanged: true }),
  });
  await h.handle("CREATE");
  assert.equal(h.requests.length, 1);
  await h.handle("CREATE", {
    message: {
      ...h.message,
      author: { platformUserId: "external-bot", isBot: true },
    },
  });
  assert.equal(h.requests.length, 1);
});

test("log channels skip creation, edits and deletions before hydration or storage", async () => {
  const h = harness({
    saveMessage: () => assert.fail("Log messages must not be stored"),
    updateMessage: () => assert.fail("Log edits must not be stored"),
    deleteMessages: () => assert.fail("Log deletions must not be stored"),
  });
  h.handler.channelRepository.findByPlatformId = async () => ({
    id: "internal",
    logEnabled: true,
  });
  for (const kind of ["CREATE", "UPDATE", "DELETE"]) {
    assert.deepEqual(
      await h.handle(kind, {
        message: undefined,
        loadMessage: () => assert.fail("Log messages must not be hydrated"),
      }),
      { changed: false },
    );
  }
  assert.deepEqual(h.calls, []);
  assert.equal(h.requests.length, 0);
  assert.equal(h.session.isWatching(h.key), false);
});

test("bots and duplicate events do not start or prolong watching", async () => {
  const h = harness({
    saveMessage: async () => ({ changed: false, observedChanged: false }),
    updateMessage: async () => ({ changed: false, observedChanged: false }),
  });
  await h.handle("CREATE");
  await h.handle("CREATE", {
    message: { ...h.message, author: { platformUserId: "bot", isBot: true } },
  });
  assert.equal(h.session.isWatching(h.key), false);
  const turn = await begin(h.session, h.channel);
  h.calls.length = 0;
  h.session.settle(h.key, turn);
  h.setTime(599_999);
  await h.handle("UPDATE");
  h.setTime(600_000);
  assert.equal(h.session.isWatching(h.key), false);
  assert.equal(h.requests.length, 0);
});

test("edits and deletions while idle change current state without scheduling", async () => {
  const h = harness();
  await h.handle("UPDATE");
  await h.handle("DELETE");
  assert.deepEqual(h.calls, [
    ["update", false],
    ["delete", false],
  ]);
  assert.equal(h.requests.length, 0);
});

test("an empty edit and user deletion remain observable during generation and grace", async () => {
  const h = harness();
  await h.handle("CREATE");
  await h.handle("UPDATE", { message: { ...h.message, content: "" } });
  assert.deepEqual(h.calls.slice(-3), [["update", true], "abort", "cancel"]);
  h.session.settle(h.key, h.requests.at(-1).turnId);
  h.setTime(599_999);
  await h.handle("DELETE");
  assert.equal(h.requests.length, 3);
  h.session.settle(h.key, h.requests.at(-1).turnId);
  h.setTime(1_199_999);
  await h.handle("DELETE");
  assert.equal(h.requests.length, 3);
  assert.deepEqual(h.calls.at(-1), ["delete", false]);
});

test("bulk deletion schedules once and bot-only deletion never schedules", async () => {
  const h = harness();
  await begin(h.session, h.channel);
  h.calls.length = 0;
  await h.handle("DELETE", { platformMessageIds: ["m1", "m2", "m3"] });
  assert.equal(h.requests.length, 1);
  const bots = harness({
    deleteMessages: async () => ({
      deletedCount: 1,
      deletedMessages: [{ isBot: true }],
      observedMessages: [{ isBot: true }],
    }),
  });
  await begin(bots.session, bots.channel);
  await bots.handle("DELETE");
  assert.equal(bots.requests.length, 0);
});

test("partial hydration preserves ordering and uses reception time at the ten-minute boundary", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const h = harness();
  const turn = await begin(h.session, h.channel);
  h.calls.length = 0;
  h.session.settle(h.key, turn);
  h.setTime(599_999);
  const edit = h.handle("UPDATE", {
    message: undefined,
    loadMessage: async () => {
      await gate;
      return h.message;
    },
  });
  await Promise.resolve();
  h.setTime(700_000);
  const deletion = h.handle("DELETE");
  release();
  await Promise.all([edit, deletion]);
  assert.deepEqual(h.calls.filter(Array.isArray), [
    ["update", true],
    ["delete", true],
  ]);
  assert.equal(h.requests.length, 2);
});

test("a later new message does not retroactively observe an earlier idle edit", async () => {
  const h = harness();
  await Promise.all([h.handle("UPDATE"), h.handle("CREATE")]);
  assert.deepEqual(h.calls[0], ["update", false]);
  assert.equal(h.requests.length, 1);
});
