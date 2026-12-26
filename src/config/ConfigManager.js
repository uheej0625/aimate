import fs from "fs";
import path from "path";
import chokidar from "chokidar";
import { parse } from "yaml";
import { createLogger } from "../core/logger.js";
import { ConfigurationError } from "./ConfigurationError.js";

const logger = createLogger("ConfigManager");

/**
 * Configuration file manager with hot-reload support
 * Reads YAML configuration; environment overrides stay in memory.
 */
class ConfigManager {
  constructor(configPath = "./config.yaml", { onLoad, source } = {}) {
    this.configPath = source?.configPath ?? path.resolve(configPath);
    this.config = null;
    this.watcher = null;
    this.changeCallbacks = [];
    this.onLoad = onLoad;
    this.source = source;
  }

  /** Load before attaching subscriptions or opening a file watcher. */
  initialize({ watch = true } = {}) {
    this.load();
    if (this.source) {
      this.unsubscribe = this.source.onChange(() => this.load());
    } else if (watch) {
      this.setupWatcher();
    }
    return this;
  }

  /**
   * Load config from file
   * @returns {Object|null} Loaded configuration
   * @throws {ConfigurationError} If the initial load fails
   */
  load() {
    const previous = this.config;
    try {
      const config = this.source
        ? structuredClone(this.source.getAll())
        : parse(fs.readFileSync(this.configPath, "utf8"), {
            prettyErrors: false,
          });
      if (!config || typeof config !== "object" || Array.isArray(config)) {
        throw new Error("Configuration must be a YAML mapping.");
      }
      if (
        [
          config,
          ...(Array.isArray(config.characters)
            ? config.characters.map((entry) => entry?.settings)
            : []),
        ].some(
          (settings) =>
            settings &&
            (Object.hasOwn(settings, "secrets") ||
              Object.values(settings.ai ?? {}).some(
                (purpose) => purpose && Object.hasOwn(purpose, "apiKey"),
              )),
        )
      ) {
        throw new Error(
          "Credentials belong in the environment, not in YAML secrets or ai.<purpose>.apiKey.",
        );
      }
      this.config = config;
      this.onLoad?.(this, previous);
      if (previous) this.validateReload?.(this);
      if (previous) this.notifyChange(previous, this.config);
      return this.config;
    } catch (error) {
      logger.error(
        {
          event: "config.load.failed",
          configPath: this.configPath,
          err: error,
        },
        "Configuration load failed",
      );
      this.config = previous;
      if (previous === null) throw new ConfigurationError(error.message);
      return null;
    }
  }

  /**
   * Get value by dot notation path
   * @param {string} key - Dot notation path (e.g., 'ai.chat.model')
   * @returns {*} Value at the path
   */
  get(key) {
    if (!key) return this.config;
    return key.split(".").reduce((obj, k) => obj?.[k], this.config);
  }

  /**
   * Set value in memory only (does not save to file)
   * @param {string} key - Dot notation path (e.g., 'ai.chat.model')
   * @param {*} value - Value to set
   * @returns {boolean} Success status
   */
  setInMemory(key, value) {
    try {
      const keys = key.split(".");
      const lastKey = keys.pop();
      const target = keys.reduce((obj, k) => {
        if (!(k in obj)) obj[k] = {};
        return obj[k];
      }, this.config);

      target[lastKey] = value;
      return true;
    } catch (error) {
      logger.error(
        { event: "config.set.failed", key, err: error },
        "In-memory configuration update failed",
      );
      return false;
    }
  }

  /**
   * Check if key exists
   * @param {string} key - Dot notation path
   * @returns {boolean} Whether the key exists
   */
  has(key) {
    const value = this.get(key);
    return value !== undefined;
  }

  /**
   * Setup file watcher for hot-reload
   */
  setupWatcher() {
    this.watcher = chokidar.watch(this.configPath, {
      persistent: true,
      ignoreInitial: true,
    });

    this.watcher.on("change", () => {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = setTimeout(() => {
        const newConfig = this.load();

        if (newConfig) {
          logger.info(
            { event: "config.reloaded", configPath: this.configPath },
            "Configuration reloaded",
          );
        }
      }, 100);
    });

    this.watcher.on("error", (error) => {
      logger.error(
        { event: "config.watcher.failed", err: error },
        "Configuration watcher failed",
      );
    });
  }

  /**
   * Register callback for config changes
   * @param {Function} callback - Function to call when config changes
   */
  onChange(callback) {
    if (typeof callback === "function") {
      this.changeCallbacks.push(callback);
      return () => {
        this.changeCallbacks = this.changeCallbacks.filter(
          (item) => item !== callback,
        );
      };
    }
  }

  /**
   * Notify all registered callbacks
   * @param {Object} oldConfig - Previous configuration
   * @param {Object} newConfig - New configuration
   */
  notifyChange(oldConfig, newConfig) {
    this.changeCallbacks.forEach((callback) => {
      try {
        callback(newConfig, oldConfig);
      } catch (error) {
        logger.error(
          { event: "config.callback.failed", err: error },
          "Configuration change callback failed",
        );
      }
    });
  }

  /**
   * Stop watching config file
   */
  close() {
    clearTimeout(this.debounceTimer);
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.watcher) {
      const closing = this.watcher.close();
      this.watcher = null;
      return closing;
    }
  }

  /**
   * Get entire config object (use carefully)
   * @returns {Object} Configuration object
   */
  getAll() {
    return { ...this.config };
  }
}

export default ConfigManager;
