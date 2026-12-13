import { getErrorMessage, formatErrorForLogging } from '../shared/errors';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import {
    dispatchStructuredLog,
    formatLogContext,
    truncateStructuredMessage,
} from '../logging/logSinks';
import {
    type LanguageRuntimeDynState,
    type ICodeExecutionAttribution,
    type RuntimeProtocolMessage,
    type LanguageRuntimeMetadata,
    type JupyterKernelSpec,
    type IRuntimeSessionMetadata,
    type ILanguageLsp,
    type ILanguageLspFactory,
    type ILanguageConsoleLspConfiguration,
    type ILanguageRuntimeClientInstance,
    type RuntimeSessionOutputChannel,
    type Utf8Location,
    LanguageRuntimeClientType,
    LanguageLspState,
} from '../api';
import {
    DapComm,
    EvaluateCodeResult,
    JupyterKernelExtra,
    JupyterLanguageRuntimeSession,
    RuntimeLaunchInfo,
} from '../supervisor/positron-supervisor';
import {
    RuntimeState,
    RuntimeCodeFragmentStatus,
    LanguageRuntimeInfo,
    LanguageRuntimeExit,
    RuntimeResourceUsage,
    type LanguageRuntimeMessage,
    type LanguageRuntimeMessageCommClosed,
    type LanguageRuntimeMessageCommData,
    type LanguageRuntimeMessageCommOpen,
    type LanguageRuntimeStream,
    type LanguageRuntimeInput,
    type LanguageRuntimeError as LanguageRuntimeErrorMessage,
    type LanguageRuntimeOutput,
    type LanguageRuntimeResult,
    type LanguageRuntimeState,
    type LanguageRuntimePrompt,
    type LanguageRuntimeClearOutput,
    type LanguageRuntimeUpdateOutput,
    type LanguageRuntimeMessageIPyWidget,
    type LanguageRuntimeDebugEvent,
    type LanguageRuntimeDebugReply,
    LanguageRuntimeMessageType,
    RuntimeClientType as InternalRuntimeClientType,
    RuntimeClientState,
    RuntimeExitReason,
    RuntimeCodeExecutionMode,
    RuntimeErrorBehavior,
    RuntimeOnlineState,
    LanguageRuntimeSessionChannel,
} from '../internal/runtimeTypes';
import { RuntimeClientManager } from './runtimeClientManager';
import { LocalSupervisorApi } from './localSupervisor';
import {
    inferPositronOutputKind,
    type LanguageRuntimeOutputWithKind,
    type LanguageRuntimeResultWithKind,
    type LanguageRuntimeUpdateOutputWithKind,
} from './runtimeOutputKind';
import { PositronUiComm, UiParam } from './comms/positronUiComm';
import {
    QueuedRuntimeEvent,
    QueuedRuntimeMessageEvent,
    QueuedRuntimeStateEvent,
} from './runtimeMessageEnvelope';
import type { PlotRenderSettings } from './comms/positronPlotComm';
import { ExtHostLanguageRuntimeSessionAdapter } from './extHostLanguageRuntimeSessionAdapter';

export interface LanguageRuntimeStartupFailure {
    message: string;
    details: string;
    exitCode?: number;
}

function toLanguageRuntimeStartupFailure(error: unknown): LanguageRuntimeStartupFailure {
    if (error instanceof Error) {
        const errorWithMetadata = error as Error & {
            details?: unknown;
            exitCode?: unknown;
            errors?: unknown[];
        };
        const details: string[] = [];

        if (
            typeof errorWithMetadata.details === 'string' &&
            errorWithMetadata.details.trim().length > 0
        ) {
            details.push(errorWithMetadata.details.trim());
        }

        if (Array.isArray(errorWithMetadata.errors) && errorWithMetadata.errors.length > 0) {
            details.push(
                errorWithMetadata.errors.map((entry) => formatErrorForLogging(entry)).join('\n\n'),
            );
        }

        if (typeof error.stack === 'string' && error.stack.trim().length > 0) {
            details.push(error.stack.trim());
        }

        return {
            message: error.message || error.name || getErrorMessage(error),
            details: details.join('\n\n'),
            exitCode:
                typeof errorWithMetadata.exitCode === 'number'
                    ? errorWithMetadata.exitCode
                    : undefined,
        };
    }

    return {
        message: getErrorMessage(error),
        details: '',
        exitCode: undefined,
    };
}

class NullLanguageLsp implements ILanguageLsp {
    readonly state = LanguageLspState.Stopped;
    readonly statementRangeProvider = undefined;
    readonly helpTopicProvider = undefined;

    async activate(): Promise<void> {
        return;
    }

    async deactivate(): Promise<void> {
        return;
    }

    async wait(): Promise<boolean> {
        return false;
    }

    showOutput(): void {
        return;
    }

    dispose(): void {
        return;
    }
}

export interface RuntimeSessionProvisioningOptions {
    localSupervisor?: LocalSupervisorApi;
    kernelSpec?: JupyterKernelSpec;
    kernelExtra?: JupyterKernelExtra;
    dynState?: LanguageRuntimeDynState;
    lspGeneration?: number;
    setWorkingDirectory?: (workingDirectory: string) => Promise<void>;
}

/**
 * Represents an active runtime session.
 * Wraps a JupyterLanguageRuntimeSession from positron-supervisor.
 */
export class RuntimeSession implements vscode.Disposable {
    private _lastUsed = 0;
    private readonly _stateEmitter = new vscode.EventEmitter<RuntimeState>();
    private readonly _exitEmitter = new vscode.EventEmitter<LanguageRuntimeExit>();
    private readonly _cancelExecutionEmitter = new vscode.EventEmitter<string>();
    private readonly _interruptIdleEmitter = new vscode.EventEmitter<void>();
    private readonly _pendingExecutionIds = new Set<string>();
    private readonly _executionCodeLocations = new Map<string, Utf8Location>();
    private readonly _startupCompleteEmitter = new vscode.EventEmitter<LanguageRuntimeInfo>();
    private readonly _startupFailureEmitter =
        new vscode.EventEmitter<LanguageRuntimeStartupFailure>();
    private readonly _workingDirectoryEmitter = new vscode.EventEmitter<string>();
    private readonly _clientManagerEmitter = new vscode.EventEmitter<RuntimeClientManager>();
    private readonly _resourceUsageEmitter = new vscode.EventEmitter<RuntimeResourceUsage>();
    private readonly _setWorkingDirectoryHandler:
        ((workingDirectory: string) => Promise<void>) | undefined;
    private readonly _onDidReceiveRuntimeMessageEmitter =
        new vscode.EventEmitter<RuntimeProtocolMessage>();

    // Typed emitters (1:1 Positron mainThreadLanguageRuntime)
    private readonly _onDidReceiveRuntimeMessageStreamEmitter =
        new vscode.EventEmitter<LanguageRuntimeStream>();
    private readonly _onDidReceiveRuntimeMessageInputEmitter =
        new vscode.EventEmitter<LanguageRuntimeInput>();
    private readonly _onDidReceiveRuntimeMessageErrorEmitter =
        new vscode.EventEmitter<LanguageRuntimeErrorMessage>();
    private readonly _onDidReceiveRuntimeMessageOutputEmitter =
        new vscode.EventEmitter<LanguageRuntimeOutputWithKind>();
    private readonly _onDidReceiveRuntimeMessageResultEmitter =
        new vscode.EventEmitter<LanguageRuntimeResultWithKind>();
    private readonly _onDidReceiveRuntimeMessageStateEmitter =
        new vscode.EventEmitter<LanguageRuntimeState>();
    private readonly _onDidReceiveRuntimeMessagePromptEmitter =
        new vscode.EventEmitter<LanguageRuntimePrompt>();
    private readonly _onDidReceiveRuntimeMessageClearOutputEmitter =
        new vscode.EventEmitter<LanguageRuntimeClearOutput>();
    private readonly _onDidReceiveRuntimeMessageUpdateOutputEmitter =
        new vscode.EventEmitter<LanguageRuntimeUpdateOutputWithKind>();
    private readonly _onDidReceiveRuntimeMessageIPyWidgetEmitter =
        new vscode.EventEmitter<LanguageRuntimeMessageIPyWidget>();
    private readonly _onDidReceiveRuntimeMessageDebugEventEmitter =
        new vscode.EventEmitter<LanguageRuntimeDebugEvent>();
    private readonly _onDidReceiveRuntimeMessageDebugReplyEmitter =
        new vscode.EventEmitter<LanguageRuntimeDebugReply>();
    private readonly _disposables: vscode.Disposable[] = [];

