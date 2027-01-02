import type {
  CompletionRequest,
  CompletionResponse,
  CompletionChunk,
  CompletionImageItem,
  CompletionUsage,
  ModelListResponse,
  ImageModelDiscoveryResponse,
  ImageModelEndpointsResponse,
  ImageGenerationRequest,
  ImageGenerationResponse,
  ImageGenerationResponseData,
  OpenRouterErrorBody,
  OpenRouterErrorDetail,
  OpenRouterErrorMetadata
} from "./types";
import { isRasterPreview } from "../db/media";
import { readServerEvents } from "./sse";

const BASE = "https://openrouter.ai/api/v1";
const SITE_URL = "https://lumikeiju.dev/tarralappu/";
const SITE_NAME = "Tarralappu";
const MAX_RAW_ERROR_LENGTH = 16_384;

function redactDiagnosticText(text: string, apiKey: string): string {
  const redacted = apiKey ? text.replaceAll(apiKey, "[redacted]") : text;
  return redacted
    .replace(
      /data:image\/[^\s"'<>;,]+(?:;[^\s"'<>;,]+)*,[^\s"'<>]+/gi,
      "[image omitted]"
    )
    .replace(/("b64_json"\s*:\s*")[^"]*"/gi, '$1[image omitted]"');
}

function diagnosticCause(error: unknown, apiKey: string): Error | undefined {
  return error instanceof Error
    ? new Error(
        redactDiagnosticText(error.message, apiKey).slice(
          0,
          MAX_RAW_ERROR_LENGTH
        )
      )
    : undefined;
}

function redactDiagnosticValue(
  value: unknown,
  apiKey: string,
  depth = 0
): unknown {
  if (typeof value === "string") return redactDiagnosticText(value, apiKey);
  if (depth === 20) return "[nested details omitted]";
  if (Array.isArray(value))
    return value.map((entry) =>
      redactDiagnosticValue(entry, apiKey, depth + 1)
    );
  if (!isResponseObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([field, entry]) => [
      redactDiagnosticText(field, apiKey),
      field === "b64_json"
        ? "[image omitted]"
        : redactDiagnosticValue(entry, apiKey, depth + 1)
    ])
  );
}

/**
 * Structured API error, per
 * https://openrouter.ai/docs/api/reference/errors-and-debugging
 *
 * Carries both a best-effort parsed `error_type`/`message` (for a pretty,
 * human-readable message) and the raw response body (for a "view raw
 * response" debug affordance).
 */
export class OpenRouterApiError extends Error {
  readonly status: number;
  readonly errorType: string | null;
  readonly providerCode: string | null;
  readonly metadata: OpenRouterErrorMetadata | null;
  readonly retryAfterSeconds: number | null;
  readonly inBand: boolean;
  readonly generationId: string;
  readonly usage?: CompletionUsage;
  /** Raw response body, pretty-printed JSON when possible. */
  readonly rawBody: string;

  constructor(opts: {
    status: number;
    message: string;
    metadata?: OpenRouterErrorMetadata | null;
    retryAfterSeconds?: number | null;
    inBand?: boolean;
    generationId?: string;
    usage?: CompletionUsage;
    rawBody: string;
    apiKey?: string;
  }) {
    const apiKey = opts.apiKey ?? "";
    super(
      redactDiagnosticText(opts.message, apiKey).slice(0, MAX_RAW_ERROR_LENGTH)
    );
    this.name = "OpenRouterApiError";
    this.status = opts.status;
    this.metadata = isResponseObject(opts.metadata)
      ? (redactDiagnosticValue(
          opts.metadata,
          apiKey
        ) as OpenRouterErrorMetadata)
      : null;
    this.errorType =
      typeof this.metadata?.error_type === "string"
        ? this.metadata.error_type
        : null;
    this.providerCode =
      typeof this.metadata?.provider_code === "string"
        ? this.metadata.provider_code
        : null;
    this.retryAfterSeconds = opts.retryAfterSeconds ?? null;
    this.inBand = opts.inBand ?? false;
    this.generationId = opts.generationId ?? "";
    this.usage = isResponseObject(opts.usage)
      ? (redactDiagnosticValue(opts.usage, apiKey) as CompletionUsage)
      : undefined;
    this.rawBody =
      opts.rawBody.length > MAX_RAW_ERROR_LENGTH
        ? `${opts.rawBody.slice(0, MAX_RAW_ERROR_LENGTH)}\n[details truncated]`
        : opts.rawBody;
  }
}

