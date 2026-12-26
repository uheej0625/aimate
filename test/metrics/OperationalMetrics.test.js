import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { PrismaClient } from "@prisma/client";
import { getOperationalMetrics } from "../../src/metrics/GetOperationalMetrics.js";
import { OperationalMetricsRepository } from "../../src/metrics/OperationalMetricsRepository.js";
import { formatMetrics } from "../../src/metrics/format.js";

const since = new Date("2026-12-01T00:00:00Z");
const until = new Date("2026-12-02T00:00:00Z");
const row = (id, fields = {}) => ({
  id,
  characterId: "seoa",
  channelId: "channel-a",
  type: "CHAT",
  status: "COMPLETED",
  createdAt: since.getTime(),
  ...fields,
});
const repository = (rows) => ({
  page: ({ afterId, limit }) =>
    rows.filter((row) => row.id > afterId).slice(0, limit),
});

test("actual persisted CHAT / IMAGE / DECISION shapes, unknown values, no duplicate usage", async () => {
  const rows = [
    row(1, {
      apiResponse: JSON.stringify({
        finishReason: "stop",
        totalUsage: {
          inputTokens: { total: 10 },
          outputTokens: { total: 5 },
          totalTokens: 15,
        },
        usage: { inputTokens: 999 },
        steps: [{ usage: { inputTokens: 999 } }],
      }),
      metadata: JSON.stringify({
        timings: {
          generatedAt: new Date(+since + 100).toISOString(),
          completedAt: new Date(+since + 200).toISOString(),
        },
      }),
    }),
    row(2, {
      status: "CANCELLED",
      apiResponse: JSON.stringify([
        {
          finishReason: "stop",
          steps: [
            { usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5 } },
            { usage: { inputTokens: 4, outputTokens: 1, totalTokens: 5 } },
          ],
        },
        { usage: { inputTokens: 1, outputTokens: 0, totalTokens: 1 } },
      ]),
      discardedAt: since.getTime(),
    }),
    row(3, {
      type: "IMAGE",
      apiResponse: JSON.stringify({
        mediaType: "image/png",
        responses: [{}],
        usage: { inputTokens: 3 },
      }),
    }),
    row(4, {
      type: "IMAGE",
      status: "FAILED",
      apiResponse: JSON.stringify({ error: "SECRET CONTENT" }),
    }),
    row(5, {
      type: "DECISION",
      input: JSON.stringify({ state: { recheckCount: 0 } }),
      output: JSON.stringify({ action: "wait", probabilities: { wait: 1 } }),
      apiResponse: JSON.stringify({
        answers: { action: { choice: "wait" } },
        usage: { inputTokens: 123, outputTokens: 0, totalTokens: 123 },
      }),
      metadata: JSON.stringify({
        usage: { inputTokens: 123, outputTokens: 0, totalTokens: 123 },
        durationMs: 10,
        application: { applied: true, reason: null, recheckDelayMs: 5000 },
      }),
    }),
    row(6, {
      type: "DECISION",
      input: JSON.stringify({ state: { recheckCount: 1 } }),
      output: JSON.stringify({ action: "respond" }),
      metadata: JSON.stringify({
        durationMs: 30,
        application: { applied: false, reason: "new_input" },
      }),
    }),
    row(7, {
      type: "DECISION",
      status: "FAILED",
      metadata: JSON.stringify({
        durationMs: 80,
        application: { applied: false, reason: "timeout" },
      }),
    }),
    row(8, { type: "DECISION", status: "CANCELLED", metadata: "{malformed" }),
  ];
  const report = await getOperationalMetrics(repository(rows), {
    since,
    until,
    pageSize: 2,
  });
  const { CHAT, IMAGE, DECISION } = report.types;
  assert.equal(CHAT.count, 2);
  assert.equal(CHAT.api.succeeded, 2); // cancellation after a successful model result
  assert.equal(CHAT.withdrawn, 1);
  assert.equal(CHAT.tokens.fields.totalTokens.knownSum, 26);
  assert.equal(CHAT.duration.apiMs.average, null);
  assert.equal(CHAT.duration.generationToOutputMs.p95, 100);
  assert.equal(CHAT.duration.generationToCompletionMs.average, 200);
  assert.equal(IMAGE.tokens.partial, 1);
  assert.equal(IMAGE.tokens.missing, 1);
  assert.equal(IMAGE.tokens.fields.outputTokens.knownSum, null);
  assert.equal(IMAGE.api.unknown, 1);
  assert.equal(DECISION.api.succeeded, 2);
  assert.equal(DECISION.decision.applied, 1);
  assert.equal(DECISION.decision.notApplied, 2);
  assert.equal(DECISION.decision.unknownApplication, 1);
  assert.equal(DECISION.decision.discardRatio.value, 0.5);
  assert.equal(DECISION.decision.recheckRatio.value, 0.5);
  assert.deepEqual(DECISION.decision.reasons, { new_input: 1, timeout: 1 });
  assert.deepEqual(DECISION.decision.appliedActions, { wait: 1 });
  assert.equal(DECISION.duration.apiMs.average, 20);
  assert.equal(DECISION.duration.apiMs.p50, 10);
  assert.equal(DECISION.duration.apiMs.p95, 30);
  assert.equal(DECISION.duration.decisionFailureElapsedMs.average, 80);
  assert.equal(report.groups.length, 1);
  assert.ok(!JSON.stringify(report).includes("SECRET CONTENT"));
  assert.match(formatMetrics(report), /unknown/);
});

