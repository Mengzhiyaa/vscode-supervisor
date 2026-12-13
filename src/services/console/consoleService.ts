/*---------------------------------------------------------------------------------------------
 *  PositronConsoleService Implementation
 *  1:1 replication of Positron's console service class
 *--------------------------------------------------------------------------------------------*/

import { getErrorMessage } from '../../shared/errors';
import * as vscode from 'vscode';
import {
    CoreConfigurationKeys,
    CoreConfigurationSections,
    ViewCommands,
} from '../../coreCommandIds';
import {
    IPositronConsoleService,
    IPositronConsoleInstance,
    PositronConsoleState,
    SessionAttachMode,
    IConsoleCodeAttribution,
    ILanguageRuntimeCodeExecutedEvent,
    ILanguageRuntimeInputStateChangedEvent,
    RuntimeCodeExecutionMode,
    RuntimeErrorBehavior,
} from './interfaces/consoleService';
import { PositronConsoleInstance, SerializedConsoleState } from './consoleInstance';
import { ConsoleStateStore } from './consoleStateStore';
import { RuntimeSessionService } from '../../runtime/runtimeSession';
import { RuntimeSession } from '../../runtime/session';
import { RuntimeStartMode } from '../../internal/runtimeTypes';
import { RuntimeStartupService } from '../../runtime/runtimeStartup';
import { SerializedSessionMetadata } from '../../runtime/runtimeSessionService';
import {
    PromptStateEvent,
    UiFrontendEvent,
    WorkingDirectoryEvent,
} from '../../runtime/comms/positronUiComm';
import { LanguageRuntimeSessionMode, type ICodeExecutionObserver } from '../../api';
import { randomUUID } from 'crypto';
import type { ConsoleErrorFollowupServiceLike } from './consoleErrorFollowup';
import { ExecutionHistoryService } from './executionHistoryService';

/**
 * PositronConsoleService class (1:1 Positron).
 * Manages all console instances across sessions.
 */
export class PositronConsoleService implements IPositronConsoleService {
    //#region Private Properties
    private readonly _consoleInstancesBySessionId = new Map<string, PositronConsoleInstance>();
    private _activeConsoleInstance: PositronConsoleInstance | undefined;
    private _consoleWidth = 80;
    private _consoleViewProvider:
        | {
              view?: vscode.WebviewView;
              reveal?(preserveFocus: boolean): Promise<void>;
          }
        | undefined;
    private readonly _disposables: vscode.Disposable[] = [];
    private readonly _consoleStateStore?: ConsoleStateStore;
    private readonly _executionHistoryService?: ExecutionHistoryService;
    private _scrollbackSize = 10000;
    /** Restore cleanup is runtime-owned, not an explicit Console deletion. */
    private readonly _restoreDiscardsInProgress = new Set<string>();
    private readonly _executionObservers = new Set<vscode.Disposable>();

    // Event emitters (1:1 Positron naming)
    private readonly _onDidStartPositronConsoleInstanceEmitter =
        new vscode.EventEmitter<IPositronConsoleInstance>();
    private readonly _onDidDeletePositronConsoleInstanceEmitter =
        new vscode.EventEmitter<IPositronConsoleInstance>();
    private readonly _onDidChangeActivePositronConsoleInstanceEmitter = new vscode.EventEmitter<
        IPositronConsoleInstance | undefined
    >();
    private readonly _onDidChangeConsoleWidthEmitter = new vscode.EventEmitter<number>();
    private readonly _onDidExecuteCodeEmitter =
        new vscode.EventEmitter<ILanguageRuntimeCodeExecutedEvent>();
    private readonly _onDidChangeInputStateEmitter =
        new vscode.EventEmitter<ILanguageRuntimeInputStateChangedEvent>();
    private readonly _onDidRevealExecutionEmitter = new vscode.EventEmitter<{
        sessionId: string;
        executionId: string;
    }>();
    private readonly _onDidChangePendingInputEmitter = new vscode.EventEmitter<{
        sessionId: string;
        code?: string;
        inputPrompt: string;
    }>();
    //#endregion

