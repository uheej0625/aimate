import test from "node:test";
import assert from "node:assert/strict";
import { HistoryMessageFormatter } from "../../src/chat/context/HistoryMessageFormatter.js";
import { HistoryService } from "../../src/chat/context/HistoryService.js";

const formatter = new HistoryMessageFormatter();
const attachment = {
  url: "https://cdn.discordapp.com/attachments/1/2/image.png",
  contentType: "image/png",
};

test("image reference extraction is Discord-only, bounded and tolerates malformed attachment metadata", () => {
  for (const attachmentsJson of ["{", "null", '"text"', "{}"]) {
    const row = formatter.formatMessage({
      platform: "discord",
      content: "본문",
      attachmentsJson,
    });
    assert.match(row.content, /본문\n.*정보를 읽을 수 없음/);
    assert.equal(row.imageInputs, undefined);
  }
  for (const entry of [null, 123, "bad", {}]) {
    const row = formatter.formatMessage({
      platform: "discord",
      content: "",
      attachmentsJson: JSON.stringify([entry]),
    });
    assert.equal(row.imageInputs[0].url, null);
    assert.match(row.content, /첨부파일 1개/);
  }
  const row = formatter.formatMessage({
    platform: "discord",
    content: "",
    attachmentsJson: JSON.stringify(Array(10).fill(attachment)),
  });
  assert.equal(row.imageInputs.length, 4);
  assert.match(row.content, /10개; 처음 4개/);
  const cli = formatter.formatMessage({
    platform: "cli",
    content: "same",
    attachmentsJson: JSON.stringify([attachment]),
  });
  assert.equal(cli.content, "same");
  assert.equal(cli.imageInputs, undefined);
  assert.equal(
    formatter.renderContentForAI({
      platform: "discord",
      content: "plain\ntext",
      attachmentsJson: null,
    }),
    "plain\ntext",
  );
});

test("generated image references and prompt lookup remain text-only", () => {
  const generated = {
    type: "generated_image",
    imageId: "a1b2c3d4",
    generationId: 12,
    filename: "a1b2c3d4.png",
    prompt: "old prompt",
  };
  const row = formatter.formatMessage(
    {
      platform: "discord",
      content: "만들었어",
      attachmentsJson: JSON.stringify([generated]),
    },
    new Map([[12, "original prompt"]]),
  );
  assert.equal(
    row.content,
    "만들었어\nAttached generated images:\n- [IMAGE:a1b2c3d4] (a1b2c3d4.png). Prompt: original prompt",
  );
  assert.equal(row.imageInputs, undefined);
  assert.deepEqual(
    formatter.extractGeneratedImageGenerationIds([
      { attachmentsJson: JSON.stringify([generated, attachment]) },
    ]),
    [12],
  );
});

test("image removal is an edit observation while the earlier read retains its image", async () => {
  const observations = [
    {
      id: 1,
      kind: "READ",
      snapshotContent: "",
      snapshotAttachmentsJson: JSON.stringify([attachment]),
    },
    {
      id: 2,
      kind: "EDIT",
      snapshotContent: "이미지 삭제",
      snapshotAttachmentsJson: null,
      previousContent: "",
    },
  ].map((observation) => ({
    ...observation,
    platform: "discord",
    source: "LIVE",
    authorPlatformId: "human",
    messageId: 1,
  }));
  const history = new HistoryService(
    { snapshot: async () => ({ observations, fromExclusive: 0 }) },
    { findGenerationInputsByIds: async () => new Map() },
  );
  const result = await history.fetchHistoryData("channel", "bot");
  assert.equal(result.pendingMessages[0].imageInputs[0].url, attachment.url);
  assert.equal(result.pendingMessages[1].imageInputs, undefined);
  assert.match(result.pendingMessages[1].content, /수정 목격/);
  assert.deepEqual(result.observationSnapshot.observations, observations);
});
