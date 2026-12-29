import { getErrorMessage } from '../shared/errors';
import * as vscode from 'vscode';
import { createHash, randomUUID } from 'crypto';
import { MessageConnection } from 'vscode-jsonrpc/node';
import {
    ContextKeys,
    CoreCommandIds,
    CoreConfigurationKeys,
    CoreConfigurationSections,
    ViewCommands,
    ViewIds,
} from '../coreCommandIds';
import { BaseWebviewProvider } from './baseProvider';
import * as ConsoleProtocol from '../rpc/webview/console';
import * as SessionProtocol from '../rpc/webview/session';
import * as PlotsProtocol from '../rpc/webview/plots';
import { LanguageRuntimeSessionMode } from '../api';
import { PositronPlotsService } from '../runtime/positronPlotsService';
import { PlotsDisplayLocation } from '../runtime/positronPlots';
import { RuntimeSession } from '../runtime/session';
import { RuntimeSessionService } from '../runtime/runtimeSession';
import { RuntimeStartupService } from '../runtime/runtimeStartup';
import { RuntimeCodeFragmentStatus } from '../internal/runtimeTypes';
import { UiFrontendEvent } from '../runtime/comms/positronUiComm';
import type { ILanguageRuntimeGlobalEvent } from '../runtime/runtimeEvents';
import { PositronConsoleService } from '../services/console/consoleService';
import {
    IPositronConsoleInstance,
    RuntimeCodeExecutionMode,
    RuntimeErrorBehavior,
    type IConsoleCodeAttribution,
} from '../services/console/interfaces/consoleService';
import { ConsoleThemeProvider } from './consoleThemeProvider';
import { suggestFromHistory, suggestFromOpenFiles } from '../services/console/inlineSuggestions';
import {
    resolveConsoleAppearance,
    resolveConsoleEditorSettings,
    resolveInlineSuggestions,
} from './consoleSettings';
import { SessionSnapshotBuilder } from './sessionSnapshotBuilder';
import {
    ConsoleResourceUsageCoordinator,
    ConsoleResourceUsagePublication,
} from './consoleResourceUsageCoordinator';
import { ConsoleSyncCoordinator } from './consoleSyncCoordinator';
import { openConsoleFile } from './consoleFileLink';
import { LspTunnelService } from '../lspTunnel/lspTunnelService';

/**
 * Webview provider for the R Console panel.
 * Provides code input, execution, and output display.
 * Supports multiple sessions with per-session message routing.
 */
export class ConsoleViewProvider extends BaseWebviewProvider {
    private _lspTunnelService: LspTunnelService | undefined;
    private readonly _consoleServiceDisposables: vscode.Disposable[] = [];
    private readonly _sessionSnapshotBuilder: SessionSnapshotBuilder;

    // Multi-session support: track subscriptions per session
    private readonly _allSessionSubscriptions = new Map<string, vscode.Disposable[]>();
    // Console instance event subscriptions (Positron pattern)
    private readonly _consoleInstanceSubscriptions = new Map<string, vscode.Disposable[]>();

    // Flags for webview lifecycle/state synchronization.
    private _pendingRestoreStatesForInstances = false;
    private _webviewReady = false;
    private readonly _suppressStartupNotificationOnce = new Set<string>();
    // Sessions that have already been initialized in this webview lifecycle.
    // Prevents redundant initial restore-state sends before instance-driven updates take over.
    private readonly _initializedSessions = new Set<string>();
    private readonly _sessionSyncSeq = new Map<string, number>();
    private readonly _publishedSessionIconHashes = new Map<string, string>();
    private _pendingLanguageSupportAssetsRefresh = false;
    private _pendingFindCommand:
        ConsoleProtocol.ConsoleFindCommandNotification.Params['command'] | undefined;

    private readonly _missingSessionWarnings = new Set<string>();
    private readonly _lastClearReasons = new Map<string, 'user' | 'runtime' | undefined>();
    private readonly _consoleThemeProvider = new ConsoleThemeProvider();
    private _runtimeStartupEvent:
        ConsoleProtocol.RuntimeStartupPhaseNotification.RuntimeStartupEvent | undefined;
    private _latestDiscoveredRuntimePath: string | undefined;
    private readonly _resourceUsageSurfaceDisposables: vscode.Disposable[] = [];
    private readonly _resourceUsageCoordinator = new ConsoleResourceUsageCoordinator(
        (publication) => this._publishResourceUsage(publication),
    );
    private readonly _consoleSyncCoordinator = new ConsoleSyncCoordinator(2, 1, 10_000, (chunk) =>
        this.log(
            `[ConsoleSync] ACK timeout session=${chunk.sessionId} chunk=${chunk.chunkId} bytes=${chunk.bytes}`,
            vscode.LogLevel.Warning,
        ),
    );
    private _consoleViewVisible = false;
    private _windowFocused = false;

    constructor(
        extensionUri: vscode.Uri,
        outputChannel: vscode.LogOutputChannel,
        private readonly _sessionManager?: RuntimeSessionService,
        private readonly _consoleService?: PositronConsoleService,
        private readonly _runtimeStartupService?: RuntimeStartupService,
        getAdditionalLocalResourceRoots: () => readonly vscode.Uri[] = () => [],
        private readonly _getLanguageMonacoSupportModuleUris: (
            webview: vscode.Webview,
        ) => Readonly<Record<string, string>> = () => ({}),
        private readonly _getLanguageTextMateGrammarDefinitions: (
            webview: vscode.Webview,
        ) => Readonly<Record<string, { scopeName: string; grammarUrl: string }>> = () => ({}),
        private readonly _plotsService?: PositronPlotsService,
        private readonly _createSessionFromPicker?: (
            sessionName?: string,
        ) => Promise<RuntimeSession | undefined>,
    ) {
        super(extensionUri, outputChannel, getAdditionalLocalResourceRoots);
        this._sessionSnapshotBuilder = new SessionSnapshotBuilder(
            this._sessionManager,
            this._consoleService,
        );

        // Subscribe to console service events (Positron 1:1 pattern)
        this._subscribeToConsoleServiceEvents();

        // Subscribe to runtime UI event bus (Positron-style global runtime events)
        this._subscribeToRuntimeEvents();

        // Keep Monaco token theme in sync with VS Code color theme.
        this._consoleServiceDisposables.push(
            vscode.window.onDidChangeActiveColorTheme(() => {
                void this._sendConsoleThemeChanged();
            }),
        );

        if (this._runtimeStartupService) {
            this._consoleServiceDisposables.push(
                this._runtimeStartupService.onDidChangeRuntimeStartupPhase((phase) => {
                    if (phase === 'discovering') {
                        this._latestDiscoveredRuntimePath = undefined;
                    }
                    this._sendRuntimeStartupPhaseChanged();
                }),
                this._runtimeStartupService.onDidDiscoverRuntime(({ metadata }) => {
                    this._latestDiscoveredRuntimePath = metadata.runtimePath?.replace(/\\/g, '/');
                    this._sendRuntimeStartupPhaseChanged();
                }),
                this._runtimeStartupService.onWillAutoStartRuntime((event) => {
                    this._runtimeStartupEvent = {
                        runtimeName: event.runtime.runtimeName,
                        languageName: event.runtime.languageName,
                        base64EncodedIconSvg: event.runtime.base64EncodedIconSvg,
                        newSession: event.newSession,
                    };
                    this._sendRuntimeStartupPhaseChanged();
                }),
            );
        }

        if (this._sessionManager) {
            this._consoleServiceDisposables.push(
                this._sessionManager.onDidUpdateSessionName(() => {
                    this._sendSessionInfoUpdate();
                }),
            );
        }
    }

    protected get _providerName(): string {
        return 'ConsoleViewProvider';
    }

    override resolveWebviewView(
        webviewView: vscode.WebviewView,
        context: vscode.WebviewViewResolveContext,
        token: vscode.CancellationToken,
    ): void | Thenable<void> {
        this._disposeResourceUsageSurfaceListeners();
        this._consoleViewVisible = webviewView.visible;
        this._windowFocused = vscode.window.state.focused;

        const result = super.resolveWebviewView(webviewView, context, token);
        this._resourceUsageSurfaceDisposables.push(
            webviewView.onDidChangeVisibility(() => {
                this._consoleViewVisible = webviewView.visible;
                this._updateResourceUsagePublishingState();
            }),
            vscode.window.onDidChangeWindowState((state) => {
                this._windowFocused = state.focused;
                this._updateResourceUsagePublishingState();
            }),
        );
        this._updateResourceUsagePublishingState();
        return result;
    }

