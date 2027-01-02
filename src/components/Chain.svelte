<script lang="ts">
    import type { Chain } from "../lib/db/schema";
    import { tick } from "svelte";
    import {
        sketchesForChain,
        chainCostTotal,
        createRefinementSketch,
        trashSketchesFrom,
        updateChainCap,
        capabilitiesFor
    } from "../lib/state/board.svelte";
    import { formatUsd, readCostCap } from "../lib/openrouter/cost";
    import SketchCard from "./SketchCard.svelte";

    const { chain, onRemoved }: { chain: Chain; onRemoved?: () => void } =
        $props();

    const sketches = $derived(sketchesForChain(chain.id));
    const chainTotal = $derived(chainCostTotal(chain.id));
    const lastSketch = $derived(sketches[sketches.length - 1]);
    const canRefine = $derived(lastSketch?.status === "done");

    let cardsRow = $state<HTMLDivElement>();
    let refineBtn = $state<HTMLButtonElement>();
    let refining = $state(false);
    let refineError = $state("");

    // Trash state: which order index triggered the pending-trash
    let deleting = $state(false);
    let deleteError = $state("");
    let pendingTrashFrom = $state<number | null>(null);
    const pendingTrashCount = $derived.by(() => {
        const from = pendingTrashFrom;
        return from === null
            ? 0
            : sketches.filter((s) => s.order >= from).length;
    });

    function onTrashClick(order: number) {
        deleteError = "";
        pendingTrashFrom = order;
    }
    function onTrashCancel() {
        pendingTrashFrom = null;
    }
    async function onTrashConfirm() {
        if (pendingTrashFrom === null || deleting) return;
        deleting = true;
        deleteError = "";
        try {
            await trashSketchesFrom(chain.id, pendingTrashFrom);
            pendingTrashFrom = null;
        } catch (error) {
            const source = sketches.find((s) => s.order === pendingTrashFrom);
            pendingTrashFrom = null;
            deleteError =
                error instanceof Error
                    ? error.message
                    : "Could not delete the sketches.";
            await tick();
            if (source) document.getElementById(`trash-${source.id}`)?.focus();
            return;
        } finally {
            deleting = false;
        }
        if (sketchesForChain(chain.id).length === 0) {
            onRemoved?.();
            return;
        }
        // The focused Delete button is gone; land on the nearest survivor.
        await tick();
        const trashBtns =
            cardsRow?.querySelectorAll<HTMLButtonElement>(".trash-btn");
        (refineBtn ?? trashBtns?.[trashBtns.length - 1])?.focus();
    }

    async function addRefinement() {
        if (!lastSketch || refining) return;
        refining = true;
        refineError = "";
        try {
            const draft = await createRefinementSketch(lastSketch.id);
            await tick();
            document.getElementById(`prompt-${draft.id}`)?.focus();
        } catch (error) {
            refineError =
                error instanceof Error ? error.message : String(error);
        } finally {
            refining = false;
        }
    }

    let capError = $state("");
    async function onCapChange(event: FocusEvent) {
        const input = event.currentTarget as HTMLInputElement;
        capError = "";
        try {
            await updateChainCap(chain.id, readCostCap(input));
        } catch (cause) {
            input.value = chain.chainCostCapUsd?.toString() ?? "";
            capError =
                cause instanceof Error
                    ? cause.message
                    : "Could not save this cap.";
        }
    }
</script>

