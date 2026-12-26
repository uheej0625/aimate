import { isDeepStrictEqual } from "node:util";
import { createLogger } from "../core/logger.js";
import { ConfigurationError } from "./ConfigurationError.js";

const logger = createLogger("RuntimeSettings");

// These values select or construct long-lived objects in the character runtime.
const restartKeys = [
  "conversation.responseMode",
  "conversation.bufferTimeout",
  "conversation.decision",
  "ai.decision",
  "features.enableDM",
];

export function retainStartupSettings(manager, previous) {
  if (!previous) return;
  const changed = [];
  for (const path of restartKeys) {
    const [section, key] = path.split(".");
    const original = previous[section]?.[key];
    if (isDeepStrictEqual(original, manager.get(path))) continue;
    changed.push(path);
    if (original === undefined) delete manager.config[section]?.[key];
    else manager.setInMemory(path, structuredClone(original));
  }
  if (changed.length)
    logger.warn(
      {
        event: "config.restart_required",
        characterId: manager.get("character"),
        keys: changed,
      },
      "Settings kept at their startup values until restart",
    );
}

export function validateRuntimeSettings(manager) {
  const checkInteger = (path, min, max = Number.MAX_SAFE_INTEGER) => {
    const value = manager.get(path);
    if (value === undefined) return;
    if (!Number.isSafeInteger(value) || value < min || value > max)
      throw new ConfigurationError(
        `${path} must be an integer between ${min} and ${max}.`,
      );
  };
  for (const section of [
    "conversation",
    "features",
    "messages",
    "tools",
    "humanize",
    "logging",
  ]) {
    const value = manager.get(section);
    if (
      value !== undefined &&
      (!value || typeof value !== "object" || Array.isArray(value))
    )
      throw new ConfigurationError(`${section} must be a mapping.`);
  }
  if (manager.get("conversation.historyLimit") !== null)
    checkInteger("conversation.historyLimit", 1);
  checkInteger("conversation.maxContextMessages", 1);
  checkInteger("conversation.bufferTimeout", 0, 2147483647);
  checkInteger("messages.maxLength", 32);
  checkInteger("tools.maxSteps", 1);
  for (const key of ["typingDelayMin", "typingDelayMax", "typingDelayPerChar"])
    checkInteger(`humanize.${key}`, 0, 2147483647);
  if (
    manager.get("humanize.typingDelayMin") >
    manager.get("humanize.typingDelayMax")
  )
    throw new ConfigurationError(
      "humanize.typingDelayMin exceeds typingDelayMax.",
    );
  for (const path of ["features.enableDM", "humanize.enabled"]) {
    const value = manager.get(path);
    if (value !== undefined && typeof value !== "boolean")
      throw new ConfigurationError(`${path} must be boolean.`);
  }
  const level = manager.get("logging.level");
  if (
    level !== undefined &&
    !["silent", "fatal", "error", "warn", "info", "debug", "trace"].includes(
      level,
    )
  )
    throw new ConfigurationError("Invalid logging.level.");
}
