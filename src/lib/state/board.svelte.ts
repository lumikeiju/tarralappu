import {
  loadBoard,
  patchBoard,
  patchPromptNote,
  saveChainCap
} from "../db/repo";
import {
  appendRefinement,
  deleteSketchesFrom,
  insertRows,
  isInFlight,
  patchSketch,
  recoverSketch,
  type NewRow,
  type SketchPatch
} from "../db/sketches";
import {
  prepareStoredImage,
  getDisplayImage,
  validateImageFile,
  blobToBase64,
  writeGlobalReference,
  type GlobalReferenceSlot
} from "../db/images";
import { DEFAULT_BOARD_ID } from "../db/schema";
import type {
  Board,
  Chain,
  Sketch,
  BoardSettings,
  ID,
  PromptNote,
  StoredImage,
  SketchRequestSnapshot
} from "../db/schema";
import { newId } from "../util/id";
import {
  resolveAllCapabilities,
  resolveCapabilities,
  advancedCapabilities,
  isGptImage26
} from "../openrouter/capabilities";
import {
  listImageModels,
  listImageModelCapabilities,
  chatCompletion,
  chatCompletionStream,
  imageGeneration,
  imageGenerationStream,
  ImageResponseError,
  OpenRouterApiError,
  humanizeError,
  rawErrorDetails,
  fetchGenerationCost,
  listImageModelEndpoints
} from "../openrouter/client";
import type {
  ModelCapabilities,
  CompletionResponse,
  CompletionUsage,
  CompletionImageItem
} from "../openrouter/types";
import { composeRequest, type RequestContext } from "../openrouter/compose";
import { copyOutputSettings } from "../openrouter/options";
import {
  addKnownCost,
  checkBudget,
  estimateCost,
  parseCostFromUsage
} from "../openrouter/cost";
import {
  requestRandomStyleGuide,
  completedStyleGuide
} from "../openrouter/styleGuide";
import {
  requestRandomPrompt,
  completedRandomPrompt,
  completedPromptBoardEntry
} from "../openrouter/randomPrompt";
import {
  rootRow,
  refinementDraft,
  forkRows,
  type ForkCount,
  type ForkKind
} from "./drafts";
import { embeddedImageBlob, rasterizeImage, validateMarkup } from "../db/media";
import { Queue } from "../queue/queue";
import { withGenerationLock } from "../queue/generationLock";
import { settings, auth } from "./settings.svelte";

// ── Reactive state ──────────────────────────────────────────────────────────

export const boardState = $state({
  board: null as Board | null,
  chains: [] as Chain[],
  sketches: [] as Sketch[],
  availableModels: [] as ModelCapabilities[],
  modelsLoading: false,
  modelsError: null as string | null
});

// Live partial-image preview data URLs per sketch, only populated while a
// streamed (`stream: true`) generation is in flight. Not persisted — cleared
// as soon as the job finishes (success or error), since the final images end
// up in `Sketch.resultImageIds` via IndexedDB like any other generation.
export const streamingPreviews = $state<Record<ID, string[]>>({});
const costReservations = $state<Record<ID, number>>({});
export const randomTextGeneration = $state({ inProgress: false });
const endpointLoads = new Map<string, Promise<void>>();

export function loadImageEndpoints(
  modelId: string,
  refresh = false
): Promise<void> {
  if (!isGptImage26(modelId)) return Promise.resolve();
  const existing = endpointLoads.get(modelId);
  if (existing && !refresh) return existing;
  const caps = capabilitiesFor(modelId);
  if (!caps) return Promise.resolve();
  caps.advanced = { ...caps.advanced, pending: true, error: null };
  const load = (async () => {
    try {
      const response = await listImageModelEndpoints(modelId);
      const endpoint = response.endpoints.find(
        (item) => item?.provider_slug === "openai"
      );
      if (!endpoint)
        throw new Error("No eligible OpenAI image endpoint is available.");
      const resolved = resolveCapabilities(
        {
          id: caps.id,
          name: caps.name,
          pricing: caps.pricing,
          architecture: {
            input_modalities: ["text", "image"],
            output_modalities: caps.outputModalities
          }
        },
        {
          id: caps.id,
          name: caps.name,
          architecture: {
            input_modalities: ["text", "image"],
            output_modalities: caps.outputModalities
          },
          supported_parameters: endpoint.supported_parameters,
          supports_streaming: endpoint.supports_streaming,
          endpoints: ""
        }
      );
      Object.assign(caps, resolved, {
        advanced: advancedCapabilities(endpoint)
      });
    } catch (error) {
      caps.advanced = {
        ...caps.advanced,
        pending: false,
        error: error instanceof Error ? error.message : String(error)
      };
    }
  })();
  endpointLoads.set(modelId, load);
  return load;
}