<div class="chain-row">
    <!-- Chain header — label-tape strip -->
    <header class="chain-header">
        <div class="chain-meta">
            <span class="model-badge" title={chain.modelId}>
                {capabilitiesFor(chain.modelId)?.name ?? chain.modelId}
            </span>
            {#if chain.forkedFrom}
                <span class="fork-badge" title="Forked chain">
                    ⑂ {chain.forkedFrom.kind === "initial"
                        ? "Initial fork"
                        : chain.forkedFrom.kind === "refinement"
                          ? "Refinement fork"
                          : "Re-run fork"}
                </span>
            {/if}
        </div>
        <div class="chain-cost">
            <span class="chain-cost-total">{formatUsd(chainTotal)}</span>
            {#if chain.chainCostCapUsd !== null}
                <span class="chain-cost-cap">
                    / {formatUsd(chain.chainCostCapUsd)}
                </span>
            {/if}
            <label class="cap-label" title="Set chain cost cap">
                <span class="sr-only">Chain cost cap ($)</span>
                <input
                    type="number"
                    min="0"
                    step="0.01"
                    placeholder="Cap $"
                    value={chain.chainCostCapUsd ?? ""}
                    onblur={onCapChange}
                    class="cap-input"
                    aria-label="Chain cost cap in USD"
                />
            </label>
        </div>
    </header>

    {#if capError}<p role="alert" class="refine-error">{capError}</p>{/if}
    {#if deleteError}<p role="alert" class="refine-error">{deleteError}</p>{/if}
    <!-- Cards row with decorative connector -->
    <div
        class="cards-row"
        role="list"
        aria-label="Sketch chain"
        bind:this={cardsRow}
    >
        {#each sketches as sketch, i (sketch.id)}
            {#if i > 0}
                <div class="card-connector" aria-hidden="true">
                    <svg width="24" height="2" aria-hidden="true">
                        <line
                            x1="0"
                            y1="1"
                            x2="24"
                            y2="1"
                            stroke="var(--clr-border)"
                            stroke-width="1.5"
                            stroke-dasharray="4 3"
                        />
                    </svg>
                </div>
            {/if}
            <div role="listitem">
                <SketchCard
                    {sketch}
                    {chain}
                    {pendingTrashFrom}
                    {pendingTrashCount}
                    {onTrashClick}
                    {onTrashConfirm}
                    {onTrashCancel}
                />
            </div>
        {/each}

        <!-- Ghost "+ Refine" card -->
        {#if canRefine && !sketches.some((s) => s.status === "draft")}
            <div class="card-connector" aria-hidden="true">
                <svg width="24" height="2" aria-hidden="true">
                    <line
                        x1="0"
                        y1="1"
                        x2="24"
                        y2="1"
                        stroke="var(--clr-border)"
                        stroke-width="1.5"
                        stroke-dasharray="4 3"
                    />
                </svg>
            </div>
            <div class="ghost-card-wrap" role="listitem">
                <button
                    class="ghost-refine-card"
                    bind:this={refineBtn}
                    onclick={addRefinement}
                    aria-label="Refine this sketch"
                    disabled={refining || pendingTrashFrom !== null || deleting}
                >
                    <span class="ghost-plus" aria-hidden="true">+</span>
                    <span class="ghost-label">Refine</span>
                </button>
            </div>
        {/if}
    </div>
    {#if refineError}<p class="refine-error" role="alert">{refineError}</p>{/if}
</div>

<style>
    .chain-row {
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding-bottom: 12px;
        border-bottom: 1px solid var(--clr-border-2);
    }
    .chain-header {
        display: flex;
        align-items: center;
        gap: 12px;
        flex-wrap: wrap;
        padding: 0 4px;
    }
    .chain-meta {
        display: flex;
        align-items: center;
        gap: 8px;
    }
    /* Label-tape look for model name */
    .model-badge {
        font-size: 0.6875rem;
        font-weight: 700;
        font-family: var(--font-display);
        letter-spacing: 0.04em;
        text-transform: uppercase;
        background: var(--tape-bg);
        color: var(--clr-text);
        border: none;
        border-radius: 3px;
        padding: 3px 10px;
        max-width: 240px;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        box-shadow: 0 1px 2px rgba(0, 0, 0, 0.1);
    }
    .fork-badge {
        font-size: 0.75rem;
        color: var(--clr-text-3);
    }
    .refine-error {
        color: var(--clr-danger);
        font-size: 0.8125rem;
    }
    .chain-cost {
        display: flex;
        align-items: center;
        gap: 6px;
        font-size: 0.8125rem;
        font-variant-numeric: tabular-nums;
        margin-left: auto;
    }
    .chain-cost-total {
        font-weight: 600;
        color: var(--clr-text);
    }
    .chain-cost-cap {
        color: var(--clr-text-3);
    }
    .cap-input {
        width: 72px;
        padding: 2px 6px;
        font-size: 0.75rem;
        text-align: right;
    }
    /* Cards row */
    .cards-row {
        display: flex;
        flex-direction: row;
        gap: 0;
        overflow-x: auto;
        margin-right: -20px;
        padding: 24px 0 28px;
        align-items: flex-start;
    }
    /* Connector between cards */
    .card-connector {
        display: flex;
        align-items: center;
        padding-top: 48px; /* align with card midpoint */
        flex-shrink: 0;
    }
    /* Ghost "+ Refine" placeholder card */
    .ghost-card-wrap {
        flex-shrink: 0;
        padding-top: 16px;
    }
    .ghost-refine-card {
        width: 140px;
        min-height: 80px;
        border: 2px dashed var(--clr-border);
        border-radius: var(--card-radius);
        background: transparent;
        color: var(--clr-text-3);
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 4px;
        cursor: pointer;
        transition:
            border-color 0.15s,
            color 0.15s,
            background 0.15s;
        padding: var(--sp-3);
    }
    .ghost-refine-card:hover {
        border-color: var(--clr-accent);
        color: var(--clr-accent);
        background: color-mix(in srgb, var(--clr-accent) 4%, transparent);
    }
    .ghost-plus {
        font-size: 1.5rem;
        line-height: 1;
        font-weight: 300;
    }
    .ghost-label {
        font-size: 0.75rem;
        font-weight: 600;
        font-family: var(--font-display);
        letter-spacing: 0.05em;
        text-transform: uppercase;
    }
</style>
