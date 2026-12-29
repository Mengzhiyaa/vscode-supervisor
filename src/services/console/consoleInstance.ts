/*---------------------------------------------------------------------------------------------
 *  PositronConsoleInstance Implementation
 *  1:1 replication of Positron's console instance class
 *--------------------------------------------------------------------------------------------*/

import { getErrorMessage } from '../../shared/errors';
import * as vscode from 'vscode';
import { randomUUID } from 'crypto';
import {
    codeFragmentsFromBoundaries,
    type IInputBoundaryFragments,
    type IInputBoundaryFragment,
} from './inputBoundaries';
import type { ConsoleInputDraft, ConsoleInputEdit } from '../../shared/consoleInputState';
import { deserializePromptState } from '../../shared/console';
import type {
    SerializedActivityItem,
    SerializedConsoleState,
    SerializedRuntimeItem,
} from '../../shared/consoleState';
import {
    IPositronConsoleInstance,
    isCompletenessVerified,
    PositronConsoleState,
    SessionAttachMode,
    IConsoleCodeAttribution,
    ILanguageRuntimeCodeExecutedEvent,
    ConsoleRuntimeItemsChangeEvent,
    DidNavigateInputHistoryEventArgs,
    RuntimeCodeExecutionMode,
    RuntimeErrorBehavior,
} from './interfaces/consoleService';
import {
    RuntimeItem,
    RuntimeItemActivity,
    RuntimeItemStarted,
    RuntimeItemRestarted,
    RuntimeItemStartup,
    RuntimeItemStartupFailure,
    RuntimeItemExited,
    RuntimeItemOffline,
    RuntimeItemPendingInput,
    RuntimeItemTrace,
    RuntimeItemStarting,
    RuntimeItemReconnected,
    ActivityItem,
    ActivityItemInput,
    ActivityItemInputState,
    ActivityItemStream,
    ActivityItemStreamType,
    ActivityItemErrorMessage,
    ActivityItemErrorSuggestion,
    ActivityItemOutputMessage,
    ActivityItemOutputHtml,
    ActivityItemOutputPlot,
    ActivityItemPrompt,
    ActivityItemPromptState,
    ILanguageRuntimeMessageOutputData,
} from './classes/runtimeItem';
import { ThrottledEmitter } from './classes/throttledEmitter';
import { LanguageRuntimeStartupFailure, RuntimeSession } from '../../runtime/session';
import type { PromptStateEvent, WorkingDirectoryEvent } from '../../runtime/comms/positronUiComm';
import type { LanguageRuntimeMetadata, IRuntimeSessionMetadata } from '../../api';
import { LanguageRuntimeSessionMode } from '../../api';
import {
    RuntimeOutputKind,
    type LanguageRuntimeOutputWithKind,
    type LanguageRuntimeResultWithKind,
    type LanguageRuntimeUpdateOutputWithKind,
} from '../../runtime/runtimeOutputKind';
import type {
    LanguageRuntimeError as LanguageRuntimeErrorMessage,
    LanguageRuntimeInput,
    LanguageRuntimeExecutionRequested,
    LanguageRuntimePrompt,
    LanguageRuntimeClearOutput,
    LanguageRuntimeState,
    LanguageRuntimeStream,
    RuntimeOnlineState,
} from '../../internal/runtimeTypes';
import {
    LanguageRuntimeMessageType,
    RuntimeCodeFragmentStatus,
    RuntimeExitReason,
    RuntimeState,
} from '../../internal/runtimeTypes';
import { runtimeStateToPositronConsoleState } from '../../runtime/runtimeStateMapping';
import type { ConsoleErrorFollowupServiceLike } from './consoleErrorFollowup';
import {
    ExecutionEntryType,
    type ExecutionHistoryEntry,
    type ExecutionHistoryService,
} from './executionHistoryService';
export type {
    SerializedActivityItem,
    SerializedConsoleState,
    SerializedRuntimePendingInput,
    SerializedRuntimeItem,
} from '../../shared/consoleState';

const ON_DID_CHANGE_RUNTIME_ITEMS_THROTTLE_THRESHOLD = 20;
const ON_DID_CHANGE_RUNTIME_ITEMS_THROTTLE_INTERVAL = 50;
const DEFAULT_INPUT_PROMPT = '>';
const DEFAULT_CONTINUATION_PROMPT = '+';

function normalizePromptValue(prompt: string | undefined): string | undefined {
    if (typeof prompt !== 'string') {
        return undefined;
    }

    const trimmed = prompt.trimEnd();
    return trimmed.length > 0 ? trimmed : undefined;
}

function resolvePromptValue(prompt: string | undefined, fallback: string): string {
    return normalizePromptValue(prompt) ?? fallback;
}

function mergeRuntimeItemsChanges(
    pending: ConsoleRuntimeItemsChangeEvent[] | undefined,
    next: ConsoleRuntimeItemsChangeEvent[],
): ConsoleRuntimeItemsChangeEvent[] {
    const merged = [...(pending ?? []), ...next];
    return merged.some((change) => change.kind === 'restore') ? [{ kind: 'restore' }] : merged;
}

interface IPendingCodeFragment {
    code: string;
    attribution: IConsoleCodeAttribution;
    executionId?: string;
    mode: RuntimeCodeExecutionMode;
    errorBehavior: RuntimeErrorBehavior;
    executionMetadata?: Record<string, unknown>;
    completenessVerified?: boolean;
}

/**
 * PositronConsoleInstance class (1:1 Positron).
 * Manages console state and output for a single session.
 */
export class PositronConsoleInstance implements IPositronConsoleInstance {
    //#region Private Properties
    private _state: PositronConsoleState = PositronConsoleState.Uninitialized;
    private _session: RuntimeSession | undefined;
    private _runtimeItems: RuntimeItem[] = [];
    private _runtimeItemActivities = new Map<string, RuntimeItemActivity>();
    private _trace = false;
    private _wordWrap = true;
    private _inputPrompt = DEFAULT_INPUT_PROMPT;
    private _continuationPrompt = DEFAULT_CONTINUATION_PROMPT;
    private _workingDirectory: string | undefined;
    private _activeActivityItemPrompt: ActivityItemPrompt | undefined;
    private _runtimeAttached = false;
    private _scrollbackSize = 1000;
    private _widthInChars = 80;
    private _nextId = 0;
    private _recoveryGeneration: string = randomUUID();
    private _recoveryRevision = 0;
    private _startupFailureHandled = false;
    private _startupFailureFallbackHandle: ReturnType<typeof setTimeout> | undefined;
    private _runtimeLifecycleBusy = false;
    private readonly _disposables: vscode.Disposable[] = [];
    private readonly _errorFollowupTokenSources = new Set<vscode.CancellationTokenSource>();
    private readonly _runningErrorSuggestions = new Set<string>();
    private _isDisposed = false;

    // Pending code queue (Positron pattern)
    private _pendingCodeQueue: IPendingCodeFragment[] = [];
    private _pendingExecutionIds = new Map<string, string>();
    private _externalExecutionIds = new Set<string>();
    private _pendingInputState: 'Idle' | 'Processing' | 'Interrupted' = 'Idle';
    private _pendingCode: string | undefined;
    private _runtimeItemPendingInput: RuntimeItemPendingInput | undefined;
    private _runtimeItemSubmittingInput: RuntimeItemPendingInput | undefined;
    private _submissionGeneration = 0;
    private _cancelSubmissionHandler: ((interruptRuntime?: boolean) => void) | undefined;
    private _enqueueCheckInProgress = false;
    private _pendingBusyId: string | undefined;
    private _pendingBusyIsInteractive = true;
    private _submissionStateVersion = 0;
    private _inputDraft: ConsoleInputDraft | undefined;
    private _inputDraftReader:
        ((token: vscode.CancellationToken) => Promise<ConsoleInputDraft | undefined>) | undefined;
    private _submissionTokenSource: vscode.CancellationTokenSource | undefined;
    private _submissionAtSupervisor = false;
    private _lastPastedText = '';
    private readonly _inputBoundaryDocumentScheme = `supervisor-console-input-${randomUUID()}`;
    private readonly _inputBoundaryDocuments = new Map<string, string>();
    // This registration belongs to the Console, not the attached session.
    private _inputBoundaryDocumentRegistration: vscode.Disposable | undefined;

    // Input history (1:1 Positron)
    private _lastInputExecutionId?: string;
    private _inputHistory: string[] = [];
    private _inputHistoryIndex = -1;
    private _savedCurrentInput = '';

    // Event emitters (1:1 Positron naming)
    private readonly _onFocusInputEmitter = new vscode.EventEmitter<void>();
    private readonly _onDidChangeStateEmitter = new vscode.EventEmitter<PositronConsoleState>();
    private readonly _onDidChangeWordWrapEmitter = new vscode.EventEmitter<boolean>();
    private readonly _onDidChangeTraceEmitter = new vscode.EventEmitter<boolean>();
    private readonly _onDidChangeRuntimeItemsEmitter = new ThrottledEmitter<
        ConsoleRuntimeItemsChangeEvent[]
    >(
        ON_DID_CHANGE_RUNTIME_ITEMS_THROTTLE_THRESHOLD,
        ON_DID_CHANGE_RUNTIME_ITEMS_THROTTLE_INTERVAL,
        mergeRuntimeItemsChanges,
    );
    private readonly _onDidPasteTextEmitter = new vscode.EventEmitter<string>();
    private readonly _onDidSelectAllEmitter = new vscode.EventEmitter<void>();
    private readonly _onDidClearConsoleEmitter = new vscode.EventEmitter<void>();
    private readonly _onDidExecuteCodeEmitter =
        new vscode.EventEmitter<ILanguageRuntimeCodeExecutedEvent>();
    private readonly _onDidAttachSessionEmitter = new vscode.EventEmitter<
        RuntimeSession | undefined
    >();
    private readonly _onDidChangeInputStateEmitter = new vscode.EventEmitter<{
        executionId: string;
        state: 'busy' | 'idle';
    }>();
    private readonly _onDidSetPendingCodeEmitter = new vscode.EventEmitter<string | undefined>();
    private readonly _onDidRequestInputEditEmitter = new vscode.EventEmitter<ConsoleInputEdit>();
    private readonly _onDidChangeCodeSubmissionInProgressEmitter =
        new vscode.EventEmitter<boolean>();
    private readonly _onDidChangePendingInputEmitter = new vscode.EventEmitter<{
        code?: string;
        inputPrompt: string;
    }>();
    private readonly _onDidChangePromptEmitter = new vscode.EventEmitter<void>();
    private readonly _onDidChangeWorkingDirectoryEmitter = new vscode.EventEmitter<
        string | undefined
    >();
    private readonly _onDidChangePersistableStateEmitter = new vscode.EventEmitter<void>();

    // New event emitters for history and reveal (1:1 Positron)
    private readonly _onDidNavigateInputHistoryUpEmitter =
        new vscode.EventEmitter<DidNavigateInputHistoryEventArgs>();
    private readonly _onDidNavigateInputHistoryDownEmitter =
        new vscode.EventEmitter<DidNavigateInputHistoryEventArgs>();
    private readonly _onDidClearInputHistoryEmitter = new vscode.EventEmitter<void>();
    private readonly _onDidRevealExecutionEmitter = new vscode.EventEmitter<string>();
    //#endregion

    constructor(
        private readonly _sessionMetadata: IRuntimeSessionMetadata,
        private readonly _runtimeMetadata: LanguageRuntimeMetadata,
        private readonly _outputChannel: vscode.LogOutputChannel,
        private readonly _errorFollowupService?: ConsoleErrorFollowupServiceLike,
        private readonly _executionHistoryService?: ExecutionHistoryService,
    ) {
        if (this._executionHistoryService) {
            this._inputHistory = this._executionHistoryService
                .getSessionInputEntries(_sessionMetadata.sessionId)
                .map((entry) => entry.input)
                .reverse();
        }
        this._outputChannel.debug(
            `[ConsoleInstance] Created for session ${_sessionMetadata.sessionId}`,
        );
    }

    //#region IPositronConsoleInstance Implementation
    get state(): PositronConsoleState {
        return this._state;
    }
    get sessionMetadata(): IRuntimeSessionMetadata {
        return this._sessionMetadata;
    }
    get runtimeMetadata(): LanguageRuntimeMetadata {
        return this._runtimeMetadata;
    }
    get sessionId(): string {
        return this._sessionMetadata.sessionId;
    }
    get sessionName(): string {
        return this._sessionMetadata.sessionName || this._runtimeMetadata.runtimeName;
    }
    get runtimeItems(): RuntimeItem[] {
        return this._runtimeItems;
    }
    get trace(): boolean {
        return this._trace;
    }
    get wordWrap(): boolean {
        return this._wordWrap;
    }
    get promptActive(): boolean {
        return this._activeActivityItemPrompt !== undefined;
    }
    get runtimeAttached(): boolean {
        return this._runtimeAttached;
    }
    get inputPrompt(): string {
        return this._inputPrompt;
    }
    get continuationPrompt(): string {
        return this._continuationPrompt;
    }
    get codeSubmissionInProgress(): boolean {
        return (
            this._cancelActiveSubmission !== undefined ||
            (this._pendingBusyId !== undefined && this._pendingBusyIsInteractive)
        );
    }
    get submissionStateVersion(): number {
        return this._submissionStateVersion;
    }

    private get _cancelActiveSubmission() {
        return this._cancelSubmissionHandler;
    }
    private set _cancelActiveSubmission(value: ((interruptRuntime?: boolean) => void) | undefined) {
        const previous = this.codeSubmissionInProgress;
        this._cancelSubmissionHandler = value;
        if (previous !== this.codeSubmissionInProgress) {
            this._submissionStateVersion += 1;
            this._onDidChangeCodeSubmissionInProgressEmitter.fire(this.codeSubmissionInProgress);
        }
    }

    private get _pendingBusyExecutionId() {
        return this._pendingBusyId;
    }
    private set _pendingBusyExecutionId(value: string | undefined) {
        const previous = this.codeSubmissionInProgress;
        this._pendingBusyId = value;
        if (value !== undefined) {
            this._pendingBusyIsInteractive = true;
        }
        if (previous !== this.codeSubmissionInProgress) {
            this._submissionStateVersion += 1;
            this._onDidChangeCodeSubmissionInProgressEmitter.fire(this.codeSubmissionInProgress);
        }
    }

    private _trackPendingDispatch(id: string, mode: RuntimeCodeExecutionMode): void {
        const previous = this.codeSubmissionInProgress;
        this._pendingBusyId = id;
        this._pendingBusyIsInteractive = mode === RuntimeCodeExecutionMode.Interactive;
        if (previous !== this.codeSubmissionInProgress) {
            this._submissionStateVersion += 1;
            this._onDidChangeCodeSubmissionInProgressEmitter.fire(this.codeSubmissionInProgress);
        }
    }

    updateInputDraft(draft: ConsoleInputDraft): void {
        if (
            !draft ||
            typeof draft.clientId !== 'string' ||
            typeof draft.code !== 'string' ||
            !Number.isSafeInteger(draft.version) ||
            draft.version < 1
        ) {
            return;
        }
        if (
            this._inputDraft?.clientId === draft.clientId &&
            this._inputDraft.version > draft.version
        ) {
            return;
        }
        this._inputDraft = { ...draft };
    }

    setInputDraftReader(
        reader: (token: vscode.CancellationToken) => Promise<ConsoleInputDraft | undefined>,
    ): vscode.Disposable {
        this._inputDraftReader = reader;
        return new vscode.Disposable(() => {
            if (this._inputDraftReader === reader) {
                this._inputDraftReader = undefined;
                this._inputDraft = undefined;
            }
        });
    }

