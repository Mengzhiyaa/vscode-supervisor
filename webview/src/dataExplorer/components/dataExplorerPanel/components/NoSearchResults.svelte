<script lang="ts">
    import { globalSearch, RowFilterType } from '@shared/dataExplorer';
    import { getDataExplorerContext } from '../../../positronDataExplorerContext';
    import { localize } from '../../../nls';

    const context = getDataExplorerContext();
    const { state: explorerState, rowFilters, numRows, searchDraft } = context.stores;
    const search = $derived(globalSearch($rowFilters));
    const term = $derived(search?.term ?? '');
    const invalid = $derived(
        $rowFilters.some(
            (f) => f.filter_type === RowFilterType.GlobalSearch && f.is_valid === false,
        ),
    );
    const scanned = $derived(
        search?.max_cells ? $explorerState.backendState?.global_search_rows_scanned : undefined,
    );

    function changeSearch(unlimited: boolean) {
        context.invalidateTableData();
        context.postMessage({ type: 'setSearch', term: unlimited ? term : '', unlimited });
        document.querySelector<HTMLElement>('[data-grid-role="table"] .data-grid-waffle')?.focus();
    }
</script>

{#if term && $searchDraft === undefined && !invalid && !$explorerState.isLoading && !$explorerState.error && $numRows === 0}
    <div class="no-results">
        <span
            >{typeof scanned === 'number'
                ? localize(
                      'dataExplorer.search.noMatchLimited',
                      'No rows match “{0}” in the first {1} rows',
                      term,
                      scanned.toLocaleString(),
                  )
                : localize('dataExplorer.search.noMatch', 'No rows match “{0}”', term)}</span
        >
        <div>
            {#if typeof scanned === 'number'}
                <button onclick={() => changeSearch(true)}
                    >{localize('dataExplorer.search.rest', 'Search all rows')}</button
                >
            {/if}
            <button onclick={() => changeSearch(false)}
                >{localize('dataExplorer.search.clear', 'Clear search')}</button
            >
        </div>
    </div>
{/if}

<style>
    .no-results {
        position: absolute;
        inset: 32px 0 0;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: safe center;
        gap: 8px;
        padding: 8px;
        text-align: center;
        overflow: auto;
        overflow-wrap: anywhere;
        color: var(--vscode-descriptionForeground);
        background: var(--vscode-editor-background);
    }
    button {
        cursor: pointer;
        color: var(--vscode-textLink-foreground);
        background: transparent;
        border: none;
        font: inherit;
    }
    button:hover {
        text-decoration: underline;
    }
    button:focus-visible {
        outline: 1px solid var(--vscode-focusBorder);
    }
</style>