test("empty intervals, invalid/missing/partial usage and bounded pagination", async () => {
  const empty = await getOperationalMetrics(repository([]), { since, until });
  assert.equal(empty.scan.empty, true);
  assert.equal(empty.types.DECISION.decision.discardRatio.value, null);
  assert.equal(empty.types.CHAT.tokens.fields.inputTokens.knownSum, null);
  const rows = [
    row(1, {
      apiResponse: JSON.stringify({
        usage: { inputTokens: -1, outputTokens: 0, totalTokens: "0" },
      }),
    }),
    row(2, {
      apiResponse: JSON.stringify([{ usage: { inputTokens: 10 } }, {}]),
    }),
    row(3),
  ];
  const report = await getOperationalMetrics(repository(rows), {
    since,
    until,
    pageSize: 1,
    maxRecords: 2,
  });
  assert.equal(report.scan.truncated, true);
  assert.equal(report.scan.scanned, 2);
  assert.equal(report.types.CHAT.tokens.partial, 1);
  assert.equal(report.types.CHAT.tokens.missing, 1);
  assert.equal(report.types.CHAT.tokens.fields.outputTokens.knownSum, 0);
  assert.equal(report.types.CHAT.tokens.fields.inputTokens.knownSum, null);
  const exact = await getOperationalMetrics(repository(rows), {
    since,
    until,
    maxRecords: 3,
  });
  assert.equal(exact.scan.truncated, false);
  await assert.rejects(
    getOperationalMetrics(repository([]), { since: until, until: since }),
    /window/,
  );
  await assert.rejects(
    getOperationalMetrics(repository([]), { since, until, pageSize: 1001 }),
    /limits/,
  );
});

