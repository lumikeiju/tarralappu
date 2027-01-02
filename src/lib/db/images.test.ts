/// <reference types="bun" />
import "fake-indexeddb/auto";
import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { patchBoard } from "./repo";
import {
  defaultBoardSettings,
  getDB,
  writeTransaction,
  type StoredImage
} from "./schema";
import {
  releaseImage,
  getDisplayImage,
  getStoredImage,
  setImageDescription,
  watchImageDescription,
  writeGlobalReference
} from "./images";
import {
  embeddedImageBlob,
  identifyImage,
  isRasterPreview,
  validateStaticSvg
} from "./media";

const png = new File(
  [Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10)],
  "test.png",
  { type: "image/png" }
);
const bitmap = { width: 4, height: 3, close() {} } as ImageBitmap;
const browserDecoder = Object.getOwnPropertyDescriptor(
  globalThis,
  "createImageBitmap"
);
let boardId: string;

beforeEach(async () => {
  Object.defineProperty(globalThis, "createImageBitmap", {
    configurable: true,
    writable: true,
    value: async () => bitmap
  });
  boardId = crypto.randomUUID();
  await (
    await getDB()
  ).add("boards", {
    id: boardId,
    name: "Test board",
    createdAt: 0,
    settings: defaultBoardSettings()
  });
});

afterEach(() => {
  mock.restore();
  if (browserDecoder)
    Object.defineProperty(globalThis, "createImageBitmap", browserDecoder);
  else Reflect.deleteProperty(globalThis, "createImageBitmap");
});

async function boardSettings() {
  return (await (await getDB()).get("boards", boardId))?.settings;
}

function legacyImage(refCount: number): StoredImage {
  return {
    id: crypto.randomUUID(),
    role: "generated",
    mime: "image/png",
    blob: png,
    refCount,
    createdAt: 0
  };
}

test("changing references and unrelated board settings preserves both slots", async () => {
  const [styleId, layoutId] = await Promise.all([
    writeGlobalReference(boardId, "styleRefImageId", png),
    writeGlobalReference(boardId, "layoutRefImageId", png),
    patchBoard(boardId, { settings: { styleDoc: "Soft lighting" } })
  ]);
  const replacement = await writeGlobalReference(
    boardId,
    "styleRefImageId",
    png
  );
  expect(await boardSettings()).toMatchObject({
    styleRefImageId: replacement,
    layoutRefImageId: layoutId,
    styleDoc: "Soft lighting"
  });
  expect(await getStoredImage(styleId!)).toBeUndefined();
  expect(await getStoredImage(replacement!)).toMatchObject({
    role: "styleRef",
    refCount: 1
  });
  expect(await getStoredImage(layoutId!)).toMatchObject({
    role: "layoutRef",
    refCount: 1
  });
  await writeGlobalReference(boardId, "layoutRefImageId", null);
  expect((await boardSettings())?.layoutRefImageId).toBeNull();
  expect(await getStoredImage(layoutId!)).toBeUndefined();
});

test("a failed image write rolls back a reference replacement", async () => {
  const previous = await writeGlobalReference(boardId, "styleRefImageId", png);
  const occupied = legacyImage(1);
  await (await getDB()).put("images", occupied);
  spyOn(crypto, "randomUUID").mockReturnValue(
    occupied.id as ReturnType<typeof crypto.randomUUID>
  );

  await expect(
    writeGlobalReference(boardId, "styleRefImageId", png)
  ).rejects.toThrow();
  expect((await boardSettings())?.styleRefImageId).toBe(previous);
  expect(await getStoredImage(previous!)).toMatchObject({
    role: "styleRef",
    refCount: 1
  });
  expect(await getStoredImage(occupied.id)).toMatchObject({
    role: "generated"
  });
});

test("cached dimensions cannot skip current SVG validation on an existing board", async () => {
  const mime = "image/svg+xml";
  const image = {
    ...legacyImage(1),
    mime,
    width: 4,
    height: 3,
    blob: new Blob(
      [
        '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="3"><?fixture?></svg>'
      ],
      { type: mime }
    )
  };
  await (await getDB()).put("images", image);
  await expect(getDisplayImage(image.id)).rejects.toThrow(
    "processing instructions"
  );
  expect((await getStoredImage(image.id))?.refCount).toBe(1);
});

