/// <reference types="bun" />
import { expect, test } from "bun:test";
import { defaultBoardSettings } from "../db/schema";
import { forkRows, refinementDraft, rootRow } from "./drafts";

test("new drafts inherit available references while new refinements start without global attachments or obsolete markup", () => {
  const settings = {
    ...defaultBoardSettings(),
    styleDoc: " ",
    styleRefImageId: "style"
  };
  const { chain, sketches } = rootRow("", "test/model", settings);
  const root = sketches[0]!;
  expect(root.attach).toEqual({
    styleDoc: false,
    styleRef: true,
    layoutRef: false
  });
  expect(root.prompt).toBe("");
  const parent = {
    ...root,
    status: "done" as const,
    prompt: "A boat",
    costActualUsd: 0.3,
    editSourceImageId: "ref",
    referenceImageIds: ["ref"],
    resultImageIds: ["image"],
    markup: { imageId: "annotation", baseImageId: "ref" }
  };
  const child = refinementDraft(chain, parent);
  expect(child).toMatchObject({
    order: 1,
    parentSketchId: parent.id,
    prompt: "",
    status: "draft",
    costActualUsd: null,
    resultImageIds: [],
    referenceImageIds: ["ref"],
    editSourceImageId: null,
    attach: { styleDoc: false, styleRef: false, layoutRef: false }
  });
  expect(child.markup).toBeUndefined();
  expect(parent.markup.imageId).toBe("annotation");
});

test("initial drafts and re-runs keep generation settings but never duplicate charges", () => {
  const draft = rootRow("Sailboat", "test/model", defaultBoardSettings())
    .sketches[0]!;
  draft.referenceImageIds = ["ref"];
  draft.status = "error";
  draft.costActualUsd = 0.25;
  const initial = forkRows([draft], draft.id, "initial", 2);
  expect(initial[0]!.sketches[0]).toMatchObject({
    status: "draft",
    costActualUsd: null,
    prompt: "Sailboat"
  });
  initial[0]!.sketches[0]!.referenceImageIds!.push("new");
  expect(initial[1]!.sketches[0]?.referenceImageIds).toEqual(["ref"]);
  expect(initial[0]!.chain.id).not.toBe(initial[1]!.chain.id);
  draft.status = "done";
  draft.resultImageIds = ["result"];
  const rerun = forkRows([draft], draft.id, "reroll", 1)[0]!;
  expect(rerun.sketches).toHaveLength(1);
  expect(rerun.sketches[0]).toMatchObject({
    prompt: "Sailboat",
    costActualUsd: null,
    resultImageIds: []
  });
  expect(() => forkRows([draft], draft.id, "initial", 1)).toThrow();
});

test("a refinement fork copies only the parent path and remaps its IDs", () => {
  const { chain, sketches } = rootRow(
    "Path",
    "test/model",
    defaultBoardSettings()
  );
  const root = {
    ...sketches[0]!,
    status: "done" as const,
    costActualUsd: 0.4,
    costUnreported: true,
    resultImageIds: ["root"]
  };
  const other = refinementDraft(chain, root);
  const parent = {
    ...refinementDraft(chain, root),
    status: "done" as const,
    order: 3,
    resultImageIds: ["parent"]
  };
  const child = refinementDraft(chain, parent);
  child.prompt = "More moonlight";
  child.editSourceImageId = "parent";
  child.markup = { imageId: "mark", baseImageId: "parent" };
  const fork = forkRows(
    [root, other, parent, child],
    child.id,
    "refinement",
    1
  )[0]!;
  expect(fork.chain.forkedFrom?.sketchId).toBe(parent.id);
  expect(fork.sketches.map((s) => s.order)).toEqual([0, 1, 2]);
  expect(fork.sketches.map((s) => s.resultImageIds)).toEqual([
    ["root"],
    ["parent"],
    []
  ]);
  expect(
    fork.sketches.every((s) => s.costActualUsd === null && !s.costUnreported)
  ).toBe(true);
  const [first, second, draft] = fork.sketches;
  expect(first!.id).not.toBe(root.id);
  expect(second!.parentSketchId).toBe(first!.id);
  expect(draft).toMatchObject({
    parentSketchId: second!.id,
    prompt: child.prompt,
    markup: child.markup
  });
  expect(() => forkRows([parent, child], child.id, "refinement", 1)).toThrow(
    "parent"
  );
});
