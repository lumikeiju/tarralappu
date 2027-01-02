<script lang="ts">
    import type { ModelCapabilities } from "../lib/openrouter/types";
    import { unsupportedOutputReset } from "../lib/openrouter/options";
    import {
        effectiveOption,
        supportsReasoningEffort,
        isGptImage26
    } from "../lib/openrouter/capabilities";

    export interface ResolutionUpdate {
        aspectRatio?: string;
        imageSize?: string;
        quality?: string;
        background?: string;
        reasoningEffort?: "low" | "medium" | "high" | null;
        streamEnabled?: boolean;
        outputCount?: number;
        outputFormat?: string | null;
        outputCompression?: number | null;
        seed?: number | null;
    }

    const {
        aspectRatio,
        imageSize,
        quality,
        background,
        reasoningEffort,
        streamEnabled,
        outputCount,
        outputFormat,
        outputCompression,
        seed,
        capabilities,
        onChange
    }: {
        aspectRatio: string;
        imageSize: string;
        quality: string | null;
        background: string | null;
        reasoningEffort: "low" | "medium" | "high" | null;
        streamEnabled: boolean;
        outputCount: number;
        outputFormat: string | null;
        outputCompression: number | null;
        seed: number | null;
        capabilities: ModelCapabilities | undefined;
        onChange: (updates: ResolutionUpdate) => void;
    } = $props();

    const uid = $props.id();

    const aspectRatios = $derived(capabilities?.aspectRatios ?? []);
    const imageSizes = $derived(capabilities?.imageSizes ?? []);
    const qualities = $derived(capabilities?.quality ?? []);
    const backgrounds = $derived(capabilities?.background ?? []);
    const outputFormats = $derived(capabilities?.outputFormats ?? []);
    const compressionRange = $derived(capabilities?.outputCompression ?? null);
    const maxOutputs = $derived(capabilities?.maxOutputs ?? 1);
    const supportsSeed = $derived(capabilities?.supportsSeed ?? false);
    const canStream = $derived(
        (capabilities?.supportsStreaming ?? false) &&
            outputFormat !== "gif" &&
            !(outputFormat === "svg" && isGptImage26(capabilities?.id ?? "")) &&
            outputCount <= 1
    );
    const outputCountValue = $derived(
        Number.isFinite(outputCount)
            ? Math.min(maxOutputs, Math.max(1, Math.trunc(outputCount)))
            : 1
    );
    const seedValue = $derived(
        typeof seed === "number" && Number.isSafeInteger(seed) && seed >= 0
            ? seed
            : ""
    );
    const compressionValue = $derived(
        typeof outputCompression !== "number" ||
            !Number.isFinite(outputCompression) ||
            !compressionRange
            ? ""
            : String(
                  Math.min(
                      compressionRange.max,
                      Math.max(
                          compressionRange.min,
                          Math.trunc(outputCompression)
                      )
                  )
              )
    );
    const hasOutputControls = $derived(
        maxOutputs > 1 ||
            outputFormats.length > 0 ||
            compressionRange !== null ||
            supportsSeed
    );
    const show = $derived(
        (capabilities?.supportsImageConfig ?? false) ||
            canStream ||
            hasOutputControls
    );
    const isReasoningModel = $derived(supportsReasoningEffort(capabilities));
    const aspectRatioValue = $derived(
        effectiveOption(aspectRatio, aspectRatios) ?? ""
    );
    const imageSizeValue = $derived(
        effectiveOption(imageSize, imageSizes) ?? ""
    );

    // These enums (per OpenRouter's image model discovery) always include
    // "auto" — use it as the displayed default until the user picks explicitly.
    const qualityValue = $derived(
        effectiveOption(quality ?? "auto", qualities) ?? ""
    );
    const backgroundValue = $derived(
        effectiveOption(background ?? "auto", backgrounds) ?? ""
    );
    const outputFormatValue = $derived(outputFormat ?? "");
    const reset = $derived(
        capabilities && !capabilities.advanced.pending
            ? unsupportedOutputReset(
                  { outputCount, outputFormat, outputCompression, seed },
                  capabilities
              )
            : null
    );

    // A clamped value can equal the existing prop. In that case Svelte won't
    // rerender the input, so show the exact value the request will use.
    function readInteger<T extends number | null>(
        input: HTMLInputElement,
        fallback: T
    ): number | T {
        const value = Number.isFinite(input.valueAsNumber)
            ? Math.min(
                  Number(input.max || Number.MAX_SAFE_INTEGER),
                  Math.max(Number(input.min), Math.trunc(input.valueAsNumber))
              )
            : fallback;
        input.value = value?.toString() ?? "";
        return value;
    }
