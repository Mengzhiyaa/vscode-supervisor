<!--
    ConsoleInput.svelte
    
    Monaco Editor based console input component.
    Mirrors: positron/.../components/consoleInput.tsx
    
    Uses Monaco Editor for code input with:
    - Syntax highlighting for R
    - Dynamic line numbers as prompts (from session dynState)
    - History navigation with HistoryNavigator2 pattern
    - Code completion integration
    - Current code fragment preservation
-->
<script lang="ts">
    import { getContext, onMount, onDestroy, tick } from 'svelte';
    import { CancellationTokenSource, type MessageConnection } from 'vscode-jsonrpc/browser';
    import { monaco, ensureMonacoRuntime } from '$lib/monaco/setup';
    import { lspClientManagerContext, type LspClientManager } from '$lib/lsp/lspClientManager';
    import {
        ensureLanguageTextMateTokenizerReady,
        getLanguageMonacoSupportModuleUrl,
        getTextMateThemeRules,
        loadLanguageMonacoSupportModule,
        type ConsoleThemeData,
        type LanguageMonacoSupportModule,
    } from '$lib/monaco/languageSupport';
    import type { ConsoleSettings, ConsoleState } from '../types/console';
    import { createEditorHost } from './services/editorHost';
    import { configureConsoleSuggestions } from './services/consoleSuggestions';
    import {
        createSessionModelManager,
        type ConsoleInputCommand,
        type KnownSessionInfo,
        type SessionHistoryState,
    } from './services/sessionModelManager';
    import HistoryBrowserPopup from './HistoryBrowserPopup.svelte';
    import {
        type HistoryMatch,
        type IInputHistoryEntry,
        HistoryPrefixMatchStrategy,
        HistoryInfixMatchStrategy,
    } from './history';
    import { copyScopedSelection } from './utils/selectionUtils';
    import { copyEditorSelection } from './utils/editorClipboard';
    import { isTabSuggestContext } from './tabSuggest';
    import { localize } from '$lib/localization';

    // Position constants (Positron pattern - using const instead of enum for Svelte compatibility)
    const Position = {
        First: 0,
        Last: 1,
    } as const;
    const isMacintosh =
        typeof navigator !== 'undefined' && navigator.platform.toLowerCase().includes('mac');

    // ConsoleInputProps interface (Positron pattern)
    interface ConsoleInputProps {
        readonly hostSubmitting?: boolean;
        readonly width: number;
        readonly hidden: boolean;
        readonly active: boolean;
        readonly scrollLocked: boolean;
        readonly sessionId: string;
        readonly languageId: string;
        readonly knownSessions?: KnownSessionInfo[];
        readonly state: ConsoleState;
        readonly inputPrompt: string;
        readonly continuationPrompt: string;
        readonly onExecute: (sessionId: string, code: string) => Promise<void>;
        readonly onInterrupt: (sessionId: string) => void;
        readonly onActivate: (sessionId: string) => void;
        readonly onSelectAll: () => void;
        readonly onCodeExecuted: (sessionId: string) => void;
        readonly onSubmittingChanged?: (sessionId: string, submitting: boolean) => void;
        readonly onOpenSearch?: (sessionId: string) => void;
        readonly onOpenInEditor?: (sessionId: string, code: string) => void;
        readonly onClearConsole?: (sessionId: string) => void;
        readonly onCharWidthChanged?: (charWidth: number) => void;
        readonly connection: MessageConnection | undefined;
        readonly consoleSettings: ConsoleSettings;
        readonly languageAssetsVersion?: number;
        readonly inputCommand?:
            | {
                  sessionId: string;
                  command: ConsoleInputCommand;
                  nonce: number;
              }
            | undefined;
        readonly themeData?: ConsoleThemeData;
    }

    let {
        hostSubmitting = false,
        width,
        hidden,
        active = true,
        scrollLocked = false,
        sessionId,
        languageId = 'plaintext',
        knownSessions = [],
        state: consoleState,
        inputPrompt = '>',
        continuationPrompt = '+',
        onExecute,
        onInterrupt,
        onActivate,
        onSelectAll,
        onCodeExecuted,
        onSubmittingChanged,
        onOpenSearch,
        onOpenInEditor,
        onClearConsole,
        onCharWidthChanged,
        connection,
        consoleSettings,
        languageAssetsVersion = 0,
        inputCommand,
        themeData,
    }: ConsoleInputProps = $props();

    // Reference to the code editor widget container (Positron pattern)
    // svelte-ignore non_reactive_update
    let codeEditorWidgetContainerRef: HTMLDivElement;
    let codeEditorWidget: monaco.editor.IStandaloneCodeEditor;

    // State refs (Positron pattern)
    // svelte-ignore state_referenced_locally
    let codeEditorWidth = $state(width);

    // History state (Positron pattern: HistoryNavigator2)
    let historyEntries = $state<IInputHistoryEntry[]>([]);
    let historyIndex = $state(-1);

    // Current code fragment (Positron pattern)
    // This preserves the user's input when navigating history
    let currentCodeFragment = $state<string | undefined>(undefined);

    // History browser state (Positron pattern)
    let historyBrowserActive = $state(false);
    let historyBrowserSelectedIndex = $state(0);
    let historyItems = $state<HistoryMatch[]>([]);
    let historyBrowserContext: monaco.editor.IContextKey<boolean> | undefined;
    let interruptContext: monaco.editor.IContextKey<boolean> | undefined;
    let tabSuggestEnabled: monaco.editor.IContextKey<boolean> | undefined;

    function setHistoryBrowserActive(value: boolean): void {
        historyBrowserActive = value;
        if (value) codeEditorWidget?.trigger('console', 'editor.action.inlineSuggest.hide', {});
        historyBrowserContext?.set(value);
    }

    function updateInterruptContext(): void {
        interruptContext?.set(
            stateRef.current === 'busy' || submissionInFlightRef.current || hostSubmitting,
        );
    }

    // Disposables for cleanup
    let disposables: monaco.IDisposable[] = [];
    let destroyed = false;
    let inputVisibilityAnimationFrame: number | undefined;
    let activationEpoch = 0;
    let activationState = $state<'idle' | 'switching'>('idle');
    let activatingSessionId = $state<string | undefined>(undefined);
    let committedSessionId = $state<string | undefined>(undefined);

    const handledCommandNonces = new Set<number>();
    const editorHost = createEditorHost();
    const sessionModelManager = createSessionModelManager({
        monaco,
        getConnection: () => connection,
        lspClientManager: getContext<LspClientManager | undefined>(lspClientManagerContext),
        onDidEditInput: (editedSessionId) => {
            if (committedSessionId === editedSessionId && codeEditorWidget) {
                updateCodeEditorWidgetPosition(Position.Last, Position.Last);
                void maybeExecuteDeferredCode();
            }
        },
    });

    // Ref object to hold current active state (solves closure capture issue)
    // This allows command handlers to access the current active value, not the captured value
    // svelte-ignore state_referenced_locally
    const activeRef = { current: active };

    // Also need a ref for consoleState since it's also captured in closures
    // svelte-ignore state_referenced_locally
    const stateRef = { current: consoleState };

    // Submission state. Only one completeness check runs at a time. A second
    // Enter cancels the old check and replays the combined submitted code and
    // type-ahead once cancellation settles.
    const submissionInFlightRef = { current: false };
    const submissionSessionIdRef = { current: undefined as string | undefined };
    const resubmitQueuedRef = { current: false };
    const submissionCancellationSourceRef = {
        current: undefined as CancellationTokenSource | undefined,
    };

    // Tracks a queued Enter press that should execute once this session is ready again.
    const deferredExecuteSessionIdRef = { current: undefined as string | undefined };

    function normalizeLanguageId(value: string | undefined): string {
        const normalizedLanguageId = value?.trim().toLowerCase();
        return normalizedLanguageId || 'plaintext';
    }

    function currentLanguageId(): string {
        return normalizeLanguageId(languageId);
    }

    async function ensureLanguageMonacoSupportModule(
        targetLanguageId: string,
    ): Promise<LanguageMonacoSupportModule | undefined> {
        const normalizedLanguageId = normalizeLanguageId(targetLanguageId);
        try {
            // The shared loader caches by language and module URL.
            return await loadLanguageMonacoSupportModule(normalizedLanguageId);
        } catch (error) {
            console.warn(
                `[ConsoleInput] Failed to load language support for '${normalizedLanguageId}'`,
                error,
            );
            return undefined;
        }
    }

    async function ensureLanguageSupportRegistered(
        targetLanguageId: string,
    ): Promise<LanguageMonacoSupportModule | undefined> {
        const normalizedLanguageId = normalizeLanguageId(targetLanguageId);
        const assetsVersion = languageAssetsVersion;
        const moduleUrl = getLanguageMonacoSupportModuleUrl(normalizedLanguageId);
        const isCurrent = () =>
            !destroyed &&
            assetsVersion === languageAssetsVersion &&
            normalizedLanguageId === currentLanguageId() &&
            moduleUrl === getLanguageMonacoSupportModuleUrl(normalizedLanguageId);
        const languageMonacoSupport = await ensureLanguageMonacoSupportModule(normalizedLanguageId);

        if (!isCurrent()) {
            return undefined;
        }

        languageMonacoSupport?.registerLanguage(monaco);
        await ensureLanguageTextMateTokenizerReady(monaco, normalizedLanguageId);
        if (!isCurrent()) {
            return undefined;
        }
        return languageMonacoSupport;
    }

    function applyMonacoTheme(theme: ConsoleThemeData) {
        const body = document.body;
        const cs = getComputedStyle(body);

        function cssVar(name: string): string | undefined {
            const val = cs.getPropertyValue(name).trim();
            if (!val) return undefined;
            if (val.startsWith('#')) return val;
            const m = val.match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/);
            if (m) {
                const r = parseInt(m[1]).toString(16).padStart(2, '0');
                const g = parseInt(m[2]).toString(16).padStart(2, '0');
                const b = parseInt(m[3]).toString(16).padStart(2, '0');
                return `#${r}${g}${b}`;
            }
            return undefined;
        }

        const editorBg =
            cssVar('--vscode-editor-background') || cssVar('--vscode-input-background');
        const editorFg = cssVar('--vscode-editor-foreground');
        const widgetBg = cssVar('--vscode-editorWidget-background');
        const widgetFg = cssVar('--vscode-editorWidget-foreground');
        const widgetBorder = cssVar('--vscode-editorWidget-border');
        const hoverBg = cssVar('--vscode-editorHoverWidget-background') || widgetBg;
        const hoverFg = cssVar('--vscode-editorHoverWidget-foreground') || widgetFg;
        const hoverBorder = cssVar('--vscode-editorHoverWidget-border') || widgetBorder;
        const suggestBg = cssVar('--vscode-editorSuggestWidget-background') || widgetBg;
        const suggestFg = cssVar('--vscode-editorSuggestWidget-foreground') || widgetFg;
        const suggestBorder = cssVar('--vscode-editorSuggestWidget-border') || widgetBorder;
        const suggestHighlight = cssVar('--vscode-editorSuggestWidget-highlightForeground');
        const suggestSelected =
            cssVar('--vscode-editorSuggestWidget-selectedBackground') ||
            cssVar('--vscode-list-activeSelectionBackground');
        const suggestSelectedFg =
            cssVar('--vscode-editorSuggestWidget-selectedForeground') ||
            cssVar('--vscode-list-activeSelectionForeground');
        const suggestSelectedIcon =
            cssVar('--vscode-editorSuggestWidget-selectedIconForeground') || suggestSelectedFg;
        const suggestFocusHighlight =
            cssVar('--vscode-editorSuggestWidget-focusHighlightForeground') || suggestHighlight;
        const listHoverBg = cssVar('--vscode-list-hoverBackground');

        const colors: Record<string, string> = {};
        if (editorBg) {
            colors['editor.background'] = editorBg;
        }
        if (editorFg) {
            colors['editor.foreground'] = editorFg;
        }
        if (hoverBg) {
            colors['editorHoverWidget.background'] = hoverBg;
        }
        if (hoverFg) {
            colors['editorHoverWidget.foreground'] = hoverFg;
        }
        if (hoverBorder) {
            colors['editorHoverWidget.border'] = hoverBorder;
        }
        if (suggestBg) {
            colors['editorSuggestWidget.background'] = suggestBg;
        }
        if (suggestFg) {
            colors['editorSuggestWidget.foreground'] = suggestFg;
        }
        if (suggestBorder) {
            colors['editorSuggestWidget.border'] = suggestBorder;
        }
        if (suggestHighlight) {
            colors['editorSuggestWidget.highlightForeground'] = suggestHighlight;
        }
        if (suggestSelected) {
            colors['editorSuggestWidget.selectedBackground'] = suggestSelected;
        }
        if (suggestSelectedFg) {
            colors['editorSuggestWidget.selectedForeground'] = suggestSelectedFg;
        }
        if (suggestSelectedIcon) {
            colors['editorSuggestWidget.selectedIconForeground'] = suggestSelectedIcon;
        }
        if (suggestFocusHighlight) {
            colors['editorSuggestWidget.focusHighlightForeground'] = suggestFocusHighlight;
        }
        if (widgetBg) {
            colors['editorWidget.background'] = widgetBg;
            colors['peekViewEditor.background'] = widgetBg;
        }
        if (widgetFg) {
            colors['editorWidget.foreground'] = widgetFg;
        }
        if (widgetBorder) {
            colors['editorWidget.border'] = widgetBorder;
        }
        if (listHoverBg) {
            colors['list.hoverBackground'] = listHoverBg;
        }

        const themeName = 'vscode-console-theme';
        monaco.editor.defineTheme(themeName, {
            base: theme.base,
            inherit: true,
            rules: getTextMateThemeRules(theme),
            colors,
        });
        monaco.editor.setTheme(themeName);
        return themeName;
    }

    function getConsoleLineHeightPx(settings: ConsoleSettings): number {
        return Math.round(settings.fontSize * settings.lineHeight);
    }

    function getConsoleEditorOptions(settings: ConsoleSettings): monaco.editor.IEditorOptions {
        const options: Partial<NonNullable<ConsoleSettings['editorOptions']>> =
            settings.editorOptions ?? {};
        const {
            quickSuggestionsMinimumLength: _minimumLength,
            tabSuggest: _tabSuggest,
            ...configured
        } = options;
        const quickSuggestions = configured.quickSuggestions ?? {
            other: 'offWhenInlineCompletions' as const,
            comments: 'off' as const,
            strings: 'off' as const,
        };
        return {
            inlineSuggest: {
                enabled: !!settings.inlineSuggestions && settings.inlineSuggestions.mode !== 'off',
                mode: 'prefix',
                suppressInSnippetMode: true,
            },
            quickSuggestionsDelay: 250,
            suggestOnTriggerCharacters: true,
            acceptSuggestionOnEnter: 'on',
            tabCompletion: 'off',
            ...configured,
            quickSuggestions:
                typeof quickSuggestions === 'object' ? { ...quickSuggestions } : quickSuggestions,
            hover: { ...configured.hover },
            parameterHints: { ...configured.parameterHints },
            suggest: { ...configured.suggest },
        };
    }

    function applyConsoleEditorSettings(settings: ConsoleSettings): void {
        if (!codeEditorWidget) {
            return;
        }

        codeEditorWidget.updateOptions({
            ...getConsoleEditorOptions(settings),
            fontFamily: settings.fontFamily,
            fontSize: settings.fontSize,
            lineHeight: getConsoleLineHeightPx(settings),
            fontLigatures: settings.fontLigatures,
            fontVariations: settings.fontVariations,
            fontWeight: settings.fontWeight,
            letterSpacing: settings.letterSpacing,
        });
        tabSuggestEnabled?.set(settings.editorOptions?.tabSuggest !== 'off');

        const layoutWidth = codeEditorWidgetContainerRef?.clientWidth || codeEditorWidth;
        codeEditorWidth = layoutWidth;
        codeEditorWidget.layout({
            width: layoutWidth,
            height: codeEditorWidget.getContentHeight(),
        });
    }

    function currentSessionId(): string {
        return committedSessionId || editorHost.getActiveSessionId() || sessionId;
    }

    function waitForAnimationFrame(): Promise<void> {
        return new Promise((resolve) => {
            requestAnimationFrame(() => resolve());
        });
    }

    function normalizeEditorSelectionToEnd(
        model: monaco.editor.ITextModel | null | undefined,
    ): void {
        if (!codeEditorWidget || !model) {
            return;
        }

        const lineNumber = model.getLineCount();
        const column = model.getLineMaxColumn(lineNumber);
        const selection = new monaco.Selection(lineNumber, column, lineNumber, column);

        codeEditorWidget.setSelections([selection]);
        codeEditorWidget.setPosition({ lineNumber, column });
        codeEditorWidget.revealPosition({ lineNumber, column }, monaco.editor.ScrollType.Immediate);
    }

    function resetEditorTransientState(): void {
        if (!codeEditorWidget) {
            return;
        }

        const commands = [
            'hideSuggestWidget',
            'closeParameterHints',
            'editor.action.hideHover',
            'leaveSnippet',
        ];

        for (const command of commands) {
            codeEditorWidget.trigger('console', command, null);
        }
    }

    // Sync refs when props change
    $effect(() => {
        void hostSubmitting;
        updateInterruptContext();
    });
    $effect(() => {
        activeRef.current = active;
    });
    $effect(() => {
        const previousState = stateRef.current;
        stateRef.current = consoleState;
        updateInterruptContext();

        // Positron pattern: Update line numbers on state change
        if (codeEditorWidget) {
            // Update line number options when state changes (shows/hides prompt)
            codeEditorWidget.updateOptions(createLineNumbersOptions());
        }

        if (previousState !== 'ready' && consoleState === 'ready') {
            void maybeExecuteDeferredCode();
            triggerNextCommand();
        }
    });

    // Update line numbers when prompt changes
    $effect(() => {
        if (codeEditorWidget) {
            codeEditorWidget.updateOptions(createLineNumbersOptions());
        }
    });

    /**
     * Creates the line numbers options (Positron pattern).
     * Hides prompt when not in ready state (busy, offline, etc.).
     * Note: lineDecorationsWidth provides the space after the prompt.
     */
    function createLineNumbersOptions(): monaco.editor.IEditorOptions {
        const promptWidth = Math.max(inputPrompt.length, continuationPrompt.length);

        // Keep the prompt visible while a restart is reconnecting so the input
        // area does not visually disappear between banner restore and ready.
        const showPrompt =
            stateRef.current === 'ready' ||
            stateRef.current === 'starting' ||
            stateRef.current === 'restarting' ||
            stateRef.current === 'uninitialized';

        return {
            lineNumbers: (lineNumber: number) => {
                if (!showPrompt) {
                    return ''; // Hide prompt during busy/offline/etc states
                }
                return lineNumber < 2 ? inputPrompt : continuationPrompt;
            },
            lineNumbersMinChars: promptWidth,
        };
    }

    function updateLineDecorationsWidthPx(newCharWidth: number) {
        if (!codeEditorWidget || newCharWidth <= 0) {
            return;
        }
        codeEditorWidget.updateOptions({
            lineDecorationsWidth: `${newCharWidth}px`,
        });
    }

    function resolveConsoleInstance(): HTMLElement | undefined {
        const candidate = codeEditorWidgetContainerRef?.closest('.console-instance');
        return candidate instanceof HTMLElement ? candidate : undefined;
    }

    function scheduleScrollInputIntoView() {
        if (inputVisibilityAnimationFrame !== undefined) {
            cancelAnimationFrame(inputVisibilityAnimationFrame);
        }

        inputVisibilityAnimationFrame = requestAnimationFrame(() => {
            inputVisibilityAnimationFrame = undefined;

            if (hidden || !activeRef.current || !codeEditorWidgetContainerRef) {
                return;
            }

            const consoleInstance = resolveConsoleInstance();
            if (!consoleInstance) {
                return;
            }

            if (scrollLocked) {
                return;
            }

            // Our input is hosted through a bottom anchor, so scrollIntoView can
            // leave the console a few pixels off the bottom and accidentally
            // engage scroll lock. Following the bottom directly matches the
            // intended Positron behavior in this structure.
            consoleInstance.scrollTop = consoleInstance.scrollHeight;
        });
    }

    /**
     * Updates the code editor widget position (Positron pattern).
     * @param linePosition The line position.
     * @param columnPosition The column position.
     */
    function updateCodeEditorWidgetPosition(linePosition: number, columnPosition: number) {
        const textModel = codeEditorWidget?.getModel();
        if (textModel) {
            const lineNumber = linePosition === Position.First ? 1 : textModel.getLineCount();
            const column =
                columnPosition === Position.First ? 1 : textModel.getLineMaxColumn(lineNumber);

            codeEditorWidget.setPosition({ lineNumber, column });

            // Positron scrolls the input container itself into view after cursor moves.
            scheduleScrollInputIntoView();
        }
    }

    /**
     * Engages the history browser with the given match strategy (Positron pattern).
     */
    function engageHistoryBrowser(strategy: { getMatches: (input: string) => HistoryMatch[] }) {
        cancelSuggestWidget();

        // Look for the text to match against
        const value = codeEditorWidget.getValue();
        const position = codeEditorWidget.getSelection()?.getStartPosition();
        const matchText = value.substring(0, (position?.column || value.length) - 1);

        // Get the initial set of matches
        const matches = strategy.getMatches(matchText);
        historyItems = matches;

        // Update the selected index to the last (most recent) item
        historyBrowserSelectedIndex = Math.max(0, matches.length - 1);

        // Make the history browser active
        setHistoryBrowserActive(true);
    }

    /**
     * Disengages the history browser (Positron pattern).
     */
    function disengageHistoryBrowser() {
        setHistoryBrowserActive(false);
        historyItems = [];
    }

    /**
     * Accepts an item from the history browser (Positron pattern).
     */
    function acceptHistoryMatch(index: number) {
        if (index >= 0 && index < historyItems.length) {
            // Set the value of the code editor widget to the selected history item
            codeEditorWidget.setValue(historyItems[index].input);

            // Position cursor at end
            updateCodeEditorWidgetPosition(Position.Last, Position.Last);
        }

        // Dismiss the history browser
        disengageHistoryBrowser();
    }

    /**
     * Navigates the history up (Positron pattern).
     */
    function navigateHistoryUp() {
        const position = codeEditorWidget.getPosition();
        if (position?.lineNumber !== 1) {
            // Not at first line, let default cursor movement happen
            codeEditorWidget.trigger('keyboard', 'cursorUp', null);
            return;
        }

        if (historyEntries.length === 0) return;

        // When the user moves up from the end, save current code fragment
        if (historyIndex === -1) {
            currentCodeFragment = codeEditorWidget.getValue();
            historyIndex = historyEntries.length - 1;
        } else if (historyIndex > 0) {
            historyIndex--;
        } else {
            return; // Already at oldest entry
        }

        // Set the value to the history entry
        codeEditorWidget.setValue(historyEntries[historyIndex].input);

        // Position cursor (Positron pattern: first line, last column)
        updateCodeEditorWidgetPosition(Position.First, Position.Last);
    }

    /**
     * Navigates the history down (Positron pattern).
     */
    function navigateHistoryDown() {
        const position = codeEditorWidget.getPosition();
        const textModel = codeEditorWidget.getModel();

        if (position?.lineNumber !== textModel?.getLineCount()) {
            // Not at last line, let default cursor movement happen
            codeEditorWidget.trigger('keyboard', 'cursorDown', null);
            return;
        }

        if (historyIndex === -1) return;

        if (historyIndex >= historyEntries.length - 1) {
            // Reached the end, restore current code fragment
            historyIndex = -1;
            if (currentCodeFragment !== undefined) {
                codeEditorWidget.setValue(currentCodeFragment);
                currentCodeFragment = undefined;
            }
        } else {
            historyIndex++;
            codeEditorWidget.setValue(historyEntries[historyIndex].input);
        }

        // Position cursor (Positron pattern: last line, last column)
        updateCodeEditorWidgetPosition(Position.Last, Position.Last);
    }

    function addHistoryEntry(input: string, when?: number) {
        // Keep the submitted source byte-for-byte intact. trim() is only a
        // validation check; removing indentation or trailing whitespace makes
        // recalled history different from the code that was executed.
        if (!input.trim()) return;

        const last = historyEntries[historyEntries.length - 1];
        if (last?.input === input) {
            return;
        }

        const entry: IInputHistoryEntry = {
            input,
            when: new Date(when ?? Date.now()),
        };

        const next = [...historyEntries, entry];
        if (next.length > 1000) {
            next.shift();
        }
        historyEntries = next;
        historyIndex = -1;
    }

    function setHistoryEntries(entries: { input: string; when?: number }[]): void {
        const normalized: IInputHistoryEntry[] = [];
        let lastInput: string | undefined;

        for (const entry of entries) {
            // Preserve source text exactly as persisted by the host. Only use
            // trim() to discard entries that contain no code.
            if (!entry.input.trim()) {
                continue;
            }
            if (lastInput === entry.input) {
                continue;
            }
            normalized.push({
                input: entry.input,
                when: new Date(entry.when ?? Date.now()),
            });
            lastInput = entry.input;
        }

        if (normalized.length > 1000) {
            normalized.splice(0, normalized.length - 1000);
        }

        historyEntries = normalized;
        historyIndex = -1;
        setHistoryBrowserActive(false);
        historyItems = [];
        historyBrowserSelectedIndex = 0;
    }

    function applyPasteText(text: string) {
        // Let Monaco place each caret after its pasted text and manage undo.
        codeEditorWidget.trigger('console', 'paste', { text });
        scheduleScrollInputIntoView();
    }

    function clearHistory() {
        historyEntries = [];
        historyIndex = -1;
        currentCodeFragment = undefined;
        setHistoryBrowserActive(false);
        historyItems = [];
        historyBrowserSelectedIndex = 0;
    }

    function captureHistoryState(): SessionHistoryState {
        return {
            historyEntries: historyEntries.map((entry) => ({
                ...entry,
                when: new Date(entry.when),
            })),
            historyIndex,
            currentCodeFragment,
        };
    }

    function applyHistoryState(state: SessionHistoryState | undefined): void {
        historyEntries = state ? [...state.historyEntries] : [];
        historyIndex = state?.historyIndex ?? -1;
        currentCodeFragment = state?.currentCodeFragment;
        setHistoryBrowserActive(false);
        historyItems = [];
        historyBrowserSelectedIndex = 0;
    }

    function saveSessionState(sessionIdToSave: string): void {
        if (!codeEditorWidget) {
            return;
        }

        sessionModelManager.setViewState(sessionIdToSave, editorHost.saveViewState());
        sessionModelManager.setHistoryState(sessionIdToSave, captureHistoryState());
    }

    function applyCommandToActiveSession(command: ConsoleInputCommand): void {
        switch (command.kind) {
            case 'focus':
                codeEditorWidget?.focus();
                break;
            case 'insertText':
                if (codeEditorWidget) {
                    codeEditorWidget.focus();
                    codeEditorWidget.trigger('keyboard', 'type', {
                        text: command.text,
                    });
                }
                break;
            case 'paste':
                if (codeEditorWidget) {
                    applyPasteText(command.text);
                }
                break;
            case 'historyUp':
                if (command.usingPrefixMatch) {
                    if (!historyBrowserActive) {
                        engageHistoryBrowser(new HistoryPrefixMatchStrategy(historyEntries));
                    } else {
                        navigateHistoryUp();
                    }
                } else {
                    navigateHistoryUp();
                }
                codeEditorWidget?.focus();
                break;
            case 'historyDown':
                navigateHistoryDown();
                codeEditorWidget?.focus();
                break;
            case 'historyClear':
                clearHistory();
                codeEditorWidget?.focus();
                break;
            case 'openInEditor':
                onOpenInEditor?.(currentSessionId(), codeEditorWidget?.getValue() ?? '');
                break;
            case 'cancelSubmission':
                cancelCodeSubmission();
                break;
            case 'setPendingCode':
                sessionModelManager.applyInputEdit(currentSessionId(), command);
                break;
            case 'historyAdd':
                addHistoryEntry(command.input, command.when);
                break;
            case 'historySet':
                setHistoryEntries(command.entries);
                break;
        }
    }

    function needsActiveEditorContext(command: ConsoleInputCommand): boolean {
        return (
            command.kind === 'focus' ||
            command.kind === 'insertText' ||
            command.kind === 'paste' ||
            command.kind === 'historyUp' ||
            command.kind === 'historyDown' ||
            command.kind === 'openInEditor'
        );
    }

    function flushPendingCommands(sessionIdToFlush: string): void {
        const commands = sessionModelManager.flushPending(sessionIdToFlush);
        for (const command of commands) {
            applyCommandToActiveSession(command);
        }
    }

    async function activateSessionModel(
        nextSessionId: string,
        nextLanguageId: string,
        force = false,
    ): Promise<void> {
        if (!codeEditorWidget) {
            return;
        }

        const previousSessionId = committedSessionId;
        if (previousSessionId && (previousSessionId !== nextSessionId || force)) {
            // Force re-activation of the same session is used for language/support
            // refreshes. Persist local history/view state first so we do not
            // restore stale cached state back over the current input history.
            saveSessionState(previousSessionId);
        }

        const nextState = sessionModelManager.ensureSession(nextSessionId, nextLanguageId);
        const epoch = ++activationEpoch;

        if (
            !force &&
            previousSessionId === nextSessionId &&
            codeEditorWidget.getModel() === nextState.model
        ) {
            flushPendingCommands(nextSessionId);
            return;
        }
        activationState = 'switching';
        activatingSessionId = nextSessionId;
        resetEditorTransientState();
        editorHost.activateSession(nextSessionId, nextState.model, nextState.viewState);

        if (destroyed || epoch !== activationEpoch) {
            return;
        }

        applyHistoryState(sessionModelManager.getHistoryState(nextSessionId));

        await tick();
        await waitForAnimationFrame();

        if (destroyed || epoch !== activationEpoch || !codeEditorWidget) {
            return;
        }

        const currentWidth = codeEditorWidgetContainerRef?.clientWidth || codeEditorWidth || width;
        codeEditorWidth = currentWidth;
        codeEditorWidget.layout({
            width: currentWidth,
            height: codeEditorWidget.getContentHeight(),
        });

        if (!nextState.viewState) {
            normalizeEditorSelectionToEnd(nextState.model);
        }

        committedSessionId = nextSessionId;
        activationState = 'idle';
        activatingSessionId = undefined;
        flushPendingCommands(nextSessionId);
        scheduleScrollInputIntoView();
        void maybeExecuteDeferredCode();
    }

    function enqueuePendingCommand(sessionIdToQueue: string, command: ConsoleInputCommand): void {
        sessionModelManager.enqueuePending(sessionIdToQueue, command);
    }

    function syncKnownSessionModels(): void {
        sessionModelManager.ensureSessions(knownSessions);
        sessionModelManager.pruneUnknownSessions(
            knownSessions.map((session) => session.sessionId),
            currentSessionId(),
        );
    }

    function restoreSubmittedCodeWithTypeAhead(
        model: monaco.editor.ITextModel,
        code: string,
    ): void {
        const typeAhead = model.getValue();
        model.setValue(typeAhead ? `${code}\n${typeAhead}` : code);
        if (codeEditorWidget.getModel() === model) {
            updateCodeEditorWidgetPosition(Position.Last, Position.Last);
            codeEditorWidget.updateOptions(createLineNumbersOptions());
            codeEditorWidget.render(true);
        }
    }

    async function submitCodeEditorWidgetCode(
        submittedSessionId: string,
        model: monaco.editor.ITextModel,
        code: string,
    ): Promise<boolean> {
        if (deferredExecuteSessionIdRef.current === submittedSessionId) {
            deferredExecuteSessionIdRef.current = undefined;
        }

        const promptWidth = Math.max(inputPrompt.length, continuationPrompt.length);
        if (codeEditorWidget.getModel() === model) {
            codeEditorWidget.updateOptions({
                lineNumbers: (_: number) => ' '.repeat(promptWidth),
                lineNumbersMinChars: promptWidth,
            });
        }

        try {
            await onExecute(submittedSessionId, code);
        } catch (error) {
            restoreSubmittedCodeWithTypeAhead(model, code);
            console.error('Execute error:', error);
            return true;
        }

        if (codeEditorWidget.getModel() === model) {
            codeEditorWidget.render(true);
        }
        onCodeExecuted(submittedSessionId);
        return true;
    }

    /**
     * Submit the current editor contents while preserving type-ahead. A second
     * Enter cancels the current completeness check, merges the first submission
     * above the new draft, and rechecks that combined input in order.
     */
    async function executeCodeEditorWidgetCodeIfPossible(): Promise<boolean> {
        const requestedSessionId = currentSessionId();
        if (submissionInFlightRef.current) {
            if (submissionSessionIdRef.current === requestedSessionId) {
                resubmitQueuedRef.current = true;
                // Follow-up Enter may cancel a check, but must preserve an
                // accepted execution and its authoritative submit response.
                if (connection) {
                    void connection.sendRequest('console/cancelCompletenessCheck', {
                        sessionId: requestedSessionId,
                    });
                }
                return true;
            } else {
                deferredExecuteSessionIdRef.current = requestedSessionId;
                resubmitQueuedRef.current = false;
            }
            submissionCancellationSourceRef.current?.cancel();
            if (connection && submissionSessionIdRef.current) {
                void connection.sendRequest('console/cancelSubmission', {
                    sessionId: submissionSessionIdRef.current,
                });
            }
            return true;
        }

        if (!codeEditorWidget.getValue().trim() || stateRef.current !== 'ready') {
            return false;
        }

        const submissionModel = codeEditorWidget.getModel();
        if (!submissionModel) {
            return false;
        }

        submissionInFlightRef.current = true;
        updateInterruptContext();
        submissionSessionIdRef.current = requestedSessionId;
        onSubmittingChanged?.(requestedSessionId, true);

        try {
            for (;;) {
                const submittedSessionId = requestedSessionId;
                const submittedCode = submissionModel.getValue();
                if (!submittedCode.trim()) {
                    return true;
                }

                currentCodeFragment = undefined;
                // A busy kernel may leave signature help pending throughout execution.
                if (codeEditorWidget.getModel() === submissionModel) {
                    codeEditorWidget.trigger('console', 'closeParameterHints', null);
                }
                submissionModel.setValue('');
                resubmitQueuedRef.current = false;

                let status = 'executed';

                if (connection) {
                    const cancellationSource = new CancellationTokenSource();
                    submissionCancellationSourceRef.current = cancellationSource;
                    try {
                        const result = (await connection.sendRequest(
                            'console/submitCode',
                            {
                                code: submittedCode,
                                sessionId: submittedSessionId,
                                checkCompleteness: consoleSettings.promptWhenIncomplete,
                            },
                            cancellationSource.token,
                        )) as { status: string };
                        // Cancellation is a request, not proof that execution
                        // was cancelled. In particular, an executed response
                        // must never be restored and submitted a second time.
                        status = result.status;
                    } catch (error) {
                        // A transport error leaves execution status unknown.
                        // Preserve the input for manual recovery, but do not
                        // automatically retry it even if Enter was queued.
                        console.error('Cannot execute code:', error);
                        restoreSubmittedCodeWithTypeAhead(submissionModel, submittedCode);
                        return true;
                    } finally {
                        if (submissionCancellationSourceRef.current === cancellationSource) {
                            submissionCancellationSourceRef.current = undefined;
                        }
                        cancellationSource.dispose();
                    }
                } else {
                    await submitCodeEditorWidgetCode(
                        submittedSessionId,
                        submissionModel,
                        submittedCode,
                    );
                    if (resubmitQueuedRef.current && submissionModel.getValue().trim()) {
                        continue;
                    }
                    return true;
                }

                switch (status) {
                    case 'executed':
                        if (codeEditorWidget.getModel() === submissionModel) {
                            codeEditorWidget.render(true);
                        }
                        onCodeExecuted(submittedSessionId);
                        break;
                    case 'incomplete':
                        restoreSubmittedCodeWithTypeAhead(submissionModel, submittedCode);
                        if (resubmitQueuedRef.current && submissionModel.getValue().trim()) {
                            continue;
                        }
                        return false;
                    case 'cancelled':
                        restoreSubmittedCodeWithTypeAhead(submissionModel, submittedCode);
                        if (resubmitQueuedRef.current && submissionModel.getValue().trim()) {
                            continue;
                        }
                        return true;
                    case 'failed':
                        restoreSubmittedCodeWithTypeAhead(submissionModel, submittedCode);
                        return true;
                    default:
                        console.warn(`Unknown submit status: ${status}`);
                        restoreSubmittedCodeWithTypeAhead(submissionModel, submittedCode);
                        return true;
                }
                if (resubmitQueuedRef.current && submissionModel.getValue().trim()) {
                    continue;
                }
                return true;
            }
        } finally {
            submissionCancellationSourceRef.current?.dispose();
            submissionCancellationSourceRef.current = undefined;
            submissionInFlightRef.current = false;
            updateInterruptContext();
            resubmitQueuedRef.current = false;
            submissionSessionIdRef.current = undefined;
            onSubmittingChanged?.(requestedSessionId, false);
            void maybeExecuteDeferredCode();
        }
    }

    function cancelCodeSubmission(
        sessionIdToCancel?: string,
        skipHostRequest: boolean = false,
    ): void {
        if (sessionIdToCancel && submissionSessionIdRef.current !== sessionIdToCancel) {
            return;
        }
        resubmitQueuedRef.current = false;
        submissionCancellationSourceRef.current?.cancel();
        const submittingSessionId = submissionSessionIdRef.current;
        if (connection && submittingSessionId && !skipHostRequest) {
            void connection.sendRequest('console/cancelSubmission', {
                sessionId: submittingSessionId,
            });
        }
    }

    function interruptOrCancelSubmission(): void {
        if (
            submissionInFlightRef.current &&
            submissionSessionIdRef.current === currentSessionId()
        ) {
            cancelCodeSubmission(currentSessionId());
        } else {
            onInterrupt(currentSessionId());
        }
    }

    function deferCodeEditorWidgetCodeUntilReady(): boolean {
        const code = codeEditorWidget.getValue();
        if (!code.trim()) {
            return false;
        }

        deferredExecuteSessionIdRef.current = currentSessionId();
        return true;
    }

    async function maybeExecuteDeferredCode(): Promise<void> {
        if (!codeEditorWidget || stateRef.current !== 'ready') {
            return;
        }

        const deferredSessionId = deferredExecuteSessionIdRef.current;
        if (!deferredSessionId || deferredSessionId !== currentSessionId()) {
            return;
        }

        if (!codeEditorWidget.getValue().trim()) {
            return;
        }

        deferredExecuteSessionIdRef.current = undefined;
        await executeCodeEditorWidgetCodeIfPossible();
    }

    onMount(() => {
        void (async () => {
            // Ensure Monaco runtime is initialized exactly once.
            // We keep current eager-loading behavior and only make init re-entrant.
            await ensureMonacoRuntime();
            if (destroyed) {
                return;
            }

            const initialLanguageId = currentLanguageId();
            syncKnownSessionModels();

            await ensureLanguageSupportRegistered(initialLanguageId);
            if (destroyed) {
                return;
            }

            const fontFamily = consoleSettings.fontFamily || 'monospace';
            const fontSize = consoleSettings.fontSize;
            const lineHeight = getConsoleLineHeightPx(consoleSettings);

            // Create Monaco editor (Positron CodeEditorWidget pattern)
            codeEditorWidget = monaco.editor.create(codeEditorWidgetContainerRef, {
                value: '',
                language: initialLanguageId,
                theme: themeData ? applyMonacoTheme(themeData) : getVSCodeTheme(),
                minimap: { enabled: false },
                scrollBeyondLastLine: false,
                automaticLayout: false, // We handle layout manually
                wordWrap: 'bounded',
                wordWrapColumn: 2048,
                glyphMargin: false,
                folding: false,
                fixedOverflowWidgets: true,
                lineDecorationsWidth: '1.0ch',
                renderLineHighlight: 'none',
                renderFinalNewline: 'on',
                overviewRulerLanes: 0,
                rulers: [],
                renderValidationDecorations: 'off',
                scrollbar: {
                    vertical: 'hidden',
                    useShadows: false,
                    handleMouseWheel: false,
                    alwaysConsumeMouseWheel: false,
                },
                fontFamily,
                fontSize,
                lineHeight,
                padding: { top: 4, bottom: 4 },
                ...getConsoleEditorOptions(consoleSettings),
                // Also delete empty pairs restored from history or pasted in.
                autoClosingDelete: 'always',
                emptySelectionClipboard: false,
                // Line numbers options
                ...createLineNumbersOptions(),
            });

            editorHost.setEditor(codeEditorWidget);
            disposables.push(registerInlineSuggestions(codeEditorWidget));
            const suggestions = configureConsoleSuggestions(
                codeEditorWidget,
                () => historyBrowserActive,
                () => consoleSettings.editorOptions?.quickSuggestionsMinimumLength ?? 3,
            );
            if (suggestions) {
                disposables.push(suggestions);
            }

            await activateSessionModel(sessionId, initialLanguageId, true);
            syncKnownSessionModels();

            // Set up keyboard shortcuts (Positron keyDownHandler pattern)
            setupKeyBindings();

            // Auto-grow the editor as content size changes (Positron pattern).
            disposables.push(
                codeEditorWidget.onDidContentSizeChange(() => {
                    const contentHeight = codeEditorWidget.getContentHeight();

                    // Get current container width directly to avoid stale closure
                    const currentWidth =
                        codeEditorWidgetContainerRef?.clientWidth || codeEditorWidth;

                    // Update editor layout
                    codeEditorWidget.layout({
                        width: currentWidth,
                        height: contentHeight,
                    });

                    scheduleScrollInputIntoView();
                }),
            );

            // Keep pasted input visible without overriding Monaco's caret positions.
            disposables.push(
                codeEditorWidget.onDidPaste(() => {
                    scheduleScrollInputIntoView();
                }),
            );

            const editorDomNode = codeEditorWidget.getDomNode();
            if (editorDomNode) {
                const forwardConsumedWheelToConsole = (event: WheelEvent) => {
                    if (!event.defaultPrevented) {
                        return;
                    }

                    const consoleInstance = resolveConsoleInstance();
                    if (!consoleInstance) {
                        return;
                    }

                    consoleInstance.scrollBy(event.deltaX, event.deltaY);
                };

                const isWebHost = !/\bElectron\//i.test(navigator.userAgent);
                const forwardWheelToConsoleOnWeb = (event: WheelEvent) => {
                    if (!isWebHost || event.defaultPrevented) {
                        return;
                    }

                    const consoleInstance = resolveConsoleInstance();
                    if (!consoleInstance) {
                        return;
                    }

                    consoleInstance.scrollBy(event.deltaX, event.deltaY);
                };

                editorDomNode.addEventListener('wheel', forwardConsumedWheelToConsole, true);
                editorDomNode.addEventListener('wheel', forwardWheelToConsoleOnWeb, false);

                disposables.push({
                    dispose: () => {
                        editorDomNode.removeEventListener(
                            'wheel',
                            forwardConsumedWheelToConsole,
                            true,
                        );
                        editorDomNode.removeEventListener(
                            'wheel',
                            forwardWheelToConsoleOnWeb,
                            false,
                        );
                    },
                });
            }

            // Ensure the focused editor activates its session
            disposables.push(
                codeEditorWidget.onDidFocusEditorText(() => {
                    if (!activeRef.current) {
                        onActivate(editorHost.getActiveSessionId() || currentSessionId());
                    }
                    scheduleScrollInputIntoView();
                    triggerNextCommand();
                }),
            );

            // ResizeObserver to handle container width changes
            const resizeObserver = new ResizeObserver((entries) => {
                for (const entry of entries) {
                    const newWidth = entry.contentRect.width;
                    if (newWidth > 0 && newWidth !== codeEditorWidth) {
                        codeEditorWidth = newWidth;
                        codeEditorWidget.layout({
                            width: newWidth,
                            height: codeEditorWidget.getContentHeight(),
                        });
                    }
                }
            });
            resizeObserver.observe(codeEditorWidgetContainerRef);
            disposables.push({
                dispose: () => resizeObserver.disconnect(),
            });

            // Initial layout using container width
            const initialWidth = codeEditorWidgetContainerRef.clientWidth || width;
            codeEditorWidth = initialWidth;
            codeEditorWidget.layout({
                width: initialWidth,
                height: codeEditorWidget.getContentHeight(),
            });

            // Get font info from Monaco and notify parent of character width (Positron pattern)
            // This uses Monaco's built-in font measurement which is more accurate than manual DOM measurement
            const fontInfo = codeEditorWidget.getOption(monaco.editor.EditorOption.fontInfo);
            const charWidth = fontInfo.spaceWidth;
            if (charWidth > 0) {
                updateLineDecorationsWidthPx(charWidth);
                if (onCharWidthChanged) {
                    onCharWidthChanged(charWidth);
                }
            }

            // Also listen for font info changes (e.g., when user changes font settings)
            disposables.push(
                codeEditorWidget.onDidChangeConfiguration(
                    (e: monaco.editor.ConfigurationChangedEvent) => {
                        if (e.hasChanged(monaco.editor.EditorOption.fontInfo)) {
                            const newFontInfo = codeEditorWidget.getOption(
                                monaco.editor.EditorOption.fontInfo,
                            );
                            const newCharWidth =
                                newFontInfo.typicalHalfwidthCharacterWidth ||
                                newFontInfo.spaceWidth;
                            if (newCharWidth > 0) {
                                updateLineDecorationsWidthPx(newCharWidth);
                                if (onCharWidthChanged) {
                                    onCharWidthChanged(newCharWidth);
                                }
                            }
                        }
                    },
                ),
            );
        })();
    });

    onDestroy(() => {
        destroyed = true;
        const submittingSessionId = submissionSessionIdRef.current;
        cancelCodeSubmission();
        if (submissionInFlightRef.current && submittingSessionId) {
            onSubmittingChanged?.(submittingSessionId, false);
        }
        activationEpoch += 1;
        activationState = 'idle';
        activatingSessionId = undefined;

        if (codeEditorWidget) {
            saveSessionState(currentSessionId());
        }

        sessionModelManager.clear();
        editorHost.clearEditor();
        handledCommandNonces.clear();

        disposables.forEach((d) => d.dispose());
        historyBrowserContext = undefined;
        interruptContext = undefined;
        tabSuggestEnabled = undefined;
        if (inputVisibilityAnimationFrame !== undefined) {
            cancelAnimationFrame(inputVisibilityAnimationFrame);
        }
        if (codeEditorWidget) {
            codeEditorWidget.dispose();
        }
    });

    // Handle external input commands (Positron pattern)
    $effect(() => {
        if (!inputCommand || handledCommandNonces.has(inputCommand.nonce)) {
            return;
        }

        const targetSessionId = inputCommand.sessionId;
        const activeCommittedSessionId = committedSessionId;
        const isActivationPending = activationState === 'switching';
        handledCommandNonces.add(inputCommand.nonce);

        if (inputCommand.command.kind === 'cancelSubmission') {
            cancelCodeSubmission(targetSessionId, inputCommand.command.skipHostRequest ?? false);
            return;
        }

        if (!codeEditorWidget) {
            enqueuePendingCommand(targetSessionId, inputCommand.command);
            return;
        }

        if (isActivationPending) {
            if (
                needsActiveEditorContext(inputCommand.command) &&
                targetSessionId !== activeCommittedSessionId &&
                targetSessionId !== activatingSessionId
            ) {
                onActivate(targetSessionId);
            }
            enqueuePendingCommand(targetSessionId, inputCommand.command);
            return;
        }

        if (
            targetSessionId !== activeCommittedSessionId &&
            needsActiveEditorContext(inputCommand.command)
        ) {
            onActivate(targetSessionId);
            enqueuePendingCommand(targetSessionId, inputCommand.command);
            return;
        }

        if (targetSessionId !== activeCommittedSessionId) {
            enqueuePendingCommand(targetSessionId, inputCommand.command);
            return;
        }

        applyCommandToActiveSession(inputCommand.command);
    });

    $effect(() => {
        activeRef.current = active;

        if (!codeEditorWidget) {
            return;
        }

        void activateSessionModel(sessionId, currentLanguageId());
    });

    $effect(() => {
        void languageAssetsVersion;
        syncKnownSessionModels();
        sessionModelManager.updateConnection(connection);
    });

    $effect(() => {
        const targetSessionId = sessionId;
        const targetLanguageId = currentLanguageId();
        const assetsVersion = languageAssetsVersion;

        void ensureLanguageSupportRegistered(targetLanguageId).then(() => {
            if (
                destroyed ||
                !codeEditorWidget ||
                sessionId !== targetSessionId ||
                currentLanguageId() !== targetLanguageId ||
                languageAssetsVersion !== assetsVersion
            ) {
                return;
            }

            void activateSessionModel(targetSessionId, targetLanguageId, true);
        });
    });

    function getVSCodeTheme(): string {
        const fallbackTheme: ConsoleThemeData = {
            base: 'vs-dark',
            rules: [],
        };
        return applyMonacoTheme(fallbackTheme);
    }

    $effect(() => {
        const currentThemeData = themeData;

        if (!currentThemeData || !codeEditorWidget) {
            return;
        }

        applyMonacoTheme(currentThemeData);
    });

    $effect(() => {
        const currentConsoleSettings = consoleSettings;

        if (!codeEditorWidget) {
            return;
        }

        applyConsoleEditorSettings(currentConsoleSettings);
    });

    function triggerNextCommand() {
        if (stateRef.current === 'ready' && activeRef.current && !hidden &&
            consoleSettings.inlineSuggestions?.suggestNextCommand &&
            consoleSettings.inlineSuggestions.mode !== 'off' &&
            codeEditorWidget?.hasTextFocus() && codeEditorWidget.getModel()?.getValueLength() === 0) {
            codeEditorWidget.trigger('console', 'editor.action.inlineSuggest.trigger', {});
        }
    }

    function registerInlineSuggestions(editor: monaco.editor.IStandaloneCodeEditor) {
        return monaco.languages.registerInlineCompletionsProvider({ scheme: 'inmemory' }, {
            get debounceDelayMs() {
                return consoleSettings.inlineSuggestions?.delay ?? 50;
            },
            async provideInlineCompletions(model, position, _context, token) {
                const options = consoleSettings.inlineSuggestions;
                const target = editorHost.getActiveSessionId();
                if (!connection || !target || target !== sessionId || !options || options.mode === 'off' ||
                    model !== editor.getModel() || !editor.hasTextFocus() || !activeRef.current ||
                    hidden || historyBrowserActive || stateRef.current !== 'ready' ||
                    editor.getSelections()?.length !== 1 || !editor.getSelection()?.isEmpty() ||
                    token.isCancellationRequested) return;

                const range = model.getFullModelRange();
                const prefix = model.getValueInRange(
                    new monaco.Range(1, 1, position.lineNumber, position.column),
                    monaco.editor.EndOfLinePreference.LF,
                );
                if (prefix.trim().length < options.minCharacters && !options.suggestNextCommand) return;
                const version = model.getVersionId();
                const source = new CancellationTokenSource();
                const subscription = token.onCancellationRequested(() => source.cancel());
                try {
                    const values = await connection.sendRequest<string[]>(
                        'console/getInlineSuggestions', { sessionId: target, prefix }, source.token,
                    );
                    if (token.isCancellationRequested || editor.getModel() !== model ||
                        model.isDisposed() || model.getVersionId() !== version ||
                        target !== sessionId || target !== editorHost.getActiveSessionId() ||
                        !activeRef.current || !editor.hasTextFocus() ||
                        hidden || historyBrowserActive || stateRef.current !== 'ready' ||
                        options !== consoleSettings.inlineSuggestions || !values?.length) return;
                    return { items: values.map((insertText) => ({ insertText, range })) };
                } catch {
                    // Disposing the model or its RPC connection also cancels pending requests.
                    return;
                } finally {
                    subscription.dispose();
                    source.dispose();
                }
            },
            disposeInlineCompletions() {},
        });
    }

    function shouldTriggerSuggestOnTab(): boolean {
        if (!codeEditorWidget) return false;

        const selection = codeEditorWidget.getSelection();
        const model = codeEditorWidget.getModel();
        const position = codeEditorWidget.getPosition();
        if (!model || !position) return false;

        const line = model.getLineContent(position.lineNumber);
        return isTabSuggestContext(line, position.column, !!selection && !selection.isEmpty());
    }

    function cancelSuggestWidget(): void {
        codeEditorWidget.trigger('console', 'hideSuggestWidget', null);
    }

    function moveHistoryBrowserSelection(delta: number): void {
        if (historyItems.length === 0) {
            historyBrowserSelectedIndex = 0;
            return;
        }

        historyBrowserSelectedIndex = Math.min(
            historyItems.length - 1,
            Math.max(0, historyBrowserSelectedIndex + delta),
        );
    }

    function handleEditorClipboardKeyDown(event: KeyboardEvent): void {
        if (!codeEditorWidget.hasTextFocus()) {
            return;
        }
        const ctrlCmd = event.ctrlKey || event.metaKey;
        if (!ctrlCmd || event.shiftKey || event.altKey) {
            return;
        }

        const key = event.key.toLowerCase();
        if (key !== 'c' && key !== 'x') {
            return;
        }

        const isInterruptChord =
            event.ctrlKey && !event.metaKey && !event.getModifierState('AltGraph');
        if (key === 'c' && isMacintosh && isInterruptChord) {
            event.preventDefault();
            event.stopPropagation();
            interruptOrCancelSubmission();
            return;
        }

        if (copyEditorSelection(codeEditorWidget, key === 'x')) {
            event.preventDefault();
            event.stopPropagation();
            return;
        }

        if (key === 'x') {
            // Console output is read-only, and an empty editor selection has
            // nothing to cut. Leave the event alone for any nested widget.
            return;
        }

        const consoleInstance = codeEditorWidgetContainerRef?.closest('.console-instance');
        if (consoleInstance instanceof HTMLElement && copyScopedSelection(consoleInstance)) {
            event.preventDefault();
            event.stopPropagation();
            return;
        }

        // Preserve the conventional Console Ctrl+C interrupt only when
        // neither the editor nor the output owns a selection.
        if (isInterruptChord) {
            event.preventDefault();
            event.stopPropagation();
            interruptOrCancelSubmission();
        }
    }

    async function submitInput(): Promise<void> {
        // Cancel any suggestion request still pending before submitting.
        cancelSuggestWidget();
        if (historyBrowserActive) {
            acceptHistoryMatch(historyBrowserSelectedIndex);
            return;
        }
        if (!activeRef.current) {
            onActivate(currentSessionId());
        }
        if (stateRef.current !== 'ready') {
            if (!deferCodeEditorWidgetCodeUntilReady()) {
                codeEditorWidget.trigger('keyboard', 'type', { text: '\n' });
            }
            return;
        }
        if (!(await executeCodeEditorWidgetCodeIfPossible())) {
            codeEditorWidget.trigger('keyboard', 'type', { text: '\n' });
        }
    }

    function setupKeyBindings() {
        const editor = codeEditorWidget;
        historyBrowserContext = editor.createContextKey<boolean>(
            'consoleHistoryVisible',
            historyBrowserActive,
        );
        interruptContext = editor.createContextKey<boolean>('consoleCanInterrupt', false);
        tabSuggestEnabled = editor.createContextKey<boolean>(
            'consoleTabSuggestEnabled',
            consoleSettings.editorOptions?.tabSuggest !== 'off',
        );
        const firstLine = editor.createContextKey<boolean>('consoleInputFirstLine', false);
        const lastLine = editor.createContextKey<boolean>('consoleInputLastLine', false);
        const emptyInput = editor.createContextKey<boolean>('consoleInputEmpty', true);
        const tabSuggest = editor.createContextKey<boolean>('consoleTabSuggest', false);
        const updateInputContexts = () => {
            const model = editor.getModel();
            const position = editor.getPosition();
            const selections = editor.getSelections();
            const singleCaret = selections?.length === 1 && selections[0].isEmpty();
            firstLine.set(!!singleCaret && position?.lineNumber === 1);
            lastLine.set(!!singleCaret && !!model && position?.lineNumber === model.getLineCount());
            emptyInput.set(!!model && model.getValueLength() === 0);
            tabSuggest.set(selections?.length === 1 && shouldTriggerSuggestOnTab());
        };
        disposables.push(
            editor.onDidChangeCursorSelection(updateInputContexts),
            editor.onDidChangeModelContent(updateInputContexts),
            editor.onDidChangeModel(updateInputContexts),
        );
        updateInputContexts();
        updateInterruptContext();

        // addAction scopes each binding to this editor and supplies disposal.
        // Native suggestion/snippet commands keep ownership of their keys.
        const addAction = (
            id: string,
            label: string,
            keybindings: number[],
            keybindingContext: string,
            run: () => void | Promise<void>,
        ) => {
            disposables.push(
                editor.addAction({
                    id: `console.${id}`,
                    label: localize(`console.action.${id}`, label),
                    keybindings,
                    precondition: 'editorTextFocus',
                    keybindingContext,
                    run,
                }),
            );
        };
        const commandKeys = (key: number) => [
            monaco.KeyMod.CtrlCmd | key,
            monaco.KeyMod.WinCtrl | key,
        ];
        const noSuggestion = '!suggestWidgetVisible';
        const normalInput = `${noSuggestion} && !consoleHistoryVisible`;
        // Leave Enter with the editor whenever the suggestion widget is visible.
        addAction(
            'submit',
            'Submit Console Input',
            [monaco.KeyCode.Enter],
            noSuggestion,
            submitInput,
        );
        addAction(
            'newLine',
            'Insert Console Newline',
            [monaco.KeyMod.Shift | monaco.KeyCode.Enter],
            noSuggestion,
            () => {
                editor.trigger('keyboard', 'type', { text: '\n' });
            },
        );
        addAction(
            'tabSuggest',
            'Show Console Suggestions',
            [monaco.KeyCode.Tab],
            `${normalInput} && consoleTabSuggestEnabled && consoleTabSuggest && config.editor.tabCompletion == 'off' && !editorTabMovesFocus && !inSnippetMode && !inlineSuggestionVisible && !inlineEditVisible`,
            () => {
                editor.trigger('console', 'editor.action.triggerSuggest', null);
            },
        );
        // Enter accepts history through submitInput after native completion routing.
        addAction(
            'acceptHistory',
            'Accept Console History',
            [monaco.KeyCode.Tab],
            `${noSuggestion} && consoleHistoryVisible`,
            () => acceptHistoryMatch(historyBrowserSelectedIndex),
        );
        addAction(
            'previousHistory',
            'Previous Console History',
            [monaco.KeyCode.UpArrow],
            `${normalInput} && consoleInputFirstLine`,
            navigateHistoryUp,
        );
        addAction(
            'nextHistory',
            'Next Console History',
            [monaco.KeyCode.DownArrow],
            `${normalInput} && consoleInputLastLine`,
            navigateHistoryDown,
        );
        addAction(
            'previousHistoryMatch',
            'Previous Console History Match',
            [monaco.KeyCode.UpArrow],
            `${noSuggestion} && consoleHistoryVisible`,
            () => moveHistoryBrowserSelection(-1),
        );
        addAction(
            'nextHistoryMatch',
            'Next Console History Match',
            [monaco.KeyCode.DownArrow],
            `${noSuggestion} && consoleHistoryVisible`,
            () => moveHistoryBrowserSelection(1),
        );
        addAction(
            'searchHistoryPrefix',
            'Search Console History by Prefix',
            commandKeys(monaco.KeyCode.UpArrow),
            normalInput,
            () => {
                engageHistoryBrowser(new HistoryPrefixMatchStrategy(historyEntries));
            },
        );
        if (!isMacintosh) {
            addAction(
                'searchHistory',
                'Search Console History',
                [monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyR],
                '',
                () => {
                    engageHistoryBrowser(new HistoryInfixMatchStrategy(historyEntries));
                },
            );
        }
        addAction(
            'deleteAllLeft',
            'Delete Console Input to Line Start',
            commandKeys(monaco.KeyCode.KeyU),
            '',
            () => {
                // Preserve the Console's line-start no-op instead of joining lines.
                if (
                    editor
                        .getSelections()
                        ?.some((selection) => selection.isEmpty() && selection.positionColumn === 1)
                ) {
                    return;
                }
                editor.trigger('console', 'deleteAllLeft', null);
            },
        );
        addAction(
            'selectOutput',
            'Select All Console Output',
            commandKeys(monaco.KeyCode.KeyA),
            'consoleInputEmpty',
            onSelectAll,
        );
        addAction('find', 'Find in Console', commandKeys(monaco.KeyCode.KeyF), '', () =>
            onOpenSearch?.(currentSessionId()),
        );
        addAction(
            'insertPipe',
            'Insert Pipe Operator',
            commandKeys(monaco.KeyMod.Shift | monaco.KeyCode.KeyM),
            '',
            () => {
                editor.trigger('keyboard', 'type', { text: ' |> ' });
            },
        );
        addAction('clear', 'Clear Console', commandKeys(monaco.KeyCode.KeyL), '', () =>
            onClearConsole?.(currentSessionId()),
        );
        addAction(
            'insertAssignment',
            'Insert Assignment Operator',
            [monaco.KeyMod.Alt | monaco.KeyCode.Minus],
            '',
            () => {
                editor.trigger('keyboard', 'type', { text: ' <- ' });
            },
        );
        addAction(
            'closeHistory',
            'Close Console History',
            [monaco.KeyCode.Escape],
            `${noSuggestion} && consoleHistoryVisible`,
            disengageHistoryBrowser,
        );
        addAction(
            'interrupt',
            'Interrupt Execution',
            [monaco.KeyCode.Escape],
            `${normalInput} && consoleCanInterrupt && !inSnippetMode && !parameterHintsVisible && !editorHoverVisible`,
            interruptOrCancelSubmission,
        );

        // Clipboard capture also handles output selection and Ctrl+C interrupt.
        const boundary = codeEditorWidgetContainerRef;
        boundary.addEventListener('keydown', handleEditorClipboardKeyDown, true);
        disposables.push({
            dispose: () =>
                boundary.removeEventListener('keydown', handleEditorClipboardKeyDown, true),
        });
    }

    // Focus management for multi-session support.
    // Active/inactive controls whether the editor can capture events, but
    // activation alone must not move keyboard focus into the console.
    $effect(() => {
        // Sync activeRef.current with the latest active prop value
        activeRef.current = active;

        if (codeEditorWidget) {
            const editorDomNode = codeEditorWidget.getDomNode();
            const isEnabled = active && !hidden;

            if (isEnabled) {
                // Active session: enable the editor without stealing focus.
                if (editorDomNode) {
                    // Restore pointer events and visibility
                    editorDomNode.style.pointerEvents = '';
                    editorDomNode.style.visibility = '';
                }
            } else {
                // Inactive session: completely disable the editor to prevent keyboard capture
                if (editorDomNode) {
                    // Prevent all pointer events and hide visually
                    editorDomNode.style.pointerEvents = 'none';
                    // Use visibility:hidden instead of display:none to maintain layout
                    // but prevent keyboard focus
                    editorDomNode.style.visibility = 'hidden';
                }
                // Explicitly blur to prevent hidden editors capturing keys
                const domNode = codeEditorWidget.getDomNode();
                domNode?.blur();
                const inputArea = domNode?.querySelector('textarea');
                if (inputArea instanceof HTMLElement) {
                    inputArea.blur();
                }
            }
        }
    });
