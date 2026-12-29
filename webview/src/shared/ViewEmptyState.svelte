<script lang="ts">
    import { localize } from '$lib/localization';

    let { pane }: { pane: 'variables' | 'plots' } = $props();
    const variables = $derived(pane === 'variables');
</script>

<div class="empty-state">
    <span
        class="codicon {variables ? 'codicon-symbol-variable' : 'codicon-graph'}"
        aria-hidden="true"
    ></span>
    <span
        >{variables
            ? localize('variables.hint', 'Variables created in your session appear here.')
            : localize('plots.hint', 'Plots created in your session appear here.')}</span
    >
    <a
        href="https://positron.posit.co/{pane}-pane.html"
        target="_blank"
        rel="noopener noreferrer"
        aria-label={variables
            ? localize('variables.docs', 'View documentation for the Variables pane')
            : localize('plots.docs', 'View documentation for the Plots pane')}
    >
        <span class="codicon codicon-link-external" aria-hidden="true"></span>
        {localize('common.docs', 'View Documentation')}
    </a>
</div>

<style>
    .empty-state {
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: safe center;
        gap: 10px;
        height: 100%;
        width: 100%;
        box-sizing: border-box;
        overflow: auto;
        padding: 12px;
        text-align: center;
        color: var(--vscode-descriptionForeground);
    }
    .empty-state > .codicon {
        font-size: 32px;
    }
    a {
        display: inline-flex;
        align-items: center;
        gap: 6px;
        color: var(--vscode-foreground);
        border: 1px solid var(--vscode-button-border, var(--vscode-widget-border, currentColor));
        border-radius: 4px;
        padding: 4px 9px;
        text-decoration: none;
    }
    a:hover {
        background: var(--vscode-toolbar-hoverBackground);
    }
    a:focus-visible {
        outline: 1px solid var(--vscode-focusBorder);
    }
</style>