    constructor(
        private readonly _sessionManager: RuntimeSessionService,
        private readonly _outputChannel: vscode.LogOutputChannel,
        context?: vscode.ExtensionContext,
        private readonly _runtimeStartupService?: RuntimeStartupService,
        private readonly _errorFollowupService?: ConsoleErrorFollowupServiceLike,
    ) {
        this._outputChannel.debug('[PositronConsoleService] Created');
        if (context) {
            this._consoleStateStore = new ConsoleStateStore(
                context.workspaceState,
                this._outputChannel,
                context.storageUri,
            );
            const historyStorage = vscode.workspace.workspaceFolders?.length
                ? context.workspaceState
                : context.globalState;
            this._executionHistoryService = new ExecutionHistoryService(
                historyStorage,
                this._outputChannel,
            );
            this._disposables.push(this._consoleStateStore, this._executionHistoryService);
        }
    }

    //#region IPositronConsoleService Implementation
    get positronConsoleInstances(): IPositronConsoleInstance[] {
        return Array.from(this._consoleInstancesBySessionId.values());
    }

    get activePositronConsoleInstance(): IPositronConsoleInstance | undefined {
        return this._activeConsoleInstance;
    }

    readonly onDidStartPositronConsoleInstance =
        this._onDidStartPositronConsoleInstanceEmitter.event;
    readonly onDidDeletePositronConsoleInstance =
        this._onDidDeletePositronConsoleInstanceEmitter.event;
    readonly onDidChangeActivePositronConsoleInstance =
        this._onDidChangeActivePositronConsoleInstanceEmitter.event;
    readonly onDidChangeConsoleWidth = this._onDidChangeConsoleWidthEmitter.event;
    readonly onDidExecuteCode = this._onDidExecuteCodeEmitter.event;
    readonly onDidChangeInputState = this._onDidChangeInputStateEmitter.event;
    readonly onDidRevealExecution = this._onDidRevealExecutionEmitter.event;
    readonly onDidChangePendingInput = this._onDidChangePendingInputEmitter.event;

    /**
     * Gets the currently active code editor (1:1 Positron).
     * Returns the active text editor from VS Code's window API.
     */
    get activeCodeEditor(): vscode.TextEditor | undefined {
        return vscode.window.activeTextEditor;
    }