    protected override _onDidDisposeWebviewView(): void {
        this._lspTunnelService?.dispose();
        this._lspTunnelService = undefined;
        this._webviewReady = false;
        for (const sessionId of this._allSessionSubscriptions.keys()) {
            this._consoleSyncCoordinator.cancelSession(sessionId);
        }
        this._consoleViewVisible = false;
        this._resourceUsageCoordinator.resetPublication();
        this._disposeResourceUsageSurfaceListeners();
        this._pendingFindCommand = undefined;
        void vscode.commands.executeCommand('setContext', ContextKeys.consoleFocused, false);
        void vscode.commands.executeCommand('setContext', ContextKeys.consoleFindVisible, false);
        void vscode.commands.executeCommand(
            'setContext',
            ContextKeys.consoleFindInputFocused,
            false,
        );
    }

    async reveal(preserveFocus: boolean): Promise<void> {
        const view = this.view;
        if (view) {
            view.show(preserveFocus);
            return;
        }

        await vscode.commands.executeCommand(ViewCommands.consoleFocus, { preserveFocus });
    }

    async runFindCommand(
        command: ConsoleProtocol.ConsoleFindCommandNotification.Params['command'],
    ): Promise<void> {
        if (!this._connection || !this._webviewReady) {
            this._pendingFindCommand = command;
            await this.reveal(command !== 'focus');
            return;
        }

        this._connection.sendNotification(ConsoleProtocol.ConsoleFindCommandNotification.type, {
            command,
        });
    }

    /**
     * Subscribes to a session's events (multi-session support).
     * Each session gets its own subscription tracked by sessionId.
     */
    subscribeToSession(session: RuntimeSession): void {
        this._subscribeToSession(session);
        // Notify webview of updated session list (will be queued if connection not ready)
        this._sendSessionInfoUpdate();
    }

    /**
     * Unsubscribes from a session's events.
     */
    unsubscribeFromSession(sessionId: string): void {
        this._lspTunnelService?.closeSession(sessionId);
        const disposables = this._allSessionSubscriptions.get(sessionId);
        if (disposables) {
            disposables.forEach((d) => d.dispose());
            this._allSessionSubscriptions.delete(sessionId);
            this._suppressStartupNotificationOnce.delete(sessionId);
            this.log(`Unsubscribed from session ${sessionId}`, vscode.LogLevel.Debug);
        }
        this._resourceUsageCoordinator.removeSession(sessionId);
    }

    getLastClearReason(sessionId: string): 'user' | 'runtime' | undefined {
        return this._lastClearReasons.get(sessionId);
    }

    refreshLanguageSupportAssets(): void {
        this._refreshWebviewOptions();

        if (!this._connection || !this._webviewReady || !this._view) {
            this._pendingLanguageSupportAssetsRefresh = true;
            return;
        }

        this._sendLanguageSupportAssetsChanged();
    }

    async openCodeInEditor(sessionId: string | undefined, code?: string): Promise<boolean> {
        const instance = sessionId
            ? this._consoleService?.getConsoleInstance(sessionId)
            : undefined;
        const content =
            typeof code === 'string' && code.trim().length > 0
                ? code
                : ((sessionId
                      ? this._consoleService?.getClipboardRepresentation(sessionId, '# ')
                      : undefined) ?? '');

        if (content.trim().length === 0) {
            return false;
        }

        const document = await vscode.workspace.openTextDocument({
            language: instance?.runtimeMetadata.languageId || 'plaintext',
            content,
        });

        await vscode.window.showTextDocument(document, {
            preview: false,
            preserveFocus: false,
        });

        return true;
    }

    /**
     * Internal method to subscribe to a session with sessionId tracking.
     */
    private _subscribeToSession(session: RuntimeSession): void {
        const sessionId = session.sessionId;

        // Don't subscribe twice
        if (this._allSessionSubscriptions.has(sessionId)) {
            return;
        }

        // Suppress exactly one startup notification burst for restored/reconnected sessions.
        if (this._sessionManager?.wasSessionRestored(sessionId)) {
            this._suppressStartupNotificationOnce.add(sessionId);
        }

        this.log(
            `Subscribing to session ${sessionId} events (multi-session)`,
            vscode.LogLevel.Debug,
        );

        const disposables: vscode.Disposable[] = [];

        // Runtime operation labels are independent of Console execution state.
        disposables.push(session.onDidChangeRuntimeState(() => this._sendSessionInfoUpdate()));

        // Listen for startup complete event (Positron pattern: onDidCompleteStartup)
        disposables.push(
            session.onDidCompleteStartup((info) => {
                const suppressStartupNotification =
                    this._suppressStartupNotificationOnce.delete(sessionId);
                if (suppressStartupNotification) {
                    this.log(
                        'Suppressing startup banner for restored session ' + sessionId,
                        vscode.LogLevel.Debug,
                    );
                } else {
                    this.log(
                        `Startup complete for ${sessionId}: info=${JSON.stringify(info)}`,
                        vscode.LogLevel.Debug,
                    );
                    this.log(
                        `Startup complete for ${sessionId}: banner=${info.banner?.substring(0, 100) || 'EMPTY/UNDEFINED'}`,
                        vscode.LogLevel.Info,
                    );
                }

                const instance = this._consoleService?.getConsoleInstance(sessionId);
                if (!instance) {
                    this.log(
                        `Startup complete for ${sessionId}: console instance missing`,
                        vscode.LogLevel.Warning,
                    );
                }

                // Store startup banner in console instance so restoreState remains canonical.
                if (!suppressStartupNotification && instance && info.banner) {
                    instance.addRuntimeStartupBanner(
                        info.banner,
                        info.implementation_version ?? info.language_version ?? '',
                    );
                }

                instance?.completeStartup();
            }),
        );

        // Listen for resource usage updates (Positron pattern)
        if (session.onDidUpdateResourceUsage) {
            disposables.push(
                session.onDidUpdateResourceUsage((usage) => {
                    this._resourceUsageCoordinator.record(sessionId, usage);
                }),
            );
        }

        this._allSessionSubscriptions.set(sessionId, disposables);
    }

    private _nextSyncSeq(sessionId: string): number {
        const seq = (this._sessionSyncSeq.get(sessionId) ?? 0) + 1;
        this._sessionSyncSeq.set(sessionId, seq);
        return seq;
    }

    private _currentSyncSeq(sessionId: string): number {
        return this._sessionSyncSeq.get(sessionId) ?? 0;
    }

    private _deleteSyncSeq(sessionId: string): void {
        this._sessionSyncSeq.delete(sessionId);
    }