// ── Derived ─────────────────────────────────────────────────────────────────

// Share indexes across mounted rows. Editing one prompt should not require
// every card to walk the entire board to find its parent or cost total.
const sketchesByChain = $derived.by(() => {
  const rows = Map.groupBy(boardState.sketches, (sketch) => sketch.chainId);
  for (const row of rows.values()) row.sort((a, b) => a.order - b.order);
  return rows;
});
const sketchesById = $derived(
  new Map(boardState.sketches.map((sketch) => [sketch.id, sketch]))
);
const modelsById = $derived(
  new Map(boardState.availableModels.map((model) => [model.id, model]))
);

export function getChainsOrdered(): Chain[] {
  return [...boardState.chains].sort((a, b) => a.order - b.order);
}

export function sketchesForChain(chainId: ID): Sketch[] {
  return sketchesByChain.get(chainId) ?? [];
}

export function getSketchById(id: ID): Sketch | undefined {
  return sketchesById.get(id);
}

export function getChainById(id: ID): Chain | undefined {
  return boardState.chains.find((c) => c.id === id);
}

export function capabilitiesFor(
  modelId: string
): ModelCapabilities | undefined {
  return modelsById.get(modelId);
}

const sessionCostTotal = $derived(
  (boardState.board?.styleGuideCostUsd ?? 0) +
    (boardState.board?.randomPromptCostUsd ?? 0) +
    boardState.sketches.reduce((sum, s) => sum + (s.costActualUsd ?? 0), 0)
);
const sessionBudgetUsed = $derived(
  sessionCostTotal +
    Object.values(costReservations).reduce((sum, cost) => sum + cost, 0)
);

export function getSessionCostTotal(): number {
  return sessionCostTotal;
}

export function getSessionBudgetUsed(): number {
  return sessionBudgetUsed;
}

export function chainCostTotal(chainId: ID): number {
  return sketchesForChain(chainId).reduce(
    (sum, s) => sum + (s.costActualUsd ?? 0),
    0
  );
}

// ── Queue ────────────────────────────────────────────────────────────────────

const queue = new Queue(settings.concurrency);
const deletingSketches = new Set<ID>();
const ownedGenerations = new Set<ID>();
export const observedGenerations = $state<Record<ID, boolean>>({});

$effect.root(() => {
  $effect(() => {
    queue.concurrency = settings.concurrency;
  });
});

// ── Init ─────────────────────────────────────────────────────────────────────

export async function initBoard(): Promise<void> {
  Object.assign(boardState, await loadBoard());
  for (const sketch of boardState.sketches) {
    if (isInFlight(sketch)) void observeGeneration(sketch);
  }

  // Load models in background (no key needed)
  void loadAvailableModels();
}

/** Wait outside the IndexedDB transaction so a job running in another tab
 * can keep saving its results. A browser close releases its lock, too. */
async function observeGeneration(
  sketch: Sketch,
  interruptedMessage?: string
): Promise<void> {
  const { id } = sketch;
  observedGenerations[id] = true;
  try {
    await withGenerationLock(id, "observe", async () => {
      const latest = await recoverSketch(id, interruptedMessage);
      const index = boardState.sketches.findIndex((s) => s.id === id);
      if (index < 0) return;
      if (latest) boardState.sketches[index] = latest;
      else removeFromBoard(sketch.chainId, sketch.order);
    });
  } catch (error) {
    sketch.status = "error";
    sketch.error = `Could not restore this sketch. Reload the board. ${humanizeError(error)}`;
  } finally {
    delete observedGenerations[id];
  }
}

export async function loadAvailableModels(): Promise<void> {
  boardState.modelsLoading = true;
  boardState.modelsError = null;
  try {
    const [res, discovery] = await Promise.all([
      listImageModels(),
      // Real capability data (aspect ratios, sizes, max input images) from
      // OpenRouter's dedicated Image API. Best-effort: if it fails, fall
      // back to conservative per-model defaults marked "estimated".
      listImageModelCapabilities().catch(() => ({ data: [] }))
    ]);
    boardState.availableModels = resolveAllCapabilities(
      res?.data,
      discovery?.data ?? []
    );
    endpointLoads.clear();
  } catch (e) {
    boardState.modelsError = e instanceof Error ? e.message : String(e);
  } finally {
    boardState.modelsLoading = false;
  }
}

// ── Board settings mutations ─────────────────────────────────────────────────

export async function updateStyleDoc(styleDoc: string): Promise<void> {
  if (!boardState.board) return;
  boardState.board.settings.styleDoc = styleDoc;
  await persistBoardSettings({ styleDoc });
}

