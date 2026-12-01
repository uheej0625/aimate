import { MAX_IMAGES_PER_MESSAGE } from "../messages/DiscordImageAttachments.js";

export const IMAGE_INPUT_LIMITS = Object.freeze({
  maxImages: 12,
  maxImageBytes: 5 * 1024 * 1024,
  maxTotalBytes: 20 * 1024 * 1024,
  timeoutMs: 10_000,
  totalTimeoutMs: 30_000,
});
const IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
const CDN_HOSTS = new Set(["cdn.discordapp.com", "media.discordapp.net"]);
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

export function trustedDiscordAttachmentUrl(value) {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      !CDN_HOSTS.has(url.hostname) ||
      url.port ||
      url.username ||
      url.password ||
      url.hash ||
      !/^\/attachments\/\d+\/\d+\/[^/]+$/.test(url.pathname) ||
      /%2f|%5c/i.test(url.pathname)
    )
      return null;
    return url;
  } catch {
    return null;
  }
}

/** Download only trusted CDN attachments; never give provider SDKs a remote URL. */
export async function loadChatImages(
  context,
  { abortSignal, fetchFn = globalThis.fetch, limits = IMAGE_INPUT_LIMITS } = {},
) {
  abortSignal?.throwIfAborted();
  if (
    !context.some(
      (message) => message.role !== "assistant" && message.imageInputs?.length,
    )
  ) {
    return context;
  }
  const deadline = AbortSignal.timeout(limits.totalTimeoutMs);
  const budget = { bytes: limits.maxTotalBytes, count: limits.maxImages };
  // Request-local deduplication only. Signed URLs and bytes are not cached on disk.
  const cache = new Map();
  const loaded = [...context];
  // Prefer current input over older context when the request budget is exhausted.
  for (let index = context.length - 1; index >= 0; index--) {
    const message = context[index];
    if (message.role === "assistant" || !message.imageInputs?.length) continue;
    const images = [];
    const notices = [];
    for (const [imageIndex, input] of message.imageInputs
      .slice(0, MAX_IMAGES_PER_MESSAGE)
      .entries()) {
      abortSignal?.throwIfAborted();
      let image;
      try {
        if (budget.count-- <= 0 || deadline.aborted) throw new Error("limit");
        const key = JSON.stringify(input);
        if (!cache.has(key)) {
          // Cache failures too, so repeated READ/EDIT/DELETE references do not retry.
          cache.set(
            key,
            await downloadImage(input, {
              fetchFn,
              limits,
              budget,
              abortSignal,
              deadline,
            }).then(
              (value) => ({ value }),
              () => ({ value: null }),
            ),
          );
        }
        abortSignal?.throwIfAborted();
        image = cache.get(key).value;
      } catch (error) {
        abortSignal?.throwIfAborted();
        image = null;
      }
      if (image) images.push(image);
      else
        notices.push(
          `[첨부 이미지 ${imageIndex + 1}: 내용을 확인할 수 없음 (만료·접근 불가·지원 형식/크기/개수 제한). 보이지 않는 내용을 추측하지 말 것.]`,
        );
    }
    loaded[index] = {
      ...message,
      content: [message.content ?? "", ...notices].filter(Boolean).join("\n"),
      images,
    };
  }
  abortSignal?.throwIfAborted();
  return loaded;
}

async function downloadImage(
  input,
  { fetchFn, limits, budget, abortSignal, deadline },
) {
  let url = trustedDiscordAttachmentUrl(input?.url);
  const declaredType = mediaType(input?.contentType);
  if (!url || (declaredType && !IMAGE_TYPES.has(declaredType)))
    throw new Error("source");
  const maxBytes = Math.min(limits.maxImageBytes, budget.bytes);
  if (
    maxBytes <= 0 ||
    (input?.size != null &&
      (!Number.isFinite(input.size) ||
        input.size <= 0 ||
        input.size > maxBytes))
  ) {
    throw new Error("size");
  }
  const signal = AbortSignal.any([
    ...(abortSignal ? [abortSignal] : []),
    deadline,
    AbortSignal.timeout(limits.timeoutMs),
  ]);
  for (let redirects = 0; redirects <= 2; redirects++) {
    signal.throwIfAborted();
    const response = await fetchFn(url.href, {
      redirect: "manual",
      signal,
      credentials: "omit",
      referrerPolicy: "no-referrer",
    });
    if (REDIRECTS.has(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get("location");
      url =
        location && trustedDiscordAttachmentUrl(new URL(location, url).href);
      if (!url) throw new Error("redirect");
      continue;
    }
    const responseType = mediaType(response.headers.get("content-type"));
    const contentLength = response.headers.get("content-length");
    if (
      !response.ok ||
      !IMAGE_TYPES.has(responseType) ||
      (response.url && !trustedDiscordAttachmentUrl(response.url)) ||
      (contentLength !== null &&
        (!/^\d+$/.test(contentLength) || Number(contentLength) > maxBytes))
    ) {
      await response.body?.cancel();
      throw new Error("response");
    }
    if (!response.body) throw new Error("empty");
    const reader = response.body.getReader();
    const chunks = [];
    let byteLength = 0;
    let complete = false;
    try {
      while (true) {
        signal.throwIfAborted();
        const { done, value } = await reader.read();
        if (done) {
          complete = true;
          break;
        }
        byteLength += value.byteLength;
        budget.bytes -= value.byteLength;
        if (byteLength > maxBytes) throw new Error("size");
        chunks.push(value);
      }
    } finally {
      if (!complete) await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    signal.throwIfAborted();
    const data = Buffer.concat(chunks, byteLength);
    const detectedType = detectImageType(data);
    if (
      !detectedType ||
      detectedType !== responseType ||
      (declaredType && declaredType !== detectedType)
    ) {
      throw new Error("type");
    }
    return { data, mediaType: detectedType };
  }
  throw new Error("redirects");
}

function mediaType(value) {
  return typeof value === "string"
    ? value.split(";", 1)[0].trim().toLowerCase()
    : "";
}

function detectImageType(data) {
  if (
    data.length >= 8 &&
    data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  )
    return "image/png";
  if (data.length >= 3 && data[0] === 255 && data[1] === 216 && data[2] === 255)
    return "image/jpeg";
  if (
    data.length >= 6 &&
    ["GIF87a", "GIF89a"].includes(data.toString("ascii", 0, 6))
  )
    return "image/gif";
  if (
    data.length >= 12 &&
    data.toString("ascii", 0, 4) === "RIFF" &&
    data.toString("ascii", 8, 12) === "WEBP"
  )
    return "image/webp";
  return null;
}