    private get _alignConsoleSubmission(): boolean {
        return this._sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Console;
    }
    get workingDirectory(): string | undefined {
        return this._workingDirectory;
    }

    scrollLocked = false;
    lastScrollTop = 0;

    // Input history property (1:1 Positron)
    get inputHistory(): string[] {
        return [...this._inputHistory];
    }

    // Events
    readonly onFocusInput = this._onFocusInputEmitter.event;
    readonly onDidChangeState = this._onDidChangeStateEmitter.event;
    readonly onDidChangeWordWrap = this._onDidChangeWordWrapEmitter.event;
    readonly onDidChangeTrace = this._onDidChangeTraceEmitter.event;
    readonly onDidChangeRuntimeItems = this._onDidChangeRuntimeItemsEmitter.event;
    readonly onDidPasteText = this._onDidPasteTextEmitter.event;
    readonly onDidSelectAll = this._onDidSelectAllEmitter.event;
    readonly onDidClearConsole = this._onDidClearConsoleEmitter.event;
    readonly onDidExecuteCode = this._onDidExecuteCodeEmitter.event;
    readonly onDidAttachSession = this._onDidAttachSessionEmitter.event;
    readonly onDidChangeInputState = this._onDidChangeInputStateEmitter.event;
    readonly onDidSetPendingCode = this._onDidSetPendingCodeEmitter.event;
    readonly onDidRequestInputEdit = this._onDidRequestInputEditEmitter.event;
    readonly onDidChangeCodeSubmissionInProgress =
        this._onDidChangeCodeSubmissionInProgressEmitter.event;
    readonly onDidChangePendingInput = this._onDidChangePendingInputEmitter.event;
    readonly onDidChangePrompt = this._onDidChangePromptEmitter.event;
    readonly onDidChangeWorkingDirectory = this._onDidChangeWorkingDirectoryEmitter.event;
    readonly onDidChangePersistableState = this._onDidChangePersistableStateEmitter.event;

    // New events for history and reveal (1:1 Positron)
    readonly onDidNavigateInputHistoryUp = this._onDidNavigateInputHistoryUpEmitter.event;
    readonly onDidNavigateInputHistoryDown = this._onDidNavigateInputHistoryDownEmitter.event;
    readonly onDidClearInputHistory = this._onDidClearInputHistoryEmitter.event;
    readonly onDidRevealExecution = this._onDidRevealExecutionEmitter.event;

    /**
     * Serializes the console state for persistence.
     */
    serializeState(): SerializedConsoleState {
        const items: SerializedRuntimeItem[] = [];
        for (const item of this._runtimeItems) {
            // Hidden items are outside the effective host-side scrollback
            // window. Do not persist or send them to a Webview only for the
            // frontend to discard them after crossing the Remote boundary.
            if (item.isHidden) {
                continue;
            }
            const serialized = this._serializeRuntimeItem(item);
            if (serialized) {
                items.push(serialized);
            }
        }

        // Input history is stored oldest -> newest for easier replay
        const inputHistory = [...this._inputHistory].reverse();

        return {
            version: 3,
            generation: this._recoveryGeneration,
            revision: this._recoveryRevision,
            truncatedBefore: this._runtimeItems.some((item) => item.isHidden),
            items,
            inputHistory,
            trace: this._trace,
            wordWrap: this._wordWrap,
            inputPrompt: this._inputPrompt,
            continuationPrompt: this._continuationPrompt,
            workingDirectory: this._workingDirectory,
        };
    }

    private _emitRuntimeItemsChange(
        change: ConsoleRuntimeItemsChangeEvent,
        persistable = true,
    ): void {
        if (persistable) {
            this._markPersistableStateChanged();
        }
        this._onDidChangeRuntimeItemsEmitter.fire([change]);
    }

    private _touchRecoveryRevision(): void {
        this._recoveryRevision += 1;
    }

    private _markPersistableStateChanged(): void {
        this._touchRecoveryRevision();
        this._onDidChangePersistableStateEmitter.fire();
    }

    private _emitRuntimeItemsRestoreRequired(persistable = true): void {
        this._emitRuntimeItemsChange({ kind: 'restore' }, persistable);
    }

    private _emitAppendRuntimeItem(item: RuntimeItem): void {
        const serialized = this._serializeRuntimeItem(item);
        if (!serialized) {
            this._emitRuntimeItemsRestoreRequired();
            return;
        }

        this._emitRuntimeItemsChange({
            kind: 'appendRuntimeItem',
            item: serialized,
        });
    }

    private _emitReplaceRuntimeItem(targetId: string, item: RuntimeItem): void {
        const serialized = this._serializeRuntimeItem(item);
        if (!serialized) {
            this._emitRuntimeItemsRestoreRequired();
            return;
        }

        this._emitRuntimeItemsChange({
            kind: 'replaceRuntimeItem',
            targetId,
            item: serialized,
        });
    }

    private _emitAppendActivityItem(parentId: string, item: ActivityItem): void {
        const serialized = this._serializeActivityItem(item);
        if (!serialized) {
            this._emitRuntimeItemsRestoreRequired();
            return;
        }

        this._emitRuntimeItemsChange({
            kind: 'appendActivityItem',
            parentId,
            item: serialized,
        });
    }

    private _emitReplaceActivityOutput(
        parentId: string,
        outputId: string,
        item: ActivityItem,
    ): void {
        const serialized = this._serializeActivityItem(item);
        if (!serialized) {
            this._emitRuntimeItemsRestoreRequired();
            return;
        }

        this._emitRuntimeItemsChange({
            kind: 'replaceActivityOutput',
            parentId,
            outputId,
            item: serialized,
        });
    }

    private _emitUpdateActivityInputState(parentId: string, state: ActivityItemInputState): void {
        this._emitRuntimeItemsChange({
            kind: 'updateActivityInputState',
            parentId,
            state,
        });
    }

    /**
     * Restores the console state from persisted data.
     */
    restoreState(state: SerializedConsoleState): void {
        if (!state || (state.version !== 1 && state.version !== 2 && state.version !== 3)) {
            return;
        }

        if (state.version === 3 && typeof state.generation === 'string') {
            this._recoveryGeneration = state.generation;
            this._recoveryRevision = Math.max(0, Math.floor(state.revision ?? 0));
        }

        this._runtimeItems = [];
        this._runtimeItemActivities.clear();
        this._runtimeItemPendingInput = undefined;
        this.clearPendingInput();
        this._pendingCode = undefined;
        this._activeActivityItemPrompt = undefined;

        for (const item of state.items) {
            switch (item.type) {
                case 'activity': {
                    const activityItems = item.items
                        .map((serialized) => this._deserializeActivityItem(serialized))
                        .filter((entry): entry is ActivityItem => entry !== undefined);

                    if (activityItems.length === 0) {
                        break;
                    }

                    const activity = new RuntimeItemActivity(item.parentId, activityItems[0]);
                    for (let i = 1; i < activityItems.length; i++) {
                        activity.addActivityItem(activityItems[i]);
                    }

                    this._runtimeItemActivities.set(item.parentId, activity);
                    this._runtimeItems.push(activity);
                    break;
                }
                case 'started':
                    this._runtimeItems.push(
                        new RuntimeItemStarted(item.id, new Date(item.when), item.sessionName),
                    );
                    break;
                case 'restarted':
                    this._runtimeItems.push(
                        new RuntimeItemRestarted(item.id, new Date(item.when), item.sessionName),
                    );
                    break;
                case 'startup':
                    this._runtimeItems.push(
                        new RuntimeItemStartup(
                            item.id,
                            new Date(item.when),
                            item.banner,
                            item.version,
                        ),
                    );
                    break;
                case 'startupFailure':
                    this._runtimeItems.push(
                        new RuntimeItemStartupFailure(
                            item.id,
                            new Date(item.when),
                            item.message,
                            item.details,
                        ),
                    );
                    break;
                case 'exited':
                    this._runtimeItems.push(
                        new RuntimeItemExited(
                            item.id,
                            new Date(item.when),
                            item.sessionName || this.sessionName,
                            item.exitCode,
                            item.reason,
                        ),
                    );
                    break;
                case 'offline':
                    this._runtimeItems.push(
                        new RuntimeItemOffline(
                            item.id,
                            new Date(item.when),
                            item.sessionName,
                            item.reason,
                        ),
                    );
                    break;
                case 'pendingInput': {
                    const inputPrompt = item.inputPrompt ?? item.prompt ?? '';
                    const code = item.code ?? '';
                    // A persisted pending item has lost the request,
                    // cancellation token and submit promise that owned it.
                    // Preserve the code as a transcript activity, but never
                    // restore it as live pending work or automatically run it.
                    const input = new ActivityItemInput(
                        `${item.id}-input`,
                        item.id,
                        new Date(item.when),
                        ActivityItemInputState.UnknownAfterReload,
                        inputPrompt,
                        ' '.repeat(inputPrompt.length),
                        code,
                    );
                    const activity = new RuntimeItemActivity(item.id, input);
                    this._runtimeItemActivities.set(item.id, activity);
                    this._runtimeItems.push(activity);
                    break;
                }
                case 'trace':
                    this._runtimeItems.push(
                        new RuntimeItemTrace(item.id, new Date(item.when), item.trace),
                    );
                    break;
                case 'starting':
                    this._runtimeItems.push(
                        new RuntimeItemStarting(
                            item.id,
                            new Date(item.when),
                            item.message || item.sessionName || '',
                            (item.attachMode as SessionAttachMode) || SessionAttachMode.Starting,
                        ),
                    );
                    break;
                case 'reconnected':
                    this._runtimeItems.push(
                        new RuntimeItemReconnected(item.id, new Date(item.when), item.sessionName),
                    );
                    break;
            }
        }

        const restoredHistory = this._executionHistoryService
            ? this._executionHistoryService
                  .restoreLegacySessionEntries(
                      this.sessionId,
                      this._runtimeMetadata.languageId,
                      state.inputHistory,
                  )
                  .map((entry) => entry.input)
            : state.inputHistory;
        this._inputHistory = [...restoredHistory].reverse();
        this._inputHistoryIndex = -1;
        this._savedCurrentInput = '';
        this._trace = state.trace;
        this._wordWrap = state.wordWrap;
        this._inputPrompt = resolvePromptValue(state.inputPrompt, DEFAULT_INPUT_PROMPT);
        this._continuationPrompt = resolvePromptValue(
            state.continuationPrompt,
            DEFAULT_CONTINUATION_PROMPT,
        );
        this._workingDirectory = state.workingDirectory;
        this._refreshActiveActivityItemPrompt();
        this.optimizeScrollback();

        this._emitRuntimeItemsRestoreRequired(false);
        this._onDidChangeTraceEmitter.fire(this._trace);
        this._onDidChangeWordWrapEmitter.fire(this._wordWrap);
    }

    /** Rebuilds the console model from persisted semantic execution entries. */
    replayExecutions(entries: readonly ExecutionHistoryEntry[]): void {
        this._runtimeItems = [];
        this._runtimeItemActivities.clear();
        for (const entry of entries) {
            if (entry.outputType === ExecutionEntryType.Startup) {
                if (typeof entry.output !== 'string') {
                    this._runtimeItems.push(
                        new RuntimeItemStartup(
                            entry.id,
                            new Date(entry.when),
                            entry.output.banner,
                            entry.output.version,
                        ),
                    );
                }
                continue;
            }

            const input = new ActivityItemInput(
                `${entry.id}-input`,
                entry.id,
                new Date(entry.when),
                ActivityItemInputState.Completed,
                entry.prompt,
                ' '.repeat(entry.prompt.length),
                entry.input,
            );
            const activity = new RuntimeItemActivity(entry.id, input);
            if (typeof entry.output === 'string' && entry.output) {
                activity.addActivityItem(
                    new ActivityItemOutputMessage(
                        `${entry.id}-output`,
                        entry.id,
                        new Date(entry.when),
                        { 'text/plain': entry.output },
                    ),
                );
            }
            if (entry.error) {
                activity.addActivityItem(
                    new ActivityItemErrorMessage(
                        `${entry.id}-error`,
                        entry.id,
                        new Date(entry.when),
                        entry.error.name,
                        entry.error.message,
                        entry.error.traceback,
                    ),
                );
            }
            this._runtimeItemActivities.set(entry.id, activity);
            this._runtimeItems.push(activity);
        }
        this.optimizeScrollback();
        this._emitRuntimeItemsRestoreRequired();
    }

    focusInput(): void {
        this._onFocusInputEmitter.fire();
    }

    setWidthInChars(newWidth: number): void {
        if (this._widthInChars !== newWidth) {
            this._widthInChars = newWidth;
        }
    }

    setScrollbackSize(scrollbackSize: number): void {
        const normalized = Number.isFinite(scrollbackSize)
            ? Math.max(0, Math.floor(scrollbackSize))
            : 1000;
        if (normalized === this._scrollbackSize) {
            return;
        }
        this._scrollbackSize = normalized;
        this.optimizeScrollback();
    }

    getWidthInChars(): number {
        return this._widthInChars;
    }

    toggleTrace(): void {
        this._trace = !this._trace;
        this._markPersistableStateChanged();
        this._onDidChangeTraceEmitter.fire(this._trace);
    }

    toggleWordWrap(): void {
        this._wordWrap = !this._wordWrap;
        this._markPersistableStateChanged();
        this._onDidChangeWordWrapEmitter.fire(this._wordWrap);
    }

    pasteText(text: string): void {
        this.focusInput();
        this._lastPastedText = text;
        this._onDidPasteTextEmitter.fire(text);
    }
    selectAll(): void {
        this._onDidSelectAllEmitter.fire();
    }

    clearConsole(preservePendingInput = false): boolean {
        // Cannot clear console while prompt is active (Positron pattern)
        if (this._activeActivityItemPrompt) {
            void vscode.window.showInformationMessage('Cannot clear console. A prompt is active.');
            return false;
        }
        this._runtimeItems =
            preservePendingInput && this._runtimeItemSubmittingInput
                ? [this._runtimeItemSubmittingInput]
                : [];
        this._recoveryGeneration = randomUUID();
        this._recoveryRevision = 0;
        this._runtimeItemActivities.clear();
        this._runtimeItemPendingInput = undefined;
        if (preservePendingInput) {
            this._syncPendingInputRuntimeItem();
        } else {
            this.clearPendingInput();
            this._pendingCode = undefined;
        }
        this._clearActiveActivityItemPrompt();
        this._executionHistoryService?.clearExecutionEntries(this.sessionId);
        this._onDidClearConsoleEmitter.fire();
        this._emitRuntimeItemsRestoreRequired();
        return true;
    }

    completeStartup(): void {
        if (
            this._state === PositronConsoleState.Starting ||
            (this._state === PositronConsoleState.Busy && this.hasStartingItem())
        ) {
            this.setState(PositronConsoleState.Ready);
        }
    }

    addRuntimeStartupBanner(banner: string, version: string = ''): void {
        if (!banner) {
            return;
        }

        const lastItem = this._runtimeItems[this._runtimeItems.length - 1];
        if (
            lastItem instanceof RuntimeItemStartup &&
            lastItem.banner === banner &&
            lastItem.version === version
        ) {
            return;
        }

        const id = this.generateId();
        this._runtimeItems.push(new RuntimeItemStartup(id, new Date(), banner, version));
        this._executionHistoryService?.recordStartup(this.sessionId, id, banner, version);
        this._emitAppendRuntimeItem(this._runtimeItems[this._runtimeItems.length - 1]);
    }