    async initialize(): Promise<void> {
        this._outputChannel.debug('[PositronConsoleService] Initializing...');

        this._scrollbackSize = this._getConfiguredScrollbackSize();
        this._disposables.push(
            vscode.workspace.onDidChangeConfiguration((event) => {
                if (!event.affectsConfiguration(CoreConfigurationKeys.consoleScrollbackSize)) {
                    return;
                }
                this._scrollbackSize = this._getConfiguredScrollbackSize();
                for (const instance of this._consoleInstancesBySessionId.values()) {
                    instance.setScrollbackSize(this._scrollbackSize);
                }
            }),
        );

        this._subscribeToRuntimeEvents();

        // Listen for session starts BEFORE kernel starts (Positron pattern: onWillStartSession)
        this._disposables.push(
            this._sessionManager.onWillStartSession((e) => {
                if (!e.hasConsole) {
                    return;
                }

                this._outputChannel.debug(
                    `[PositronConsoleService] Session will start: ${e.session.sessionId}, mode: ${e.startMode}`,
                );

                // Convert RuntimeStartMode to SessionAttachMode
                let attachMode: SessionAttachMode;
                switch (e.startMode) {
                    case RuntimeStartMode.Starting:
                        attachMode = SessionAttachMode.Starting;
                        break;
                    case RuntimeStartMode.Restarting:
                        attachMode = SessionAttachMode.Restarting;
                        break;
                    case RuntimeStartMode.Reconnecting:
                        attachMode = SessionAttachMode.Reconnecting;
                        break;
                    default:
                        attachMode = SessionAttachMode.Connected;
                }

                // Check for existing instance
                const existingInstance = this._consoleInstancesBySessionId.get(e.session.sessionId);
                if (existingInstance) {
                    // Reattach to existing instance
                    existingInstance.attachRuntimeSession(e.session, attachMode);
                } else {
                    // Create new console instance
                    this.startPositronConsoleInstance(e.session, attachMode, e.activate);
                }
            }),
        );

        // Follow foreground changes immediately; service handoff may finish later.
        this._disposables.push(
            this._sessionManager.onDidChangeForegroundSession(
                (session: RuntimeSession | undefined) => {
                    if (session) {
                        this._outputChannel.debug(
                            `[PositronConsoleService] Active session changed: ${session.sessionId}`,
                        );
                        // Just activate the console, instance should already exist from onWillStartSession
                        this.setActivePositronConsoleSession(session.sessionId);
                    }
                },
            ),
        );

        // Listen for session deletions (Positron pattern: onDidDeleteRuntimeSession)
        this._disposables.push(
            this._sessionManager.onDidDeleteRuntimeSession((sessionId: string) => {
                this._outputChannel.debug(`[PositronConsoleService] Session deleted: ${sessionId}`);
                // RuntimeStartup removes a session after a failed reconnect.
                // Preserve the hydrated Console for offline inspection; the
                // corresponding restore-failure event will add diagnostics.
                if (this._restoreDiscardsInProgress.delete(sessionId)) {
                    this._outputChannel.debug(
                        `[PositronConsoleService] Retaining console after failed restore: ${sessionId}`,
                    );
                    return;
                }
                this.deletePositronConsoleSession(sessionId);
            }),
            this._runtimeStartupService &&
                typeof this._runtimeStartupService.onSessionRestoreDiscarding === 'function'
                ? this._runtimeStartupService.onSessionRestoreDiscarding((event) => {
                      if (this._consoleInstancesBySessionId.has(event.sessionId)) {
                          this._restoreDiscardsInProgress.add(event.sessionId);
                      }
                  })
                : new vscode.Disposable(() => undefined),
            this._runtimeStartupService?.onSessionRestoreFailure((event) => {
                // A failed reconnect is not a user-requested deletion. Keep the
                // hydrated transcript available offline so it can be retried,
                // exported or explicitly cleared by the user.
                this._restoreDiscardsInProgress.delete(event.sessionId);
                this._consoleInstancesBySessionId
                    .get(event.sessionId)
                    ?.showRestoreFailure(event.error);
            }) ?? new vscode.Disposable(() => undefined),
        );

        // File-backed recovery must be available before any provisional
        // Console is constructed and published. RuntimeSessionService starts
        // only after Application awaits this initialize method.
        await this._consoleStateStore?.initialize();
        await this._restorePositronConsoleInstances();

        // Create console instances for existing sessions
        for (const session of this._sessionManager.sessions) {
            if (!this._sessionManager.getActiveSession(session.sessionId)?.hasConsole) {
                continue;
            }

            if (!this._consoleInstancesBySessionId.has(session.sessionId)) {
                const activate = session.sessionId === this._sessionManager.activeSessionId;
                const attachMode = this._sessionManager.wasSessionRestored(session.sessionId)
                    ? SessionAttachMode.Reconnecting
                    : SessionAttachMode.Connected;
                this.startPositronConsoleInstance(session, attachMode, activate);
            }
        }

        this._outputChannel.debug('[PositronConsoleService] Initialized');
    }

    /**
     * Sets the console webview provider so we can reveal the console without stealing focus.
     */
    setConsoleViewProvider(
        provider:
            | {
                  view?: vscode.WebviewView;
                  reveal?(preserveFocus: boolean): Promise<void>;
              }
            | undefined,
    ): void {
        this._consoleViewProvider = provider;
    }

    async revealConsole(preserveFocus: boolean = false): Promise<void> {
        await this._revealConsole(preserveFocus);
    }

    async focusConsole(): Promise<void> {
        await this._revealConsole(false);
        this._activeConsoleInstance?.focusInput();
    }

    async showConsole(): Promise<void> {
        await this.focusConsole();
    }

    getConsoleWidth(): number {
        return this._consoleWidth;
    }

    setActivePositronConsoleSession(sessionId: string): void {
        const instance = this._consoleInstancesBySessionId.get(sessionId);
        if (!instance) {
            return;
        }
        this._setActivePositronConsoleInstance(instance);
    }