export async function updateSessionCap(cap: number | null): Promise<void> {
  const board = boardState.board;
  if (!board) return;
  const previous = board.settings.sessionCostCapUsd;
  board.settings.sessionCostCapUsd = cap;
  try {
    await persistBoardSettings({ sessionCostCapUsd: cap });
  } catch (error) {
    if (board.settings.sessionCostCapUsd === cap)
      board.settings.sessionCostCapUsd = previous;
    throw error;
  }
}

function persistBoardSettings(updates: Partial<BoardSettings>): Promise<void> {
  return patchBoard(DEFAULT_BOARD_ID, {
    settings: $state.snapshot(updates)
  });
}

export async function updateGlobalReference(
  slot: GlobalReferenceSlot,
  file: File | null
): Promise<void> {
  const board = boardState.board;
  if (!board) throw new Error("The board is no longer available.");
  board.settings[slot] = await writeGlobalReference(board.id, slot, file);
}

type RandomTextOptions = {
  signal?: AbortSignal;
};

async function resolveAttemptCost(
  usage: CompletionUsage | undefined,
  generationId: string,
  apiKey: string,
  signal?: AbortSignal
): Promise<number | null> {
  const cost = parseCostFromUsage(usage);
  return cost === null && generationId && apiKey === auth.apiKey
    ? fetchGenerationCost(generationId, apiKey, signal)
    : cost;
}

function hasAttemptDetails(
  error: unknown
): error is ImageResponseError | OpenRouterApiError {
  return (
    error instanceof ImageResponseError ||
    (error instanceof OpenRouterApiError &&
      (error.inBand || !!error.generationId || !!error.usage))
  );
}

async function generateRandomText(
  target:
    | { kind: "styleGuide" }
    | { kind: "prompt"; noteId: ID }
    | { kind: "sketch"; sketchId: ID },
  options: RandomTextOptions
): Promise<{ costUsd: number | null }> {
  const board = boardState.board;
  const apiKey = auth.apiKey;
  if (!board) throw new Error("The board is not loaded.");
  if (!apiKey) throw new Error("Connect an OpenRouter API key to use Random.");
  if (
    target.kind === "prompt" &&
    !board.settings.promptNotes?.some((note) => note.id === target.noteId)
  ) {
    throw new Error("The prompt note no longer exists.");
  }
  const targetSketch =
    target.kind === "sketch" ? getSketchById(target.sketchId) : undefined;
  if (
    target.kind === "sketch" &&
    (!targetSketch ||
      (targetSketch.status !== "draft" && targetSketch.status !== "error"))
  ) {
    throw new Error("Random requires an editable draft or errored sketch.");
  }
  const originalPrompt = targetSketch?.prompt;
  if (randomTextGeneration.inProgress)
    throw new Error("Another Random text request is already running.");
  options.signal?.throwIfAborted();
  checkBudget(
    "Session",
    board.settings.sessionCostCapUsd,
    getSessionBudgetUsed(),
    null
  );
  const costKey =
    target.kind === "styleGuide" ? "styleGuideCostUsd" : "randomPromptCostUsd";
  const unknownCostKey =
    target.kind === "styleGuide"
      ? "styleGuideUnreportedCosts"
      : "randomPromptUnreportedCosts";
  randomTextGeneration.inProgress = true;
  let costRecorded = false;
  async function recordRandomCost(
    response: Pick<CompletionResponse, "id" | "usage">,
    currentBoard: Board,
    credential: string
  ): Promise<number | null> {
    const costUsd = await resolveAttemptCost(
      response.usage,
      response.id,
      credential,
      options.signal
    );
    const field = costUsd === null ? unknownCostKey : costKey;
    currentBoard[field] = (currentBoard[field] ?? 0) + (costUsd ?? 1);
    await patchBoard(currentBoard.id, { [field]: currentBoard[field] });
    costRecorded = true;
    return costUsd;
  }
  try {
    const response =
      target.kind === "styleGuide"
        ? await requestRandomStyleGuide(apiKey, options.signal)
        : await requestRandomPrompt(
            apiKey,
            options.signal,
            target.kind === "prompt"
              ? "promptBoard"
              : targetSketch?.parentSketchId
                ? "refinement"
                : "generation"
          );
    const costUsd = await recordRandomCost(response, board, apiKey);
    options.signal?.throwIfAborted();
    if (target.kind === "styleGuide") {
      const styleDoc = completedStyleGuide(response);
      const previous = board.settings.styleDoc;
      try {
        await updateStyleDoc(styleDoc);
      } catch (error) {
        if (board.settings.styleDoc === styleDoc) {
          board.settings.styleDoc = previous;
        }
        throw error;
      }
    } else if (target.kind === "sketch") {
      const prompt = completedRandomPrompt(response);
      const sketch = getSketchById(target.sketchId);
      if (
        !sketch ||
        (sketch.status !== "draft" && sketch.status !== "error") ||
        sketch.prompt !== originalPrompt
      ) {
        throw new Error(
          "The sketch was removed or changed before Random completed. Its prompt was not replaced."
        );
      }
      const previousPrompt = sketch.prompt;
      try {
        await updateSketch(sketch.id, { prompt });
      } catch (error) {
        if (sketch.prompt === prompt) sketch.prompt = previousPrompt;
        throw error;
      }
    } else {
      const { name, prompt: text } = completedPromptBoardEntry(response);
      const note = board.settings.promptNotes?.find(
        (note) => note.id === target.noteId
      );
      if (!note) {
        throw new Error(
          "The prompt note was removed before generation completed."
        );
      }
      const previous = note.text;
      const previousName = note.name;
      const updates = {
        text,
        ...(!note.name.trim() ? { name } : {})
      };
      try {
        await updatePromptNote(target.noteId, updates);
      } catch (error) {
        if (note.text === text) {
          note.text = previous;
          note.name = previousName;
        }
        throw error;
      }
    }
    return { costUsd };
  } catch (error) {
    if (!costRecorded && hasAttemptDetails(error)) {
      await recordRandomCost(
        { id: error.generationId, usage: error.usage },
        board,
        apiKey
      );
    }
    if (
      !costRecorded &&
      ((error instanceof DOMException && error.name === "AbortError") ||
        error instanceof TypeError ||
        error instanceof SyntaxError)
    ) {
      board[unknownCostKey] = (board[unknownCostKey] ?? 0) + 1;
      await patchBoard(board.id, { [unknownCostKey]: board[unknownCostKey] });
    }
    throw error;
  } finally {
    randomTextGeneration.inProgress = false;
  }
}

