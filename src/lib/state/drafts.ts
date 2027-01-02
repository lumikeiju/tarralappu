import {
  DEFAULT_BOARD_ID,
  type BoardSettings,
  type Chain,
  type ID,
  type Sketch
} from "../db/schema";
import type { NewRow } from "../db/sketches";
import {
  copyGenerationSettings,
  copyRefinementSettings
} from "../openrouter/options";
import { newId } from "../util/id";

export type ForkCount = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10;
export type ForkKind = NonNullable<Chain["forkedFrom"]>["kind"];

function newChain(
  modelId: string,
  forkedFrom: Chain["forkedFrom"] = null
): Chain {
  return {
    id: newId(),
    boardId: DEFAULT_BOARD_ID,
    order: -1, // Allocated by insertRows.
    modelId,
    forkedFrom,
    chainCostCapUsd: null,
    createdAt: Date.now()
  };
}

/** Every editable draft starts without results, request history, or charges. */
function newDraft(chain: Chain, parent?: Sketch): Sketch {
  return {
    id: newId(),
    chainId: chain.id,
    modelId: chain.modelId,
    parentSketchId: parent?.id ?? null,
    order: parent ? parent.order + 1 : 0,
    prompt: "",
    attach: { styleDoc: false, styleRef: false, layoutRef: false },
    aspectRatio: "1:1",
    imageSize: "1K",
    quality: null,
    background: null,
    outputCount: 1,
    outputFormat: null,
    outputCompression: null,
    seed: null,
    streamEnabled: false,
    reasoningEffort: null,
    imageOptions: {},
    referenceImageIds: [],
    editSourceImageId: null,
    status: "draft",
    error: null,
    errorRaw: null,
    costEstimateUsd: null,
    costActualUsd: null,
    resultImageIds: [],
    requestSnapshot: null,
    createdAt: Date.now()
  };
}

export function rootRow(
  prompt: string,
  modelId: string,
  settings: BoardSettings
): NewRow {
  const chain = newChain(modelId);
  const sketch = newDraft(chain);
  sketch.prompt = prompt;
  sketch.attach = {
    styleDoc: !!settings.styleDoc.trim(),
    styleRef: !!settings.styleRefImageId,
    layoutRef: !!settings.layoutRefImageId
  };
  sketch.aspectRatio = settings.defaultAspectRatio ?? sketch.aspectRatio;
  sketch.imageSize = settings.defaultImageSize ?? sketch.imageSize;
  return { chain, sketches: [sketch] };
}

export function refinementDraft(chain: Chain, parent: Sketch): Sketch {
  return { ...newDraft(chain, parent), ...copyRefinementSettings(parent) };
}

/** Follow actual parents so a sibling or a gap in old row data cannot
 * quietly change the history copied into a new branch. */
function completedPath(source: Sketch, row: Sketch[]): Sketch[] {
  const byId = new Map(row.map((sketch) => [sketch.id, sketch]));
  const path: Sketch[] = [];
  let current: Sketch | undefined = source;
  while (current) {
    if (
      current.status !== "done" ||
      current.chainId !== source.chainId ||
      !byId.delete(current.id)
    )
      throw new Error("Forks require a completed chain path.");
    path.push(current);
    if (current.parentSketchId === null) break;
    current = byId.get(current.parentSketchId);
    if (!current) throw new Error("The parent sketch is no longer available.");
  }
  return path.reverse();
}

function copyCompletedPath(path: Sketch[], chainId: ID): Sketch[] {
  let parentSketchId: ID | null = null;
  return path.map((source, order): Sketch => {
    const copy: Sketch = {
      ...source,
      id: newId(),
      chainId,
      parentSketchId,
      order,
      // Copied history did not incur a new request in this fork.
      costEstimateUsd: null,
      costActualUsd: null,
      costUnreported: false,
      createdAt: Date.now()
    };
    parentSketchId = copy.id;
    return copy;
  });
}

export function forkRows(
  row: Sketch[],
  selectedId: ID,
  kind: ForkKind,
  count: ForkCount
): NewRow[] {
  const selected = row.find((sketch) => sketch.id === selectedId);
  if (!selected) throw new Error("Source sketch not found.");
  const editable = selected.status === "draft" || selected.status === "error";
  const source =
    kind === "refinement" && editable
      ? row.find((sketch) => sketch.id === selected.parentSketchId)
      : selected;
  if (kind === "initial" && (!editable || selected.parentSketchId !== null))
    throw new Error("Only a root draft can create initial forks.");
  if (!source || (kind !== "initial" && source.status !== "done"))
    throw new Error(
      "Select a completed sketch or one of its draft refinements."
    );

  const path = kind === "initial" ? [] : completedPath(source, row);
  if (kind === "reroll") path.pop();
  return Array.from({ length: count }, () => {
    const chain = newChain(source.modelId, {
      chainId: source.chainId,
      sketchId: source.id,
      sketchOrder: source.order,
      kind
    });
    const copies = copyCompletedPath(path, chain.id);
    const draft: Sketch = {
      ...newDraft(chain, copies.at(-1)),
      prompt: selected.prompt,
      attach: { ...selected.attach },
      ...(kind === "refinement"
        ? copyRefinementSettings(selected)
        : copyGenerationSettings(selected))
    };
    return { chain, sketches: [...copies, draft] };
  });
}
