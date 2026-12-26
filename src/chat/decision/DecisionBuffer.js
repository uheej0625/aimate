import { createLogger } from "../../core/logger.js";

const logger = createLogger("DecisionBuffer");

function firstRecheckDelay(baseDelay, probabilities) {
  const { wait, respond, ignore = 0 } = probabilities ?? {};
  if (
    ![wait, respond, ignore].every(
      (probability) =>
        Number.isFinite(probability) && probability >= 0 && probability <= 1,
    ) ||
    respond < ignore
  )
    return baseDelay;

  const gap = Math.abs(wait - respond);
  const factor = 0.5 + 0.5 * Math.min(gap / 0.2, 1);
  return Math.ceil(baseDelay * factor);
}

/** One decision per channel, outside the receive-order queue. */
export class DecisionBuffer {
  buffers = new Map();
  tasks = new Set();

  constructor({
    chatFlow,
    conversationSession,
    contextBuilder,
    decider,
    settings,
    generationRepository,
    conversationPolicy,
  }) {
    Object.assign(this, {
      chatFlow,
      conversationSession,
      contextBuilder,
      decider,
      settings,
      generationRepository,
      conversationPolicy,
    });
  }

  add(request, scope) {
    scope.observe(request);
    const key = this.conversationSession.key(request.channelPort);
    let entry = this.buffers.get(key);
    if (!entry) {
      entry = {
        revision: 0,
        ids: new Set(),
        metadata: new Map(),
        throughObservationId: 0,
        omitted: 0,
      };
      this.buffers.set(key, entry);
    }
    entry.request = request;
    entry.revision += 1;
    entry.lastAt = performance.now();
    entry.firstAt ??= entry.lastAt;
    entry.dirty = true;
    entry.rechecks = 0;
    clearTimeout(entry.timer);
    for (const id of request.changedMessageIds ?? []) {
      entry.ids.delete(id);
      entry.ids.add(id);
    }
    if (request.message) {
      const { platformMessageId, mentionedUserIds, replyToMessageId } =
        request.message;
      entry.metadata.delete(platformMessageId);
      entry.metadata.set(platformMessageId, {
        mentionedUserIds,
        replyToMessageId,
      });
    }
    while (entry.ids.size > this.settings.maxContextMessages) {
      entry.ids.delete(entry.ids.values().next().value);
      entry.omitted += 1;
    }
    while (entry.metadata.size > this.settings.maxContextMessages)
      entry.metadata.delete(entry.metadata.keys().next().value);
    this.schedule(key, entry);
  }

  schedule(key, entry, delay) {
    if (entry.running || !entry.dirty || this.buffers.get(key) !== entry)
      return;
    clearTimeout(entry.timer);
    const now = performance.now();
    delay ??= Math.max(
      0,
      Math.min(
        entry.lastAt + this.settings.debounceMs,
        (entry.firstAt ?? now) + this.settings.maxWaitMs,
      ) - now,
    );
    entry.timer = setTimeout(() => {
      entry.timer = null;
      const task = this.run(key, entry);
      this.tasks.add(task);
      void task.finally(() => this.tasks.delete(task));
    }, delay);
  }

