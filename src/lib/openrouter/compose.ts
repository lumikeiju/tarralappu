import type {
  ModelCapabilities,
  CompletionRequest,
  ImageGenerationRequest,
  ContentPart,
  ChatMessage
} from "./types";
import type {
  Sketch,
  BoardSettings,
  ID,
  SketchRequestSnapshot
} from "../db/schema";
import { effectiveOption, supportsReasoningEffort } from "./capabilities";
import {
  effectiveInputImages,
  imageRequestOptions,
  unsupportedOutputReset
} from "./options";

export type RequestContext = Pick<
  BoardSettings,
  "styleDoc" | "styleRefImageId" | "layoutRefImageId"
>;

export interface ComposeInput {
  sketch: Sketch;
  /** All sketches in the chain, ordered by .order */
  chainSketches: Sketch[];
  boardSettings: RequestContext;
  capabilities: ModelCapabilities;
  /** Returns base64 data URL for a stored image ID */
  getImageBase64: (id: ID) => Promise<string>;
}

export type ComposeResult = {
  snapshot: SketchRequestSnapshot;
  inputImageCount: number;
} & (
  | { generationApi: "images"; body: ImageGenerationRequest }
  | { generationApi: "chat"; body: CompletionRequest }
);

function ordinal(n: number): string {
  return (
    [
      "first",
      "second",
      "third",
      "fourth",
      "fifth",
      "sixth",
      "seventh",
      "eighth"
    ][n - 1] ?? `${n}th`
  );
}

/** Build label text for reference images in the current turn. */
function buildRefLabels(
  attach: Sketch["attach"],
  settings: RequestContext,
  offset = 0
): string {
  const lines: string[] = [];
  let idx = offset;
  if (attach.styleRef && settings.styleRefImageId) {
    idx++;
    lines.push(
      `The ${ordinal(idx)} attached image is a STYLE REFERENCE — match its palette, texture, lighting, and mood; do not copy its subject.`
    );
  }
  if (attach.layoutRef && settings.layoutRefImageId) {
    idx++;
    lines.push(
      `The ${ordinal(idx)} attached image is a LAYOUT REFERENCE — match its composition and element placement; ignore its colours and content.`
    );
  }
  return lines.join("\n");
}

type SnapshotMessage = SketchRequestSnapshot["messages"][number];

function requestText(sketch: Sketch): string {
  const label =
    sketch.parentSketchId === null ? "REQUEST" : "REFINEMENT REQUEST";
  return `[${label}]\n${sketch.prompt}`;
}

/** Plan a user turn before loading any image bytes. */
function buildUserMessage(
  sketch: Sketch,
  boardSettings: RequestContext,
  conversational: boolean
): SnapshotMessage {
  const { attach } = sketch;
  const { styleRefImageId, layoutRefImageId } = boardSettings;
  const textParts: string[] = [];
  const styleDoc = boardSettings.styleDoc.trim();

  if (attach.styleDoc && styleDoc) {
    textParts.push(`[STYLE GUIDE]\n${styleDoc}`);
  }
  if (conversational) {
    const label = buildRefLabels(attach, boardSettings);
    if (label) textParts.push(label);
  }
  textParts.push(requestText(sketch));

  return {
    role: "user",
    text: textParts.join("\n\n"),
    imageRefs: [
      ...(attach.styleRef && styleRefImageId ? [styleRefImageId] : []),
      ...(attach.layoutRef && layoutRefImageId ? [layoutRefImageId] : [])
    ]
  };
}

function validateImageCount(count: number, capabilities: ModelCapabilities) {
  const { minInputImages, maxInputImages } = capabilities;
  if (count < minInputImages || count > maxInputImages) {
    throw new Error(
      `This model accepts ${minInputImages}-${maxInputImages} input images. ${count} are selected.`
    );
  }
}