    protected _registerRpcHandlers(connection: MessageConnection): void {
        this._lspTunnelService?.dispose();
        this._lspTunnelService = new LspTunnelService(
            connection,
            (id) => this._sessionManager?.getSession(id),
            this._outputChannel,
        );
        this._webviewReady = false;
        this._resourceUsageCoordinator.resetPublication();
        this._pendingRestoreStatesForInstances = true;
        // Webview was (re)created — all sessions need restore state on reconnect.
        this._initializedSessions.clear();
        this._publishedSessionIconHashes.clear();
        connection.onNotification(ConsoleProtocol.InputDraftChangedNotification.type, (params) => {
            this._consoleService
                ?.getConsoleInstance(params.sessionId)
                ?.updateInputDraft(params.draft);
        });

        // Deterministic readiness signal from webview.
        connection.onNotification(ConsoleProtocol.ConsoleReadyNotification.type, () => {
            this._webviewReady = true;
            this._flushPendingConsoleSync();
            this._updateResourceUsagePublishingState();
            if (this._pendingFindCommand) {
                const command = this._pendingFindCommand;
                this._pendingFindCommand = undefined;
                connection.sendNotification(ConsoleProtocol.ConsoleFindCommandNotification.type, {
                    command,
                });
            }
        });

        connection.onNotification(ConsoleProtocol.ConsoleStateChunkAckNotification.type, (params) =>
            this._consoleSyncCoordinator.acknowledge(params.chunkId),
        );

        connection.onNotification(
            ConsoleProtocol.ResourceUsageSnapshotAckNotification.type,
            (params) => {
                this._resourceUsageCoordinator.acknowledge(params.generation);
            },
        );

        connection.onNotification(
            ConsoleProtocol.ConsoleContextKeysChangedNotification.type,
            (params) => {
                void vscode.commands.executeCommand(
                    'setContext',
                    ContextKeys.consoleFocused,
                    params.consoleFocused,
                );
                void vscode.commands.executeCommand(
                    'setContext',
                    ContextKeys.consoleFindVisible,
                    params.findVisible,
                );
                void vscode.commands.executeCommand(
                    'setContext',
                    ContextKeys.consoleFindInputFocused,
                    params.findInputFocused,
                );
            },
        );

        connection.onRequest(
            ConsoleProtocol.SetConsoleTabsEnabledRequest.type,
            async ({ enabled }) => {
                await vscode.commands.executeCommand(
                    enabled ? CoreCommandIds.consoleShowTabs : CoreCommandIds.consoleHideTabs,
                );
            },
        );
        connection.onRequest(
            ConsoleProtocol.GetInlineSuggestionsRequest.type,
            async (params, token) => {
                const { sessionId, prefix } = params;
                const instance = this._consoleService?.getConsoleInstance(sessionId);
                if (
                    !instance ||
                    !this._consoleService ||
                    instance.promptActive ||
                    typeof prefix !== 'string' ||
                    token.isCancellationRequested
                )
                    return [];
                const options = resolveInlineSuggestions(
                    vscode.workspace.getConfiguration(CoreConfigurationSections.supervisor),
                );
                if (options.mode === 'off') return [];
                const language = instance.runtimeMetadata.languageId;
                const history = suggestFromHistory(
                    this._consoleService.getLanguageInputHistory(language),
                    prefix,
                    options,
                    instance.sessionMetadata.createdTimestamp,
                );
                if (
                    history.length ||
                    options.mode !== 'historyAndFiles' ||
                    prefix.trim().length < options.minCharacters
                )
                    return history;
                const session = this._sessionManager?.getSession(sessionId);
                return suggestFromOpenFiles(
                    language,
                    prefix,
                    options.maxLines,
                    session?.lsp.statementRangeProvider,
                    token,
                );
            },
        );

        // Handle console settings request.
        connection.onRequest(ConsoleProtocol.GetConsoleSettingsRequest.type, async () => {
            return this._getConsoleSettings();
        });

        connection.onRequest(
            ConsoleProtocol.SetConsoleShowResourceMonitorRequest.type,
            async (params) => {
                await vscode.workspace
                    .getConfiguration()
                    .update(
                        CoreConfigurationKeys.consoleShowResourceMonitor,
                        params.visible,
                        vscode.ConfigurationTarget.Global,
                    );
            },
        );

        connection.onRequest(
            ConsoleProtocol.ConsoleRequestFullStateRequest.type,
            async (params) => {
                this.log(
                    `[SyncSeq] Full state requested: session=${params.sessionId} reason=${params.reason}`,
                    vscode.LogLevel.Warning,
                );
                if (
                    this._sendRestoreStateForInstance(params.sessionId, {
                        useCurrentSyncSeq: true,
                    })
                ) {
                    this._initializedSessions.add(params.sessionId);
                }
            },
        );
        this._registerExecutionHandlers(connection);
        this._registerConsoleActionHandlers(connection);
        this._registerSessionHandlers(connection);
        this._registerOutputNavigationHandlers(connection);
        connection.onRequest(PlotsProtocol.SelectPlotRequest.type, async (params) => {
            if (!this._plotsService) {
                return;
            }
            const plot = this._plotsService.positronPlotInstances.find(
                (candidate) => candidate.id === params.plotId,
            );
            const session = plot && this._sessionManager?.getSession(plot.metadata.session_id);
            if (session?.sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Notebook) {
                return;
            }
            this._plotsService.selectPlot(params.plotId);
            if (this._plotsService.displayLocation === PlotsDisplayLocation.MainWindow) {
                await vscode.commands.executeCommand(`${ViewIds.plots}.focus`);
            }
        });
    }

    private _registerExecutionHandlers(connection: MessageConnection): void {
        // Handle execute request from webview
        connection.onRequest(ConsoleProtocol.ExecuteRequest.type, async (params) => {
            try {
                this.log(
                    `Execute request: ${params.code.substring(0, 50)}...`,
                    vscode.LogLevel.Debug,
                );

                // Use executionId from frontend if provided, otherwise generate one
                const executionId = params.executionId || `exec-${Date.now()}`;

                const targetSession = this._resolveSessionForRequest('execute', params.sessionId);
                if (!targetSession) {
                    throw new Error(`Console session '${params.sessionId ?? ''}' is not available`);
                }

                const instance = this._consoleService?.getConsoleInstance(targetSession.sessionId);
                if (!instance) {
                    throw new Error(`No console instance for session: ${targetSession.sessionId}`);
                }

                const attribution: IConsoleCodeAttribution = {
                    source: 'console',
                };

                let mode: RuntimeCodeExecutionMode = RuntimeCodeExecutionMode.Interactive;
                if (params.mode === 'non-interactive') {
                    mode = RuntimeCodeExecutionMode.NonInteractive;
                } else if (params.mode === 'silent') {
                    mode = RuntimeCodeExecutionMode.Silent;
                } else if (params.mode === 'transient') {
                    mode = RuntimeCodeExecutionMode.Transient;
                }

                const errorBehavior =
                    params.errorBehavior === RuntimeErrorBehavior.Stop
                        ? RuntimeErrorBehavior.Stop
                        : RuntimeErrorBehavior.Continue;

                // The Svelte console input mirrors Positron's ConsoleInput component:
                // it checks fragment completeness before sending this request. Once
                // submitted, execute directly so invalid/unknown fragments reach the
                // runtime and any pending editor fragment is cleared. Routing console
                // submissions back through enqueueCode() can trap invalid code in the
                // pending queue instead of letting the runtime report the syntax error.
                this.log(`Executing on session: ${targetSession.sessionId}`, vscode.LogLevel.Debug);
                instance.executeCode(params.code, attribution, mode, errorBehavior, executionId);
                return { executionId };
            } catch (error) {
                const message = getErrorMessage(error);
                void vscode.window.showErrorMessage(`Cannot execute code: ${message}`);
                throw error;
            }
        });

        // Handle completion request
        connection.onRequest(ConsoleProtocol.CompleteRequest.type, async (params) => {
            this.log(`Complete request at position ${params.cursorPos}`, vscode.LogLevel.Debug);

            const targetSession = this._resolveSessionForRequest('complete', params.sessionId);
            if (targetSession) {
                const matches = await targetSession.getCompletions(params.code, params.cursorPos);
                return {
                    items: matches.map((m: string) => ({
                        label: m,
                        kind: 'text',
                    })),
                };
            }
            return { items: [] };
        });

        // Handle isComplete request (Positron pattern: use runtime isCodeFragmentComplete)
        connection.onRequest(ConsoleProtocol.IsCompleteRequest.type, async (params, token) => {
            try {
                this.log(
                    `IsComplete request: ${params.code.substring(0, 30)}...`,
                    vscode.LogLevel.Debug,
                );

                const targetSession = this._resolveSessionForRequest(
                    'isComplete',
                    params.sessionId,
                );
                if (!targetSession) {
                    throw new Error(`Console session '${params.sessionId ?? ''}' is not available`);
                }

                // A second Enter or explicit Cancel should release the webview
                // immediately even when the runtime's is_complete reply is slow.
                // The runtime request itself has no cancellation primitive, so
                // race it with the JSON-RPC cancellation token and ignore its
                // eventual result.
                const status = await Promise.race([
                    targetSession.isCodeFragmentComplete(params.code),
                    new Promise<undefined>((resolve) => {
                        if (token.isCancellationRequested) {
                            resolve(undefined);
                            return;
                        }
                        token.onCancellationRequested(() => resolve(undefined));
                    }),
                ]);
                if (status === undefined) {
                    return { status: 'unknown' as const };
                }
                const statusMap = {
                    [RuntimeCodeFragmentStatus.Complete]: 'complete',
                    [RuntimeCodeFragmentStatus.Incomplete]: 'incomplete',
                    [RuntimeCodeFragmentStatus.Invalid]: 'invalid',
                    [RuntimeCodeFragmentStatus.Unknown]: 'unknown',
                } satisfies Record<
                    RuntimeCodeFragmentStatus,
                    ConsoleProtocol.IsCompleteRequest.Result['status']
                >;
                return { status: statusMap[status] ?? 'unknown' };
            } catch (error) {
                const message = getErrorMessage(error);
                void vscode.window.showErrorMessage(`Cannot execute code: ${message}`);
                throw error;
            }
        });

        connection.onRequest(ConsoleProtocol.SubmitCodeRequest.type, async (params, token) => {
            const instance = this._resolveConsoleInstance('submitCode', params.sessionId);
            if (!instance) {
                return { status: 'failed' as const };
            }
            const cancellation = token.onCancellationRequested(() => {
                instance.cancelCodeSubmission();
            });
            try {
                const status = await instance.submitCode(
                    params.code,
                    { source: 'console' },
                    params.checkCompleteness,
                );
                return { status };
            } finally {
                cancellation.dispose();
            }
        });

        connection.onRequest(
            ConsoleProtocol.CancelCompletenessCheckRequest.type,
            async (params) => {
                this._resolveConsoleInstance(
                    'cancelCompletenessCheck',
                    params.sessionId,
                )?.cancelCompletenessCheck();
            },
        );

        connection.onRequest(ConsoleProtocol.CancelSubmissionRequest.type, async (params) => {
            this._resolveConsoleInstance(
                'cancelSubmission',
                params.sessionId,
            )?.cancelCodeSubmission();
        });

        // Handle interrupt request
        connection.onRequest(ConsoleProtocol.InterruptRequest.type, async (params) => {
            this.log('Interrupt request received', vscode.LogLevel.Debug);

            const instance = this._resolveConsoleInstance('interrupt', params?.sessionId);
            if (instance) {
                await instance.interrupt();
            }
        });
    }