    async interrupt(code?: string): Promise<void> {
        if (this._alignConsoleSubmission && this.codeSubmissionInProgress) {
            this.cancelCodeSubmission();
            return;
        }
        // If a prompt is active, interrupt it (Positron pattern)
        if (this._activeActivityItemPrompt) {
            this._activeActivityItemPrompt.state = ActivityItemPromptState.Interrupted;
            this._emitRuntimeItemsRestoreRequired();
            this._clearActiveActivityItemPrompt();
        }

        const runtimeState = this._session?.state ?? RuntimeState.Uninitialized;

        const interrupt = this._session?.interrupt();

        this.clearPendingInput();
        this.setPendingCode(undefined, undefined, this._inputDraft);

        if (
            this._session &&
            (runtimeState === RuntimeState.Ready || runtimeState === RuntimeState.Idle)
        ) {
            const executionId = this.generateExecutionId(code);
            const inputItem = new ActivityItemInput(
                this.generateId(),
                executionId,
                new Date(),
                ActivityItemInputState.Cancelled,
                this._inputPrompt,
                this._continuationPrompt,
                code ?? '',
            );
            this.addOrUpdateRuntimeItemActivity(executionId, inputItem);
        }

        setTimeout(() => {
            this.focusInput();
        }, 0);

        try {
            await interrupt;
        } catch (error) {
            this._outputChannel.error(
                `[ConsoleInstance] Interrupt failed: ${getErrorMessage(error)}`,
            );
            throw error;
        }
    }

    /**
     * Enqueues code for execution (Positron pattern).
     * Handles queueing, pending input visuals, and completeness checks.
     */
    async enqueueCode(
        code: string,
        attribution: IConsoleCodeAttribution,
        allowIncomplete: boolean = false,
        mode: RuntimeCodeExecutionMode = RuntimeCodeExecutionMode.Interactive,
        errorBehavior: RuntimeErrorBehavior = RuntimeErrorBehavior.Continue,
        executionId?: string,
        executionMetadata?: Record<string, unknown>,
    ): Promise<void> {
        if (this._alignConsoleSubmission) {
            code = code.replace(/\r\n?/g, '\n');
        }
        if (executionId) {
            this._externalExecutionIds.add(executionId);
        }

        if (this._runtimeItemPendingInput) {
            this.addPendingInput(
                code,
                attribution,
                executionId,
                mode,
                errorBehavior,
                executionMetadata,
                (this._alignConsoleSubmission && allowIncomplete) ||
                    isCompletenessVerified(attribution),
            );
            return;
        }

        const runtimeState = this._session?.state ?? RuntimeState.Uninitialized;
        if (!(runtimeState === RuntimeState.Idle || runtimeState === RuntimeState.Ready)) {
            this.addPendingInput(
                code,
                attribution,
                executionId,
                mode,
                errorBehavior,
                executionMetadata,
                (this._alignConsoleSubmission && allowIncomplete) ||
                    isCompletenessVerified(attribution),
            );
            return;
        }

        if (
            this._alignConsoleSubmission &&
            (this.codeSubmissionInProgress ||
                this._pendingBusyId ||
                this._enqueueCheckInProgress ||
                this._pendingInputState === 'Processing')
        ) {
            this.addPendingInput(
                code,
                attribution,
                executionId,
                mode,
                errorBehavior,
                executionMetadata,
                allowIncomplete || isCompletenessVerified(attribution),
            );
            return;
        }

        const session = this._session;
        if (!session || this._isDisposed) {
            return;
        }
        const align = this._alignConsoleSubmission;
        const ownSubmission = align && mode === RuntimeCodeExecutionMode.Interactive;
        const generation = this._submissionGeneration;
        const tokenSource = new vscode.CancellationTokenSource();
        let cancelCheck!: () => void;
        const cancelled = new Promise<undefined>((resolve) => {
            cancelCheck = () => {
                tokenSource.cancel();
                resolve(undefined);
            };
        });
        if (ownSubmission) {
            this._enqueueCheckInProgress = true;
            this._cancelActiveSubmission = cancelCheck;
        }
        let submittingItem: RuntimeItemPendingInput | undefined;
        try {
            let expectedDraft = this._inputDraft;
            if (ownSubmission && this._inputDraftReader) {
                const beforeRead = this._inputDraft;
                const draft = await Promise.race([
                    this._inputDraftReader(tokenSource.token),
                    cancelled,
                ]);
                if (
                    tokenSource.token.isCancellationRequested ||
                    this._session !== session ||
                    this._isDisposed ||
                    generation !== this._submissionGeneration
                ) {
                    return;
                }
                if (draft) {
                    if (
                        this._inputDraft !== beforeRead &&
                        this._inputDraft?.clientId !== draft.clientId
                    ) {
                        return;
                    }
                    this.updateInputDraft(draft);
                    expectedDraft = this._inputDraft;
                } else {
                    // An old browser model's mirror is not a current snapshot.
                    expectedDraft = undefined;
                }
            }
            const originalPendingCode = expectedDraft?.code ?? this._pendingCode;
            const mergedPendingCode =
                mode === RuntimeCodeExecutionMode.Interactive && !!originalPendingCode;
            if (mergedPendingCode) {
                executionId ??= this._pendingExecutionIds.get(code);
                code = originalPendingCode + '\n' + code;
            }
            const bypassCheck =
                allowIncomplete ||
                isCompletenessVerified(attribution) ||
                (align &&
                    vscode.workspace
                        .getConfiguration()
                        .get<boolean>('supervisor.console.promptWhenIncomplete') === false);
            if (align && mode === RuntimeCodeExecutionMode.Interactive && !bypassCheck) {
                submittingItem = new RuntimeItemPendingInput(
                    this.generateId(),
                    new Date(),
                    this._inputPrompt,
                    attribution,
                    executionId,
                    code,
                    mode,
                    true,
                );
                this._runtimeItemSubmittingInput = submittingItem;
                this.addRuntimeItem(submittingItem);
            }
            const boundaries =
                align && mode === RuntimeCodeExecutionMode.Interactive && !bypassCheck
                    ? await Promise.race([
                          this._getInputBoundaryFragments(code, tokenSource.token),
                          cancelled,
                      ])
                    : undefined;
            if (
                this._session !== session ||
                this._isDisposed ||
                tokenSource.token.isCancellationRequested ||
                (ownSubmission && generation !== this._submissionGeneration)
            ) {
                return;
            }
            const status =
                bypassCheck || boundaries
                    ? boundaries?.incomplete
                        ? RuntimeCodeFragmentStatus.Incomplete
                        : RuntimeCodeFragmentStatus.Complete
                    : align
                      ? await this._checkCodeFragmentCompleteness(code, cancelled, session)
                      : await session.isCodeFragmentComplete(code);
            if (
                this._session !== session ||
                this._isDisposed ||
                tokenSource.token.isCancellationRequested ||
                (ownSubmission && generation !== this._submissionGeneration) ||
                status === undefined
            ) {
                return;
            }
            const complete = status === RuntimeCodeFragmentStatus.Complete;
            if (!complete) {
                // Background checks must never replace an interactive draft.
                if (mode === RuntimeCodeExecutionMode.Interactive) {
                    this.setPendingCode(code, executionId, expectedDraft);
                }
                return;
            }
            if (mergedPendingCode) {
                this.setPendingCode(undefined, undefined, expectedDraft);
            }
            if (boundaries && !boundaries.invalid && boundaries.fragments.length > 0) {
                const [first, ...rest] = boundaries.fragments;
                // Queue the remainder before dispatch: a synchronous Idle event must not reorder it.
                for (const fragment of rest) {
                    this.addPendingInput(
                        fragment.code,
                        this._attributeFragment(attribution, fragment),
                        undefined,
                        mode,
                        errorBehavior,
                        executionMetadata,
                        true,
                    );
                }
                this.doExecuteCode(
                    first.code,
                    this._attributeFragment(attribution, first),
                    mode,
                    errorBehavior,
                    executionId,
                    executionMetadata,
                    submittingItem,
                );
            } else {
                this.doExecuteCode(
                    code,
                    attribution,
                    mode,
                    errorBehavior,
                    executionId,
                    executionMetadata,
                    submittingItem,
                );
            }
        } finally {
            if (submittingItem && this._runtimeItemSubmittingInput === submittingItem) {
                this._runtimeItemSubmittingInput = undefined;
                const index = this._runtimeItems.indexOf(submittingItem);
                if (index >= 0) {
                    this._runtimeItems.splice(index, 1);
                    this._emitRuntimeItemsRestoreRequired();
                }
            }
            if (this._cancelActiveSubmission === cancelCheck) {
                this._cancelActiveSubmission = undefined;
            }
            tokenSource.dispose();
            if (ownSubmission) {
                this._enqueueCheckInProgress = false;
            }
            this._drainPendingInputIfIdle();
        }
    }

    /**
     * Executes code immediately.
     */
    executeCode(
        code: string,
        attribution: IConsoleCodeAttribution,
        mode: RuntimeCodeExecutionMode = RuntimeCodeExecutionMode.Interactive,
        errorBehavior: RuntimeErrorBehavior = RuntimeErrorBehavior.Continue,
        executionId?: string,
        executionMetadata?: Record<string, unknown>,
    ): void {
        if (
            this._alignConsoleSubmission &&
            (this.codeSubmissionInProgress ||
                this._pendingBusyId ||
                this._enqueueCheckInProgress ||
                this._runtimeItemPendingInput ||
                this._pendingInputState === 'Processing' ||
                (this._session &&
                    this._session.state !== RuntimeState.Ready &&
                    this._session.state !== RuntimeState.Idle))
        ) {
            this.addPendingInput(
                code.replace(/\r\n?/g, '\n'),
                attribution,
                executionId,
                mode,
                errorBehavior,
                executionMetadata,
                true,
            );
            return;
        }
        // Browser submissions have already cleared their own model. Preserve
        // any type-ahead that arrived before this request reached the Host.
        this.clearPendingCodeState();
        this.doExecuteCode(code, attribution, mode, errorBehavior, executionId, executionMetadata);
    }

    async submitCode(
        code: string,
        attribution: IConsoleCodeAttribution,
        checkCompleteness: boolean = true,
    ): Promise<import('./interfaces/consoleService').ConsoleSubmissionResult> {
        if (this._alignConsoleSubmission) {
            code = code.replace(/\r\n?/g, '\n');
            if (
                this.codeSubmissionInProgress ||
                this._pendingBusyId ||
                this._enqueueCheckInProgress ||
                this._runtimeItemPendingInput ||
                this._pendingInputState === 'Processing' ||
                (this._session &&
                    this._session.state !== RuntimeState.Ready &&
                    this._session.state !== RuntimeState.Idle)
            ) {
                this.addPendingInput(
                    code,
                    attribution,
                    undefined,
                    RuntimeCodeExecutionMode.Interactive,
                    RuntimeErrorBehavior.Continue,
                    undefined,
                    !checkCompleteness,
                );
                this.clearPendingCodeState();
                return 'executed';
            }
        } else {
            this.cancelCodeSubmission();
        }
        if (!this._session || this._isDisposed) {
            return 'failed';
        }

        const session = this._session;
        const generation = ++this._submissionGeneration;
        const tokenSource = new vscode.CancellationTokenSource();
        this._submissionTokenSource = tokenSource;
        this._submissionAtSupervisor = false;
        const submittingItem = new RuntimeItemPendingInput(
            this.generateId(),
            new Date(),
            this._inputPrompt,
            attribution,
            undefined,
            code,
            RuntimeCodeExecutionMode.Interactive,
            true,
        );
        this._runtimeItemSubmittingInput = submittingItem;
        this.addRuntimeItem(submittingItem);

        let cancelSubmission!: (interruptRuntime?: boolean) => void;
        let checkingAtSupervisor = false;
        const cancelled = new Promise<undefined>((resolve) => {
            cancelSubmission = (interruptRuntime = true) => {
                const shouldInterrupt =
                    interruptRuntime &&
                    checkingAtSupervisor &&
                    !tokenSource.token.isCancellationRequested;
                tokenSource.cancel();
                if (shouldInterrupt) {
                    void session
                        .interrupt()
                        .catch((error) => this._outputChannel.warn(getErrorMessage(error)));
                }
                resolve(undefined);
            };
        });
        this._cancelActiveSubmission = cancelSubmission;

        const removeSubmittingItem = () => {
            if (this._runtimeItemSubmittingInput !== submittingItem) {
                return;
            }
            this._runtimeItemSubmittingInput = undefined;
            const index = this._runtimeItems.indexOf(submittingItem);
            if (index >= 0) {
                this._runtimeItems.splice(index, 1);
                this._emitRuntimeItemsRestoreRequired();
            }
        };

        try {
            if (this._alignConsoleSubmission && checkCompleteness) {
                const boundaries = await Promise.race([
                    this._getInputBoundaryFragments(code, tokenSource.token),
                    cancelled,
                ]);
                if (
                    tokenSource.token.isCancellationRequested ||
                    this._session !== session ||
                    this._isDisposed
                ) {
                    removeSubmittingItem();
                    return 'cancelled';
                }
                if (boundaries?.incomplete) {
                    removeSubmittingItem();
                    return 'incomplete';
                }
                if (boundaries && !boundaries.invalid && boundaries.fragments.length > 0) {
                    const [first, ...rest] = boundaries.fragments;
                    for (const fragment of rest) {
                        this.addPendingInput(
                            fragment.code,
                            this._attributeFragment(attribution, fragment),
                            undefined,
                            RuntimeCodeExecutionMode.Interactive,
                            RuntimeErrorBehavior.Continue,
                            undefined,
                            true,
                        );
                    }
                    this.doExecuteCode(
                        first.code,
                        this._attributeFragment(attribution, first),
                        RuntimeCodeExecutionMode.Interactive,
                        RuntimeErrorBehavior.Continue,
                        undefined,
                        undefined,
                        submittingItem,
                    );
                    this.clearPendingCodeState();
                    return 'executed';
                }
                if (!boundaries) {
                    const executionId = this.generateExecutionId(code);
                    const executionAttribution = this._normalizeSubmittedAttribution(
                        code,
                        attribution,
                    );
                    this._pendingBusyExecutionId = executionId;
                    checkingAtSupervisor = true;
                    this._submissionAtSupervisor = true;
                    try {
                        const accepted = await Promise.race([
                            Promise.resolve(
                                session.execute(
                                    code,
                                    executionId,
                                    RuntimeCodeExecutionMode.Unprocessed,
                                    RuntimeErrorBehavior.Continue,
                                    executionAttribution,
                                ),
                            ).then(() => true),
                            cancelled,
                        ]);
                        if (
                            !accepted ||
                            generation !== this._submissionGeneration ||
                            this._session !== session ||
                            this._isDisposed
                        ) {
                            if (this._pendingBusyExecutionId === executionId) {
                                this._pendingBusyExecutionId = undefined;
                            }
                            removeSubmittingItem();
                            return 'cancelled';
                        }
                        this.doExecuteCode(
                            code,
                            executionAttribution,
                            RuntimeCodeExecutionMode.Interactive,
                            RuntimeErrorBehavior.Continue,
                            executionId,
                            undefined,
                            submittingItem,
                            true,
                        );
                        this.clearPendingCodeState();
                        return 'executed';
                    } catch (error) {
                        if (this._pendingBusyExecutionId === executionId) {
                            this._pendingBusyExecutionId = undefined;
                        }
                        if (error instanceof Error && error.name === 'CodeIncompleteError') {
                            removeSubmittingItem();
                            return 'incomplete';
                        }
                        if (error instanceof Error && error.name === 'ExecutionCancelledError') {
                            removeSubmittingItem();
                            return 'cancelled';
                        }
                        throw error;
                    } finally {
                        checkingAtSupervisor = false;
                        if (this._submissionTokenSource === tokenSource) {
                            this._submissionAtSupervisor = false;
                        }
                    }
                }
            }
            const status =
                checkCompleteness && !this._alignConsoleSubmission
                    ? await this._checkCodeFragmentCompleteness(code, cancelled, session)
                    : RuntimeCodeFragmentStatus.Complete;

            if (
                generation !== this._submissionGeneration ||
                status === undefined ||
                this._session !== session ||
                this._isDisposed
            ) {
                removeSubmittingItem();
                return 'cancelled';
            }
            if (status === RuntimeCodeFragmentStatus.Incomplete) {
                removeSubmittingItem();
                return 'incomplete';
            }

            this.doExecuteCode(
                code,
                attribution,
                RuntimeCodeExecutionMode.Interactive,
                RuntimeErrorBehavior.Continue,
                undefined,
                undefined,
                submittingItem,
            );
            // The webview clears its editor before sending submitCode so type-ahead
            // can land in a fresh model while completeness is checked. Once the
            // execution is accepted, reconcile the host-side pending-code mirror
            // without notifying the webview: emitting an empty setPendingCode here
            // would erase that type-ahead, while retaining the mirror would prepend
            // the submitted fragment to every later editor execution.
            this.clearPendingCodeState();
            return 'executed';
        } catch (error) {
            this._outputChannel.error(
                `[ConsoleInstance] Code submission failed: ${getErrorMessage(error)}`,
            );
            removeSubmittingItem();
            return 'failed';
        } finally {
            if (generation === this._submissionGeneration) {
                this._cancelActiveSubmission = undefined;
            }
            if (this._submissionTokenSource === tokenSource) {
                this._submissionTokenSource = undefined;
            }
            tokenSource.dispose();
            this._drainPendingInputIfIdle();
        }
    }