    private _state: RuntimeState = RuntimeState.Uninitialized;
    private _kernel: JupyterLanguageRuntimeSession | undefined;
    private _clientManager: RuntimeClientManager | undefined;
    private _extHostRuntimeSessionAdapter: ExtHostLanguageRuntimeSessionAdapter | undefined;
    private _workingDirectory: string | undefined;
    private _pendingConsoleWidthInChars: number | undefined;
    private _applyingConsoleWidthPromise: Promise<void> | undefined;
    private readonly _created = Date.now();
    private readonly _localSupervisor: LocalSupervisorApi | undefined;
    private readonly _kernelSpec: JupyterKernelSpec | undefined;
    private readonly _kernelExtra: JupyterKernelExtra | undefined;
    private _disposed = false;
    private _detachingForExtensionHostShutdown = false;
    private _unconfirmedShutdown = false;
    private _offlineExitReason?: RuntimeExitReason;

    /** Event clock of the last processed runtime event. */
    private _eventClock = 0;

    /** Monotonic counter used when stamping incoming runtime events. */
    private _nextEventClock = 0;

    /** Queue of runtime events waiting to be processed. */
    private _eventQueue: QueuedRuntimeEvent[] = [];

    /** Deferred queue processing timer for out-of-order tolerance. */
    private _eventQueueTimer: ReturnType<typeof setTimeout> | undefined;

    // LSP/DAP support (from positron-r)
    private _lsp: ILanguageLsp;
    private _lspFactory: ILanguageLspFactory | undefined;
    private _supportsLsp: boolean;
    private _boundLspGeneration: number;
    private _dapComm?: Promise<DapComm>;
    private _lspActivationPromise?: Promise<void>;
    /**
     * Whether a language/session manager currently owns this session's LSP.
     * This is deliberately independent of the global UI foreground session:
     * Positron keeps one console LSP per language while only one session is
     * shown in the foreground at a time.
     */
    private _lspRequestedActive = false;
    private _lspStartingPromise: Promise<number> = Promise.resolve(0);
    private _lspClientId?: string;
    private readonly _lspClientsByKernel = new WeakMap<
        JupyterLanguageRuntimeSession,
        Set<string>
    >();
    private _lspTransportKind: 'serverComm' | undefined;
    private readonly _consoleLspConfigurationEmitter = new vscode.EventEmitter<void>();
    readonly onDidChangeConsoleLspConfiguration = this._consoleLspConfigurationEmitter.event;
    public dynState: LanguageRuntimeDynState;

    // Flag to indicate if this session is the foreground (active) session
    private _isForeground: boolean = false;

    readonly onDidChangeRuntimeState = this._stateEmitter.event;
    readonly onDidEndSession = this._exitEmitter.event;
    readonly onDidCancelExecution = this._cancelExecutionEmitter.event;
    readonly onDidConfirmInterruptIdle = this._interruptIdleEmitter.event;
    readonly onDidCompleteStartup = this._startupCompleteEmitter.event;
    readonly onDidEncounterStartupFailure = this._startupFailureEmitter.event;
    readonly onDidChangeWorkingDirectory = this._workingDirectoryEmitter.event;
    readonly onDidCreateClientManager = this._clientManagerEmitter.event;
    readonly onDidUpdateResourceUsage = this._resourceUsageEmitter.event;
    readonly onDidReceiveRuntimeMessage = this._onDidReceiveRuntimeMessageEmitter.event;

    // Typed events (1:1 Positron mainThreadLanguageRuntime)
    readonly onDidReceiveRuntimeMessageStream = this._onDidReceiveRuntimeMessageStreamEmitter.event;
    readonly onDidReceiveRuntimeMessageInput = this._onDidReceiveRuntimeMessageInputEmitter.event;
    readonly onDidReceiveRuntimeMessageError = this._onDidReceiveRuntimeMessageErrorEmitter.event;
    readonly onDidReceiveRuntimeMessageOutput = this._onDidReceiveRuntimeMessageOutputEmitter.event;
    readonly onDidReceiveRuntimeMessageResult = this._onDidReceiveRuntimeMessageResultEmitter.event;
    readonly onDidReceiveRuntimeMessageState = this._onDidReceiveRuntimeMessageStateEmitter.event;
    readonly onDidReceiveRuntimeMessagePrompt = this._onDidReceiveRuntimeMessagePromptEmitter.event;
    readonly onDidReceiveRuntimeMessageClearOutput =
        this._onDidReceiveRuntimeMessageClearOutputEmitter.event;
    readonly onDidReceiveRuntimeMessageUpdateOutput =
        this._onDidReceiveRuntimeMessageUpdateOutputEmitter.event;
    readonly onDidReceiveRuntimeMessageIPyWidget =
        this._onDidReceiveRuntimeMessageIPyWidgetEmitter.event;
    readonly onDidReceiveRuntimeMessageDebugEvent =
        this._onDidReceiveRuntimeMessageDebugEventEmitter.event;
    readonly onDidReceiveRuntimeMessageDebugReply =
        this._onDidReceiveRuntimeMessageDebugReplyEmitter.event;

    constructor(
        readonly sessionId: string,
        readonly runtimeMetadata: LanguageRuntimeMetadata,
        readonly sessionMetadata: IRuntimeSessionMetadata,
        private readonly _logChannel: vscode.LogOutputChannel,
        sessionName?: string,
        lspFactory?: ILanguageLspFactory,
        provisioning?: RuntimeSessionProvisioningOptions,
    ) {
        this._localSupervisor = provisioning?.localSupervisor;
        this._kernelSpec = provisioning?.kernelSpec;
        this._kernelExtra = provisioning?.kernelExtra;
        this._setWorkingDirectoryHandler = provisioning?.setWorkingDirectory;

        // Set the initial dynamic state
        this.dynState = provisioning?.dynState ?? {
            sessionName: sessionName || runtimeMetadata.runtimeName,
            continuationPrompt: '+',
            inputPrompt: '>',
            busy: false,
            currentWorkingDirectory: undefined,
        };
        this._workingDirectory = this.dynState.currentWorkingDirectory;

        // Initialize LSP and services queue
        this._lspFactory = lspFactory;
        this._supportsLsp = !!lspFactory;
        this._boundLspGeneration = provisioning?.lspGeneration ?? 0;
        this._lsp =
            lspFactory?.create(runtimeMetadata, sessionMetadata, this.dynState, this._logChannel) ??
            new NullLanguageLsp();
        this._disposables.push(this._stateEmitter);
        this._disposables.push(this._exitEmitter);
        this._disposables.push(this._cancelExecutionEmitter);
        this._disposables.push(this._interruptIdleEmitter);
        this._disposables.push(this._startupCompleteEmitter);
        this._disposables.push(this._startupFailureEmitter);
        this._disposables.push(this._workingDirectoryEmitter);
        this._disposables.push(this._clientManagerEmitter);
        this._disposables.push(this._resourceUsageEmitter);
        this._disposables.push(this._onDidReceiveRuntimeMessageEmitter);
        // Typed emitters
        this._disposables.push(this._onDidReceiveRuntimeMessageStreamEmitter);
        this._disposables.push(this._onDidReceiveRuntimeMessageInputEmitter);
        this._disposables.push(this._onDidReceiveRuntimeMessageErrorEmitter);
        this._disposables.push(this._onDidReceiveRuntimeMessageOutputEmitter);
        this._disposables.push(this._onDidReceiveRuntimeMessageResultEmitter);
        this._disposables.push(this._onDidReceiveRuntimeMessageStateEmitter);
        this._disposables.push(this._onDidReceiveRuntimeMessagePromptEmitter);
        this._disposables.push(this._onDidReceiveRuntimeMessageClearOutputEmitter);
        this._disposables.push(this._onDidReceiveRuntimeMessageUpdateOutputEmitter);
        this._disposables.push(this._onDidReceiveRuntimeMessageIPyWidgetEmitter);
        this._disposables.push(this._onDidReceiveRuntimeMessageDebugEventEmitter);
        this._disposables.push(this._onDidReceiveRuntimeMessageDebugReplyEmitter);
    }

