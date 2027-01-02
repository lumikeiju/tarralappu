/// <reference types="bun" />
import { afterEach, expect, mock, spyOn, test } from "bun:test";
import {
  chatCompletion,
  chatCompletionStream,
  fetchGenerationCost,
  humanizeError,
  imageGeneration,
  imageGenerationStream,
  OpenRouterApiError,
  rawErrorDetails
} from "./client";
import type { CompletionImageItem, CompletionRequest } from "./types";
import { readServerEvents } from "./sse";

const request: CompletionRequest = {
  model: "test/model",
  messages: [],
  modalities: ["image", "text"],
  stream: true,
  usage: { include: true }
};
const key = "test-key";
const embedded = "data:image/png;base64,iVBORw0KGgo=";

afterEach(() => mock.restore());

test("legacy image streams parse multi-line events and preview only embedded images", async () => {
  const preview = mock<(images: CompletionImageItem[]) => void>(() => {});
  spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      ': keepalive\r\ndata:{"id":"chat-id",\r\ndata: "choices":[{"delta":{"images":[{"image_url":{"url":"https://example.invalid/preview.png"}}]}}]}\r\n\r\n' +
        `data: {"choices":[{"delta":{"images":[{"type":"image_url","image_url":{"url":"${embedded}"}}]},"finish_reason":"stop"}]}\n\n` +
        'data:{"usage":{"cost":0.12}}\n\ndata: [DONE]'
    )
  );
  const response = await chatCompletionStream(request, key, undefined, {
    onImages: preview
  });
  expect(response).toMatchObject({ id: "chat-id", usage: { cost: 0.12 } });
  expect(response.choices[0]?.message.images?.[0]?.image_url.url).toBe(
    embedded
  );
  expect(preview).toHaveBeenCalledTimes(2);
  expect(preview).toHaveBeenNthCalledWith(1, []);
  expect(preview).toHaveBeenNthCalledWith(2, [
    { type: "image_url", image_url: { url: embedded } }
  ]);
});

test("legacy stream EOF after previews is an error even when a cost was reported", async () => {
  spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(
      `data:{"usage":{"cost":0.12},"choices":[{"delta":{"images":[{"image_url":{"url":"${embedded}"}}]}}]}\n\n`,
      { headers: { "X-Generation-Id": "chat-header-id" } }
    )
  );
  await expect(
    chatCompletionStream(request, key, undefined)
  ).rejects.toMatchObject({
    name: "ImageResponseError",
    generationId: "chat-header-id",
    usage: { cost: 0.12 }
  });
});

test("a malformed stream record cancels the reader and keeps earlier billing data", async () => {
  const cancel = mock(() => {});
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode(
          'data:{"id":"chat-id","usage":{"cost":0.01}}\n\ndata:bad-json\n\n'
        )
      );
    },
    cancel
  });
  spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));
  await expect(
    chatCompletionStream(request, key, undefined)
  ).rejects.toMatchObject({ generationId: "chat-id", usage: { cost: 0.01 } });
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(body.locked).toBe(false);
});

test("a buffered top-level provider error preserves billing details", async () => {
  spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json(
      {
        error: { message: "Provider failed", code: 502 },
        usage: { cost: 0.04 }
      },
      { headers: { "X-Generation-Id": "chat-header-id" } }
    )
  );
  await expect(chatCompletion(request, key)).rejects.toMatchObject({
    name: "OpenRouterApiError",
    inBand: true,
    generationId: "chat-header-id",
    usage: { cost: 0.04 }
  });
});

test("incomplete buffered chat images remain retryable with their reported cost", async () => {
  spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json({
      id: "partial",
      choices: [
        {
          finish_reason: "length",
          message: { images: [{ image_url: { url: embedded } }] }
        }
      ],
      usage: { cost: 0.03 }
    })
  );
  await expect(
    chatCompletion({ ...request, stream: false }, key)
  ).rejects.toMatchObject({
    name: "ImageResponseError",
    generationId: "partial",
    usage: { cost: 0.03 }
  });
});

test("buffered chat responses fall back to the header generation ID", async () => {
  const headers = { "X-Generation-Id": "chat-header-id" };
  const fetch = spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ choices: [] }, { headers }))
    .mockResolvedValueOnce(new Response("invalid JSON", { headers }));

  await expect(chatCompletion(request, key)).resolves.toMatchObject({
    id: "chat-header-id"
  });
  await expect(chatCompletion(request, key)).rejects.toMatchObject({
    name: "ImageResponseError",
    generationId: "chat-header-id"
  });
  expect(fetch).toHaveBeenCalledTimes(2);
});

test("an HTTP error retains billing metadata and omits sensitive diagnostics", async () => {
  const fixtureKey = "fixture-credential";
  const imageBytes = "QkFTRTY0".repeat(10000);
  spyOn(globalThis, "fetch").mockResolvedValue(
    Response.json(
      {
        id: fixtureKey,
        error: {
          message: `Provider echoed ${fixtureKey} in a failed request.`,
          metadata: {
            error_type: { toString: 42 },
            provider_name: "Fixture Provider",
            echoed: { [fixtureKey]: `Bearer ${fixtureKey}` },
            image: `data:image/png;base64,${imageBytes}`
          }
        },
        data: [{ b64_json: imageBytes }],
        usage: { cost: 0.23, echoed: fixtureKey }
      },
      { status: 500, headers: { "X-Generation-Id": "failed-image-id" } }
    )
  );
  const error: unknown = await imageGeneration(
    { model: request.model, prompt: "test", stream: false },
    fixtureKey
  ).catch((cause: unknown) => cause);
  expect(error).toMatchObject({
    status: 500,
    errorType: null,
    generationId: "failed-image-id",
    usage: { cost: 0.23 }
  });
  expect(humanizeError(error)).toBe(
    "Provider echoed [redacted] in a failed request."
  );
  const diagnostic = rawErrorDetails(error) ?? "";
  expect(diagnostic).toContain("Fixture Provider");
  expect(diagnostic).toContain("[image omitted]");
  expect(diagnostic).not.toContain(fixtureKey);
  expect(diagnostic).not.toContain("QkFTRTY0");
  expect(JSON.stringify(error)).not.toContain(fixtureKey);
});