    deletePositronConsoleSession(sessionId: string): void {
        const instance = this._consoleInstancesBySessionId.get(sessionId);
        if (instance) {
            this._outputChannel.debug(`[PositronConsoleService] Deleting console: ${sessionId}`);
            this._consoleInstancesBySessionId.delete(sessionId);
            void this._consoleStateStore?.delete(sessionId);
            this._executionHistoryService?.deleteSessionHistory(sessionId);
            this._onDidDeletePositronConsoleInstanceEmitter.fire(instance);
            instance.dispose();

            // Update active if needed
            if (this._activeConsoleInstance === instance) {
                const replacement = this._findReplacementActiveConsoleInstance();
                if (replacement) {
                    this._activeConsoleInstance = undefined;
                    this._setActivePositronConsoleInstance(replacement);
                } else {
                    this._clearActivePositronConsoleInstance();
                }
            }
        }
    }

    async executeCode(
        languageId: string,
        sessionId: string | undefined,
        code: string,
        attribution: IConsoleCodeAttribution,
        focus: boolean,
        allowIncomplete: boolean = false,
        mode: RuntimeCodeExecutionMode = RuntimeCodeExecutionMode.Interactive,
        errorBehavior: RuntimeErrorBehavior = RuntimeErrorBehavior.Continue,
        executionId?: string,
        _documentUri?: vscode.Uri,
        executionMetadata?: Record<string, unknown>,
        observer?: ICodeExecutionObserver,
    ): Promise<string> {
        await this.revealConsole(!focus);

        const instance = await this._resolveConsoleInstance(languageId, sessionId, code);
        if (!instance) {
            throw new Error(
                `Could not find or create console for language ID ${languageId} (attempting to execute ${code})`,
            );
        }

        if (instance !== this._activeConsoleInstance) {
            this._setActivePositronConsoleInstance(instance);

            if (instance.attachedRuntimeSession) {
                this._sessionManager.foregroundSession = instance.attachedRuntimeSession;
            }
        }

        if (focus) {
            instance.focusInput();
        }

        const id = executionId ?? (observer ? randomUUID() : undefined);
        const observation =
            observer && id ? this._observeExecution(instance, id, observer) : undefined;
        try {
            await instance.enqueueCode(
                code,
                attribution,
                allowIncomplete,
                mode,
                errorBehavior,
                id,
                executionMetadata,
            );
        } catch (error) {
            observation?.fail(error instanceof Error ? error : new Error(getErrorMessage(error)));
            throw error;
        }

        return instance.sessionId;
    }

    private _observeExecution(
        instance: PositronConsoleInstance,
        id: string,
        observer: ICodeExecutionObserver,
    ) {
        const session = instance.attachedRuntimeSession;
        if (!session) {
            throw new Error('The Console is not attached to a runtime session.');
        }
        const subscriptions: vscode.Disposable[] = [];
        let settled = false;
        const finish = (error?: Error) => {
            if (settled) {
                return;
            }
            settled = true;
            subscriptions.forEach((subscription) => subscription.dispose());
            this._executionObservers.delete(disposable);
            if (error) {
                observer.onFailed?.(error);
            } else {
                observer.onFinished?.();
            }
        };
        const disposable = new vscode.Disposable(() => finish(new vscode.CancellationError()));
        this._executionObservers.add(disposable);
        subscriptions.push(
            session.onDidReceiveRuntimeMessageState((message) => {
                if (message.parent_id === id && String(message.state) === 'idle') {
                    finish();
                }
            }),
            session.onDidReceiveRuntimeMessageError((message) => {
                if (message.parent_id === id) {
                    const error = new Error(message.message);
                    error.name = message.name;
                    error.stack = message.traceback?.join('\n');
                    finish(error);
                }
            }),
            session.onDidEndSession(() =>
                finish(new Error('The runtime session ended before execution completed.')),
            ),
            instance.onDidAttachSession((attached) => {
                if (attached !== session) {
                    finish(new vscode.CancellationError());
                }
            }),
        );
        const cancelled = session.onDidCancelExecution?.((executionId) => {
            if (executionId === id) {
                finish(new vscode.CancellationError());
            }
        });
        if (cancelled) {
            subscriptions.push(cancelled);
        }
        return { fail: (error: Error) => finish(error) };
    }

    getConsoleInstance(sessionId: string): IPositronConsoleInstance | undefined {
        return this._consoleInstancesBySessionId.get(sessionId);
    }

    getLanguageInputHistory(languageId: string) {
        const debugging = !!vscode.debug.activeDebugSession;
        return (this._executionHistoryService?.getInputEntries(languageId) ?? []).filter(
            (entry) => (!!entry.debug && entry.debug !== 'inactive') === debugging,
        );
    }

