/// <reference types="bun" />
import { expect, test } from "bun:test";
import {
  getPinnedModels,
  groupModelsByCreator,
  isSelectedModelOption,
  modelNameForCreator
} from "./modelGroups";
import { resolveCapabilities, resolveAllCapabilities } from "./capabilities";
import type { RawModel, ImageModelDiscoveryEntry } from "./types";

function model(id: string, name: string) {
  return resolveCapabilities(
    {
      id,
      name,
      pricing: {},
      architecture: {
        input_modalities: ["text", "image"],
        output_modalities: ["image"]
      }
    },
    undefined
  );
}

test("partial catalog failures leave usable and unique picker choices", () => {
  const item = {
    id: "constructor/painter",
    name: "Painter",
    architecture: { input_modalities: ["image"], output_modalities: ["image"] }
  };
  // Public API JSON can be incomplete or have a different shape from its declaration.
  const catalog = [
    null,
    {},
    { ...item, name: {} },
    { ...item, architecture: { output_modalities: "image" } },
    item,
    { ...item, name: "Duplicate" },
    { ...item, id: "openai/other" }
  ] as unknown as RawModel[];
  const models = resolveAllCapabilities(catalog, []);
  expect(models.map((entry) => entry.name)).toEqual(["Painter", "Painter"]);
  expect(models[0]).toMatchObject({
    estimated: true,
    pricing: {},
    maxInputImages: 1
  });
  expect(groupModelsByCreator(models).map((group) => group.label)).toEqual([
    "Constructor",
    "OpenAI"
  ]);
  expect(() => resolveAllCapabilities({} as RawModel[], [])).toThrow(
    "invalid model catalog"
  );
});

test("malformed discovery descriptors cannot add unsupported options or duplicate picker keys", () => {
  const item = {
    id: "test/model",
    name: "Fixture",
    pricing: {},
    architecture: { input_modalities: ["image"], output_modalities: ["image"] }
  };
  const discovery = [
    null,
    {
      id: item.id,
      supports_streaming: "false",
      supported_parameters: {
        output_format: {
          type: "enum",
          values: ["jpeg", "jpeg", 1, "", "png"]
        },
        n: { type: "range", min: 1, max: 1.5 },
        input_references: { type: "range", min: 5, max: 1 },
        output_compression: { type: "range", min: "0", max: 99 }
      }
    }
  ] as unknown as ImageModelDiscoveryEntry[];
  expect(resolveAllCapabilities([item], discovery)[0]).toMatchObject({
    outputFormats: ["jpeg", "png"],
    maxOutputs: 1,
    minInputImages: 0,
    maxInputImages: 0,
    outputCompression: null,
    supportsStreaming: false
  });
});

test("model names omit only the exact creator heading", () => {
  expect(modelNameForCreator("Google: Nano Banana", "Google")).toBe(
    "Nano Banana"
  );
  expect(modelNameForCreator("Google:Nano: Pro", "Google")).toBe("Nano: Pro");
  expect(modelNameForCreator("Google:   Nano", "Google")).toBe("Nano");
  expect(modelNameForCreator("Google AI: Nano", "Google")).toBe(
    "Google AI: Nano"
  );
  expect(modelNameForCreator("google: Nano", "Google")).toBe("google: Nano");
  expect(modelNameForCreator("Google : Nano", "Google")).toBe("Google : Nano");
  expect(modelNameForCreator("Nano Banana", "Google")).toBe("Nano Banana");
  expect(modelNameForCreator("Google: ", "Google")).toBe("Google: ");
  expect(modelNameForCreator("Google: Nano", "PINNED")).toBe("Google: Nano");
});

test("full creator-prefixed names remain searchable", () => {
  const models = [model("google/nano", "Google: Nano Banana")];
  const groups = groupModelsByCreator(models, "Google: Nano");
  expect(groups[0]?.models[0]?.name).toBe("Google: Nano Banana");
  expect(getPinnedModels(models, ["google/nano"], "Google: Nano")).toEqual(
    models
  );
});

test("pinned models are sorted, unique, and limited to available models", () => {
  const models = [
    model("openai/z", "Zulu"),
    model("google/a", "Alpha"),
    model("openai/b", "Beta")
  ];
  expect(
    getPinnedModels(models, [
      "openai/z",
      "google/a",
      "google/a",
      "missing"
    ]).map((model) => model.id)
  ).toEqual(["google/a", "openai/z"]);
  expect(models.map((model) => model.name)).toEqual(["Zulu", "Alpha", "Beta"]);
  expect(getPinnedModels(models, [])).toEqual([]);
});

test("pinned and catalog sections share case-insensitive name/id filtering", () => {
  const models = [model("openai/z", "Zulu"), model("google/a", "Alpha")];
  const pinnedIds = models.map((model) => model.id);
  for (const filter of [" ALPHA ", "OPENAI/", "", "no match"]) {
    expect(
      getPinnedModels(models, pinnedIds, filter).map((model) => model.id)
    ).toEqual(
      groupModelsByCreator(models, filter)
        .flatMap((group) => group.models)
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((model) => model.id)
    );
  }
});

test("one radio represents a selected model even when it is pinned", () => {
  const id = "openai/gpt-image-2.6-sunburst";
  expect(isSelectedModelOption(id, id, "pinned", "pinned", true)).toBe(true);
  expect(isSelectedModelOption(id, id, "catalog", "pinned", true)).toBe(false);
  expect(isSelectedModelOption(id, id, "pinned", "catalog", true)).toBe(false);
  expect(isSelectedModelOption(id, id, "catalog", "catalog", true)).toBe(true);
  expect(isSelectedModelOption(id, id, "catalog", "pinned", false)).toBe(true);
  expect(isSelectedModelOption(id, "other", "pinned", "pinned", true)).toBe(
    false
  );
  expect(isSelectedModelOption(id, null, "catalog", "catalog", false)).toBe(
    false
  );
});