    private async _checkCodeFragmentCompleteness(
        code: string,
        cancelled: Promise<undefined>,
        session: RuntimeSession,
    ): Promise<RuntimeCodeFragmentStatus | undefined> {
        // Slow checks remain pending until the runtime responds or the user
        // cancels. A host timeout is not evidence that the code is incomplete.
        return Promise.race([session.isCodeFragmentComplete(code), cancelled]);
    }

    cancelCompletenessCheck(): void {
        // Busy/input messages can arrive before execute() reports acceptance,
        // so the pending-busy ID alone cannot identify a cancellable check.
        if (
            this._cancelActiveSubmission &&
            !this._pendingBusyExecutionId &&
            !this._submissionAtSupervisor
        ) {
            this._cancelActiveSubmission(false);
        }
    }

    cancelCodeSubmission(interruptRuntime = true): void {
        const cancelActiveSubmission = this._cancelActiveSubmission;
        const pendingExecutionId = this._pendingBusyIsInteractive
            ? this._pendingBusyExecutionId
            : undefined;
        if (!cancelActiveSubmission && !this._runtimeItemSubmittingInput && !pendingExecutionId) {
            return;
        }
        this._submissionGeneration += 1;
        // An active submission owns its supervisor-side cancellation. After
        // acceptance, interrupt here while waiting for the execution's busy event.
        cancelActiveSubmission?.(interruptRuntime);
        if (pendingExecutionId) {
            this._pendingBusyExecutionId = undefined;
            if (interruptRuntime && !cancelActiveSubmission) {
                void this._session
                    ?.interrupt()
                    .catch((error) => this._outputChannel.warn(getErrorMessage(error)));
            }
        }
        this._cancelActiveSubmission = undefined;
        this._submissionAtSupervisor = false;
        const submittingItem = this._runtimeItemSubmittingInput;
        this._runtimeItemSubmittingInput = undefined;
        if (submittingItem) {
            const index = this._runtimeItems.indexOf(submittingItem);
            if (index >= 0) {
                this._runtimeItems.splice(index, 1);
                this._emitRuntimeItemsRestoreRequired();
            }
        }
        queueMicrotask(() => this._drainPendingInputIfIdle());
    }

    private _drainPendingInputIfIdle(): void {
        if (
            !this._alignConsoleSubmission ||
            this._isDisposed ||
            !this._session ||
            this.codeSubmissionInProgress ||
            this._pendingBusyId ||
            this._enqueueCheckInProgress ||
            (this._session.state !== RuntimeState.Ready &&
                this._session.state !== RuntimeState.Idle)
        ) {
            return;
        }
        void this.processPendingInput().catch((error) => {
            this._outputChannel.error(
                `[ConsoleInstance] Pending input failed: ${getErrorMessage(error)}`,
            );
        });
    }

    private async _getInputBoundaryFragments(
        code: string,
        token: vscode.CancellationToken,
    ): Promise<IInputBoundaryFragments | undefined> {
        const provider = this._session?.lsp.inputBoundaryProvider;
        if (!provider || !this._session || this._isDisposed || token.isCancellationRequested) {
            return undefined;
        }
        const uri = vscode.Uri.from({
            scheme: this._inputBoundaryDocumentScheme,
            path: `/input/${randomUUID()}`,
        });
        try {
            // Content-provider documents are read-only and clean. An untitled
            // document with initial content becomes dirty and the Workbench
            // automatically opens an editor for it, even without showTextDocument.
            if (!this._inputBoundaryDocumentRegistration) {
                this._inputBoundaryDocumentRegistration =
                    vscode.workspace.registerTextDocumentContentProvider(
                        this._inputBoundaryDocumentScheme,
                        {
                            provideTextDocumentContent: (documentUri) => {
                                const content = this._inputBoundaryDocuments.get(
                                    documentUri.toString(),
                                );
                                if (content === undefined) {
                                    throw new Error(
                                        'Console input boundary document is no longer available.',
                                    );
                                }
                                return content;
                            },
                        },
                    );
            }
            this._inputBoundaryDocuments.set(uri.toString(), code);
            let document = await vscode.workspace.openTextDocument(uri);
            if (this._isDisposed || token.isCancellationRequested) {
                return undefined;
            }
            if (document.languageId !== this._runtimeMetadata.languageId) {
                document = await vscode.languages.setTextDocumentLanguage(
                    document,
                    this._runtimeMetadata.languageId,
                );
            }
            if (this._isDisposed || token.isCancellationRequested) {
                return undefined;
            }
            const range = new vscode.Range(
                0,
                0,
                document.lineCount - 1,
                document.lineAt(document.lineCount - 1).text.length,
            );
            const boundaries = await provider.provideInputBoundaries(document, range, token);
            return boundaries ? codeFragmentsFromBoundaries(code, boundaries) : undefined;
        } catch (error) {
            if (!token.isCancellationRequested) {
                this._outputChannel.debug(
                    `[ConsoleInstance] Input boundary provider failed: ${getErrorMessage(error)}`,
                );
            }
            return undefined;
        } finally {
            this._inputBoundaryDocuments.delete(uri.toString());
        }
    }

    private _attributeFragment(
        attribution: IConsoleCodeAttribution,
        fragment: IInputBoundaryFragment,
    ): IConsoleCodeAttribution {
        const location = attribution.codeLocation;
        const lastLine = fragment.code.split('\n').at(-1) ?? '';
        return {
            ...attribution,
            lineNumber:
                attribution.lineNumber === undefined
                    ? undefined
                    : attribution.lineNumber + fragment.startLine,
            codeLocation: location
                ? {
                      uri: location.uri,
                      range: {
                          start: {
                              line: location.range.start.line + fragment.startLine,
                              character:
                                  fragment.startLine === 0 ? location.range.start.character : 0,
                          },
                          end: {
                              line: location.range.start.line + fragment.endLine - 1,
                              character:
                                  Buffer.byteLength(lastLine, 'utf8') +
                                  (fragment.endLine === 1 ? location.range.start.character : 0),
                          },
                      },
                  }
                : undefined,
            metadata: { ...attribution.metadata, completenessVerified: true },
        };
    }

    /**
     * Internal method to actually execute code.
     */
    private doExecuteCode(
        code: string,
        attribution: IConsoleCodeAttribution,
        mode: RuntimeCodeExecutionMode = RuntimeCodeExecutionMode.Interactive,
        errorBehavior: RuntimeErrorBehavior = RuntimeErrorBehavior.Continue,
        executionId?: string,
        executionMetadata?: Record<string, unknown>,
        replaceRuntimeItem?: RuntimeItem,
        executionAccepted = false,
    ): void {
        if (!this._session) {
            this._outputChannel.warn('[ConsoleInstance] Cannot execute code: no session attached');
            return;
        }

        const execId = executionId || this.generateExecutionId(code);
        const executionAttribution = this._normalizeSubmittedAttribution(code, attribution);

        const existingActivity = this._runtimeItemActivities.get(execId);
        let replacementActivity = replaceRuntimeItem ? existingActivity : undefined;
        const hasInput = existingActivity?.activityItems.some(
            (item) => item instanceof ActivityItemInput,
        );
        if (mode !== RuntimeCodeExecutionMode.Silent && !hasInput) {
            const inputPrompt = this._inputPrompt;
            const continuationPrompt = this._continuationPrompt;
            const inputItem = new ActivityItemInput(
                this.generateId(),
                execId,
                new Date(),
                ActivityItemInputState.Provisional,
                inputPrompt,
                continuationPrompt,
                code,
            );
            if (replaceRuntimeItem) {
                if (replacementActivity) {
                    replacementActivity.addActivityItem(inputItem);
                } else {
                    replacementActivity = new RuntimeItemActivity(execId, inputItem);
                }
            } else {
                this.addOrUpdateRuntimeItemActivity(execId, inputItem);
            }
        }

        if (replacementActivity && replaceRuntimeItem) {
            // Unprocessed execution can echo input/output before acceptance
            // resolves. Reuse that activity, preserving its output and state.
            const existingIndex = this._runtimeItems.indexOf(replacementActivity);
            if (existingIndex >= 0) {
                this._runtimeItems.splice(existingIndex, 1);
            }
            const replacementIndex = this._runtimeItems.indexOf(replaceRuntimeItem);
            this._runtimeItemActivities.set(execId, replacementActivity);
            if (this._runtimeItemSubmittingInput === replaceRuntimeItem) {
                this._runtimeItemSubmittingInput = undefined;
            }
            if (replacementIndex >= 0) {
                this._runtimeItems.splice(replacementIndex, 1, replacementActivity);
            } else {
                this._runtimeItems.push(replacementActivity);
            }
            this.optimizeScrollback();
            if (existingIndex >= 0) {
                // Moving an existing activity also removes its previous slot.
                this._emitRuntimeItemsRestoreRequired();
            } else if (replacementIndex >= 0) {
                this._emitReplaceRuntimeItem(replaceRuntimeItem.id, replacementActivity);
            } else {
                this._emitAppendRuntimeItem(replacementActivity);
            }
        }

        if (this._alignConsoleSubmission && !executionAccepted) {
            this._trackPendingDispatch(execId, mode);
        }
        const rejected = (error: unknown) => {
            if (this._pendingBusyExecutionId === execId) {
                this._pendingBusyExecutionId = undefined;
            }
            this._outputChannel.error(
                `[ConsoleInstance] Execution was not accepted: ${getErrorMessage(error)}`,
            );
            this._drainPendingInputIfIdle();
        };
        if (!executionAccepted) {
            try {
                Promise.resolve(
                    this._session.execute(
                        code,
                        execId,
                        mode,
                        errorBehavior,
                        executionAttribution,
                        executionMetadata,
                    ),
                ).catch(rejected);
            } catch (error) {
                rejected(error);
                throw error;
            }
        }
        this._executionHistoryService?.recordExecutionInput(
            this.sessionId,
            execId,
            this._inputPrompt,
            code,
        );

        if (mode !== RuntimeCodeExecutionMode.Silent) {
            this.addToInputHistory(code, execId);
        }

        this._onDidExecuteCodeEmitter.fire({
            executionId: execId,
            sessionId: this.sessionId,
            code,
            mode,
            attribution: executionAttribution,
            errorBehavior,
            languageId: this._runtimeMetadata.languageId,
            runtimeName: this._runtimeMetadata.runtimeName,
        });
    }

    private setPendingCode(
        pendingCode?: string,
        executionId?: string,
        expectedDraft?: ConsoleInputDraft,
    ): void {
        if (pendingCode && executionId) {
            this._pendingCode = pendingCode;
            this._pendingExecutionIds.set(pendingCode, executionId);
        } else if (pendingCode) {
            this._pendingCode = pendingCode;
        } else {
            this.clearPendingCodeState();
        }

        this._onDidSetPendingCodeEmitter.fire(pendingCode);
        this._onDidRequestInputEditEmitter.fire({ code: pendingCode, expectedDraft });
    }

    private clearPendingCodeState(): void {
        this._pendingCode = undefined;
        this._pendingExecutionIds.clear();
    }

    private _getInteractivePendingCode(): string | undefined {
        const interactiveCode = this._pendingCodeQueue
            .filter((item) => item.mode === RuntimeCodeExecutionMode.Interactive)
            .map((item) => item.code.trimEnd())
            .join('\n');

        return interactiveCode || undefined;
    }

    private _syncPendingInputRuntimeItem(): void {
        const existingPendingInput = this._runtimeItemPendingInput;
        if (existingPendingInput) {
            const index = this._runtimeItems.indexOf(existingPendingInput);
            if (index > -1) {
                this._runtimeItems.splice(index, 1);
            }
            this._runtimeItemPendingInput = undefined;
        }

        const interactiveCode = this._getInteractivePendingCode();
        if (interactiveCode) {
            this._runtimeItemPendingInput = new RuntimeItemPendingInput(
                this.generateId(),
                new Date(),
                this._inputPrompt,
                { source: 'console' },
                undefined,
                interactiveCode,
                RuntimeCodeExecutionMode.Interactive,
            );
            this._runtimeItems.push(this._runtimeItemPendingInput);
        }

        this._onDidChangePendingInputEmitter.fire({
            code: interactiveCode,
            inputPrompt: this._inputPrompt,
        });
        this._markPersistableStateChanged();
    }

    private addPendingInput(
        code: string,
        attribution: IConsoleCodeAttribution,
        executionId: string | undefined,
        mode: RuntimeCodeExecutionMode,
        errorBehavior: RuntimeErrorBehavior,
        executionMetadata?: Record<string, unknown>,
        completenessVerified = isCompletenessVerified(attribution),
    ): void {
        this._pendingCodeQueue.push({
            code,
            attribution,
            executionId,
            mode,
            errorBehavior,
            executionMetadata,
            completenessVerified,
        });

        this._syncPendingInputRuntimeItem();
    }

    private clearPendingInput(): void {
        const executionIds = this._pendingCodeQueue.flatMap((item) =>
            item.executionId ? [item.executionId] : [],
        );
        this._pendingCodeQueue = [];
        this._session?.cancelExecutions?.(executionIds);
        this._syncPendingInputRuntimeItem();

        if (this._pendingInputState === 'Processing') {
            this._pendingInputState = 'Interrupted';
        }
    }