    async flushPersistedState(): Promise<void> {
        await this._consoleStateStore?.flush();
        await this._executionHistoryService?.flush();
    }

    /**
     * Gets the serialized console state for a session (for reload restore).
     */
    getSerializedState(sessionId: string): SerializedConsoleState | undefined {
        const instance = this._consoleInstancesBySessionId.get(sessionId);
        const state = instance?.serializeState();
        return state && this._consoleStateStore
            ? this._consoleStateStore.prepareForTransport(state)
            : state;
    }

    /**
     * Reveals an execution in the console by its execution ID (1:1 Positron).
     */
    revealExecution(sessionId: string, executionId: string): void {
        const instance = this._consoleInstancesBySessionId.get(sessionId);
        if (!instance) {
            throw new Error(
                `Cannot reveal execution: no console instance found for session ID ${sessionId}.`,
            );
        }

        void this.revealConsole(true);
        const session = this._sessionManager.getSession(sessionId);
        if (session) {
            this._sessionManager.foregroundSession = session;
        }
        this.setActivePositronConsoleSession(sessionId);

        if (!instance.revealExecution(executionId)) {
            throw new Error(
                `Cannot reveal execution: execution ID ${executionId} not found in session ID ${sessionId}.`,
            );
        }
    }

    /**
     * Gets a clipboard representation of the console content (1:1 Positron).
     */
    getClipboardRepresentation(sessionId: string, commentPrefix: string): string {
        const instance = this._consoleInstancesBySessionId.get(sessionId);
        if (instance) {
            return instance.getClipboardRepresentation(commentPrefix);
        }
        return '';
    }

    dispose(): void {
        this._outputChannel.debug('[PositronConsoleService] Disposing...');
        this._restoreDiscardsInProgress.clear();
        for (const observer of [...this._executionObservers]) {
            observer.dispose();
        }

        // Dispose all console instances
        for (const instance of this._consoleInstancesBySessionId.values()) {
            instance.dispose();
        }
        this._consoleInstancesBySessionId.clear();

        // Dispose event emitters
        this._onDidStartPositronConsoleInstanceEmitter.dispose();
        this._onDidDeletePositronConsoleInstanceEmitter.dispose();
        this._onDidChangeActivePositronConsoleInstanceEmitter.dispose();
        this._onDidChangeConsoleWidthEmitter.dispose();
        this._onDidExecuteCodeEmitter.dispose();
        this._onDidChangeInputStateEmitter.dispose();
        this._onDidRevealExecutionEmitter.dispose();
        this._onDidChangePendingInputEmitter.dispose();

        // Dispose subscriptions
        this._disposables.forEach((d) => d.dispose());
    }
    //#endregion

    //#region Private Methods
    private async _revealConsole(preserveFocus: boolean = false): Promise<void> {
        if (this._consoleViewProvider?.reveal) {
            await this._consoleViewProvider.reveal(preserveFocus);
            return;
        }

        const view = this._consoleViewProvider?.view;

        if (view) {
            view.show(preserveFocus);
            return;
        }

        await vscode.commands.executeCommand(ViewCommands.consoleFocus, { preserveFocus });
    }

    private _setActivePositronConsoleInstance(instance: PositronConsoleInstance): void {
        if (instance === this._activeConsoleInstance) {
            return;
        }

        this._outputChannel.debug(
            `[PositronConsoleService] Setting active console: ${instance.sessionId}`,
        );
        this._activeConsoleInstance = instance;
        void this._consoleStateStore?.setActiveSessionId(instance.sessionId);
        this._onDidChangeActivePositronConsoleInstanceEmitter.fire(instance);
    }

    private _clearActivePositronConsoleInstance(): void {
        if (!this._activeConsoleInstance) {
            return;
        }

        this._outputChannel.debug('[PositronConsoleService] Clearing active console');
        this._activeConsoleInstance = undefined;
        void this._consoleStateStore?.setActiveSessionId(undefined);
        this._onDidChangeActivePositronConsoleInstanceEmitter.fire(undefined);
    }

