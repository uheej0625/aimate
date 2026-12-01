import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { createHost } from "../../src/core/host.js";
import { drain } from "../../src/core/drain.js";

function fixture(t, { failAll = false } = {}) {
  const calls = [],
    built = [];
  const owned = new Set();
  const acquireOwnership = async ({ characterId }) => {
    if (owned.has(characterId)) throw new Error("Character is already active.");
    owned.add(characterId);
    calls.push(`${characterId}:owned`);
    return async () => {
      owned.delete(characterId);
      calls.push(`${characterId}:released`);
    };
  };
  const definitions = ["a", "b"].map((name) => ({
    id: `${name}-${randomUUID()}`,
  }));
  const createCharacter = async ({ id }) => ({
    configManager: { get: () => id, close: () => calls.push(`${id}:config`) },
    connections: ["discord", "test"].map((platform) => {
      const connection = {
        platform,
        client: { id },
        state: "idle",
        async attach(app) {
          connection.app = app;
        },
        async prepare() {
          calls.push(`${id}:${platform}:prepared`);
          if (failAll || (id === definitions[0].id && platform === "discord"))
            throw new Error("invalid credentials");
          connection.state = "ready";
        },
        async activate() {
          calls.push(`${id}:${platform}:active`);
          connection.state = "active";
        },
        isEnabled(channel) {
          return connection.state === "active" && channel.platform === platform;
        },
        stopInput() {
          calls.push(`${id}:${platform}:stop`);
          connection.state = "stopped";
        },
        async close() {
          calls.push(`${id}:${platform}:closed`);
          connection.state = "closed";
        },
      };
      return connection;
    }),
  });
  const host = createHost({
    definitions,
    createCharacter,
    acquireOwnership,
    buildRuntime: async (options) => {
      built.push(options);
      return {
        generationRepository: {
          characterId: options.configManager.get(),
          async recoverInterrupted() {
            calls.push(`${options.configManager.get()}:recovered`);
            return { cancelled: 0, byStatus: {}, byType: {} };
          },
        },
        async close() {
          calls.push(`${options.configManager.get()}:runtime`);
        },
        async closePlatform(platform) {
          calls.push(`${options.configManager.get()}:${platform}:cancel`);
        },
      };
    },
    disconnectDatabase: async () => calls.push("database"),
  });
  t.after(() => host.close());
  return { host, calls, built, definitions, acquireOwnership };
}

test("one runtime owns two connections, prepares identities before input, and isolates partial failure and character shutdown", async (t) => {
  const f = fixture(t);
  await f.host.start();
  assert.equal(f.built.length, 2);
  assert.equal(f.host.failures.length, 1);
  assert.equal(f.built[0].connections.size, 2);
  const firstActive = f.calls.findIndex((value) => value.endsWith(":active"));
  assert.equal(
    f.calls.slice(firstActive).some((value) => value.endsWith(":prepared")),
    false,
  );
  assert.equal(f.host.recoveries.size, 2);
  for (const { id } of f.definitions) {
    assert.ok(
      f.calls.indexOf(`${id}:owned`) < f.calls.indexOf(`${id}:recovered`),
    );
    assert.ok(f.calls.indexOf(`${id}:recovered`) < firstActive);
  }
  const [a, b] = f.definitions;
  const bEntry = f.host.characters.get(b.id);
  assert.equal(bEntry.connections[0].app, bEntry.connections[1].app);
  assert.equal(
    await f.built[0].connections
      .get("discord")
      .isEnabled({ platform: "discord" }),
    false,
  );
  assert.equal(
    await f.built[0].connections.get("test").isEnabled({ platform: "test" }),
    true,
  );
  await f.host.closeCharacter(a.id);
  assert.equal(bEntry.connections[0].state, "active");
  await f.host.closeConnection(b.id, "discord");
  assert.equal(bEntry.connections[1].state, "active");
  assert.ok(f.calls.includes(`${b.id}:discord:cancel`));
  assert.equal(f.calls.includes("database"), false);
  await Promise.all([f.host.close(), f.host.close()]);
  assert.equal(f.calls.filter((value) => value === "database").length, 1);
  assert.equal(f.calls.at(-1), "database");
  assert.ok(
    f.calls.indexOf(`${b.id}:runtime`) <
      f.calls.lastIndexOf(`${b.id}:discord:closed`),
  );
  assert.ok(
    f.calls.indexOf(`${b.id}:runtime`) < f.calls.indexOf(`${b.id}:released`),
  );
});