    private async processPendingInput(): Promise<void> {
        // Attaching an idle session can trigger processing before there is input.
        // Leave the Console queue idle so an immediate submission is not stranded
        // behind an empty asynchronous processing pass.
        if (
            this._alignConsoleSubmission &&
            (this._pendingCodeQueue.length === 0 || !this._session)
        ) {
            return;
        }
        if (this._pendingInputState !== 'Idle') {
            return;
        }
        if (
            this._alignConsoleSubmission &&
            (this.codeSubmissionInProgress || this._pendingBusyId || this._enqueueCheckInProgress)
        ) {
            return;
        }

        this._pendingInputState = 'Processing';

        let processNext = false;
        try {
            processNext = await this.processPendingInputImpl();
        } finally {
            this._pendingInputState = 'Idle';
            if (processNext && this._pendingCodeQueue.length > 0) {
                this._drainPendingInputIfIdle();
            }
        }
    }

    private async processPendingInputImpl(): Promise<boolean> {
        if (this._pendingCodeQueue.length === 0 || !this._session) {
            return false;
        }

        const session = this._session;
        const pendingItem = this._pendingCodeQueue[0];
        const expectedDraft = this._inputDraft ? { ...this._inputDraft, code: '' } : undefined;
        const checked = await this._checkPendingCode(pendingItem, session);

        if (
            this._pendingInputState === 'Interrupted' ||
            this._isDisposed ||
            this._session !== session ||
            this._pendingCodeQueue[0] !== pendingItem
        ) {
            return false;
        }
        if (!checked) {
            this._pendingCodeQueue.shift();
            this._syncPendingInputRuntimeItem();
            return true;
        }
        const codeFragmentStatus = checked.status;
        if (codeFragmentStatus !== RuntimeCodeFragmentStatus.Complete) {
            this._pendingCodeQueue.shift();
            this._syncPendingInputRuntimeItem();
            if (pendingItem.mode === RuntimeCodeExecutionMode.Interactive) {
                this.setPendingCode(pendingItem.code, pendingItem.executionId, expectedDraft);
                return false;
            }
            return true;
        }

        // The code is complete, so execute it (Positron inline pattern).
        const id = pendingItem.executionId || this.generateExecutionId(pendingItem.code);

        // Create the provisional ActivityItemInput inline (not via doExecuteCode).
        // This ensures the activity block appears in-place after the pending input
        // is removed, rather than creating a new block at the end of the list.
        if (pendingItem.mode !== RuntimeCodeExecutionMode.Silent) {
            const runtimeItemActivity = new RuntimeItemActivity(
                id,
                new ActivityItemInput(
                    this.generateId(),
                    id,
                    new Date(),
                    ActivityItemInputState.Provisional,
                    this._inputPrompt,
                    this._continuationPrompt,
                    pendingItem.code,
                ),
            );
            this._runtimeItems.push(runtimeItemActivity);
            this._runtimeItemActivities.set(id, runtimeItemActivity);
            this._emitAppendRuntimeItem(runtimeItemActivity);
        }

        this._pendingCodeQueue.shift();
        this._syncPendingInputRuntimeItem();

        // Execute directly (Positron pattern - don't use doExecuteCode).
        // Do not clear pending code here: the webview input was already cleared
        // when the user submitted, and a second clear would wipe any new draft
        // typed while this queued item was waiting to run.
        const executionAttribution = this._normalizeSubmittedAttribution(
            pendingItem.code,
            pendingItem.attribution,
        );
        if (this._alignConsoleSubmission) {
            this._trackPendingDispatch(id, pendingItem.mode);
        }
        try {
            await session.execute(
                pendingItem.code,
                id,
                pendingItem.mode,
                pendingItem.errorBehavior,
                executionAttribution,
                pendingItem.executionMetadata,
            );
        } catch (error) {
            if (this._pendingBusyExecutionId === id) {
                this._pendingBusyExecutionId = undefined;
            }
            this._outputChannel.error(
                `[ConsoleInstance] Queued execution was not accepted: ${getErrorMessage(error)}`,
            );
            return true;
        }
        this._executionHistoryService?.recordExecutionInput(
            this.sessionId,
            id,
            this._inputPrompt,
            pendingItem.code,
        );

        if (pendingItem.mode !== RuntimeCodeExecutionMode.Silent) {
            this.addToInputHistory(pendingItem.code, id);
        }

        this._onDidExecuteCodeEmitter.fire({
            executionId: id,
            sessionId: this.sessionId,
            code: pendingItem.code,
            mode: pendingItem.mode as RuntimeCodeExecutionMode,
            attribution: executionAttribution,
            errorBehavior: pendingItem.errorBehavior as RuntimeErrorBehavior,
            languageId: this._runtimeMetadata.languageId,
            runtimeName: this._runtimeMetadata.runtimeName,
        });
        return (
            this._session === session &&
            this._pendingBusyExecutionId === undefined &&
            (session.state === RuntimeState.Ready || session.state === RuntimeState.Idle)
        );
    }

    private async _checkPendingCode(
        item: IPendingCodeFragment,
        session: RuntimeSession,
    ): Promise<{ status: RuntimeCodeFragmentStatus } | undefined> {
        if (item.completenessVerified || isCompletenessVerified(item.attribution)) {
            return { status: RuntimeCodeFragmentStatus.Complete };
        }
        if (!this._alignConsoleSubmission || item.mode !== RuntimeCodeExecutionMode.Interactive) {
            return { status: await session.isCodeFragmentComplete(item.code) };
        }
        const source = new vscode.CancellationTokenSource();
        let cancelCheck!: () => void;
        const cancelled = new Promise<undefined>((resolve) => {
            cancelCheck = () => {
                source.cancel();
                resolve(undefined);
            };
        });
        this._cancelActiveSubmission = cancelCheck;
        try {
            const status = await this._checkCodeFragmentCompleteness(item.code, cancelled, session);
            return status === undefined ? undefined : { status };
        } finally {
            if (this._cancelActiveSubmission === cancelCheck) {
                this._cancelActiveSubmission = undefined;
            }
            source.dispose();
        }
    }

    private _normalizeSubmittedAttribution(
        code: string,
        attribution: IConsoleCodeAttribution,
    ): IConsoleCodeAttribution {
        if (attribution.source !== 'console') {
            return attribution;
        }

        const lastPastedText = this._lastPastedText.trim();
        this._lastPastedText = '';

        if (lastPastedText && code.trim() === lastPastedText) {
            return {
                ...attribution,
                source: 'paste',
            };
        }

        return attribution;
    }

    replyToPrompt(value: string): void {
        if (this._session && this._activeActivityItemPrompt) {
            const id = this._activeActivityItemPrompt.id;
            this._activeActivityItemPrompt.state = ActivityItemPromptState.Answered;
            this._activeActivityItemPrompt.answer = !this._activeActivityItemPrompt.password
                ? value
                : '';
            this._clearActiveActivityItemPrompt();
            this._emitRuntimeItemsRestoreRequired();
            this._session.replyToPrompt(id, value);

            setTimeout(() => {
                this.focusInput();
            }, 0);
        }
    }

    // =========================================================================
    // Typed message handlers (1:1 Positron pattern)
    // Each handler receives a properly typed message — no `as any` casts.
    // =========================================================================

    handleStream(message: LanguageRuntimeStream): void {
        let text = message.text;
        if (this._runtimeMetadata.languageId === 'r') {
            const lastFormFeed = text.lastIndexOf('\f');
            if (lastFormFeed >= 0 && this.clearConsole(true)) {
                text = text.substring(lastFormFeed + 1);
                if (text.length === 0) {
                    return;
                }
            }
        }
        this.handleStreamOutput(message.parent_id, message.name, text);
    }

    handleError(message: LanguageRuntimeErrorMessage): void {
        const errorItem = this.handleErrorMessage(
            message.parent_id,
            message.name,
            message.message,
            message.traceback || [],
        );
        this._executionHistoryService?.markInputFailed(
            this.sessionId,
            this._runtimeMetadata.languageId,
            message.parent_id,
        );
        this._executionHistoryService?.recordExecutionError(
            this.sessionId,
            message.parent_id,
            {
                name: message.name,
                message: message.message,
                traceback: message.traceback || [],
            },
            message.when ? Date.parse(message.when) : Date.now(),
        );
        void this._addErrorFollowupSuggestions(errorItem);
    }

    handleOutput(message: LanguageRuntimeOutputWithKind): void {
        const activityItem = this.createActivityItemOutput(message);
        if (activityItem) {
            this.addOrUpdateRuntimeItemActivity(message.parent_id, activityItem);
        }
        const output = message.data['text/plain'];
        if (typeof output === 'string') {
            this._executionHistoryService?.recordExecutionOutput(
                this.sessionId,
                message.parent_id,
                output,
                message.when ? Date.parse(message.when) : Date.now(),
                false,
                message.output_id,
            );
        }
    }

    handleResult(message: LanguageRuntimeResultWithKind): void {
        const activityItem = this.createActivityItemOutput(message);
        if (activityItem) {
            this.addOrUpdateRuntimeItemActivity(message.parent_id, activityItem);
        }
        const output = message.data['text/plain'];
        if (typeof output === 'string') {
            this._executionHistoryService?.recordExecutionOutput(
                this.sessionId,
                message.parent_id,
                output,
                message.when ? Date.parse(message.when) : Date.now(),
                false,
                message.output_id,
            );
        }
    }

    handleUpdateOutput(message: LanguageRuntimeUpdateOutputWithKind): void {
        const activityItem = this.createActivityItemOutput(message);
        const outputId = message.output_id;
        const output = message.data['text/plain'];
        const historyUpdated = outputId
            ? (this._executionHistoryService?.updateExecutionOutput(
                  this.sessionId,
                  outputId,
                  typeof output === 'string' ? output : '',
              ) ?? false)
            : false;
        if (!activityItem) {
            if (!historyUpdated && typeof output === 'string') {
                this._executionHistoryService?.recordExecutionOutput(
                    this.sessionId,
                    message.parent_id,
                    output,
                    message.when ? Date.parse(message.when) : Date.now(),
                    false,
                    outputId,
                );
            }
            return;
        }
        let replaced = false;
        if (outputId) {
            for (const [parentId, activity] of this._runtimeItemActivities) {
                const replacement = this.createActivityItemOutput(message, parentId);
                if (
                    replacement &&
                    activity.replaceOutputItemByOutputId(outputId, (existingId) =>
                        this.createActivityItemOutput({ ...message, id: existingId }, parentId),
                    )
                ) {
                    this._emitReplaceActivityOutput(parentId, outputId, replacement);
                    replaced = true;
                }
            }
        }
        if (!replaced && !historyUpdated) {
            this.addOrUpdateRuntimeItemActivity(message.parent_id, activityItem);
            if (typeof output === 'string' || outputId) {
                this._executionHistoryService?.recordExecutionOutput(
                    this.sessionId,
                    message.parent_id,
                    typeof output === 'string' ? output : '',
                    message.when ? Date.parse(message.when) : Date.now(),
                    false,
                    outputId,
                );
            }
        }
    }

    handleExecutionRequested(message: LanguageRuntimeExecutionRequested): void {
        // A replay or local execution echo must not create a second activity.
        if (
            this._runtimeItemActivities
                .get(message.parent_id)
                ?.activityItems.some((item) => item instanceof ActivityItemInput)
        ) {
            return;
        }
        this._externalExecutionIds.add(message.parent_id);
        const metadata = message.attribution.metadata;
        const readString = (value: unknown) => (typeof value === 'string' ? value : undefined);
        this.addOrUpdateRuntimeItemActivity(
            message.parent_id,
            new ActivityItemInput(
                message.id,
                message.parent_id,
                new Date(message.when),
                ActivityItemInputState.Provisional,
                this._inputPrompt,
                this._continuationPrompt,
                message.code,
                {
                    source: message.attribution.source,
                    agentName: readString(metadata?.agentName),
                    agentVersion: readString(metadata?.agentVersion),
                    workspaceId: readString(metadata?.workspaceId),
                    tool: readString(metadata?.tool),
                },
            ),
        );
        this._executionHistoryService?.recordExecutionInput(
            this.sessionId,
            message.parent_id,
            this._inputPrompt,
            message.code,
            Date.parse(message.when),
        );
        this._onDidExecuteCodeEmitter.fire({
            executionId: message.parent_id,
            sessionId: this.sessionId,
            code: message.code,
            mode: RuntimeCodeExecutionMode.Interactive,
            attribution: message.attribution,
            errorBehavior: RuntimeErrorBehavior.Continue,
            languageId: this._runtimeMetadata.languageId,
            runtimeName: this._runtimeMetadata.runtimeName,
        });
    }

    handleInput(message: LanguageRuntimeInput): void {
        const inputPrompt = this._inputPrompt;
        const continuationPrompt = this._continuationPrompt;
        const previous = this._runtimeItemActivities
            .get(message.parent_id)
            ?.activityItems.find((item) => item instanceof ActivityItemInput) as
            ActivityItemInput | undefined;
        const inputItem = new ActivityItemInput(
            message.id || this.generateId(),
            message.parent_id,
            message.when ? new Date(message.when) : new Date(),
            ActivityItemInputState.Executing,
            inputPrompt,
            continuationPrompt,
            message.code,
            previous?.attribution,
        );
        this.addOrUpdateRuntimeItemActivity(message.parent_id, inputItem);
        this._executionHistoryService?.recordExecutionInput(
            this.sessionId,
            message.parent_id,
            inputPrompt,
            message.code,
            message.when ? Date.parse(message.when) : Date.now(),
        );

        // Update input history for runtime-driven executions
        this.addToInputHistory(message.code, message.parent_id);

        // If this was direct injection, fire execute event for history (Positron pattern)
        if (
            typeof message.parent_id === 'string' &&
            message.parent_id.startsWith('direct-injection-')
        ) {
            this._onDidExecuteCodeEmitter.fire({
                executionId: message.parent_id,
                sessionId: this.sessionId,
                code: message.code,
                mode: RuntimeCodeExecutionMode.Interactive,
                attribution: { source: 'direct-injection' },
                errorBehavior: RuntimeErrorBehavior.Continue,
                languageId: this._runtimeMetadata.languageId,
                runtimeName: this._runtimeMetadata.runtimeName,
            });
        }
    }

    handlePrompt(message: LanguageRuntimePrompt): void {
        const activityItemPrompt = new ActivityItemPrompt(
            message.id || this.generateId(),
            message.parent_id,
            message.when ? new Date(message.when) : new Date(),
            message.prompt,
            message.password,
        );
        this._setActiveActivityItemPrompt(activityItemPrompt);
        this.addOrUpdateRuntimeItemActivity(message.parent_id, activityItemPrompt);
    }

    handleClearOutput(message: LanguageRuntimeClearOutput): void {
        // Jupyter clear_output clears the output area of the current cell,
        // NOT the entire console. Console clearing comes from UI ClearConsole event.
        const activity = this._runtimeItemActivities.get(message.parent_id);
        if (activity) {
            activity.clearOutputItems();
            this.optimizeScrollback();
            this._emitRuntimeItemsChange({
                kind: 'clearActivityOutput',
                parentId: message.parent_id,
            });
        }
        this._executionHistoryService?.clearExecutionOutput(this.sessionId, message.parent_id);
    }

    handleState(message: LanguageRuntimeState): void {
        const CONSOLE_EXEC_PREFIX = 'fragment-';
        if (message.state === ('busy' as RuntimeOnlineState)) {
            // Positron 1:1: Only update console state for our own executions
            // or tracked external ones (Positron pattern)
            if (
                message.parent_id.startsWith(CONSOLE_EXEC_PREFIX) ||
                this._externalExecutionIds.has(message.parent_id) ||
                this._state === PositronConsoleState.Offline ||
                this._state === PositronConsoleState.Starting
            ) {
                this.setState(PositronConsoleState.Busy);
            }
            this.markInputBusyState(message.parent_id, true);
        } else if (message.state === ('idle' as RuntimeOnlineState)) {
            if (
                message.parent_id.startsWith(CONSOLE_EXEC_PREFIX) ||
                this._externalExecutionIds.has(message.parent_id) ||
                this._state === PositronConsoleState.Offline
            ) {
                this.setState(PositronConsoleState.Ready);
            }
            this.markExecutionCompleted(message.parent_id);
            this._executionHistoryService?.completeExecution(this.sessionId, message.parent_id);
        }
    }