export class ImageResponseError extends Error {
  constructor(
    message: string,
    readonly generationId: string,
    readonly usage?: CompletionUsage,
    cause?: unknown
  ) {
    super(message, { cause });
    this.name = "ImageResponseError";
  }
}

type ResponseMetadata = {
  id?: string;
  usage?: CompletionUsage;
} & Partial<OpenRouterErrorBody>;

function isResponseObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Only short provider labels and identifiers belong in a saved result. */
function metadataText(value: unknown, apiKey: string): string | undefined {
  return typeof value === "string" &&
    value.length <= 512 &&
    value === redactDiagnosticText(value, apiKey)
    ? value
    : undefined;
}

function getGenerationId(res: Response, apiKey: string, id?: unknown): string {
  return (
    metadataText(id, apiKey) ||
    metadataText(res.headers.get("X-Generation-Id"), apiKey) ||
    ""
  );
}

async function readBufferedResponse<T extends object>(
  res: Response,
  apiKey: string,
  signal: AbortSignal | undefined,
  message: string
): Promise<T & ResponseMetadata> {
  try {
    const json: unknown = await res.json();
    if (!isResponseObject(json)) throw new Error("Expected a response object.");
    return json as T & ResponseMetadata;
  } catch (error) {
    if (signal?.aborted)
      throw new DOMException("Generation cancelled", "AbortError");
    if (error instanceof DOMException && error.name === "AbortError")
      throw error;
    throw new ImageResponseError(
      message,
      getGenerationId(res, apiKey),
      undefined,
      diagnosticCause(error, apiKey)
    );
  }
}

async function apiErrorFromResponse(
  res: Response,
  apiKey: string
): Promise<OpenRouterApiError> {
  const text = await res.text().catch(() => "");
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    // Gateways can send a plain-text error response.
  }
  const response = isResponseObject(json) ? (json as ResponseMetadata) : null;
  const detail = response?.error;
  const fallbackMessage = res.statusText || `HTTP ${res.status}`;
  const retryAfterHeader = res.headers.get("Retry-After");
  const retryAfterSeconds = retryAfterHeader ? Number(retryAfterHeader) : null;
  return new OpenRouterApiError({
    status: res.status,
    message:
      typeof detail?.message === "string" && detail.message
        ? detail.message
        : fallbackMessage,
    metadata: detail?.metadata ?? null,
    generationId: getGenerationId(res, apiKey, response?.id),
    usage: isResponseObject(response?.usage) ? response.usage : undefined,
    retryAfterSeconds:
      retryAfterSeconds !== null &&
      Number.isFinite(retryAfterSeconds) &&
      retryAfterSeconds > 0
        ? retryAfterSeconds
        : null,
    rawBody:
      json !== undefined
        ? JSON.stringify(redactDiagnosticValue(json, apiKey), null, 2)
        : redactDiagnosticText(
            text || `HTTP ${res.status} ${res.statusText}`.trimEnd(),
            apiKey
          ),
    apiKey
  });
}

/**
 * Build an OpenRouterApiError from an in-band provider error — a request
 * that returned HTTP 200 but failed during generation, with the error
 * embedded in `choices[0].error` (see "When No Content is Generated" /
 * "Provider Errors" in the docs above).
 */
function apiErrorFromChoiceError(
  detail: OpenRouterErrorDetail,
  fullResponse: unknown,
  generation: Pick<CompletionResponse, "id" | "usage">,
  apiKey: string
): OpenRouterApiError {
  return new OpenRouterApiError({
    status: typeof detail.code === "number" ? detail.code : 0,
    message:
      typeof detail.message === "string" && detail.message
        ? detail.message
        : "OpenRouter returned an invalid provider error.",
    metadata: detail.metadata ?? null,
    inBand: true,
    generationId: generation.id,
    usage: generation.usage,
    rawBody: JSON.stringify(
      redactDiagnosticValue(fullResponse, apiKey),
      null,
      2
    ),
    apiKey
  });
}

export async function listImageModels(
  signal?: AbortSignal
): Promise<ModelListResponse> {
  const res = await fetch(`${BASE}/models?output_modalities=image`, {
    signal,
    headers: {
      "HTTP-Referer": SITE_URL,
      "X-Title": SITE_NAME
    }
  });
  if (!res.ok) throw new Error(`Failed to fetch models: ${res.status}`);
  return res.json() as Promise<ModelListResponse>;
}