test("no usable connection fails startup and closes common resources once", async (t) => {
  const f = fixture(t, { failAll: true });
  await assert.rejects(f.host.start(), /invalid credentials/);
  assert.equal(f.host.failures.length, 4);
  assert.equal(f.calls.filter((value) => value === "database").length, 1);
  assert.equal(f.host.characters.size, 0);
});

test("duplicate runtime IDs fail before any resources are built", async () => {
  const host = createHost({
    definitions: [{ id: "same" }, { id: "same" }],
    createCharacter: () => assert.fail("must reject duplicates first"),
  });
  await assert.rejects(host.start(), /Duplicate active character/);
  await host.close();
});

test("draining uncooperative work has a bounded deadline", async () => {
  assert.equal(await drain([new Promise(() => {})], 5), false);
  assert.equal(await drain([Promise.resolve()], 5), true);
});

test("shutdown starts every character's cancellation before waiting for slow work", async (t) => {
  const f = fixture(t);
  await f.host.start();
  const [a, b] = f.definitions;
  let release;
  const slow = new Promise((resolve) => {
    release = resolve;
  });
  f.host.characters.get(a.id).app.close = () => {
    f.calls.push("a:abort");
    return slow;
  };
  f.host.characters.get(b.id).app.close = async () => f.calls.push("b:abort");
  const closing = f.host.close();
  try {
    assert.ok(f.calls.includes("a:abort"));
    assert.ok(f.calls.includes("b:abort"));
    assert.equal(
      f.calls.some((call) => call.endsWith(":released")),
      false,
    );
    await new Promise(setImmediate);
    assert.ok(f.calls.includes("a:abort"));
    assert.ok(f.calls.includes("b:abort"));
    assert.equal(f.calls.includes("database"), false);
  } finally {
    release();
    await closing;
  }
});

test("closing an active runtime aborts immediately, once, and holds ownership/DB through draining", async (t) => {
  const controller = new AbortController();
  let finish,
    closes = 0;
  const drain = new Promise((resolve) => {
    finish = resolve;
  });
  const { host, calls } = startupFixture(t, {
    buildRuntime: async () => ({
      close() {
        closes++;
        controller.abort();
        return drain;
      },
    }),
  });
  await host.start();
  const closing = host.close();
  assert.equal(controller.signal.aborted, true);
  assert.equal(calls.includes("released"), false);
  assert.equal(calls.includes("database"), false);
  finish();
  await closing;
  assert.equal(closes, 1);
  assert.deepEqual(calls.slice(-2), ["released", "database"]);
});

test("a second host cannot create another active runtime for the same character", async (t) => {
  const f = fixture(t);
  await f.host.start();
  const duplicate = createHost({
    definitions: f.definitions,
    acquireOwnership: f.acquireOwnership,
    createCharacter: () => assert.fail("Character already owned"),
  });
  await assert.rejects(duplicate.start(), /already active/);
  assert.equal(f.host.characters.size, 2);
});

test("shutdown waits for character construction and ownership release before closing the database", async () => {
  let finish, entered;
  const building = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const calls = [];
  const host = createHost({
    definitions: [{ id: randomUUID() }],
    acquireOwnership: async () => async () => calls.push("released"),
    createCharacter: async () => {
      entered();
      await gate;
      return {
        configManager: { close: () => calls.push("config") },
        connections: [{ close: async () => calls.push("connection") }],
      };
    },
    buildRuntime: () => assert.fail("Do not build after shutdown"),
    disconnectDatabase: async () => calls.push("database"),
  });
  const starting = host.start();
  await building;
  const closing = host.close();
  await new Promise(setImmediate);
  assert.deepEqual(calls, []);
  finish();
  await Promise.all([starting, closing]);
  assert.deepEqual(calls, ["connection", "config", "released", "database"]);
});

