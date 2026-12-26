import { prisma } from "../database/client.js";
import { getRequiredCharacterId } from "../character/config.js";

/**
 * Repository for immutable conversation observation records.
 */
export class ObservationRepository {
  constructor(configManager) {
    this.configManager = configManager;
    this.characterId = getRequiredCharacterId(configManager);
  }

  async findLatestForMessage(tx, { characterId, platform, platformMessageId }) {
    return await tx.observation.findFirst({
      where: { characterId, platform, platformMessageId },
      orderBy: { id: "desc" },
    });
  }

  async create(tx, observationData) {
    return await tx.observation.create({ data: observationData });
  }

  async findObservation(tx, identity) {
    return await tx.observation.findUnique({
      where: {
        characterId_platform_platformMessageId_observationKey: identity,
      },
    });
  }

  /** Bounded observations for decisions; never advances the generation cursor. */
  async decisionContext(channelId, botId, limit, replyIds = []) {
    const where = {
      characterId: this.characterId,
      channelId,
      OR: [
        { generationId: null },
        { generation: { discardedAt: null } },
        { generation: { characterId: { not: this.characterId } } },
      ],
    };
    const include = {
      message: { include: { author: { include: { user: true } } } },
    };
    return prisma.$transaction(async (tx) => {
      const recent = await tx.observation.findMany({
        where,
        include,
        orderBy: { id: "desc" },
        take: limit,
      });
      const lastSent = await tx.observation.findFirst({
        where: {
          ...where,
          kind: "SENT",
          message: { author: { platformId: botId } },
        },
        include,
        orderBy: { id: "desc" },
      });
      const references = [];
      for (const platformMessageId of replyIds) {
        const observation = await tx.observation.findFirst({
          where: { ...where, platformMessageId },
          include,
          orderBy: { id: "desc" },
        });
        if (observation) references.push(observation);
      }
      const observations = [
        ...new Map(
          [...recent, ...references, ...(lastSent ? [lastSent] : [])].map(
            (observation) => [observation.id, observation],
          ),
        ).values(),
      ].sort((a, b) => a.id - b.id);
      return {
        observations: observations.map(toSnapshot),
        lastSentId: lastSent?.id ?? null,
      };
    });
  }

  /** Freeze the observed history and pending range in one database transaction. */
  async snapshot(channelId, rerollGenerationId = null, botId) {
    const historyLimit = this.configManager.get("conversation.historyLimit");
    const characterId = this.characterId;
    return await prisma.$transaction(async (tx) => {
      const state = await tx.conversationState.findUnique({
        where: { characterId_channelId: { characterId, channelId } },
      });
      const fromExclusive = state?.handledThroughObservationId ?? 0;
      const visible = {
        OR: [
          { generationId: null },
          { generation: { discardedAt: null } },
          { generation: { characterId: { not: characterId } } },
        ],
      };
      const include = {
        message: { include: { author: { include: { user: true } } } },
      };
      const history = await tx.observation.findMany({
        where: {
          characterId,
          channelId,
          id: { lte: fromExclusive },
          ...visible,
        },
        orderBy: { id: "desc" },
        take: historyLimit ?? undefined,
        include,
      });
      // Never truncate this side: partial delivery can put unhandled input before a SENT.
      const pending = await tx.observation.findMany({
        where: {
          characterId,
          channelId,
          id: { gt: fromExclusive },
          ...visible,
        },
        orderBy: { id: "asc" },
        include,
      });
      const observations = [...history.reverse(), ...pending].map(toSnapshot);
      let replay = null;
      if (rerollGenerationId) {
        const original = await tx.generation.findFirst({
          where: {
            id: rerollGenerationId,
            characterId,
            channelId,
            type: "CHAT",
          },
        });
        if (!original?.input)
          throw new Error("The original generation input is unavailable.");
        replay = JSON.parse(original.input).observationSnapshot;
        if (!replay)
          throw new Error(
            "The original generation has no observation snapshot.",
          );
        const discarded = await tx.generation.findMany({
          where: {
            id: {
              in: replay.observations
                .map((observation) => observation.generationId)
                .filter((id) => id !== null),
            },
            discardedAt: { not: null },
            characterId,
          },
          select: { id: true },
        });
        const discardedIds = new Set(
          discarded.map((generation) => generation.id),
        );
        replay.observations = replay.observations.filter(
          (observation) => !discardedIds.has(observation.generationId),
        );
      }
      // Older replay inputs can straddle a SENT outside the selected history.
      const boundary =
        replay && historyLimit && botId
          ? await tx.observation.findFirst({
              where: {
                characterId,
                channelId,
                ...visible,
                kind: "SENT",
                message: { author: { platformId: botId } },
              },
              orderBy: { id: "desc" },
              select: { id: true },
            })
          : null;
      return {
        lastSentId: boundary?.id,
        fromExclusive,
        throughInclusive: pending.at(-1)?.id ?? fromExclusive,
        observations,
        replay,
        rerollGenerationId,
      };
    });
  }
}

function toSnapshot({ message, ...observation }) {
  return {
    ...observation,
    channelMessageNo: message?.channelMessageNo ?? null,
    sentAt: message?.sentAt ?? null,
    authorId: message?.authorId ?? null,
    authorPlatformId: message?.author?.platformId ?? null,
    authorHandle: message?.author?.handle ?? null,
    authorDisplayName: message?.author?.displayName ?? null,
    isBot: message?.isBot ?? false,
    authorCharacterId: message?.author?.user?.characterId ?? null,
  };
}