function buildChatHistory(
  sketch: Sketch,
  chainSketches: Sketch[],
  boardSettings: RequestContext,
  remainingInputs: number
): SnapshotMessage[] {
  const byId = new Map(
    chainSketches.map((ancestor) => [ancestor.id, ancestor])
  );
  const history: SnapshotMessage[] = [];
  const globalRefs = new Set([
    boardSettings.styleRefImageId,
    boardSettings.layoutRefImageId
  ]);
  const seen = new Set([sketch.id]);
  let parentId = sketch.parentSketchId;
  while (parentId !== null && !seen.has(parentId)) {
    seen.add(parentId);
    const ancestor = byId.get(parentId);
    if (!ancestor || ancestor.resultImageIds.length === 0) break;
    const savedUser = ancestor.requestSnapshot?.messages.at(-1);
    // Old global references can be released when the board changes. Reusing
    // the current attachments here would send images the ancestor never used.
    const user =
      ancestor.requestSnapshot?.api !== "images" &&
      savedUser?.role === "user" &&
      (history.length > 0 ||
        savedUser.imageRefs.length + ancestor.resultImageIds.length <=
          remainingInputs) &&
      savedUser.imageRefs.every((id) => globalRefs.has(id))
        ? savedUser
        : {
            role: "user" as const,
            text: requestText(ancestor),
            imageRefs: []
          };
    const pairCount = user.imageRefs.length + ancestor.resultImageIds.length;
    if (pairCount > remainingInputs) {
      if (!history.length)
        throw new Error(
          "The previous output and selected references exceed this model's input limit. Remove a reference or choose a different model."
        );
      break;
    }
    remainingInputs -= pairCount;
    history.push(
      { role: "assistant", text: "", imageRefs: ancestor.resultImageIds },
      user
    );
    parentId = ancestor.parentSketchId;
  }
  return history.reverse();
}

function buildImageApiLabels(
  sourceImageIds: ID[],
  parentImageIds: ID[],
  attach: Sketch["attach"],
  boardSettings: RequestContext,
  baseImageId?: ID | null
): string {
  const lines: string[] = [];
  let index = 0;
  for (const id of sourceImageIds) {
    index++;
    lines.push(
      id === baseImageId
        ? `The ${ordinal(index)} attached image is the BASE IMAGE — use it as the starting point for this edit.`
        : parentImageIds.includes(id)
          ? `The ${ordinal(index)} attached image is a PREVIOUS GENERATED OUTPUT — use it as the image to edit.`
          : `The ${ordinal(index)} attached image is a SUBJECT REFERENCE — use its details as directed by the request.`
    );
  }
  const globals = buildRefLabels(attach, boardSettings, index);
  if (globals) lines.push(globals);
  return lines.join("\n");
}

async function composeImageApiRequest(
  input: ComposeInput
): Promise<ComposeResult> {
  const { sketch, chainSketches, boardSettings, capabilities, getImageBase64 } =
    input;
  const parent = sketch.parentSketchId
    ? chainSketches.find((s) => s.id === sketch.parentSketchId)
    : undefined;
  const parentImageIds = parent?.resultImageIds ?? [];
  const sourceImageIds = effectiveInputImages(sketch, parentImageIds);
  const baseImageId = sketch.editSourceImageId ?? sketch.markup?.baseImageId;
  const user = buildUserMessage(sketch, boardSettings, false);
  const imageRefs = [...sourceImageIds, ...user.imageRefs];
  validateImageCount(imageRefs.length, capabilities);
  const promptParts = [
    !baseImageId && sourceImageIds.some((id) => parentImageIds.includes(id))
      ? "[PREVIOUS OUTPUTS]\nUse the attached previous output images as the starting point for this edit."
      : "",
    buildImageApiLabels(
      sourceImageIds,
      parentImageIds,
      sketch.attach,
      boardSettings,
      baseImageId
    ),
    user.text
  ].filter(Boolean);
  const prompt = promptParts.join("\n\n");
  if (prompt.length > 32_000)
    throw new Error(
      "The composed prompt, including style context and reference labels, exceeds 32,000 characters."
    );

  // Keep bytes out of the snapshot by adding them only to the outgoing body.
  const parameters = {
    model: sketch.modelId,
    prompt,
    ...imageRequestOptions(sketch, capabilities, imageRefs.length > 0)
  };
  const body: ImageGenerationRequest = { ...parameters };
  if (sketch.markup) {
    if (!capabilities.advanced.markup)
      throw new Error(
        "Markup edits are not confirmed by this OpenRouter endpoint."
      );
    if (body.output_format === "gif")
      throw new Error(
        "GIF with markup is not confirmed by this OpenRouter endpoint."
      );
    if (imageRefs[0] !== sketch.markup.baseImageId)
      throw new Error(
        "Markup must match the first input image. Select its original base image."
      );
    body.markup = {
      type: "image_url",
      image_url: { url: await getImageBase64(sketch.markup.imageId) }
    };
  }
  if (imageRefs.length > 0) {
    const inputReferences = [];
    for (const id of imageRefs) {
      inputReferences.push({
        type: "image_url" as const,
        image_url: { url: await getImageBase64(id) }
      });
    }
    body.input_references = inputReferences;
  }

  const snapshotMessages: SketchRequestSnapshot["messages"] = [
    { role: "user", text: prompt, imageRefs }
  ];
  const snapshotRequest: NonNullable<SketchRequestSnapshot["image_request"]> = {
    ...parameters,
    ...(sketch.markup ? { markupImageId: sketch.markup.imageId } : {}),
    imageRefs
  };

  return {
    body,
    generationApi: "images",
    snapshot: {
      api: "images",
      model: sketch.modelId,
      modalities: ["image"],
      image_request: snapshotRequest,
      stream: body.stream,
      messages: snapshotMessages
    },
    inputImageCount: imageRefs.length
  };
}