test("decoding old image metadata preserves concurrent descriptions and ownership", async () => {
  const image = legacyImage(2);
  await (await getDB()).put("images", image);
  const decoding = Promise.withResolvers<void>();
  const decoded = Promise.withResolvers<ImageBitmap>();
  spyOn(globalThis, "createImageBitmap").mockImplementation(() => {
    decoding.resolve();
    return decoded.promise;
  });
  const displayed = getDisplayImage(image.id);
  await decoding.promise;
  await Promise.all([
    writeTransaction(["images"], (tx) => releaseImage(tx.store, image.id)),
    setImageDescription(image.id, "A new description")
  ]);
  decoded.resolve(bitmap);
  expect(await displayed).toMatchObject({
    width: 4,
    height: 3,
    refCount: 1,
    description: "A new description"
  });
});

test("finishing a preview cannot resurrect a deleted image", async () => {
  const image = legacyImage(1);
  await (await getDB()).put("images", image);
  spyOn(globalThis, "createImageBitmap").mockImplementation(async () => {
    await writeTransaction(["images"], (tx) =>
      releaseImage(tx.store, image.id)
    );
    return bitmap;
  });
  await expect(getDisplayImage(image.id)).rejects.toThrow(
    "no longer available"
  );
  expect(await getStoredImage(image.id)).toBeUndefined();
});

test("generated image extraction accepts embedded image bytes", async () => {
  const fetch = spyOn(globalThis, "fetch");
  const blob = await embeddedImageBlob("data:image/png;base64,iVBORw0KGgo=");
  expect(blob.type).toBe("image/png");
  expect(await blob.bytes()).toEqual(await png.bytes());
  await expect(
    embeddedImageBlob("data:image/png;base64,invalid!")
  ).rejects.toThrow("invalid base64");
  expect(fetch).not.toHaveBeenCalled();
});

test("preview signatures must match an allowed raster type", () => {
  expect(isRasterPreview("data:image/png;base64,iVBORw0KGgo=")).toBe(true);
  expect(isRasterPreview("data:image/jpeg;base64,/9j/")).toBe(true);
  expect(isRasterPreview("data:image/webp;base64,UklGRgAAAABXRUJQ")).toBe(true);
  expect(isRasterPreview("data:image/png;base64,R0lGODlh")).toBe(false);
  expect(isRasterPreview("data:image/png;base64,PHN2Zy8+")).toBe(false);
  expect(isRasterPreview("data:image/png;base64,invalid!")).toBe(false);
  for (const format of ["svg+xml", "gif", "html"]) {
    expect(isRasterPreview(`data:image/${format};base64,test`)).toBe(false);
  }
  expect(() =>
    validateStaticSvg('<?xml version="1.0" encoding="ISO-8859-1"?><svg/>')
  ).toThrow("UTF-8");
  expect(() =>
    validateStaticSvg('<svg><?xml-stylesheet type="text/css"?></svg>')
  ).toThrow("processing instructions");
});

test("binary RIFF lengths cannot shift the WebP marker", () => {
  const bytes = Uint8Array.of(82, 73, 70, 70, 0xc2, 0xa2, 0, 0, 87, 69, 66, 80);
  expect(identifyImage(bytes)).toBe("image/webp");
});

test("description changes reach only mounted previews of the saved image", async () => {
  const image = legacyImage(2);
  await (await getDB()).add("images", image);
  const first = mock(() => {});
  const second = mock(() => {});
  const other = mock(() => {});
  const stopFirst = watchImageDescription(image.id, first);
  const stopSecond = watchImageDescription(image.id, second);
  const stopOther = watchImageDescription(crypto.randomUUID(), other);
  try {
    await setImageDescription(image.id, "  Forest  ");
    expect(first).toHaveBeenCalledWith("Forest");
    expect(second).toHaveBeenCalledWith("Forest");
    expect(other).not.toHaveBeenCalled();
    stopFirst();
    await setImageDescription(image.id, "");
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenLastCalledWith("");
    await expect(
      setImageDescription(image.id, "x".repeat(501))
    ).rejects.toThrow();
    expect(second).toHaveBeenCalledTimes(2);
  } finally {
    stopFirst();
    stopSecond();
    stopOther();
  }
});

test("unsupported generated URLs are rejected before any fetch", async () => {
  const fetch = spyOn(globalThis, "fetch");
  for (const url of [
    "https://example.invalid/image.png",
    "//example.invalid/image.png",
    "/image.png",
    "data:text/html;base64,AA==",
    "data:image/png;base64,",
    undefined
  ]) {
    await expect(embeddedImageBlob(url)).rejects.toThrow(
      "without embedded data"
    );
  }
  expect(fetch).not.toHaveBeenCalled();
});
