<script lang="ts">
    import {
        boardState,
        loadAvailableModels,
        togglePinnedModel
    } from "../lib/state/board.svelte";
    import type { ModelCapabilities } from "../lib/openrouter/types";
    import { humanizeError } from "../lib/openrouter/client";
    import { formatModelPricing, pricingTier } from "../lib/openrouter/cost";
    import {
        groupModelsByCreator,
        getPinnedModels,
        modelNameForCreator,
        isSelectedModelOption,
        type ModelPickerSection
    } from "../lib/openrouter/modelGroups";

    const {
        value,
        onSelect
    }: {
        value: string | null;
        onSelect: (id: string) => void;
    } = $props();

    const uid = $props.id();
    const groupName = `model-picker-${uid}`;

    let filter = $state("");
    let pinError = $state("");
    let selectedSection = $state<ModelPickerSection>("pinned");

    function selectModel(id: string, section: ModelPickerSection) {
        selectedSection = section;
        onSelect(id);
    }

    async function toggleModelPin(id: string) {
        pinError = "";
        if (value === id && isPinned(id)) selectedSection = "catalog";
        try {
            await togglePinnedModel(id);
        } catch (cause) {
            pinError = `Could not save model pins. ${humanizeError(cause)}`;
        }
    }

    function label(m: ModelCapabilities, creator?: string): string {
        const name =
            creator === undefined
                ? m.name
                : modelNameForCreator(m.name, creator);
        return m.estimated ? `${name} (capabilities estimated)` : name;
    }

    const groups = $derived(
        groupModelsByCreator(boardState.availableModels, filter)
    );

    const pinnedModels = $derived(
        getPinnedModels(
            boardState.availableModels,
            boardState.board?.settings.pinnedModelIds ?? [],
            filter
        )
    );

    function isPinned(modelId: string): boolean {
        return (boardState.board?.settings.pinnedModelIds ?? []).includes(
            modelId
        );
    }

    const selectedModel = $derived(
        boardState.availableModels.find((m) => m.id === value)
    );
</script>

