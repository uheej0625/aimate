import test from "node:test";
import assert from "node:assert/strict";
import {
  IMAGE_INPUT_LIMITS,
  loadChatImages,
  trustedDiscordAttachmentUrl,
} from "../../src/ai/DiscordImageLoader.js";

const url =
  "https://cdn.discordapp.com/attachments/123/456/photo.png?ex=abc&hm=def";
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8V8AAAAASUVORK5CYII=",
  "base64",
);
const input = (extra = {}) => ({ url, contentType: "image/png", ...extra });
const message = (extra = {}) => ({
  role: "user",
  content: "사진을 봐줘",
  imageInputs: [input()],
  ...extra,
});
const imageResponse = (bytes = png, headers = {}) =>
  new Response(bytes, {
    headers: { "content-type": "image/png", ...headers },
  });

test("only exact HTTPS Discord attachment CDN sources are trusted", () => {
  assert.equal(trustedDiscordAttachmentUrl(url).href, url);
  assert.ok(
    trustedDiscordAttachmentUrl(
      "https://media.discordapp.net/attachments/1/2/a.webp",
    ),
  );
  for (const candidate of [
    null,
    "file:///etc/passwd",
    "data:image/png;base64,AA==",
    "http://cdn.discordapp.com/attachments/1/2/a.png",
    "https://127.0.0.1/attachments/1/2/a.png",
    "https://cdn.discordapp.com.evil.test/attachments/1/2/a.png",
    "https://cdn.discordapp.com@127.0.0.1/attachments/1/2/a.png",
    "https://user:pass@cdn.discordapp.com/attachments/1/2/a.png",
    "https://cdn.discordapp.com:8443/attachments/1/2/a.png",
    "https://cdn.discordapp.com/other/a.png",
    "https://cdn.discordapp.com/attachments/1/2/a.png#fragment",
    "https://cdn.discordapp.com/attachments/1/2/a%2f..%2fa.png",
  ])
    assert.equal(
      trustedDiscordAttachmentUrl(candidate),
      null,
      String(candidate),
    );
});

test("text-only and assistant messages preserve content without downloads", async () => {
  const context = [
    { role: "user", content: "hello" },
    message({ role: "assistant" }),
  ];
  assert.equal(
    await loadChatImages(context, {
      fetchFn: () => assert.fail("unexpected fetch"),
    }),
    context,
  );
});

test("attachment-only and text plus image load bytes without changing prompt text", async () => {
  for (const content of ["", "[12:34] #7 사진 <@123>\n원문"]) {
    const original = message({ content });
    const [loaded] = await loadChatImages([original], {
      fetchFn: async (_url, options) => {
        assert.equal(options.redirect, "manual");
        assert.equal(options.credentials, "omit");
        assert.ok(options.signal instanceof AbortSignal);
        return imageResponse();
      },
    });
    assert.equal(loaded.content, content);
    assert.deepEqual(loaded.images, [{ data: png, mediaType: "image/png" }]);
    assert.equal(original.images, undefined);
  }
});

test("supported raster types use verified MIME, including unknown attachment MIME", async () => {
  for (const [bytes, type] of [
    [png, "image/png"],
    [Buffer.from([255, 216, 255, 1]), "image/jpeg"],
    [Buffer.from("GIF89a123"), "image/gif"],
    [Buffer.from("RIFF1234WEBP"), "image/webp"],
  ]) {
    const [loaded] = await loadChatImages(
      [message({ imageInputs: [input({ contentType: null })] })],
      {
        fetchFn: async () =>
          imageResponse(bytes, {
            "content-type": `${type}; ignored=parameter`,
          }),
      },
    );
    assert.equal(loaded.images[0].mediaType, type);
  }
});

test("untrusted sources, unsupported declared types and known oversize never fetch", async () => {
  for (const attachment of [
    null,
    input({ url: "https://localhost/secret" }),
    input({ contentType: "image/svg+xml" }),
    input({ contentType: "application/pdf" }),
    input({ size: IMAGE_INPUT_LIMITS.maxImageBytes + 1 }),
    input({ size: -1 }),
  ]) {
    const [loaded] = await loadChatImages(
      [message({ imageInputs: [attachment] })],
      {
        fetchFn: () => assert.fail("rejected source must not fetch"),
      },
    );
    assert.equal(loaded.images.length, 0);
    assert.match(loaded.content, /확인할 수 없음/);
  }
});

test("expired, missing, malformed and MIME mismatch become an explicit unavailable image", async () => {
  for (const response of [
    new Response("expired", { status: 403 }),
    new Response(null, { status: 404 }),
    imageResponse(Buffer.from("not an image")),
    imageResponse(png, { "content-type": "image/jpeg" }),
    new Response(png),
    imageResponse(png, { "content-length": "9999999999" }),
  ]) {
    const [loaded] = await loadChatImages([message()], {
      fetchFn: async () => response,
    });
    assert.deepEqual(loaded.images, []);
    assert.match(loaded.content, /사진을 봐줘/);
    assert.match(loaded.content, /추측하지 말 것/);
  }
});

