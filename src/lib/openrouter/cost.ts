import type {
  ModelCapabilities,
  ModelPricing,
  CompletionResponse,
  CompletionUsage
} from "./types";

function unitPrice(raw: unknown): number {
  if (typeof raw !== "number" && typeof raw !== "string") return 0;
  const price = Number(raw);
  return Number.isFinite(price) && price > 0 ? price : 0;
}

function priceComponents(pricing: ModelPricing) {
  return {
    prompt: unitPrice(pricing.prompt),
    completion: unitPrice(pricing.completion),
    image: unitPrice(pricing.image),
    request: unitPrice(pricing.request),
    imageOutput: unitPrice(pricing.image_output),
    imageToken: unitPrice(pricing.image_token)
  };
}

/**
 * Lower-bound pre-send estimate in USD from the model's per-input-image and
 * per-request pricing. Returns null when these fields don't produce a positive
 * estimate (including token-billed models); `costActualUsd` from response
 * usage is always the source of truth.
 */
export function estimateCost(
  capabilities: ModelCapabilities,
  inputImageCount: number,
  outputCount = 1
): number | null {
  if (isFreeModelId(capabilities.id)) return 0;
  const lines = capabilities.advanced.endpoint?.pricing;
  if (lines) {
    if (
      !Array.isArray(lines) ||
      lines.some(
        (line) =>
          line?.unit !== "image" ||
          line.variant ||
          !["input_image", "output_image"].includes(line.billable) ||
          !Number.isFinite(line.cost_usd) ||
          line.cost_usd < 0
      )
    )
      return null;
    const estimate = lines.reduce(
      (sum, line) =>
        sum +
        line.cost_usd *
          (line.billable === "output_image" ? outputCount : inputImageCount),
      0
    );
    return Number.isFinite(estimate) && estimate > 0 ? estimate : null;
  }
  const { pricing } = capabilities;
  const estimate =
    unitPrice(pricing.request) + unitPrice(pricing.image) * inputImageCount;
  return Number.isFinite(estimate) && estimate > 0 ? estimate : null;
}

/**
 * Parse actual cost from the usage field of a completion response.
 * Different providers report it under either `cost` or `total_cost`.
 */
export function parseCostFromResponse(
  response: CompletionResponse
): number | null {
  return parseCostFromUsage(response.usage);
}

export function parseCostFromUsage(
  usage: CompletionUsage | undefined
): number | null {
  for (const cost of [usage?.total_cost, usage?.cost]) {
    if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0)
      return cost;
  }
  return null;
}

export function addKnownCost(
  previous: number | null,
  attempt: number | null
): number | null {
  return attempt === null ? previous : (previous ?? 0) + attempt;
}

/** A blank input removes the limit. Zero is a valid cap. */
export function readCostCap(input: {
  value: string;
  validity: { badInput: boolean };
}): number | null {
  if (input.validity.badInput) throw new Error("Enter a valid cost cap.");
  if (!input.value.trim()) return null;
  const value = Number(input.value);
  if (!Number.isFinite(value) || value < 0)
    throw new Error(
      "Enter a nonnegative cost cap, or leave the field blank to remove it."
    );
  return value;
}

export function checkBudget(
  name: "Session" | "Chain",
  cap: number | null,
  used: number,
  estimate: number | null
): void {
  if (cap === null) return;
  if (used >= cap)
    throw new Error(
      `${name} cost cap reached, including in-flight estimates. Increase the cap to continue.`
    );
  // Permit a decimal sum such as 0.1 + 0.2 at a 0.30 cap.
  if (estimate !== null && used + estimate - cap > Number.EPSILON * cap)
    throw new Error(
      `${name} cost cap would be exceeded. Increase the cap to continue.`
    );
}

