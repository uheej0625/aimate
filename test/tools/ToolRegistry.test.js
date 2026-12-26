import { ToolExecutionContextFactory } from "../../src/tools/ToolExecutionContextFactory.js";
import test from "node:test";
import assert from "node:assert";
import { jsonSchema } from "ai";
import { ToolRegistry } from "../../src/tools/ToolRegistry.js";
import reply from "../../src/tools/definitions/reply.js";
import react from "../../src/tools/definitions/react.js";
import { captureLogs } from "../helpers/logs.js";

test("tools do not start after conversation access expires or generation is aborted", async () => {
  const registry = new ToolRegistry({ has: () => false });
  registry.register({
    name: "side_effect",
    description: "fixture",
    inputSchema: jsonSchema({ type: "object" }),
    execute: () => assert.fail("Cancelled tools must not run"),
  });
  const expired = registry.createToolSet("discord", {
    delivery: { canDeliver: async () => false },
  });
  assert.match((await expired.side_effect.execute({})).error, /disabled/);
  const controller = new AbortController();
  controller.abort();
  const aborted = registry.createToolSet("discord", {
    abortSignal: controller.signal,
  });
  assert.match((await aborted.side_effect.execute({})).error, /abort/i);
  const duringCheck = new AbortController();
  const interrupted = registry.createToolSet("discord", {
    abortSignal: duringCheck.signal,
    delivery: {
      canDeliver: async () => {
        duringCheck.abort();
        return true;
      },
    },
  });
  assert.match((await interrupted.side_effect.execute({})).error, /abort/i);
});

test("ToolRegistry creates AI SDK toolsets with runtime context", async () => {
  let received = null;
  const registry = new ToolRegistry({
    get: (key) => (key === "ai.image.model" ? "openai/gpt-image-1" : null),
    has: () => false,
  });

  registry.register({
    name: "echo",
    enabled: true,
    platforms: ["cli"],
    requires: [],
    description: "Echo input",
    inputSchema: jsonSchema({
      type: "object",
      properties: { value: { type: "string" } },
      required: ["value"],
    }),
    execute: async (input, context) => {
      received = { input, context };
      return { value: input.value, platform: context.platform };
    },
  });

  const toolSet = registry.createToolSet("cli", {
    platform: "cli",
    imageGenerator: { id: "image-generator" },
    abortSignal: new AbortController().signal,
  });

  assert.ok(toolSet.echo);
  const output = await toolSet.echo.execute(
    { value: "hi" },
    { toolCallId: "call-1", messages: [] },
  );

  assert.deepStrictEqual(output, { value: "hi", platform: "cli" });
  assert.strictEqual(received.context.toolCallId, "call-1");
  assert.equal(received.context.imageGenerator, undefined);
  assert.ok(received.context.abortSignal);
  assert.ok(!Object.hasOwn(received.context, "ai"));
});

test("tool logs classify returned errors and aborts without logging payloads", async (t) => {
  const records = captureLogs(t);
  const registry = new ToolRegistry({ has: () => false });
  for (const [name, execute] of Object.entries({
    ok: async () => ({ content: "PRIVATE_RESULT" }),
    returned_error: async () => ({ error: "PRIVATE_RETURNED_ERROR" }),
    thrown_error: async () => {
      throw Object.assign(new Error("tool failed"), {
        responseBody: "PRIVATE_BODY",
      });
    },
    cancelled: async () => {
      throw new DOMException("Aborted", "AbortError");
    },
  })) {
    registry.register({
      name,
      description: name,
      inputSchema: jsonSchema({ type: "object" }),
      execute,
    });
  }
  const tools = registry.createToolSet("discord", {
    generationId: "gen-1",
    channel: { id: "channel-1" },
  });
  for (const name of Object.keys(tools))
    await tools[name].execute(
      { prompt: "PRIVATE_INPUT" },
      { toolCallId: name },
    );
  const terminal = records.filter((row) =>
    ["tool.completed", "tool.failed", "tool.cancelled"].includes(row.event),
  );
  assert.deepStrictEqual(
    terminal.map((row) => [row.toolName, row.event, row.level]),
    [
      ["ok", "tool.completed", 30],
      ["returned_error", "tool.failed", 40],
      ["thrown_error", "tool.failed", 50],
      ["cancelled", "tool.cancelled", 20],
    ],
  );
  assert.ok(
    terminal.every(
      (row) =>
        row.generationId === "gen-1" &&
        row.channelId === "channel-1" &&
        row.toolCallId === row.toolName &&
        row.durationMs >= 0,
    ),
  );
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE_/);
});

test("message action definitions require the target channel capabilities", async () => {
  const registry = new ToolRegistry({ has: () => false });
  registry.registerAll([reply, react]);
  assert.deepStrictEqual(registry.getActiveTools("cli"), []);
  const received = [];
  const tools = registry.createToolSet("discord", {
    channelPort: { reply() {}, react() {} },
    forTool: () => ({
      reply: async (input) => {
        received.push(input);
        return { success: true };
      },
      react: async (input) => {
        received.push(input);
        return { success: true };
      },
    }),
  });
  await tools.reply.execute({ targetMessageNo: 11, text: "hello" });
  await tools.react.execute({ targetMessageNo: 11, emoji: "😴" });
  assert.deepStrictEqual(received, [
    { targetMessageNo: 11, text: "hello" },
    { targetMessageNo: 11, emoji: "😴" },
  ]);
});

test("tools select connected targets and capabilities independently of the input platform and recheck permission", async () => {
  const status = (
    await import("../../src/tools/definitions/setDiscordStatus.js")
  ).default;
  const registry = new ToolRegistry({ get: () => "image-model" });
  registry.registerAll([status, reply, react]);
  const changed = [];
  let allowed = true;
  const connection = {
    client: { user: { setStatus: (value) => changed.push(value) } },
    canUseTool: () => allowed,
  };
  const connections = new Map([["discord", connection]]);
  const context = new ToolExecutionContextFactory({
    configManager: { get: () => "fixture" },
    connections,
  }).create({
    platform: "test",
    channelPort: { reply() {} },
    delivery: { canDeliver: async () => true },
  });
  const tools = registry.createToolSet("test", context);
  assert.ok(tools.set_discord_status);
  assert.ok(tools.reply);
  assert.equal(tools.react, undefined);
  await tools.set_discord_status.execute({ status: "idle" });
  assert.deepEqual(changed, ["idle"]);
  allowed = false;
  assert.match(
    (await tools.set_discord_status.execute({ status: "online" })).error,
    /unavailable or disallowed/,
  );
  assert.deepEqual(changed, ["idle"]);
  assert.equal(
    registry.createToolSet("test", {}).set_discord_status,
    undefined,
  );
});
