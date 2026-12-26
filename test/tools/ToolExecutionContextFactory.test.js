import test from "node:test";
import assert from "node:assert/strict";
import { ToolExecutionContextFactory } from "../../src/tools/ToolExecutionContextFactory.js";

test("each tool receives only its scoped operation, never raw services or connections", async () => {
  let received;
  const factory = new ToolExecutionContextFactory({
    configManager: { get: () => "fixture" },
    messageActionService: {
      reply(input, request) {
        received = { input, request };
      },
    },
    connections: new Map([
      ["discord", { client: { user: {} }, canUseTool: () => true }],
    ]),
  });
  const context = factory.create({
    platform: "cli",
    channel: { id: "channel" },
    generationId: 42,
  });
  const signal = new AbortController().signal;
  for (const [name, keys] of Object.entries({
    get_current_time: [],
    unknown: [],
    reply: ["reply"],
    react: ["react"],
    list_members: ["listMembers"],
    get_member_status: ["getStatus"],
    set_discord_status: ["setStatus"],
    set_discord_activity: ["setActivities"],
    generate_photo: ["characterId", "generateImage"],
  })) {
    const bound = context.forTool({ name, targetPlatform: "discord" }, signal);
    assert.deepEqual(Object.keys(bound), keys);
  }
  context.forTool({ name: "reply" }, signal).reply("text");
  assert.equal(received.request.characterId, "fixture");
  assert.equal(received.request.generationId, 42);
  assert.equal(received.request.abortSignal, signal);
  assert.equal(received.input, "text");
});