<div class="model-picker">
    <div class="picker-header">
        <span id="{groupName}-label" class="picker-label">Model</span>
        {#if boardState.modelsLoading}
            <span class="loading-hint" role="status" aria-live="polite">
                Loading models…
            </span>
        {:else if boardState.modelsError}
            <span class="load-error" role="alert">Could not load models.</span>
            <button
                type="button"
                class="btn-ghost retry"
                onclick={loadAvailableModels}
            >
                Retry
            </button>
        {/if}
    </div>
    {#if pinError}<span class="load-error" role="alert">{pinError}</span>{/if}

    <input
        type="text"
        bind:value={filter}
        placeholder="Filter models…"
        aria-label="Filter model list"
        disabled={boardState.modelsLoading}
    />

    <div
        class="model-groups"
        role="radiogroup"
        aria-labelledby="{groupName}-label"
    >
        {#if pinnedModels.length > 0}
            <fieldset class="creator-group pinned-group">
                <legend>PINNED</legend>
                {#each pinnedModels as m (m.id)}
                    {const tier = $derived(pricingTier(m.pricing, m.id))}
                    <div class="model-option">
                        <label class="model-choice">
                            <input
                                type="radio"
                                name={groupName}
                                value={m.id}
                                checked={isSelectedModelOption(
                                    m.id,
                                    value,
                                    "pinned",
                                    selectedSection,
                                    true
                                )}
                                disabled={boardState.modelsLoading}
                                onchange={() => selectModel(m.id, "pinned")}
                            />
                            <span class="model-name" title={m.id}>
                                {label(m)}
                            </span>
                            {#if tier}
                                <span
                                    class="price-tier"
                                    data-tier={tier}
                                    title="Relative cost tier: {tier}"
                                >
                                    {tier}
                                </span>
                            {/if}
                            <span class="model-price">
                                {formatModelPricing(m.pricing, m.id) ??
                                    "pricing not listed"}
                            </span>
                        </label>
                        <button
                            type="button"
                            class={["pin-btn", { pinned: isPinned(m.id) }]}
                            aria-pressed={isPinned(m.id)}
                            aria-label="Pin {m.name}"
                            title="Unpin model"
                            disabled={boardState.modelsLoading}
                            onclick={() => toggleModelPin(m.id)}
                        >
                            <span aria-hidden="true">★</span>
                        </button>
                    </div>
                {/each}
            </fieldset>
            {#if groups.length > 0}
                <hr class="group-sep" />
            {/if}
        {/if}
        {#each groups as group, i (group.key)}
            {#if i > 0}
                <hr class="group-sep" />
            {/if}
            <fieldset class="creator-group">
                <legend>{group.label}</legend>
                {#each group.models as m (m.id)}
                    {const tier = $derived(pricingTier(m.pricing, m.id))}
                    <div class="model-option">
                        <label class="model-choice">
                            <input
                                type="radio"
                                name={groupName}
                                value={m.id}
                                checked={isSelectedModelOption(
                                    m.id,
                                    value,
                                    "catalog",
                                    selectedSection,
                                    isPinned(m.id)
                                )}
                                disabled={boardState.modelsLoading}
                                onchange={() => selectModel(m.id, "catalog")}
                            />
                            <span class="model-name" title={m.id}>
                                {label(m, group.label)}
                            </span>
                            {#if tier}
                                <span
                                    class="price-tier"
                                    data-tier={tier}
                                    title="Relative cost tier: {tier}"
                                >
                                    {tier}
                                </span>
                            {/if}
                            <span class="model-price">
                                {formatModelPricing(m.pricing, m.id) ??
                                    "pricing not listed"}
                            </span>
                        </label>
                        <button
                            type="button"
                            class={["pin-btn", { pinned: isPinned(m.id) }]}
                            aria-pressed={isPinned(m.id)}
                            aria-label="Pin {m.name}"
                            title={isPinned(m.id) ? "Unpin model" : "Pin model"}
                            disabled={boardState.modelsLoading}
                            onclick={() => toggleModelPin(m.id)}
                        >
                            <span aria-hidden="true">
                                {isPinned(m.id) ? "★" : "☆"}
                            </span>
                        </button>
                    </div>
                {/each}
            </fieldset>
        {/each}
        {#if groups.length === 0}
            <p class="no-results">
                {#if boardState.modelsError}
                    Could not load models. Try again.
                {:else if boardState.modelsLoading}
                    Loading models…
                {:else}
                    No models match "{filter}".
                {/if}
            </p>
        {/if}
    </div>

    {#if selectedModel}
        {#if selectedModel.estimated}
            <p class="estimated-note">
                ⚠ Capabilities estimated from defaults for this model.
            </p>
        {/if}
        {#if !selectedModel.conversational}
            <p class="i2i-note">
                ℹ Image-only model — refinements use image-to-image, not
                conversation.
            </p>
        {/if}
    {/if}
</div>

<style>
    .model-picker {
        display: flex;
        flex-direction: column;
        gap: 6px;
        min-width: 260px;
        width: 100%;
    }
    .picker-header {
        display: flex;
        align-items: center;
        gap: 8px;
    }
    .picker-label {
        font-size: 0.8125rem;
        font-weight: 600;
        color: var(--clr-text-2);
    }
    .loading-hint {
        font-size: 0.75rem;
        color: var(--clr-text-3);
    }
    .load-error {
        font-size: 0.75rem;
        color: var(--clr-danger);
    }

    .model-groups {
        display: flex;
        flex-direction: column;
        gap: 4px;
        min-width: 0;
        max-height: 320px;
        overflow-y: auto;
        border: 1px solid var(--clr-border);
        border-radius: 4px;
        padding: 8px 10px;
        background: var(--clr-surface-2);
    }
    .group-sep {
        border: none;
        border-top: 1px solid var(--clr-border);
        margin: 4px 0;
        width: 100%;
    }
    .creator-group {
        border: none;
        padding: 0;
        margin: 0;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 2px;
    }
    .creator-group legend {
        font-size: 0.6875rem;
        font-weight: 700;
        font-family: var(--font-display);
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: var(--clr-text-3);
        padding: 0;
        margin-bottom: 2px;
    }
    .model-option {
        display: flex;
        align-items: baseline;
        gap: 8px;
        min-width: 0;
        width: 100%;
        font-size: 0.8125rem;
        color: var(--clr-text);
        cursor: pointer;
        padding: 3px 2px;
        border-radius: 3px;
    }
    .model-option:hover {
        background: var(--clr-surface);
    }
    .model-name {
        flex: 1;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
    .model-choice {
        display: flex;
        align-items: baseline;
        gap: 8px;
        min-width: 0;
        flex: 1;
        cursor: pointer;
        color: inherit;
    }
    .pin-btn {
        flex: 0 0 auto;
        min-width: 24px;
        min-height: 24px;
        padding: 2px 4px;
        border: none;
        background: transparent;
        color: var(--clr-text-3);
        font-size: 1rem;
        line-height: 1;
        display: inline-flex;
        align-items: center;
        justify-content: center;
    }
    .pin-btn:hover:not(:disabled),
    .pin-btn.pinned {
        color: var(--clr-accent);
    }
    .pin-btn:focus-visible {
        outline: 2px solid transparent;
        box-shadow: var(--focus-ring);
    }
    .price-tier {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 28px;
        font-size: 0.6875rem;
        font-weight: 700;
        font-family: var(--font-display);
        letter-spacing: 0.02em;
        padding: 1px 6px;
        border-radius: 10px;
        background: var(--clr-success-bg);
        color: var(--clr-success);
    }
    .price-tier[data-tier="$$"] {
        background: var(--clr-warning-bg);
        color: var(--clr-warning);
    }
    .price-tier[data-tier="$$$"] {
        background: var(--clr-danger-bg);
        color: var(--clr-danger);
    }
    .model-price {
        min-width: 0;
        max-width: 48%;
        font-size: 0.6875rem;
        color: var(--clr-text-3);
        font-variant-numeric: tabular-nums;
        text-align: right;
        overflow-wrap: anywhere;
    }
    .no-results {
        font-size: 0.8125rem;
        color: var(--clr-text-3);
        margin: 0;
        padding: 4px 2px;
    }

    .estimated-note,
    .i2i-note {
        font-size: 0.75rem;
        color: var(--clr-text-3);
        margin: 0;
    }
    .i2i-note {
        color: var(--clr-warning);
    }
</style>