    private _registerConsoleActionHandlers(connection: MessageConnection): void {
        connection.onRequest(ConsoleProtocol.WorkspaceRequestTrustRequest.type, async () => {
            await vscode.commands.executeCommand('workbench.trust.manage');
        });

        // Clipboard access from a webview is not reliable in every VS Code host
        // (notably remote and browser hosts). Route text writes through VS Code's
        // clipboard service, matching the service-backed path used by Positron.
        connection.onRequest(ConsoleProtocol.WriteClipboardTextRequest.type, async (params) => {
            await vscode.env.clipboard.writeText(params.text);
        });

        connection.onRequest(ConsoleProtocol.RunErrorSuggestionRequest.type, async (params) => {
            const instance = this._consoleService?.getConsoleInstance(params.sessionId);
            if (!instance) {
                throw new Error(`Console session '${params.sessionId}' is no longer available.`);
            }
            await instance.runErrorSuggestion(params.itemId, params.suggestionId);
        });

        // Handle clear console request (user action)
        connection.onRequest(ConsoleProtocol.ClearConsoleRequest.type, async (params) => {
            const instance = this._resolveConsoleInstance('clearConsole', params?.sessionId);
            if (instance) {
                if (instance.clearConsole()) {
                    this.clearOutput(instance.sessionId, 'user');
                }
            }
        });

        // Handle toggle word wrap request
        connection.onRequest(ConsoleProtocol.ToggleWordWrapRequest.type, async (params) => {
            const instance = this._resolveConsoleInstance('toggleWordWrap', params?.sessionId);
            if (instance) {
                instance.toggleWordWrap();
            }
        });

        // Handle toggle trace request
        connection.onRequest(ConsoleProtocol.ToggleTraceRequest.type, async (params) => {
            const instance = this._resolveConsoleInstance('toggleTrace', params?.sessionId);
            if (instance) {
                instance.toggleTrace();
            }
        });

        connection.onRequest(
            'console/openInEditor',
            async (params: { sessionId?: string; code?: string }) => {
                const code = typeof params?.code === 'string' ? params.code : undefined;
                const success = await this.openCodeInEditor(params?.sessionId, code);
                return success
                    ? { success: true }
                    : { success: false, error: 'No code to open in editor' };
            },
        );

        // Handle replyPrompt request (readline response)
        connection.onRequest(ConsoleProtocol.ReplyPromptRequest.type, async (params) => {
            this.log(`ReplyPrompt request: id=${params.id}`, vscode.LogLevel.Debug);

            const instance = this._resolveConsoleInstance('replyPrompt', params.sessionId);
            if (instance) {
                instance.replyToPrompt(params.value);
            }
        });
    }

    private _registerSessionHandlers(connection: MessageConnection): void {
        // Handle list sessions request
        connection.onRequest(SessionProtocol.ListSessionsRequest.type, async () => {
            // Backward-compatible fallback: first list request implies webview is ready.
            if (!this._webviewReady) {
                this._webviewReady = true;
                this._flushPendingConsoleSync();
            }

            if (!this._sessionManager && !this._consoleService) {
                return { sessions: [], activeSessionId: undefined };
            }
            return this._buildSessionInfoSnapshot();
        });

        // Handle create session request
        connection.onRequest(SessionProtocol.CreateSessionRequest.type, async (params) => {
            this.log(
                `Create session request: ${params.name || '(runtime default)'}`,
                vscode.LogLevel.Debug,
            );
            if (!this._sessionManager) {
                throw new Error('Session manager not available');
            }
            try {
                const requestedName = params.name?.trim();
                let session: RuntimeSession | undefined;
                if (params.showRuntimePicker) {
                    if (!this._createSessionFromPicker) {
                        throw new Error('Session picker not available');
                    }
                    session = await this._createSessionFromPicker(requestedName || undefined);
                } else {
                    session = await this._sessionManager.startConsoleSession(
                        requestedName || undefined,
                    );
                }

                if (!session) {
                    return {};
                }

                // The application wires lifecycle subscriptions from the
                // session-start event. This idempotent call also publishes a
                // fresh session snapshot after the picker flow completes.
                this.subscribeToSession(session);
                const sessions = this._sessionSnapshotBuilder.buildSessionsWithConsoleOverlay();
                return {
                    session: sessions.find((candidate) => candidate.id === session.sessionId),
                };
            } catch (error) {
                const message = getErrorMessage(error);
                this.log(`Create session request failed: ${message}`, vscode.LogLevel.Error);
                void vscode.window.showErrorMessage(`Failed to create session: ${message}`);
                this._sendSessionInfoUpdate();
                throw error;
            }
        });

        // Handle stop session request
        connection.onRequest(SessionProtocol.StopSessionRequest.type, async (params) => {
            this.log(`Stop session request: ${params.sessionId}`, vscode.LogLevel.Debug);
            if (!this._sessionManager) {
                throw new Error('Session manager not available');
            }
            if (!params.sessionId) {
                this._warnMissingSession('stopSession');
                return;
            }
            // Stopping an internal debugger can restore the workbench view
            // that preceded it. A close initiated in Console must stay here.
            const view = this.view;
            const keepConsoleVisible = view?.visible === true;
            const visibilityListener =
                view && keepConsoleVisible
                    ? view.onDidChangeVisibility(() => {
                          if (this.view === view && !view.visible) {
                              view.show(true);
                          }
                      })
                    : undefined;
            try {
                if (!this._sessionManager.getSession(params.sessionId)) {
                    this._consoleService?.deletePositronConsoleSession(params.sessionId);
                } else {
                    await this._sessionManager.deleteSession(params.sessionId);
                }
            } catch (error) {
                const message = getErrorMessage(error);
                void vscode.window.showErrorMessage(
                    vscode.l10n.t('Failed to delete session: {0}', message),
                );
                throw error;
            } finally {
                this._sendSessionInfoUpdate();
                visibilityListener?.dispose();
                if (view && keepConsoleVisible && this.view === view) {
                    view.show(false);
                }
            }
        });

        // Handle restart session request
        connection.onRequest(SessionProtocol.RestartSessionRequest.type, async (params) => {
            this.log(`Restart session request: ${params.sessionId}`, vscode.LogLevel.Debug);
            if (!this._sessionManager) {
                throw new Error('Session manager not available');
            }
            if (!params.sessionId) {
                this._warnMissingSession('restartSession');
                return;
            }

            await this._sessionManager.restartSession(
                params.sessionId,
                'console/restartSession request',
            );
        });

        // Handle switch session request
        connection.onRequest(SessionProtocol.SwitchSessionRequest.type, async (params) => {
            this.log(`Switch session request: ${params.sessionId}`, vscode.LogLevel.Debug);
            if (!this._sessionManager) {
                throw new Error('Session manager not available');
            }
            if (!params.sessionId) {
                this._warnMissingSession('switchSession');
                return;
            }
            if (this._sessionManager.getSession(params.sessionId)) {
                await this._sessionManager.focusSession(params.sessionId);
            } else if (!this._consoleService?.getConsoleInstance(params.sessionId)) {
                throw new Error(`Session ${params.sessionId} not found`);
            }
            this._consoleService?.setActivePositronConsoleSession(params.sessionId);
            // Inactive sessions are intentionally not hydrated on Webview
            // startup. Pull the current bounded snapshot only when the user
            // actually switches to the session.
            this._ensureSessionInitialized(params.sessionId);
            // Foreground/active-session events publish the authoritative
            // session snapshot. Avoid a second identical full session/info.
        });

        // Handle rename session request
        connection.onRequest(SessionProtocol.RenameSessionRequest.type, async (params) => {
            this.log(
                `Rename session request: ${params.sessionId} -> ${params.newName}`,
                vscode.LogLevel.Debug,
            );
            if (!this._sessionManager) {
                throw new Error('Session manager not available');
            }
            if (!params.sessionId) {
                this._warnMissingSession('renameSession');
                return;
            }
            const session = this._sessionManager.getSession(params.sessionId);
            if (
                session?.sessionMetadata.sessionMode !== LanguageRuntimeSessionMode.Console ||
                session.state === 'exited'
            )
                return;
            const name =
                params.newName ??
                (await vscode.window.showInputBox({
                    title: vscode.l10n.t('Rename Console Session'),
                    value: session.sessionMetadata.sessionName,
                }));
            if (!name?.trim() || this._sessionManager.getSession(params.sessionId) !== session)
                return;
            this._sessionManager.updateSessionName(params.sessionId, name.trim());
            this._sendSessionInfoUpdate();
        });
    }