export async function composeRequest(
  input: ComposeInput
): Promise<ComposeResult> {
  const { sketch, chainSketches, boardSettings, capabilities, getImageBase64 } =
    input;
  if (!sketch.prompt.trim())
    throw new Error("Enter a prompt before generating.");
  if (
    sketch.parentSketchId &&
    !chainSketches.find((item) => item.id === sketch.parentSketchId)
      ?.resultImageIds.length
  )
    throw new Error(
      "The previous output is unavailable. Reload the board before refining."
    );
  if (capabilities.generationApi === "images") {
    return composeImageApiRequest(input);
  }
  if (
    sketch.referenceImageIds?.length ||
    sketch.editSourceImageId ||
    sketch.markup
  )
    throw new Error(
      "This sketch uses Image API references or markup. Reload the model catalog before generating."
    );
  if (unsupportedOutputReset(sketch, capabilities))
    throw new Error(
      "The saved output settings require the Image API. Reload the model catalog or reset unavailable settings before generating."
    );
  const {
    conversational,
    maxInputImages,
    outputModalities,
    supportsImageConfig
  } = capabilities;
  const current = buildUserMessage(sketch, boardSettings, conversational);
  if (sketch.parentSketchId !== null && !conversational) {
    const parent = chainSketches.find((s) => s.id === sketch.parentSketchId);
    current.imageRefs.unshift(...(parent?.resultImageIds ?? []));
  }
  if (current.imageRefs.length > maxInputImages) {
    validateImageCount(current.imageRefs.length, capabilities);
  }
  const snapshotMessages = [
    ...(conversational && sketch.parentSketchId !== null
      ? buildChatHistory(
          sketch,
          chainSketches,
          boardSettings,
          maxInputImages - current.imageRefs.length
        )
      : []),
    current
  ];
  const inputImageCount = snapshotMessages.reduce(
    (count, message) => count + message.imageRefs.length,
    0
  );
  validateImageCount(inputImageCount, capabilities);

  const messages: ChatMessage[] = [];
  for (const message of snapshotMessages) {
    const content: ContentPart[] = message.text
      ? [{ type: "text", text: message.text }]
      : [];
    for (const id of message.imageRefs) {
      content.push({
        type: "image_url",
        image_url: { url: await getImageBase64(id) }
      });
    }
    messages.push({ role: message.role, content });
  }

  const streamRequested =
    capabilities.supportsStreaming && sketch.streamEnabled;

  const body: CompletionRequest = {
    model: sketch.modelId,
    messages,
    modalities: outputModalities,
    stream: streamRequested,
    usage: { include: true }
  };

  if (supportsImageConfig) {
    const imageConfig: NonNullable<CompletionRequest["image_config"]> = {};
    const aspectRatio = effectiveOption(
      sketch.aspectRatio,
      capabilities.aspectRatios
    );
    if (aspectRatio) imageConfig.aspect_ratio = aspectRatio;
    const imageSize = effectiveOption(
      sketch.imageSize,
      capabilities.imageSizes
    );
    if (imageSize) imageConfig.image_size = imageSize;
    if (sketch.quality && capabilities.quality.includes(sketch.quality)) {
      imageConfig.quality = sketch.quality;
    }
    if (
      sketch.background &&
      capabilities.background.includes(sketch.background)
    ) {
      imageConfig.background = sketch.background;
    }
    body.image_config = imageConfig;
  }

  if (sketch.reasoningEffort && supportsReasoningEffort(capabilities)) {
    body.reasoning = { effort: sketch.reasoningEffort };
  }

  const snapshot: SketchRequestSnapshot = {
    api: "chat",
    model: sketch.modelId,
    modalities: body.modalities,
    image_config: body.image_config,
    ...(body.reasoning ? { reasoning: body.reasoning } : {}),
    stream: streamRequested,
    messages: snapshotMessages
  };

  return { body, generationApi: "chat", snapshot, inputImageCount };
}