    /**
     * Logs a message to the output channel.
     * Follows Positron's KallichoreSession.log() pattern:
     * - Prefixes with short session ID (e.g., "r-5c0060c7")
     * - Truncates messages over 2048 characters
     * - Dispatches to appropriate log level method
     *
     * @param msg The message to log
     * @param logLevel The log level (default: Debug)
     */
    public log(msg: string, logLevel?: vscode.LogLevel): void {
        if (this._kernel?.emitJupyterLog) {
            this._kernel.emitJupyterLog(msg, logLevel);
            return;
        }

        dispatchStructuredLog(
            this._logChannel,
            formatLogContext('RuntimeSession', truncateStructuredMessage(msg), {
                session: this.sessionId,
            }),
            logLevel,
        );
    }

    /** Routes language-owned session lifecycle events to the session Supervisor channel. */
    emitLog(message: string, level: vscode.LogLevel = vscode.LogLevel.Info): void {
        this.log(message, level);
    }

    /**
     * Gets the current runtime state
     */
    get state(): RuntimeState {
        return this._state;
    }

    /** Retain recovery metadata until a requested shutdown has been confirmed. */
    get hasUnconfirmedShutdown(): boolean {
        return this._unconfirmedShutdown && this._state !== RuntimeState.Exited;
    }

    /** Only an owned kernel waiting for reconnection belongs in recovery state. */
    get isDisconnected(): boolean {
        if (this._state !== RuntimeState.Offline) {
            return false;
        }
        if (this._offlineExitReason !== undefined) {
            // A transfer hands ownership to another window.
            return this._offlineExitReason === RuntimeExitReason.ExtensionHost;
        }
        const connection = this._localSupervisor?.getSessionConnectionInfo(this.sessionId);
        return !!connection && (connection.canReconnect || connection.reconnecting);
    }

    get created(): number {
        return this._created;
    }

    get lastUsed(): number {
        return this._lastUsed;
    }

    restoreLastUsed(lastUsed: number): void {
        this._lastUsed = Math.max(this._lastUsed, lastUsed);
    }

    get metadata(): IRuntimeSessionMetadata {
        return this.sessionMetadata;
    }

    /**
     * Gets the RuntimeClientManager for comm handling.
     * Used by ConsoleViewProvider to route comm messages.
     */
    get clientManager(): RuntimeClientManager | undefined {
        return this._clientManager;
    }

    /**
     * Gets the attached kernel session for compatibility paths that need the
     * Positron-facing runtime session surface.
     */
    get kernelSession(): JupyterLanguageRuntimeSession | undefined {
        return this._kernel;
    }

    /**
     * Gets the last known working directory for the session.
     */
    get workingDirectory(): string | undefined {
        return this._workingDirectory;
    }

    getRuntimeState(): RuntimeState {
        return this._state;
    }

    /**
     * Gets the transport currently used for LSP startup.
     * Exposed for diagnostics and tests.
     */
    get lspTransportKind(): 'serverComm' | undefined {
        return this._lspTransportKind;
    }

    /**
     * Updates the current working directory and fires the change event.
     * Called when receiving working_directory update from UI comm.
     *
     * @param directory The new working directory path
     */
    updateWorkingDirectory(directory: string): void {
        this._workingDirectory = directory;
        this.dynState.currentWorkingDirectory = directory;
        // The kernel has its own copy of the dynamic state for reverse UI requests.
        if (this._kernel?.dynState) {
            this._kernel.dynState.currentWorkingDirectory = directory;
        }
        this.log(`Working directory changed: ${directory}`, vscode.LogLevel.Debug);
        this._workingDirectoryEmitter.fire(directory);
    }

    /**
     * Updates the user-visible session name in both metadata and dynamic state.
     */
    updateSessionName(sessionName: string): void {
        this.sessionMetadata.sessionName = sessionName;
        this.dynState.sessionName = sessionName;

        if (this._kernel && typeof this._kernel.updateSessionName === 'function') {
            this._kernel.updateSessionName(sessionName);
        }
    }

    /**
     * Attaches the underlying Jupyter kernel session
     */
    attachKernel(kernel: JupyterLanguageRuntimeSession): void {
        if (this._disposed) {
            throw new vscode.CancellationError();
        }
        this._kernel = kernel;
        this.log(`Kernel attached`, vscode.LogLevel.Info);

        // Create the RuntimeClientManager for Positron client (comm) management
        this._clientManager = new RuntimeClientManager(kernel, this._logChannel);
        this._extHostRuntimeSessionAdapter = new ExtHostLanguageRuntimeSessionAdapter(
            this,
            kernel,
            this._clientManager,
            () => this.nextEventClock(),
        );
        this._disposables.push(this._clientManager);
        this._disposables.push(this._extHostRuntimeSessionAdapter);
        this._clientManagerEmitter.fire(this._clientManager);
        if (this._disposed) {
            return;
        }

        // Track previous state for state transition logging
        let previousState = this._state;

        // Forward events
        if (kernel.onDidConfirmInterruptIdle) {
            this._disposables.push(
                kernel.onDidConfirmInterruptIdle(() => this._interruptIdleEmitter.fire()),
            );
        }
        this._disposables.push(
            kernel.onDidChangeRuntimeState((state) => {
                // Positron-style state logging: State: idle => busy (reason)
                this.log(`State: ${previousState} => ${state}`, vscode.LogLevel.Debug);
                previousState = state;
                this._offlineExitReason = undefined;
                this._state = state;

                const clock = this.nextEventClock();
                this.emitState(clock, state);

                // Ensure Positron clients when kernel reaches Ready.
                // Do not trigger on every Idle transition; initializeClients() may
                // call comm_info_request, which itself produces busy/idle transitions.
                if (state === RuntimeState.Ready) {
                    this._initializeClientsAsync();
                }
            }),
        );

        this._disposables.push(
            kernel.onDidEndSession((exit) => {
                this._offlineExitReason = exit.reason;
                this._pendingExecutionIds.clear();
                this.log(
                    `Session ended: exit_code=${exit.exit_code}, reason=${exit.reason}`,
                    vscode.LogLevel.Info,
                );

                const dapComm = this._dapComm;
                void Promise.all([this.deactivateLsp(), dapComm?.then((dap) => dap.dispose())])
                    .catch((error) => {
                        this.log(
                            `Failed to clean up session services after runtime end: ${getErrorMessage(error)}`,
                            vscode.LogLevel.Warning,
                        );
                    })
                    .finally(() => {
                        if (this._dapComm === dapComm) {
                            this._dapComm = undefined;
                        }
                    });

                if (
                    exit.reason === RuntimeExitReason.ExtensionHost ||
                    exit.reason === RuntimeExitReason.Transferred
                ) {
                    this._state = RuntimeState.Offline;
                    this._stateEmitter.fire(this._state);
                }

                this._exitEmitter.fire(exit);
            }),
        );

        // Forward resource usage updates if provided by the kernel.
        if (kernel.onDidUpdateResourceUsage) {
            this._disposables.push(
                kernel.onDidUpdateResourceUsage((usage) => {
                    this._resourceUsageEmitter.fire(usage);
                }),
            );
        }
    }

    /**
     * Gets the next monotonically increasing runtime event clock value.
     */
    nextEventClock(): number {
        this._nextEventClock += 1;
        return this._nextEventClock;
    }

    handleRuntimeMessage(message: LanguageRuntimeMessage, handled: boolean): void {
        const event = new QueuedRuntimeMessageEvent(message.event_clock, handled, message);
        this.addToEventQueue(event);
    }

    emitState(clock: number, state: RuntimeState): void {
        const event = new QueuedRuntimeStateEvent(clock, state);
        this.addToEventQueue(event);
    }

    emitRuntimeMessage<T extends LanguageRuntimeMessage>(message: T): boolean {
        return this._extHostRuntimeSessionAdapter?.handleRuntimeMessage(message) ?? false;
    }

