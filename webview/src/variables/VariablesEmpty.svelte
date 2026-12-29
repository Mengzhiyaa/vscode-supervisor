<!--
  VariablesEmpty.svelte
  1:1 Positron replication - Empty state for variables panel
-->
<script lang="ts">
    import { localize } from '$lib/localization';
    import ViewEmptyState from '../shared/ViewEmptyState.svelte';
    let {
        initializing = false,
        hasFilter = false,
    }: {
        initializing?: boolean;
        hasFilter?: boolean;
    } = $props();
</script>

<div class="variables-empty">
    {#if initializing}
        <div class="title">...</div>
    {:else if hasFilter}
        <div class="title">
            {localize('variables.noMatches', 'No variables match the current filter.')}
        </div>
    {:else}
        <ViewEmptyState pane="variables" />
    {/if}
</div>

<style>
    .variables-empty {
        position: absolute;
        inset: 0;
        display: flex;
        align-items: center;
        justify-content: center;
        box-sizing: border-box;
        padding: 0;
    }

    .title {
        font-size: 13px;
        color: var(--vscode-descriptionForeground);
        text-align: center;
    }
</style>