    handlePromptStateChange(data: Partial<PromptStateEvent>): void {
        let changed = false;

        const inputPrompt = normalizePromptValue(data.input_prompt);
        if (inputPrompt && inputPrompt !== this._inputPrompt) {
            this._inputPrompt = inputPrompt;
            changed = true;
        }

        const continuationPrompt = normalizePromptValue(data.continuation_prompt);
        if (continuationPrompt && continuationPrompt !== this._continuationPrompt) {
            this._continuationPrompt = continuationPrompt;
            changed = true;
        }

        if (changed) {
            this._markPersistableStateChanged();
            this._onDidChangePromptEmitter.fire();
        }
    }

    handleWorkingDirectoryChange(data: Partial<WorkingDirectoryEvent>): void {
        if (typeof data.directory !== 'string' || data.directory === this._workingDirectory) {
            return;
        }

        this._workingDirectory = data.directory;
        this._markPersistableStateChanged();
        this._onDidChangeWorkingDirectoryEmitter.fire(this._workingDirectory);
    }

    attachRuntimeSession(session: RuntimeSession | undefined, mode: SessionAttachMode): void {
        this._outputChannel.debug(
            `[ConsoleInstance] Attaching session: ${session?.sessionId}, mode: ${mode}`,
        );

        // onWillStartSession can also be emitted by the Exited -> Starting
        // transition. Both notifications describe the same pending operation.
        if (
            session === this._session &&
            this._runtimeAttached &&
            this.hasStartingItem() &&
            (mode === SessionAttachMode.Starting || mode === SessionAttachMode.Restarting)
        ) {
            return;
        }

        // Detach from old session
        if (this._session) {
            this.detachRuntimeSession();
        }

        this._session = session;
        this._runtimeAttached = true;
        this._runtimeLifecycleBusy = false;
        this._startupFailureHandled = false;
        this._clearStartupFailureFallback();

        if (session) {
            const inputPrompt = normalizePromptValue(session.dynState.inputPrompt);
            const continuationPrompt = normalizePromptValue(session.dynState.continuationPrompt);
            const workingDirectory = session.workingDirectory;
            let promptChanged = false;

            if (inputPrompt && inputPrompt !== this._inputPrompt) {
                this._inputPrompt = inputPrompt;
                promptChanged = true;
            }

            if (continuationPrompt && continuationPrompt !== this._continuationPrompt) {
                this._continuationPrompt = continuationPrompt;
                promptChanged = true;
            }

            if (promptChanged) {
                this._markPersistableStateChanged();
                this._onDidChangePromptEmitter.fire();
            }

            if (workingDirectory !== this._workingDirectory) {
                this._workingDirectory = workingDirectory;
                this._markPersistableStateChanged();
                this._onDidChangeWorkingDirectoryEmitter.fire(this._workingDirectory);
            }

            // Emit start runtime items (Positron pattern: show "Starting..." first)
            if (mode !== SessionAttachMode.Reconnecting) {
                this.emitStartRuntimeItems(mode);
            }
            this.subscribeToSessionEvents(session);

            // Seed the console state from the currently attached runtime when the
            // runtime already has meaningful state. Without this, reconnect/
            // attach flows can lag behind runtime truth until the next event.
            const pendingStart =
                mode === SessionAttachMode.Starting || mode === SessionAttachMode.Restarting;
            if (
                session.state !== RuntimeState.Uninitialized &&
                !(pendingStart && session.state === RuntimeState.Exited)
            ) {
                this.handleRuntimeStateChange(session.state);
            }
        } else {
            this._runtimeAttached = false;
            this.setState(PositronConsoleState.Disconnected);
        }

        this._onDidAttachSessionEmitter.fire(session);
    }

    showRestoreFailure(error: Error): void {
        if (this._trace) {
            this.addRuntimeItemTrace(`Restore failure: ${error.toString()}`);
        }

        this._startupFailureHandled = true;
        this._clearStartupFailureFallback();
        this.clearStartingItem();
        this.addRuntimeItem(
            new RuntimeItemStartupFailure(this.generateId(), new Date(), error.toString(), ''),
        );

        if (
            (this._session?.state === RuntimeState.Exited ||
                this._session?.state === RuntimeState.Uninitialized) &&
            this._runtimeAttached
        ) {
            this.detachRuntimeSession();
        }

        // A reconnect failure leaves the transcript usable but the runtime is
        // unavailable. Keep the console explicitly offline so the UI can
        // offer retry/export/clear instead of presenting a terminal exit.
        this.setState(PositronConsoleState.Offline);
    }

    get attachedRuntimeSession(): RuntimeSession | undefined {
        return this._session;
    }

    //#region Input History Methods (1:1 Positron)
    /**
     * Navigate up in input history.
     * @param currentInput The current text in the input
     * @param usePrefixMatch If true, only match history items starting with currentInput
     * @returns The history item, or undefined if at end of history
     */
    navigateInputHistoryUp(currentInput: string, usePrefixMatch?: boolean): string | undefined {
        if (this._inputHistory.length === 0) {
            return undefined;
        }

        // Save current input when starting navigation
        if (this._inputHistoryIndex === -1) {
            this._savedCurrentInput = currentInput;
        }

        // Find next matching item in history
        for (let i = this._inputHistoryIndex + 1; i < this._inputHistory.length; i++) {
            const item = this._inputHistory[i];
            if (!usePrefixMatch || item.startsWith(currentInput)) {
                this._inputHistoryIndex = i;
                this._onDidNavigateInputHistoryUpEmitter.fire({
                    currentInput,
                    usePrefixMatch: usePrefixMatch ?? false,
                });
                return item;
            }
        }

        return undefined;
    }

    /**
     * Navigate down in input history.
     * @param currentInput The current text in the input
     * @param usePrefixMatch If true, only match history items starting with savedCurrentInput
     * @returns The history item or the saved current input, or undefined if already at current
     */
    navigateInputHistoryDown(currentInput: string, usePrefixMatch?: boolean): string | undefined {
        if (this._inputHistoryIndex <= 0) {
            // Back to current input
            if (this._inputHistoryIndex === 0) {
                this._inputHistoryIndex = -1;
                this._onDidNavigateInputHistoryDownEmitter.fire({
                    currentInput,
                    usePrefixMatch: usePrefixMatch ?? false,
                });
                return this._savedCurrentInput;
            }
            return undefined;
        }

        // Find previous matching item in history
        for (let i = this._inputHistoryIndex - 1; i >= 0; i--) {
            const item = this._inputHistory[i];
            if (!usePrefixMatch || item.startsWith(this._savedCurrentInput)) {
                this._inputHistoryIndex = i;
                this._onDidNavigateInputHistoryDownEmitter.fire({
                    currentInput,
                    usePrefixMatch: usePrefixMatch ?? false,
                });
                return item;
            }
        }

        // No match found, return to current input
        this._inputHistoryIndex = -1;
        return this._savedCurrentInput;
    }

    /**
     * Clear input history.
     */
    clearInputHistory(): void {
        this._inputHistory = [];
        this._inputHistoryIndex = -1;
        this._savedCurrentInput = '';
        this._executionHistoryService?.clearSessionInputEntries(this.sessionId);
        this._markPersistableStateChanged();
        this._onDidClearInputHistoryEmitter.fire();
        this._outputChannel.debug('[ConsoleInstance] Input history cleared');
    }

    /**
     * Add entry to input history.
     * @param code The code to add to history
     */
    addToInputHistory(code: string, executionId?: string): void {
        if (!code.trim()) return;
        const duplicate = this._inputHistory[0] === code;
        if (duplicate && (!executionId || executionId === this._lastInputExecutionId)) return;
        this._lastInputExecutionId = executionId;
        this._executionHistoryService?.recordInput(
            this.sessionId,
            this._runtimeMetadata.languageId,
            code,
            Date.now(),
            vscode.debug.activeDebugSession ? 'active' : undefined,
            executionId,
        );
        if (duplicate) return;
        this._inputHistory.unshift(code);

        // Limit history size (Positron uses 1000)
        const maxHistorySize = 1000;
        if (this._inputHistory.length > maxHistorySize) {
            this._inputHistory.pop();
        }

        // Reset navigation index
        this._inputHistoryIndex = -1;
        this._savedCurrentInput = '';
        this._markPersistableStateChanged();
    }
    //#endregion

    //#region Reveal and Clipboard Methods (1:1 Positron)
    /**
     * Reveal (scroll to and highlight) a specific execution.
     * @param executionId The execution ID to reveal
     */
    revealExecution(executionId: string): boolean {
        const activity = this._runtimeItemActivities.get(executionId);
        if (!activity) {
            return false;
        }

        this._onDidRevealExecutionEmitter.fire(executionId);
        this._outputChannel.debug(`[ConsoleInstance] Revealing execution: ${executionId}`);
        return true;
    }

    /**
     * Get clipboard representation of console content.
     * @param commentPrefix The prefix to use for comment lines (e.g., "# " for R)
     * @returns Formatted string suitable for clipboard
     */
    getClipboardRepresentation(commentPrefix: string): string {
        return this._runtimeItems
            .flatMap((item) => item.getClipboardRepresentation(commentPrefix))
            .join('\n');
    }
    //#endregion

    private _serializeRuntimeItem(item: RuntimeItem): SerializedRuntimeItem | undefined {
        if (item instanceof RuntimeItemActivity) {
            const activityItems = item.activityItems
                .filter((activity) => !activity.isHidden)
                .map((activity) => this._serializeActivityItem(activity))
                .filter((entry): entry is SerializedActivityItem => entry !== undefined);
            return {
                type: 'activity',
                parentId: item.parentId,
                items: activityItems,
            };
        }

        if (item instanceof RuntimeItemStarted) {
            return {
                type: 'started',
                id: item.id,
                when: item.when.getTime(),
                sessionName: item.sessionName,
            };
        }

        if (item instanceof RuntimeItemRestarted) {
            return {
                type: 'restarted',
                id: item.id,
                when: item.when.getTime(),
                sessionName: item.sessionName,
            };
        }

        if (item instanceof RuntimeItemStartup) {
            return {
                type: 'startup',
                id: item.id,
                when: item.when.getTime(),
                banner: item.banner,
                version: item.version,
            };
        }

        if (item instanceof RuntimeItemStartupFailure) {
            return {
                type: 'startupFailure',
                id: item.id,
                when: item.when.getTime(),
                message: item.message,
                details: item.getClipboardRepresentation('').join('\n'),
            };
        }

        if (item instanceof RuntimeItemExited) {
            return {
                type: 'exited',
                id: item.id,
                when: item.when.getTime(),
                sessionName: item.sessionName,
                exitCode: item.exitCode,
                reason: item.reason,
            };
        }

        if (item instanceof RuntimeItemOffline) {
            return {
                type: 'offline',
                id: item.id,
                when: item.when.getTime(),
                sessionName: item.sessionName,
                reason: item.reason,
            };
        }

        if (item instanceof RuntimeItemPendingInput) {
            return {
                type: 'pendingInput',
                id: item.id,
                when: item.when.getTime(),
                inputPrompt: item.inputPrompt,
                code: item.code,
                submitting: item.submitting,
            };
        }

        if (item instanceof RuntimeItemTrace) {
            return {
                type: 'trace',
                id: item.id,
                when: item.when.getTime(),
                trace: item.trace,
            };
        }

        if (item instanceof RuntimeItemStarting) {
            return {
                type: 'starting',
                id: item.id,
                when: item.when.getTime(),
                message: item.message,
                attachMode: item.attachMode,
            };
        }

        if (item instanceof RuntimeItemReconnected) {
            return {
                type: 'reconnected',
                id: item.id,
                when: item.when.getTime(),
                sessionName: item.sessionName,
            };
        }

        return undefined;
    }

    private _serializeActivityItem(item: ActivityItem): SerializedActivityItem | undefined {
        if (item instanceof ActivityItemInput) {
            return {
                type: 'input',
                id: item.id,
                parentId: item.parentId,
                when: item.when.getTime(),
                state: item.state,
                inputPrompt: item.inputPrompt,
                continuationPrompt: item.continuationPrompt,
                code: item.code,
                attribution: item.attribution,
            };
        }

        if (item instanceof ActivityItemStream) {
            return {
                type: 'stream',
                id: item.id,
                parentId: item.parentId,
                when: item.when.getTime(),
                streamType: item.streamType,
                text: item.text,
            };
        }

        if (item instanceof ActivityItemErrorMessage) {
            return {
                type: 'error',
                id: item.id,
                parentId: item.parentId,
                when: item.when.getTime(),
                name: item.name,
                message: item.message,
                traceback: item.traceback,
            };
        }

        if (item instanceof ActivityItemErrorSuggestion) {
            return {
                type: 'errorSuggestion',
                id: item.id,
                parentId: item.parentId,
                when: item.when.getTime(),
                available: item.available,
                suggestions: item.suggestions.map((suggestion) => ({
                    id: suggestion.id,
                    iconId: suggestion.iconId,
                    label: suggestion.label,
                })),
            };
        }

        if (item instanceof ActivityItemOutputHtml) {
            return {
                type: 'outputHtml',
                id: item.id,
                parentId: item.parentId,
                when: item.when.getTime(),
                html: item.html,
                resource: item.resource,
                outputId: item.outputId,
            };
        }

        if (item instanceof ActivityItemOutputPlot) {
            // Strip large image data from restore state to reduce traffic.
            // The webview will show a placeholder for restored plot outputs.
            const strippedData: Record<string, string> = {};
            for (const [mimeType, value] of Object.entries(item.data)) {
                if (mimeType.startsWith('image/')) {
                    // Replace base64 image with a tiny placeholder marker
                    strippedData[mimeType] = 'data:image/png;base64,';
                } else {
                    strippedData[mimeType] = typeof value === 'string' ? value : String(value);
                }
            }
            return {
                type: 'outputPlot',
                id: item.id,
                parentId: item.parentId,
                when: item.when.getTime(),
                data: strippedData,
                outputId: item.outputId,
            };
        }

        if (item instanceof ActivityItemOutputMessage) {
            // Strip image data from output messages to reduce restore state traffic.
            const strippedData: Record<string, string> = {};
            let hasNonImageData = false;
            for (const [mimeType, value] of Object.entries(item.data)) {
                if (mimeType.startsWith('image/')) {
                    // Skip image MIME types entirely from restore state
                    continue;
                }
                strippedData[mimeType] = typeof value === 'string' ? value : String(value);
                hasNonImageData = true;
            }
            // If there's no non-image data, skip this item entirely
            if (!hasNonImageData) {
                return undefined;
            }
            return {
                type: 'output',
                id: item.id,
                parentId: item.parentId,
                when: item.when.getTime(),
                data: strippedData,
                outputId: item.outputId,
            };
        }

        if (item instanceof ActivityItemPrompt) {
            return {
                type: 'prompt',
                id: item.id,
                parentId: item.parentId,
                when: item.when.getTime(),
                prompt: item.prompt,
                password: item.password,
                state: item.state,
                // Password answers must never enter reload state, logs, or a
                // Remote Webview payload.
                answer: item.password ? undefined : item.answer,
            };
        }

        return undefined;
    }