    /**
     * Adds an event to the runtime queue and processes/debounces queue delivery.
     */
    private addToEventQueue(event: QueuedRuntimeEvent): void {
        const clock = event.clock;

        if (clock <= this._eventClock) {
            this.log(
                `Received stale '${event.summary()}' at tick ${clock}; current tick is ${this._eventClock}`,
                vscode.LogLevel.Warning,
            );
            if (event instanceof QueuedRuntimeMessageEvent) {
                this.processMessage(event.message);
            }
            return;
        }

        this._eventQueue.push(event);
        this._eventQueue.sort((a, b) => a.clock - b.clock);
        this.processEventQueue();
    }

    /**
     * Processes queued runtime events in event_clock order.
     */
    private processEventQueue(): void {
        if (this._eventQueueTimer) {
            clearTimeout(this._eventQueueTimer);
            this._eventQueueTimer = undefined;
        }

        if (this._eventQueue.length > 1) {
            this.log(
                `Queued runtime event clocks: ${this._eventQueue.map((event) => event.clock).join(', ')}`,
                vscode.LogLevel.Info,
            );
        }

        while (this._eventQueue.length > 0) {
            const event = this._eventQueue[0];
            if (this._eventClock !== 0 && event.clock !== this._eventClock + 1) {
                break;
            }

            this._eventQueue.shift();
            this._eventClock = event.clock;
            this.handleQueuedEvent(event);
        }

        if (this._eventQueue.length === 0) {
            return;
        }

        const nextEvent = this._eventQueue[0];
        this.log(
            `Deferring '${nextEvent.summary()}' at tick ${nextEvent.clock}; waiting for tick ${this._eventClock + 1}`,
            vscode.LogLevel.Info,
        );
        this._eventQueueTimer = setTimeout(() => {
            this._eventQueueTimer = undefined;
            const firstEvent = this._eventQueue[0];
            if (!firstEvent) {
                return;
            }

            this.log(
                `Runtime event tick ${this._eventClock + 1} did not arrive; resuming at tick ${firstEvent.clock}`,
                vscode.LogLevel.Warning,
            );
            this._eventClock = firstEvent.clock - 1;
            this.processEventQueue();
        }, 250);
    }

    /**
     * Handles an individual queued runtime event.
     */
    private handleQueuedEvent(event: QueuedRuntimeEvent): void {
        if (event instanceof QueuedRuntimeMessageEvent) {
            if (!event.handled) {
                this.processMessage(event.message);
            }
            return;
        }

        if (event instanceof QueuedRuntimeStateEvent) {
            this._stateEmitter.fire(event.state);
        }
    }

    /**
     * Dispatches a runtime message to typed event emitters.
     * (1:1 Positron mainThreadLanguageRuntime.processMessage)
     */
    private processMessage(message: LanguageRuntimeMessage): void {
        this._onDidReceiveRuntimeMessageEmitter.fire(message as RuntimeProtocolMessage);
        switch (message.type) {
            case LanguageRuntimeMessageType.Stream:
                this._onDidReceiveRuntimeMessageStreamEmitter.fire(
                    message as LanguageRuntimeStream,
                );
                break;
            case LanguageRuntimeMessageType.Input:
                this._onDidReceiveRuntimeMessageInputEmitter.fire(message as LanguageRuntimeInput);
                break;
            case LanguageRuntimeMessageType.Error:
                this._onDidReceiveRuntimeMessageErrorEmitter.fire(
                    message as LanguageRuntimeErrorMessage,
                );
                break;
            case LanguageRuntimeMessageType.Output:
                this.emitRuntimeMessageOutput(message as LanguageRuntimeOutput);
                break;
            case LanguageRuntimeMessageType.Result:
                this.emitRuntimeMessageResult(message as LanguageRuntimeResult);
                break;
            case LanguageRuntimeMessageType.State:
                if ((message as LanguageRuntimeState).state === RuntimeOnlineState.Idle) {
                    this._pendingExecutionIds.delete(message.parent_id);
                }
                if (this._clientManager) {
                    this._clientManager.updatePendingRpcState(message as LanguageRuntimeState);
                }
                this._onDidReceiveRuntimeMessageStateEmitter.fire(message as LanguageRuntimeState);
                break;
            case LanguageRuntimeMessageType.Prompt:
                this._onDidReceiveRuntimeMessagePromptEmitter.fire(
                    message as LanguageRuntimePrompt,
                );
                break;
            case LanguageRuntimeMessageType.ClearOutput:
                this._onDidReceiveRuntimeMessageClearOutputEmitter.fire(
                    message as LanguageRuntimeClearOutput,
                );
                break;
            case LanguageRuntimeMessageType.UpdateOutput:
                this.emitRuntimeMessageUpdateOutput(message as LanguageRuntimeUpdateOutput);
                break;
            case LanguageRuntimeMessageType.IPyWidget:
                this._onDidReceiveRuntimeMessageIPyWidgetEmitter.fire(
                    message as LanguageRuntimeMessageIPyWidget,
                );
                break;
            case LanguageRuntimeMessageType.CommOpen:
                this._clientManager?.openClientInstance(message as LanguageRuntimeMessageCommOpen);
                break;
            case LanguageRuntimeMessageType.CommData:
                this._clientManager?.emitDidReceiveClientMessage(
                    message as LanguageRuntimeMessageCommData,
                );
                break;
            case LanguageRuntimeMessageType.CommClosed:
                this._clientManager?.emitClientState(
                    (message as LanguageRuntimeMessageCommClosed).comm_id,
                    RuntimeClientState.Closed,
                );
                break;
            case LanguageRuntimeMessageType.DebugEvent:
                this._onDidReceiveRuntimeMessageDebugEventEmitter.fire(
                    message as LanguageRuntimeDebugEvent,
                );
                break;
            case LanguageRuntimeMessageType.DebugReply:
                this._onDidReceiveRuntimeMessageDebugReplyEmitter.fire(
                    message as LanguageRuntimeDebugReply,
                );
                break;
        }
    }

    private emitRuntimeMessageOutput(message: LanguageRuntimeOutput): void {
        const outputMessage: LanguageRuntimeOutputWithKind = {
            ...message,
            kind: inferPositronOutputKind(message),
        };
        this._onDidReceiveRuntimeMessageOutputEmitter.fire(outputMessage);
    }

    private emitRuntimeMessageResult(message: LanguageRuntimeResult): void {
        const resultMessage: LanguageRuntimeResultWithKind = {
            ...message,
            kind: inferPositronOutputKind(message),
        };
        this._onDidReceiveRuntimeMessageResultEmitter.fire(resultMessage);
    }

    private emitRuntimeMessageUpdateOutput(message: LanguageRuntimeUpdateOutput): void {
        const updateMessage: LanguageRuntimeUpdateOutputWithKind = {
            ...message,
            kind: inferPositronOutputKind(message),
        };
        this._onDidReceiveRuntimeMessageUpdateOutputEmitter.fire(updateMessage);
    }

    /**
     * Invoke a typed UI comm call when a UI client exists.
     */
    private async _invokeTypedUiComm<T>(
        invoke: (uiComm: PositronUiComm) => Promise<T>,
    ): Promise<{ available: boolean; value?: T }> {
        const uiClient = this._clientManager?.clientInstances.find(
            (client) => client.getClientType() === InternalRuntimeClientType.Ui,
        );
        if (!uiClient) {
            return { available: false };
        }

        const uiComm = new PositronUiComm(uiClient);
        try {
            return {
                available: true,
                value: await invoke(uiComm),
            };
        } finally {
            uiComm.dispose();
        }
    }

    /**
     * Initializes Positron clients (comms) asynchronously.
     * Called when the kernel becomes ready.
     */
    private async _initializeClientsAsync(): Promise<void> {
        if (!this._clientManager) {
            this.log('Cannot initialize clients: no client manager', vscode.LogLevel.Warning);
            return;
        }

        try {
            await this._clientManager.initializeClients();
            await this._flushPendingConsoleWidth();
        } catch (error) {
            this.log(
                `Failed to initialize Positron clients: ${getErrorMessage(error)}`,
                vscode.LogLevel.Error,
            );
        }
    }