/**
 * Real per-model capability descriptors from OpenRouter's dedicated Image API
 * (public, no key required). Used to replace guessed aspect ratios/sizes/
 * input-image caps with authoritative data. See
 * https://openrouter.ai/blog/announcements/image-api/
 */
export async function listImageModelCapabilities(
  signal?: AbortSignal
): Promise<ImageModelDiscoveryResponse> {
  const res = await fetch(`${BASE}/images/models`, {
    signal,
    headers: {
      "HTTP-Referer": SITE_URL,
      "X-Title": SITE_NAME
    }
  });
  if (!res.ok)
    throw new Error(`Failed to fetch image model capabilities: ${res.status}`);
  return res.json() as Promise<ImageModelDiscoveryResponse>;
}

export async function listImageModelEndpoints(
  modelId: string,
  signal?: AbortSignal
): Promise<ImageModelEndpointsResponse> {
  const modelPath = modelId.split("/").map(encodeURIComponent).join("/");
  const res = await fetch(`${BASE}/images/models/${modelPath}/endpoints`, {
    signal
  });
  if (!res.ok)
    throw new Error(`Failed to fetch image endpoints: ${res.status}`);
  const result = (await res.json()) as ImageModelEndpointsResponse;
  if (result.id !== modelId || !Array.isArray(result.endpoints)) {
    throw new Error("OpenRouter returned invalid image endpoint records.");
  }
  return result;
}

export async function chatCompletion(
  body: CompletionRequest,
  apiKey: string,
  signal?: AbortSignal
): Promise<CompletionResponse> {
  const res = await postGeneration("chat/completions", body, apiKey, signal);

  if (!res.ok) {
    throw await apiErrorFromResponse(res, apiKey);
  }

  const invalidMessage = "OpenRouter returned an invalid chat response.";
  const json = await readBufferedResponse<CompletionResponse>(
    res,
    apiKey,
    signal,
    invalidMessage
  );
  const id = getGenerationId(res, apiKey, json.id);

  // Request-level errors return a non-2xx status (handled above). Errors
  // that occur while the model is producing output still return HTTP 200,
  // with a top-level or choice error embedded in the response body instead. See
  // https://openrouter.ai/docs/api/reference/errors-and-debugging
  const choiceError = json.error ?? json.choices?.[0]?.error;
  if (choiceError) {
    throw apiErrorFromChoiceError(
      choiceError,
      json,
      { id, usage: json.usage },
      apiKey
    );
  }

  if (!Array.isArray(json.choices))
    throw new ImageResponseError(invalidMessage, id, json.usage);
  const choice = json.choices[0];
  if (
    choice?.message?.images?.length &&
    choice.finish_reason &&
    choice.finish_reason !== "stop"
  )
    throw new ImageResponseError(
      "The chat response ended before image generation completed.",
      id,
      json.usage
    );
  const content = choice?.message?.content;
  if (apiKey && typeof content === "string" && content.includes(apiKey))
    throw new ImageResponseError(
      "OpenRouter returned sensitive text. The response was discarded.",
      id,
      json.usage
    );
  return { choices: json.choices, usage: json.usage, id };
}

/** Callbacks for observing a streamed generation as chunks arrive. */
export interface StreamCallbacks {
  /** Called whenever the accumulated image list grows, for a live preview. */
  onImages?: (images: CompletionImageItem[]) => void;
}

/**
 * Streaming (`stream: true`) variant of chatCompletion(), for models with
 * `ModelCapabilities.supportsStreaming`. Returns the same CompletionResponse
 * shape as the non-streaming call once the stream ends, so callers don't
 * need a separate code path for storing images/parsing cost.
 *
 * OpenRouter documents the general SSE chunk format for text
 * (`choices[0].delta.content`, see
 * https://openrouter.ai/docs/api/reference/streaming) but not the shape of
 * image deltas specifically. This best-effort-parses `delta.images[]` (the
 * natural analog of the non-streaming `message.images[]` field) for live
 * partial previews via `onImages` — if a provider never sends that field,
 * streaming still works, it just behaves like a slower non-streaming call
 * with no partial preview.
 */
