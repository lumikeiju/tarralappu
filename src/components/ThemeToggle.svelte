<script lang="ts">
    import { MediaQuery } from "svelte/reactivity";
    import { settings, setTheme } from "../lib/state/settings.svelte";

    const prefersDark = new MediaQuery("(prefers-color-scheme: dark)");
    const isDark = $derived(
        settings.theme === null
            ? prefersDark.current
            : settings.theme === "dark"
    );

    function toggle() {
        setTheme(isDark ? "light" : "dark");
    }
</script>

<button
    class="btn-icon theme-toggle"
    onclick={toggle}
    aria-label="Dark theme"
    aria-pressed={isDark}
    title={isDark ? "Light theme" : "Dark theme"}
>
    {isDark ? "☀" : "☾"}
</button>

<style>
    .theme-toggle {
        font-size: 1.1rem;
        padding: 4px 8px;
    }
</style>