export function formatUsd(usd: number): string {
  if (usd === 0) return "$0.00";
  if (usd > 0 && usd < 0.00001) return "<$0.00001";
  let fixed: string;
  if (usd < 0.001) fixed = usd.toFixed(5);
  else if (usd < 0.01) fixed = usd.toFixed(4);
  else if (usd < 1) fixed = usd.toFixed(3);
  else fixed = usd.toFixed(2);
  // Trim redundant trailing zeros ("$12.00" -> "$12", "$0.250" -> "$0.25").
  if (fixed.includes(".")) {
    fixed = fixed.replace(/0+$/, "").replace(/\.$/, "");
  }
  return `$${fixed}`;
}

/** OpenRouter convention: a model id suffixed `:free` has no charge at all. */
function isFreeModelId(modelId: string): boolean {
  return modelId.endsWith(":free");
}

/**
 * Format a model's per-unit pricing for inline display (e.g. in the model
 * picker), per the Pricing Object fields documented at
 * https://openrouter.ai/docs/guides/overview/models#pricing-object
 * All values are USD per token/request/unit. A literal `"0"` is ambiguous —
 * it can mean the model is genuinely free, or that this billing dimension
 * simply isn't captured by these fields (common for flat-fee image models).
 * We disambiguate using OpenRouter's `:free` model-id suffix convention;
 * everything else that's all-zero is treated as "not listed", not "free".
 * Returns null when no pricing dimension has a positive value (and the
 * model isn't tagged `:free`).
 */
export function formatModelPricing(
  pricing: ModelPricing,
  modelId: string
): string | null {
  if (isFreeModelId(modelId)) return "Free";

  const { prompt, completion, image, request, imageOutput, imageToken } =
    priceComponents(pricing);

  const parts: string[] = [];
  if (prompt > 0) parts.push(`${formatUsd(prompt * 1_000_000)}/1M in`);
  if (completion > 0) parts.push(`${formatUsd(completion * 1_000_000)}/1M out`);
  if (image > 0) parts.push(`${formatUsd(image)}/input img`);
  if (request > 0) parts.push(`${formatUsd(request)}/request`);
  if (imageOutput > 0)
    parts.push(`${formatUsd(imageOutput * 1_000_000)}/1M image out`);
  if (imageToken > 0 && imageOutput <= 0)
    parts.push(`${formatUsd(imageToken * 1_000_000)}/1M image`);

  return parts.length > 0 ? parts.join(" \u00b7 ") : null;
}

export type PricingTier = "$" | "$$" | "$$$";

/**
 * Rough at-a-glance cost tier for a model, for a small "$"/"$$"/"$$$" badge.
 * Approximate by design — it picks whichever pricing dimension is populated
 * (output/completion token cost is preferred, since that's how most image
 * models bill generation; falls back to per-input-image or flat per-request
 * cost) and buckets it. Dimensions aren't directly comparable across
 * billing schemes, so treat this as a relative hint, not an exact ranking.
 * Returns null when no pricing dimension is populated (nothing to base a
 * tier on — matches when `formatModelPricing` also returns null).
 */
export function pricingTier(
  pricing: ModelPricing,
  modelId: string
): PricingTier | null {
  if (isFreeModelId(modelId)) return "$";

  const { prompt, completion, image, request, imageOutput, imageToken } =
    priceComponents(pricing);

  if (completion > 0 || prompt > 0) {
    const perMillion = (completion || prompt) * 1_000_000;
    if (perMillion < 3) return "$";
    if (perMillion < 10) return "$$";
    return "$$$";
  }
  if (image > 0) {
    if (image < 0.02) return "$";
    if (image < 0.05) return "$$";
    return "$$$";
  }
  if (request > 0) {
    if (request < 0.005) return "$";
    if (request < 0.02) return "$$";
    return "$$$";
  }
  const imagePerMillion = (imageOutput || imageToken) * 1_000_000;
  if (imagePerMillion > 0) {
    if (imagePerMillion < 3) return "$";
    if (imagePerMillion < 10) return "$$";
    return "$$$";
  }
  return null;
}
