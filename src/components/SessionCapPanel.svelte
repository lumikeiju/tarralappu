<script lang="ts">
    import { boardState, updateSessionCap } from "../lib/state/board.svelte";
    import { readCostCap } from "../lib/openrouter/cost";

    let error = $state("");
    async function onSessionCapChange(event: FocusEvent) {
        const input = event.currentTarget as HTMLInputElement;
        error = "";
        try {
            await updateSessionCap(readCostCap(input));
        } catch (cause) {
            input.value =
                boardState.board?.settings.sessionCostCapUsd?.toString() ?? "";
            error =
                cause instanceof Error
                    ? cause.message
                    : "Could not save the session cap.";
        }
    }
</script>

<div class="session-cap-section">
    <label for="session-cap" class="panel-label">Session cost cap ($)</label>
    <input
        id="session-cap"
        type="number"
        min="0"
        step="0.01"
        placeholder="No cap"
        value={boardState.board?.settings.sessionCostCapUsd ?? ""}
        onblur={onSessionCapChange}
        class="cap-input"
        aria-describedby="cap-hint"
    />
    {#if error}<p role="alert" class="panel-hint">{error}</p>{/if}
    <p class="panel-hint" id="cap-hint">
        Zero blocks new requests. Leave blank for no cap. This local estimate
        cannot limit provider charges.
    </p>
    <details class="cap-details">
        <summary>How this cap works</summary>
        <p>
            Known estimates reserve budget in this tab. Other tabs can spend
            against the same key. If a request cannot be estimated, it may
            exceed this cap. Set a spending limit in OpenRouter for a
            provider-enforced billing cap.
        </p>
        <p>
            This local total includes retained sketches and Random text.
            Deleting a sketch removes its image-generation charges; Random costs
            remain.
        </p>
    </details>
</div>

<style>
    .session-cap-section {
        display: flex;
        flex-direction: column;
        gap: 4px;
    }
    .panel-label {
        font-family: var(--font-display);
        font-weight: 700;
        font-size: 0.875rem;
        color: var(--clr-text);
    }
    .panel-hint {
        font-size: 0.75rem;
        color: var(--clr-text-3);
        margin: 0;
    }
    .cap-input {
        width: 120px;
        font-size: 0.875rem;
        padding: 4px 8px;
    }
    .cap-details {
        font-size: 0.75rem;
    }
    .cap-details summary {
        cursor: pointer;
        min-height: 24px;
        padding-block: 4px;
    }
</style>