    private _registerOutputNavigationHandlers(connection: MessageConnection): void {
        connection.onRequest(SessionProtocol.ListOutputChannelsRequest.type, async (params) => {
            if (!this._sessionManager) {
                return { channels: [] };
            }

            const session = this._sessionManager.getSession(params.sessionId);
            if (!session) {
                this._warnMissingSession('listOutputChannels');
                return { channels: [] };
            }

            return {
                channels: session.listOutputChannels(),
            };
        });

        connection.onRequest(SessionProtocol.ShowOutputChannelRequest.type, async (params) => {
            if (!this._sessionManager) {
                throw new Error('Session manager not available');
            }

            const session = this._sessionManager.getSession(params.sessionId);
            if (!session) {
                this._warnMissingSession('showOutputChannel');
                return;
            }

            session.showOutput(params.channel);
        });

        // Handle console width change notification.
        // The language extension layer owns syncing width into language runtimes.
        connection.onNotification(ConsoleProtocol.SetConsoleWidthNotification.type, (params) => {
            this.log(`Console width change: ${params.widthInChars} chars`, vscode.LogLevel.Debug);
            this._consoleService?.setConsoleWidth(params.widthInChars);
        });

        connection.onNotification(
            ConsoleProtocol.ConsoleOpenFileNotification.type,
            async (params) => {
                const instance = params?.sessionId
                    ? this._consoleService?.getConsoleInstance(params.sessionId)
                    : undefined;
                if (!instance) {
                    return;
                }
                try {
                    await openConsoleFile(params, instance.workingDirectory);
                } catch (error) {
                    this.log(
                        `Failed to open console file: ${getErrorMessage(error)}`,
                        vscode.LogLevel.Warning,
                    );
                    void vscode.window.showWarningMessage(
                        vscode.l10n.t('Could not open console file: {0}', params.path),
                    );
                }
            },
        );

        connection.onNotification(
            ConsoleProtocol.ConsoleOpenExternalNotification.type,
            (params) => {
                if (!params?.url) {
                    return;
                }

                try {
                    const uri = vscode.Uri.parse(params.url, true);
                    if (uri.scheme !== 'http' && uri.scheme !== 'https') {
                        this.log(
                            `Blocked non-http(s) external URL from console output: ${params.url}`,
                            vscode.LogLevel.Warning,
                        );
                        return;
                    }
                    void vscode.env.openExternal(uri);
                } catch (error) {
                    this.log(
                        `Failed to open external URL from console output: ${getErrorMessage(error)}`,
                        vscode.LogLevel.Warning,
                    );
                }
            },
        );
    }

    /**
     * Sends session info update to webview
     */
    private _sendSessionInfoUpdate(): void {
        if (!this._sessionManager && !this._consoleService) {
            this.log('_sendSessionInfoUpdate: No session source', vscode.LogLevel.Warning);
            return;
        }

        if (!this._connection) {
            this.log('_sendSessionInfoUpdate: Connection not ready', vscode.LogLevel.Debug);
            return;
        }

        if (!this._webviewReady) {
            this.log('_sendSessionInfoUpdate: Webview not ready', vscode.LogLevel.Debug);
            return;
        }

        this._connection.sendNotification(
            SessionProtocol.SessionInfoNotification.type,
            this._buildSessionInfoSnapshot(),
        );
    }

    private _flushPendingConsoleSync(): void {
        if (!this._connection || !this._webviewReady) {
            return;
        }

        if (this._sessionManager || this._consoleService) {
            this._sendSessionInfoUpdate();
        }
        this._sendRuntimeStartupPhaseChanged();
        void this._sendConsoleThemeChanged();
        this._sendConsoleSettingsChanged();

        if (this._pendingRestoreStatesForInstances) {
            this._sendRestoreStatesForInstances();
            this._pendingRestoreStatesForInstances = false;
        }

        if (this._pendingLanguageSupportAssetsRefresh) {
            this._sendLanguageSupportAssetsChanged();
        }
    }

    private _buildSessionInfoSnapshot(): SessionProtocol.SessionInfoNotification.Params {
        const sessions = this._sessionSnapshotBuilder
            .buildSessionsWithConsoleOverlay()
            .map((session) => {
                const icon = session.base64EncodedIconSvg;
                if (!icon) {
                    this._publishedSessionIconHashes.delete(session.id);
                    return session;
                }
                const hash = createHash('sha256').update(icon).digest('hex');
                if (this._publishedSessionIconHashes.get(session.id) === hash) {
                    const { base64EncodedIconSvg: _omitted, ...withoutRepeatedIcon } = session;
                    return withoutRepeatedIcon;
                }
                this._publishedSessionIconHashes.set(session.id, hash);
                return session;
            });
        const liveSessionIds = new Set(sessions.map((session) => session.id));
        for (const sessionId of this._publishedSessionIconHashes.keys()) {
            if (!liveSessionIds.has(sessionId)) {
                this._publishedSessionIconHashes.delete(sessionId);
            }
        }

        return {
            sessions,
            activeSessionId: this._sessionSnapshotBuilder.resolveForegroundConsoleSessionId(
                sessions,
                [
                    // Follow the console service first so provisional sessions created
                    // from onWillStartSession become active before the runtime is ready.
                    this._consoleService?.activePositronConsoleInstance?.sessionId,
                    this._sessionManager?.activeSessionId,
                ],
            ),
        };
    }

    private async _sendConsoleThemeChanged(): Promise<void> {
        if (!this._connection || !this._webviewReady) {
            return;
        }

        const theme = await this._consoleThemeProvider.getConsoleThemeData();
        this._connection.sendNotification(ConsoleProtocol.ConsoleThemeChangedNotification.type, {
            theme,
        });
    }

    private _sendLanguageSupportAssetsChanged(): void {
        if (!this._connection || !this._webviewReady || !this._view) {
            this._pendingLanguageSupportAssetsRefresh = true;
            return;
        }

        this._connection.sendNotification(
            ConsoleProtocol.LanguageSupportAssetsChangedNotification.type,
            {
                modules: this._getLanguageMonacoSupportModuleUris(this._view.webview),
                grammars: this._getLanguageTextMateGrammarDefinitions(this._view.webview),
            },
        );
        this._pendingLanguageSupportAssetsRefresh = false;
    }

    private _sendRuntimeStartupPhaseChanged(): void {
        if (!this._connection || !this._webviewReady || !this._runtimeStartupService) {
            return;
        }

        const phase = this._runtimeStartupService.startupPhase;
        if (phase === 'complete' || phase === 'discovering' || phase === 'awaitingTrust') {
            this._runtimeStartupEvent = undefined;
        }

        this._connection.sendNotification(ConsoleProtocol.RuntimeStartupPhaseNotification.type, {
            phase,
            discoveredCount: this._runtimeStartupService.discoveredRuntimeCount,
            expectedCount: this._runtimeStartupService.lastDiscoveryRuntimeCount,
            latestRuntimePath: this._latestDiscoveredRuntimePath,
            runtimeStartupEvent: this._runtimeStartupEvent,
        });
    }

    private _warnMissingSession(action: string): void {
        if (this._missingSessionWarnings.has(action)) {
            return;
        }
        this._missingSessionWarnings.add(action);
        this.log(
            `[ConsoleViewProvider] ${action} missing sessionId; dropping`,
            vscode.LogLevel.Warning,
        );
    }

    private _resolveSessionForRequest(
        action: string,
        sessionId?: string,
    ): RuntimeSession | undefined {
        if (!sessionId) {
            this._warnMissingSession(action);
            return undefined;
        }

        const session = this._sessionManager?.getSession(sessionId);

        if (!session) {
            this.log(
                `[ConsoleViewProvider] ${action}: session ${sessionId} not found`,
                vscode.LogLevel.Warning,
            );
        }

        return session;
    }

    private _resolveConsoleInstance(
        action: string,
        sessionId?: string,
    ): IPositronConsoleInstance | undefined {
        if (!this._consoleService) {
            this.log(
                `[ConsoleViewProvider] ${action}: console service not available`,
                vscode.LogLevel.Debug,
            );
            return undefined;
        }

        const instance = sessionId
            ? this._consoleService.getConsoleInstance(sessionId)
            : this._consoleService.activePositronConsoleInstance;

        if (!instance) {
            this.log(
                `[ConsoleViewProvider] ${action}: console instance not found`,
                vscode.LogLevel.Debug,
            );
        }

        return instance;
    }