    private _canRouteToConsoleInstance(
        instance: IPositronConsoleInstance | undefined,
    ): instance is PositronConsoleInstance {
        if (!instance) {
            return false;
        }

        if (instance.sessionMetadata.sessionMode !== LanguageRuntimeSessionMode.Console) {
            return false;
        }

        if (instance.runtimeAttached === false) {
            return false;
        }

        switch (instance.state) {
            case PositronConsoleState.Uninitialized:
            case PositronConsoleState.Disconnected:
            case PositronConsoleState.Exiting:
            case PositronConsoleState.Exited:
                return false;
            default:
                return true;
        }
    }

    private _describeConsoleInstance(instance: IPositronConsoleInstance): string {
        const state = instance.state ? String(instance.state).toLowerCase() : 'unknown';
        const attachment = instance.runtimeAttached === false ? 'detached' : 'attached';
        return `${state}, ${attachment}`;
    }

    private _findReplacementActiveConsoleInstance(): PositronConsoleInstance | undefined {
        const foregroundSessionId = this._sessionManager.foregroundSession?.sessionId;
        if (foregroundSessionId) {
            const foregroundInstance = this._consoleInstancesBySessionId.get(foregroundSessionId);
            if (this._canRouteToConsoleInstance(foregroundInstance)) {
                return foregroundInstance;
            }
        }

        return Array.from(this._consoleInstancesBySessionId.values())
            .filter((instance) => this._canRouteToConsoleInstance(instance))
            .sort(
                (a, b) => b.sessionMetadata.createdTimestamp - a.sessionMetadata.createdTimestamp,
            )[0];
    }

    private async _resolveConsoleInstance(
        languageId: string,
        sessionId: string | undefined,
        code: string,
    ): Promise<PositronConsoleInstance | undefined> {
        if (sessionId) {
            const existingInstance = this._consoleInstancesBySessionId.get(sessionId);
            if (!existingInstance) {
                throw new Error(
                    `Cannot execute code because the requested session ID ${sessionId} does not have a Positron console instance.`,
                );
            }

            if (existingInstance.runtimeMetadata.languageId !== languageId) {
                this._outputChannel.warn(
                    `Code is being executed in a console instance for language ` +
                        `${existingInstance.runtimeMetadata.languageId} (session ${sessionId}), not for requested language ${languageId}.`,
                );
            }

            if (!this._canRouteToConsoleInstance(existingInstance)) {
                throw new Error(
                    `Cannot execute code because the requested session ID ${sessionId} cannot accept code execution (${this._describeConsoleInstance(existingInstance)}).`,
                );
            }

            return existingInstance;
        }

        if (
            this._activeConsoleInstance?.runtimeMetadata.languageId === languageId &&
            this._canRouteToConsoleInstance(this._activeConsoleInstance)
        ) {
            return this._activeConsoleInstance;
        }

        const existingLanguageInstance = this._findConsoleInstanceForLanguage(languageId);
        if (existingLanguageInstance) {
            return existingLanguageInstance;
        }

        return this._startConsoleInstanceForLanguage(languageId, code);
    }

    private _findConsoleInstanceForLanguage(
        languageId: string,
    ): PositronConsoleInstance | undefined {
        return Array.from(this._consoleInstancesBySessionId.values())
            .sort((a, b) => b.sessionMetadata.createdTimestamp - a.sessionMetadata.createdTimestamp)
            .find(
                (instance) =>
                    instance.runtimeMetadata.languageId === languageId &&
                    this._canRouteToConsoleInstance(instance),
            );
    }

    private async _startConsoleInstanceForLanguage(
        languageId: string,
        code: string,
    ): Promise<PositronConsoleInstance | undefined> {
        const preferredRuntime = this._runtimeStartupService?.getPreferredRuntime(languageId);
        if (preferredRuntime) {
            const sessionId = await this._sessionManager.startNewRuntimeSession(
                preferredRuntime.runtimeId,
                preferredRuntime.runtimeName,
                LanguageRuntimeSessionMode.Console,
                undefined,
                `User executed code in language ${languageId}, and no running runtime session was found for the language.`,
                RuntimeStartMode.Starting,
                true,
            );
            return sessionId ? this._consoleInstancesBySessionId.get(sessionId) : undefined;
        }

        if (!this._sessionManager.getRuntimeProvider(languageId)) {
            throw new Error(
                `Cannot execute code because there is no registered runtime for the '${languageId}' language.`,
            );
        }

        this._outputChannel.debug(
            `[PositronConsoleService] No preferred runtime for ${languageId}; starting its registered provider`,
        );
        const session = await this._sessionManager.startConsoleSessionForLanguage(languageId);
        const instance = this._consoleInstancesBySessionId.get(session.sessionId);
        if (!instance) {
            throw new Error(`Console instance was not created for session ${session.sessionId}`);
        }

        if (instance.runtimeMetadata.languageId !== languageId) {
            throw new Error(
                `Started console session ${session.sessionId} for language ` +
                    `${instance.runtimeMetadata.languageId}, but ${languageId} was requested while executing ${code}.`,
            );
        }

        return instance;
    }

