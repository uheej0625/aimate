import { testSession, begin } from "../helpers/turns.js";
import test from "node:test";
import assert from "node:assert/strict";

const channel = { platform: "cli", platformChannelId: "test" };
const key = JSON.stringify(["cli", "test"]);
test("watching spans work and expires exactly ten minutes after completion", async () => {
  let now = 0;
  const session = testSession({ now: () => now });
  assert.equal(session.isWatching(key), false);
  const turn = await begin(session, channel);
  now = 2_000_000;
  assert.equal(session.isWatching(key), true);
  session.settle(key, turn);
  now += 599_999;
  assert.equal(session.isWatching(key), true);
  now++;
  assert.equal(session.isWatching(key), false);
  assert.equal(testSession().isWatching(key), false);
});

test("old work cannot settle or extend the new turn", async () => {
  let now = 0;
  const session = testSession({ now: () => now });
  const old = await begin(session, channel);
  const current = await begin(session, channel);
  session.settle(key, old);
  now = 1_000_000;
  assert.equal(session.isCurrent(key, current), true);
  session.settle(key, current, 1_000_000);
  session.settle(key, old, 2_000_000);
  assert.equal(session.isWatching(key, 1_600_000), false);
});

test("queue preserves receive order, survives rejection, and does not block other channels", async () => {
  const session = testSession();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const calls = [];
  const first = session.run("a", async () => {
    await gate;
    calls.push(1);
    throw new Error("fetch failed");
  });
  const rejected = assert.rejects(first, /fetch failed/);
  const second = session.run("a", () => calls.push(2));
  await session.run("b", () => calls.push("other"));
  assert.deepEqual(calls, ["other"]);
  release();
  await rejected;
  await second;
  assert.deepEqual(calls, ["other", 1, 2]);
});

test("replacement failure invalidates both turns and the channel queue recovers", async () => {
  let fail = false;
  const session = testSession({
    generationLifecycle: {
      async cancelActiveForChannel() {
        if (fail) throw new Error("cancel failed");
      },
    },
  });
  const original = await begin(session, channel);
  fail = true;
  await assert.rejects(begin(session, channel), /cancel failed/);
  assert.equal(session.isCurrent(key, original), false);
  assert.equal(session.decisionState(key).active, false);
  fail = false;
  const next = await begin(session, channel);
  assert.equal(session.isCurrent(key, next), true);
});

test("policy expiry clears a waiting decision even after its watch period ends", async () => {
  let now = 0;
  const session = testSession({ now: () => now, watchDuration: 1 });
  await session.run(key, (scope) =>
    scope.observe({ channelPort: channel, internalChannelId: "internal" }),
  );
  now = 2;
  const cleared = [];
  await session.closeChannels({
    policy: { isEnabled: async () => false },
    buffer: { has: () => true, clear: (...args) => cleared.push(args) },
  });
  assert.deepEqual(cleared, [[channel, "channel_disabled"]]);
  assert.equal(session.isWatching(key, 0), false);
});