export function generateRandomStyleGuide(
  options: RandomTextOptions = {}
): Promise<{ costUsd: number | null }> {
  return generateRandomText({ kind: "styleGuide" }, options);
}

export function generateRandomPrompt(
  noteId: ID,
  options: RandomTextOptions = {}
): Promise<{ costUsd: number | null }> {
  return generateRandomText({ kind: "prompt", noteId }, options);
}

export function generateRandomSketchPrompt(
  sketchId: ID,
  options: RandomTextOptions = {}
): Promise<{ costUsd: number | null }> {
  return generateRandomText({ kind: "sketch", sketchId }, options);
}

// ── Prompt board (scratchpad notes) ──────────────────────────────────────────

/** Add a new blank prompt note to the Prompt Board shelf. */
export async function addPromptNote(): Promise<ID> {
  const board = boardState.board;
  if (!board) throw new Error("The board is not loaded.");
  if (!board.settings.promptNotes) board.settings.promptNotes = [];
  const id = newId();
  board.settings.promptNotes.push({ id, name: "", text: "" });
  try {
    await persistBoardSettings({ promptNotes: board.settings.promptNotes });
    return id;
  } catch (error) {
    board.settings.promptNotes = board.settings.promptNotes.filter(
      (note) => note.id !== id
    );
    throw error;
  }
}

export async function updatePromptNote(
  id: ID,
  updates: Partial<Pick<PromptNote, "name" | "text">>
): Promise<void> {
  const board = boardState.board;
  if (!board) return;
  const note = board.settings.promptNotes?.find((n) => n.id === id);
  if (!note) return;
  Object.assign(note, updates);
  await patchPromptNote(board.id, id, updates);
}

export async function removePromptNote(id: ID): Promise<void> {
  const board = boardState.board;
  if (!board) return;
  const notes = board.settings.promptNotes;
  const index = notes?.findIndex((note) => note.id === id) ?? -1;
  if (index === -1) return;
  const [removed] = notes.splice(index, 1);
  try {
    await persistBoardSettings({ promptNotes: notes });
  } catch (error) {
    notes.splice(index, 0, removed);
    throw error;
  }
}

export async function togglePinnedModel(modelId: string): Promise<void> {
  const board = boardState.board;
  if (!board) return;
  const pinnedModelIds = board.settings.pinnedModelIds ?? [];
  board.settings.pinnedModelIds = pinnedModelIds.includes(modelId)
    ? pinnedModelIds.filter((id) => id !== modelId)
    : [...pinnedModelIds, modelId];
  const updated = board.settings.pinnedModelIds;
  try {
    await persistBoardSettings({ pinnedModelIds: updated });
  } catch (error) {
    if (board.settings.pinnedModelIds === updated)
      board.settings.pinnedModelIds = pinnedModelIds;
    throw error;
  }
}

/** Publish the new rows to the UI only after the entire batch commits. */
async function createRows(rows: NewRow[]): Promise<void> {
  await insertRows(rows);
  for (const row of rows) {
    boardState.chains.push(row.chain);
    boardState.sketches.push(...row.sketches);
  }
}

