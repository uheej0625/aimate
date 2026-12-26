import { HistoryMessageFormatter } from "./HistoryMessageFormatter.js";

/** Builds model context from immutable experiences, not the latest message rows. */
export class HistoryService {
  constructor(
    observationRepository,
    messageRepository,
    historyMessageFormatter = new HistoryMessageFormatter(),
  ) {
    this.observationRepository = observationRepository;
    this.messageRepository = messageRepository;
    this.historyMessageFormatter = historyMessageFormatter;
  }

  async fetchHistoryData(channelId, botId, rerollGenerationId = null) {
    const snapshot = await this.observationRepository.snapshot(
      channelId,
      rerollGenerationId,
      botId,
    );
    const livePending = snapshot.observations.filter(
      (observation) =>
        observation.id > snapshot.fromExclusive &&
        this.isInput(observation, botId),
    );
    const replayObservations = snapshot.replay?.observations ?? [];
    const replayIds = new Set(
      replayObservations.map((observation) => observation.id),
    );
    const observations = [
      ...replayObservations,
      ...snapshot.observations.filter(
        (observation) => !replayIds.has(observation.id),
      ),
    ];
    observations.sort((a, b) => a.id - b.id);
    const pendingIds = new Set(
      livePending.map((observation) => observation.id),
    );
    for (const id of snapshot.replay?.inputObservationIds ?? []) {
      if (replayIds.has(id)) pendingIds.add(id);
    }
    const imageRecords = observations.map((observation) => ({
      attachmentsJson: observation.snapshotAttachmentsJson,
    }));
    const generationIds =
      this.historyMessageFormatter.extractGeneratedImageGenerationIds(
        imageRecords,
      );
    const imagePrompts =
      await this.messageRepository.findGenerationInputsByIds(generationIds);
    const rendered = observations.map((observation) =>
      this.render(observation, imagePrompts, botId),
    );
    // Context placement follows delivery; input handling still follows the cursor.
    const boundary =
      snapshot.lastSentId ??
      observations.findLast(
        (observation) =>
          observation.kind === "SENT" && observation.authorPlatformId === botId,
      )?.id ??
      0;
    const pendingMessages = rendered.filter(
      (observation) => observation.observationId > boundary,
    );
    const historyMessages = rendered.filter(
      (observation) => observation.observationId <= boundary,
    );
    const input = rendered.filter((observation) =>
      pendingIds.has(observation.observationId),
    );
    return {
      historyMessages,
      pendingMessages,
      messageIds: input.map((message) => message.id),
      inputMessages: input.map((message) => message.content),
      observationSnapshot: {
        ...snapshot,
        replay: undefined,
        observations,
        inputObservationIds: [...pendingIds],
      },
    };
  }

  isInput(observation, botId) {
    return (
      observation.source === "LIVE" &&
      (!observation.isBot || !!observation.authorCharacterId) &&
      observation.authorPlatformId !== botId &&
      ["READ", "EDIT", "DELETE"].includes(observation.kind)
    );
  }

  render(observation, imagePrompts, botId) {
    const body = this.historyMessageFormatter.renderContentForAI(
      {
        platform: observation.platform,
        content: observation.snapshotContent,
        attachmentsJson: observation.snapshotAttachmentsJson,
      },
      imagePrompts,
    );
    let content = body;
    if (observation.kind === "EDIT") {
      content =
        "[수정 목격]\n" +
        (observation.previousContent !== null
          ? `이전에 읽은 내용: ${JSON.stringify(observation.previousContent)}\n`
          : "이전에 읽은 내용: 미상\n") +
        `현재 내용: ${JSON.stringify(body)}`;
    } else if (observation.kind === "DELETE") {
      content =
        `[삭제 목격${observation.batchId ? `; 일괄 삭제 ${observation.batchId}` : ""}]\n` +
        (observation.snapshotContent !== null
          ? `이전에 읽은 내용: ${JSON.stringify(body)}`
          : "이전에 읽은 내용: 미상") +
        "\n삭제 실행자와 이유는 알 수 없음.";
    } else if (observation.source === "HISTORY") {
      content = `[현재 과거 내역에서 읽은 메시지${observation.editedAt ? "; 수정됨 표시 있음, 편집 시점은 목격하지 않음" : ""}]\n${body}`;
    } else if (observation.kind === "READ" && observation.editedAt) {
      content = `[수정됨 표시 있음]\n${body}`;
    }
    return {
      id: observation.messageId,
      channelMessageNo: observation.channelMessageNo,
      observationId: observation.id,
      authorId: observation.authorId,
      role:
        observation.source !== "HISTORY" &&
        (observation.kind === "SENT" || observation.kind === "READ") &&
        observation.authorPlatformId === botId
          ? "assistant"
          : "user",
      authorPlatformId: observation.authorPlatformId,
      authorHandle: observation.authorHandle,
      authorDisplayName: observation.authorDisplayName,
      kind: observation.kind,
      source: observation.source,
      content,
      sentAt: observation.sentAt,
      observedAt: observation.observedAt,
      ...this.historyMessageFormatter.imageInputFields({
        platform: observation.platform,
        attachmentsJson: observation.snapshotAttachmentsJson,
      }),
    };
  }
}
