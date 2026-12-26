import { prisma } from "../database/client.js";
import { getRequiredCharacterId } from "../character/config.js";

/**
 * Repository for Generation database operations.
 * Handles AI generation tracking and status management.
 */
export class GenerationRepository {
  /**
   * @param {import('../config/ConfigManager.js').default} [configManager]
   */
  constructor(configManager) {
    this.characterId = getRequiredCharacterId(configManager);
  }

  /**
   * Create a new generation record.
   * @param {Object} generationData - Generation data
   * @returns {Promise<Object>} The created generation record
   */
  async create(generationData) {
    const {
      channelId,
      type = "CHAT",
      prompt,
      input,
      status = "PENDING",
      characterId = this.characterId,
    } = generationData;

    if (characterId !== this.characterId)
      throw new Error("Generation ownership conflict.");
    return await prisma.generation.create({
      data: {
        channelId,
        type,
        prompt,
        input,
        status,
        characterId,
      },
    });
  }

  /**
   * Freeze consumed input without changing the output ownership of any message.
   *
   * @param {number} generationId
   * @param {{inputMessages: string[], messageIds: number[]}} input
   * @returns {Promise<boolean>} False when the generation was cancelled first.
   */
  async recordInputWithMessages(
    generationId,
    { inputMessages, messageIds, observationSnapshot },
  ) {
    const input = JSON.stringify({
      messages: inputMessages.map((content, index) => ({
        id: messageIds[index] ?? null,
        content,
      })),
      observationSnapshot,
    });

    return await prisma.$transaction(async (tx) => {
      const generation = await tx.generation.updateMany({
        where: {
          id: generationId,
          characterId: this.characterId,
          status: "PROCESSING",
        },
        data: { input },
      });

      if (generation.count !== 1) {
        return false;
      }

      const ids = [...new Set(messageIds.filter((id) => id !== null))];
      if (ids.length === 0) return true;

      const count = await tx.message.count({
        where: { id: { in: ids } },
      });

      if (count !== ids.length) {
        throw new Error(
          `Cannot record input for generation ${generationId} because one or more messages are missing.`,
        );
      }

      return true;
    });
  }

  async completeChat(generationId, sentAt) {
    return await prisma.$transaction(async (tx) => {
      const generation = await tx.generation.findUnique({
        where: { id: generationId, characterId: this.characterId },
      });
      if (generation?.status !== "GENERATED") return false;
      const metadata = JSON.parse(generation.metadata ?? "{}") ?? {};
      const result = await tx.generation.updateMany({
        where: {
          id: generationId,
          characterId: this.characterId,
          status: "GENERATED",
        },
        data: {
          status: "COMPLETED",
          sentAt,
          metadata: JSON.stringify({
            ...metadata,
            timings: {
              ...metadata.timings,
              completedAt: new Date().toISOString(),
            },
          }),
        },
      });
      if (result.count !== 1) return false;
      const snapshot = generation.input
        ? JSON.parse(generation.input).observationSnapshot
        : null;
      if (snapshot) {
        const { characterId, channelId } = generation;
        await tx.conversationState.upsert({
          where: { characterId_channelId: { characterId, channelId } },
          create: {
            characterId,
            channelId,
            handledThroughObservationId: snapshot.throughInclusive,
          },
          update: {},
        });
        await tx.conversationState.updateMany({
          where: {
            characterId,
            channelId,
            handledThroughObservationId: { lt: snapshot.throughInclusive },
          },
          data: { handledThroughObservationId: snapshot.throughInclusive },
        });
      }
      return true;
    });
  }

  async discard(generationId) {
    await prisma.generation.update({
      where: { id: generationId, characterId: this.characterId },
      data: { discardedAt: new Date() },
    });
  }

  /**
   * Update generation status.
   * @param {string} generationId - Generation ID
   * @param {string} status - New status
   * @returns {Promise<Object>}
   */
  async updateStatus(generationId, status) {
    return await prisma.generation.update({
      where: { id: generationId, characterId: this.characterId },
      data: { status },
    });
  }

  /**
   * Update a generation status only when it is still in an expected state.
   * @param {string} generationId
   * @param {string|string[]} expectedStatuses
   * @param {string} status
   * @returns {Promise<boolean>}
   */
  async updateStatusIfCurrent(generationId, expectedStatuses, status) {
    const statuses = Array.isArray(expectedStatuses)
      ? expectedStatuses
      : [expectedStatuses];
    const result = await prisma.generation.updateMany({
      where: {
        id: generationId,
        characterId: this.characterId,
        status: { in: statuses },
      },
      data: { status },
    });

    return result.count === 1;
  }