</script>

{#if reset}
    <div class="unavailable">
        <p>
            Some saved output settings are unavailable for this model. Reload
            the catalog or clear those settings to continue.
        </p>
        <button
            type="button"
            class="btn-ghost"
            onclick={() => reset && onChange(reset)}
        >
            Reset unavailable output settings
        </button>
    </div>
{/if}
{#if show}
    <div class="resolution-controls">
        {#if aspectRatios.length > 0}
            <label class="res-label">
                <span>Aspect</span>
                <select
                    value={aspectRatioValue}
                    onchange={(e) =>
                        onChange({
                            aspectRatio: (e.target as HTMLSelectElement).value
                        })}
                    aria-label="Aspect ratio"
                >
                    {#each aspectRatios as ar (ar)}
                        <option value={ar}>{ar}</option>
                    {/each}
                </select>
            </label>
        {/if}

        {#if imageSizes.length > 0}
            <label class="res-label">
                <span>Size</span>
                <select
                    value={imageSizeValue}
                    onchange={(e) =>
                        onChange({
                            imageSize: (e.target as HTMLSelectElement).value
                        })}
                    aria-label="Image size"
                >
                    {#each imageSizes as sz (sz)}
                        <option value={sz}>{sz}</option>
                    {/each}
                </select>
            </label>
        {/if}

        {#if qualities.length > 0}
            <label class="res-label">
                <span>Quality</span>
                <select
                    value={qualityValue}
                    onchange={(e) =>
                        onChange({
                            quality: (e.target as HTMLSelectElement).value
                        })}
                    aria-label="Image quality"
                >
                    {#each qualities as q (q)}
                        <option value={q}>{q}</option>
                    {/each}
                </select>
            </label>
        {/if}

        {#if backgrounds.length > 0}
            <label class="res-label">
                <span>Background</span>
                <select
                    value={backgroundValue}
                    onchange={(e) =>
                        onChange({
                            background: (e.target as HTMLSelectElement).value
                        })}
                    aria-label="Background"
                >
                    {#each backgrounds as bg (bg)}
                        <option value={bg}>{bg}</option>
                    {/each}
                </select>
            </label>
        {/if}

        {#if maxOutputs > 1}
            <label class="res-label">
                <span>Outputs</span>
                <input
                    class="number-input"
                    type="number"
                    min="1"
                    max={maxOutputs}
                    step="1"
                    value={outputCountValue}
                    onchange={(e) =>
                        onChange({
                            outputCount: readInteger(e.currentTarget, 1)
                        })}
                />
                <span class="range-hint">of {maxOutputs}</span>
            </label>
        {/if}

        {#if outputFormats.length > 0}
            <label class="res-label">
                <span>Format</span>
                <select
                    value={outputFormatValue}
                    onchange={(e) =>
                        onChange({
                            outputFormat: (e.target as HTMLSelectElement).value
                        })}
                    aria-label="Output format"
                >
                    <option value="">Provider default</option>
                    {#if outputFormat && !outputFormats.includes(outputFormat)}
                        <option value={outputFormat}>
                            Unavailable ({outputFormat}) - choose another
                        </option>
                    {/if}
                    {#each outputFormats as format (format)}
                        <option value={format}>{format}</option>
                    {/each}
                </select>
            </label>
        {/if}

        {#if compressionRange}
            <label class="res-label">
                <span>Compression</span>
                <input
                    class="number-input"
                    type="number"
                    min={compressionRange.min}
                    max={compressionRange.max}
                    step="1"
                    value={compressionValue}
                    placeholder="Auto"
                    onchange={(e) =>
                        onChange({
                            outputCompression: readInteger(
                                e.currentTarget,
                                null
                            )
                        })}
                    aria-label="Output compression"
                    disabled={outputFormat !== "jpeg" &&
                        outputFormat !== "webp"}
                />
                <span class="range-hint">
                    {compressionRange.min}–{compressionRange.max}
                </span>
            </label>
        {/if}

        {#if supportsSeed}
            <label class="res-label">
                <span>Seed</span>
                <input
                    class="number-input seed-input"
                    type="number"
                    min="0"
                    step="1"
                    value={seedValue}
                    placeholder="Random"
                    onchange={(e) =>
                        onChange({ seed: readInteger(e.currentTarget, null) })}
                    aria-label="Random seed"
                />
            </label>
        {/if}

        {#if isReasoningModel}
            <label class="res-label">
                <span>Reasoning</span>
                <select
                    value={reasoningEffort ?? "none"}
                    onchange={(e) => {
                        const val = (e.target as HTMLSelectElement).value;
                        onChange({
                            reasoningEffort:
                                val === "none"
                                    ? null
                                    : (val as "low" | "medium" | "high")
                        });
                    }}
                    aria-label="Reasoning effort"
                >
                    <option value="none">Off</option>
                    <option value="low">Low</option>
                    <option value="medium">Medium</option>
                    <option value="high">High</option>
                </select>
            </label>
        {/if}

        {#if capabilities?.supportsStreaming}
            <div class="stream-control">
                <label class="check-label">
                    <input
                        type="checkbox"
                        checked={canStream && streamEnabled}
                        disabled={!canStream}
                        onchange={(e) =>
                            onChange({
                                streamEnabled: (e.target as HTMLInputElement)
                                    .checked
                            })}
                        aria-describedby="{uid}-stream-hint"
                    />
                    Stream
                </label>
                <p id="{uid}-stream-hint" class="stream-hint">
                    {#if !canStream}
                        GIF, Sunburst SVG, and multiple outputs use buffered
                        completion; incompatible streaming settings are not
                        sent.
                    {:else}
                        Shows provider-supplied raster previews. Only completed
                        images are saved. Interrupted requests may still incur
                        charges; check OpenRouter.
                    {/if}
                </p>
            </div>
        {/if}
    </div>
{/if}

<style>
    .unavailable {
        font-size: 0.8125rem;
        color: var(--clr-text-2);
    }
    .unavailable button {
        margin-top: 4px;
    }
    .resolution-controls {
        display: flex;
        gap: 8px;
        flex-wrap: wrap;
    }
    .res-label {
        display: flex;
        max-width: 100%;
        align-items: center;
        gap: 4px;
        font-size: 0.8125rem;
        color: var(--clr-text-2);
        font-weight: 500;
        white-space: nowrap;
    }
    .res-label select {
        min-width: 0;
        width: auto;
        font-size: 0.8125rem;
        padding: 2px 6px;
    }
    .number-input {
        width: 64px;
        font-size: 0.8125rem;
        padding: 2px 6px;
    }
    .seed-input {
        width: 92px;
    }
    .range-hint {
        color: var(--clr-text-3);
        font-size: 0.75rem;
    }
    .stream-control {
        display: flex;
        flex-direction: column;
        gap: 2px;
        width: 100%;
    }
    .check-label {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 0.8125rem;
        font-weight: 500;
        color: var(--clr-text-2);
        cursor: pointer;
    }
    .check-label input[type="checkbox"] {
        width: auto;
        cursor: inherit;
    }
    .stream-hint {
        font-size: 0.75rem;
        color: var(--clr-text-3);
        margin: 0 0 0 22px;
    }
</style>
