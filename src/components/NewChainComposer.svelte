<script lang="ts">
    import { onMount } from "svelte";
    import ModelPicker from "./ModelPicker.svelte";
    import { boardState, createRootSketch } from "../lib/state/board.svelte";
    import { settings } from "../lib/state/settings.svelte";

    const { onClose }: { onClose: (createdSketchId?: string) => void } =
        $props();

    let promptInput = $state<HTMLTextAreaElement>();
    onMount(() => {
        // Show the draft actions along with the input when the form fits.
        promptInput?.form?.scrollIntoView({ block: "nearest" });
        promptInput?.focus();
    });

    let modelId = $state<string | null>(
        boardState.board?.settings.defaultModelId ??
            settings.defaultModelId ??
            null
    );
    let prompt = $state("");
    let submitting = $state(false);
    let error = $state("");

    async function submit(e: SubmitEvent) {
        e.preventDefault();
        if (!modelId || submitting) return;
        submitting = true;
        error = "";
        try {
            const sketch = await createRootSketch(prompt.trim(), modelId);
            onClose(sketch.id);
        } catch (cause) {
            error =
                cause instanceof Error
                    ? cause.message
                    : "Could not save the new draft.";
        } finally {
            submitting = false;
        }
    }
</script>

<form class="composer card" onsubmit={submit} aria-label="New sketch">
    <h2 class="composer__title">New Sketch</h2>

    <div class="composer__model">
        <ModelPicker value={modelId} onSelect={(id) => (modelId = id)} />
    </div>

    <label for="root-prompt" class="composer__prompt-label">
        Prompt (optional)
    </label>
    <textarea
        id="root-prompt"
        bind:this={promptInput}
        bind:value={prompt}
        rows={3}
        placeholder="Add a prompt now or after creating the draft…"></textarea>

    {#if error}<p role="alert" class="error-msg">{error}</p>{/if}
    <div class="composer__actions">
        <button
            type="submit"
            class="btn-primary"
            disabled={!modelId || submitting}
        >
            {submitting ? "Creating…" : "Create Draft"}
        </button>
        <button
            type="button"
            class="btn-ghost"
            disabled={submitting}
            onclick={() => onClose()}
        >
            Cancel
        </button>
    </div>
</form>

<style>
    .composer {
        max-width: 720px;
        display: flex;
        flex-direction: column;
        gap: 10px;
        padding: 16px;
    }
    .composer__title {
        font-size: 0.9375rem;
        font-weight: 700;
        margin: 0;
        color: var(--clr-text);
    }
    .composer__model {
        padding: 8px;
        background: var(--clr-bg);
        border-radius: 4px;
        border: 1px solid var(--clr-border-2);
    }
    .composer__prompt-label {
        font-weight: 600;
        font-size: 0.8125rem;
    }
    .composer__actions {
        display: flex;
        gap: 8px;
    }
</style>
