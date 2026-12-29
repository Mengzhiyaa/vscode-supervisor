<script lang="ts">
    import { isBundledOnly } from '@shared/packageTypes';
    import { getErrorMessage } from '@shared/errors';
    import { onDestroy, onMount } from 'svelte';
    import type { MessageConnection } from 'vscode-jsonrpc/browser';
    import { getRpcConnection } from '$lib/rpc/client';
    import { localize } from '$lib/localization';
    import type {
        LanguageRuntimePackage as PackageItem,
        PackagesItemSize,
        PackageSpec,
    } from '@shared/packageTypes';

    interface SessionState {
        id: string;
        name: string;
        runtimeName: string;
        languageId: string;
        state: string;
    }

    interface PackagesState {
        revision?: number;
        cancelled?: boolean;
        packages: PackageItem[];
        activeSession?: SessionState;
        busy: boolean;
        selectedPackage?: string;
        selectedPackages?: string[];
        itemSize: PackagesItemSize;
    }

    let connection = $state<MessageConnection | undefined>();
    let packages = $state<PackageItem[]>([]);
    let activeSession = $state<SessionState | undefined>();
    let hostBusy = $state(false);
    let requestPending = $state(false);
    const busy = $derived(hostBusy || requestPending);
    let sessionGeneration = 0;
    let searchGeneration = 0;
    let lastRevision = -1;
    let selectedNames = $state<string[]>([]);
    let selectionAnchor: string | undefined;
    const selected = $derived(new Set(selectedNames.map((name) => name.toLowerCase())));
    let itemSize = $state<PackagesItemSize>('card');
    let filterText = $state('');
    let installText = $state('');
    let searchText = $state('');
    let searchResults = $state<PackageItem[]>([]);
    let searchLoading = $state(false);
    let operationError = $state<string | undefined>();

    const deduplicatedPackages = $derived.by(() => {
        const seen = new Set<string>();
        return packages.filter((pkg) => {
            const key = pkg.name.toLowerCase();
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
        });
    });

    const parsedFilter = $derived.by(() => {
        let outdated = false;
        let attached = false;
        let descending = false;
        const text = filterText
            .replace(/@(\w+)(?::([\w-]+))?/gi, (_match, key: string, value?: string) => {
                key = key.toLowerCase();
                value = value?.toLowerCase();
                if (key === 'sort' && (value === 'name' || value === 'name-desc')) {
                    descending = value === 'name-desc';
                } else if (value === undefined) {
                    outdated ||= key === 'outdated';
                    attached ||= key === 'attached';
                }
                return '';
            })
            .replace(/\s+/g, ' ')
            .trim()
            .toLowerCase();
        return { text, outdated, attached, descending };
    });

    const filteredPackages = $derived(
        deduplicatedPackages
            .filter((pkg) => {
                if (parsedFilter.outdated && (!pkg.outdated || isBundledOnly(pkg))) return false;
                if (parsedFilter.attached && !pkg.attached) return false;
                if (!parsedFilter.text) return true;
                return (
                    pkg.name.toLowerCase().includes(parsedFilter.text) ||
                    pkg.displayName.toLowerCase().includes(parsedFilter.text) ||
                    (pkg.description ?? '').toLowerCase().includes(parsedFilter.text)
                );
            })
            .sort((a, b) => {
                const result = a.name.localeCompare(b.name);
                return parsedFilter.descending ? -result : result;
            }),
    );

    const installedPackageNames = $derived(
        new Set(deduplicatedPackages.map((pkg) => pkg.name.toLowerCase())),
    );

    const removable = $derived(
        deduplicatedPackages.filter(
            (pkg) => selected.has(pkg.name.toLowerCase()) && !isBundledOnly(pkg),
        ),
    );
    const updates = $derived(removable.filter((pkg) => pkg.outdated && pkg.latestVersion));
    const updateLabel = $derived(
        localize('packages.updateSelection', 'Update selected packages ({0})', updates.length),
    );
    const uninstallLabel = $derived(
        localize('packages.removeSelection', 'Uninstall selected packages ({0})', removable.length),
    );
    const outdatedCount = $derived(
        deduplicatedPackages.filter((pkg) => pkg.outdated && !isBundledOnly(pkg)).length,
    );

    function applyState(state: PackagesState): void {
        if (state.revision !== undefined) {
            if (state.revision < lastRevision) return;
            lastRevision = state.revision;
        }
        if (state.activeSession?.id !== activeSession?.id) {
            selectionAnchor = undefined;
            sessionGeneration++;
            searchGeneration++;
            searchResults = [];
            searchText = '';
            searchLoading = false;
            installText = '';
            operationError = undefined;
            requestPending = false;
        }
        packages = state.packages ?? [];
        activeSession = state.activeSession;
        hostBusy = state.busy;
        selectedNames =
            state.selectedPackages ?? (state.selectedPackage ? [state.selectedPackage] : []);
        itemSize = state.itemSize ?? 'card';
    }

    async function requestState(): Promise<void> {
        if (!connection) {
            return;
        }
        const state = (await connection.sendRequest('packages/getState')) as PackagesState;
        applyState(state);
    }

    async function runStateRequest(
        method: string,
        params: Record<string, unknown> = {},
    ): Promise<boolean> {
        if (!connection || !activeSession || busy) {
            return false;
        }

        operationError = undefined;
        const generation = sessionGeneration;
        requestPending = true;
        try {
            const state = (await connection.sendRequest(method, {
                ...params,
                sessionId: activeSession.id,
            })) as PackagesState;
            if (generation !== sessionGeneration) return false;
            applyState(state);
            return generation === sessionGeneration && !state.cancelled;
        } catch (error) {
            if (generation === sessionGeneration) operationError = getErrorMessage(error);
            return false;
        } finally {
            if (generation === sessionGeneration) requestPending = false;
        }
    }

    function parsePackageSpecs(value: string): PackageSpec[] {
        return value
            .split(/[\s,]+/)
            .map((entry) => entry.trim())
            .filter(Boolean)
            .map((entry) => {
                const separatorIndex = entry.indexOf('@');
                if (separatorIndex <= 0) {
                    return { name: entry };
                }
                return {
                    name: entry.substring(0, separatorIndex),
                    version: entry.substring(separatorIndex + 1) || undefined,
                };
            });
    }

    async function refreshPackages(): Promise<void> {
        await runStateRequest('packages/refresh');
    }

    async function updateAllPackages(): Promise<void> {
        await runStateRequest('packages/updateAll');
    }

    async function installFromInput(): Promise<void> {
        const specs = parsePackageSpecs(installText);
        if (specs.length === 0) {
            return;
        }

        if (await runStateRequest('packages/install', { packages: specs })) {
            installText = '';
        }
    }

    async function installPackage(pkg: PackageItem): Promise<void> {
        await runStateRequest('packages/install', {
            packages: [{ name: pkg.name }],
            chooseVersion: true,
        });
    }

    async function updatePackage(pkg: PackageItem): Promise<void> {
        await runStateRequest('packages/update', {
            packages: [{ name: pkg.name }],
            chooseVersion: true,
        });
    }

    async function uninstallPackage(pkg: PackageItem): Promise<void> {
        await runStateRequest('packages/uninstall', {
            packageNames: [pkg.name],
        });
    }

    async function searchPackages(): Promise<void> {
        const query = searchText.trim();
        if (!query || !connection || !activeSession) {
            searchResults = [];
            return;
        }

        operationError = undefined;
        const generation = ++searchGeneration;
        searchLoading = true;
        try {
            const results = (await connection.sendRequest('packages/search', {
                query,
                sessionId: activeSession.id,
            })) as PackageItem[];
            if (generation !== searchGeneration) return;
            const seen = new Set<string>();
            const uniqueResults = results.filter((pkg) => {
                const key = pkg.name.toLowerCase();
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            });
            const exactIndex = uniqueResults.findIndex(
                (pkg) => pkg.name.toLowerCase() === query.toLowerCase(),
            );
            if (exactIndex > 0) uniqueResults.unshift(...uniqueResults.splice(exactIndex, 1));
            searchResults = uniqueResults.slice(0, 100);
        } catch (error) {
            if (generation === searchGeneration) {
                operationError = getErrorMessage(error);
                searchResults = [];
            }
        } finally {
            if (generation === searchGeneration) searchLoading = false;
        }
    }

    function selectPackage(pkg: PackageItem, pinned = false): void {
        selectedNames = [pkg.name];
        selectionAnchor = pkg.name.toLowerCase();
        if (connection && activeSession) {
            const generation = sessionGeneration;
            void connection
                .sendRequest('packages/openPackage', {
                    name: pkg.name,
                    sessionId: activeSession.id,
                    pinned,
                })
                .catch((error) => {
                    if (generation === sessionGeneration) operationError = getErrorMessage(error);
                });
        }
    }

    function setSelection(requested: string[]) {
        const keys = new Set(requested.map((name) => name.toLowerCase()));
        const names = deduplicatedPackages
            .filter((pkg) => keys.has(pkg.name.toLowerCase()))
            .map((pkg) => pkg.name);
        if (names.length === 1) {
            const single = filteredPackages.find((item) => item.name === names[0]);
            if (single) {
                const anchor = selectionAnchor;
                selectPackage(single);
                selectionAnchor = anchor;
                return;
            }
        }
        selectedNames = names;
        connection?.sendNotification('packages/setSelected', {
            names,
            sessionId: activeSession?.id,
        });
    }

    function selectInstalled(pkg: PackageItem, event: MouseEvent | KeyboardEvent) {
        const toggle = event.ctrlKey || event.metaKey;
        const name = pkg.name.toLowerCase();
        const anchor = filteredPackages.findIndex(
            (item) => item.name.toLowerCase() === selectionAnchor,
        );
        if (event.shiftKey && anchor >= 0) {
            const index = filteredPackages.findIndex((item) => item.name.toLowerCase() === name);
            if (index < 0) return;
            const range = filteredPackages.slice(
                Math.min(anchor, index),
                Math.max(anchor, index) + 1,
            );
            const names = range.map((item) => item.name);
            setSelection(toggle ? [...selectedNames, ...names] : names);
        } else if (toggle) {
            selectionAnchor = name;
            setSelection(
                selected.has(name)
                    ? selectedNames.filter((value) => value.toLowerCase() !== name)
                    : [...selectedNames, pkg.name],
            );
        } else {
            selectPackage(pkg);
        }
    }

    function selectPackageFromKeyboard(event: KeyboardEvent, pkg: PackageItem): void {
        if (event.target !== event.currentTarget) return;
        const installed = (event.currentTarget as HTMLElement).classList.contains('package-item');
        if (installed && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'a') {
            event.preventDefault();
            selectionAnchor = pkg.name.toLowerCase();
            setSelection(filteredPackages.map((item) => item.name));
        } else if (installed && event.key === 'Escape') {
            event.preventDefault();
            clearSelection();
        } else if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            if (installed) selectInstalled(pkg, event);
            else selectPackage(pkg);
        } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
            const element = event.currentTarget as HTMLElement;
            const entries = Array.from(
                element.parentElement?.querySelectorAll<HTMLElement>(
                    '.package-item, .search-result',
                ) ?? [],
            );
            const current = entries.indexOf(element);
            const next =
                event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                      ? entries.length - 1
                      : Math.max(
                            0,
                            Math.min(
                                entries.length - 1,
                                current + (event.key === 'ArrowDown' ? 1 : -1),
                            ),
                        );
            event.preventDefault();
            entries[next]?.focus();
            if (installed && filteredPackages[next]) {
                if (event.shiftKey) {
                    selectionAnchor ??= pkg.name.toLowerCase();
                    selectInstalled(filteredPackages[next], event);
                } else {
                    // Moving focus alone must not open an editor or replace a multi-selection.
                    selectionAnchor = filteredPackages[next].name.toLowerCase();
                }
            } else {
                entries[next]?.click();
            }
        }
    }

    function clearSelection(): void {
        selectedNames = [];
        selectionAnchor = undefined;
        connection?.sendNotification('packages/setSelected', { sessionId: activeSession?.id });
    }

    function toggleFilter(filter: 'outdated' | 'attached'): void {
        const active = parsedFilter[filter];
        filterText = filterText
            .replace(/@(\w+)(?::([\w-]+))?/gi, (match, key: string, value?: string) =>
                key.toLowerCase() === filter && value === undefined ? '' : match,
            )
            .replace(/\s+/g, ' ')
            .trim();
        if (!active) filterText = `@${filter} ${filterText}`.trim();
        clearSelection();
    }

    function toggleSort(): void {
        const sort = parsedFilter.descending ? 'name' : 'name-desc';
        filterText = `@sort:${sort} ${filterText.replace(/@sort:[\w-]+/gi, '').trim()}`.trim();
        clearSelection();
    }

    function setItemSize(nextSize: 'card' | 'row'): void {
        itemSize = nextSize;
        connection?.sendNotification('packages/setItemSize', {
            itemSize: nextSize,
        });
    }

    function clearSearch(): void {
        searchGeneration++;
        searchLoading = false;
        searchText = '';
        searchResults = [];
    }

    function onInstallKeydown(event: KeyboardEvent): void {
        if (event.key === 'Enter') {
            void installFromInput();
        }
    }

    function onSearchKeydown(event: KeyboardEvent): void {
        if (event.key === 'Enter') {
            void searchPackages();
        }
    }

    onMount(() => {
        const rpc = getRpcConnection();
        connection = rpc;
        const stateDisposable = rpc.onNotification('packages/state', (state: unknown) =>
            applyState(state as PackagesState),
        );
        void requestState().catch((error) => {
            operationError = getErrorMessage(error);
        });

        return () => {
            stateDisposable.dispose();
        };
    });

    onDestroy(() => {
        sessionGeneration++;
        searchGeneration++;
        connection = undefined;
    });