</script>

<!-- svelte-ignore a11y_click_events_have_key_events -->
<!-- svelte-ignore a11y_no_static_element_interactions -->
<!-- svelte-ignore a11y_interactive_supports_focus -->
<div
    class="console-input"
    class:hidden
    role="textbox"
    tabindex="-1"
    onclick={() => {
        if (hidden) return;
        onActivate(currentSessionId());
        requestAnimationFrame(() => {
            codeEditorWidget?.focus();
        });
    }}
>
    <div class="code-editor-widget-container" bind:this={codeEditorWidgetContainerRef}></div>

    {#if historyBrowserActive}
        <HistoryBrowserPopup
            items={historyItems}
            selectedIndex={historyBrowserSelectedIndex}
            bottomPx={codeEditorWidgetContainerRef?.getBoundingClientRect().height ?? 30}
            leftPx={24}
            onSelected={acceptHistoryMatch}
            onDismissed={disengageHistoryBrowser}
        />
    {/if}
</div>

<style>
    .console-input {
        display: flex;
        position: relative;
        width: 100%;
        padding-bottom: 10px;
        background: transparent;
        white-space: normal;
        overflow-anchor: none;
    }

    .console-input.hidden {
        display: none;
    }

    .code-editor-widget-container {
        width: 100%;
        overflow-anchor: none;
    }

    /* Override Monaco's default styles to match VS Code webview */
    :global(.monaco-editor),
    :global(.monaco-editor .margin),
    :global(.monaco-editor .monaco-editor-background) {
        background-color: transparent !important;
    }

    :global(.monaco-editor .line-numbers) {
        color: var(--vscode-terminal-ansiBrightBlue) !important;
        font-weight: bold;
    }

    /* --- Monaco widget theme overrides using VS Code CSS variables --- */

    /* Hover widget */
    :global(.monaco-editor .monaco-hover) {
        background-color: var(
            --vscode-editorHoverWidget-background,
            var(--vscode-editorWidget-background)
        ) !important;
        color: var(
            --vscode-editorHoverWidget-foreground,
            var(--vscode-editorWidget-foreground)
        ) !important;
        border: 1px solid
            var(--vscode-editorHoverWidget-border, var(--vscode-editorWidget-border, transparent)) !important;
    }

    :global(.monaco-editor .monaco-hover .hover-row),
    :global(.monaco-editor .monaco-hover .hover-contents),
    :global(.monaco-editor .monaco-hover .markdown-hover) {
        background-color: var(
            --vscode-editorHoverWidget-background,
            var(--vscode-editorWidget-background)
        ) !important;
        color: var(
            --vscode-editorHoverWidget-foreground,
            var(--vscode-editorWidget-foreground)
        ) !important;
    }

    :global(.monaco-editor .monaco-hover .hover-row .actions) {
        background-color: var(
            --vscode-editorHoverWidget-statusBarBackground,
            var(--vscode-editorHoverWidget-background, var(--vscode-editorWidget-background))
        ) !important;
    }

    /* Suggest list and its separate details overlay */
    :global(.monaco-editor .suggest-widget),
    :global(.monaco-editor .suggest-details) {
        background-color: var(
            --vscode-editorSuggestWidget-background,
            var(--vscode-editorWidget-background)
        ) !important;
        color: var(
            --vscode-editorSuggestWidget-foreground,
            var(--vscode-editorWidget-foreground)
        ) !important;
        border-color: var(
            --vscode-editorSuggestWidget-border,
            var(--vscode-editorWidget-border, transparent)
        );
    }

    :global(.monaco-editor .suggest-widget .monaco-list .monaco-list-row.focused) {
        background-color: var(
            --vscode-editorSuggestWidget-selectedBackground,
            var(--vscode-list-activeSelectionBackground)
        ) !important;
        color: var(
            --vscode-editorSuggestWidget-selectedForeground,
            var(--vscode-list-activeSelectionForeground)
        ) !important;
    }

    /* Parameter hints / signature help widget */
    :global(.monaco-editor .parameter-hints-widget) {
        background-color: var(
            --vscode-editorHoverWidget-background,
            var(--vscode-editorWidget-background)
        ) !important;
        color: var(
            --vscode-editorHoverWidget-foreground,
            var(--vscode-editorWidget-foreground)
        ) !important;
        border: 1px solid
            var(--vscode-editorHoverWidget-border, var(--vscode-editorWidget-border, transparent)) !important;
    }

    :global(.monaco-editor .parameter-hints-widget .signature) {
        color: var(
            --vscode-editorHoverWidget-foreground,
            var(--vscode-editorWidget-foreground)
        ) !important;
    }

    /* General widget/context menu theming */
    :global(.monaco-editor .context-view .monaco-menu) {
        background-color: var(
            --vscode-menu-background,
            var(--vscode-editorWidget-background)
        ) !important;
        color: var(--vscode-menu-foreground, var(--vscode-editorWidget-foreground)) !important;
    }

    :global(.monaco-editor .rename-box) {
        background-color: var(--vscode-editorWidget-background) !important;
        color: var(--vscode-editorWidget-foreground) !important;
        border: 1px solid var(--vscode-editorWidget-border, transparent) !important;
    }
</style>