export async function chatCompletionStream(
  body: CompletionRequest,
  apiKey: string,
  signal: AbortSignal | undefined,
  callbacks: StreamCallbacks = {}
): Promise<CompletionResponse> {
  const res = await postGeneration("chat/completions", body, apiKey, signal);

  if (!res.ok) {
    throw await apiErrorFromResponse(res, apiKey);
  }
  let id = getGenerationId(res, apiKey);
  if (!res.body)
    throw new ImageResponseError("Streaming response has no body.", id);

  let content = "";
  const images: CompletionImageItem[] = [];
  let finishReason: string | null = null;
  let usage: CompletionUsage | undefined;
  let midStreamError: OpenRouterErrorDetail | null = null;

  try {
    await readServerEvents(res.body, (data) => {
      const chunk = JSON.parse(data) as CompletionChunk;
      if (!isResponseObject(chunk))
        throw new Error("Invalid chat stream record.");
      id = metadataText(chunk.id, apiKey) || id;
      if (isResponseObject(chunk.usage)) usage = { ...usage, ...chunk.usage };
      if (chunk.error) midStreamError = chunk.error;

      const choice = chunk.choices?.[0];
      if (choice?.error) midStreamError = choice.error;
      if (choice?.delta?.content) content += choice.delta.content;
      if (choice?.delta?.images?.length) {
        choice.delta.images.forEach((image, index) => (images[index] = image));
        callbacks.onImages?.(
          images.filter((image) => isRasterPreview(image?.image_url?.url))
        );
      }
      if (choice?.finish_reason) finishReason = choice.finish_reason;
    });
  } catch (error) {
    if (
      signal?.aborted ||
      (error instanceof DOMException && error.name === "AbortError")
    )
      throw new DOMException("Generation cancelled", "AbortError");
    throw new ImageResponseError(
      "OpenRouter returned an invalid or interrupted chat stream.",
      id,
      usage,
      diagnosticCause(error, apiKey)
    );
  }

  signal?.throwIfAborted();
  if (midStreamError)
    throw apiErrorFromChoiceError(
      midStreamError,
      { id, usage, error: midStreamError },
      { id, usage },
      apiKey
    );
  if (finishReason !== "stop")
    throw new ImageResponseError(
      "Chat stream ended without a completed result. Partial previews were not saved.",
      id,
      usage
    );

  const response: CompletionResponse = {
    id,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: content || null, images },
        finish_reason: finishReason
      }
    ],
    usage
  };

  return response;
}

function imageDataUrl(base64: string, mediaType = "image/png"): string {
  if (base64.startsWith("data:")) return base64;
  return `data:${mediaType};base64,${base64}`;
}

function imageMetadata(
  json: ImageGenerationResponse,
  apiKey: string
): CompletionResponse["imageMetadata"] {
  const metadata: NonNullable<CompletionResponse["imageMetadata"]> = {};
  for (const field of [
    "size",
    "quality",
    "background",
    "output_format"
  ] as const) {
    const value = metadataText(json[field], apiKey);
    if (value) metadata[field] = value;
  }
  const usage = json.svg_usage;
  const model = metadataText(usage?.model, apiKey);
  if (usage && model) {
    const { input_tokens, output_tokens, reasoning_tokens, total_tokens } =
      usage;
    if (
      [input_tokens, output_tokens, reasoning_tokens, total_tokens].every(
        (count) => Number.isSafeInteger(count) && count >= 0
      )
    )
      metadata.svg_usage = {
        model,
        input_tokens,
        output_tokens,
        reasoning_tokens,
        total_tokens
      };
  }
  return metadata;
}

function normalizedImageResponse(
  json: ImageGenerationResponse,
  generationId: string,
  apiKey: string,
  usage = json.usage
): CompletionResponse {
  if (
    !Array.isArray(json.data) ||
    json.data.length === 0 ||
    json.data.some(
      (item) => !item || typeof item.b64_json !== "string" || !item.b64_json
    )
  ) {
    throw new ImageResponseError(
      "OpenRouter returned no valid completed image.",
      generationId,
      usage
    );
  }
  return {
    id: generationId,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          images: json.data.map((item) => ({
            type: "image_url" as const,
            image_url: {
              url: imageDataUrl(item.b64_json, item.media_type)
            }
          }))
        },
        finish_reason: "stop"
      }
    ],
    usage,
    imageMetadata: imageMetadata(json, apiKey)
  };
}

