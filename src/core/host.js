import { createContainer } from "./container.js";
import { createLogger, withLogContext } from "./logger.js";
import {
  acquireCharacterOwnership,
  recoverCharacterStartup,
} from "./StartupRecovery.js";
const logger = createLogger("Host");

/** Prepare every identity before opening input; only this owner closes the database. */
export function createHost({
  definitions,
  createCharacter,
  buildRuntime = createContainer,
  disconnectDatabase,
  acquireOwnership = acquireCharacterOwnership,
  recoverCharacter = recoverCharacterStartup,
}) {
  const characters = new Map();
  const failures = [];
  const recoveries = new Map();
  let closing,
    startupWork,
    started = false;
  const attempt = async (operation) => {
    try {
      await operation();
    } catch (error) {
      logger.error(
        { event: "host.cleanup.failed", err: error },
        "Cleanup failed",
      );
    }
  };
  const host = {
    characters,
    failures,
    recoveries,
    start() {
      if (closing) return Promise.reject(new Error("Host already closed."));
      if (started) return Promise.reject(new Error("Host already started."));
      started = true;
      startupWork = start();
      return startupWork.catch(async (error) => {
        await host.close();
        throw error;
      });
    },
    async closeConnection(characterId, platform) {
      const entry = characters.get(characterId);
      const connection = entry?.connections.find(
        (item) => item.platform === platform,
      );
      if (!connection) return;
      connection.stopInput();
      await entry.app.closePlatform(platform);
      await connection.close();
    },
    async closeCharacter(characterId) {
      const entry = characters.get(characterId);
      if (!entry) return;
      entry.closing ??= (async () => {
        // Input gates and timers stop synchronously; no network work before abort.
        const stopped = entry.connections.map((connection) =>
          attempt(() => connection.stopInput()),
        );
        entry.runtimeClosing ??= attempt(() => entry.app.close());
        await entry.runtimeClosing;
        await Promise.all(stopped);
        await Promise.all(
          entry.connections.map((connection) =>
            attempt(() => connection.close()),
          ),
        );
        await attempt(() => entry.configManager.close());
        await attempt(() => entry.releaseOwnership());
        characters.delete(characterId);
      })();
      return entry.closing;
    },
    close() {
      if (closing) return closing;
      // Gate input immediately, but retain DB/ownership until startup has settled.
      for (const entry of characters.values()) {
        for (const connection of entry.connections)
          void attempt(() => connection.stopInput());
        // close() synchronously aborts the runtime before its first await.
        entry.runtimeClosing ??= attempt(() => entry.app.close());
      }
      closing = (async () => {
        await startupWork?.catch(() => {});
        await Promise.all(
          [...characters.keys()].map((id) => host.closeCharacter(id)),
        );
        await disconnectDatabase?.();
      })();
      return closing;
    },
  };
  async function start() {
    if (new Set(definitions.map(({ id }) => id)).size !== definitions.length)
      throw new Error("Duplicate active character ID.");
    for (const definition of definitions) {
      if (closing) break;
      let resources, app, releaseOwnership;
      try {
        releaseOwnership = await acquireOwnership({
          characterId: definition.id,
        });
        if (closing) {
          await releaseOwnership();
          break;
        }
        resources = await createCharacter(definition);
        if (closing) {
          for (const connection of resources.connections)
            await attempt(() => connection.close());
          await attempt(() => resources.configManager.close());
          await releaseOwnership();
          break;
        }
        const { configManager, connections } = resources;
        if (
          new Set(connections.map(({ platform }) => platform)).size !==
          connections.length
        )
          throw new Error("Duplicate character platform connection.");
        const byPlatform = new Map(
          connections.map((connection) => [connection.platform, connection]),
        );
        app = await buildRuntime({
          configManager,
          connections: byPlatform,
        });
        if (closing) {
          await attempt(() => app.close());
          for (const connection of connections)
            await attempt(() => connection.close());
          await attempt(() => configManager.close());
          await releaseOwnership();
          break;
        }
        const entry = { ...resources, app, releaseOwnership };
        characters.set(definition.id, entry);
        for (const connection of connections) {
          if (closing) break;
          try {
            await withLogContext(
              { characterId: definition.id, platform: connection.platform },
              async () => {
                await connection.attach(app);
                await connection.prepare();
              },
            );
          } catch (error) {
            failures.push({
              characterId: definition.id,
              platform: connection.platform,
              error,
            });
            await attempt(() => connection.close());
            connection.state = "failed";
            logger.error(
              {
                event: "connection.start.failed",
                characterId: definition.id,
                platform: connection.platform,
                err: error,
              },
              "Connection disabled",
            );
          }
        }
        if (
          !closing &&
          connections.some((connection) => connection.state === "ready")
        ) {
          recoveries.set(
            definition.id,
            await recoverCharacter({
              characterId: definition.id,
              generationRepository: app.generationRepository,
            }),
          );
        } else if (!closing) {
          await host.closeCharacter(definition.id);
        }
      } catch (error) {
        failures.push({ characterId: definition.id, error });
        if (characters.has(definition.id)) {
          await host.closeCharacter(definition.id);
        } else {
          await attempt(() => app?.close());
          for (const connection of resources?.connections ?? [])
            await attempt(() => connection.close());
          await attempt(() => resources?.configManager.close());
          await attempt(() => releaseOwnership?.());
        }
        logger.error(
          {
            event: "character.start.failed",
            characterId: definition.id,
            err: error,
          },
          "Character disabled",
        );
      }
    }
    if (closing) return host;
    let active = 0;
    for (const [characterId, entry] of characters) {
      let characterActive = 0;
      for (const connection of entry.connections) {
        if (closing) break;
        if (connection.state !== "ready") continue;
        try {
          await withLogContext(
            { characterId, platform: connection.platform },
            () => connection.activate(),
          );
          active++;
          characterActive++;
        } catch (error) {
          failures.push({
            characterId,
            platform: connection.platform,
            error,
          });
          await attempt(() => connection.close());
          connection.state = "failed";
        }
      }
      if (!closing && !characterActive) await host.closeCharacter(characterId);
    }
    if (!active) {
      throw failures[0]?.error ?? new Error("No usable platform connections.");
    }
    logger.info(
      {
        event: "host.started",
        characterCount: characters.size,
        activeConnections: active,
        failedConnections: failures.length,
      },
      "AiMate host started",
    );
    return host;
  }
  return host;
}