export async function sendPromptsToModels(
  prompts: string[],
  modelIds: string[]
): Promise<void> {
  const settings = boardState.board?.settings;
  if (!settings) throw new Error("The board is not loaded.");
  await createRows(
    prompts.flatMap((prompt) =>
      modelIds.map((modelId) => rootRow(prompt, modelId, settings))
    )
  );
}

export async function updateChainCap(
  chainId: ID,
  cap: number | null
): Promise<void> {
  const chain = getChainById(chainId);
  if (!chain) return;
  const previous = chain.chainCostCapUsd;
  chain.chainCostCapUsd = cap;
  try {
    await saveChainCap(chain.id, cap);
  } catch (error) {
    if (chain.chainCostCapUsd === cap) chain.chainCostCapUsd = previous;
    throw error;
  }
}

export async function createRootSketch(
  prompt: string,
  modelId: string
): Promise<Sketch> {
  const settings = boardState.board?.settings;
  if (!settings) throw new Error("The board is not loaded.");
  const row = rootRow(prompt, modelId, settings);
  await createRows([row]);
  return row.sketches[0]!;
}

/** Create a refinement draft sketch at the end of a chain. */
export async function createRefinementSketch(
  parentSketchId: ID
): Promise<Sketch> {
  const parent = getSketchById(parentSketchId);
  if (!parent) throw new Error("Parent sketch not found");
  if (parent.status !== "done") {
    throw new Error("Only completed sketches can be refined");
  }
  const chain = getChainById(parent.chainId);
  if (!chain) throw new Error("Chain not found");
  const chainSketches = sketchesForChain(chain.id);
  if (chainSketches.at(-1)?.id !== parent.id) {
    throw new Error("Only the latest sketch in a chain can be refined");
  }
  const sketch = refinementDraft(chain, parent);
  await appendRefinement(sketch);
  boardState.sketches.push(sketch);
  return sketch;
}

// ── Sketch mutations ─────────────────────────────────────────────────────────

export async function updateSketch(
  sketchId: ID,
  updates: SketchPatch
): Promise<void> {
  const sketch = getSketchById(sketchId);
  if (!sketch) throw new Error("The sketch is no longer available.");
  if (sketch.status === "done")
    throw new Error("Completed sketches cannot be edited.");
  Object.assign(sketch, updates);
  await patchSketch(
    sketchId,
    $state.snapshot(updates),
    [],
    ownedGenerations.has(sketchId) ? "generation" : "edit"
  );
}

function editableSketch(id: ID): Sketch {
  const sketch = getSketchById(id);
  if (!sketch || (sketch.status !== "draft" && sketch.status !== "error"))
    throw new Error("The sketch is no longer editable.");
  return sketch;
}

type SketchReferenceUpdates = Partial<
  Pick<
    Sketch,
    | "referenceImageIds"
    | "editSourceImageId"
    | "markup"
    | "outputFormat"
    | "imageOptions"
  >
>;

async function updateSketchReferences(
  sketchId: ID,
  updates: SketchReferenceUpdates,
  additions: StoredImage[] = []
): Promise<void> {
  const sketch = editableSketch(sketchId);
  await patchSketch(sketchId, $state.snapshot(updates), additions);
  Object.assign(sketch, updates);
}

export async function reorderSketchReferences(
  sketchId: ID,
  referenceImageIds: ID[]
): Promise<void> {
  const previous = editableSketch(sketchId).referenceImageIds ?? [];
  if (
    previous.length !== referenceImageIds.length ||
    !previous.every((id) => referenceImageIds.includes(id))
  )
    throw new Error("The reference list changed. Try moving the image again.");
  await updateSketchReferences(sketchId, { referenceImageIds });
}

function sketchWithReferenceSpace(sketchId: ID): Sketch {
  const sketch = editableSketch(sketchId);
  const caps = capabilitiesFor(sketch.modelId);
  if (
    caps?.generationApi !== "images" ||
    (sketch.referenceImageIds?.length ?? 0) >= caps.maxInputImages
  )
    throw new Error("The reference-image limit is reached.");
  return sketch;
}

export async function addSketchReference(
  sketchId: ID,
  blob: Blob,
  derivedFromImageId?: ID
): Promise<void> {
  sketchWithReferenceSpace(sketchId);
  if (blob instanceof File) {
    const error = validateImageFile(blob);
    if (error) throw new Error(error);
  }
  const image = await prepareStoredImage(blob, "reference");
  const sketch = sketchWithReferenceSpace(sketchId);
  if (derivedFromImageId) image.derivedFromImageId = derivedFromImageId;
  await updateSketchReferences(
    sketchId,
    {
      referenceImageIds: [...(sketch.referenceImageIds ?? []), image.id],
      ...(derivedFromImageId
        ? {
            editSourceImageId: image.id,
            markup: undefined,
            outputFormat: "png",
            imageOptions: {
              ...sketch.imageOptions,
              frameCount: null,
              frameDurationMs: null
            }
          }
        : {})
    },
    [image]
  );
}

