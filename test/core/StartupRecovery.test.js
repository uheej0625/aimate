import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  acquireCharacterOwnership,
  recoverCharacterStartup,
} from "../../src/core/StartupRecovery.js";

async function database(t) {
  const directory = await mkdtemp(path.join(tmpdir(), "aimate-owner-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = path.join(directory, "test.db");
  await writeFile(filename, "");
  return { directory, filename, databaseUrl: `file:${filename}` };
}

test("ownership excludes another owner, releases idempotently, and separates database/character keys", async (t) => {
  const a = await database(t),
    b = await database(t);
  const options = { databaseUrl: a.databaseUrl, characterId: "a" };
  const release = await acquireCharacterOwnership(options);
  t.after(release);
  await assert.rejects(
    acquireCharacterOwnership(options),
    /Cannot acquire startup ownership/,
  );
  const otherCharacter = await acquireCharacterOwnership({
    ...options,
    characterId: "b",
  });
  const otherDatabase = await acquireCharacterOwnership({
    ...options,
    databaseUrl: b.databaseUrl,
  });
  t.after(otherCharacter);
  t.after(otherDatabase);
  await Promise.all([release(), release()]);
  const reacquired = await acquireCharacterOwnership(options);
  await reacquired();
});

test("canonical paths prevent a symlink alias from acquiring the same database/character", async (t) => {
  const db = await database(t);
  const alias = path.join(db.directory, "alias.db");
  try {
    await symlink(db.filename, alias);
  } catch (error) {
    if (process.platform === "win32" && error.code === "EPERM")
      return t.skip("Symlinks unavailable");
    throw error;
  }
  const release = await acquireCharacterOwnership({
    databaseUrl: db.databaseUrl,
    characterId: "a",
  });
  t.after(release);
  await assert.rejects(
    acquireCharacterOwnership({
      databaseUrl: `file:${alias}`,
      characterId: "a",
    }),
    /Cannot acquire startup ownership/,
  );
});

test(
  "forced process death releases ownership without stale-file cleanup",
  { timeout: 10000 },
  async (t) => {
    const db = await database(t);
    const moduleUrl = new URL(
      "../../src/core/StartupRecovery.js",
      import.meta.url,
    ).href;
    const child = spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import { acquireCharacterOwnership } from ${JSON.stringify(moduleUrl)};
    await acquireCharacterOwnership({ characterId: "crash-test" });
    console.log("owned");
    setInterval(() => {}, 1000);
  `,
      ],
      {
        env: { ...process.env, DATABASE_URL: db.databaseUrl },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    t.after(() => child.kill("SIGKILL"));
    const exited = once(child, "exit");
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    await Promise.race([
      once(child.stdout, "data").then(([chunk]) =>
        assert.match(String(chunk), /owned/),
      ),
      exited.then(() =>
        assert.fail(`Owner exited before acquisition: ${stderr}`),
      ),
    ]);
    const options = { databaseUrl: db.databaseUrl, characterId: "crash-test" };
    await assert.rejects(
      acquireCharacterOwnership(options),
      /Cannot acquire startup ownership/,
    );
    child.kill("SIGKILL");
    await exited;
    const release = await acquireCharacterOwnership(options);
    await release();
  },
);

test("unsupported, missing and memory databases fail closed", async () => {
  for (const databaseUrl of [
    undefined,
    "postgres://unused",
    "file::memory:",
    "file:",
  ])
    await assert.rejects(
      acquireCharacterOwnership({ databaseUrl, characterId: "a" }),
    );
  await assert.rejects(
    acquireCharacterOwnership({
      databaseUrl: "file:/nonexistent/aimate.db",
      characterId: "a",
    }),
  );
});

test("recovery only invokes the selected repository and reports counts without restoring Decision work", async () => {
  const counts = {
    cancelled: 3,
    byStatus: { PENDING: 1, PROCESSING: 1, GENERATED: 1 },
    byType: { CHAT: 3 },
  };
  let calls = 0;
  const generationRepository = {
    characterId: "selected",
    async recoverInterrupted() {
      calls++;
      return counts;
    },
  };
  assert.equal(
    await recoverCharacterStartup({
      characterId: "selected",
      generationRepository,
    }),
    counts,
  );
  await assert.rejects(
    recoverCharacterStartup({ characterId: "other", generationRepository }),
    /ownership conflict/,
  );
  assert.equal(calls, 1);
});
