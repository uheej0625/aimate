import { createLogger, elapsedMs, withLogContext } from "../core/logger.js";

const logger = createLogger("MessageHandler");

/** Applies platform events in receive order and schedules observed user changes. */
export class MessageHandler {
  constructor(
    messageService,
    conversationBuffer,
    channelRepository,
    conversationSession,
    conversationPolicy = null,
  ) {
    Object.assign(this, {
      messageService,
      conversationBuffer,
      channelRepository,
      conversationSession,
      conversationPolicy,
    });
  }

  handle(event) {
    if (this.closed) return Promise.resolve({ changed: false });
    return withLogContext(
      {
        platform: event.channel.platform,
        characterId: this.messageService.characterId,
        platformChannelId: event.channel.platformChannelId,
        messageKind: event.kind,
        platformMessageId: event.message?.platformMessageId,
      },
      () => this.handleEvent(event),
    );
  }

  async handleEvent(event) {
    const { channel, botId, kind } = event;
    const session = this.conversationSession;
    const key = session.key(channel);
    const receivedAt = session.now();
    const observedAt = new Date();
    const startedAt = performance.now();
    let channelId;
    let platformMessageId =
      event.message?.platformMessageId ?? event.platformMessageId;
    logger.debug(
      {
        event: "message.received",
        messageCount: event.platformMessageIds?.length ?? 1,
      },
      "Message event received",
    );
    return await session.run(key, async (scope) => {
      if (this.closed || !session.accepts(channel)) return { changed: false };
      logger.debug(
        { event: "message.processing", queueWaitMs: elapsedMs(startedAt) },
        "Message event dequeued",
      );
      try {
        let channelRecord = await this.channelRepository.findByPlatformId(
          channel.platform,
          channel.platformChannelId,
        );
        if (!channelRecord && !this.conversationPolicy) {
          logger.debug(
            { event: "message.skipped", reason: "unregistered_channel" },
            "Message event skipped",
          );
          return { changed: false };
        }
        if (channelRecord?.logEnabled) {
          logger.debug(
            { event: "message.skipped", reason: "log_channel" },
            "Message event skipped",
          );
          return { changed: false };
        }
        const enabled = this.conversationPolicy
          ? await this.conversationPolicy.isEnabled(channel)
          : true;
        if (!enabled && kind === "CREATE") return { changed: false };
        if (!channelRecord && kind !== "CREATE") return { changed: false };
        if (
          !enabled &&
          kind === "UPDATE" &&
          !(await this.messageService.hasStoredMessage(
            channel.platform,
            platformMessageId,
          ))
        ) {
          return { changed: false };
        }
        const observed = enabled && session.isWatching(key, receivedAt);
        channelId = channelRecord?.id;
        return await withLogContext({ channelId }, async () => {
          let changed = false;
          let observedChanged = false;
          let shouldRespond = false;
          let candidateMessage;
          let deletedCount = 0;
          if (kind === "DELETE") {
            const result = await this.messageService.deleteMessages(
              channel.platform,
              event.platformMessageIds,
              channelRecord.id,
              { observed, observedAt },
            );
            deletedCount = result.deletedCount;
            changed = deletedCount > 0;
            observedChanged = result.observedMessages.length > 0;
            shouldRespond =
              observed &&
              result.observedMessages.some(
                (message) =>
                  message.authorId &&
                  (!message.isBot || message.author?.user?.characterId) &&
                  message.author?.platformId !== botId,
              );
          } else if (kind === "CREATE" || kind === "UPDATE") {
            // Lazy platform hydration stays inside the receive-order queue.
            const message = event.message ?? (await event.loadMessage());
            candidateMessage = message;
            platformMessageId = message.platformMessageId;
            if (message.author.platformUserId === botId) {
              logger.debug(
                {
                  event: "message.skipped",
                  reason: "bot_author",
                  platformMessageId: message.platformMessageId,
                },
                "Message event skipped",
              );
              return { changed: false };
            }
            if (kind === "CREATE") {
              const result = await this.messageService.saveMessage(
                message,
                null,
                undefined,
                { observedAt },
              );
              changed = result.changed;
              observedChanged = result.observedChanged;
              channelRecord ??= result.channel;
              shouldRespond =
                observedChanged &&
                (!message.author.isBot || result.authorCharacterId);
            } else {
              const result = await this.messageService.updateMessage(message, {
                observed,
                observedAt,
                storedOnly: !enabled,
              });
              ({ changed, observedChanged } = result);
              shouldRespond =
                observed &&
                observedChanged &&
                (!message.author.isBot || result.authorCharacterId);
            }
          } else {
            throw new Error(`Unsupported message event: ${kind}`);
          }
          if (shouldRespond && !observed && channel.readHistory) {
            await this.messageService.readRecentHistory(channel, {
              before: platformMessageId,
              canRead: async () =>
                !this.conversationPolicy ||
                (await this.conversationPolicy.isEnabled(channel)),
            });
          }
          if (
            shouldRespond &&
            this.conversationPolicy &&
            !(await this.conversationPolicy.isEnabled(channel))
          ) {
            shouldRespond = false;
          }
          if (shouldRespond && session.accepts(channel)) {
            await this.conversationBuffer.add(
              {
                channelPort: channel,
                channelRecord,
                internalChannelId: channelRecord.id,
                botId,
                receivedAt,
                message: candidateMessage,
                changedMessageIds:
                  kind === "DELETE"
                    ? event.platformMessageIds
                    : [platformMessageId],
              },
              scope,
            );
          }
          logger.debug(
            {
              event: "message.processed",
              changed,
              observedChanged,
              deletedCount,
              refreshed: shouldRespond,
              observed,
              reason: shouldRespond
                ? "response_scheduled"
                : !changed
                  ? "unchanged"
                  : !observed
                    ? "outside_observation"
                    : "no_response_required",
              durationMs: elapsedMs(startedAt),
            },
            "Message event processed",
          );
          return {
            changed,
            observedChanged,
            deletedCount,
            refreshed: shouldRespond,
          };
        });
      } catch (error) {
        logger.error(
          {
            event: "message.failed",
            err: error,
            kind,
            channelId,
            platformMessageId,
            durationMs: elapsedMs(startedAt),
          },
          "Message event failed",
        );
        throw error;
      }
    });
  }
}
