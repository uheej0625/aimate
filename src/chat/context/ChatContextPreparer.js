import { getRequiredChatPromptName } from "../promptConfig.js";

/**
 * Builds the model-ready chat context for a channel generation.
 */
export class ChatContextPreparer {
  /**
   * @param {import('./HistoryService.js').HistoryService} historyService
   * @param {import('../../config/ConfigManager.js').default} configManager
   * @param {import('./SequenceBuilder.js').SequenceBuilder} sequenceBuilder
   */
  constructor(historyService, configManager, sequenceBuilder) {
    this.historyService = historyService;
    this.configManager = configManager;
    this.sequenceBuilder = sequenceBuilder;
  }

  /**
   * @param {string} channelId
   * @param {string} botId
   * @param {Object|null} [channelRecord]
   * @returns {Promise<{context: Array, systemInstruction: string, messageIds: Array, inputMessages: Array<string>}>}
   */
  async prepare(
    channelId,
    botId,
    channelRecord = null,
    rerollGenerationId = null,
  ) {
    const referenceDate = new Date();
    const {
      historyMessages = [],
      pendingMessages = [],
      messageIds = [],
      inputMessages = [],
      observationSnapshot,
    } = await this.historyService.fetchHistoryData(
      channelId,
      botId,
      rerollGenerationId,
    );

    const promptName = getRequiredChatPromptName(this.configManager);
    const sequenceDef = await this.sequenceBuilder.loadSequence(promptName);
    const { systemInstruction, context, participantResolver, selectedIds } =
      await this.sequenceBuilder.build(sequenceDef, {
        inputObservationIds: observationSnapshot?.inputObservationIds,
        historyMessages,
        pendingMessages,
        botId,
        channelRecord,
        promptName,
        referenceDate,
      });

    return {
      participantResolver,
      context,
      systemInstruction,
      messageIds,
      inputMessages,
      observationSnapshot: observationSnapshot && {
        ...observationSnapshot,
        // Tools and rerolls must see exactly the observations exposed to this model.
        observations: observationSnapshot.observations.filter((row) =>
          selectedIds.has(row.id),
        ),
      },
    };
  }
}