export async function removeSketchReference(
  sketchId: ID,
  imageId: ID
): Promise<void> {
  const sketch = editableSketch(sketchId);
  if (!(sketch.referenceImageIds ?? []).includes(imageId))
    throw new Error("This reference is not attached to the sketch.");
  const wasEditSource = sketch.editSourceImageId === imageId;
  await updateSketchReferences(sketchId, {
    referenceImageIds: (sketch.referenceImageIds ?? []).filter(
      (id) => id !== imageId
    ),
    ...(wasEditSource ? { editSourceImageId: null, markup: undefined } : {})
  });
}

export async function selectEditSource(
  sketchId: ID,
  imageId: ID | null
): Promise<void> {
  const sketch = editableSketch(sketchId);
  if (sketch.editSourceImageId === imageId) return;
  await updateSketchReferences(sketchId, {
    editSourceImageId: imageId,
    markup: undefined
  });
}

export async function clearMarkup(sketchId: ID): Promise<void> {
  await updateSketchReferences(sketchId, { markup: undefined });
}

export async function attachMarkup(
  sketchId: ID,
  baseImageId: ID,
  blob: Blob
): Promise<void> {
  const sketch = editableSketch(sketchId);
  if (!capabilitiesFor(sketch.modelId)?.advanced.markup)
    throw new Error(
      "OpenRouter has not confirmed markup support for this endpoint."
    );
  const base = await getDisplayImage(baseImageId);
  await validateMarkup(blob, base);
  const markup = await prepareStoredImage(blob, "markup");
  if (editableSketch(sketchId).editSourceImageId !== baseImageId)
    throw new Error(
      "The selected edit source changed. Select it again before adding markup."
    );
  await updateSketchReferences(
    sketchId,
    {
      markup: { imageId: markup.id, baseImageId }
    },
    [markup]
  );
}

export async function extractRasterReference(
  sketchId: ID,
  imageId: ID
): Promise<void> {
  const image = await getDisplayImage(imageId);
  await addSketchReference(
    sketchId,
    image.poster ?? (await rasterizeImage(image.blob)),
    imageId
  );
}

// ── Submit ────────────────────────────────────────────────────────────────────

export async function submitSketch(sketchId: ID): Promise<void> {
  const sketch = getSketchById(sketchId);
  const board = boardState.board;
  if (
    !board ||
    !sketch ||
    (sketch.status !== "draft" && sketch.status !== "error") ||
    deletingSketches.has(sketchId)
  )
    return;
  if (!sketch.prompt.trim())
    throw new Error("Enter a prompt before generating.");
  if (!auth.apiKey)
    throw new Error("Connect an OpenRouter API key before generating.");

  // A waiting job must never silently use replacement images, text, or credentials.
  const { styleDoc, styleRefImageId, layoutRefImageId } = board.settings;
  const boardSettings = { styleDoc, styleRefImageId, layoutRefImageId };
  const keyRevision = auth.revision;
  // Freeze the visible draft immediately, before acquiring the browser lock.
  const queued = {
    prompt: sketch.prompt,
    attach: sketch.attach,
    ...copyOutputSettings(sketch),
    status: "queued" as const,
    error: null,
    errorRaw: null,
    costEstimateUsd: null
  };
  Object.assign(sketch, queued);
  try {
    const acquired = await withGenerationLock(sketchId, "submit", async () => {
      if (
        deletingSketches.has(sketchId) ||
        getSketchById(sketchId)?.status !== "queued"
      )
        return;
      ownedGenerations.add(sketchId);
      try {
        // Retry failed draft writes along with the queued status.
        await patchSketch(sketchId, $state.snapshot(queued));
        if (deletingSketches.has(sketchId) || !getSketchById(sketchId)) return;
        await queue.enqueue({
          id: sketchId,
          run: (signal) =>
            runGeneration(sketchId, signal, keyRevision, boardSettings)
        });
      } finally {
        ownedGenerations.delete(sketchId);
      }
    });
    if (!acquired) void observeGeneration(sketch);
  } catch (error) {
    if (deletingSketches.has(sketchId) || !getSketchById(sketchId)) return;
    // Even when storage itself is unavailable, leave the local draft retryable.
    Object.assign(sketch, {
      status: "error",
      error: humanizeError(error),
      errorRaw: null
    });
    throw error;
  }
}

