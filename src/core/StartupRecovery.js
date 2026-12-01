import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createLogger } from "./logger.js";

const logger = createLogger("StartupRecovery");
const schemaDirectory = fileURLToPath(
  new URL("../../prisma/", import.meta.url),
);

/**
 * Kernel-owned, crash-released exclusion for upgraded writers on one host/network
 * namespace. This is not a distributed DB lease.
 */
export async function acquireCharacterOwnership({
  characterId,
  databaseUrl = process.env.DATABASE_URL,
}) {
  if (!characterId || !databaseUrl?.startsWith("file:"))
    throw new Error(
      "Startup ownership requires a character and a local SQLite file.",
    );
  const location = databaseUrl.slice(5).split("?")[0];
  if (!location || location === ":memory:")
    throw new Error("Startup ownership requires a persistent SQLite file.");
  let databasePath = await realpath(
    databaseUrl.startsWith("file://")
      ? fileURLToPath(new URL(databaseUrl))
      : path.resolve(schemaDirectory, location),
  );
  if (process.platform === "win32") databasePath = databasePath.toLowerCase();
  const digest = createHash("sha256")
    .update(JSON.stringify([databasePath, characterId]))
    .digest("hex");
  const address =
    process.platform === "linux"
      ? { path: `\0aimate-owner-${digest}` }
      : process.platform === "win32"
        ? { path: `\\\\.\\pipe\\aimate-owner-${digest}` }
        : // Portable fail-closed fallback. A port collision denies startup.
          {
            host: "127.0.0.1",
            port: 49152 + (parseInt(digest.slice(0, 8), 16) % 16384),
          };
  const server = createServer((socket) => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen({ ...address, exclusive: true }, resolve);
    });
  } catch (cause) {
    throw new Error(
      `Cannot acquire startup ownership for character ${characterId} (${cause.code ?? "unavailable"}); another owner or local socket conflict may exist.`,
      { cause },
    );
  }
  server.unref();
  let releasing;
  return () =>
    (releasing ??= new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    }));
}

/** Run only while holding character ownership, before any connection opens input. */
export async function recoverCharacterStartup({
  characterId,
  generationRepository,
}) {
  if (generationRepository.characterId !== characterId)
    throw new Error("Startup recovery character ownership conflict.");
  const counts = await generationRepository.recoverInterrupted();
  logger.info(
    {
      event: "generation.recovery.completed",
      characterId,
      reason: "startup_interrupted",
      ...counts,
      decisionCursorRestored: false,
      timersRestored: false,
    },
    "Interrupted generations cancelled; awaiting new input",
  );
  return counts;
}
