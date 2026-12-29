<!--
  StatusBar.svelte - Bottom status bar (Svelte 5 runes mode)
  Port from Positron's statusBar.tsx
-->
<script lang="ts">
    import { getDataExplorerContext } from '../../../positronDataExplorerContext';
    import { globalSearch, RowFilterType } from '@shared/dataExplorer';
    import { localize } from '../../../nls';
    import StatusBarActivityIndicator from './statusBarActivityIndicator.svelte';

    const context = getDataExplorerContext();
    const { stores } = context;
    const { state: explorerState } = stores;
    const { numRows, numColumns, numUnfilteredRows, rowFilters, searchDraft } = stores;

    const search = $derived(globalSearch($rowFilters));
    const invalid = $derived(
        $rowFilters.find(
            (f) => f.filter_type === RowFilterType.GlobalSearch && f.is_valid === false,
        ),
    );
    const totalRows = $derived($explorerState.backendState?.total_num_rows);
    const scanned = $derived($explorerState.backendState?.global_search_rows_scanned);
    const hasFilters = $derived($rowFilters.length > 0);
    const filteredPercent = $derived.by(() => {
        const total = $numUnfilteredRows || 0;
        if (total === 0) return 0;
        return (100 * (totalRows ?? $numRows)) / total;
    });
</script>

<div
    class="status-bar"
    role="status"
    aria-live="polite"
    aria-atomic="true"
    title={typeof totalRows === 'number'
        ? localize(
              'dataExplorer.windowTooltip',
              'Only the first {0} rows are shown. Sort or filter to see other rows.',
              $numRows.toLocaleString(),
          )
        : undefined}
>
    <StatusBarActivityIndicator />
    {#if typeof totalRows === 'number'}
        <span class="search-note">
            {hasFilters
                ? localize(
                      'dataExplorer.search.windowFiltered',
                      'First {0} of {1} matching rows ({2}% of {3} total)',
                      $numRows.toLocaleString(),
                      totalRows.toLocaleString(),
                      filteredPercent.toFixed(2),
                      $numUnfilteredRows.toLocaleString(),
                  )
                : localize(
                      'dataExplorer.search.available',
                      'First {0} of {1} rows loaded',
                      $numRows.toLocaleString(),
                      totalRows.toLocaleString(),
                  )}
        </span>
        <span class="search-note"
            >{$numColumns.toLocaleString()}
            {localize('positron.statusBar.columns', 'columns')}</span
        >
    {:else if hasFilters}
        <span
            >{localize(
                'positron.statusBar.filtered',
                'Showing {0} rows ({1}% of {2} total)',
                $numRows.toLocaleString(),
                filteredPercent.toFixed(2),
                $numUnfilteredRows.toLocaleString(),
            )}</span
        >
        <span>&nbsp;&nbsp;</span>
        <span class="counter">{$numColumns.toLocaleString()}</span>
        <span>&nbsp;</span>
        <span class="label">{localize('positron.statusBar.columns', 'columns')}</span>
    {:else}
        <span class="counter">{$numRows.toLocaleString()}</span>
        <span>&nbsp;</span>
        <span class="label">{localize('positron.statusBar.rows', 'rows')}</span>
        <span>&nbsp;&nbsp;</span>
        <span class="counter">{$numColumns.toLocaleString()}</span>
        <span>&nbsp;</span>
        <span class="label">{localize('positron.statusBar.columns', 'columns')}</span>
    {/if}
    {#if invalid && $searchDraft === undefined}
        <span class="search-note"
            >{invalid.error_message ??
                localize('dataExplorer.search.invalid', 'Search failed')}</span
        >
    {:else if search?.term && $searchDraft === undefined && !$explorerState.isLoading}
        {#if !$numRows}
            <span class="search-note"
                >{localize('dataExplorer.search.none', 'No matching rows')}</span
            >
        {/if}
        {#if typeof scanned === 'number' && search.max_cells}
            <span class="search-note"
                >{localize(
                    'dataExplorer.search.partial',
                    'Searched the first {0} rows',
                    scanned.toLocaleString(),
                )}</span
            >
            <button
                onclick={() => {
                    context.invalidateTableData();
                    context.postMessage({
                        type: 'setSearch',
                        term: search?.term ?? '',
                        unlimited: true,
                    });
                }}>{localize('dataExplorer.search.rest', 'Search all rows')}</button
            >
        {/if}
    {/if}
</div>

<style>
    .status-bar {
        padding: 0;
        display: flex;
        align-items: center;
        grid-row: status-bar / end;
        min-width: 0;
        overflow-x: auto;
        scrollbar-width: thin;
        scrollbar-color: var(--vscode-scrollbarSlider-background) transparent;
        white-space: nowrap;
        border-top: 1px solid var(--vscode-positronDataExplorer-border);
        background-color: var(--vscode-positronDataExplorer-contrastBackground);
    }

    .search-note {
        margin-left: 12px;
    }
    button {
        background: none;
        color: var(--vscode-textLink-foreground);
        border: none;
        cursor: pointer;
    }
    button:hover {
        text-decoration: underline;
    }
    .label {
        opacity: 0.8;
    }
</style>
