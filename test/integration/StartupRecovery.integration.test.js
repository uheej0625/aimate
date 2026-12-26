import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// Never inherit an operator's database URL or read private character content.
const directory = await mkdtemp(path.join(tmpdir(), "aimate-recovery-"));
const databaseUrl = `file:${path.join(directory, "recovery.db")}`;
await writeFile(path.join(directory, "recovery.db"), "");
execFileSync(
  process.execPath,
  [
    path.resolve("node_modules/prisma/build/index.js"),
    "db",
    "push",
    "--skip-generate",
    "--schema",
    "prisma/schema.prisma",
  ],
  { env: { ...process.env, DATABASE_URL: databaseUrl }, stdio: "pipe" },
);
process.env.DATABASE_URL = databaseUrl;
const { createHost } = await import("../../src/core/host.js");
const { prisma } = await import("../../src/database/client.js");
const { GenerationRepository } = await import(
  "../../src/repositories/GenerationRepository.js"
);
const repository = (id) => new GenerationRepository({ get: () => id });
const selected = repository("selected");
let channel;

after(async () => {
  await prisma.$disconnect();
  await rm(directory, { recursive: true, force: true });
});
beforeEach(async () => {
  await prisma.messageAction.deleteMany();
  await prisma.observation.deleteMany();
  await prisma.message.deleteMany();
  await prisma.conversationState.deleteMany();
  await prisma.generation.deleteMany();
  await prisma.channel.deleteMany();
  channel = await prisma.channel.create({
    data: { platform: "test", platformId: "channel" },
  });
});

async function generation(
  status,
  type = "CHAT",
  characterId = "selected",
  details = {},
) {
  return prisma.generation.create({
    data: { channelId: channel.id, characterId, status, type, ...details },
  });
}

function hostFor(
  characterId,
  { onActivate = () => {}, onPrepare = () => {} } = {},
) {
  const generationRepository = repository(characterId);
  const connection = {
    platform: "test",
    state: "idle",
    async attach() {},
    async prepare() {
      await onPrepare();
      this.state = "ready";
    },
    async activate() {
      await onActivate();
      this.state = "active";
    },
    stopInput() {
      this.state = "stopped";
    },
    async close() {
      this.state = "closed";
    },
  };
  return createHost({
    definitions: [{ id: characterId }],
    createCharacter: async () => ({
      configManager: { close() {} },
      connections: [connection],
    }),
    buildRuntime: async () => ({
      generationRepository,
      async close() {
        await generationRepository.cancelInProgress();
      },
    }),
  });
}

test("startup reconciles every unfinished type before input, preserving receipts, terminal rows and cursor", async (t) => {
  const input = JSON.stringify({
    observationSnapshot: { throughInclusive: 999 },
  });
  const originals = [];
  for (const status of ["PENDING", "PROCESSING", "GENERATED"])
    for (const type of ["CHAT", "IMAGE", "DECISION"])
      originals.push(
        await generation(status, type, "selected", {
          input,
          output: "confirmed partial output",
          apiResponse: "stored response",
          metadata: JSON.stringify({
            timings: { generatedAt: "earlier" },
            application: { applied: true },
          }),
          sentAt: new Date("2026-11-30T00:00:00Z"),
        }),
      );
  const terminal = [];
  for (const status of ["COMPLETED", "CANCELLED", "FAILED"])
    terminal.push(
      await generation(status, "DECISION", "selected", {
        metadata: JSON.stringify({
          application: { applied: true, recheckDelayMs: 5000 },
        }),
      }),
    );
  const others = [];
  for (const characterId of ["other-live", "unselected"])
    for (const status of ["PENDING", "PROCESSING", "GENERATED"])
      others.push(await generation(status, "CHAT", characterId));
  const sent = await prisma.message.create({
    data: {
      channelId: channel.id,
      platform: "test",
      platformId: "already-sent",
      channelMessageNo: 1,
      content: "already delivered",
      isBot: true,
      generationId: originals[2].id,
    },
  });
  const observation = await prisma.observation.create({
    data: {
      channelId: channel.id,
      characterId: "selected",
      platform: "test",
      platformMessageId: sent.platformId,
      kind: "SENT",
      messageId: sent.id,
      generationId: originals[2].id,
      snapshotContent: sent.content,
    },
  });
  const action = await prisma.messageAction.create({
    data: {
      generationId: originals[2].id,
      key: "react:1",
      resultJson: '{"confirmed":true}',
    },
  });
  const state = await prisma.conversationState.create({
    data: {
      characterId: "selected",
      channelId: channel.id,
      handledThroughObservationId: observation.id,
    },
  });
  let opened = false;
  const host = hostFor("selected", {
    onActivate: async () => {
      assert.equal(
        await prisma.generation.count({
          where: {
            characterId: "selected",
            status: { in: ["PENDING", "PROCESSING", "GENERATED"] },
          },
        }),
        0,
      );
      opened = true;
    },
  });
  t.after(() => host.close());
  await host.start();
  assert.equal(opened, true);
  assert.deepEqual(host.recoveries.get("selected"), {
    cancelled: 9,
    byStatus: { PENDING: 3, PROCESSING: 3, GENERATED: 3 },
    byType: { CHAT: 3, IMAGE: 3, DECISION: 3 },
  });
  for (const original of originals) {
    const record = await selected.findById(original.id);
    const metadata = JSON.parse(record.metadata);
    assert.equal(record.status, "CANCELLED");
    assert.equal(metadata.recovery.reason, "startup_interrupted");
    assert.equal(metadata.recovery.previousStatus, original.status);
    assert.equal(metadata.recovery.policy, "cancel_without_replay");
    assert.ok(Number.isFinite(Date.parse(metadata.recovery.recoveredAt)));
    assert.deepEqual(metadata.timings, { generatedAt: "earlier" });
    assert.deepEqual(metadata.application, { applied: true });
    assert.deepEqual(
      {
        ...record,
        status: original.status,
        metadata: original.metadata,
        updatedAt: original.updatedAt,
      },
      original,
    );
  }
  for (const original of [...terminal, ...others])
    assert.deepEqual(
      await prisma.generation.findUnique({ where: { id: original.id } }),
      original,
    );
  assert.deepEqual(await prisma.message.findMany(), [sent]);
  assert.deepEqual(await prisma.observation.findMany(), [observation]);
  assert.deepEqual(await prisma.messageAction.findMany(), [action]);
  assert.deepEqual(await prisma.conversationState.findMany(), [state]);
  const recovered = await prisma.generation.findMany();
  // Reopening a runtime never replays a completed Decision wait or any output.
  await host.close();
  const restarted = hostFor("selected");
  t.after(() => restarted.close());
  await restarted.start();
  assert.equal(restarted.recoveries.get("selected").cancelled, 0);
  assert.deepEqual(await prisma.generation.findMany(), recovered);
});

