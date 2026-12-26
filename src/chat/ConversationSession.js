import { randomUUID } from "node:crypto";
import { createLogger } from "../core/logger.js";

const logger = createLogger("ConversationSession");

/** One owner per character, platform and channel. Model and transport waits stay outside run(). */
export class ConversationSession {
  #states = new Map();
  #closedPlatforms = new Set();
  #closed = false;
  #aborts;

  constructor({
    generationAbortRegistry,
    generationLifecycle,
    now = () => performance.now(),
    watchDuration = 10 * 60_000,
  }) {
    this.#aborts = generationAbortRegistry;
    Object.assign(this, {
      generationLifecycle,
      now,
      watchDuration,
    });
    this.queues = new Map();
  }

  key(channel) {
    return JSON.stringify([channel.platform, channel.platformChannelId]);
  }

  accepts(channel) {
    return !this.#closed && !this.#closedPlatforms.has(channel.platform);
  }

  /** Use the supplied scope inside this callback. Never enqueue again on the same key. */
  run(key, operation) {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const result = previous.then(() =>
      operation({
        observe: (input) => this.#observe(key, input),
        replace: (input, at) => this.#replace(key, input, at),
        interrupt: () => this.#interrupt(key),
        close: () => this.#interrupt(key, true),
        start: (request) => this.#start(key, request),
      }),
    );
    const tail = result.catch(() => {});
    this.queues.set(key, tail);
    void tail.then(() => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    });
    return result;
  }

  isWatching(key, at = this.now()) {
    const state = this.#states.get(key);
    return (
      !!state && at >= state.startedAt && (state.active || at < state.until)
    );
  }

  #observe(key, { internalChannelId, receivedAt = this.now() }) {
    const previous = this.#states.get(key);
    this.#states.set(key, {
      ...previous,
      internalChannelId,
      startedAt: this.isWatching(key, receivedAt)
        ? previous.startedAt
        : receivedAt,
      until: receivedAt + this.watchDuration,
      active: previous?.active ?? false,
    });
  }

  async #cancel(channelId) {
    this.#aborts.abortChannel(channelId);
    await this.generationLifecycle.cancelActiveForChannel(channelId);
  }

  async #replace(key, input, at = this.now()) {
    const { channelPort, internalChannelId, botId, rerollGenerationId } = input;
    if (key !== this.key(channelPort))
      throw new Error("Conversation channel mismatch.");
    if (!this.accepts(channelPort)) return null;
    const previous = this.#states.get(key);
    const turnId = randomUUID();
    this.#states.set(key, {
      turnId,
      internalChannelId,
      startedAt: this.isWatching(key, at) ? previous.startedAt : at,
      active: true,
      started: false,
      deliveryVersion: previous?.deliveryVersion ?? 0,
    });
    try {
      await this.#cancel(internalChannelId);
      if (!this.accepts(channelPort)) {
        this.settle(key, turnId);
        return null;
      }
      logger.debug(
        { event: "conversation.turn.started", turnId },
        "Conversation turn started",
      );
      return {
        channelPort,
        internalChannelId,
        botId,
        turnId,
        ...(rerollGenerationId != null && { rerollGenerationId }),
      };
    } catch (error) {
      this.settle(key, turnId);
      throw error;
    }
  }

  async #interrupt(key, close = false) {
    const state = this.#states.get(key);
    const active = state?.active;
    if (close) this.#states.delete(key);
    else if (active) this.settle(key, state.turnId);
    if (active) await this.#cancel(state.internalChannelId);
  }

  #start(key, { turnId, internalChannelId, channelPort }) {
    if (!this.accepts(channelPort) || !this.isCurrent(key, turnId)) return null;
    const state = this.#states.get(key);
    if (state.started || state.internalChannelId !== internalChannelId)
      return null;
    state.started = true;
    // The caller can register and release its own generation only.
    return {
      register: (generationId) =>
        this.#aborts.register(internalChannelId, generationId),
      unregister: (generationId) =>
        this.#aborts.unregister(internalChannelId, generationId),
    };
  }

  decisionState(key) {
    const state = this.#states.get(key);
    return {
      turnId: state?.turnId ?? null,
      active: state?.active ?? false,
      inputThroughObservationId: state?.inputThroughObservationId ?? 0,
      deliveryVersion: state?.deliveryVersion ?? 0,
    };
  }

  matches(key, snapshot) {
    const current = this.decisionState(key);
    return Object.keys(current).every(
      (field) => current[field] === snapshot[field],
    );
  }

  recordInput(key, turnId, throughObservationId) {
    if (this.isCurrent(key, turnId))
      this.#states.get(key).inputThroughObservationId = throughObservationId;
  }

  recordDelivery(key, turnId) {
    if (this.isCurrent(key, turnId)) this.#states.get(key).deliveryVersion += 1;
  }

  isCurrent(key, turnId) {
    const state = this.#states.get(key);
    return state?.active === true && state.turnId === turnId;
  }

  settle(key, turnId, endedAt = this.now()) {
    if (!this.isCurrent(key, turnId)) return;
    const state = this.#states.get(key);
    state.active = false;
    state.until = endedAt + this.watchDuration;
  }

  async closeChannels({ platform, policy, buffer }) {
    if (platform) this.#closedPlatforms.add(platform);
    for (const key of new Set([
      ...this.#states.keys(),
      ...this.queues.keys(),
    ])) {
      const [source, platformChannelId] = JSON.parse(key);
      if (platform && source !== platform) continue;
      const channel = { platform: source, platformChannelId };
      await this.run(key, async (scope) => {
        if (policy && !this.isWatching(key) && !buffer.has(channel)) return;
        if (policy && (await policy.isEnabled(channel))) return;
        buffer.clear(channel, policy ? "channel_disabled" : "cancelled");
        await scope.close();
      });
    }
  }

  shutdown() {
    this.#closed = true;
    this.#aborts.abortAll();
  }

  clearAll() {
    this.#states.clear();
  }
}