async function postGeneration(
  route: "images" | "chat/completions",
  body: CompletionRequest | ImageGenerationRequest,
  apiKey: string,
  signal?: AbortSignal
): Promise<Response> {
  try {
    return await fetch(`${BASE}/${route}`, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": SITE_URL,
        "X-Title": SITE_NAME
      },
      body: JSON.stringify(body)
    });
  } catch (error) {
    if (
      signal?.aborted ||
      (error instanceof DOMException && error.name === "AbortError")
    )
      throw new DOMException("Generation cancelled", "AbortError");
    // The board treats a transport failure as a potentially billable attempt.
    throw new TypeError(
      diagnosticCause(error, apiKey)?.message ?? "OpenRouter request failed."
    );
  }
}

/** Generate through OpenRouter's normalized, model-aware Image API. */
export async function imageGeneration(
  body: ImageGenerationRequest,
  apiKey: string,
  signal?: AbortSignal
): Promise<CompletionResponse> {
  const res = await postGeneration("images", body, apiKey, signal);

  if (!res.ok) throw await apiErrorFromResponse(res, apiKey);

  const json = await readBufferedResponse<ImageGenerationResponse>(
    res,
    apiKey,
    signal,
    "OpenRouter returned an invalid image response."
  );
  const generationId = getGenerationId(res, apiKey, json.id);
  if (json.error)
    throw apiErrorFromChoiceError(
      json.error,
      json,
      { id: generationId, usage: json.usage },
      apiKey
    );

  return normalizedImageResponse(json, generationId, apiKey);
}

/** Stream normalized Image API partials and return the completed response. */
export async function imageGenerationStream(
  body: ImageGenerationRequest,
  apiKey: string,
  signal: AbortSignal | undefined,
  callbacks: StreamCallbacks = {}
): Promise<CompletionResponse> {
  const res = await postGeneration("images", body, apiKey, signal);

  if (!res.ok) throw await apiErrorFromResponse(res, apiKey);
  if (!res.body)
    throw new ImageResponseError(
      "Streaming response has no body.",
      getGenerationId(res, apiKey)
    );

  let completed: ImageGenerationResponse | undefined;
  let usage: CompletionUsage | undefined;
  let streamError: OpenRouterErrorDetail | null = null;
  let generationId = getGenerationId(res, apiKey);

  function handleEvent(data: string): void {
    type ImageEvent = {
      type?: string;
      id?: string;
      b64_json?: string;
      media_type?: string;
      partial_image_index?: number;
      usage?: CompletionUsage;
      data?: ImageGenerationResponseData[];
      error?: OpenRouterErrorDetail;
    } & NonNullable<CompletionResponse["imageMetadata"]>;
    const event = JSON.parse(data) as ImageEvent;
    if (!isResponseObject(event))
      throw new Error("Invalid image stream record.");

    generationId = metadataText(event.id, apiKey) || generationId;
    if (isResponseObject(event.usage)) usage = { ...usage, ...event.usage };
    if (event.error) {
      streamError = event.error;
      return;
    }

    if (
      event.type === "image_generation.partial_image" &&
      typeof event.b64_json === "string"
    ) {
      const url = imageDataUrl(event.b64_json, event.media_type);
      if (isRasterPreview(url))
        callbacks.onImages?.([{ type: "image_url", image_url: { url } }]);
    }
    if (event.type === "image_generation.completed") {
      completed = {
        ...event,
        data:
          event.data ??
          (event.b64_json
            ? [{ b64_json: event.b64_json, media_type: event.media_type }]
            : [])
      };
    }
  }

  try {
    await readServerEvents(res.body, handleEvent);
  } catch (error) {
    if (signal?.aborted)
      throw new DOMException("Generation cancelled", "AbortError");
    if (error instanceof DOMException && error.name === "AbortError")
      throw error;
    throw new ImageResponseError(
      "OpenRouter returned an invalid or interrupted image stream.",
      generationId,
      usage,
      diagnosticCause(error, apiKey)
    );
  }

  if (streamError)
    throw apiErrorFromChoiceError(
      streamError,
      { id: generationId, usage, error: streamError },
      { id: generationId, usage },
      apiKey
    );
  if (signal?.aborted)
    throw new DOMException("Generation cancelled", "AbortError");
  if (!completed)
    throw new ImageResponseError(
      "Image stream ended without a completed image. Partial previews were not saved.",
      generationId,
      usage
    );
  return normalizedImageResponse(completed, generationId, apiKey, usage);
}

/**
 * Fallback cost fetch using the generation ID from a completed response,
 * for models that don't return `usage.cost`/`usage.total_cost` inline.
 */