async function recordGenerationAttempt(
  sketch: Sketch,
  response: Pick<CompletionResponse, "id" | "usage" | "imageMetadata">,
  snapshot: SketchRequestSnapshot,
  apiKey: string,
  signal: AbortSignal
): Promise<void> {
  const attemptCost = await resolveAttemptCost(
    response.usage,
    response.id,
    apiKey,
    signal
  );
  signal.throwIfAborted();
  delete costReservations[sketch.id];
  await updateSketch(sketch.id, {
    costActualUsd: addKnownCost(sketch.costActualUsd, attemptCost),
    costUnreported: !!sketch.costUnreported || attemptCost === null,
    generationId: response.id || sketch.generationId,
    requestSnapshot: snapshot,
    resultMetadata: response.imageMetadata
  });
}

async function runGeneration(
  sketchId: ID,
  signal: AbortSignal,
  keyRevision: number,
  boardSettings: RequestContext
): Promise<void> {
  const sketch = getSketchById(sketchId);
  if (!sketch) return;
  const chain = getChainById(sketch.chainId);
  const board = boardState.board;
  if (!chain || !board)
    throw new Error("The sketch's chain is no longer available.");
  const apiKey = auth.apiKey;
  let requestSnapshot: SketchRequestSnapshot | null = null;
  let requestStarted = false;
  let responseReceived = false;
  try {
    if (!apiKey || auth.revision !== keyRevision)
      throw new Error("The API key changed. Review the sketch and retry.");
    await updateSketch(sketchId, { status: "generating" });
    signal.throwIfAborted();
    await loadImageEndpoints(chain.modelId);
    signal.throwIfAborted();
    const capabilities = capabilitiesFor(chain.modelId);
    if (!capabilities) throw new Error("Model capabilities unknown.");
    if (
      isGptImage26(chain.modelId) &&
      (!capabilities.advanced.endpoint || capabilities.advanced.error)
    ) {
      throw new Error(
        capabilities.advanced.error ??
          "Sunburst image endpoint capabilities could not be confirmed."
      );
    }
    const chainSketches = sketchesForChain(sketch.chainId);

    const composed = await composeRequest({
      sketch,
      chainSketches,
      boardSettings,
      capabilities,
      getImageBase64: async (id) => {
        signal.throwIfAborted();
        const stored = await getDisplayImage(id);
        if (!["image/png", "image/jpeg", "image/webp"].includes(stored.mime)) {
          throw new Error(
            "Edit inputs must be raster PNG, JPEG, or WebP. Extract a GIF still frame or rasterize SVG explicitly first."
          );
        }
        const url = await blobToBase64(stored.blob);
        if (url.length > 20_971_520)
          throw new Error(
            "This reference exceeds the upstream JSON image limit after base64 encoding. Use a smaller image."
          );
        return url;
      }
    });
    requestSnapshot = composed.snapshot;

    const estimate = estimateCost(
      capabilities,
      composed.inputImageCount,
      sketch.outputCount ?? 1
    );
    await updateSketch(sketchId, { costEstimateUsd: estimate });
    signal.throwIfAborted();
    if (auth.revision !== keyRevision)
      throw new Error("The API key changed. Review the sketch and retry.");
    // Check current limits and reserve without yielding to other jobs.
    checkBudget(
      "Session",
      board.settings.sessionCostCapUsd,
      getSessionBudgetUsed(),
      estimate
    );
    if (chain.chainCostCapUsd !== null) {
      const reserved = Object.entries(costReservations).reduce(
        (sum, [id, value]) =>
          sum + (getSketchById(id)?.chainId === chain.id ? value : 0),
        0
      );
      checkBudget(
        "Chain",
        chain.chainCostCapUsd,
        chainCostTotal(chain.id) + reserved,
        estimate
      );
    }
    if (estimate !== null) costReservations[sketchId] = estimate;

    const onImages = (images: CompletionImageItem[]) => {
      if (!signal.aborted)
        streamingPreviews[sketchId] = images.map((img) => img.image_url.url);
    };
    requestStarted = true;
    const response =
      composed.generationApi === "images"
        ? composed.body.stream
          ? await imageGenerationStream(composed.body, apiKey, signal, {
              onImages
            })
          : await imageGeneration(composed.body, apiKey, signal)
        : composed.body.stream
          ? await chatCompletionStream(composed.body, apiKey, signal, {
              onImages
            })
          : await chatCompletion(composed.body, apiKey, signal);

    responseReceived = true;
    await recordGenerationAttempt(
      sketch,
      response,
      composed.snapshot,
      apiKey,
      signal
    );

    if (!response.choices?.[0]?.message?.images?.length) {
      await updateSketch(sketchId, {
        status: "error",
        error: "Model returned no image. Try a different prompt or model.",
        errorRaw: null
      });
      return;
    }

    // Decode and validate the whole response before opening a write transaction.
    const images: StoredImage[] = [];
    const warnings: string[] = [];
    const expectedMime = (
      {
        png: "image/png",
        jpeg: "image/jpeg",
        webp: "image/webp",
        gif: "image/gif",
        svg: "image/svg+xml"
      } as Record<string, string>
    )[sketch.outputFormat ?? ""];
    for (const imgItem of response.choices[0].message.images) {
      signal.throwIfAborted();
      const blob = await embeddedImageBlob(imgItem?.image_url?.url);
      const stored = await prepareStoredImage(blob, "generated");
      images.push(stored);
      if (expectedMime && stored.mime !== expectedMime)
        warnings.push(
          `Requested ${sketch.outputFormat}, but the provider returned ${stored.mime}. The original output was preserved.`
        );
      if (stored.mime === "image/gif" && (stored.frameCount ?? 0) < 2)
        warnings.push(
          "The provider returned a static GIF, not a multi-frame animation."
        );
    }

    signal.throwIfAborted();
    const result = {
      status: "done" as const,
      resultImageIds: images.map((image) => image.id),
      error: null,
      errorRaw: null,
      resultWarning: warnings.length ? [...new Set(warnings)].join(" ") : null
    };
    await patchSketch(sketchId, result, images, "generation");
    Object.assign(sketch, result);
  } catch (e) {
    if (signal.aborted) return;
    let displayError: unknown = e;
    if (apiKey && requestSnapshot && hasAttemptDetails(e)) {
      try {
        await recordGenerationAttempt(
          sketch,
          { id: e.generationId, usage: e.usage },
          requestSnapshot,
          apiKey,
          signal
        );
      } catch (billingError) {
        if (signal.aborted) return;
        displayError = new Error(
          `${humanizeError(e)} Saving billing details failed: ${humanizeError(billingError)}`,
          { cause: billingError }
        );
      }
    }
    if (signal.aborted) return;
    await updateSketch(sketchId, {
      status: "error",
      error: humanizeError(displayError),
      errorRaw: rawErrorDetails(e),
      // If storing the attempt itself failed, retry its billing fields with
      // the error. The in-memory amount already includes this attempt.
      ...(responseReceived || hasAttemptDetails(e)
        ? {
            costActualUsd: sketch.costActualUsd,
            costUnreported: sketch.costUnreported,
            generationId: sketch.generationId,
            requestSnapshot: sketch.requestSnapshot,
            resultMetadata: sketch.resultMetadata
          }
        : {}),
      ...(requestStarted &&
      !responseReceived &&
      (e instanceof TypeError ||
        e instanceof SyntaxError ||
        (e instanceof DOMException && e.name === "AbortError"))
        ? { costUnreported: true }
        : {})
    });
  } finally {
    delete streamingPreviews[sketchId];
    delete costReservations[sketchId];
  }
}

