<script lang="ts">
    import { CancellationTokenSource } from 'vscode-jsonrpc/browser';
    import { onDestroy, tick } from 'svelte';
    import { getRpcConnection } from '$lib/rpc/client';
    import { localize } from '$lib/localization';
    import type { HelpTopicSuggestion } from '../../../src/rpc/webview/help';

    let { sessionId }: { sessionId?: string } = $props();
    const rpc = getRpcConnection();
    const label = localize('help.search', 'Search help');
    let query = $state('');
    let topics = $state<HelpTopicSuggestion[]>([]);
    let active = $state(-1);
    let message = $state('');
    let busy = $state(false);
    let timer: ReturnType<typeof setTimeout>;
    let revision = 0;
    let pending: CancellationTokenSource | undefined;
    let input: HTMLInputElement;

    function dismiss() {
        revision++;
        pending?.cancel();
        pending?.dispose();
        pending = undefined;
        clearTimeout(timer);
        topics = [];
        active = -1;
        message = '';
        busy = false;
    }
    onDestroy(dismiss);

    function suggest() {
        dismiss();
        if (!sessionId || !query.trim()) return;
        const request = revision;
        timer = setTimeout(async () => {
            const source = new CancellationTokenSource();
            pending = source;
            const results = await rpc
                .sendRequest<HelpTopicSuggestion[]>(
                    'help/topics',
                    {
                        sessionId,
                        query,
                    },
                    source.token,
                )
                .catch(() => []);
            if (request === revision) {
                pending = undefined;
                source.dispose();
                topics = results;
            }
        }, 200);
    }

    async function search(topic?: HelpTopicSuggestion) {
        if (!sessionId || !query.trim() || busy) return;
        dismiss();
        const request = revision;
        const source = new CancellationTokenSource();
        pending = source;
        busy = true;
        if (topic) query = topic.label;
        try {
            const found = await rpc.sendRequest<boolean>(
                'help/search',
                {
                    sessionId,
                    query: topic?.topic ?? query,
                    exact: !!topic,
                    packageName: topic?.package,
                },
                source.token,
            );
            if (request === revision && !found) {
                message = localize('help.noResults', 'No help found for this interpreter.');
            }
        } catch {
            if (request === revision)
                message = localize(
                    'help.unavailable',
                    'Help search is unavailable for this interpreter.',
                );
        } finally {
            if (request === revision) {
                pending = undefined;
                source.dispose();
                busy = false;
            }
        }
    }

    function keydown(event: KeyboardEvent) {
        if (event.isComposing || event.defaultPrevented) return;
        if (event.key === 'Escape') {
            if (!busy && !topics.length && !message) query = '';
            dismiss();
        } else if (event.key === 'Enter') {
            void search(topics[active]);
        } else if (topics.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            active =
                event.key === 'ArrowDown'
                    ? (active + 1) % topics.length
                    : active <= 0
                      ? topics.length - 1
                      : active - 1;
            void tick().then(() =>
                document
                    .getElementById('help-topic-' + active)
                    ?.scrollIntoView({ block: 'nearest' }),
            );
        } else return;
        event.preventDefault();
        event.stopPropagation();
    }
</script>

<div class="help-search">
    <input
        bind:this={input}
        role="combobox"
        aria-autocomplete="list"
        aria-label={label}
        aria-controls="help-topics"
        aria-expanded={topics.length > 0}
        aria-activedescendant={active >= 0 ? 'help-topic-' + active : undefined}
        placeholder={label}
        value={query}
        aria-busy={busy}
        title={sessionId ? label : localize('help.start', 'Start an interpreter to search help')}
        disabled={!sessionId}
        onfocus={suggest}
        onblur={dismiss}
        onkeydown={keydown}
        oninput={(e) => {
            query = e.currentTarget.value;
            if (e instanceof InputEvent && e.isComposing) dismiss();
            else suggest();
        }}
        oncompositionend={suggest}
    />
    {#if busy}
        <span
            class="progress codicon codicon-loading codicon-modifier-spin"
            role="status"
            aria-label={localize('help.searching', 'Searching help…')}
        ></span>
    {/if}
    {#if query}
        <button
            class="clear codicon codicon-close"
            aria-label={localize('help.clear', 'Clear help search')}
            onmousedown={(e) => e.preventDefault()}
            onclick={() => {
                query = '';
                dismiss();
                input.focus();
            }}
        ></button>
    {/if}
    {#if topics.length}
        <div class="popup" id="help-topics" role="listbox" aria-label={label}>
            {#each topics as topic, index}
                <button
                    role="option"
                    aria-selected={index === active}
                    id={'help-topic-' + index}
                    tabindex="-1"
                    onmousedown={(e) => e.preventDefault()}
                    onclick={() => search(topic)}
                >
                    <span>{topic.label}</span><small>{topic.detail ?? topic.package ?? ''}</small>
                </button>
            {/each}
        </div>
    {/if}
    {#if message}<div class="popup message" role="status">{message}</div>{/if}
</div>

<style>
    .help-search {
        position: relative;
        flex: 1;
        min-width: 0;
        margin-left: 6px;
    }
    input {
        box-sizing: border-box;
        height: 22px;
        width: 100%;
        padding: 0 23px 0 6px;
        background: var(--vscode-input-background);
        color: var(--vscode-input-foreground);
        border: 1px solid var(--vscode-input-border, transparent);
        font: inherit;
    }
    input:focus,
    button:focus-visible {
        outline: 1px solid var(--vscode-focusBorder);
    }
    button {
        color: inherit;
        background: transparent;
        border: none;
        cursor: pointer;
        font: inherit;
    }
    .progress {
        position: absolute;
        right: 25px;
        top: 3px;
    }
    input[aria-busy='true'] {
        padding-right: 44px;
    }
    .clear {
        position: absolute;
        inset: 0 0 0 auto;
    }
    .popup {
        position: absolute;
        top: 100%;
        right: 0;
        z-index: 100;
        width: min(340px, 94vw);
        max-height: min(50vh, 300px);
        overflow: auto;
        scrollbar-width: thin;
        scrollbar-color: var(--vscode-scrollbarSlider-background) transparent;
        background: var(--vscode-editorSuggestWidget-background, var(--vscode-editor-background));
        border: 1px solid var(--vscode-editorSuggestWidget-border, var(--vscode-panel-border));
        box-shadow: 0 2px 8px var(--vscode-widget-shadow);
    }
    .message {
        padding: 6px;
        box-sizing: border-box;
    }
    .popup button {
        display: flex;
        align-items: center;
        gap: 8px;
        width: 100%;
        padding: 5px 8px;
    }
    .popup button:hover {
        background: var(--vscode-list-hoverBackground);
    }
    .popup button[aria-selected='true'] {
        color: var(--vscode-list-activeSelectionForeground);
        background: var(--vscode-list-activeSelectionBackground);
    }
    span,
    small {
        white-space: nowrap;
        text-overflow: ellipsis;
        overflow: hidden;
    }
    small {
        margin-left: auto;
        opacity: 0.8;
    }
</style>