export async function fetchGenerationCost(
  generationId: string,
  apiKey: string,
  signal?: AbortSignal
): Promise<number | null> {
  try {
    const res = await fetch(
      `${BASE}/generation?id=${encodeURIComponent(generationId)}`,
      {
        signal,
        redirect: "error",
        headers: { Authorization: `Bearer ${apiKey}` }
      }
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { data?: { total_cost?: number } };
    const cost = data.data?.total_cost;
    return typeof cost === "number" && Number.isFinite(cost) && cost >= 0
      ? cost
      : null;
  } catch {
    return null;
  }
}

/**
 * Friendly, human-readable message for a typed `error_type`. See
 * "Typed Error Codes" in
 * https://openrouter.ai/docs/api/reference/errors-and-debugging
 */
const ERROR_TYPE_MESSAGES: Record<string, string> = {
  // Token and length limits
  context_length_exceeded:
    "The prompt plus conversation history is too long for this model's context window. Try a shorter prompt, fewer reference images, or fewer chained refinements.",
  max_tokens_exceeded:
    "Generation stopped early — the output token limit was reached.",
  token_limit_exceeded: "A token budget cap was exceeded.",
  string_too_long:
    "One of the text fields in the request is too long for this provider.",
  // Auth
  authentication: "Invalid, missing, or revoked API key.",
  permission_denied:
    "Request blocked — insufficient permission or a content guardrail.",
  payment_required: "Insufficient OpenRouter credits — add credits and retry.",
  // Rate limiting / availability
  rate_limit_exceeded: "Rate limited — please wait and retry.",
  provider_overloaded:
    "The upstream provider is temporarily overloaded. Retry shortly.",
  provider_unavailable:
    "The upstream provider returned an invalid or empty response.",
  // Request validation
  invalid_request: "The request was malformed or missing a required parameter.",
  invalid_prompt:
    "One of the messages in the request was invalid for this model.",
  not_found: "The requested model or resource doesn't exist.",
  precondition_failed: "A precondition for the request wasn't met.",
  payload_too_large: "The request body is too large.",
  unprocessable: "The request was well-formed but couldn't be processed.",
  // Content policy
  content_policy_violation:
    "The input or output was flagged by a content filter.",
  refusal: "The model refused this request (safety refusal).",
  // Image errors
  invalid_image: "One of the reference images is corrupt or unreadable.",
  image_too_large:
    "One of the reference images exceeds the provider's size limit.",
  image_too_small:
    "One of the reference images is below the provider's minimum size.",
  unsupported_image_format:
    "One of the reference images uses an unsupported format.",
  image_not_found: "A referenced image could not be resolved.",
  image_download_failed:
    "OpenRouter couldn't download one of the reference images.",
  // Generic
  server: "An unexpected internal error occurred upstream.",
  timeout: "The provider didn't respond in time.",
  unmapped: "An unrecognized upstream error occurred."
};

function statusFallbackMessage(status: number, message: string): string {
  switch (status) {
    case 400:
      return `Bad request: ${message}`;
    case 401:
      return "Invalid or missing API key.";
    case 402:
      return "Insufficient OpenRouter credits.";
    case 403:
      return "Forbidden — request blocked (permissions or a content guardrail).";
    case 408:
      return "The request timed out.";
    case 429:
      return "Rate limited — please wait and retry.";
    case 502:
      return "The chosen model is down or returned an invalid response.";
    case 503:
      return "No available provider meets this model's routing requirements right now.";
    default:
      return message || `Request failed (HTTP ${status}).`;
  }
}

/** Map an error to a pretty, human-readable message. */
export function humanizeError(err: unknown): string {
  if (err instanceof OpenRouterApiError) {
    const known =
      err.errorType && Object.hasOwn(ERROR_TYPE_MESSAGES, err.errorType)
        ? ERROR_TYPE_MESSAGES[err.errorType]
        : undefined;
    const message = known ?? statusFallbackMessage(err.status, err.message);
    return err.retryAfterSeconds
      ? `${message} Retry after ~${err.retryAfterSeconds}s.`
      : message;
  }
  if (err instanceof DOMException && err.name === "AbortError") {
    return "Cancelled.";
  }
  if (err instanceof Error) return err.message;
  return String(err);
}

/** Raw response body (pretty-printed JSON when possible), for a "view raw" debug affordance. Null when the error has no raw API response to show. */
export function rawErrorDetails(err: unknown): string | null {
  if (err instanceof OpenRouterApiError) return err.rawBody;
  return null;
}