function startupFixture(
  t,
  { buildRuntime, recoverCharacter, acquireOwnership, createCharacter } = {},
) {
  const calls = [];
  const connection = {
    platform: "test",
    state: "idle",
    async attach() {
      calls.push("attach");
    },
    async prepare() {
      calls.push("prepare");
      this.state = "ready";
    },
    async activate() {
      calls.push("activate");
      this.state = "active";
    },
    stopInput() {
      calls.push("stop");
      this.state = "stopped";
    },
    async close() {
      calls.push("connection");
    },
  };
  const host = createHost({
    definitions: [{ id: "startup-test" }],
    acquireOwnership:
      acquireOwnership ??
      (async () => {
        calls.push("owned");
        return async () => calls.push("released");
      }),
    createCharacter:
      createCharacter ??
      (async () => ({
        configManager: {
          close() {
            calls.push("config");
          },
        },
        connections: [connection],
      })),
    buildRuntime:
      buildRuntime ??
      (async () => ({
        async close() {
          calls.push("runtime");
        },
      })),
    recoverCharacter:
      recoverCharacter ??
      (async () => {
        calls.push("recover");
        return { cancelled: 0 };
      }),
    disconnectDatabase: async () => calls.push("database"),
  });
  t.after(() => host.close());
  return { host, calls, connection };
}

test("failed recovery keeps input closed and cleans runtime before releasing ownership and DB", async (t) => {
  const { host, calls } = startupFixture(t, {
    recoverCharacter: async () => {
      throw new Error("recovery unavailable");
    },
  });
  await assert.rejects(host.start(), /recovery unavailable/);
  assert.equal(calls.includes("activate"), false);
  assert.deepEqual(calls.slice(-4), [
    "connection",
    "config",
    "released",
    "database",
  ]);
  assert.ok(calls.indexOf("runtime") < calls.indexOf("released"));
  assert.equal(host.characters.size, 0);
});

test("resource and runtime construction failures release acquired ownership", async (t) => {
  for (const option of ["createCharacter", "buildRuntime"]) {
    const { host, calls } = startupFixture(t, {
      [option]: async () => {
        throw new Error("construction failed");
      },
    });
    await assert.rejects(host.start(), /construction failed/);
    assert.equal(calls.includes("activate"), false);
    assert.deepEqual(calls.slice(-2), ["released", "database"]);
    assert.equal(calls.filter((call) => call === "released").length, 1);
  }
});

test("shutdown during recovery retains ownership/DB and never subsequently opens input", async (t) => {
  let entered, finish;
  const recovering = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const { host, calls } = startupFixture(t, {
    recoverCharacter: async () => {
      entered();
      await gate;
      return { cancelled: 1 };
    },
  });
  const starting = host.start();
  await recovering;
  const closing = host.close();
  await new Promise(setImmediate);
  assert.equal(calls.includes("released"), false);
  assert.equal(calls.includes("database"), false);
  finish();
  await Promise.all([starting, closing]);
  assert.equal(calls.includes("activate"), false);
  assert.deepEqual(calls.slice(-4), [
    "connection",
    "config",
    "released",
    "database",
  ]);
});

test("individual character close waits for recovery and prevents late activation", async (t) => {
  let entered, finish;
  const enteredRecovery = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const { host, calls } = startupFixture(t, {
    recoverCharacter: async () => {
      entered();
      await gate;
      return { cancelled: 1 };
    },
  });
  const starting = assert.rejects(
    host.start(),
    /No usable platform connections/,
  );
  await enteredRecovery;
  const characterClosing = host.closeCharacter("startup-test");
  await new Promise(setImmediate);
  assert.equal(calls.includes("released"), false);
  assert.equal(calls.includes("database"), false);
  finish();
  await Promise.all([starting, characterClosing]);
  assert.equal(calls.includes("activate"), false);
  assert.equal(calls.filter((call) => call === "released").length, 1);
});

