<script lang="ts">
    import { onDestroy, untrack } from 'svelte';
    import { globalSearch, RowFilterType } from '@shared/dataExplorer';
    import { getDataExplorerContext } from '../../../../positronDataExplorerContext';
    import { localize } from '../../../../nls';

    const { stores, postMessage, invalidateTableData } = getDataExplorerContext();
    const { rowFilters, errorMessage, searchDraft } = stores;
    const applied = $derived(globalSearch($rowFilters)?.term ?? '');
    const filter = $derived($rowFilters.find((f) => f.filter_type === RowFilterType.GlobalSearch));
    const label = localize('dataExplorer.search.all', 'Search all columns');
    let input: HTMLInputElement;
    let text = $state('');
    let timer: ReturnType<typeof setTimeout> | undefined;
    let awaiting: string | undefined;
    let composing = false;

    // A response to an older search must not overwrite a newer draft.
    $effect(() => {
        const term = applied;
        const error = $errorMessage;
        void $rowFilters;
        untrack(() => {
            if (term === awaiting || error) awaiting = undefined;
            if (!composing && !timer && awaiting === undefined) {
                text = term;
                searchDraft.set(undefined);
            }
        });
    });

    function apply() {
        clearTimeout(timer);
        timer = undefined;
        if (text === (awaiting ?? applied)) {
            if (awaiting === undefined) searchDraft.set(undefined);
            return;
        }
        awaiting = text;
        invalidateTableData();
        postMessage({ type: 'setSearch', term: text });
    }

    function change(value: string) {
        text = value;
        searchDraft.set(value);
        clearTimeout(timer);
        if (value) timer = setTimeout(apply, 300);
        else apply();
    }

    function focusSearch(event: KeyboardEvent) {
        if (
            (event.ctrlKey || event.metaKey) &&
            !event.altKey &&
            !event.shiftKey &&
            event.key.toLowerCase() === 'f' &&
            !event.defaultPrevented &&
            input?.offsetWidth
        ) {
            event.preventDefault();
            input.focus();
            input.select();
        }
    }

    onDestroy(() => {
        clearTimeout(timer);
        searchDraft.set(undefined);
    });
</script>

<svelte:window onkeydown={focusSearch} />

<div class={['search', { invalid: filter?.is_valid === false }]} title={filter?.error_message}>
    <span class="codicon codicon-search" aria-hidden="true"></span>
    <input
        bind:this={input}
        value={text}
        placeholder={label}
        aria-label={label}
        aria-invalid={filter?.is_valid === false}
        oninput={(event) => {
            if (!(event instanceof InputEvent && event.isComposing))
                change(event.currentTarget.value);
        }}
        oncompositionstart={() => {
            composing = true;
            clearTimeout(timer);
            timer = undefined;
            searchDraft.set('');
        }}
        oncompositionend={() => {
            composing = false;
            change(input.value);
        }}
        onkeydown={(event) => {
            if (event.isComposing) return;
            if (event.key === 'Enter' || event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                if (event.key === 'Enter') {
                    apply();
                } else if (text) {
                    change('');
                } else {
                    document
                        .querySelector<HTMLElement>('[data-grid-role="table"] .data-grid-waffle')
                        ?.focus();
                }
            }
        }}
    />
    {#if text}
        <button
            aria-label={localize('dataExplorer.search.clear', 'Clear search')}
            onclick={() => {
                change('');
                input.focus();
            }}
        >
            <span class="codicon codicon-close"></span>
        </button>
    {/if}
</div>

<style>
    .search {
        display: flex;
        align-items: center;
        gap: 4px;
        padding: 0 5px;
        box-sizing: border-box;
        height: 24px;
        grid-column: end / -1;
        width: clamp(100px, 28vw, 220px);
        margin-left: 4px;
        color: var(--vscode-input-foreground);
        background: var(--vscode-input-background);
        border: 1px solid var(--vscode-input-border, transparent);
    }
    .search:focus-within {
        border-color: var(--vscode-focusBorder);
    }
    .search.invalid {
        border-color: var(--vscode-inputValidation-errorBorder);
    }
    input,
    button {
        background: transparent;
        border: 0;
        color: inherit;
        font: inherit;
        padding: 0;
    }
    input {
        min-width: 0;
        flex: 1;
        outline: none;
    }
    input::placeholder {
        color: var(--vscode-input-placeholderForeground);
    }
    button {
        cursor: pointer;
        display: flex;
    }
</style>
