/// <reference types="bun" />
import "fake-indexeddb/auto";
import { expect, test } from "bun:test";
import {
  getDB,
  defaultBoardSettings,
  type Sketch,
  type StoredImage
} from "./schema";
import { getStoredImage } from "./images";
import { loadBoard, patchBoard, patchPromptNote } from "./repo";
import { rootRow } from "../state/drafts";
import {
  appendRefinement,
  deleteSketchesFrom,
  insertRows,
  patchSketch,
  recoverSketch,
  type NewRow
} from "./sketches";

function row(overrides: Partial<Sketch> = {}): NewRow {
  const result = rootRow("A lake", "test/image", defaultBoardSettings());
  Object.assign(result.sketches[0]!, overrides);
  return result;
}

function image(role: StoredImage["role"]): StoredImage {
  return {
    id: crypto.randomUUID(),
    role,
    mime: "image/png",
    blob: new Blob(["fixture"]),
    refCount: 1,
    createdAt: 0
  };
}

test("reload recovers interrupted jobs and flags only attempts that could have been billed", async () => {
  const queued = row({ status: "queued" });
  const generating = row({ status: "generating", costActualUsd: 0.15 });
  await insertRows([queued, generating]);
  const { sketches } = await loadBoard();
  expect(sketches.find((s) => s.chainId === queued.chain.id)?.status).toBe(
    "queued"
  );
  expect(sketches.find((s) => s.chainId === generating.chain.id)?.status).toBe(
    "generating"
  );
  const waiting = await recoverSketch(queued.sketches[0]!.id);
  const started = await recoverSketch(generating.sketches[0]!.id);
  expect(waiting?.status).toBe("error");
  expect(waiting?.costUnreported).toBeFalsy();
  expect(started).toMatchObject({
    status: "error",
    costUnreported: true,
    costActualUsd: 0.15
  });
  const reloaded = await loadBoard();
  expect(reloaded.sketches.find((s) => s.id === started!.id)).toEqual(started);
});

test("other tabs cannot edit, submit, or delete an active sketch, and recovery reads the owner's result", async () => {
  const current = row({ status: "generating" });
  const { id, chainId } = current.sketches[0]!;
  await insertRows([current]);
  await expect(patchSketch(id, { prompt: "stale" })).rejects.toThrow(
    "another tab"
  );
  await expect(patchSketch(id, { status: "queued" })).rejects.toThrow(
    "another tab"
  );
  await expect(deleteSketchesFrom(chainId, 0)).rejects.toThrow("another tab");
  const output = image("generated");
  await patchSketch(
    id,
    { status: "done", costActualUsd: 0.09, resultImageIds: [output.id] },
    [output],
    "generation"
  );
  expect(await recoverSketch(id)).toMatchObject({
    prompt: "A lake",
    status: "done",
    costActualUsd: 0.09,
    resultImageIds: [output.id]
  });
  await deleteSketchesFrom(chainId, 0);
  expect(await recoverSketch(id)).toBeUndefined();
});

test("pending note edits merge with unrelated board changes and never restore removed notes", async () => {
  const db = await getDB();
  const id = crypto.randomUUID();
  const first = { id: "first", name: "River", text: "Day" };
  const second = { id: "second", name: "Forest", text: "Night" };
  await db.add("boards", {
    id,
    name: "Test board",
    createdAt: 0,
    settings: { ...defaultBoardSettings(), promptNotes: [first, second] }
  });
  await Promise.all([
    patchPromptNote(id, first.id, { text: "Evening" }),
    patchPromptNote(id, second.id, { name: "Lake" }),
    patchBoard(id, { settings: { styleDoc: "Aquarelle" } })
  ]);
  expect((await db.get("boards", id))?.settings).toMatchObject({
    styleDoc: "Aquarelle",
    promptNotes: [
      { ...first, text: "Evening" },
      { ...second, name: "Lake" }
    ]
  });
  await patchBoard(id, { settings: { promptNotes: [second] } });
  await expect(
    patchPromptNote(id, first.id, { text: "Late edit" })
  ).rejects.toThrow("no longer available");
  expect((await db.get("boards", id))?.settings.promptNotes).toEqual([second]);
});

test("concurrent batches get contiguous row order and missing shared images roll back the entire batch", async () => {
  const db = await getDB();
  const first = row(),
    second = row(),
    third = row();
  await Promise.all([insertRows([first, second]), insertRows([third])]);
  expect(second.chain.order).toBe(first.chain.order + 1);
  expect(new Set([first, second, third].map((r) => r.chain.order)).size).toBe(
    3
  );

  const existing = image("reference");
  await db.add("images", existing);
  const good = row({ referenceImageIds: [existing.id] });
  const invalid = row({ referenceImageIds: [crypto.randomUUID()] });
  await expect(insertRows([good, invalid])).rejects.toThrow(
    "no longer available"
  );
  for (const entry of [good, invalid]) {
    expect(await db.get("chains", entry.chain.id)).toBeUndefined();
    expect(await db.get("sketches", entry.sketches[0]!.id)).toBeUndefined();
  }
  expect((await getStoredImage(existing.id))?.refCount).toBe(1);
});