  /**
   * Cancel interrupted work without replaying output or acknowledging its input.
   * Caller MUST hold exclusive startup ownership for this DB and character.
   * Batches bound transaction size; committed batches remain safe on retry.
   */
  async recoverInterrupted({ recoveredAt = new Date() } = {}) {
    const statuses = ["PENDING", "PROCESSING", "GENERATED"];
    const counts = {
      cancelled: 0,
      byStatus: Object.fromEntries(statuses.map((status) => [status, 0])),
      byType: {},
    };
    let afterId = 0;
    while (true) {
      const batch = await prisma.$transaction(async (tx) => {
        const records = await tx.generation.findMany({
          where: {
            characterId: this.characterId,
            id: { gt: afterId },
            status: { in: statuses },
          },
          orderBy: { id: "asc" },
          take: 100,
          select: { id: true, status: true, type: true, metadata: true },
        });
        for (const record of records) {
          let metadata;
          try {
            metadata = JSON.parse(record.metadata ?? "{}");
          } catch {}
          if (
            !metadata ||
            typeof metadata !== "object" ||
            Array.isArray(metadata)
          )
            metadata = { recoveryOriginalMetadata: record.metadata };
          const result = await tx.generation.updateMany({
            where: {
              id: record.id,
              characterId: this.characterId,
              status: record.status,
            },
            data: {
              status: "CANCELLED",
              metadata: JSON.stringify({
                ...metadata,
                recovery: {
                  version: 1,
                  reason: "startup_interrupted",
                  previousStatus: record.status,
                  recoveredAt: recoveredAt.toISOString(),
                  policy: "cancel_without_replay",
                },
              }),
            },
          });
          if (result.count !== 1)
            throw new Error("Generation changed during startup recovery.");
        }
        return records;
      });
      if (!batch.length) return counts;
      for (const record of batch) {
        counts.cancelled++;
        counts.byStatus[record.status]++;
        counts.byType[record.type] = (counts.byType[record.type] ?? 0) + 1;
      }
      afterId = batch.at(-1).id;
    }
  }

  /**
   * Cancel all processing/generated generations for a channel.
   * @param {string} channelId - Channel ID
   * @param {string} [type="CHAT"] - Generation type to cancel
   * @returns {Promise<number>} Number of cancelled generations
   */
  async cancelProcessing(channelId, type = "CHAT") {
    const result = await prisma.generation.updateMany({
      where: {
        channelId,
        characterId: this.characterId,
        type,
        status: { in: ["PENDING", "PROCESSING", "GENERATED"] },
      },
      data: {
        status: "CANCELLED",
      },
    });
    return result.count;
  }

  /** Cancel every generation that can still produce an external side effect. */
  async cancelInProgress() {
    const result = await prisma.generation.updateMany({
      where: {
        characterId: this.characterId,
        status: { in: ["PENDING", "PROCESSING", "GENERATED"] },
      },
      data: { status: "CANCELLED" },
    });
    return result.count;
  }

  async cancelPlatform(platform) {
    return await prisma.generation.updateMany({
      where: {
        characterId: this.characterId,
        channel: { platform },
        status: { in: ["PENDING", "PROCESSING", "GENERATED"] },
      },
      data: { status: "CANCELLED" },
    });
  }

  /**
   * Find a generation by ID.
   * @param {string} generationId - Generation ID
   * @returns {Promise<Object|null>}
   */
  async findById(generationId) {
    return await prisma.generation.findUnique({
      where: { id: generationId, characterId: this.characterId },
    });
  }

  /**
   * Find the latest completed image generation by its output filename.
   * @param {string} filename - Generated image filename, e.g. "21dc101b.png"
   * @returns {Promise<Object|null>}
   */
  async findCompletedImageByOutput(filename) {
    return await prisma.generation.findFirst({
      where: {
        characterId: this.characterId,
        type: "IMAGE",
        status: "COMPLETED",
        output: filename,
      },
      orderBy: { createdAt: "desc" },
    });
  }

  /**
   * Update generation with API details and parsed response.
   * @param {string} generationId - Generation ID
   * @param {Object} details - Generation details
   * @param {Object} [details.apiRequest] - API request data
   * @param {Object} [details.apiResponse] - API response data
   * @param {string} [details.input] - Input (prompt or JSON msg IDs)
   * @param {string} [details.output] - Output (file path or JSON msg array)
   * @param {Object} [details.metadata] - Optional domain-specific metadata
   * @returns {Promise<Object>}
   */
  async updateDetails(generationId, details) {
    return await prisma.generation.update({
      where: { id: generationId, characterId: this.characterId },
      data: prepareDetails(details),
    });
  }

  /**
   * Save generation details and advance its status only if it has not changed.
   * @param {string} generationId
   * @param {string|string[]} expectedStatuses
   * @param {string} status
   * @param {Object} details
   * @returns {Promise<boolean>}
   */
  async updateDetailsAndStatusIfCurrent(
    generationId,
    expectedStatuses,
    status,
    details,
  ) {
    const statuses = Array.isArray(expectedStatuses)
      ? expectedStatuses
      : [expectedStatuses];
    const result = await prisma.generation.updateMany({
      where: {
        id: generationId,
        characterId: this.characterId,
        status: { in: statuses },
      },
      data: {
        ...prepareDetails(details),
        status,
      },
    });

    return result.count === 1;
  }
}

function prepareDetails(details) {
  const { apiRequest, apiResponse, input, output, metadata } = details;

  return {
    apiRequest: apiRequest ? JSON.stringify(apiRequest) : undefined,
    apiResponse: apiResponse ? JSON.stringify(apiResponse) : undefined,
    input,
    output,
    metadata: metadata ? JSON.stringify(metadata) : undefined,
  };
}