    protected _getHtmlContent(webview: vscode.Webview): string {
        const scriptUri = this._getWebviewUri(webview, 'webview', 'dist', 'console', 'index.js');
        const commonStyleUri = this._getWebviewUri(
            webview,
            'webview',
            'dist',
            'common',
            'index.css',
        );
        const styleUri = this._getWebviewUri(webview, 'webview', 'dist', 'console', 'index.css');
        const monacoStyleUri = this._getWebviewUri(
            webview,
            'webview',
            'dist',
            'setup',
            'index.css',
        );
        const languageMonacoSupportModules = this._serializeInlineScriptData(
            this._getLanguageMonacoSupportModuleUris(webview),
        );
        const languageTextMateGrammars = this._serializeInlineScriptData(
            this._getLanguageTextMateGrammarDefinitions(webview),
        );
        const nonce = this._getNonce();

        return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src ${webview.cspSource} 'nonce-${nonce}' 'wasm-unsafe-eval'; font-src ${webview.cspSource} data:; img-src ${webview.cspSource} data:; connect-src ${webview.cspSource}; worker-src blob:;">
    <link href="${monacoStyleUri}" rel="stylesheet">
    <link href="${commonStyleUri}" rel="stylesheet">
    <link href="${styleUri}" rel="stylesheet">
    <title>Console</title>
</head>
<body>
    <div id="app"></div>
    <script nonce="${nonce}">
        globalThis.__arkLanguageMonacoSupportModules = ${languageMonacoSupportModules};
        globalThis.__arkLanguageTextMateGrammars = ${languageTextMateGrammars};
    </script>
    ${this._getLocalizationInlineScript(nonce)}
    <script type="module" nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
    }

    /**
     * Gets the configured console scrollback size.
     */
    private _getScrollbackSize(): number {
        const config = vscode.workspace.getConfiguration(CoreConfigurationSections.supervisor);
        const size = config.get<number>('console.scrollbackSize');
        if (typeof size === 'number' && Number.isFinite(size)) {
            return Math.max(1000, Math.min(20000, size));
        }
        return 10000;
    }

    /**
     * Gets the configured console settings.
     */
    private _getConsoleSettings(): ConsoleProtocol.ConsoleSettings {
        const config = vscode.workspace.getConfiguration(CoreConfigurationSections.supervisor);
        const rootConfig = vscode.workspace.getConfiguration();
        const editorConfig = vscode.workspace.getConfiguration('editor');

        const appearance = resolveConsoleAppearance({
            configuredFontFamily: config.get<string>('console.fontFamily'),
            editorFontFamily: editorConfig.get<string>('fontFamily'),
            configuredFontSize: config.get<number>('console.fontSize'),
            configuredFontSizeInspection: config.inspect<number>('console.fontSize'),
            editorFontSize: editorConfig.get<number>('fontSize'),
            configuredLineHeight: config.get<number>('console.lineHeight'),
            configuredLineHeightInspection: config.inspect<number>('console.lineHeight'),
            editorLineHeight: editorConfig.get<number>('lineHeight'),
        });

        return {
            scrollbackSize: this._getScrollbackSize(),
            fontFamily: appearance.fontFamily,
            fontSize: appearance.fontSize,
            lineHeight: appearance.lineHeight,
            fontLigatures:
                config.get<string>('console.fontLigatures') ||
                editorConfig.get<string>('fontLigatures', 'off'),
            fontVariations:
                config.get<string>('console.fontVariations') ||
                editorConfig.get<string>('fontVariations', 'off'),
            fontWeight:
                config.get<string>('console.fontWeight') ||
                editorConfig.get<string>('fontWeight', 'normal'),
            letterSpacing: config.get<number>(
                'console.letterSpacing',
                editorConfig.get<number>('letterSpacing', 0),
            ),
            showResourceMonitor: config.get<boolean>('console.showResourceMonitor', true),
            promptWhenIncomplete: rootConfig.get<boolean>(
                CoreConfigurationKeys.consolePromptWhenIncomplete,
                true,
            ),
            sashSize: Math.max(1, Math.min(20, rootConfig.get<number>('workbench.sashSize', 4))),
            tabsEnabled: config.get('console.tabs.enabled', true),
            inlineSuggestions: resolveInlineSuggestions(config),
            editorOptions: resolveConsoleEditorSettings(editorConfig, config),
        };
    }

    /**
     * Sends the current console settings to the webview.
     */
    private _sendConsoleSettingsChanged(): void {
        if (!this._connection || !this._webviewReady) {
            return;
        }

        this._connection.sendNotification(
            ConsoleProtocol.ConsoleSettingsChangedNotification.type,
            this._getConsoleSettings(),
        );
    }

    /**
     * Clears the console output
     */
    clearOutput(sessionId: string, reason?: 'user' | 'runtime'): void {
        if (!sessionId) {
            this._warnMissingSession('clearOutput');
            return;
        }
        this._lastClearReasons.set(sessionId, reason);
        if (reason === 'user') {
            this._sendFocusInput(sessionId);
        }
    }

    /**
     * Sends a reveal execution request to the webview.
     */
    sendRevealExecution(executionId: string, sessionId?: string): void {
        if (!sessionId) {
            this._warnMissingSession('revealExecution');
            return;
        }
        this._connection?.sendNotification(ConsoleProtocol.RevealExecutionNotification.type, {
            executionId,
            sessionId,
        });
    }

    private _sendFocusInput(sessionId: string): void {
        this._connection?.sendNotification(ConsoleProtocol.FocusInputNotification.type, {
            sessionId,
        });
    }

    private _sendPasteText(sessionId: string, text: string): void {
        this._connection?.sendNotification(ConsoleProtocol.PasteTextNotification.type, {
            sessionId,
            text,
        });
    }

    private _sendSelectAll(sessionId: string): void {
        this._connection?.sendNotification(ConsoleProtocol.SelectAllNotification.type, {
            sessionId,
        });
    }

    private _sendHistoryNavigateUp(sessionId: string, usingPrefixMatch: boolean): void {
        this._connection?.sendNotification(
            ConsoleProtocol.NavigateInputHistoryUpNotification.type,
            {
                sessionId,
                usingPrefixMatch,
            },
        );
    }

    private _sendHistoryNavigateDown(sessionId: string): void {
        this._connection?.sendNotification(
            ConsoleProtocol.NavigateInputHistoryDownNotification.type,
            { sessionId },
        );
    }

    private _sendHistoryClear(sessionId: string): void {
        this._connection?.sendNotification(ConsoleProtocol.ClearInputHistoryNotification.type, {
            sessionId,
        });
    }

    private _sendPendingInputChanged(
        sessionId: string,
        code: string | undefined,
        inputPrompt: string,
    ): void {
        this._connection?.sendNotification(ConsoleProtocol.PendingInputChangedNotification.type, {
            sessionId,
            code,
            inputPrompt,
        });
    }

    private _sendHistoryAdd(sessionId: string, code: string): void {
        const trimmed = code.trim();
        if (!trimmed) {
            return;
        }
        this._connection?.sendNotification(ConsoleProtocol.HistoryAddNotification.type, {
            sessionId,
            input: trimmed,
            when: Date.now(),
        });
    }

    private _publishResourceUsage(publication: ConsoleResourceUsagePublication): Promise<void> {
        if (!this._connection || !this._webviewReady) {
            return Promise.reject(new Error('Console webview is not ready'));
        }
        return this._connection.sendNotification(
            ConsoleProtocol.ResourceUsageSnapshotNotification.type,
            publication,
        );
    }

    private _updateResourceUsagePublishingState(): void {
        const resourceMonitorEnabled = vscode.workspace
            .getConfiguration(CoreConfigurationSections.supervisor)
            .get<boolean>('console.showResourceMonitor', true);
        this._resourceUsageCoordinator.setActive(
            this._webviewReady &&
                this._consoleViewVisible &&
                this._windowFocused &&
                resourceMonitorEnabled,
        );
    }

    private _disposeResourceUsageSurfaceListeners(): void {
        for (const disposable of this._resourceUsageSurfaceDisposables.splice(0)) {
            disposable.dispose();
        }
    }

    private _sendSessionMetadataUpdate(
        sessionId: string,
        metadata: {
            trace?: boolean;
            wordWrap?: boolean;
            inputPrompt?: string;
            continuationPrompt?: string;
            workingDirectory?: string | null;
        },
    ): void {
        if (!this._connection || !this._webviewReady) {
            this._pendingRestoreStatesForInstances = true;
            return;
        }

        // The latest metadata will be included in the initial snapshot when
        // this inactive session is selected. Sending deltas before hydration
        // would create a sequence gap and force another full state request.
        if (!this._initializedSessions.has(sessionId)) {
            return;
        }

        const syncSeq = this._nextSyncSeq(sessionId);
        this._connection.sendNotification(
            ConsoleProtocol.ConsoleSessionMetadataChangedNotification.type,
            {
                sessionId,
                syncSeq,
                ...metadata,
            },
        );
    }