test("real Prisma SQLite data: read-only CLI, time/character/channel scope and no sensitive output", async () => {
  const directory = await mkdtemp(join(tmpdir(), "aimate-metrics-"));
  const filename = join(directory, "metrics.db");
  await writeFile(filename, "");
  const url = `file:${filename}`;
  let client, database;
  try {
    execFileSync(
      process.execPath,
      [
        resolve("node_modules/prisma/build/index.js"),
        "db",
        "push",
        "--skip-generate",
        "--schema",
        "prisma/schema.prisma",
      ],
      { env: { ...process.env, DATABASE_URL: url }, stdio: "pipe" },
    );
    client = new PrismaClient({ datasources: { db: { url } } });
    await client.channel.createMany({
      data: [
        { id: "a", platform: "cli", platformId: "a" },
        { id: "b", platform: "cli", platformId: "b" },
      ],
    });
    const now = new Date();
    for (const [characterId, channelId, createdAt, type] of [
      ["seoa", "a", now, "CHAT"],
      ["seoa", "b", now, "IMAGE"],
      ["other", "a", now, "DECISION"],
      ["seoa", "a", new Date(+now - 48 * 3600000), "CHAT"],
    ])
      await client.generation.create({
        data: {
          characterId,
          channelId,
          createdAt,
          type,
          status: "COMPLETED",
          input: "PRIVATE PROMPT KEY",
          output: "PRIVATE CONTENT",
          apiRequest: "PRIVATE REQUEST",
        },
      });
    await client.$disconnect();
    client = null;
    const before = await readFile(filename);
    database = new DatabaseSync(filename, { readOnly: true });
    assert.throws(() => database.exec("DELETE FROM Generation"), /readonly/);
    const repo = new OperationalMetricsRepository(database);
    const bounds = {
      since: new Date(+now - 3600000),
      until: new Date(+now + 1000),
      pageSize: 1,
    };
    const scoped = await getOperationalMetrics(repo, {
      ...bounds,
      character: "seoa",
      channel: "a",
    });
    assert.equal(scoped.types.CHAT.count, 1);
    assert.equal(scoped.scan.scanned, 1);
    const all = await getOperationalMetrics(repo, bounds);
    assert.equal(all.scan.scanned, 3);
    assert.equal(all.groups.length, 3);
    const boundary = await getOperationalMetrics(repo, {
      since: new Date(+now - 1),
      until: now,
    });
    assert.equal(boundary.scan.scanned, 0);
    database.close();
    database = null;
    const run = (args) =>
      spawnSync(
        process.execPath,
        ["scripts/metrics.js", "--database", filename, ...args],
        { encoding: "utf8", env: { ...process.env, NODE_ENV: "test" } },
      );
    const json = run([
      "--hours",
      "24",
      "--character",
      "seoa",
      "--channel",
      "a",
      "--json",
    ]);
    assert.equal(json.status, 0, json.stderr);
    assert.equal(JSON.parse(json.stdout).scan.scanned, 1);
    assert.ok(!json.stdout.includes("PRIVATE"));
    assert.match(run(["--character", "seoa"]).stdout, /운영 지표/);
    const invalid = run(["--hours", "-1"]);
    assert.equal(invalid.status, 1);
    assert.ok(!invalid.stderr.includes(filename));
    assert.equal(run(["--help"]).status, 0);
    assert.deepEqual(await readFile(filename), before);
    const missing = spawnSync(
      process.execPath,
      ["scripts/metrics.js", "--database", join(directory, "missing.db")],
      { encoding: "utf8" },
    );
    assert.equal(missing.status, 1);
    await assert.rejects(readFile(join(directory, "missing.db")), {
      code: "ENOENT",
    });
  } finally {
    database?.close();
    await client?.$disconnect();
    await rm(directory, { recursive: true, force: true });
  }
});

test("startup recovery is separate from failures/application reasons and never emits raw metadata", async () => {
  const report = await getOperationalMetrics(
    repository([
      row(1, {
        status: "CANCELLED",
        metadata: JSON.stringify({
          recovery: {
            version: 1,
            reason: "startup_interrupted",
            previousStatus: "GENERATED",
            recoveredAt: "PRIVATE TIMESTAMP",
            policy: "cancel_without_replay",
          },
          private: "SECRET KEY",
        }),
      }),
      row(2, {
        type: "DECISION",
        status: "CANCELLED",
        metadata: JSON.stringify({
          recovery: {
            reason: "SECRET REASON",
            previousStatus: "PRIVATE STATUS",
          },
        }),
      }),
    ]),
    { since, until },
  );
  assert.deepEqual(report.types.CHAT.recovery, {
    count: 1,
    reasons: { startup_interrupted: 1 },
    previousStatuses: { GENERATED: 1 },
  });
  assert.equal(report.types.CHAT.statuses.FAILED, undefined);
  assert.deepEqual(report.types.DECISION.decision.reasons, {});
  assert.equal(report.types.DECISION.decision.unknownApplication, 1);
  assert.deepEqual(report.types.DECISION.recovery.reasons, { unknown: 1 });
  assert.equal(report.groups[0].types.CHAT.recovery.count, 1);
  for (const output of [JSON.stringify(report), formatMetrics(report)]) {
    assert.ok(!output.includes("SECRET"));
    assert.ok(!output.includes("PRIVATE"));
    assert.ok(!output.includes("cancel_without_replay"));
  }
});