</script>

<main class={['packages-view', { busy }]}>
    <header class="packages-toolbar">
        <div class="session-label" title={activeSession?.name ?? ''}>
            {#if activeSession}
                <span class="codicon codicon-debug-start"></span>
                <span class="session-name">{activeSession.name}</span>
            {:else}
                <span class="codicon codicon-package"></span>
                <span class="session-name">{localize('packages.title', 'Packages')}</span>
            {/if}
        </div>
        <div class="toolbar-actions">
            <button
                class={{ active: itemSize === 'card' }}
                title={localize('packages.cards', 'Card view')}
                aria-label={localize('packages.cards', 'Card view')}
                disabled={busy}
                onclick={() => setItemSize('card')}
            >
                <span class="codicon codicon-list-selection"></span>
            </button>
            <button
                class={{ active: itemSize === 'row' }}
                title={localize('packages.rows', 'Row view')}
                aria-label={localize('packages.rows', 'Row view')}
                disabled={busy}
                onclick={() => setItemSize('row')}
            >
                <span class="codicon codicon-list-flat"></span>
            </button>
            <button
                title={localize('packages.refresh', 'Refresh')}
                aria-label={localize('packages.refresh', 'Refresh')}
                disabled={!activeSession || busy}
                onclick={refreshPackages}
            >
                <span
                    class={[
                        'codicon',
                        {
                            'codicon-refresh': !busy,
                            'codicon-loading': busy,
                            spin: busy,
                        },
                    ]}
                ></span>
            </button>
        </div>
    </header>

    {#if operationError}
        <div class="error-row" title={operationError}>
            <span class="codicon codicon-warning"></span>
            <span>{operationError}</span>
        </div>
    {/if}

    {#if activeSession}
        <section class="package-controls">
            <div class="input-row">
                <input
                    type="text"
                    placeholder={localize('packages.spec', 'pkg or pkg@version')}
                    bind:value={installText}
                    disabled={busy}
                    onkeydown={onInstallKeydown}
                />
                <button
                    title={localize('packages.detail.install', 'Install')}
                    aria-label={localize('packages.detail.install', 'Install')}
                    disabled={busy || !installText.trim()}
                    onclick={installFromInput}
                >
                    <span class="codicon codicon-add"></span>
                </button>
            </div>

            <div class="input-row">
                <input
                    type="text"
                    placeholder={localize('packages.repository', 'Search repository')}
                    bind:value={searchText}
                    disabled={busy || searchLoading}
                    onkeydown={onSearchKeydown}
                />
                {#if searchText}
                    <button
                        title={localize('packages.clearSearch', 'Clear search')}
                        aria-label={localize('packages.clearSearch', 'Clear search')}
                        disabled={busy || searchLoading}
                        onclick={clearSearch}
                    >
                        <span class="codicon codicon-close"></span>
                    </button>
                {/if}
                <button
                    title={localize('packages.search', 'Search')}
                    aria-label={localize('packages.search', 'Search')}
                    disabled={busy || searchLoading || !searchText.trim()}
                    onclick={searchPackages}
                >
                    <span
                        class={[
                            'codicon',
                            {
                                'codicon-search': !searchLoading,
                                'codicon-loading': searchLoading,
                                spin: searchLoading,
                            },
                        ]}
                    ></span>
                </button>
            </div>
        </section>

        {#if searchResults.length > 0}
            <section class="search-results">
                {#each searchResults as pkg (pkg.name.toLowerCase())}
                    <div
                        class="search-result"
                        role="button"
                        tabindex="0"
                        onclick={(event) => {
                            if (event.detail < 2) selectPackage(pkg);
                        }}
                        ondblclick={(event) => {
                            if (!(event.target as HTMLElement).closest('button'))
                                selectPackage(pkg, true);
                        }}
                        onkeydown={(event) => selectPackageFromKeyboard(event, pkg)}
                    >
                        <span class="result-text">
                            <span class="result-name">{pkg.displayName || pkg.name}</span>
                            <span class="result-version">{pkg.version}</span>
                        </span>
                        <span class="result-actions">
                            {#if installedPackageNames.has(pkg.name.toLowerCase())}
                                <span class="installed-label"
                                    >{localize('packages.installed', 'Installed')}</span
                                >
                            {:else}
                                <button
                                    title={localize('packages.detail.install', 'Install')}
                                    aria-label={localize(
                                        'packages.installName',
                                        'Install {0}',
                                        pkg.name,
                                    )}
                                    disabled={busy}
                                    onclick={(event) => {
                                        event.stopPropagation();
                                        void installPackage(pkg);
                                    }}
                                >
                                    <span class="codicon codicon-add"></span>
                                </button>
                            {/if}
                        </span>
                    </div>
                {/each}
            </section>
        {/if}

        <section class="list-header">
            {#if selectedNames.length > 1}
                <div class="package-count" role="status">
                    {localize('packages.selected', '{0} selected', selectedNames.length)}
                </div>
                <button
                    title={updateLabel}
                    aria-label={updateLabel}
                    disabled={busy || !updates.length}
                    onclick={() =>
                        runStateRequest('packages/update', {
                            packages: updates.map((pkg) => ({
                                name: pkg.name,
                                version: pkg.latestVersion,
                            })),
                        })}
                >
                    <span class="codicon codicon-arrow-up"></span>
                </button>
                <button
                    title={uninstallLabel}
                    aria-label={uninstallLabel}
                    disabled={busy || !removable.length}
                    onclick={() =>
                        runStateRequest('packages/uninstall', {
                            packageNames: removable.map((pkg) => pkg.name),
                        })}
                >
                    <span class="codicon codicon-trash"></span>
                </button>
                <button
                    title={localize('packages.clearSelection', 'Clear selection')}
                    aria-label={localize('packages.clearSelection', 'Clear selection')}
                    onclick={clearSelection}
                >
                    <span class="codicon codicon-close"></span>
                </button>
            {:else}
                <div class="package-count">
                    <span
                        >{localize(
                            'packages.installedCount',
                            '{0} installed',
                            filteredPackages.length,
                        )}</span
                    >
                    {#if outdatedCount > 0}
                        <span class="outdated-count"
                            >{localize(
                                'packages.outdatedCount',
                                '{0} outdated',
                                outdatedCount,
                            )}</span
                        >
                    {/if}
                </div>
                <button
                    title={localize('packages.updateAll', 'Update all')}
                    aria-label={localize('packages.updateAll', 'Update all')}
                    disabled={busy}
                    onclick={updateAllPackages}
                >
                    <span class="codicon codicon-cloud-download"></span>
                </button>
            {/if}
        </section>

        <div class="filter-row">
            <span class="codicon codicon-filter"></span>
            <input
                type="text"
                placeholder={localize('packages.filter', 'Filter packages')}
                bind:value={filterText}
                oninput={clearSelection}
            />
            <button
                class={{ active: parsedFilter.outdated }}
                aria-pressed={parsedFilter.outdated}
                title={localize('packages.outdated', 'Outdated packages')}
                aria-label={localize('packages.outdated', 'Outdated packages')}
                onclick={() => toggleFilter('outdated')}
                ><span class="codicon codicon-arrow-up"></span></button
            >
            <button
                class={{ active: parsedFilter.attached }}
                aria-pressed={parsedFilter.attached}
                title={localize('packages.attached', 'Attached packages')}
                aria-label={localize('packages.attached', 'Attached packages')}
                onclick={() => toggleFilter('attached')}
                ><span class="codicon codicon-plug"></span></button
            >
            <button
                title={parsedFilter.descending
                    ? localize('packages.sortAscending', 'Sort by name (A-Z)')
                    : localize('packages.sortDescending', 'Sort by name (Z-A)')}
                aria-label={parsedFilter.descending
                    ? localize('packages.sortAscending', 'Sort by name (A-Z)')
                    : localize('packages.sortDescending', 'Sort by name (Z-A)')}
                onclick={toggleSort}><span class="codicon codicon-sort-precedence"></span></button
            >
        </div>

        <section class={['package-list', { 'row-mode': itemSize === 'row' }]}>
            {#if filteredPackages.length === 0}
                <div class="empty-state">
                    <span class="codicon codicon-package"></span>
                    <span
                        >{filterText.trim()
                            ? localize('packages.noMatches', 'No matching packages')
                            : localize('packages.empty', 'No packages')}</span
                    >
                </div>
            {:else}
                {#each filteredPackages as pkg (pkg.name.toLowerCase())}
                    <div
                        class={[
                            'package-item',
                            {
                                selected: selected.has(pkg.name.toLowerCase()),
                                attached: pkg.attached,
                                outdated: pkg.outdated && !isBundledOnly(pkg),
                            },
                        ]}
                        aria-pressed={selected.has(pkg.name.toLowerCase())}
                        role="button"
                        tabindex="0"
                        onclick={(event) => {
                            if (event.detail < 2) selectInstalled(pkg, event);
                        }}
                        ondblclick={(event) => {
                            if (
                                !event.ctrlKey &&
                                !event.metaKey &&
                                !event.shiftKey &&
                                !(event.target as HTMLElement).closest('button')
                            ) {
                                selectPackage(pkg, true);
                            }
                        }}
                        onkeydown={(event) => selectPackageFromKeyboard(event, pkg)}
                    >
                        <span class="package-main">
                            <span class="package-title">
                                <span class="package-name">{pkg.displayName || pkg.name}</span>
                                {#if pkg.bundled}
                                    <span
                                        class="bundled"
                                        title={isBundledOnly(pkg)
                                            ? localize(
                                                  'packages.bundledOnly',
                                                  'Provided by the interpreter. No separate environment copy is installed.',
                                              )
                                            : undefined}
                                        >{localize('packages.bundled', 'Bundled')}</span
                                    >
                                {/if}
                                {#if pkg.attached}
                                    <span
                                        class="attached-dot"
                                        title={localize('packages.detail.attached', 'Attached')}
                                    ></span>
                                {/if}
                            </span>
                            {#if itemSize === 'card' && pkg.description}
                                <span class="package-description" title={pkg.description}
                                    >{pkg.description}</span
                                >
                            {/if}
                        </span>

                        <span class="package-version">
                            <span>{pkg.version}</span>
                            {#if pkg.environmentVersion !== undefined}
                                <span
                                    >{localize(
                                        'packages.environmentVersion',
                                        'Environment {0}',
                                        pkg.environmentVersion,
                                    )}</span
                                >
                            {/if}
                            {#if pkg.outdated && pkg.latestVersion && !isBundledOnly(pkg)}
                                <span class="latest-version">{pkg.latestVersion}</span>
                            {/if}
                        </span>

                        <span class="package-actions">
                            {#if pkg.outdated && !isBundledOnly(pkg)}
                                <button
                                    title={localize(
                                        'packages.changeVersion',
                                        'Select package version',
                                    )}
                                    aria-label={localize(
                                        'packages.updateName',
                                        'Update {0}',
                                        pkg.name,
                                    )}
                                    disabled={busy}
                                    onclick={(event) => {
                                        event.stopPropagation();
                                        void updatePackage(pkg);
                                    }}
                                >
                                    <span class="codicon codicon-arrow-up"></span>
                                </button>
                            {/if}
                            <button
                                title={isBundledOnly(pkg)
                                    ? localize(
                                          'packages.bundledOnly',
                                          'Provided by the interpreter. No separate environment copy is installed.',
                                      )
                                    : localize('packages.uninstallName', 'Uninstall {0}', pkg.name)}
                                aria-label={localize(
                                    'packages.uninstallName',
                                    'Uninstall {0}',
                                    pkg.name,
                                )}
                                disabled={busy || isBundledOnly(pkg)}
                                onclick={(event) => {
                                    event.stopPropagation();
                                    void uninstallPackage(pkg);
                                }}
                            >
                                <span class="codicon codicon-trash"></span>
                            </button>
                        </span>
                    </div>
                {/each}
            {/if}
        </section>
    {:else}
        <section class="empty-state full">
            <span class="codicon codicon-package"></span>
            <span>{localize('packages.noSession', 'No active package session')}</span>
        </section>
    {/if}
</main>