    private _sendRuntimeChanges(
        sessionId: string,
        changes: ConsoleProtocol.ConsoleRuntimeChange[],
    ): void {
        if (!this._connection || !this._webviewReady) {
            this._pendingRestoreStatesForInstances = true;
            return;
        }

        if (!this._initializedSessions.has(sessionId)) {
            return;
        }

        if (changes.length === 0) {
            return;
        }

        const syncSeq = this._nextSyncSeq(sessionId);
        this._connection.sendNotification(ConsoleProtocol.ConsoleRuntimeChangesNotification.type, {
            sessionId,
            syncSeq,
            changes,
        });
    }

    // =========================================================================
    // Runtime Event Bus Handlers (Positron 1:1 Pattern)
    // =========================================================================

    /**
     * Subscribes to RuntimeSessionService runtime-global UI events.
     */
    private _subscribeToRuntimeEvents(): void {
        if (!this._sessionManager) {
            return;
        }

        this._consoleServiceDisposables.push(
            this._sessionManager.onDidReceiveRuntimeEvent((runtimeEvent) => {
                this._handleRuntimeEvent(runtimeEvent);
            }),
        );
    }

    /**
     * Handles runtime-global UI events (UiFrontendEvent).
     */
    private _handleRuntimeEvent(runtimeEvent: ILanguageRuntimeGlobalEvent): void {
        const sessionId = runtimeEvent.session_id;
        switch (runtimeEvent.event.name) {
            case UiFrontendEvent.ClearConsole:
                if (this._consoleService?.getConsoleInstance(sessionId)?.clearConsole()) {
                    this.clearOutput(sessionId, 'runtime');
                }
                break;
        }
    }

    // =========================================================================
    // Console Service Event Subscriptions (Positron 1:1 Pattern)
    // =========================================================================

    /**
     * Subscribes to PositronConsoleService events to forward them to the webview.
     * This implements the Positron 1:1 event-driven pattern for session lifecycle.
     */
    private _subscribeToConsoleServiceEvents(): void {
        if (!this._consoleService) {
            return;
        }

        this.log(
            '[ConsoleViewProvider] Subscribing to console service events',
            vscode.LogLevel.Debug,
        );

        // Forward onDidStartPositronConsoleInstance to webview
        this._consoleServiceDisposables.push(
            this._consoleService.onDidStartPositronConsoleInstance((instance) => {
                this.log(
                    `[ConsoleViewProvider] Console instance started: ${instance.sessionId}`,
                    vscode.LogLevel.Debug,
                );
                this._sendSessionInfoUpdate();
                this._subscribeToConsoleInstanceEvents(instance);
            }),
        );

        // Forward onDidDeletePositronConsoleInstance to webview
        this._consoleServiceDisposables.push(
            this._consoleService.onDidDeletePositronConsoleInstance((instance) => {
                this.log(
                    `[ConsoleViewProvider] Console instance deleted: ${instance.sessionId}`,
                    vscode.LogLevel.Debug,
                );
                this._unsubscribeFromConsoleInstanceEvents(instance.sessionId);
                this._suppressStartupNotificationOnce.delete(instance.sessionId);
                this._sendSessionInfoUpdate();
            }),
        );

        // Forward onDidChangeActivePositronConsoleInstance to webview
        this._consoleServiceDisposables.push(
            this._consoleService.onDidChangeActivePositronConsoleInstance((instance) => {
                this.log(
                    `[ConsoleViewProvider] Active console instance changed: ${instance?.sessionId || 'none'}`,
                    vscode.LogLevel.Debug,
                );
                this._sendSessionInfoUpdate();
                if (instance) {
                    this._ensureSessionInitialized(instance.sessionId);
                }
            }),
        );

        // Forward reveal execution requests to webview
        this._consoleServiceDisposables.push(
            this._consoleService.onDidRevealExecution((event) => {
                this.sendRevealExecution(event.executionId, event.sessionId);
            }),
        );

        this._consoleServiceDisposables.push(
            this._consoleService.onDidChangePendingInput((event) => {
                this._sendPendingInputChanged(event.sessionId, event.code, event.inputPrompt);
            }),
        );

        // Forward console settings changes to the webview.
        this._consoleServiceDisposables.push(
            vscode.workspace.onDidChangeConfiguration((e) => {
                if (e.affectsConfiguration('workbench.iconTheme')) {
                    void this._sendConsoleThemeChanged();
                }
                if (e.affectsConfiguration(CoreConfigurationKeys.consoleShowResourceMonitor)) {
                    this._updateResourceUsagePublishingState();
                }
                if (
                    e.affectsConfiguration(CoreConfigurationKeys.consoleScrollbackSize) ||
                    e.affectsConfiguration(CoreConfigurationKeys.consoleFontSize) ||
                    e.affectsConfiguration(CoreConfigurationKeys.consoleFontFamily) ||
                    e.affectsConfiguration(CoreConfigurationKeys.consoleLineHeight) ||
                    e.affectsConfiguration(CoreConfigurationKeys.consoleFontLigatures) ||
                    e.affectsConfiguration(CoreConfigurationKeys.consoleFontVariations) ||
                    e.affectsConfiguration(CoreConfigurationKeys.consoleFontWeight) ||
                    e.affectsConfiguration(CoreConfigurationKeys.consoleLetterSpacing) ||
                    e.affectsConfiguration(CoreConfigurationKeys.consoleShowResourceMonitor) ||
                    e.affectsConfiguration(CoreConfigurationKeys.consolePromptWhenIncomplete) ||
                    e.affectsConfiguration(
                        CoreConfigurationKeys.consoleQuickSuggestionsMinimumLength,
                    ) ||
                    e.affectsConfiguration(CoreConfigurationKeys.consoleTabSuggest) ||
                    e.affectsConfiguration(CoreConfigurationKeys.consoleTabsEnabled) ||
                    e.affectsConfiguration(CoreConfigurationKeys.consoleInlineSuggestions) ||
                    e.affectsConfiguration(CoreConfigurationKeys.consoleSuggestNextCommand) ||
                    e.affectsConfiguration(CoreConfigurationKeys.consoleInlineSuggestionsDelay) ||
                    e.affectsConfiguration(
                        CoreConfigurationKeys.consoleInlineSuggestionsMaxLines,
                    ) ||
                    e.affectsConfiguration(
                        CoreConfigurationKeys.consoleInlineSuggestionsMinCharacters,
                    ) ||
                    e.affectsConfiguration('workbench.sashSize') ||
                    e.affectsConfiguration('editor')
                ) {
                    this._sendConsoleSettingsChanged();
                }
            }),
        );

        // Seed existing instances (in case provider is created after sessions)
        for (const instance of this._consoleService.positronConsoleInstances) {
            this._subscribeToConsoleInstanceEvents(instance);
        }
    }

