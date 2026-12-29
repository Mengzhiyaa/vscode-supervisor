<script lang="ts">
    /**
     * ConsoleInstance.svelte - Per-session console view
     * Based on Positron's ConsoleInstance in consoleInstance.tsx
     */
    import { onMount, onDestroy, untrack } from 'svelte';
    import { shiftWheelToHorizontal } from '$lib/wheel';
    import ContextMenu, { type ContextMenuEntry } from '../shared/ContextMenu.svelte';
    import ConsoleInstanceItems from './ConsoleInstanceItems.svelte';
    import ConsoleSearchWidget from './ConsoleSearchWidget.svelte';
    import SubmittingOverlay from './SubmittingOverlay.svelte';
    import type { ConsoleInstanceModel } from './models/consoleInstance';
    import { getRpcConnection, getVsCodeState, setVsCodeState } from '../lib/rpc/client';
    import {
        type SearchOptions,
        type SearchMatch,
        defaultSearchOptions,
        buildSearchRegex,
        findMatchesInDOM,
        applyHighlights,
        clearHighlights,
        scrollCurrentMatchIntoView,
    } from './utils/consoleSearch';
    import { copyScopedSelection, getScopedSelection } from './utils/selectionUtils';
    import { localize } from '$lib/localization';

    /** Persisted state structure for this console */
    interface ConsolePersistedState {
        scrollPositions?: Record<string, number>;
        scrollLocked?: Record<string, boolean>;
    }

    // Props
    let {
        consoleInstance,
        active = false,
        width = 600,
        revealRequest = undefined,
        openSearchRequest = undefined,
        findCommandRequest = undefined,
        languageAssetsVersion = 0,
        charWidth = 0,
        submitting = false,
        onRenameSession,
        onSelectAll,
        onFocusInput,
        onInsertText,
        onPasteText,
        onRestart = undefined,
        onInputAnchorReady = undefined,
        onScrollLockChanged = undefined,
        onWidthInCharsChanged = undefined,
        onCancelSubmission = undefined,
        onFindVisibilityChanged = undefined,
    }: {
        consoleInstance: ConsoleInstanceModel;
        active: boolean;
        width: number;
        revealRequest: { sessionId: string; executionId: string; nonce: number } | undefined;
        openSearchRequest: { sessionId: string; nonce: number } | undefined;
        findCommandRequest:
            | {
                  sessionId: string;
                  command: 'focus' | 'next' | 'previous' | 'close';
                  nonce: number;
              }
            | undefined;
        languageAssetsVersion?: number;
        charWidth: number;
        submitting?: boolean;
        onRenameSession: (id: string) => void;
        onSelectAll: () => void;
        onFocusInput: () => void;
        onInsertText: (text: string) => void;
        onPasteText: (text: string) => void;
        onRestart?: () => void | Promise<void>;
        onInputAnchorReady?: (sessionId: string, anchor: HTMLDivElement | null) => void;
        onScrollLockChanged?: (sessionId: string, scrollLocked: boolean) => void;
        onWidthInCharsChanged?: (sessionId: string, widthInChars: number) => void;
        onCancelSubmission?: (sessionId: string) => void;
        onFindVisibilityChanged?: (visible: boolean) => void;
    } = $props();

    const session = $derived.by(() => ({
        id: consoleInstance.sessionId,
        name: consoleInstance.sessionName,
        runtimeName: consoleInstance.runtimeName,
        languageId: consoleInstance.languageId,
        state: consoleInstance.state,
    }));
    const runtimeItems = $derived(consoleInstance.runtimeItems);
    const runtimeItemsMarker = $derived(consoleInstance.runtimeItemsMarker);
    const executeScrollMarker = $derived(consoleInstance.executeScrollMarker);
    const wordWrap = $derived(consoleInstance.wordWrap);

    // State
    let scrollLocked = $state(false);
    // svelte-ignore non_reactive_update
    let consoleInstanceRef: HTMLDivElement;
    let isInitialMount = $state(true);
    let hasRestoredScroll = $state(false);
    let lastRevealNonce = $state<number | undefined>(undefined);
    let lastOpenSearchNonce = $state<number | undefined>(undefined);
    let lastFindCommandNonce = $state<number | undefined>(undefined);
    let lastWidthInChars = $state<number | undefined>(undefined);
    let inputAnchorRef: HTMLDivElement;
    let widthInCharsAnimationFrame: number | undefined;
    let lastRuntimeItemsMarker = $state(0);
    let lastExecuteScrollMarker = $state(0);
    let expectedProgrammaticScrollTop: number | undefined;
    let lastObservedSize: { scrollHeight: number; clientHeight: number } | undefined;
    let instanceResizeObserver: ResizeObserver | undefined;
    let showSubmittingOverlay = $state(false);

    // Search state
    let searchVisible = $state(false);
    let searchFocusNonce = $state(0);
    let searchQuery = $state('');
    let searchOptions = $state<SearchOptions>({ ...defaultSearchOptions });
    let searchMatches = $state<SearchMatch[]>([]);
    let currentMatchIndex = $state(0);
    let searchInputDebounceTimer: ReturnType<typeof setTimeout> | undefined;
    let searchContentRefreshTimer: ReturnType<typeof setTimeout> | undefined;
    let searchNavigationRevision = 0;
    let searchContentObserver: MutationObserver | undefined;
    let showContextMenu = $state(false);
    let contextMenuX = $state(0);
    let contextMenuY = $state(0);
    let contextMenuClipboardText = $state('');
    let contextMenuCopyEnabled = $state(false);
    let composingInput = $state(false);

    const contextMenuEntries = $derived.by((): ContextMenuEntry[] => [
        {
            label: localize('common.copy', 'Copy'),
            disabled: !contextMenuCopyEnabled,
            onSelected: copySelection,
        },
        {
            label: localize('common.paste', 'Paste'),
            disabled: contextMenuClipboardText === '',
            onSelected: () => {
                pasteText(contextMenuClipboardText);
            },
        },
        { separator: true },
        {
            label: localize('common.selectAll', 'Select All'),
            onSelected: () => onSelectAll(),
        },
        ...(consoleInstance.sessionMode === 'console' &&
        consoleInstance.runtimeAttached &&
        session.state !== 'exited'
            ? [
                  { separator: true as const },
                  {
                      label: localize('console.rename', 'Rename...'),
                      onSelected: () => onRenameSession(session.id),
                  },
              ]
            : []),
    ]);

    /**
     * Saves the current scroll position to VS Code state.
     * This persists across webview hide/show and even disposal.
     */
    function saveScrollPosition() {
        if (!consoleInstanceRef) return;

        const state = getVsCodeState<ConsolePersistedState>() || {};
        state.scrollPositions = state.scrollPositions || {};
        state.scrollLocked = state.scrollLocked || {};

        state.scrollPositions[session.id] = consoleInstanceRef.scrollTop;
        state.scrollLocked[session.id] = scrollLocked;

        setVsCodeState(state);
    }

    function distanceFromBottom(container: HTMLDivElement): number {
        return Math.abs(container.scrollHeight - container.clientHeight - container.scrollTop);
    }

    function setScrollLocked(nextScrollLocked: boolean, forceNotify: boolean = false) {
        const changed = scrollLocked !== nextScrollLocked;
        scrollLocked = nextScrollLocked;

        if (changed || forceNotify) {
            onScrollLockChanged?.(session.id, nextScrollLocked);
        }
    }

    /**
     * Restores the scroll position from VS Code state.
     */
    function restoreScrollPosition() {
        if (!consoleInstanceRef || hasRestoredScroll) return;

        const state = getVsCodeState<ConsolePersistedState>();
        if (state?.scrollPositions?.[session.id] !== undefined) {
            const savedPosition = state.scrollPositions[session.id];
            const savedLocked = state.scrollLocked?.[session.id] ?? false;

            requestAnimationFrame(() => {
                if (consoleInstanceRef) {
                    setProgrammaticScrollTop(savedPosition);
                    setScrollLocked(savedLocked, true);
                    hasRestoredScroll = true;
                }
            });
        } else {
            setScrollLocked(false, true);
            hasRestoredScroll = true;
        }
    }

    /**
     * Handle scroll events for scroll lock
     */
    function handleScroll(e: Event) {
        const container = e.target as HTMLDivElement;
        const currentSize = {
            scrollHeight: container.scrollHeight,
            clientHeight: container.clientHeight,
        };

        const expectedScrollTop = expectedProgrammaticScrollTop;
        expectedProgrammaticScrollTop = undefined;
        const maximumScrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
        if (
            expectedScrollTop !== undefined &&
            Math.abs(container.scrollTop - Math.min(expectedScrollTop, maximumScrollTop)) < 1
        ) {
            lastObservedSize = currentSize;
            return;
        }

        const sizeChanged =
            lastObservedSize !== undefined &&
            (currentSize.scrollHeight !== lastObservedSize.scrollHeight ||
                currentSize.clientHeight !== lastObservedSize.clientHeight);
        lastObservedSize = currentSize;
        // A different position overrides our pending programmatic scroll, even
        // if the input layout also changed before the user's scroll event.
        if (sizeChanged && expectedScrollTop === undefined) {
            return;
        }

        const scrollPosition = distanceFromBottom(container);

        // Update scroll lock state
        setScrollLocked(scrollPosition >= 1);

        // Save scroll position for persistence
        saveScrollPosition();
    }

    function setProgrammaticScrollTop(position: number) {
        if (!consoleInstanceRef) return;

        const previousScrollTop = consoleInstanceRef.scrollTop;
        consoleInstanceRef.scrollTop = position;
        // A no-op scroll does not emit an event. Only ignore an event at the
        // position we actually wrote, so a later user scroll still locks output.
        expectedProgrammaticScrollTop =
            previousScrollTop !== consoleInstanceRef.scrollTop
                ? consoleInstanceRef.scrollTop
                : undefined;
        lastObservedSize = {
            scrollHeight: consoleInstanceRef.scrollHeight,
            clientHeight: consoleInstanceRef.clientHeight,
        };
    }

    /**
     * Scroll to bottom
     */
    function scrollToBottom() {
        setScrollLocked(false);
        if (consoleInstanceRef) {
            setProgrammaticScrollTop(consoleInstanceRef.scrollHeight);
            saveScrollPosition();
        }
    }

    /**
     * Scroll to bottom if not locked
     */
    function scrollToBottomIfNeeded() {
        if (!scrollLocked && consoleInstanceRef) {
            requestAnimationFrame(() => {
                if (scrollLocked || !consoleInstanceRef) {
                    return;
                }
                setProgrammaticScrollTop(consoleInstanceRef.scrollHeight);
                saveScrollPosition();
            });
        }
    }

    /**
     * Handle click to focus input
     */
    function handleClick(event: MouseEvent) {
        closeContextMenu();

        const fileLink =
            event.target instanceof Element
                ? event.target.closest<HTMLElement>('.console-file-link')
                : null;
        if (fileLink) {
            event.preventDefault();
            // Do not refocus the Console after the editor has been opened.
            event.stopPropagation();
            if (
                fileLink.dataset.consoleAnsiHyperlink === 'true' ||
                event.ctrlKey ||
                event.metaKey ||
                event.detail === 0
            ) {
                void getRpcConnection().sendNotification('console/openFile', {
                    sessionId: session.id,
                    path: fileLink.dataset.consoleFilePath,
                    line: Number(fileLink.dataset.consoleFileLine),
                    column: fileLink.dataset.consoleFileColumn
                        ? Number(fileLink.dataset.consoleFileColumn)
                        : undefined,
                });
            }
            return;
        }

        // The search widget is an interactive control inside the console
        // instance. Do not move focus to the Monaco input when a click starts
        // in the find box (or one of its buttons); doing so prevents native
        // text selection and clipboard shortcuts in the search input.
        if (event.target instanceof Element && event.target.closest('.search-widget')) {
            return;
        }

        const selection = window.getSelection();
        if ((!selection || selection.type !== 'Range') && !scrollLocked) {
            onFocusInput();
        }
    }

    function getConsoleSelection(): Selection | null {
        return getScopedSelection(consoleInstanceRef);
    }

    function copySelection() {
        copyScopedSelection(consoleInstanceRef);
    }

    function pasteText(text: string) {
        if (!text.length) {
            onFocusInput();
            return;
        }

        scrollToBottom();
        onPasteText(text);
    }

    function closeContextMenu() {
        showContextMenu = false;
    }

    async function handleContextMenu(event: MouseEvent) {
        if (isPromptInputTarget(event.target)) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();

        const selection = getConsoleSelection();
        contextMenuCopyEnabled = selection?.type === 'Range';

        try {
            contextMenuClipboardText = await navigator.clipboard.readText();
        } catch {
            contextMenuClipboardText = '';
        }

        contextMenuX = event.clientX;
        contextMenuY = event.clientY;
        showContextMenu = true;
    }

    /**
     * Handle keyboard shortcuts
     */
    // --- Search methods ---
    const searchHighlightOwner = {};

    function getSearchContainer(): HTMLElement | null {
        return consoleInstanceRef?.querySelector('.console-instance-container') ?? null;
    }

    function clearSearchResults() {
        searchMatches = [];
        currentMatchIndex = 0;
        clearHighlights(searchHighlightOwner);
    }

    function scheduleSearchRefresh(preserveCurrentIndex = true, immediate = false) {
        if (!active || !searchVisible || !searchQuery || !consoleInstanceRef) {
            return;
        }

        if (searchContentRefreshTimer) {
            clearTimeout(searchContentRefreshTimer);
        }

        searchContentRefreshTimer = setTimeout(
            () => {
                searchContentRefreshTimer = undefined;
                performSearch(searchQuery, searchOptions, preserveCurrentIndex);
            },
            immediate ? 0 : 60,
        );
    }

    function observeSearchContent() {
        searchContentObserver?.disconnect();

        const container = getSearchContainer();
        if (!container) {
            return;
        }

        searchContentObserver = new MutationObserver((mutations) => {
            if (!active || !searchVisible || !searchQuery) {
                return;
            }

            const hasRelevantMutation = mutations.some(
                (mutation) =>
                    mutation.type === 'characterData' ||
                    mutation.addedNodes.length > 0 ||
                    mutation.removedNodes.length > 0,
            );
            if (!hasRelevantMutation) {
                return;
            }

            scheduleSearchRefresh(true);
        });

        searchContentObserver.observe(container, {
            childList: true,
            subtree: true,
            characterData: true,
        });
    }

    function openSearch() {
        searchVisible = true;
        searchFocusNonce += 1;
        scheduleSearchRefresh(true, true);
        onFindVisibilityChanged?.(true);
    }

    function closeSearch() {
        searchVisible = false;
        if (searchInputDebounceTimer) {
            clearTimeout(searchInputDebounceTimer);
            searchInputDebounceTimer = undefined;
        }
        if (searchContentRefreshTimer) {
            clearTimeout(searchContentRefreshTimer);
            searchContentRefreshTimer = undefined;
        }
        clearSearchResults();
        onFindVisibilityChanged?.(false);
    }

    function handleSearch(
        query: string,
        options: {
            caseSensitive: boolean;
            useRegex: boolean;
            wholeWord: boolean;
        },
    ) {
        searchQuery = query;
        searchOptions = { ...options };

        // Debounce search for performance
        if (searchInputDebounceTimer) {
            clearTimeout(searchInputDebounceTimer);
        }
        if (!active || !searchVisible) {
            searchInputDebounceTimer = undefined;
            return;
        }
        const navigationRevision = searchNavigationRevision;
        searchInputDebounceTimer = setTimeout(() => {
            searchInputDebounceTimer = undefined;
            performSearch(query, options, searchNavigationRevision !== navigationRevision);
        }, 150);
    }

    function performSearch(query: string, options: SearchOptions, preserveCurrentIndex = false) {
        if (!active || !searchVisible) {
            return;
        }
        if (!query || !consoleInstanceRef) {
            clearSearchResults();
            return;
        }

        const regex = buildSearchRegex(query, options);
        if (!regex) {
            clearSearchResults();
            return;
        }

        // Search within the console-instance-container (excludes search widget)
        const container = getSearchContainer();
        if (!container) {
            clearSearchResults();
            return;
        }

        const matches = findMatchesInDOM(container, regex);
        searchMatches = matches;
        currentMatchIndex =
            matches.length === 0
                ? -1
                : preserveCurrentIndex
                  ? Math.min(Math.max(currentMatchIndex, 0), matches.length - 1)
                  : 0;

        applyHighlights(searchMatches, currentMatchIndex, searchHighlightOwner);
        if (matches.length > 0) {
            scrollCurrentMatchIntoView(searchMatches, currentMatchIndex);
        }
    }

    function navigateNextMatch() {
        if (!active || !searchVisible || searchMatches.length === 0) return;
        searchNavigationRevision += 1;
        currentMatchIndex = (currentMatchIndex + 1) % searchMatches.length;
        applyHighlights(searchMatches, currentMatchIndex, searchHighlightOwner);
        scrollCurrentMatchIntoView(searchMatches, currentMatchIndex);
    }

    function navigatePreviousMatch() {
        if (!active || !searchVisible || searchMatches.length === 0) return;
        searchNavigationRevision += 1;
        currentMatchIndex = (currentMatchIndex - 1 + searchMatches.length) % searchMatches.length;
        applyHighlights(searchMatches, currentMatchIndex, searchHighlightOwner);
        scrollCurrentMatchIntoView(searchMatches, currentMatchIndex);
    }

    // --- Keyboard shortcut handling ---

    function isPromptInputTarget(target: EventTarget | null): boolean {
        return (
            target instanceof Element &&
            target.closest(
                '.activity-prompt .editor-input-container, .activity-prompt .password-input',
            ) !== null
        );
    }

    function handleKeyDown(e: KeyboardEvent) {
        // Prompt editors own typing, selection, clipboard and cursor movement.
        // They live in the transcript, outside the ordinary input anchor.
        if (isPromptInputTarget(e.target)) {
            return;
        }
        // Keep native text editing shortcuts working in the find input. This
        // handler owns the console-level Ctrl/Cmd+C/V/A shortcuts, but must
        // not redirect them while the search widget is focused.
        const isSearchWidgetTarget =
            e.target instanceof Element && e.target.closest('.search-widget') !== null;

        // Find controls own their keyboard input. Let these events continue to
        // the webview/window keyboard layer so native clipboard shortcuts work.
        if (isSearchWidgetTarget) {
            return;
        }

        if (showContextMenu) {
            closeContextMenu();
        }

        const isCmdOrCtrl = e.ctrlKey || e.metaKey;
        const noOtherModifiers = !e.shiftKey && !e.altKey;
        const onlyShiftKey = e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;

        if (isCmdOrCtrl && noOtherModifiers) {
            switch (e.key.toLowerCase()) {
                case 'f': {
                    // Open search
                    e.preventDefault();
                    e.stopPropagation();
                    openSearch();
                    break;
                }
                case 'c': {
                    // Copy selected text
                    if (copyScopedSelection(consoleInstanceRef)) {
                        e.preventDefault();
                        e.stopPropagation();
                    }
                    break;
                }
                case 'a': {
                    // Select all console output
                    e.preventDefault();
                    e.stopPropagation();
                    onSelectAll();
                    break;
                }
                case 'v': {
                    e.preventDefault();
                    e.stopPropagation();
                    void navigator.clipboard
                        .readText()
                        .then((text) => {
                            pasteText(text);
                        })
                        .catch(() => {
                            onFocusInput();
                        });
                    break;
                }
            }
        }

        // F3 / Shift+F3 for next/previous match
        if (e.key === 'F3' && searchVisible) {
            e.preventDefault();
            e.stopPropagation();
            if (e.shiftKey) {
                navigatePreviousMatch();
            } else {
                navigateNextMatch();
            }
        }

        // Scrolling keys
        if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) {
            switch (e.key) {
                case 'PageUp':
                    e.preventDefault();
                    setScrollLocked(true);
                    consoleInstanceRef.scrollTop -= consoleInstanceRef.clientHeight * 0.9;
                    saveScrollPosition();
                    break;
                case 'PageDown':
                    e.preventDefault();
                    consoleInstanceRef.scrollTop += consoleInstanceRef.clientHeight * 0.9;
                    saveScrollPosition();
                    break;
                case 'Home':
                    e.preventDefault();
                    setScrollLocked(true);
                    consoleInstanceRef.scrollTop = 0;
                    saveScrollPosition();
                    break;
                case 'End':
                    e.preventDefault();
                    scrollToBottom();
                    break;
            }
        }

        // Only proxy printable characters when the event originates from
        // the console output area. If the event originated from the input
        // area (Monaco editor), let Monaco handle it natively so that
        // language features like autoClosingPairs work correctly.
        const isFromInputArea =
            inputAnchorRef && e.target instanceof Node && inputAnchorRef.contains(e.target);

        if (
            !isFromInputArea &&
            !isCmdOrCtrl &&
            (noOtherModifiers || onlyShiftKey) &&
            e.key.length === 1 &&
            !composingInput &&
            !searchVisible
        ) {
            e.preventDefault();
            e.stopPropagation();
            onInsertText(e.key);
        }
    }

    function handleCompositionStart(event: CompositionEvent) {
        if (isPromptInputTarget(event.target)) {
            return;
        }
        composingInput = true;
    }

    function handleCompositionEnd(event: CompositionEvent) {
        if (isPromptInputTarget(event.target)) {
            return;
        }
        composingInput = false;

        if (!event.data || searchVisible) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        onInsertText(event.data);
    }

    /**
     * Handle wheel events for scroll lock
     */
    function handleWheel(e: WheelEvent) {
        if (e.ctrlKey || e.defaultPrevented) return;
        e.stopPropagation();
        if (shiftWheelToHorizontal(e)) return;
        if (e.deltaY < 0 && !scrollLocked) {
            // Scrolling up engages scroll lock
            const scrollable = consoleInstanceRef.scrollHeight > consoleInstanceRef.clientHeight;
            setScrollLocked(scrollable);
        }
    }

    /**
     * Reveal (scroll to and highlight) a specific execution.
     */
    function revealExecution(executionId: string) {
        if (!consoleInstanceRef) return;

        const element = consoleInstanceRef.querySelector(`[data-execution-id="${executionId}"]`);
        if (!element) return;

        const activityInput = element.querySelector('.activity-input');
        if (!activityInput) return;

        element.scrollIntoView({ behavior: 'smooth', block: 'center' });
        activityInput.classList.add('revealed');

        window.setTimeout(() => {
            activityInput.classList.remove('revealed');
        }, 2000);
    }

    function updateWidthInCharsFromConsoleInstance() {
        if (!onWidthInCharsChanged || charWidth <= 0) {
            return;
        }

        // Measure the actual rendered viewport width so flex shrink, splitter width,
        // and native scrollbar width are reflected in the reported console width.
        const consoleInputWidth = (consoleInstanceRef?.clientWidth ?? 0) - 10;

        if (consoleInputWidth <= 0) {
            return;
        }

        const widthInChars = Math.max(40, Math.floor(consoleInputWidth / charWidth));

        if (widthInChars !== lastWidthInChars) {
            lastWidthInChars = widthInChars;
            onWidthInCharsChanged(session.id, widthInChars);
        }
    }

    function scheduleWidthInCharsUpdate() {
        if (widthInCharsAnimationFrame !== undefined) {
            cancelAnimationFrame(widthInCharsAnimationFrame);
        }

        widthInCharsAnimationFrame = requestAnimationFrame(() => {
            widthInCharsAnimationFrame = undefined;
            updateWidthInCharsFromConsoleInstance();
        });
    }

    // Restore scroll position on mount
    onMount(() => {
        if (onInputAnchorReady && inputAnchorRef) {
            onInputAnchorReady(session.id, inputAnchorRef);
        }

        // Wait for DOM to be ready, then restore scroll position
        requestAnimationFrame(() => {
            restoreScrollPosition();
            observeSearchContent();
            isInitialMount = false;
        });

        instanceResizeObserver = new ResizeObserver(() => {
            scheduleWidthInCharsUpdate();
            if (!active || scrollLocked || !consoleInstanceRef) {
                return;
            }
            setProgrammaticScrollTop(consoleInstanceRef.scrollHeight);
        });
        instanceResizeObserver.observe(consoleInstanceRef);
        scheduleWidthInCharsUpdate();
    });

    // Clean up search on destroy
    onDestroy(() => {
        if (active && searchVisible) {
            onFindVisibilityChanged?.(false);
        }
        onInputAnchorReady?.(session.id, null);
        clearHighlights(searchHighlightOwner);
        if (searchInputDebounceTimer) {
            clearTimeout(searchInputDebounceTimer);
        }
        if (searchContentRefreshTimer) {
            clearTimeout(searchContentRefreshTimer);
        }
        searchContentObserver?.disconnect();
        instanceResizeObserver?.disconnect();
        if (widthInCharsAnimationFrame !== undefined) {
            cancelAnimationFrame(widthInCharsAnimationFrame);
        }
    });

    $effect(() => {
        if (active) {
            onFindVisibilityChanged?.(searchVisible);
            if (searchVisible) {
                untrack(() => scheduleSearchRefresh(true, true));
            }
        } else {
            clearHighlights(searchHighlightOwner);
            if (searchInputDebounceTimer) {
                clearTimeout(searchInputDebounceTimer);
                searchInputDebounceTimer = undefined;
            }
            if (searchContentRefreshTimer) {
                clearTimeout(searchContentRefreshTimer);
                searchContentRefreshTimer = undefined;
            }
        }
    });

    $effect(() => {
        if (!submitting) {
            showSubmittingOverlay = false;
            return;
        }

        const timer = setTimeout(() => {
            if (submitting) {
                showSubmittingOverlay = true;
            }
        }, 1000);
        return () => clearTimeout(timer);
    });

    $effect(() => {
        if (
            !findCommandRequest ||
            findCommandRequest.sessionId !== session.id ||
            findCommandRequest.nonce === lastFindCommandNonce
        ) {
            return;
        }

        lastFindCommandNonce = findCommandRequest.nonce;
        switch (findCommandRequest.command) {
            case 'focus':
                openSearch();
                break;
            case 'next':
                navigateNextMatch();
                break;
            case 'previous':
                navigatePreviousMatch();
                break;
            case 'close':
                closeSearch();
                break;
        }
    });

    $effect(() => {
        if (runtimeItemsMarker === lastRuntimeItemsMarker) {
            return;
        }

        lastRuntimeItemsMarker = runtimeItemsMarker;
        if (runtimeItemsMarker > 0 && !scrollLocked && !isInitialMount && hasRestoredScroll) {
            scrollToBottomIfNeeded();
        }
    });

    $effect(() => {
        if (
            revealRequest &&
            revealRequest.sessionId === session.id &&
            revealRequest.nonce !== lastRevealNonce
        ) {
            lastRevealNonce = revealRequest.nonce;
            revealExecution(revealRequest.executionId);
        }
    });

    $effect(() => {
        if (executeScrollMarker === lastExecuteScrollMarker) {
            return;
        }

        lastExecuteScrollMarker = executeScrollMarker;
        if (executeScrollMarker > 0) {
            scrollToBottom();
        }
    });

    $effect(() => {
        if (
            openSearchRequest &&
            openSearchRequest.sessionId === session.id &&
            openSearchRequest.nonce !== lastOpenSearchNonce
        ) {
            lastOpenSearchNonce = openSearchRequest.nonce;
            openSearch();
        }
    });

    // Adjust width to account for indentation (Positron pattern)
    const adjustedWidth = $derived(width - 10);

    $effect(() => {
        void adjustedWidth;
        void charWidth;
        void runtimeItems.length;
        void wordWrap;
        void active;
        void languageAssetsVersion;
        scheduleWidthInCharsUpdate();
    });