test("recovery pages beyond 100 rows and preserves malformed/primitive metadata for diagnosis", async () => {
  const rawValues = ["broken json", "null", "[]", "42", '"text"'];
  const malformed = [];
  for (const metadata of rawValues)
    malformed.push(
      await generation("PENDING", "VOICE", "selected", { metadata }),
    );
  await prisma.generation.createMany({
    data: Array.from({ length: 101 }, () => ({
      channelId: channel.id,
      characterId: "selected",
      status: "PROCESSING",
      type: "IMAGE",
    })),
  });
  const recoveredAt = new Date("2026-12-01T00:00:00Z");
  assert.deepEqual(await selected.recoverInterrupted({ recoveredAt }), {
    cancelled: 106,
    byStatus: { PENDING: 5, PROCESSING: 101, GENERATED: 0 },
    byType: { VOICE: 5, IMAGE: 101 },
  });
  for (const original of malformed) {
    const metadata = JSON.parse(
      (await selected.findById(original.id)).metadata,
    );
    assert.equal(metadata.recoveryOriginalMetadata, original.metadata);
    assert.equal(metadata.recovery.recoveredAt, recoveredAt.toISOString());
  }
});

test("a live same-character owner rejects startup before recovery; another character remains independent", async (t) => {
  const original = await generation("PROCESSING");
  let allowPrepare, entered;
  const preparing = new Promise((resolve) => {
    entered = resolve;
  });
  const gate = new Promise((resolve) => {
    allowPrepare = resolve;
  });
  const live = hostFor("selected", {
    onPrepare: async () => {
      entered();
      await gate;
    },
  });
  t.after(() => live.close());
  const starting = live.start();
  await preparing;
  try {
    const duplicate = hostFor("selected");
    await assert.rejects(duplicate.start(), /Cannot acquire startup ownership/);
    assert.deepEqual(await selected.findById(original.id), original);
    const independent = hostFor("other-live");
    await independent.start();
    await independent.close();
    assert.deepEqual(await selected.findById(original.id), original);
  } finally {
    allowPrepare();
    await starting;
  }
});

test("normal shutdown cancellation includes PENDING without changing another character", async () => {
  const records = [];
  for (const status of ["PENDING", "PROCESSING", "GENERATED"])
    records.push(await generation(status));
  const other = await generation("PENDING", "CHAT", "unselected");
  assert.equal(await selected.cancelInProgress(), 3);
  assert.deepEqual(
    (
      await prisma.generation.findMany({ where: { characterId: "selected" } })
    ).map((record) => record.status),
    records.map(() => "CANCELLED"),
  );
  assert.deepEqual(
    await prisma.generation.findUnique({ where: { id: other.id } }),
    other,
  );
});