    private _subscribeToConsoleInstanceEvents(instance: IPositronConsoleInstance): void {
        const sessionId = instance.sessionId;
        if (this._consoleInstanceSubscriptions.has(sessionId)) {
            return;
        }

        const disposables: vscode.Disposable[] = [];

        disposables.push(
            instance.onFocusInput(() => {
                this._sendFocusInput(sessionId);
            }),
        );

        disposables.push(
            instance.onDidPasteText((text) => {
                this._sendPasteText(sessionId, text);
            }),
        );

        disposables.push(
            instance.onDidSelectAll(() => {
                this._sendSelectAll(sessionId);
            }),
        );

        disposables.push(
            instance.onDidNavigateInputHistoryUp((e) => {
                this._sendHistoryNavigateUp(sessionId, e.usePrefixMatch ?? false);
            }),
        );

        disposables.push(
            instance.onDidNavigateInputHistoryDown(() => {
                this._sendHistoryNavigateDown(sessionId);
            }),
        );

        disposables.push(
            instance.onDidClearInputHistory(() => {
                this._sendHistoryClear(sessionId);
            }),
        );

        // Add executed code to webview history (1:1 Positron pattern).
        // In Positron, consoleInput.tsx listens for onDidExecuteCode and adds the
        // code to its local HistoryNavigator2. Here we bridge the same event to
        // the webview via the historyAdd notification so that code executed from
        // the editor (Ctrl+Enter) is available for ArrowUp/Down recall.
        disposables.push(
            instance.onDidExecuteCode(({ code, mode }) => {
                if (
                    mode === RuntimeCodeExecutionMode.Interactive ||
                    mode === RuntimeCodeExecutionMode.NonInteractive
                ) {
                    this._sendHistoryAdd(sessionId, code);
                }
            }),
        );

        disposables.push(
            instance.setInputDraftReader(async (token) => {
                const connection = this._connection;
                if (!connection || !this._webviewReady) {
                    return undefined;
                }
                try {
                    return (
                        await connection.sendRequest(
                            ConsoleProtocol.GetInputDraftRequest.type,
                            { sessionId },
                            token,
                        )
                    ).draft;
                } catch (error) {
                    if (token.isCancellationRequested) {
                        throw new vscode.CancellationError();
                    }
                    this.log(
                        `Console draft unavailable: ${getErrorMessage(error)}`,
                        vscode.LogLevel.Debug,
                    );
                    return undefined;
                }
            }),
        );
        disposables.push(
            instance.onDidRequestInputEdit((edit) => {
                const connection = this._connection;
                if (!connection || !this._webviewReady) {
                    return;
                }
                void connection
                    .sendRequest(ConsoleProtocol.ApplyInputEditRequest.type, { sessionId, ...edit })
                    .catch((error) => {
                        this.log(
                            `Console input edit unavailable: ${getErrorMessage(error)}`,
                            vscode.LogLevel.Debug,
                        );
                        if (this._connection === connection) {
                            connection.sendNotification(
                                ConsoleProtocol.SetPendingCodeNotification.type,
                                { sessionId, ...edit },
                            );
                        }
                    });
            }),
        );
        disposables.push(
            instance.onDidChangeCodeSubmissionInProgress((submitting) => {
                this._connection?.sendNotification(
                    ConsoleProtocol.SubmissionStateChangedNotification.type,
                    {
                        sessionId,
                        submitting,
                        version: instance.submissionStateVersion,
                    },
                );
            }),
        );

        disposables.push(
            instance.onDidChangePrompt(() => {
                this._sendSessionMetadataUpdate(sessionId, {
                    inputPrompt: instance.inputPrompt,
                    continuationPrompt: instance.continuationPrompt,
                });
                this._sendSessionInfoUpdate();
            }),
        );

        disposables.push(
            instance.onDidChangeWorkingDirectory((workingDirectory) => {
                this._sendSessionMetadataUpdate(sessionId, {
                    workingDirectory: workingDirectory ?? null,
                });
            }),
        );

        disposables.push(
            instance.onDidChangeWordWrap(() => {
                this._sendSessionMetadataUpdate(sessionId, {
                    wordWrap: instance.wordWrap,
                });
            }),
        );

        disposables.push(
            instance.onDidChangeTrace(() => {
                this._sendSessionMetadataUpdate(sessionId, {
                    trace: instance.trace,
                });
            }),
        );

        disposables.push(
            instance.onDidAttachSession(() => {
                this._sendSessionInfoUpdate();
            }),
        );

        disposables.push(
            instance.onDidChangeState(() => {
                this._sendSessionInfoUpdate();
            }),
        );

        disposables.push(
            instance.onDidChangeRuntimeItems((events) => {
                if (events.some((event) => event.kind === 'restore')) {
                    this._sendSessionInfoUpdate();
                    if (this._initializedSessions.has(sessionId)) {
                        this._sendRestoreStateForInstance(sessionId);
                    }
                    return;
                }

                if (
                    events.some(
                        (event) =>
                            event.kind === 'appendActivityItem' && event.item.type === 'prompt',
                    )
                ) {
                    this._sendSessionInfoUpdate();
                }

                const changes: ConsoleProtocol.ConsoleRuntimeChange[] = [];
                for (const event of events) {
                    switch (event.kind) {
                        case 'appendRuntimeItem':
                            changes.push({
                                kind: 'appendRuntimeItem',
                                runtimeItem: event.item,
                            });
                            break;
                        case 'replaceRuntimeItem':
                            changes.push({
                                kind: 'replaceRuntimeItem',
                                targetId: event.targetId,
                                runtimeItem: event.item,
                            });
                            break;
                        case 'appendActivityItem':
                            changes.push({
                                kind: 'appendActivityItem',
                                parentId: event.parentId,
                                activityItem: event.item,
                            });
                            break;
                        case 'replaceActivityOutput':
                            changes.push({
                                kind: 'replaceActivityOutput',
                                parentId: event.parentId,
                                outputId: event.outputId,
                                activityItem: event.item,
                            });
                            break;
                        case 'clearActivityOutput':
                            changes.push({
                                kind: 'clearActivityOutput',
                                parentId: event.parentId,
                            });
                            break;
                        case 'updateActivityInputState':
                            changes.push({
                                kind: 'updateActivityInputState',
                                parentId: event.parentId,
                                state: event.state,
                            });
                            break;
                    }
                }

                this._sendRuntimeChanges(sessionId, changes);
            }),
        );

        // Only send restore state if this session hasn't been initialized
        // in the current webview lifecycle. Afterwards, runtime item updates
        // are mirrored through onDidChangeRuntimeItems.
        if (!this._initializedSessions.has(sessionId)) {
            if (this._isActiveConsoleSession(sessionId)) {
                this._ensureSessionInitialized(sessionId);
            }
        }

        this._consoleInstanceSubscriptions.set(sessionId, disposables);
    }

    private _unsubscribeFromConsoleInstanceEvents(sessionId: string): void {
        const disposables = this._consoleInstanceSubscriptions.get(sessionId);
        if (disposables) {
            disposables.forEach((d) => d.dispose());
            this._consoleInstanceSubscriptions.delete(sessionId);
        }
        this._deleteSyncSeq(sessionId);
    }

    /**
     * Sends restore state notifications for all existing console instances.
     */
    private _sendRestoreStatesForInstances(): void {
        if (!this._connection || !this._consoleService) {
            this._pendingRestoreStatesForInstances = true;
            return;
        }

        if (!this._webviewReady) {
            this._pendingRestoreStatesForInstances = true;
            return;
        }

        const activeSessionId = this._consoleService.activePositronConsoleInstance?.sessionId;
        if (activeSessionId) {
            this._ensureSessionInitialized(activeSessionId);
        }

        this._pendingRestoreStatesForInstances = false;
    }

    private _isActiveConsoleSession(sessionId: string): boolean {
        return this._consoleService?.activePositronConsoleInstance?.sessionId === sessionId;
    }

    private _ensureSessionInitialized(sessionId: string): boolean {
        if (this._initializedSessions.has(sessionId)) {
            return true;
        }
        const sent = this._sendRestoreStateForInstance(sessionId, {
            useCurrentSyncSeq: true,
        });
        if (sent) {
            this._initializedSessions.add(sessionId);
        }
        return sent;
    }

    private _sendRestoreStateForInstance(
        sessionId: string,
        options?: {
            useCurrentSyncSeq?: boolean;
        },
    ): boolean {
        if (!this._connection || !this._consoleService || !this._webviewReady) {
            this._pendingRestoreStatesForInstances = true;
            return false;
        }

        const instance = this._consoleService.getConsoleInstance(sessionId);
        if (!instance) {
            return false;
        }

        const serializedState = this._consoleService.getSerializedState(sessionId);
        if (!serializedState) {
            return false;
        }

        const state = {
            ...serializedState,
            codeSubmissionInProgress: instance.codeSubmissionInProgress,
            submissionStateVersion: instance.submissionStateVersion,
            inputPrompt: instance.inputPrompt,
            continuationPrompt: instance.continuationPrompt,
            workingDirectory: instance.workingDirectory ?? null,
        };
        const syncSeq = options?.useCurrentSyncSeq
            ? this._currentSyncSeq(sessionId)
            : this._nextSyncSeq(sessionId);

        const serialized = JSON.stringify(state);
        const encodedBytes = Buffer.byteLength(serialized, 'utf8');
        if (encodedBytes <= 60 * 1024) {
            this._connection.sendNotification(
                ConsoleProtocol.ConsoleRestoreStateNotification.type,
                {
                    sessionId,
                    syncSeq,
                    state,
                },
            );
        } else {
            // Keep every message safely below the Remote Webview transport's
            // 64KB target. Twelve thousand UTF-16 code units fit even when
            // every character expands to four UTF-8 bytes.
            const chunkSize = 12 * 1024;
            const total = Math.ceil(serialized.length / chunkSize);
            const batchId = randomUUID();
            this._consoleSyncCoordinator.cancelSession(sessionId);
            for (let index = 0; index < total; index++) {
                const chunkId = randomUUID();
                const data = serialized.slice(index * chunkSize, (index + 1) * chunkSize);
                this._consoleSyncCoordinator.enqueue({
                    sessionId,
                    chunkId,
                    priority: 3,
                    bytes: Buffer.byteLength(data, 'utf8'),
                    send: () =>
                        this._connection?.sendNotification(
                            ConsoleProtocol.ConsoleStateChunkNotification.type,
                            { sessionId, syncSeq, batchId, chunkId, index, total, data },
                        ),
                });
            }
        }
        this.log(
            `[ConsoleSync] restoreState session=${sessionId} seq=${syncSeq} ` +
                `bytes=${encodedBytes} items=${state.items.length}`,
            encodedBytes > 64 * 1024 ? vscode.LogLevel.Warning : vscode.LogLevel.Debug,
        );
        return true;
    }
}