    private async createKernel(): Promise<JupyterLanguageRuntimeSession> {
        if (!this._localSupervisor) {
            throw new Error('Local supervisor not configured for this runtime session');
        }

        const dynState: LanguageRuntimeDynState = {
            ...this.dynState,
            sessionName: this.dynState.sessionName || this.sessionMetadata.sessionName,
            currentWorkingDirectory:
                this._workingDirectory ?? this.dynState.currentWorkingDirectory,
        };

        const kernel = this._kernelSpec
            ? await this._localSupervisor.createSession(
                  this.runtimeMetadata,
                  this.sessionMetadata,
                  this._kernelSpec,
                  dynState,
                  this._kernelExtra,
              )
            : await this._localSupervisor.restoreSession(
                  this.runtimeMetadata,
                  this.sessionMetadata,
                  dynState,
              );

        if (this._disposed) {
            // A user deletion retires the backend too. Extension Host reload
            // only detaches, preserving an existing kernel for reconnection.
            if (!this._detachingForExtensionHostShutdown) {
                await this._cleanupService('terminate a cancelled startup', () =>
                    kernel.forceQuit(),
                );
            }
            await this._cleanupService('dispose a cancelled kernel connection', () =>
                kernel.dispose(),
            );
            throw new vscode.CancellationError();
        }
        this.attachKernel(kernel);

        if (dynState.currentWorkingDirectory) {
            this.updateWorkingDirectory(dynState.currentWorkingDirectory);
        }

        return kernel;
    }

    /**
     * Starts the session and fires startup complete event.
     * Returns LanguageRuntimeInfo containing banner, version info, etc.
     */
    async start(): Promise<LanguageRuntimeInfo> {
        if (this._disposed) {
            throw new vscode.CancellationError();
        }
        if (!this._kernel) {
            await this.createKernel();
        }
        if (this._disposed || !this._kernel) {
            throw new vscode.CancellationError();
        }
        let info: LanguageRuntimeInfo;
        try {
            info = await this._kernel.start();
        } catch (error) {
            const startupFailure = toLanguageRuntimeStartupFailure(error);
            this.log(
                `Startup failed: ${startupFailure.message}` +
                    (startupFailure.details ? `\n${startupFailure.details}` : ''),
                vscode.LogLevel.Error,
            );
            this._startupFailureEmitter.fire(startupFailure);
            throw error;
        }
        if (this._disposed) {
            throw new vscode.CancellationError();
        }

        // Update prompts in case user has customised them. Trim trailing
        // whitespace as the rendering code adds its own whitespace.
        if (info.input_prompt) {
            this.dynState.inputPrompt = info.input_prompt.trimEnd();
        }
        if (info.continuation_prompt) {
            this.dynState.continuationPrompt = info.continuation_prompt.trimEnd();
        }

        // Fire startup complete event (Positron pattern: onDidCompleteStartup)
        this.log(
            `Startup complete: ${info.banner?.substring(0, 100) || 'no banner'}`,
            vscode.LogLevel.Info,
        );
        this._startupCompleteEmitter.fire(info);

        return info;
    }

    /**
     * Executes code in the session
     */
    execute(
        code: string,
        id: string,
        mode: RuntimeCodeExecutionMode = RuntimeCodeExecutionMode.Interactive,
        errorBehavior: RuntimeErrorBehavior = RuntimeErrorBehavior.Continue,
        attribution?: ICodeExecutionAttribution,
        executionMetadata?: Record<string, unknown>,
    ): void | Promise<void> {
        if (!this._kernel) {
            this.cancelExecutions([id]);
            throw new Error('Kernel not attached');
        }
        this._lastUsed = Date.now();
        const codePreview = code.length > 100 ? code.substring(0, 100) + '...' : code;
        this.log(`>>> SEND execute_request [${id}]: ${codePreview}`, vscode.LogLevel.Debug);
        const kernelExecutionMetadata =
            attribution || executionMetadata
                ? {
                      ...attribution?.metadata,
                      ...executionMetadata,
                      // The explicit attribution is authoritative, matching Positron.
                      ...(attribution ? { attributionSource: attribution.source } : {}),
                  }
                : undefined;
        const codeLocation = this._toCodeLocation(attribution);
        if (codeLocation) {
            this._executionCodeLocations.set(id, codeLocation);
            if (this._executionCodeLocations.size > 200) {
                this._executionCodeLocations.delete(
                    this._executionCodeLocations.keys().next().value!,
                );
            }
        }
        this._pendingExecutionIds.add(id);
        try {
            return Promise.resolve(
                this._kernel.execute(
                    code,
                    id,
                    mode,
                    errorBehavior,
                    codeLocation,
                    kernelExecutionMetadata,
                ),
            ).catch((error) => {
                this.cancelExecutions([id]);
                throw error;
            });
        } catch (error) {
            this.cancelExecutions([id]);
            throw error;
        }
    }

    getExecutionCodeLocation(executionId: string): Utf8Location | undefined {
        return this._executionCodeLocations.get(executionId);
    }

    private _toCodeLocation(attribution?: ICodeExecutionAttribution): Utf8Location | undefined {
        if (attribution?.codeLocation) {
            return attribution.codeLocation;
        }

        if (!attribution?.fileUri) {
            return undefined;
        }

        const zeroBasedLine = Math.max(0, (attribution.lineNumber ?? 1) - 1);
        return {
            uri: attribution.fileUri,
            range: {
                start: {
                    line: zeroBasedLine,
                    character: 0,
                },
                end: {
                    line: zeroBasedLine,
                    character: 0,
                },
            },
        };
    }

    /**
     * Checks if a code fragment is complete
     */
    async isCodeFragmentComplete(code: string): Promise<RuntimeCodeFragmentStatus> {
        if (!this._kernel) {
            return RuntimeCodeFragmentStatus.Unknown;
        }
        return this._kernel.isCodeFragmentComplete(code);
    }

    /**
     * Evaluates code silently and returns the structured result.
     */
    async evaluate(code: string): Promise<EvaluateCodeResult> {
        if (!this._kernel) {
            throw new Error('Kernel not attached');
        }

        return this._kernel.evaluate(code);
    }

    async executeAndWait(
        code: string,
        options: {
            mode?: RuntimeCodeExecutionMode;
            errorBehavior?: RuntimeErrorBehavior;
            attribution?: ICodeExecutionAttribution;
        } = {},
        token?: vscode.CancellationToken,
    ): Promise<void> {
        if (token?.isCancellationRequested) {
            throw new vscode.CancellationError();
        }

        const id = crypto.randomUUID();
        const mode = options.mode ?? RuntimeCodeExecutionMode.Interactive;
        const errorBehavior = options.errorBehavior ?? RuntimeErrorBehavior.Continue;

        await new Promise<void>((resolve, reject) => {
            let completed = false;
            let stateDisposable: vscode.Disposable | undefined;
            let errorDisposable: vscode.Disposable | undefined;
            let exitDisposable: vscode.Disposable | undefined;
            let cancellationDisposable: vscode.Disposable | undefined;

            const cleanup = () => {
                stateDisposable?.dispose();
                errorDisposable?.dispose();
                exitDisposable?.dispose();
                cancellationDisposable?.dispose();
            };

            const finish = (error?: unknown) => {
                if (completed) {
                    return;
                }
                completed = true;
                cleanup();
                if (error) {
                    reject(error);
                } else {
                    resolve();
                }
            };

            stateDisposable = this.onDidReceiveRuntimeMessageState((message) => {
                if (message.parent_id !== id) {
                    return;
                }

                if (message.state === RuntimeOnlineState.Idle) {
                    finish();
                }
            });

            errorDisposable = this.onDidReceiveRuntimeMessageError((message) => {
                if (message.parent_id !== id) {
                    return;
                }

                finish(new Error(message.message || message.name || 'Runtime execution failed'));
            });

            exitDisposable = this.onDidEndSession((exit) => {
                finish(
                    new Error(exit.message || 'Runtime session ended before execution completed'),
                );
            });

            cancellationDisposable = token?.onCancellationRequested(() => {
                void this.interrupt().catch((error) => {
                    this.log(
                        `Failed to interrupt cancelled execution ${id}: ${getErrorMessage(error)}`,
                        vscode.LogLevel.Warning,
                    );
                });
                finish(new vscode.CancellationError());
            });

            try {
                Promise.resolve(
                    this.execute(code, id, mode, errorBehavior, options.attribution),
                ).catch(finish);
            } catch (error) {
                finish(error);
            }
        });
    }