    private _deserializeActivityItem(item: SerializedActivityItem): ActivityItem | undefined {
        switch (item.type) {
            case 'input':
                return new ActivityItemInput(
                    item.id,
                    item.parentId,
                    new Date(item.when),
                    item.state === ActivityItemInputState.Executing ||
                        item.state === ActivityItemInputState.Provisional
                        ? ActivityItemInputState.UnknownAfterReload
                        : item.state,
                    item.inputPrompt,
                    item.continuationPrompt,
                    item.code,
                    item.attribution,
                );
            case 'stream':
                return new ActivityItemStream(
                    item.id,
                    item.parentId,
                    new Date(item.when),
                    item.streamType,
                    item.text,
                );
            case 'error':
                return new ActivityItemErrorMessage(
                    item.id,
                    item.parentId,
                    new Date(item.when),
                    item.name,
                    item.message,
                    item.traceback,
                );
            case 'errorSuggestion':
                return new ActivityItemErrorSuggestion(
                    item.id,
                    item.parentId,
                    new Date(item.when),
                    item.suggestions.map((suggestion) => ({
                        ...suggestion,
                        run: async () => {
                            throw new Error(
                                'This restored Console suggestion is no longer available.',
                            );
                        },
                    })),
                    false,
                );
            case 'output':
                return new ActivityItemOutputMessage(
                    item.id,
                    item.parentId,
                    new Date(item.when),
                    item.data,
                    item.outputId,
                );
            case 'outputHtml':
                return new ActivityItemOutputHtml(
                    item.id,
                    item.parentId,
                    new Date(item.when),
                    item.html,
                    item.resource,
                    item.outputId,
                );
            case 'outputPlot':
                return new ActivityItemOutputPlot(
                    item.id,
                    item.parentId,
                    new Date(item.when),
                    item.data,
                    () => {
                        /* no-op on restore */
                    },
                    item.outputId,
                );
            case 'prompt': {
                const promptItem = new ActivityItemPrompt(
                    item.id,
                    item.parentId,
                    new Date(item.when),
                    item.prompt,
                    item.password,
                );
                const promptState = deserializePromptState(item.state as string | undefined);
                if (promptState) {
                    promptItem.state = promptState;
                }
                if (!item.password && typeof item.answer === 'string') {
                    promptItem.answer = item.answer;
                }
                return promptItem;
            }
        }
        return undefined;
    }

    dispose(): void {
        this._isDisposed = true;
        this.cancelCodeSubmission();
        this.clearPendingInput();
        for (const tokenSource of this._errorFollowupTokenSources) {
            tokenSource.cancel();
            tokenSource.dispose();
        }
        this._errorFollowupTokenSources.clear();
        this.detachRuntimeSession();
        this._inputBoundaryDocuments.clear();
        this._inputBoundaryDocumentRegistration?.dispose();
        this._inputBoundaryDocumentRegistration = undefined;
        this._disposables.forEach((d) => d.dispose());
        this._onFocusInputEmitter.dispose();
        this._onDidChangeStateEmitter.dispose();
        this._onDidChangeWordWrapEmitter.dispose();
        this._onDidChangeTraceEmitter.dispose();
        this._onDidChangeRuntimeItemsEmitter.dispose();
        this._onDidPasteTextEmitter.dispose();
        this._onDidSelectAllEmitter.dispose();
        this._onDidClearConsoleEmitter.dispose();
        this._onDidExecuteCodeEmitter.dispose();
        this._onDidAttachSessionEmitter.dispose();
        this._onDidChangeInputStateEmitter.dispose();
        this._onDidSetPendingCodeEmitter.dispose();
        this._onDidRequestInputEditEmitter.dispose();
        this._onDidChangeCodeSubmissionInProgressEmitter.dispose();
        this._onDidChangePendingInputEmitter.dispose();
        this._onDidChangePromptEmitter.dispose();
        this._onDidChangeWorkingDirectoryEmitter.dispose();
        this._onDidChangePersistableStateEmitter.dispose();
        this._onDidNavigateInputHistoryUpEmitter.dispose();
        this._onDidNavigateInputHistoryDownEmitter.dispose();
        this._onDidClearInputHistoryEmitter.dispose();
        this._onDidRevealExecutionEmitter.dispose();
    }
    //#endregion

    //#region Public Methods for Service Integration
    handleStreamOutput(parentId: string, streamType: 'stdout' | 'stderr', text: string): void {
        const type =
            streamType === 'stderr' ? ActivityItemStreamType.ERROR : ActivityItemStreamType.OUTPUT;
        const stream = new ActivityItemStream(this.generateId(), parentId, new Date(), type, text);
        this.addOrUpdateRuntimeItemActivity(parentId, stream);
        this._executionHistoryService?.recordExecutionOutput(this.sessionId, parentId, text);
    }

    handleErrorMessage(
        parentId: string,
        name: string,
        message: string,
        traceback: string[],
    ): ActivityItemErrorMessage {
        const errorItem = new ActivityItemErrorMessage(
            this.generateId(),
            parentId,
            new Date(),
            name,
            message,
            traceback,
        );
        this.addOrUpdateRuntimeItemActivity(parentId, errorItem);
        return errorItem;
    }

    async runErrorSuggestion(itemId: string, suggestionId: string): Promise<void> {
        const item = [...this._runtimeItemActivities.values()]
            .flatMap((activity) => activity.activityItems)
            .find(
                (candidate) =>
                    candidate instanceof ActivityItemErrorSuggestion && candidate.id === itemId,
            );
        if (!(item instanceof ActivityItemErrorSuggestion) || !item.available) {
            throw new Error('Console error suggestion is no longer available.');
        }

        const suggestion = item.suggestions.find((candidate) => candidate.id === suggestionId);
        const runningKey = `${itemId}:${suggestionId}`;
        if (!suggestion || this._runningErrorSuggestions.has(runningKey)) {
            return;
        }

        this._runningErrorSuggestions.add(runningKey);
        try {
            await suggestion.run();
        } finally {
            this._runningErrorSuggestions.delete(runningKey);
        }
    }

    private async _addErrorFollowupSuggestions(errorItem: ActivityItemErrorMessage): Promise<void> {
        if (!this._errorFollowupService || this._isDisposed) {
            return;
        }

        const tokenSource = new vscode.CancellationTokenSource();
        this._errorFollowupTokenSources.add(tokenSource);
        try {
            const suggestions = await this._errorFollowupService.getSuggestions(
                {
                    sessionId: this.sessionId,
                    languageId: this._runtimeMetadata.languageId,
                    name: errorItem.name,
                    message: errorItem.message,
                    traceback: errorItem.traceback,
                },
                tokenSource.token,
            );
            if (
                this._isDisposed ||
                tokenSource.token.isCancellationRequested ||
                suggestions.length === 0
            ) {
                return;
            }

            this.addOrUpdateRuntimeItemActivity(
                errorItem.parentId,
                new ActivityItemErrorSuggestion(
                    `${errorItem.id}-suggestion`,
                    errorItem.parentId,
                    new Date(),
                    suggestions,
                ),
            );
        } catch (error) {
            this._outputChannel.debug(
                `[ConsoleInstance] Error follow-up provider failed: ${getErrorMessage(error)}`,
            );
        } finally {
            this._errorFollowupTokenSources.delete(tokenSource);
            tokenSource.dispose();
        }
    }

    handleDisplayData(
        parentId: string,
        data: ILanguageRuntimeMessageOutputData,
        outputId?: string,
    ): void {
        const activityItem = this.createDisplayDataActivityItem(parentId, data, outputId);
        this.addOrUpdateRuntimeItemActivity(parentId, activityItem);
        const text = data['text/plain'];
        if (typeof text === 'string' || outputId) {
            this._executionHistoryService?.recordExecutionOutput(
                this.sessionId,
                parentId,
                typeof text === 'string' ? text : '',
                Date.now(),
                false,
                outputId,
            );
        }
    }

    handleUpdateDisplayData(
        parentId: string,
        data: ILanguageRuntimeMessageOutputData,
        outputId?: string,
    ): void {
        if (!outputId) {
            this.handleDisplayData(parentId, data);
            return;
        }
        const text = data['text/plain'];
        const historyUpdated =
            this._executionHistoryService?.updateExecutionOutput(
                this.sessionId,
                outputId,
                typeof text === 'string' ? text : '',
            ) ?? false;
        let replaced = false;
        for (const [activityParentId, activity] of this._runtimeItemActivities) {
            const replacement = this.createDisplayDataActivityItem(
                activityParentId,
                data,
                outputId,
            );
            if (
                activity.replaceOutputItemByOutputId(outputId, (existingId) =>
                    this.createDisplayDataActivityItem(
                        activityParentId,
                        data,
                        outputId,
                        existingId,
                    ),
                )
            ) {
                this._emitReplaceActivityOutput(activityParentId, outputId, replacement);
                replaced = true;
            }
        }
        if (!replaced && !historyUpdated) {
            this.handleDisplayData(parentId, data, outputId);
        }
    }

    handlePromptRequest(parentId: string, prompt: string, password: boolean): void {
        const activityItemPrompt = new ActivityItemPrompt(
            this.generateId(),
            parentId,
            new Date(),
            prompt,
            password,
        );
        this._setActiveActivityItemPrompt(activityItemPrompt);
        this.addOrUpdateRuntimeItemActivity(parentId, activityItemPrompt);
    }

    /**
     * Marks the input activity item as busy or completed.
     */
    markInputBusyState(executionId: string, busy: boolean): void {
        if (this._pendingBusyExecutionId === executionId) {
            this._pendingBusyExecutionId = undefined;
        }
        const activity = this._runtimeItemActivities.get(executionId);
        if (activity) {
            const inputItem = activity.activityItems.find(
                (item) => item instanceof ActivityItemInput,
            ) as ActivityItemInput | undefined;
            if (inputItem && (inputItem.state !== ActivityItemInputState.Provisional || !busy)) {
                inputItem.state = busy
                    ? ActivityItemInputState.Executing
                    : ActivityItemInputState.Completed;
                this._emitUpdateActivityInputState(executionId, inputItem.state);
            }
        }

        this._onDidChangeInputStateEmitter.fire({
            executionId,
            state: busy ? 'busy' : 'idle',
        });
    }

    markExecutionCompleted(executionId: string): void {
        this.markInputBusyState(executionId, false);
        this._externalExecutionIds.delete(executionId);
        this._drainPendingInputIfIdle();
    }
    //#endregion

    //#region Private Methods

    /**
     * Adds a runtime item and fires the change event (Positron pattern).
     */
    private addRuntimeItem(item: RuntimeItem): void {
        this._runtimeItems.push(item);
        this.optimizeScrollback();
        this._emitAppendRuntimeItem(item);
    }

    /**
     * Adds a trace runtime item for debugging (Positron pattern).
     */
    private addRuntimeItemTrace(message: string): void {
        const item = new RuntimeItemTrace(this.generateId(), new Date(), message);
        this._runtimeItems.push(item);
        this._emitAppendRuntimeItem(item);
    }

    /**
     * Find and remove the runtime item marking the runtime as Starting (Positron pattern).
     */
    private clearStartingItem(): void {
        for (let i = this._runtimeItems.length - 1; i >= 0; i--) {
            if (this._runtimeItems[i] instanceof RuntimeItemStarting) {
                this._runtimeItems.splice(i, 1);
                break;
            }
        }
    }

    private hasStartingItem(): boolean {
        return this._runtimeItems.some((item) => item instanceof RuntimeItemStarting);
    }

    /**
     * Emits start runtime items based on attach mode (Positron pattern).
     */
    private emitStartRuntimeItems(attachMode: SessionAttachMode): void {
        const sessionName = this.sessionName;
        if (
            attachMode === SessionAttachMode.Restarting ||
            (attachMode === SessionAttachMode.Starting &&
                this._state === PositronConsoleState.Exited)
        ) {
            this.setState(PositronConsoleState.Starting);
            this.addRuntimeItem(
                new RuntimeItemStarting(
                    this.generateId(),
                    new Date(),
                    `${sessionName} restarting.`,
                    SessionAttachMode.Restarting,
                ),
            );
        } else if (
            attachMode === SessionAttachMode.Starting ||
            attachMode === SessionAttachMode.Switching
        ) {
            this.setState(PositronConsoleState.Starting);
            this.addRuntimeItem(
                new RuntimeItemStarting(
                    this.generateId(),
                    new Date(),
                    `${sessionName} starting.`,
                    attachMode,
                ),
            );
        } else if (attachMode === SessionAttachMode.Reconnecting) {
            this.setState(PositronConsoleState.Starting);
            this.addRuntimeItem(
                new RuntimeItemStarting(
                    this.generateId(),
                    new Date(),
                    `${sessionName} reconnecting.`,
                    attachMode,
                ),
            );
        } else if (attachMode === SessionAttachMode.Connected) {
            this.setState(PositronConsoleState.Ready);
            this.addRuntimeItem(
                new RuntimeItemReconnected(this.generateId(), new Date(), sessionName),
            );
        }
    }

    /**
     * Sets the console state and fires the state change event (Positron pattern).
     */
    private setState(state: PositronConsoleState): void {
        // Trace state transitions (Positron pattern)
        if (this._trace && this._state !== state) {
            this.addRuntimeItemTrace(`Console state change: ${this._state} => ${state}`);
        }

        // Process visual state transitions (Positron pattern)
        switch (state) {
            case PositronConsoleState.Ready:
                switch (this._state) {
                    case PositronConsoleState.Starting:
                    case PositronConsoleState.Busy:
                        // Replace RuntimeItemStarting with RuntimeItemStarted
                        for (let i = this._runtimeItems.length - 1; i >= 0; i--) {
                            if (this._runtimeItems[i] instanceof RuntimeItemStarting) {
                                const startingItem = this._runtimeItems[i] as RuntimeItemStarting;
                                const completed =
                                    startingItem.attachMode === SessionAttachMode.Restarting
                                        ? new RuntimeItemRestarted(
                                              this.generateId(),
                                              new Date(),
                                              this.sessionName,
                                          )
                                        : startingItem.attachMode === SessionAttachMode.Starting ||
                                            startingItem.attachMode === SessionAttachMode.Switching
                                          ? new RuntimeItemStarted(
                                                this.generateId(),
                                                new Date(),
                                                this.sessionName,
                                            )
                                          : undefined;
                                if (completed) {
                                    this._runtimeItems[i] = completed;
                                } else {
                                    this._runtimeItems.splice(i, 1);
                                }
                                this._emitRuntimeItemsRestoreRequired();
                            }
                        }
                        break;
                    case PositronConsoleState.Offline:
                        this.addRuntimeItem(
                            new RuntimeItemReconnected(
                                this.generateId(),
                                new Date(),
                                this.sessionName,
                            ),
                        );
                        break;
                }
                break;

            case PositronConsoleState.Offline:
                this.addRuntimeItem(
                    new RuntimeItemOffline(
                        this.generateId(),
                        new Date(),
                        this.sessionName,
                        `${this.sessionName} offline. Waiting to reconnect.`,
                    ),
                );
                break;
        }

        // Set the new state and fire the event
        this._state = state;
        this._onDidChangeStateEmitter.fire(this._state);
    }