    private startPositronConsoleInstance(
        session: RuntimeSession,
        mode: SessionAttachMode,
        activate: boolean = false,
    ): PositronConsoleInstance {
        this._outputChannel.debug(
            `[PositronConsoleService] Starting console instance for: ${session.sessionId}`,
        );

        const instance = this._constructPositronConsoleInstance(
            session.sessionMetadata,
            session.runtimeMetadata,
        );

        // Restore persisted state (if any) before attaching the runtime
        this._consoleStateStore?.restore(instance, mode);

        // Start persistence tracking for this instance
        this._consoleStateStore?.bind(instance);

        // Attach session - RuntimeSession itself is the runtime session
        instance.attachRuntimeSession(session, mode);

        // Publish only after persisted hydration and runtime attachment have
        // produced one coherent initial model.
        this._publishPositronConsoleInstance(instance, activate);

        return instance;
    }

    private async _restorePositronConsoleInstances(): Promise<void> {
        if (!this._runtimeStartupService) {
            return;
        }

        try {
            const restoredSessions = (
                await this._runtimeStartupService.getRestoredSessions()
            ).filter((session) => this._shouldRestorePositronConsole(session));
            const persistedActiveSessionId = this._consoleStateStore?.getActiveSessionId();
            const activeSessionId = !this._activeConsoleInstance
                ? restoredSessions.some(
                      (session) => session.metadata.sessionId === persistedActiveSessionId,
                  )
                    ? persistedActiveSessionId
                    : restoredSessions[0]?.metadata.sessionId
                : undefined;

            for (const session of restoredSessions) {
                if (this._consoleInstancesBySessionId.has(session.metadata.sessionId)) {
                    continue;
                }

                this._restorePositronConsole(
                    session,
                    session.metadata.sessionId === activeSessionId,
                );
            }
        } catch (error) {
            this._outputChannel.error(
                `[PositronConsoleService] Failed to restore console instances: ${getErrorMessage(error)}`,
            );
        }
    }

    private _shouldRestorePositronConsole(session: SerializedSessionMetadata): boolean {
        return (
            session.metadata.sessionMode === LanguageRuntimeSessionMode.Console ||
            session.hasConsole === true
        );
    }

    private _restorePositronConsole(
        session: SerializedSessionMetadata,
        activate: boolean,
    ): PositronConsoleInstance {
        const sessionMetadata = {
            ...session.metadata,
            sessionName:
                session.sessionName ||
                session.metadata.sessionName ||
                session.runtimeMetadata.runtimeName,
            workingDirectory: session.workingDirectory ?? session.metadata.workingDirectory,
        };
        const instance = this._constructPositronConsoleInstance(
            sessionMetadata,
            session.runtimeMetadata,
        );

        // ConsoleState is the canonical transcript/metadata restore source.
        // ExecutionHistory is only a lossy legacy fallback when no ConsoleState
        // exists; a non-empty history must never suppress prompt/cwd/settings.
        const legacyState = this._consoleStateStore?.restore(
            instance,
            SessionAttachMode.Reconnecting,
        );
        const executionEntries =
            this._executionHistoryService?.getExecutionEntries(instance.sessionId) ?? [];
        if (legacyState) {
            this._executionHistoryService?.restoreLegacyExecutionEntries(
                instance.sessionId,
                legacyState,
            );
        } else if (executionEntries.length > 0) {
            instance.replayExecutions(executionEntries);
        }
        this._consoleStateStore?.bind(instance);
        this._publishPositronConsoleInstance(instance, activate);
        return instance;
    }