test("individual character close holds ownership through an in-flight activation", async (t) => {
  let entered, finish;
  const enteredActivation = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const { host, connection, calls } = startupFixture(t);
  connection.activate = async () => {
    entered();
    await gate;
    connection.state = "active";
  };
  const starting = assert.rejects(
    host.start(),
    /No usable platform connections/,
  );
  await enteredActivation;
  const characterClosing = host.closeCharacter("startup-test");
  await new Promise(setImmediate);
  assert.equal(calls.includes("released"), false);
  finish();
  await Promise.all([starting, characterClosing]);
  assert.equal(connection.state, "stopped");
  assert.equal(calls.filter((call) => call === "released").length, 1);
});

test("cleanup errors retain ownership and leave the shared database connected", async () => {
  let released = false,
    disconnected = false;
  const host = createHost({
    definitions: [{ id: "cleanup-error" }],
    acquireOwnership: async () => async () => {
      released = true;
    },
    recoverCharacter: async () => ({ cancelled: 0 }),
    createCharacter: async () => ({
      configManager: { close() {} },
      connections: [
        {
          platform: "test",
          state: "idle",
          attach() {},
          prepare() {
            this.state = "ready";
          },
          activate() {},
          stopInput() {},
          close() {
            throw new Error("transport cleanup failed");
          },
        },
      ],
    }),
    buildRuntime: async () => ({ close() {} }),
    disconnectDatabase: async () => {
      disconnected = true;
    },
  });
  await host.start();
  await assert.rejects(host.close(), /Shutdown incomplete/);
  assert.equal(released, false);
  assert.equal(disconnected, false);
  assert.equal(host.characters.size, 1);
});

test("shutdown during runtime construction closes the late runtime before ownership release", async (t) => {
  let entered, finish;
  const building = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const { host, calls } = startupFixture(t, {
    buildRuntime: async () => {
      entered();
      await gate;
      return {
        async close() {
          calls.push("runtime");
        },
      };
    },
  });
  const starting = host.start();
  await building;
  const closing = host.close();
  finish();
  await Promise.all([starting, closing]);
  assert.equal(calls.includes("attach"), false);
  assert.deepEqual(calls.slice(-5), [
    "runtime",
    "connection",
    "config",
    "released",
    "database",
  ]);
});

test("a closed host cannot begin ownership acquisition or resource creation", async () => {
  const host = createHost({
    definitions: [{ id: "closed" }],
    acquireOwnership: () => assert.fail("closed host must not acquire"),
    createCharacter: () => assert.fail("closed host must not build"),
  });
  await host.close();
  await assert.rejects(host.start(), /already closed/);
});

test("activation failure closes the runtime and releases ownership before failed startup returns", async (t) => {
  const { host, connection, calls } = startupFixture(t);
  connection.activate = async () => {
    throw new Error("input unavailable");
  };
  await assert.rejects(host.start(), /input unavailable/);
  assert.ok(calls.indexOf("runtime") < calls.indexOf("released"));
  assert.deepEqual(calls.slice(-2), ["released", "database"]);
  assert.equal(host.characters.size, 0);
});

test("shutdown during ownership acquisition releases the late lease without constructing resources", async (t) => {
  let entered, finish;
  const acquiring = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    finish = resolve;
  });
  const { host, calls } = startupFixture(t, {
    acquireOwnership: async () => {
      entered();
      await gate;
      return async () => calls.push("released");
    },
    createCharacter: () => assert.fail("shutdown must not construct resources"),
  });
  const starting = host.start();
  await acquiring;
  const closing = host.close();
  assert.equal(calls.includes("database"), false);
  finish();
  await Promise.all([starting, closing]);
  assert.deepEqual(calls, ["released", "database"]);
});