  async run(key, entry) {
    if (entry.running || this.buffers.get(key) !== entry) return;
    entry.running = true;
    entry.controller = new AbortController();
    const session = this.conversationSession;
    let revision = entry.revision;
    let generation, result, failure;
    let application = { applied: false, reason: "cancelled" };
    const startedAt = performance.now();
    try {
      const snapshot = await session.run(key, async (scope) => {
        if (!(await this.#enabled(key, entry, scope))) return null;
        revision = entry.revision;
        entry.firstAt = null;
        return {
          revision,
          assistant: session.decisionState(key),
          batch: {
            ids: new Set(entry.ids),
            metadata: new Map(entry.metadata),
            throughObservationId: entry.throughObservationId,
            rechecks: entry.rechecks,
            lastAt: entry.lastAt,
            omitted: entry.omitted,
          },
          request: entry.request,
        };
      });
      if (!snapshot) return;
      const context = await this.contextBuilder.build(
        snapshot.request,
        snapshot.batch,
        snapshot.assistant,
        entry.controller.signal,
      );
      entry.controller.signal.throwIfAborted();
      generation = await this.generationRepository.create({
        channelId: snapshot.request.internalChannelId,
        type: "DECISION",
        prompt: this.decider.settings.prompt,
        status: "PROCESSING",
        input: JSON.stringify({
          state: context.state,
          throughObservationId: context.throughObservationId,
        }),
      });
      result = await this.decider.evaluate(
        context.state,
        entry.controller.signal,
        (apiRequest) =>
          this.generationRepository.updateDetails(generation.id, {
            apiRequest,
          }),
      );
      application.reason = "apply_failed";
      const { next, outcome } = await session.run(key, (scope) =>
        this.#apply(
          scope,
          key,
          entry,
          snapshot,
          context.throughObservationId,
          result,
        ),
      );
      application = outcome;
      if (next)
        void this.chatFlow
          .execute(next)
          .catch((error) => this.logFailure(error, entry));
    } catch (error) {
      failure = { name: error.name, statusCode: error.statusCode };
      if (!result)
        application.reason = entry.controller.signal.aborted
          ? (entry.cancelReason ?? "cancelled")
          : error.name === "TimeoutError"
            ? "timeout"
            : "failed";
      if (!entry.controller.signal.aborted) {
        this.logFailure(error, entry);
        // Preserve active generation; retry only when newer input has arrived.
        if (entry.revision === revision) entry.dirty = false;
      }
    } finally {
      if (generation)
        await this.#recordOutcome({
          entry,
          generation,
          result,
          failure,
          application,
          startedAt,
        });
      entry.running = false;
      this.schedule(
        key,
        entry,
        entry.revision === revision ? application.recheckDelayMs : undefined,
      );
    }
  }

  /** Revalidate after the policy read, then apply exactly one decision in the channel queue. */
  async #apply(scope, key, entry, snapshot, throughObservationId, result) {
    const skipped = (reason) => ({ outcome: { applied: false, reason } });
    if (!(await this.#enabled(key, entry, scope)))
      return skipped(entry.cancelReason ?? "cancelled");
    const { revision, assistant, request } = snapshot;
    if (
      entry.revision !== revision ||
      !this.conversationSession.matches(key, assistant)
    ) {
      entry.firstAt ??= performance.now();
      logger.debug(
        { event: "decision.stale", channelId: request.internalChannelId },
        "Stale decision discarded",
      );
      return skipped(
        entry.revision !== revision ? "new_input" : "assistant_changed",
      );
    }

    const { action } = result;
    const outcome = { applied: true, reason: null };
    entry.dirty = false;
    if (action === "wait" || action === "stop") await scope.interrupt();
    const next =
      action === "respond" || action === "restart"
        ? await scope.replace(request)
        : null;
    if (this.buffers.get(key) !== entry || entry.controller.signal.aborted)
      return skipped(entry.cancelReason ?? "cancelled");

    if (action === "wait") {
      const { recheckMs, maxRecheckMs, recheckMultiplier } = this.settings;
      const delay = Math.min(
        maxRecheckMs,
        Math.ceil(recheckMs * recheckMultiplier ** entry.rechecks),
      );
      outcome.recheckDelayMs =
        entry.rechecks === 0
          ? firstRecheckDelay(delay, result.probabilities)
          : delay;
      entry.rechecks++;
      entry.dirty = true;
    } else {
      // The decision cursor never acknowledges CHAT inputs.
      entry.throughObservationId = throughObservationId;
      entry.ids.clear();
      entry.omitted = 0;
      if (next) outcome.turnId = next.turnId;
    }
    return { next, outcome };
  }

  async #recordOutcome({
    entry,
    generation,
    result,
    failure,
    application,
    startedAt,
  }) {
    try {
      await this.generationRepository.updateDetailsAndStatusIfCurrent(
        generation.id,
        ["PROCESSING", "CANCELLED"],
        result
          ? "COMPLETED"
          : entry.controller.signal.aborted
            ? "CANCELLED"
            : "FAILED",
        {
          output: result
            ? JSON.stringify({
                action: result.action,
                probabilities: result.probabilities,
              })
            : undefined,
          apiResponse: result?.apiResponse,
          metadata: {
            provider: this.decider.settings.provider,
            model: this.decider.settings.model,
            usage: result?.usage,
            durationMs: result?.durationMs ?? performance.now() - startedAt,
            application,
            error: failure,
            timings: { completedAt: new Date().toISOString() },
          },
        },
      );
    } catch (error) {
      logger.warn(
        {
          event: "decision.persistence.failed",
          generationId: generation.id,
          channelId: entry.request.internalChannelId,
          errorType: error.name,
        },
        "Failed to persist decision outcome",
      );
    }
  }

  async #enabled(key, entry, scope) {
    if (this.buffers.get(key) !== entry || entry.controller.signal.aborted)
      return false;
    if (
      this.conversationPolicy &&
      !(await this.conversationPolicy.isEnabled(entry.request.channelPort))
    ) {
      this.clear(entry.request.channelPort, "channel_disabled");
      await scope.close();
      return false;
    }
    return this.buffers.get(key) === entry && !entry.controller.signal.aborted;
  }

  logFailure(error, entry) {
    logger.warn(
      {
        event: "decision.failed",
        channelId: entry.request.internalChannelId,
        errorType: error.name,
        statusCode: error.statusCode,
      },
      "Decision failed; awaiting new input",
    );
  }

  waiting() {
    const pending = [];
    for (const [key, entry] of this.buffers) {
      if (!entry.dirty && !entry.running) continue;
      const { platform, platformChannelId } = entry.request.channelPort;
      pending.push({
        platform,
        platformChannelId,
        waitingId: `decision:${key}:${entry.revision}`,
      });
    }
    return pending;
  }

  has(channel) {
    const entry = this.buffers.get(this.conversationSession.key(channel));
    return !!entry && (entry.dirty || entry.running);
  }

  clear(channel, reason = "cancelled") {
    const key = this.conversationSession.key(channel);
    const entry = this.buffers.get(key);
    if (!entry) return false;
    entry.cancelReason = reason;
    clearTimeout(entry.timer);
    entry.controller?.abort();
    this.buffers.delete(key);
    return true;
  }

  clearAll() {
    for (const entry of this.buffers.values())
      this.clear(entry.request.channelPort);
  }
}