test("authenticated request errors redact echoed credentials", async () => {
  const fixtureKey = "fixture-credential";
  spyOn(globalThis, "fetch").mockRejectedValue(
    new TypeError(`Invalid header: Bearer ${fixtureKey}`)
  );
  await expect(chatCompletion(request, fixtureKey)).rejects.toMatchObject({
    name: "TypeError",
    message: "Invalid header: Bearer [redacted]"
  });
});

test("successful responses cannot copy credentials or arbitrary provider data into saved text and metadata", async () => {
  const svg = {
    model: "fixture",
    input_tokens: 1,
    output_tokens: 2,
    reasoning_tokens: 0,
    total_tokens: 3
  };
  const result = {
    id: embedded,
    data: [{ b64_json: "result" }],
    quality: `echo ${key}`,
    background: { raw: key },
    size: "1024x1024",
    output_format: "svg",
    svg_usage: { ...svg, raw: key }
  };
  spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json(result))
    .mockResolvedValueOnce(
      new Response(
        `data:${JSON.stringify({ ...result, type: "image_generation.completed" })}\n\n`
      )
    )
    .mockResolvedValueOnce(
      Response.json({
        choices: [{ message: { content: `echo ${key}` } }],
        usage: { cost: 0.01 }
      })
    );
  const body = { model: request.model, prompt: "test", stream: false };
  for (const response of [
    await imageGeneration(body, key),
    await imageGenerationStream({ ...body, stream: true }, key, undefined)
  ]) {
    expect(response.id).toBe("");
    expect(response.imageMetadata).toEqual({
      size: "1024x1024",
      output_format: "svg",
      svg_usage: svg
    });
    expect(JSON.stringify(response)).not.toContain(key);
  }
  await expect(chatCompletion(request, key)).rejects.toMatchObject({
    name: "ImageResponseError",
    usage: { cost: 0.01 }
  });
});

test("SSE accepts CR-only and split CRLF records and retains earlier cost fields", async () => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(
        encoder.encode('data:{"id":"chat-id","usage":{"cost":0.07}}\r\r')
      );
      controller.enqueue(
        encoder.encode(
          'data:{"usage":{"total_tokens":4},"choices":[{"finish_reason":"stop"}]}\r'
        )
      );
      controller.enqueue(encoder.encode("\n\r\ndata:[DONE]\r\r"));
      controller.close();
    }
  });
  spyOn(globalThis, "fetch").mockResolvedValue(new Response(body));

  await expect(
    chatCompletionStream(request, key, undefined)
  ).resolves.toMatchObject({
    id: "chat-id",
    usage: { cost: 0.07, total_tokens: 4 }
  });
});

test("SSE rejoins fragmented images, empty data fields, and split UTF-8", async () => {
  const payload = "QkFTRTY0".repeat(32_768);
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const data = encoder.encode(
        `data: ${payload}\r\ndata\r\ndata: 🖼️\r\n\r\n`
      );
      for (let i = 0; i < payload.length; i += 128) {
        controller.enqueue(data.subarray(i, i + 128));
      }
      for (let i = payload.length; i < data.length; i++) {
        controller.enqueue(data.subarray(i, i + 1));
      }
      controller.close();
    }
  });
  const events: string[] = [];
  await readServerEvents(body, (data) => events.push(data));
  expect(events).toEqual([`${payload}\n\n🖼️`]);
});

test("an unfinished SSE event cannot complete a generation at EOF", async () => {
  spyOn(globalThis, "fetch").mockResolvedValue(
    new Response('data:{"choices":[{"finish_reason":"stop"}]}\n')
  );
  await expect(chatCompletionStream(request, key, undefined)).rejects.toThrow(
    "Chat stream ended without a completed result."
  );
});

test("authenticated OpenRouter requests never opt into redirect forwarding", async () => {
  const fetch = spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(null, { status: 502 })
  );
  await Promise.allSettled([
    chatCompletion(request, key),
    chatCompletionStream(request, key, undefined),
    imageGeneration(
      { model: request.model, prompt: "test", stream: false },
      key
    ),
    imageGenerationStream(
      { model: request.model, prompt: "test", stream: true },
      key,
      undefined
    ),
    fetchGenerationCost("test-id", key)
  ]);
  expect(fetch).toHaveBeenCalledTimes(5);
  for (const [url, options] of fetch.mock.calls) {
    expect(String(url)).toStartWith("https://openrouter.ai/api/v1/");
    expect(options?.redirect).toBe("error");
  }
});

test("unknown error types cannot resolve to inherited properties", () => {
  const error = new OpenRouterApiError({
    status: 400,
    message: "Provider failed",
    metadata: { error_type: "constructor" },
    rawBody: ""
  });
  expect(humanizeError(error)).toBe("Bad request: Provider failed");
});