    async callMethod(method: string, ...args: unknown[]): Promise<unknown> {
        let typed = await this._invokeTypedUiComm((uiComm) =>
            uiComm.callMethod(method, args as UiParam[]),
        );

        // Runtime state notifications are emitted before the asynchronous
        // Positron client initialization kicked off by the Ready transition.
        // Consumers such as the package service can therefore reach this
        // method while the UI client is still being created. Join that
        // initialization and retry instead of exposing a startup race.
        if (
            !typed.available &&
            this._clientManager &&
            (this._state === RuntimeState.Ready ||
                this._state === RuntimeState.Idle ||
                this._state === RuntimeState.Busy)
        ) {
            await this._clientManager.initializeClients();
            typed = await this._invokeTypedUiComm((uiComm) =>
                uiComm.callMethod(method, args as UiParam[]),
            );
        }

        if (!typed.available) {
            throw new Error('UI comm is not available for this runtime session');
        }

        return typed.value;
    }

    /**
     * Returns the launch metadata for the attached kernel, if available.
     */
    async getLaunchInfo(): Promise<RuntimeLaunchInfo | undefined> {
        if (!this._kernel) {
            return undefined;
        }

        return this._kernel.getLaunchInfo();
    }

    /**
     * Gets code completions at a position
     */
    async getCompletions(code: string, cursorPos: number): Promise<any[]> {
        if (!this._kernel) {
            return [];
        }
        try {
            // Use typed UI comm call_method path only.
            const request = { code, cursor_pos: cursorPos };
            const typed = await this._invokeTypedUiComm((uiComm) =>
                uiComm.callMethod('complete_request', [request as UiParam]),
            );
            if (!typed.available) {
                this.log('Skipping complete_request: UI comm not available', vscode.LogLevel.Debug);
                return [];
            }
            const result = typed.value;
            return result?.matches || [];
        } catch {
            return [];
        }
    }

    /**
     * Interrupts the current execution
     */
    async interrupt(): Promise<void> {
        if (!this._kernel) {
            throw new Error('Kernel not attached');
        }
        const executionIds = [...this._pendingExecutionIds];
        try {
            return this._kernel.interrupt();
        } finally {
            // Like Positron's execution observers, settle interrupted work even
            // when the backend cannot acknowledge the interrupt.
            this.cancelExecutions(executionIds);
        }
    }

    /** Reconciles a stalled interrupt against the supervisor's actual state. */
    async reconcileInterruptState(): Promise<void> {
        await this._kernel?.reconcileInterruptState?.();
    }

    /** Retires work dropped by the Console queue or rejected by the runtime. */
    cancelExecutions(executionIds: readonly string[]): void {
        for (const id of executionIds) {
            this._pendingExecutionIds.delete(id);
            this._cancelExecutionEmitter.fire(id);
        }
    }

    async createClient(
        id: string,
        type: LanguageRuntimeClientType,
        params: Record<string, unknown>,
        metadata?: Record<string, unknown>,
    ): Promise<void> {
        if (!this._kernel) {
            throw new Error('Kernel not attached');
        }
        await this._kernel.createClient(
            id,
            type as unknown as InternalRuntimeClientType,
            params,
            metadata,
        );
    }

    async listClients(type?: LanguageRuntimeClientType): Promise<Record<string, string>> {
        if (!this._kernel) {
            throw new Error('Kernel not attached');
        }
        return this._kernel.listClients(type as unknown as InternalRuntimeClientType | undefined);
    }

    /**
     * Sets the working directory for the session and persists the new value locally.
     */
    async setWorkingDirectory(workingDirectory: string): Promise<void> {
        if (!this._setWorkingDirectoryHandler) {
            throw new Error(
                `The ${this.runtimeMetadata.languageName} runtime provider does not support changing the working directory`,
            );
        }

        await this._setWorkingDirectoryHandler(workingDirectory);
        this.updateWorkingDirectory(workingDirectory);
    }

    /**
     * Updates the plot render settings via the UI comm.
     */
    async updatePlotsRenderSettings(settings: PlotRenderSettings): Promise<void> {
        if (!this._kernel) {
            this.log('Cannot update plots render settings: no kernel', vscode.LogLevel.Debug);
            return;
        }

        try {
            const typed = await this._invokeTypedUiComm((uiComm) =>
                uiComm.didChangePlotsRenderSettings(settings),
            );
            if (typed.available) {
                return;
            }

            this.log(
                'Skipping did_change_plots_render_settings: UI comm not available',
                vscode.LogLevel.Debug,
            );
        } catch (error) {
            this.log(
                `Failed to update plots render settings: ${getErrorMessage(error)}`,
                vscode.LogLevel.Debug,
            );
        }
    }

    private async _waitForLspStartupDuringRestart(timeoutMs: number): Promise<boolean> {
        const lspStartupPromise = this._lspStartingPromise.then(() => false).catch(() => false);
        const timeoutPromise = new Promise<boolean>((resolve) => {
            setTimeout(() => resolve(true), timeoutMs);
        });
        return Promise.race([lspStartupPromise, timeoutPromise]);
    }

    private async _deactivateServices(reason: string): Promise<void> {
        this.log(`Stopping runtime services (${reason})`, vscode.LogLevel.Debug);
        await Promise.all([this.deactivateLsp(), this.disconnectDap()]);
    }

