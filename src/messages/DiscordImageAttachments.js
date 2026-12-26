export const MAX_IMAGES_PER_MESSAGE = 4;

/** References only: immutable observations and generation inputs never contain bytes. */
export function discordImageAttachments(message) {
  if (message.platform !== "discord" || !message.attachmentsJson) {
    return { images: [], notice: "" };
  }
  let attachments;
  try {
    attachments = JSON.parse(message.attachmentsJson);
    if (!Array.isArray(attachments)) throw new Error("Invalid attachments");
  } catch {
    return { images: [], notice: "[첨부파일 정보를 읽을 수 없음]" };
  }
  const incoming = attachments.filter(
    (item) => item?.type !== "generated_image",
  );
  return {
    images: incoming.slice(0, MAX_IMAGES_PER_MESSAGE).map((item) => ({
      url: typeof item?.url === "string" ? item.url : null,
      contentType:
        typeof item?.contentType === "string" ? item.contentType : null,
      ...(typeof item?.size === "number" ? { size: item.size } : {}),
    })),
    notice: incoming.length
      ? `[첨부파일 ${incoming.length}개${incoming.length > MAX_IMAGES_PER_MESSAGE ? `; 처음 ${MAX_IMAGES_PER_MESSAGE}개만 이미지 확인 대상` : ""}]`
      : "",
  };
}
