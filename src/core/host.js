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
  const retainedOwners = [];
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
      return error instanceof Error
        ? error
        : new Error("Cleanup failed", { cause: error });
    }
  };
  const beginRuntimeClose = (entry) => {
    entry.closeRequested = true;
    entry.stopping ??= entry.connections.map((connection) =>
      attempt(() => connection.stopInput()),
    );
    entry.runtimeClosing ??= attempt(() => entry.app.close());
  };
  const cleanupUnregistered = async (resources, app, releaseOwnership) => {
    const errors = [
      await attempt(() => app?.close()),
      ...(await Promise.all(
        (resources?.connections ?? []).map((connection) =>
          attempt(() => connection.close()),
        ),
      )),
      await attempt(() => resources?.configManager.close()),
    ].filter(Boolean);
    if (errors.length) {
      retainedOwners.push(releaseOwnership);
      throw new AggregateError(
        errors,
        "Startup cleanup incomplete; ownership retained.",
      );
    }
    await releaseOwnership?.();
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
        try {
          await host.close();
        } catch (cleanupError) {
          logger.error(
            { event: "host.start.cleanup.failed", err: cleanupError },
            "Startup cleanup incomplete; ownership retained",
          );
        }
        throw failures[0]?.error ?? error;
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
        beginRuntimeClose(entry);
        // An individual character can close while its prepare/recovery/activate
        // call is still running. None of those writers may outlive its lease.
        await entry.preparing?.catch(() => {});
        await entry.activating?.catch(() => {});
        const errors = [
          await entry.runtimeClosing,
          ...(await Promise.all(entry.stopping)),
          ...(await Promise.all(
            entry.connections.map((connection) =>
              attempt(() => connection.close()),
            ),
          )),
          await attempt(() => entry.configManager.close()),
        ].filter(Boolean);
        if (errors.length)
          throw new AggregateError(
            errors,
            "Character cleanup incomplete; ownership retained.",
          );
        await entry.releaseOwnership();
        characters.delete(characterId);
      })();
      return entry.closing;
    },
    close() {
      if (closing) return closing;
      // Gate input immediately, but retain DB/ownership until startup has settled.
      for (const entry of characters.values()) {
        beginRuntimeClose(entry);
      }
      closing = (async () => {
        await startupWork?.catch(() => {});
        const results = await Promise.allSettled(
          [...characters.keys()].map((id) => host.closeCharacter(id)),
        );
        const errors = results.filter((result) => result.status === "rejected");
        if (errors.length || retainedOwners.length)
          throw new AggregateError(
            errors.map((result) => result.reason),
            "Shutdown incomplete; database and ownership retained until process exit.",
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
          await cleanupUnregistered(resources, app, releaseOwnership);
          releaseOwnership = null;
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
          await cleanupUnregistered(resources, app, releaseOwnership);
          releaseOwnership = null;
          break;
        }
        const entry = { ...resources, app, releaseOwnership };
        characters.set(definition.id, entry);
        entry.preparing = (async () => {
          for (const connection of connections) {
            if (closing || entry.closeRequested) break;
            try {
              await withLogContext(
                { characterId: definition.id, platform: connection.platform },
                async () => {
                  await connection.attach(app);
                  if (closing || entry.closeRequested) return;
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
            !entry.closeRequested &&
            connections.some((connection) => connection.state === "ready")
          ) {
            recoveries.set(
              definition.id,
              await recoverCharacter({
                characterId: definition.id,
                generationRepository: app.generationRepository,
              }),
            );
          }
        })();
        await entry.preparing;
        if (
          !closing &&
          !entry.closeRequested &&
          !connections.some((connection) => connection.state === "ready")
        ) {
          await host.closeCharacter(definition.id);
        }
      } catch (error) {
        failures.push({ characterId: definition.id, error });
        if (characters.has(definition.id)) {
          await host.closeCharacter(definition.id);
        } else {
          if (releaseOwnership && !retainedOwners.includes(releaseOwnership))
            await cleanupUnregistered(resources, app, releaseOwnership);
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
      if (entry.closeRequested) continue;
      entry.activating = (async () => {
        let characterActive = 0;
        for (const connection of entry.connections) {
          if (closing || entry.closeRequested) break;
          if (connection.state !== "ready") continue;
          try {
            await withLogContext(
              { characterId, platform: connection.platform },
              () => connection.activate(),
            );
            if (closing || entry.closeRequested) {
              connection.stopInput();
              continue;
            }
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
        return characterActive;
      })();
      const characterActive = await entry.activating;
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