/** Produce elided JSON for the view-source panel (no base64, no key). */
export function elidedRequestJson(snapshot: SketchRequestSnapshot): string {
  if (snapshot.api === "images" && snapshot.image_request) {
    const request = snapshot.image_request;
    return JSON.stringify(
      {
        model: request.model,
        prompt: request.prompt,
        ...(request.n !== undefined ? { n: request.n } : {}),
        ...(request.resolution ? { resolution: request.resolution } : {}),
        ...(request.aspect_ratio ? { aspect_ratio: request.aspect_ratio } : {}),
        ...(request.quality ? { quality: request.quality } : {}),
        ...(request.output_format
          ? { output_format: request.output_format }
          : {}),
        ...(request.background ? { background: request.background } : {}),
        ...(request.output_compression !== undefined
          ? { output_compression: request.output_compression }
          : {}),
        ...(request.seed !== undefined ? { seed: request.seed } : {}),
        ...(request.size ? { size: request.size } : {}),
        ...(request.frame_count !== undefined
          ? { frame_count: request.frame_count }
          : {}),
        ...(request.frame_duration_ms !== undefined
          ? { frame_duration_ms: request.frame_duration_ms }
          : {}),
        ...(request.partial_images !== undefined
          ? { partial_images: request.partial_images }
          : {}),
        ...(request.provider ? { provider: request.provider } : {}),
        ...(request.markupImageId
          ? {
              markup: {
                type: "image_url",
                image_url: {
                  url: `data:image/png;base64,\u2026<imageId=${request.markupImageId}>`
                }
              }
            }
          : {}),
        ...(request.imageRefs.length > 0
          ? {
              input_references: request.imageRefs.map((id) => ({
                type: "image_url",
                image_url: {
                  url: `data:image/*;base64,\u2026<imageId=${id}>`
                }
              }))
            }
          : {}),
        stream: request.stream
      },
      null,
      2
    );
  }

  const display = {
    model: snapshot.model,
    modalities: snapshot.modalities,
    ...(snapshot.image_config ? { image_config: snapshot.image_config } : {}),
    ...(snapshot.reasoning ? { reasoning: snapshot.reasoning } : {}),
    ...(snapshot.provider ? { provider: snapshot.provider } : {}),
    messages: snapshot.messages.map((msg) => ({
      role: msg.role,
      content: [
        ...(msg.text ? [{ type: "text", text: msg.text }] : []),
        ...msg.imageRefs.map((id) => ({
          type: "image_url",
          image_url: { url: `data:image/*;base64,\u2026<imageId=${id}>` }
        }))
      ]
    })),
    stream: snapshot.stream,
    usage: { include: true }
  };
  return JSON.stringify(display, null, 2);
}