    private detachRuntimeSession(): void {
        this.cancelCodeSubmission();
        this._pendingBusyExecutionId = undefined;
        this._runtimeAttached = false;
        this._clearActiveActivityItemPrompt();
        this._clearStartupFailureFallback();

        // Clear executing state for all inputs when detaching (Positron pattern).
        for (const [executionId, activity] of this._runtimeItemActivities.entries()) {
            const inputItem = activity.activityItems.find(
                (item) => item instanceof ActivityItemInput,
            ) as ActivityItemInput | undefined;
            if (inputItem && inputItem.state === ActivityItemInputState.Executing) {
                inputItem.state = ActivityItemInputState.UnknownAfterReload;
                this._onDidChangeInputStateEmitter.fire({
                    executionId,
                    state: 'idle',
                });
            }
        }
        this._emitRuntimeItemsRestoreRequired();

        this._disposables.forEach((d) => d.dispose());
        this._disposables.length = 0;
        this._session = undefined;

        this._onDidAttachSessionEmitter.fire(undefined);
    }

    private subscribeToSessionEvents(session: RuntimeSession): void {
        if (session.onDidConfirmInterruptIdle) {
            this._disposables.push(
                session.onDidConfirmInterruptIdle(() => {
                    // This is a supervisor snapshot, not an unrelated comm's
                    // Idle message. Recover even if the execution's Idle was lost.
                    for (const [executionId, activity] of this._runtimeItemActivities) {
                        if (
                            activity.activityItems.some(
                                (item) =>
                                    item instanceof ActivityItemInput &&
                                    item.state === ActivityItemInputState.Executing,
                            )
                        ) {
                            this.markExecutionCompleted(executionId);
                            this._executionHistoryService?.completeExecution(
                                this.sessionId,
                                executionId,
                            );
                        }
                    }
                    if (
                        this._state === PositronConsoleState.Busy ||
                        this._state === PositronConsoleState.Interrupting
                    ) {
                        this.setState(PositronConsoleState.Ready);
                    }
                }),
            );
        }

        // Subscribe to runtime state changes
        this._disposables.push(
            session.onDidChangeRuntimeState((state: RuntimeState) =>
                this.handleRuntimeStateChange(state),
            ),
        );

        this._disposables.push(
            session.onDidReceiveRuntimeMessage((message) => {
                if (message.type === LanguageRuntimeMessageType.ExecutionRequested) {
                    this.handleExecutionRequested(message as LanguageRuntimeExecutionRequested);
                }
            }),
        );

        // Direct typed message subscriptions (1:1 Positron pattern)
        this._disposables.push(
            session.onDidReceiveRuntimeMessageStream((msg) => this.handleStream(msg)),
        );
        this._disposables.push(
            session.onDidReceiveRuntimeMessageInput((msg) => this.handleInput(msg)),
        );
        this._disposables.push(
            session.onDidReceiveRuntimeMessageError((msg) => this.handleError(msg)),
        );
        this._disposables.push(
            session.onDidReceiveRuntimeMessageOutput((msg) => this.handleOutput(msg)),
        );
        this._disposables.push(
            session.onDidReceiveRuntimeMessageResult((msg) => this.handleResult(msg)),
        );
        this._disposables.push(
            session.onDidReceiveRuntimeMessageState((msg) => this.handleState(msg)),
        );
        this._disposables.push(
            session.onDidReceiveRuntimeMessagePrompt((msg) => this.handlePrompt(msg)),
        );
        this._disposables.push(
            session.onDidReceiveRuntimeMessageClearOutput((msg) => this.handleClearOutput(msg)),
        );
        this._disposables.push(
            session.onDidReceiveRuntimeMessageUpdateOutput((msg) => this.handleUpdateOutput(msg)),
        );
        // Subscribe to session end (Positron pattern)
        if (session.onDidEndSession) {
            this._disposables.push(
                session.onDidEndSession(
                    (exit: { exit_code: number; reason: string; message?: string }) => {
                        if (this._trace) {
                            this.addRuntimeItemTrace(
                                `onDidEndSession (code ${exit.exit_code}, reason '${exit.reason}')`,
                            );
                        }

                        // A late restart exit belongs to the previous kernel. Keep
                        // the replacement's startup item and message subscriptions,
                        // including when it has already become ready or busy.
                        if (
                            exit.reason === RuntimeExitReason.Restart &&
                            (session.state === RuntimeState.Starting ||
                                session.state === RuntimeState.Restarting ||
                                session.state === RuntimeState.Ready ||
                                session.state === RuntimeState.Idle ||
                                session.state === RuntimeState.Busy ||
                                session.state === RuntimeState.Interrupting)
                        ) {
                            return;
                        }

                        if (exit.reason === RuntimeExitReason.StartupFailed) {
                            if (this._startupFailureHandled) {
                                if (this._runtimeAttached) {
                                    this.detachRuntimeSession();
                                }
                                return;
                            }

                            this._clearStartupFailureFallback();
                            this._startupFailureFallbackHandle = setTimeout(() => {
                                this._startupFailureFallbackHandle = undefined;
                                this._startupFailureHandled = true;
                                this.clearStartingItem();

                                const fallbackMessage =
                                    exit.message || `${this.sessionName} failed to start.`;
                                this.addRuntimeItem(
                                    new RuntimeItemExited(
                                        this.generateId(),
                                        new Date(),
                                        this.sessionName,
                                        exit.exit_code,
                                        fallbackMessage,
                                    ),
                                );

                                if (this._runtimeAttached) {
                                    this.detachRuntimeSession();
                                }

                                this.setState(PositronConsoleState.Exited);
                            }, 1000);
                            return;
                        }

                        this.clearStartingItem();
                        const message = `${this.sessionName} exited (code ${exit.exit_code}).`;
                        this.addRuntimeItem(
                            new RuntimeItemExited(
                                this.generateId(),
                                new Date(),
                                this.sessionName,
                                exit.exit_code,
                                exit.reason || message,
                            ),
                        );
                        this.detachRuntimeSession();
                        this.setState(PositronConsoleState.Exited);
                    },
                ),
            );
        }

        this._disposables.push(
            session.onDidEncounterStartupFailure((startupFailure) => {
                this._handleStartupFailure(startupFailure);
            }),
        );
    }

    private _clearStartupFailureFallback(): void {
        if (this._startupFailureFallbackHandle) {
            clearTimeout(this._startupFailureFallbackHandle);
            this._startupFailureFallbackHandle = undefined;
        }
    }

    private _handleStartupFailure(startupFailure: LanguageRuntimeStartupFailure): void {
        if (this._trace) {
            this.addRuntimeItemTrace('onDidEncounterStartupFailure');
        }

        this._startupFailureHandled = true;
        this._clearStartupFailureFallback();
        this.clearStartingItem();

        this.addRuntimeItem(
            new RuntimeItemExited(
                this.generateId(),
                new Date(),
                this.sessionName,
                startupFailure.exitCode ?? 0,
                `${this.sessionName} failed to start.`,
            ),
        );
        this.addRuntimeItem(
            new RuntimeItemStartupFailure(
                this.generateId(),
                new Date(),
                startupFailure.message,
                startupFailure.details,
            ),
        );

        if (
            (this._session?.state === RuntimeState.Exited ||
                this._session?.state === RuntimeState.Uninitialized) &&
            this._runtimeAttached
        ) {
            this.detachRuntimeSession();
        }

        this.setState(PositronConsoleState.Exited);
    }

    private handleRuntimeStateChange(state: RuntimeState): void {
        if (this._trace) {
            this.addRuntimeItemTrace(`onDidChangeRuntimeState (${state})`);
        }

        // When the runtime goes idle or ready, process pending input (Positron pattern)
        if (state === RuntimeState.Idle || state === RuntimeState.Ready) {
            void this.processPendingInput().catch((error) => {
                this._outputChannel.error(
                    `[ConsoleInstance] Pending input failed: ${getErrorMessage(error)}`,
                );
            });
            this.completeStartup();
        }

        // Busy/Idle are kernel-wide states and are also emitted for background
        // requests from Variables, Plots, LSP, and other comm clients. They must
        // not drive an already-running Console directly: a missing idle event for
        // one of those unrelated requests would otherwise leave input permanently
        // disabled. Console execution Busy/Idle is handled by handleState(), which
        // can correlate the event through its parent execution ID. The startup
        // exception preserves the state of a reconnect to an already-busy kernel.
        // Interrupting belongs to the toolbar's runtime state. Preserve ready
        // input or correlated Busy; a reattach still needs a lifecycle Busy.
        if (state === RuntimeState.Busy || state === RuntimeState.Interrupting) {
            if (
                this._state === PositronConsoleState.Starting ||
                this._state === PositronConsoleState.Uninitialized
            ) {
                this._runtimeLifecycleBusy = true;
                this.setState(PositronConsoleState.Busy);
            }
            return;
        }
        if (state === RuntimeState.Idle) {
            if (this._runtimeLifecycleBusy || this._state === PositronConsoleState.Interrupting) {
                this._runtimeLifecycleBusy = false;
                if (this._state !== PositronConsoleState.Ready) {
                    this.setState(PositronConsoleState.Ready);
                }
            }
            return;
        }

        this._runtimeLifecycleBusy = false;

        const mappedState = runtimeStateToPositronConsoleState(state);
        if (mappedState === PositronConsoleState.Disconnected) {
            return;
        }

        // Let completeStartup() perform the final starting -> ready
        // transition so startup items and pending input stay consistent.
        if (
            mappedState === PositronConsoleState.Ready &&
            this._state === PositronConsoleState.Starting
        ) {
            return;
        }

        this.setState(mappedState);
    }

    private _setActiveActivityItemPrompt(activityItemPrompt: ActivityItemPrompt): void {
        this._activeActivityItemPrompt = activityItemPrompt;
    }

    private _clearActiveActivityItemPrompt(): void {
        this._activeActivityItemPrompt = undefined;
    }

    private _refreshActiveActivityItemPrompt(): void {
        this._activeActivityItemPrompt = undefined;

        for (
            let runtimeItemIndex = this._runtimeItems.length - 1;
            runtimeItemIndex >= 0;
            runtimeItemIndex--
        ) {
            const runtimeItem = this._runtimeItems[runtimeItemIndex];
            if (!(runtimeItem instanceof RuntimeItemActivity)) {
                continue;
            }

            for (
                let activityItemIndex = runtimeItem.activityItems.length - 1;
                activityItemIndex >= 0;
                activityItemIndex--
            ) {
                const activityItem = runtimeItem.activityItems[activityItemIndex];
                if (
                    activityItem instanceof ActivityItemPrompt &&
                    activityItem.state === ActivityItemPromptState.Unanswered
                ) {
                    this._activeActivityItemPrompt = activityItem;
                    return;
                }
            }
        }
    }

    private addOrUpdateRuntimeItemActivity(parentId: string, activityItem: ActivityItem): void {
        const existing = this._runtimeItemActivities.get(parentId);
        if (existing) {
            existing.addActivityItem(activityItem);
            this.optimizeScrollback();
            this._emitAppendActivityItem(parentId, activityItem);
        } else {
            const newActivity = new RuntimeItemActivity(parentId, activityItem);
            this._runtimeItemActivities.set(parentId, newActivity);
            this._runtimeItems = [...this._runtimeItems, newActivity];
            this.optimizeScrollback();
            this._emitAppendRuntimeItem(newActivity);
        }
    }

    /**
     * Optimizes scrollback by iterating runtime items in reverse order (1:1 Positron).
     * Items beyond the scrollback budget are hidden.
     */
    private optimizeScrollback(): void {
        for (
            let scrollbackSize = this._scrollbackSize, i = this._runtimeItems.length - 1;
            i >= 0;
            i--
        ) {
            scrollbackSize = this._runtimeItems[i].optimizeScrollback(scrollbackSize);
        }

        // Hidden items are outside the configured host-side retention window.
        // Remove them from the model instead of keeping an ever-growing array
        // that is merely filtered during serialization. A restore notification
        // is required because the existing runtime-change protocol has no
        // remove-item operation.
        const retainedItems = this._runtimeItems.filter((item) => !item.isHidden);
        if (retainedItems.length !== this._runtimeItems.length) {
            const retainedActivities = new Set(
                retainedItems
                    .filter((item) => item instanceof RuntimeItemActivity)
                    .map((item) => (item as RuntimeItemActivity).parentId),
            );
            for (const parentId of this._runtimeItemActivities.keys()) {
                if (!retainedActivities.has(parentId)) {
                    this._runtimeItemActivities.delete(parentId);
                }
            }
            this._runtimeItems = retainedItems;
            this._emitRuntimeItemsRestoreRequired();
        }
    }

    private createDisplayDataActivityItem(
        parentId: string,
        data: ILanguageRuntimeMessageOutputData,
        outputId?: string,
        id: string = this.generateId(),
        when: Date = new Date(),
    ): ActivityItemOutputMessage | ActivityItemOutputHtml | ActivityItemOutputPlot {
        const imageMimeType = Object.keys(data).find((mimeType) => mimeType.startsWith('image/'));
        if (imageMimeType) {
            return new ActivityItemOutputPlot(
                id,
                parentId,
                when,
                data,
                () => this._outputChannel.debug('[ConsoleInstance] Plot selected: ' + parentId),
                outputId,
            );
        }

        const htmlValue = data['text/html'];
        if (this.isSafeInlineHtml(htmlValue)) {
            const plainText = data['text/plain'];
            return new ActivityItemOutputHtml(id, parentId, when, htmlValue, plainText, outputId);
        }

        return new ActivityItemOutputMessage(id, parentId, when, data, outputId);
    }

    private createActivityItemOutput(
        message:
            | LanguageRuntimeOutputWithKind
            | LanguageRuntimeResultWithKind
            | LanguageRuntimeUpdateOutputWithKind,
        parentId: string = message.parent_id,
    ): ActivityItemOutputMessage | ActivityItemOutputHtml | ActivityItemOutputPlot | undefined {
        // Positron: don't show outputs explicitly routed to Viewer/IPyWidgets in Console.
        if (
            message.kind === RuntimeOutputKind.ViewerWidget ||
            message.kind === RuntimeOutputKind.IPyWidget
        ) {
            return undefined;
        }

        const data = this.normalizeOutputData(message.data);
        return this.createDisplayDataActivityItem(
            parentId,
            data,
            message.output_id,
            message.id || this.generateId(),
            message.when ? new Date(message.when) : new Date(),
        );
    }

    private normalizeOutputData(
        data: Record<string, unknown> | undefined,
    ): ILanguageRuntimeMessageOutputData {
        const normalized: ILanguageRuntimeMessageOutputData = {};
        if (!data) {
            return normalized;
        }

        for (const [mimeType, value] of Object.entries(data)) {
            normalized[mimeType] = this.coerceDisplayValue(value);
        }

        return normalized;
    }

    private isSafeInlineHtml(value: string | undefined): value is string {
        if (typeof value !== 'string') {
            return false;
        }

        const htmlContent = value.toLowerCase();
        return !(
            htmlContent.includes('<script') ||
            htmlContent.includes('<body') ||
            htmlContent.includes('<html') ||
            htmlContent.includes('<iframe') ||
            htmlContent.includes('<!doctype')
        );
    }

    private coerceDisplayValue(value: unknown): string {
        if (typeof value === 'string') {
            return value;
        }

        if (value === undefined || value === null) {
            return '';
        }

        if (typeof value === 'object') {
            try {
                return JSON.stringify(value);
            } catch {
                return String(value);
            }
        }

        return String(value);
    }

    private generateId(): string {
        return `item-${Date.now()}-${this._nextId++}`;
    }
    private generateExecutionId(code?: string): string {
        if (code) {
            const storedExecutionId = this._pendingExecutionIds.get(code);
            if (storedExecutionId) {
                this._pendingExecutionIds.delete(code);
                return storedExecutionId;
            }
        }

        return `fragment-${Date.now()}-${this._nextId++}`;
    }
    //#endregion
}