test("redirects are checked individually and cannot reach an internal URL", async () => {
  for (const location of [
    "https://127.0.0.1/private",
    "http://cdn.discordapp.com/attachments/1/2/a.png",
    "https://evil.test/a.png",
  ]) {
    let calls = 0;
    const [loaded] = await loadChatImages([message()], {
      fetchFn: async () => {
        calls++;
        return new Response(null, { status: 302, headers: { location } });
      },
    });
    assert.equal(calls, 1);
    assert.equal(loaded.images.length, 0);
  }
  const visited = [];
  const [loaded] = await loadChatImages([message()], {
    fetchFn: async (source) => {
      visited.push(source);
      return visited.length === 1
        ? new Response(null, {
            status: 302,
            headers: {
              location:
                "https://media.discordapp.net/attachments/123/456/photo.png",
            },
          })
        : imageResponse();
    },
  });
  assert.equal(visited.length, 2);
  assert.equal(loaded.images.length, 1);
});

test("redirect loops stop after three bounded fetches", async () => {
  let calls = 0;
  const [loaded] = await loadChatImages([message()], {
    fetchFn: async () => {
      calls++;
      return new Response(null, { status: 307, headers: { location: url } });
    },
  });
  assert.equal(calls, 3);
  assert.equal(loaded.images.length, 0);
});

test("streamed bytes are bounded without trusting Content-Length and cancelled on overflow", async () => {
  let cancelled = false;
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(png);
        controller.enqueue(png);
      },
      cancel() {
        cancelled = true;
      },
    }),
    { headers: { "content-type": "image/png", "content-length": "1" } },
  );
  const [loaded] = await loadChatImages([message()], {
    fetchFn: async () => response,
    limits: { ...IMAGE_INPUT_LIMITS, maxImageBytes: png.length },
  });
  assert.equal(loaded.images.length, 0);
  assert.equal(cancelled, true);
});

test("request count/byte budgets prioritize recent inputs and deduplicate snapshot references", async () => {
  let calls = 0;
  const context = [message(), message()];
  const loaded = await loadChatImages(context, {
    fetchFn: async () => {
      calls++;
      return imageResponse();
    },
  });
  assert.equal(calls, 1);
  assert.equal(loaded[0].images[0].data, loaded[1].images[0].data);
  const limited = await loadChatImages(context, {
    fetchFn: async () => imageResponse(),
    limits: { ...IMAGE_INPUT_LIMITS, maxImages: 1 },
  });
  assert.equal(limited[0].images.length, 0);
  assert.equal(limited[1].images.length, 1);
  calls = 0;
  const byteLimited = await loadChatImages(
    [
      message({ imageInputs: [input({ url: url.replace("456", "789") })] }),
      message(),
    ],
    {
      fetchFn: async () => {
        calls++;
        return imageResponse();
      },
      limits: { ...IMAGE_INPUT_LIMITS, maxTotalBytes: png.length },
    },
  );
  assert.equal(calls, 1);
  assert.equal(byteLimited[0].images.length, 0);
  assert.equal(byteLimited[1].images.length, 1);
});

test("per-message count is bounded even for hand-built context", async () => {
  const [loaded] = await loadChatImages(
    [message({ imageInputs: Array(20).fill(input()) })],
    {
      fetchFn: async () => imageResponse(),
    },
  );
  assert.equal(loaded.images.length, 4);
});

test("failures are deduplicated within a request but retried by a later generation", async () => {
  let calls = 0;
  const fetchFn = async () => {
    calls++;
    throw new Error("unavailable");
  };
  await loadChatImages([message(), message()], { fetchFn });
  assert.equal(calls, 1);
  await loadChatImages([message()], { fetchFn });
  assert.equal(calls, 2);
});

test("cancellation before or during a download propagates rather than degrading into model input", async () => {
  const aborted = AbortSignal.abort();
  await assert.rejects(
    loadChatImages([message()], {
      abortSignal: aborted,
      fetchFn: () => assert.fail("fetch"),
    }),
    { name: "AbortError" },
  );
  const controller = new AbortController();
  await assert.rejects(
    loadChatImages([message()], {
      abortSignal: controller.signal,
      fetchFn: async (_url, { signal }) => {
        controller.abort();
        signal.throwIfAborted();
      },
    }),
    { name: "AbortError" },
  );
});

test("download deadlines abort fetches and preserve text with an unavailable notice", async () => {
  // AbortSignal.timeout timers are unref'd; keep the event loop alive for this assertion.
  const keepAlive = setTimeout(() => {}, 1000);
  try {
    const [loaded] = await loadChatImages([message()], {
      limits: { ...IMAGE_INPUT_LIMITS, timeoutMs: 5 },
      fetchFn: async (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        }),
    });
    assert.equal(loaded.images.length, 0);
    assert.match(loaded.content, /확인할 수 없음/);
  } finally {
    clearTimeout(keepAlive);
  }
});

test("cancellation during body streaming cancels the reader and propagates", async () => {
  const controller = new AbortController();
  let cancelled = false;
  await assert.rejects(
    loadChatImages([message()], {
      abortSignal: controller.signal,
      fetchFn: async () =>
        new Response(
          new ReadableStream({
            start(stream) {
              stream.enqueue(png);
            },
            pull(stream) {
              controller.abort();
              stream.enqueue(png);
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { "content-type": "image/png" } },
        ),
    }),
    { name: "AbortError" },
  );
  assert.equal(cancelled, true);
});