    /**
     * Backward-compatible test/helper entry point. Production restore paths
     * use construct/hydrate/publish explicitly so no consumer observes an
     * empty pre-hydration instance.
     */
    private _createPositronConsoleInstance(
        sessionMetadata: RuntimeSession['sessionMetadata'],
        runtimeMetadata: RuntimeSession['runtimeMetadata'],
        activate: boolean,
    ): PositronConsoleInstance {
        const instance = this._constructPositronConsoleInstance(sessionMetadata, runtimeMetadata);
        this._publishPositronConsoleInstance(instance, activate);
        return instance;
    }

    private _constructPositronConsoleInstance(
        sessionMetadata: RuntimeSession['sessionMetadata'],
        runtimeMetadata: RuntimeSession['runtimeMetadata'],
    ): PositronConsoleInstance {
        const instance = new PositronConsoleInstance(
            sessionMetadata,
            runtimeMetadata,
            this._outputChannel,
            this._errorFollowupService,
            this._executionHistoryService,
        );

        instance.setWidthInChars(this._consoleWidth);
        instance.setScrollbackSize(this._scrollbackSize);

        this._disposables.push(
            instance.onDidExecuteCode((event) => {
                this._onDidExecuteCodeEmitter.fire(event);
            }),
            instance.onDidChangeInputState((event) => {
                this._onDidChangeInputStateEmitter.fire({
                    sessionId: instance.sessionId,
                    executionId: event.executionId,
                    state: event.state,
                });
            }),
            instance.onDidRevealExecution((executionId) => {
                this._onDidRevealExecutionEmitter.fire({
                    sessionId: instance.sessionId,
                    executionId,
                });
            }),
            instance.onDidChangePendingInput((event) => {
                this._onDidChangePendingInputEmitter.fire({
                    sessionId: instance.sessionId,
                    code: event.code,
                    inputPrompt: event.inputPrompt,
                });
            }),
        );

        return instance;
    }

    private _publishPositronConsoleInstance(
        instance: PositronConsoleInstance,
        activate: boolean,
    ): void {
        const existing = this._consoleInstancesBySessionId.get(instance.sessionId);
        if (existing && existing !== instance) {
            instance.dispose();
            return;
        }
        if (existing === instance) {
            if (activate) {
                this._setActivePositronConsoleInstance(instance);
            }
            return;
        }

        this._consoleInstancesBySessionId.set(instance.sessionId, instance);
        this._onDidStartPositronConsoleInstanceEmitter.fire(instance);

        if (activate) {
            this._setActivePositronConsoleInstance(instance);
        }
    }

    private _getConfiguredScrollbackSize(): number {
        const value = vscode.workspace
            .getConfiguration(CoreConfigurationSections.supervisor)
            .get<number>('console.scrollbackSize');
        return typeof value === 'number' && Number.isFinite(value)
            ? Math.max(1000, Math.min(20000, Math.floor(value)))
            : 10000;
    }

    /**
     * Updates console width and notifies listeners.
     */
    setConsoleWidth(width: number): void {
        if (this._consoleWidth !== width) {
            this._consoleWidth = width;
            this._onDidChangeConsoleWidthEmitter.fire(width);

            // Update all instances
            for (const instance of this._consoleInstancesBySessionId.values()) {
                instance.setWidthInChars(width);
            }
        }
    }

    private _subscribeToRuntimeEvents(): void {
        this._disposables.push(
            this._sessionManager.onDidReceiveRuntimeEvent((runtimeEvent) => {
                const instance = this._consoleInstancesBySessionId.get(runtimeEvent.session_id);
                if (!instance) {
                    return;
                }

                switch (runtimeEvent.event.name) {
                    case UiFrontendEvent.PromptState:
                        instance.handlePromptStateChange(
                            (runtimeEvent.event.data ?? {}) as Partial<PromptStateEvent>,
                        );
                        break;
                    case UiFrontendEvent.WorkingDirectory:
                        instance.handleWorkingDirectoryChange(
                            (runtimeEvent.event.data ?? {}) as Partial<WorkingDirectoryEvent>,
                        );
                        break;
                }
            }),
        );
    }
    //#endregion
}