test("draft edits merge with image writes and removing the edit source also releases its markup", async () => {
  const db = await getDB();
  const draft = row();
  const { id } = draft.sketches[0]!;
  await insertRows([draft]);
  const reference = image("reference"),
    markup = image("markup");
  await Promise.all([
    patchSketch(
      id,
      { referenceImageIds: [reference.id], editSourceImageId: reference.id },
      [reference]
    ),
    patchSketch(id, { prompt: "A frozen lake" })
  ]);
  await patchSketch(
    id,
    { markup: { imageId: markup.id, baseImageId: reference.id } },
    [markup]
  );
  expect(await db.get("sketches", id)).toMatchObject({
    prompt: "A frozen lake",
    referenceImageIds: [reference.id],
    markup: { imageId: markup.id }
  });
  await patchSketch(id, {
    referenceImageIds: [],
    editSourceImageId: null,
    markup: undefined
  });
  expect(await getStoredImage(reference.id)).toBeUndefined();
  expect(await getStoredImage(markup.id)).toBeUndefined();
});

test("a failed multi-output write preserves billing and saves no partial results", async () => {
  const db = await getDB();
  const draft = row({ status: "generating", costActualUsd: 0.2 });
  const { id } = draft.sketches[0]!;
  await insertRows([draft]);
  const first = image("generated"),
    occupied = image("generated");
  await db.add("images", occupied);
  await expect(
    patchSketch(
      id,
      { status: "done", resultImageIds: [first.id, occupied.id] },
      [first, occupied],
      "generation"
    )
  ).rejects.toThrow();
  expect(await getStoredImage(first.id)).toBeUndefined();
  expect(await db.get("sketches", id)).toMatchObject({
    status: "generating",
    costActualUsd: 0.2,
    resultImageIds: []
  });
});

test("refinements and forks share ownership until the last owner is deleted", async () => {
  const db = await getDB();
  const original = row();
  const root = original.sketches[0]!;
  await insertRows([original]);
  const reference = image("reference"),
    output = image("generated");
  await patchSketch(root.id, { referenceImageIds: [reference.id] }, [
    reference
  ]);
  await patchSketch(root.id, { resultImageIds: [output.id], status: "done" }, [
    output
  ]);
  await expect(patchSketch(root.id, { prompt: "Late edit" })).rejects.toThrow(
    "Completed"
  );
  const child = {
    ...root,
    id: crypto.randomUUID(),
    order: 1,
    parentSketchId: root.id,
    referenceImageIds: [reference.id]
  };
  await appendRefinement(child);
  await expect(
    appendRefinement({ ...child, id: crypto.randomUUID() })
  ).rejects.toThrow("latest");
  const fork = row({
    status: "done",
    referenceImageIds: [reference.id],
    resultImageIds: [output.id]
  });
  await insertRows([fork]);
  expect((await getStoredImage(reference.id))?.refCount).toBe(3);
  expect((await getStoredImage(output.id))?.refCount).toBe(2);
  await deleteSketchesFrom(root.chainId, 1);
  expect(await db.get("chains", root.chainId)).toBeDefined();
  expect(await db.get("sketches", child.id)).toBeUndefined();
  await deleteSketchesFrom(root.chainId, 0);
  expect(await db.get("chains", root.chainId)).toBeUndefined();
  expect((await getStoredImage(reference.id))?.refCount).toBe(1);
  expect((await getStoredImage(output.id))?.refCount).toBe(1);
  await deleteSketchesFrom(fork.chain.id, 0);
  expect(await getStoredImage(reference.id)).toBeUndefined();
  expect(await getStoredImage(output.id)).toBeUndefined();
});

test("late results and autosaves cannot recreate a deleted card", async () => {
  const db = await getDB();
  const draft = row();
  const { id, chainId } = draft.sketches[0]!;
  await insertRows([draft]);
  const output = image("generated");
  await deleteSketchesFrom(chainId, 0);
  await expect(patchSketch(id, { prompt: "Late edit" })).rejects.toThrow(
    "no longer available"
  );
  await expect(
    patchSketch(id, { status: "done", resultImageIds: [output.id] }, [output])
  ).rejects.toThrow("no longer available");
  expect(await db.get("sketches", id)).toBeUndefined();
  expect(await getStoredImage(output.id)).toBeUndefined();
});