</script>

<div
    bind:this={consoleInstanceRef}
    id="console-panel-{session.id}"
    class={['console-instance', { hidden: !active }]}
    role="tabpanel"
    tabindex="0"
    aria-label={session.name || session.runtimeName}
    data-testid="console-{session.id}"
    style="width: {adjustedWidth}px; white-space: {wordWrap
        ? 'pre-wrap'
        : 'pre'}; overflow-x: {wordWrap
        ? 'hidden'
        : 'auto'}; --console-output-white-space: {wordWrap ? 'pre-wrap' : 'pre'};"
    style:--console-char-width={charWidth > 0 ? `${charWidth}px` : undefined}
    onclick={handleClick}
    onkeydown={handleKeyDown}
    oncompositionstart={handleCompositionStart}
    oncompositionend={handleCompositionEnd}
    onscroll={handleScroll}
    onwheel={handleWheel}
    oncontextmenu={handleContextMenu}
>
    <!-- Search Widget anchor: sticky keeps it at the scroll viewport top -->
    <div class="search-widget-anchor">
        <ConsoleSearchWidget
            visible={searchVisible}
            focusRequest={searchFocusNonce}
            matchCount={searchMatches.length}
            currentMatchIndex={Math.max(0, currentMatchIndex)}
            onSearch={handleSearch}
            onNextMatch={navigateNextMatch}
            onPreviousMatch={navigatePreviousMatch}
            onClose={closeSearch}
        />
    </div>

    <div class="console-instance-container">
        <!-- prettier-ignore -->
        <ConsoleInstanceItems
            {consoleInstance}
            {languageAssetsVersion}
            {charWidth}
            {onRestart}
        />
        <div class="console-input-anchor" bind:this={inputAnchorRef}></div>
    </div>
    <SubmittingOverlay
        visible={showSubmittingOverlay}
        onCancel={() => onCancelSubmission?.(session.id)}
    />