// ── Trash (cascade) ───────────────────────────────────────────────────────────

function removeFromBoard(chainId: ID, fromOrder: number) {
  boardState.sketches = boardState.sketches.filter(
    (s) => s.chainId !== chainId || s.order < fromOrder
  );
  if (!sketchesForChain(chainId).length)
    boardState.chains = boardState.chains.filter((c) => c.id !== chainId);
}

export async function trashSketchesFrom(
  chainId: ID,
  fromOrder: number
): Promise<void> {
  const doomed = sketchesForChain(chainId).filter(
    (sketch) => sketch.order >= fromOrder
  );
  if (doomed.some((sketch) => observedGenerations[sketch.id]))
    throw new Error(
      "This sketch is active in another tab. Cancel it there or wait for it to finish."
    );
  const cancelled = new Set<ID>();
  for (const sketch of doomed) {
    deletingSketches.add(sketch.id);
    if (ownedGenerations.has(sketch.id)) cancelled.add(sketch.id);
    queue.cancel(sketch.id);
  }
  try {
    await deleteSketchesFrom(chainId, fromOrder, cancelled);
    removeFromBoard(chainId, fromOrder);
  } catch (error) {
    for (const sketch of doomed) {
      if (isInFlight(sketch))
        void observeGeneration(
          sketch,
          "Generation cancelled. The sketch could not be deleted."
        );
    }
    throw error;
  } finally {
    for (const sketch of doomed) deletingSketches.delete(sketch.id);
  }
}

// ── Forks ───────────────────────────────────────────────────────────────────

export async function forkSketch(
  sketchId: ID,
  kind: ForkKind,
  count: ForkCount
): Promise<void> {
  const selected = getSketchById(sketchId);
  if (!selected) throw new Error("Source sketch not found.");
  const row = $state.snapshot(sketchesForChain(selected.chainId));
  await createRows(forkRows(row, sketchId, kind, count));
}
