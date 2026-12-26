import { testSession, issue } from "../helpers/turns.js";
import test from "node:test";
import assert from "node:assert";
import { ChatFlow } from "../../src/chat/ChatFlow.js";
import { AppEvents, EventBus } from "../../src/core/EventBus.js";
import { ChatGenerationFailureHandler } from "../../src/chat/generation/ChatGenerationFailureHandler.js";
import { ChatGenerationAbortRegistry } from "../../src/chat/generation/ChatGenerationAbortRegistry.js";
import { prisma } from "../../src/database/client.js";

test("ChatFlow tests", async (t) => {
  t.after(async () => {
    await prisma.$disconnect();
  });

  const baseChannelRecord = {
    id: "channel-123",
    platform: "discord",
    platformId: "12345",
  };

  const baseChannelRepository = {
    findById: async () => baseChannelRecord,
  };

  const baseGenerationLifecycle = {
    cancelActiveForChannel: async () => {},
    startChatGeneration: async () => ({ id: "gen-123" }),
    recordInput: async () => {},
    canGenerate: async () => true,
    recordGeneratedOutput: async () => ({ shouldProceed: true }),
    complete: async () => true,
    cancel: async () => true,
    fail: async () => {},
  };

  const baseChatContextPreparer = {
    prepare: async () => ({
      context: [],
      systemInstruction: "You are a bot",
      messageIds: ["msg-1"],
      inputMessages: ["hello"],
    }),
  };

  const baseChatGenerator = {
    generate: async () => ({ messages: ["Hello explorer!"] }),
  };

  const baseMessageSender = {
    send: async (_channel, _text, _id, delivery) => {
      delivery?.onDelivered?.();
      return true;
    },
  };

  function createChatFlow({
    channelRepository = baseChannelRepository,
    generationLifecycle = baseGenerationLifecycle,
    chatContextPreparer = baseChatContextPreparer,
    chatGenerator = baseChatGenerator,
    messageSender = baseMessageSender,
    eventBus = new EventBus(),
    failureHandler = new ChatGenerationFailureHandler(
      generationLifecycle,
      eventBus,
    ),
    generationAbortRegistry = new ChatGenerationAbortRegistry(),
  } = {}) {
    return new ChatFlow({
      chatContextPreparer,
      channelRepository,
      chatGenerator,
      messageSender,
      generationLifecycle,
      failureHandler,
      eventBus,
      conversationSession: testSession({
        generationAbortRegistry,
        generationLifecycle,
      }),
    });
  }

  await t.test(
    "execute loads the latest channel record by its internal ID",
    async () => {
      let requestedId = null;
      let startedWith = null;
      const latestChannelRecord = {
        ...baseChannelRecord,
        lastMessageNo: 42,
      };
      const channelRepository = {
        findById: async (internalChannelId) => {
          requestedId = internalChannelId;
          return latestChannelRecord;
        },
      };
      const generationLifecycle = {
        ...baseGenerationLifecycle,
        startChatGeneration: async (channelRecord) => {
          startedWith = channelRecord;
          return { id: "gen-123" };
        },
      };

      const chatFlow = createChatFlow({
        channelRepository,
        generationLifecycle,
      });

      await execute(chatFlow, createRequest());

      assert.strictEqual(requestedId, "channel-123");
      assert.strictEqual(startedWith, latestChannelRecord);
    },
  );

  await t.test(
    "startup failures retain the created generation and settle the turn",
    async () => {
      const error = new Error("abort registration failed");
      let failure;
      let unregistered;
      const chatFlow = createChatFlow({
        generationAbortRegistry: {
          abortChannel() {},
          register() {
            throw error;
          },
          unregister: (...args) => {
            unregistered = args;
          },
        },
        failureHandler: {
          handle: async (details) => {
            failure = details;
          },
        },
      });
      const request = createRequest();

      await execute(chatFlow, request);

      assert.strictEqual(failure.error, error);
      assert.strictEqual(failure.generation.id, "gen-123");
      assert.strictEqual(failure.channelRecord, baseChannelRecord);
      assert.deepStrictEqual(unregistered, ["channel-123", "gen-123"]);
      const key = chatFlow.conversationSession.key(request.channelPort);
      assert.equal(
        chatFlow.conversationSession.decisionState(key).active,
        false,
      );
      assert.equal(chatFlow.tasks.size, 0);
    },
  );

  await t.test(
    "execute cancels an aborted model request without failing the generation",
    async () => {
      const registry = new ChatGenerationAbortRegistry();
      const cancelled = [];
      let failureHandled = false;
      let cancellationEvent = null;
      const eventBus = new EventBus();
      eventBus.on(AppEvents.GenerationCancelled, async (payload) => {
        cancellationEvent = payload;
      });
      const generationLifecycle = {
        ...baseGenerationLifecycle,
        cancel: async (generationId) => cancelled.push(generationId),
      };
      const chatGenerator = {
        generate: async (...args) => {
          const { abortSignal } = args.at(-1);
          assert.strictEqual(abortSignal.aborted, false);

          return await new Promise((_, reject) => {
            abortSignal.addEventListener(
              "abort",
              () => reject(new DOMException("Aborted", "AbortError")),
              { once: true },
            );
            registry.abortChannel("channel-123");
          });
        },
      };
      const failureHandler = {
        handle: async () => {
          failureHandled = true;
        },
      };

      const chatFlow = createChatFlow({
        generationLifecycle,
        chatGenerator,
        failureHandler,
        eventBus,
        generationAbortRegistry: registry,
      });

      await execute(chatFlow, createRequest());

      assert.deepStrictEqual(cancelled, ["gen-123"]);
      assert.strictEqual(failureHandled, false);
      assert.strictEqual(cancellationEvent.reason, "aborted_during_generation");
    },
  );

  await t.test(
    "execute does not emit completion when cancellation wins before completion",
    async () => {
      const eventBus = new EventBus();
      let completed = false;
      let cancelled = false;
      eventBus.on(AppEvents.GenerationCompleted, async () => {
        completed = true;
      });
      eventBus.on(AppEvents.GenerationCancelled, async () => {
        cancelled = true;
      });
      const generationLifecycle = {
        ...baseGenerationLifecycle,
        complete: async () => false,
      };
      const chatFlow = createChatFlow({ generationLifecycle, eventBus });

      await execute(chatFlow, createRequest());

      assert.strictEqual(completed, false);
      assert.strictEqual(cancelled, true);
    },
  );

  await t.test(
    "execute should complete successfully with normal flow",
    async () => {
      let sentMessage = null;
      const messageSender = {
        send: async (_channel, message, _id, delivery) => {
          delivery.onDelivered();
          sentMessage = message;
          return true;
        },
      };
      const chatFlow = createChatFlow({ messageSender });

      await execute(chatFlow, createRequest());

      assert.strictEqual(sentMessage, "Hello explorer!");
    },
  );

  await t.test("execute should handle generation cancellation", async () => {
    const generationLifecycle = {
      ...baseGenerationLifecycle,
      canGenerate: async () => false,
    };

    let sendCalled = false;
    const messageSender = {
      send: async () => {
        sendCalled = true;
        return true;
      },
    };

    const chatFlow = createChatFlow({ generationLifecycle, messageSender });

    await execute(chatFlow, createRequest());

    assert.strictEqual(
      sendCalled,
      false,
      "Should not call messageSender if cancelled",
    );
  });

  await t.test(
    "execute stops when cancellation wins before input recording",
    async () => {
      const eventBus = new EventBus();
      let cancellationReason = null;
      let generateCalled = false;
      eventBus.on(AppEvents.GenerationCancelled, async ({ reason }) => {
        cancellationReason = reason;
      });
      const generationLifecycle = {
        ...baseGenerationLifecycle,
        recordInput: async () => false,
      };
      const chatGenerator = {
        generate: async () => {
          generateCalled = true;
        },
      };

      const chatFlow = createChatFlow({
        generationLifecycle,
        chatGenerator,
        eventBus,
      });

      await execute(chatFlow, createRequest());

      assert.strictEqual(generateCalled, false);
      assert.strictEqual(cancellationReason, "cancelled_before_input_record");
    },
  );

  await t.test(
    "execute should stop when cancelled during model generation",
    async () => {
      let generated = false;
      const generationLifecycle = {
        ...baseGenerationLifecycle,
        recordGeneratedOutput: async () => ({ shouldProceed: false }),
      };
      const chatGenerator = {
        generate: async () => {
          generated = true;
          return { messages: ["late response"] };
        },
      };
      let sendCalled = false;
      const messageSender = {
        send: async () => {
          sendCalled = true;
          return true;
        },
      };

      const chatFlow = createChatFlow({
        generationLifecycle,
        chatGenerator,
        messageSender,
      });

      await execute(chatFlow, createRequest());

      assert.strictEqual(generated, true);
      assert.strictEqual(sendCalled, false);
    },
  );

  await t.test(
    "execute should handle AI generation failure gracefully",
    async () => {
      const chatGenerator = {
        ...baseChatGenerator,
        generate: async () => {
          throw new Error("AI Timeout or failure");
        },
      };

      const chatFlow = createChatFlow({ chatGenerator });

      await assert.doesNotReject(execute(chatFlow, createRequest()));
    },
  );

  await t.test(
    "execute should report rate-limit errors without retrying",
    async () => {
      const eventBus = new EventBus();
      let fallbackMessageSent = false;

      const chatGenerator = {
        ...baseChatGenerator,
        generate: async () => {
          const error = new Error("overloaded");
          error.status = 429;
          throw error;
        },
      };

      const messageSender = {
        send: async () => {
          fallbackMessageSent = true;
          return true;
        },
      };

      const chatFlow = createChatFlow({
        chatGenerator,
        messageSender,
        eventBus,
      });

      await execute(chatFlow, createRequest());

      assert.strictEqual(fallbackMessageSent, false);
    },
  );
});

function createRequest() {
  return {
    channelPort: { platform: "discord", platformChannelId: "12345" },
    internalChannelId: "channel-123",
    botId: "bot-1",
  };
}

async function execute(flow, input) {
  return flow.execute(await issue(flow.conversationSession, input));
}
