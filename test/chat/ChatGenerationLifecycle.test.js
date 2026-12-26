import test from "node:test";
import assert from "node:assert";
import { ChatGenerationLifecycle } from "../../src/chat/generation/ChatGenerationLifecycle.js";

test("ChatGenerationLifecycle records chat input messages", async () => {
  let recordedInput = null;
  const lifecycle = new ChatGenerationLifecycle(
    {
      recordInputWithMessages: async (generationId, value) => {
        recordedInput = [generationId, value];
      },
    },
    {},
  );

  await lifecycle.recordInput(7, {
    messageIds: [1, 2],
    inputMessages: ["hello", "again"],
  });

  assert.deepStrictEqual(recordedInput, [
    7,
    {
      inputMessages: ["hello", "again"],
      messageIds: [1, 2],
      observationSnapshot: undefined,
    },
  ]);
});

test("ChatGenerationLifecycle keeps PROCESSING until output is recorded", async () => {
  const calls = [];
  const lifecycle = new ChatGenerationLifecycle(
    {
      findById: async () => ({ status: "PROCESSING" }),
      updateDetailsAndStatusIfCurrent: async (...args) => {
        calls.push(args);
        return true;
      },
    },
    {},
  );

  assert.strictEqual(await lifecycle.canGenerate(7), true);
  const result = await lifecycle.recordGeneratedOutput(7, {
    messages: ["hello"],
    apiRequests: ["request"],
    apiResponses: ["response"],
  });

  assert.deepStrictEqual(result, { shouldProceed: true });
  const generatedAt = calls[0][3].metadata.timings.generatedAt;
  assert.ok(Number.isFinite(Date.parse(generatedAt)));
  assert.deepStrictEqual(calls, [
    [
      7,
      "PROCESSING",
      "GENERATED",
      {
        output: '["hello"]',
        apiRequest: "request",
        apiResponse: "response",
        metadata: { timings: { generatedAt } },
      },
    ],
  ]);
});

test("ChatGenerationLifecycle cancels active chat generations for a channel", async () => {
  const calls = [];
  const lifecycle = new ChatGenerationLifecycle(
    {
      cancelProcessing: async (...args) => {
        calls.push(args);
        return 2;
      },
    },
    {},
  );

  assert.strictEqual(await lifecycle.cancelActiveForChannel("channel-1"), 2);
  assert.deepStrictEqual(calls, [["channel-1", "CHAT"]]);
});

test("ChatGenerationLifecycle completes without inventing a delivery timestamp", async () => {
  const calls = [];
  const lifecycle = new ChatGenerationLifecycle(
    {
      completeChat: async (...args) => {
        calls.push(args);
        return true;
      },
    },
    {},
  );
  const sentAt = new Date("2026-10-13T01:00:00Z");
  await lifecycle.complete(7);
  await lifecycle.complete(8, sentAt);
  assert.deepStrictEqual(calls, [
    [7, null],
    [8, sentAt],
  ]);
});

test("ChatGenerationLifecycle does not overwrite cancelled generations", async () => {
  const transitions = [];
  const lifecycle = new ChatGenerationLifecycle(
    {
      completeChat: async (id) => {
        transitions.push([id, "GENERATED", "COMPLETED"]);
        return false;
      },
      updateStatusIfCurrent: async (...args) => {
        transitions.push(args);
        return false;
      },
    },
    {},
  );

  assert.strictEqual(await lifecycle.complete(7), false);
  assert.strictEqual(await lifecycle.cancel(7), false);
  assert.strictEqual(await lifecycle.fail(7), false);
  assert.deepStrictEqual(transitions, [
    [7, "GENERATED", "COMPLETED"],
    [7, ["PROCESSING", "GENERATED"], "CANCELLED"],
    [7, ["PROCESSING", "GENERATED"], "FAILED"],
  ]);
});
