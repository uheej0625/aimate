import { createLogger, elapsedMs, withLogContext } from "../core/logger.js";

const logger = createLogger("ConversationBuffer");

/**
 * Manages message buffering and debouncing.
 * Triggers processing after a period of inactivity.
 */
export class ConversationBuffer {
  /**
   * @param {import('../chat/ChatFlow.js').ChatFlow} chatFlow
   * @param {import('../config/ConfigManager.js').default} configManager
   */
  constructor(chatFlow, configManager, conversationSession) {
    this.chatFlow = chatFlow;
    this.conversationSession = conversationSession;
    this.buffers = new Map();
    this.timeoutMs = configManager.get("conversation.bufferTimeout") ?? 5000;
  }

  async add(input, scope) {
    const request = await scope.replace(input, input.receivedAt);
    if (!request) return;
    try {
      this.schedule(request);
    } catch (error) {
      this.conversationSession.settle(
        this.conversationSession.key(input.channelPort),
        request.turnId,
      );
      throw error;
    }
  }

  waiting() {
    return Array.from(
      this.buffers.values(),
      ({ platform, platformChannelId, turnId }) => ({
        platform,
        platformChannelId,
        waitingId: turnId,
      }),
    );
  }

  schedule(request) {
    const key = this.conversationSession.key(request.channelPort);
    const fields = {
      platform: request.channelPort.platform,
      platformChannelId: request.channelPort.platformChannelId,
      channelId: request.internalChannelId,
      turnId: request.turnId,
    };
    const scheduledAt = performance.now();
    logger.debug(
      {
        ...fields,
        event: "buffer.scheduled",
        replaced: this.buffers.has(key),
        timeoutMs: this.timeoutMs,
      },
      "Conversation buffer scheduled",
    );

    // Clear existing timer if any (user is still typing)
    if (this.buffers.has(key)) {
      clearTimeout(this.buffers.get(key).timer);
    }

    // Set new timer
    const timer = setTimeout(() => {
      this.buffers.delete(key);
      logger.debug(
        {
          ...fields,
          event: "buffer.fired",
          durationMs: elapsedMs(scheduledAt),
        },
        "Conversation buffer fired",
      );
      withLogContext(fields, () => this.chatFlow.execute(request)).catch(
        (error) => {
          logger.error(
            {
              err: error,
              ...fields,
              event: "buffer.execution.failed",
            },
            "ChatFlow error",
          );
        },
      );
    }, this.timeoutMs);

    this.buffers.set(key, { timer, ...fields });
  }

  /**
   * @param {import('../application/contracts.js').ChannelPort} channel
   * @returns {boolean}
   */
  has(channel) {
    return this.buffers.has(this.conversationSession.key(channel));
  }

  /**
   * Clear buffer for a channel immediately (e.g. on manual trigger or command)
   * @param {import('../application/contracts.js').ChannelPort} channel
   */
  clear(channel) {
    const key = this.conversationSession.key(channel);

    if (this.buffers.has(key)) {
      const { timer, turnId } = this.buffers.get(key);
      clearTimeout(timer);
      this.buffers.delete(key);
      this.conversationSession.settle(key, turnId);
      logger.debug(
        {
          event: "buffer.cleared",
          platform: channel.platform,
          platformChannelId: channel.platformChannelId,
          turnId,
        },
        "Conversation buffer cleared",
      );
      return true;
    }

    return false;
  }

  /**
   * Clear all buffers. (graceful shutdown 시 호출)
   */
  clearAll() {
    const count = this.buffers.size;
    for (const [key, { timer, turnId }] of this.buffers) {
      clearTimeout(timer);
      this.conversationSession.settle(key, turnId);
    }
    this.buffers.clear();
    logger.debug(
      { event: "buffer.cleared_all", count },
      "Conversation buffers cleared",
    );
  }
}