</div>

{#if showContextMenu && consoleInstanceRef}
    <ContextMenu
        entries={contextMenuEntries}
        anchorEl={consoleInstanceRef}
        anchorPoint={{ x: contextMenuX, y: contextMenuY }}
        onclose={closeContextMenu}
    />
{/if}

<style>
    .console-instance {
        top: 0;
        bottom: 0;
        left: 0;
        cursor: default;
        position: absolute;
        overflow-y: auto;
        overflow-x: hidden;
        padding-left: 10px;
        font-family: var(--console-content-font-family);
        font-size: var(--console-content-font-size);
        user-select: text;
        -ms-user-select: text;
        -moz-user-select: text;
        -webkit-user-select: text;

        /* Custom scrollbar */
        scrollbar-width: thin;
    }

    .console-instance::-webkit-scrollbar {
        width: 14px;
        height: 14px;
    }

    .console-instance::-webkit-scrollbar:vertical {
        border-left: 1px solid var(--vscode-positronScrollBar-border, var(--vscode-panel-border));
    }

    .console-instance::-webkit-scrollbar:horizontal {
        border-top: 1px solid var(--vscode-positronScrollBar-border, var(--vscode-panel-border));
    }

    .console-instance::-webkit-scrollbar-track {
        opacity: 0;
    }

    .console-instance::-webkit-scrollbar-thumb {
        min-height: 20px;
        background-color: var(--vscode-scrollbarSlider-background) !important;
    }

    .console-instance::-webkit-scrollbar-thumb:hover {
        cursor: pointer !important;
        background-color: var(--vscode-scrollbarSlider-hoverBackground) !important;
    }

    .console-instance::-webkit-scrollbar-corner {
        border-top: 1px solid var(--vscode-positronScrollBar-border, var(--vscode-panel-border));
        border-left: 1px solid var(--vscode-positronScrollBar-border, var(--vscode-panel-border));
    }

    .console-instance.hidden {
        display: none;
    }

    .console-instance:focus {
        outline: none !important;
    }

    .console-instance-container {
        cursor: text;
        white-space: normal;
        word-wrap: break-word;
    }

    .console-input-anchor {
        width: 100%;
        min-height: 0;
        overflow-anchor: none;
    }

    /* Enable text selection */
    .console-instance ::selection {
        background-color: var(--vscode-editor-selectionBackground);
    }
    .search-widget-anchor {
        position: sticky;
        top: 0;
        z-index: 100;
        width: 100%;
        height: 0;
        overflow: visible;
        display: flex;
        justify-content: flex-end;
        pointer-events: none;
        container-type: inline-size;
    }
</style>