    private async _cleanupService(
        label: string,
        cleanup: () => void | PromiseLike<void>,
    ): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                Promise.resolve().then(cleanup),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error('Timed out after 5000ms')), 5000);
                }),
            ]);
        } catch (error) {
            this.log(`Failed to ${label}: ${getErrorMessage(error)}`, vscode.LogLevel.Warning);
        } finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
    }

    /**
     * Restarts the session
     */
    async restart(workingDirectory?: string): Promise<void> {
        if (!this._kernel) {
            throw new Error('Kernel not attached');
        }

        const timedOut = await this._waitForLspStartupDuringRestart(400);
        if (timedOut) {
            this.log('LSP startup timed out during interpreter restart', vscode.LogLevel.Warning);
        }

        await this._deactivateServices('restarting session');
        try {
            await this._kernel.restart(workingDirectory ?? this._workingDirectory);
        } catch (error) {
            this._startupFailureEmitter.fire(toLanguageRuntimeStartupFailure(error));
            throw error;
        }
        this._unconfirmedShutdown = false;

        // Match startup behavior so UI can show "restarted" completion feedback.
        const info = this._kernel.runtimeInfo;

        if (info?.input_prompt) {
            this.dynState.inputPrompt = info.input_prompt.trimEnd();
        }
        if (info?.continuation_prompt) {
            this.dynState.continuationPrompt = info.continuation_prompt.trimEnd();
        }

        this.log(
            `Restart complete: ${info?.banner?.substring(0, 100) || 'no banner'}`,
            vscode.LogLevel.Info,
        );

        if (info) {
            this._startupCompleteEmitter.fire(info);
        }
    }

    /**
     * Replies to an input prompt (e.g., readline).
     * @param id The prompt ID
     * @param value The value to send
     */
    async replyToPrompt(id: string, value: string): Promise<void> {
        if (!this._kernel) {
            throw new Error('Kernel not attached');
        }
        this.log(`Replying to prompt ${id}`, vscode.LogLevel.Debug);
        await this._kernel.replyToPrompt(id, value);
    }

    /**
     * Shuts down the session
     */
    async shutdown(exitReason: RuntimeExitReason = RuntimeExitReason.Shutdown): Promise<void> {
        if (!this._kernel) {
            return;
        }
        // Send shutdown immediately. Editor cleanup runs alongside process
        // termination, and its deadlines do not delay shutdown delivery.
        this._unconfirmedShutdown = true;
        const shutdown = this._kernel.shutdown(exitReason);
        void Promise.all([
            this._cleanupService('stop LSP', () => this.deactivateLsp()),
            this._cleanupService('disconnect DAP', () => this.disconnectDap()),
        ]);
        return shutdown.then(() => {
            this._unconfirmedShutdown = false;
        });
    }

    /**
     * Immediately terminates an unresponsive runtime.
     */
    async forceQuit(): Promise<void> {
        const kernel = this._kernel;
        if (!kernel) {
            return;
        }
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                this._deactivateServices('force quitting session').catch((error) => {
                    this.log(
                        `Failed to stop services before force quit: ${getErrorMessage(error)}`,
                        vscode.LogLevel.Warning,
                    );
                }),
                new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, 250);
                }),
            ]);
        } finally {
            if (timer !== undefined) {
                clearTimeout(timer);
            }
        }
        await kernel.forceQuit();
    }

    /**
     * Disconnects the local extension-host side of the session without asking
     * the runtime to exit, so a later reload can reconnect to it.
     */
    async detachForExtensionHostShutdown(): Promise<void> {
        this._detachingForExtensionHostShutdown = true;
        await Promise.all([
            this._cleanupService('stop LSP before detaching', () => this.deactivateLsp()),
            this._cleanupService('disconnect DAP before detaching', () => this.disconnectDap()),
        ]);
        await this.dispose();
    }

    /**
     * Sets the console width in characters.
     * Called when the console container is resized.
     * @param widthInChars The new console width in characters
     */
    async setConsoleWidth(widthInChars: number): Promise<void> {
        if (!this._kernel) {
            return;
        }
        const normalizedWidth = Math.max(1, Math.trunc(widthInChars));
        this._pendingConsoleWidthInChars = normalizedWidth;
        await this._flushPendingConsoleWidth();
    }

    watchRuntimeClient(
        clientType: LanguageRuntimeClientType,
        handler: (client: ILanguageRuntimeClientInstance) => void,
    ): vscode.Disposable {
        const disposables: vscode.Disposable[] = [];

        const attach = (manager?: RuntimeClientManager) => {
            if (!manager) {
                return;
            }

            disposables.push(
                manager.watchClient(clientType as unknown as InternalRuntimeClientType, (client) =>
                    handler(client as unknown as ILanguageRuntimeClientInstance),
                ),
            );
        };

        attach(this._clientManager);
        disposables.push(
            this.onDidCreateClientManager((manager) => {
                attach(manager);
            }),
        );

        return new vscode.Disposable(() => {
            disposables.forEach((disposable) => disposable.dispose());
        });
    }

    /**
     * Applies the latest pending console width when the UI comm is available.
     * If the comm is not ready yet, keep the pending value and retry later.
     */
    private async _flushPendingConsoleWidth(): Promise<void> {
        if (this._applyingConsoleWidthPromise) {
            await this._applyingConsoleWidthPromise;
            return;
        }

        this._applyingConsoleWidthPromise = (async () => {
            while (this._pendingConsoleWidthInChars !== undefined) {
                const widthToApply = this._pendingConsoleWidthInChars;

                try {
                    const typed = await this._invokeTypedUiComm((uiComm) =>
                        uiComm.callMethod('setConsoleWidth', [widthToApply]),
                    );

                    if (!typed.available) {
                        this.log(
                            `Deferring setConsoleWidth(${widthToApply}): UI comm not available`,
                            vscode.LogLevel.Debug,
                        );
                        return;
                    }

                    if (this._pendingConsoleWidthInChars === widthToApply) {
                        this._pendingConsoleWidthInChars = undefined;
                    }

                    this.log(`Console width set to ${widthToApply}`, vscode.LogLevel.Debug);
                } catch (error) {
                    // Silently ignore if kernel doesn't support this method.
                    this.log(
                        `Failed to set console width: ${getErrorMessage(error)}`,
                        vscode.LogLevel.Debug,
                    );
                    return;
                }
            }
        })();

        try {
            await this._applyingConsoleWidthPromise;
        } finally {
            this._applyingConsoleWidthPromise = undefined;
        }
    }

    // =============================================
    // Foreground Session Management
    // =============================================

    /**
     * Sets whether this session is the foreground (active) session.
     */
    public setForeground(isForeground: boolean): void {
        this._isForeground = isForeground;
    }

    /**
     * Gets whether this session is the foreground (active) session.
     */
    public get isForeground(): boolean {
        return this._isForeground;
    }

    /**
     * Gets the LSP instance for this session.
     * Used to access LSP providers like StatementRangeProvider.
     */
    public get lsp(): ILanguageLsp {
        return this._lsp;
    }

    public get boundLspGeneration(): number {
        return this._boundLspGeneration;
    }

    public get consoleLspConfiguration(): ILanguageConsoleLspConfiguration | undefined {
        return this._lsp.consoleLspConfiguration ?? this._lspFactory?.consoleLsp;
    }

    /**
     * Attaches an LSP factory that was registered after this session was
     * created. Language extensions are activated independently from session
     * restore, so late registration must be recoverable rather than leaving a
     * permanent NullLanguageLsp on the session.
     */
    public async attachLspFactory(factory: ILanguageLspFactory): Promise<void> {
        await this.bindLspFactory(factory, this._boundLspGeneration + 1);
    }

    /** Replaces the LSP binding only when the requested generation is current or newer. */
    public async bindLspFactory(factory: ILanguageLspFactory, generation: number): Promise<void> {
        if (
            this._disposed ||
            generation < this._boundLspGeneration ||
            (this._lspFactory === factory && generation === this._boundLspGeneration)
        ) {
            return;
        }
        this._boundLspGeneration = generation;
        const previousLsp = this._lsp;
        const previousKernel = this._kernel;
        const previousClientId = this._lspClientId;
        this._lspActivationPromise = undefined;
        // Retire the old binding before awaiting cleanup. Cleanup failure must
        // not leave a disposed LSP installed or block a replacement generation.
        this._lspFactory = undefined;
        this._supportsLsp = false;
        this._lsp = new NullLanguageLsp();
        await this._cleanupService('deactivate the previous LSP', () => previousLsp.deactivate());
        await this._cleanupService('dispose the previous LSP', () => previousLsp.dispose());
        this._releaseLspClient(previousKernel, previousClientId);
        if (this._disposed || this._boundLspGeneration !== generation) {
            return;
        }
        const lsp = factory.create(
            this.runtimeMetadata,
            this.sessionMetadata,
            this.dynState,
            this._logChannel,
        );
        this._lspFactory = factory;
        this._supportsLsp = true;
        this._lsp = lsp;
        this._consoleLspConfigurationEmitter.fire();

        if (
            this._lspRequestedActive &&
            (this.state === RuntimeState.Ready ||
                this.state === RuntimeState.Idle ||
                this.state === RuntimeState.Busy)
        ) {
            await this.activateLsp();
        }
    }

    public async removeLspFactory(generation: number): Promise<void> {
        if (this._disposed || this._boundLspGeneration !== generation) {
            return;
        }
        const previousLsp = this._lsp;
        const previousKernel = this._kernel;
        const previousClientId = this._lspClientId;
        this._lspActivationPromise = undefined;
        this._lspFactory = undefined;
        this._supportsLsp = false;
        this._lsp = new NullLanguageLsp();
        this._consoleLspConfigurationEmitter.fire();
        try {
            await previousLsp.deactivate();
        } finally {
            try {
                previousLsp.dispose();
            } finally {
                this._releaseLspClient(previousKernel, previousClientId);
            }
        }
    }

    public activateLsp(): Promise<void> {
        this._lspRequestedActive = true;
        if (this._lspActivationPromise) {
            return this._lspActivationPromise;
        }

        const activationPromise = this._activateLsp();
        this._lspActivationPromise = activationPromise;
        const clearActivationPromise = () => {
            if (this._lspActivationPromise === activationPromise) {
                this._lspActivationPromise = undefined;
            }
        };
        void activationPromise.then(clearActivationPromise, clearActivationPromise);
        return activationPromise;
    }

    public deactivateLsp(): Promise<void> {
        this._lspRequestedActive = false;
        return this._deactivateLsp();
    }

    public async startDap(targetName: string, debugType: string, debugName: string): Promise<void> {
        if (!this._kernel) {
            const message = 'Cannot start DAP: kernel not started';
            this.log(message, vscode.LogLevel.Warning);
            // Do not report a successful start to language integrations. They
            // use rejection to retain the ability to retry when the runtime
            // reaches Ready and the kernel becomes available.
            throw new Error(message);
        }

        if (this._dapComm) {
            await this._dapComm;
            return;
        }

        try {
            this._dapComm = this._kernel.createDapComm(targetName, debugType, debugName);
            await this._dapComm;
            void this.startDapMessageLoop();
        } catch (error) {
            this.log(`Error starting DAP: ${getErrorMessage(error)}`, vscode.LogLevel.Error);
            this._dapComm = undefined;
            throw error;
        }
    }

    public async connectDap(): Promise<boolean> {
        if (!this._dapComm) {
            this.log('Skipping DAP connect: comm not initialized', vscode.LogLevel.Debug);
            return false;
        }

        return (await this._dapComm).connect();
    }

    public async disconnectDap(): Promise<void> {
        if (!this._dapComm) {
            return;
        }

        await (await this._dapComm).disconnect();
    }

    private async _activateLsp(): Promise<void> {
        if (!this._supportsLsp) {
            return;
        }

        if (!this._kernel) {
            return;
        }

        const lsp = this._lsp;
        if (
            lsp.state !== LanguageLspState.Stopped &&
            lsp.state !== LanguageLspState.Uninitialized
        ) {
            this.log('LSP already active', vscode.LogLevel.Debug);
            return;
        }

        this.log('Starting LSP', vscode.LogLevel.Info);

        // Create the LSP comm, which also starts the LSP server.
        const kernel = this._kernel;
        const generation = this._boundLspGeneration;
        const clientId = kernel.createPositronLspClientId();
        this._lspClientId = clientId;
        const clients = this._lspClientsByKernel.get(kernel) ?? new Set<string>();
        clients.add(clientId);
        this._lspClientsByKernel.set(kernel, clients);
        const isCurrent = () =>
            !this._disposed &&
            this._kernel === kernel &&
            this._lsp === lsp &&
            this._boundLspGeneration === generation &&
            this._lspRequestedActive &&
            this._lspClientId === clientId;
        try {
            const starting = kernel.startPositronLsp(clientId, '127.0.0.1');
            this._lspStartingPromise = starting;
            const port = await starting;
            if (!isCurrent()) {
                this._releaseLspClient(kernel, clientId);
                return;
            }

            this._lspTransportKind = 'serverComm';
            this.log(`Starting Positron LSP client on port ${port}`, vscode.LogLevel.Info);
            await lsp.activate(port);
            if (!isCurrent()) {
                try {
                    await lsp.deactivate();
                } finally {
                    this._releaseLspClient(kernel, clientId);
                }
            }
        } catch (err) {
            const current = isCurrent();
            this._releaseLspClient(kernel, clientId);
            if (!current) {
                return;
            }
            this.log(`Error starting Positron LSP: ${getErrorMessage(err)}`, vscode.LogLevel.Error);
            throw err;
        }
    }

    private _releaseLspClient(
        kernel: JupyterLanguageRuntimeSession | undefined,
        clientId: string | undefined,
    ): void {
        if (!kernel || !clientId || !this._lspClientsByKernel.get(kernel)?.delete(clientId)) {
            return;
        }
        // Cancellation and an obsolete activation can both release this comm.
        // Claim it once, and never let cleanup replace the startup error.
        if (this._kernel === kernel && this._lspClientId === clientId) {
            this._lspClientId = undefined;
            this._lspTransportKind = undefined;
        }
        try {
            kernel.removeClient(clientId);
        } catch (error) {
            this.log(
                `Failed to release LSP client ${clientId}: ${getErrorMessage(error)}`,
                vscode.LogLevel.Warning,
            );
        }
    }

    private async _deactivateLsp(): Promise<void> {
        const lsp = this._lsp;
        const kernel = this._kernel;
        const clientId = this._lspClientId;
        try {
            if (!this._supportsLsp || lsp.state !== LanguageLspState.Running) {
                this.log('LSP already deactivated', vscode.LogLevel.Debug);
                return;
            }
            this.log('Stopping LSP', vscode.LogLevel.Info);
            await lsp.deactivate();
            this.log('LSP stopped', vscode.LogLevel.Debug);
        } finally {
            this._releaseLspClient(kernel, clientId);
        }
    }

    /**
     * Wait for the LSP to be connected.
     * Resolves to the language LSP if connected, undefined if stopped.
     */
    async waitLsp(): Promise<ILanguageLsp | undefined> {
        if (await this._lsp.wait()) {
            return this._lsp;
        } else {
            return undefined;
        }
    }

    /**
     * Handle DAP messages in an infinite loop.
     */
    private async startDapMessageLoop(): Promise<void> {
        this.log('Starting DAP loop', vscode.LogLevel.Info);

        try {
            const dapComm = await this._dapComm;
            if (!dapComm?.comm) {
                throw new Error('Must create DAP comm before use');
            }

            for await (const message of dapComm.comm.receiver) {
                this.log(`Received DAP message: ${JSON.stringify(message)}`, vscode.LogLevel.Trace);

                if (!(await dapComm.handleMessage(message))) {
                    this.log(`Unknown DAP message: ${message?.method}`, vscode.LogLevel.Info);

                    if (message?.kind === 'request' && typeof message.handle === 'function') {
                        message.handle(() => {
                            throw new Error(`Unknown request '${message.method}' for DAP comm`);
                        });
                    }
                }
            }
        } catch (err) {
            this.log(`Error in DAP loop: ${getErrorMessage(err)}`, vscode.LogLevel.Error);
        }

        this.log('Exiting DAP loop', vscode.LogLevel.Info);
        await this._dapComm?.then((dap) => dap.dispose());
        this._dapComm = undefined;
    }

    /**
     * Returns the output channels available for this session.
     * Mirrors Positron's info popup actions and adds LSP when a kernel exists.
     */
    listOutputChannels(): RuntimeSessionOutputChannel[] {
        if (!this._kernel) {
            return [];
        }

        const nativeChannels = (this._kernel.listOutputChannels?.() ?? []).filter(
            (channel): channel is LanguageRuntimeSessionChannel =>
                channel === LanguageRuntimeSessionChannel.Console ||
                channel === LanguageRuntimeSessionChannel.Kernel,
        );
        const channels = new Set<RuntimeSessionOutputChannel>(nativeChannels);
        if (this._supportsLsp) {
            channels.add('lsp');
        }
        return Array.from(channels);
    }

    /**
     * Shows one of the runtime's native output channels.
     */
    showOutput(channel: RuntimeSessionOutputChannel = 'kernel'): void {
        if (channel === 'lsp') {
            this._lsp.showOutput();
            return;
        }
        this._kernel?.showOutput(channel as LanguageRuntimeSessionChannel);
    }

    /**
     * Disposes the session
     */
    async dispose(): Promise<void> {
        if (this._disposed) {
            return;
        }
        this._disposed = true;
        this.cancelExecutions([...this._pendingExecutionIds]);
        this._executionCodeLocations.clear();
        this._consoleLspConfigurationEmitter.dispose();

        if (this._eventQueueTimer) {
            clearTimeout(this._eventQueueTimer);
            this._eventQueueTimer = undefined;
        }

        const dapComm = this._dapComm;
        this._dapComm = undefined;
        const disposables = this._disposables.splice(0);
        const kernel = this._kernel as { dispose?: () => void | Promise<void> } | undefined;
        this._kernel = undefined;
        this._clientManager = undefined;
        this._extHostRuntimeSessionAdapter = undefined;
        await Promise.all([
            this._cleanupService('dispose DAP', async () => {
                await dapComm?.then((dap) => dap.dispose());
            }),
            this._cleanupService('dispose LSP', () => this._lsp.dispose()),
            ...disposables.map((disposable) =>
                this._cleanupService('dispose session listener', () => disposable.dispose()),
            ),
            this._cleanupService('dispose kernel connection', async () => {
                await kernel?.dispose?.();
            }),
        ]);
    }
}
