import { releaseImage } from "./images";
import {
  writeTransaction,
  type Chain,
  type ID,
  type Sketch,
  type StoredImage
} from "./schema";
import { ownedInputImages } from "../openrouter/options";

function ownedImages(sketch: Sketch): ID[] {
  return [...sketch.resultImageIds, ...ownedInputImages(sketch)];
}

export interface NewRow {
  chain: Chain;
  sketches: Sketch[];
}

export function isInFlight(sketch: Sketch): boolean {
  return sketch.status === "queued" || sketch.status === "generating";
}

/** Called under the generation lock. A still-pending record now belongs to
 * an interrupted tab. Never overwrite a result saved while we waited. */
export async function recoverSketch(
  id: ID,
  interruptedMessage = "Interrupted — the page was closed or reloaded before generation finished."
): Promise<Sketch | undefined> {
  return writeTransaction(["sketches"], async (tx) => {
    const sketch = await tx.store.get(id);
    if (!sketch || !isInFlight(sketch)) return sketch;
    if (sketch.status === "generating") sketch.costUnreported = true;
    sketch.status = "error";
    sketch.error = interruptedMessage;
    sketch.errorRaw = null;
    await tx.store.put(sketch);
    return sketch;
  });
}

/** Allocate row order under the same write lock as the inserts. New drafts
 * have no images, and forks share ownership of their copies' existing images. */
export async function insertRows(rows: NewRow[]): Promise<void> {
  if (!rows.length) return;
  await writeTransaction(["chains", "sketches", "images"], async (tx) => {
    const chains = tx.objectStore("chains");
    const sketches = tx.objectStore("sketches");
    const images = tx.objectStore("images");
    const last = await chains.index("order").openKeyCursor(null, "prev");
    let order = last?.key ?? -1;
    const increments = new Map<ID, number>();
    for (const row of rows) {
      row.chain.order = ++order;
      await chains.add(row.chain);
      for (const sketch of row.sketches) {
        await sketches.add(sketch);
        for (const id of ownedImages(sketch)) {
          increments.set(id, (increments.get(id) ?? 0) + 1);
        }
      }
    }
    for (const [id, count] of increments) {
      const image = await images.get(id);
      if (!image) throw new Error("A referenced image is no longer available.");
      image.refCount += count;
      await images.put(image);
    }
  });
}

export async function appendRefinement(sketch: Sketch): Promise<void> {
  await writeTransaction(["sketches", "images"], async (tx) => {
    const sketches = tx.objectStore("sketches");
    const images = tx.objectStore("images");
    const parent =
      sketch.parentSketchId && (await sketches.get(sketch.parentSketchId));
    if (
      !parent ||
      parent.status !== "done" ||
      parent.chainId !== sketch.chainId ||
      (await sketches.index("parentSketchId").count(parent.id))
    ) {
      throw new Error(
        "Only the latest completed sketch in a chain can be refined."
      );
    }
    for (const id of ownedInputImages(sketch)) {
      const image = await images.get(id);
      if (!image) throw new Error("A referenced image is no longer available.");
      image.refCount++;
      await images.put(image);
    }
    await sketches.add(sketch);
  });
}

export type SketchPatch = Partial<
  Omit<
    Sketch,
    "id" | "chainId" | "parentSketchId" | "order" | "modelId" | "createdAt"
  >
>;

/** Re-read the owner so delayed edits cannot recreate deleted sketches or
 * overwrite fields changed by another write. Decode all new blobs beforehand. */
export async function patchSketch(
  id: ID,
  updates: SketchPatch,
  additions: StoredImage[] = [],
  source: "edit" | "generation" = "edit"
): Promise<void> {
  const mediaChanged =
    additions.length ||
    "resultImageIds" in updates ||
    "referenceImageIds" in updates ||
    "markup" in updates;
  await writeTransaction(
    mediaChanged ? ["sketches", "images"] : ["sketches"],
    async (tx) => {
      const sketches = tx.objectStore("sketches");
      const current = await sketches.get(id);
      if (!current) throw new Error("The sketch is no longer available.");
      if (current.status === "done")
        throw new Error("Completed sketches cannot be edited.");
      if (source === "edit" && isInFlight(current))
        throw new Error(
          "This sketch is active in another tab. Reload to see its progress."
        );
      const next = { ...current, ...updates };
      if (mediaChanged) {
        const images = tx.objectStore("images");
        const previousIds = new Set(ownedImages(current));
        const nextIds = new Set(ownedImages(next));
        for (const image of additions) {
          if (!nextIds.has(image.id))
            throw new Error("The image has no owner.");
          await images.add(image);
        }
        for (const imageId of nextIds) {
          if (
            !previousIds.has(imageId) &&
            !additions.some((image) => image.id === imageId)
          )
            throw new Error(
              "The sketch's images changed. Reload the board and try again."
            );
        }
        for (const imageId of previousIds) {
          if (!nextIds.has(imageId)) await releaseImage(images, imageId);
        }
      }
      await sketches.put(next);
    }
  );
}

export async function deleteSketchesFrom(
  chainId: ID,
  fromOrder: number,
  cancelled: ReadonlySet<ID> = new Set()
): Promise<void> {
  await writeTransaction(["chains", "sketches", "images"], async (tx) => {
    const sketches = tx.objectStore("sketches");
    const images = tx.objectStore("images");
    const row = await sketches.index("chainId").getAll(chainId);
    const doomed = row.filter((sketch) => sketch.order >= fromOrder);
    for (const sketch of doomed) {
      if (isInFlight(sketch) && !cancelled.has(sketch.id))
        throw new Error(
          "A sketch is active in another tab. Cancel it there or wait for it to finish."
        );
      for (const id of ownedImages(sketch)) await releaseImage(images, id);
      await sketches.delete(sketch.id);
    }
    if (row.length === doomed.length)
      await tx.objectStore("chains").delete(chainId);
  });
}
