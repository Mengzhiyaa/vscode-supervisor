import { getErrorMessage } from '../shared/errors';
import * as vscode from 'vscode';
import {
    type ILanguageInstallationPickerOptions,
    type ILanguageLspFactory,
    type IUiClientInstance,
    type ILanguageRuntimeSessionManager,
    type INotebookSessionUriChangedEvent,
    type ILanguageRuntimeProvider,
    type JupyterKernelSpec,
    type LanguageRuntimeDynState,
    type LanguageRuntimeMetadata,
    LanguageRuntimeSessionLocation,
    LanguageRuntimeSessionMode,
    LanguageRuntimeStartupBehavior,
    type LanguageSessionMode,
    type IRuntimeSessionMetadata,
} from '../api';
import { CoreConfigurationSections } from '../coreCommandIds';
import { RuntimeStartMode, RuntimeExitReason, RuntimeState } from '../internal/runtimeTypes';
import { runtimeStateToConsoleState } from './runtimeStateMapping';
import { ActiveRuntimeSession } from './activeRuntimeSession';
import { UiClientInstance } from './UiClientInstance';
import {
    type PromptStateEvent,
    type WorkingDirectoryEvent,
    type BusyEvent,
    UiFrontendEvent,
} from './comms/positronUiComm';
import { LocalSupervisorApi } from './localSupervisor';
import type { KallichoreServerState } from '../supervisor/ServerState';
import type { ILanguageRuntimeGlobalEvent } from './runtimeEvents';
import { RuntimeSession, type RuntimeSessionProvisioningOptions } from './session';
import { createJupyterKernelExtra } from './startup';
import type {
    ILanguageRuntimeSessionStateEvent,
    IRuntimeSessionService,
    IRuntimeSessionWillStartEvent,
    IRuntimeUiClientStartedEvent,
} from './runtimeSessionService';

interface SessionStartOptions {
    startMode: RuntimeStartMode;
    activate: boolean;
    hasConsole: boolean;
}

interface RuntimeStateWatchdog {
    timer: ReturnType<typeof setTimeout>;
    expectedStates: readonly RuntimeState[];
}

class RuntimeSessionReadyTimeoutError extends Error {
    constructor(sessionName: string) {
        super(`Timed out waiting for runtime '${sessionName}' to become ready`);
        this.name = 'RuntimeSessionReadyTimeoutError';
    }
}

function getNotebookSessionMapKey(notebookUri: vscode.Uri): string {
    return notebookUri.toString();
}

function getSessionMapKey(
    sessionMode: LanguageRuntimeSessionMode,
    runtimeId: string,
    notebookUri?: vscode.Uri,
): string {
    return JSON.stringify([sessionMode, runtimeId, notebookUri?.toString()]);
}

/** Validate controller ownership before installing any part of a language bundle. */
export function validateNotebookController(
    controller: vscode.NotebookController,
    languageIds: readonly string[],
): string[] {
    if (!controller.id.trim()) {
        throw new Error('Notebook controller ownership requires a stable controller id.');
    }
    if (!controller.notebookType.trim()) {
        throw new Error(`Notebook controller '${controller.id}' must declare a notebook type.`);
    }
    const normalizedLanguageIds = Array.from(
        new Set(languageIds.map((languageId) => languageId.trim()).filter(Boolean)),
    );
    if (normalizedLanguageIds.length === 0) {
        throw new Error(`Notebook controller '${controller.id}' must own at least one language.`);
    }
    const supportedLanguages = controller.supportedLanguages?.filter(Boolean) ?? [];
    if (
        supportedLanguages.length > 0 &&
        normalizedLanguageIds.some((languageId) => !supportedLanguages.includes(languageId))
    ) {
        throw new Error(
            `Notebook controller '${controller.id}' does not advertise every owned language.`,
        );
    }
    return normalizedLanguageIds;
}

/**
 * Positron-aligned runtime session service.
 * Owns session lifecycle, foreground session switching, and UI client wiring.
 */
export class RuntimeSessionService implements vscode.Disposable, IRuntimeSessionService {
    private readonly _sessionManagers: ILanguageRuntimeSessionManager[] = [];
    private readonly _sessions = new Map<string, RuntimeSession>();
    private readonly _activeSessionsBySessionId = new Map<string, ActiveRuntimeSession>();
    private readonly _sessionLifecycleDisposables = new Map<string, vscode.Disposable[]>();
    private readonly _runtimeProviders = new Map<string, ILanguageRuntimeProvider<any>>();
    private readonly _runtimeProviderLogChannels = new Map<string, vscode.LogOutputChannel>();
    private readonly _runtimeProviderRegistrationTokens = new Map<string, { disposed: boolean }>();
    private readonly _lspFactoriesByLanguageId = new Map<
        string,
        {
            readonly factory: ILanguageLspFactory;
            readonly generation: number;
            readonly registrationToken: { disposed: boolean };
        }
    >();
    private _nextLegacyLspGeneration = 1;
    private readonly _notebookControllersByLanguageId = new Map<
        string,
        Set<vscode.NotebookController>
    >();
    private readonly _notebookControllerLeaseCountsByLanguageId = new Map<
        string,
        Map<vscode.NotebookController, number>
    >();
    private readonly _defaultInstallationsByLanguageId = new Map<string, unknown>();
    private readonly _availableRuntimeMetadataByRuntimeId = new Map<
        string,
        LanguageRuntimeMetadata
    >();
    private readonly _installationsByRuntimeId = new Map<string, unknown>();
    private readonly _startingConsolesByRuntimeId = new Map<string, LanguageRuntimeMetadata>();
    private readonly _startingNotebooksByNotebookUri = new Map<string, LanguageRuntimeMetadata>();
    private readonly _startingSessionsBySessionMapKey = new Map<string, Promise<string>>();
    private readonly _consoleSessionsByRuntimeId = new Map<string, RuntimeSession[]>();
    private readonly _lastActiveConsoleSessionByLanguageId = new Map<string, RuntimeSession>();
    private readonly _recentConsoleSessionIds = new Set<string>();
    private readonly _notebookSessionsByNotebookUri = new Map<string, RuntimeSession>();
    private readonly _shuttingDownNotebookSessionsByNotebookUri = new Map<string, Promise<void>>();
    private readonly _restoredSessionIds = new Set<string>();
    private readonly _restartingSessionPromises = new Map<string, Promise<void>>();
    private readonly _deletingSessionPromises = new Map<string, Promise<boolean>>();
    private readonly _stateWatchdogs = new Map<string, RuntimeStateWatchdog>();
    private readonly _encounteredLanguagesByLanguageId = new Set<string>();
    private readonly _deferredAutoStartDisposablesByRuntimeId = new Map<
        string,
        vscode.Disposable
    >();
    private readonly _disposables: vscode.Disposable[] = [];

    private _localSupervisor: LocalSupervisorApi | undefined;
    private _foregroundSessionId: string | undefined;
    private _activeSessionSwitchChain: Promise<void> = Promise.resolve();
    private _initialized = false;
    private _shutdownPromise: Promise<void> | undefined;
    private _implicitStartupSuppressed = false;
    private _isRestoringPersistedSessions = false;
    private _persistedSessionRestoreHandler: (() => Promise<void>) | undefined;
    private _persistedSessionRestorePromise: Promise<void> | undefined;

    private readonly _onDidChangeForegroundSession = new vscode.EventEmitter<
        RuntimeSession | undefined
    >();
    readonly onDidChangeForegroundSession = this._onDidChangeForegroundSession.event;

    private readonly _onDidCreateSession = new vscode.EventEmitter<RuntimeSession>();
    readonly onDidCreateSession = this._onDidCreateSession.event;

    private readonly _onDidDeleteSession = new vscode.EventEmitter<string>();
    readonly onDidDeleteSession = this._onDidDeleteSession.event;
    readonly onDidDeleteRuntimeSession = this._onDidDeleteSession.event;

    private readonly _onDidChangeActiveSession = new vscode.EventEmitter<
        RuntimeSession | undefined
    >();
    readonly onDidChangeActiveSession = this._onDidChangeActiveSession.event;

    private readonly _onDidUpdateSessionName = new vscode.EventEmitter<RuntimeSession>();
    readonly onDidUpdateSessionName = this._onDidUpdateSessionName.event;

    private readonly _onDidUpdateNotebookSessionUri =
        new vscode.EventEmitter<INotebookSessionUriChangedEvent>();
    readonly onDidUpdateNotebookSessionUri = this._onDidUpdateNotebookSessionUri.event;

    private readonly _onWillStartSession = new vscode.EventEmitter<IRuntimeSessionWillStartEvent>();
    readonly onWillStartSession = this._onWillStartSession.event;

    private readonly _onDidStartRuntime = new vscode.EventEmitter<RuntimeSession>();
    readonly onDidStartRuntime = this._onDidStartRuntime.event;

    private readonly _onDidFailStartRuntime = new vscode.EventEmitter<RuntimeSession>();
    readonly onDidFailStartRuntime = this._onDidFailStartRuntime.event;

    private readonly _onDidReceiveRuntimeEvent =
        new vscode.EventEmitter<ILanguageRuntimeGlobalEvent>();
    readonly onDidReceiveRuntimeEvent = this._onDidReceiveRuntimeEvent.event;

    private readonly _onDidChangeRuntimeState =
        new vscode.EventEmitter<ILanguageRuntimeSessionStateEvent>();
    readonly onDidChangeRuntimeState = this._onDidChangeRuntimeState.event;

    private readonly _onDidStartUiClient = new vscode.EventEmitter<IRuntimeUiClientStartedEvent>();
    readonly onDidStartUiClient = this._onDidStartUiClient.event;

    private readonly _onDidChangeSessionState = new vscode.EventEmitter<{
        sessionId: string;
        state: RuntimeState;
    }>();
    readonly onDidChangeSessionState = this._onDidChangeSessionState.event;

    constructor(
        private readonly _context: vscode.ExtensionContext,
        private readonly _outputChannel: vscode.LogOutputChannel,
    ) {
        this._disposables.push(
            this._onDidChangeForegroundSession,
            this._onDidCreateSession,
            this._onDidDeleteSession,
            this._onDidChangeActiveSession,
            this._onDidUpdateSessionName,
            this._onDidUpdateNotebookSessionUri,
            this._onWillStartSession,
            this._onDidStartRuntime,
            this._onDidFailStartRuntime,
            this._onDidReceiveRuntimeEvent,
            this._onDidChangeRuntimeState,
            this._onDidStartUiClient,
            this._onDidChangeSessionState,
            vscode.workspace.onDidOpenTextDocument(() => {
                this.updateActiveLanguages();
            }),
            vscode.workspace.onDidOpenNotebookDocument(() => {
                this.updateActiveLanguages();
            }),
            vscode.workspace.onDidChangeNotebookDocument(() => {
                this.updateActiveLanguages();
            }),
            vscode.window.onDidChangeVisibleTextEditors(() => {
                this.updateActiveLanguages();
            }),
            vscode.window.onDidChangeVisibleNotebookEditors(() => {
                this.updateActiveLanguages();
            }),
        );

        this.updateActiveLanguages();
    }

    registerRuntimeProvider<TInstallation>(
        provider: ILanguageRuntimeProvider<TInstallation>,
        logChannel: vscode.LogOutputChannel = this._outputChannel,
    ): vscode.Disposable {
        const previousProvider = this._runtimeProviders.get(provider.languageId);
        const previousLogChannel = this._getProviderLogChannel(provider.languageId);
        const previousToken = this._runtimeProviderRegistrationTokens.get(provider.languageId);
        const previousInstallation = this._defaultInstallationsByLanguageId.get(
            provider.languageId,
        );
        const registrationToken = { disposed: false };
        let legacyLspRegistration: vscode.Disposable | undefined;
        const registration = new vscode.Disposable(() => {
            if (registrationToken.disposed) {
                return;
            }
            registrationToken.disposed = true;
            try {
                legacyLspRegistration?.dispose();
            } finally {
                if (
                    this._runtimeProviderRegistrationTokens.get(provider.languageId) ===
                    registrationToken
                ) {
                    if (previousProvider && previousToken && !previousToken.disposed) {
                        this._runtimeProviders.set(provider.languageId, previousProvider);
                        this._runtimeProviderLogChannels.set(
                            provider.languageId,
                            previousLogChannel,
                        );
                        this._runtimeProviderRegistrationTokens.set(
                            provider.languageId,
                            previousToken,
                        );
                        this.setDefaultInstallation(provider.languageId, previousInstallation);
                    } else {
                        this._runtimeProviders.delete(provider.languageId);
                        this._runtimeProviderLogChannels.delete(provider.languageId);
                        this._runtimeProviderRegistrationTokens.delete(provider.languageId);
                        this._defaultInstallationsByLanguageId.delete(provider.languageId);
                    }
                }
            }
        });
        this._runtimeProviders.set(provider.languageId, provider as ILanguageRuntimeProvider<any>);
        this._runtimeProviderLogChannels.set(provider.languageId, logChannel);
        this._runtimeProviderRegistrationTokens.set(provider.languageId, registrationToken);
        if (previousProvider && previousProvider !== provider) {
            this._defaultInstallationsByLanguageId.delete(provider.languageId);
        }
        try {
            if (provider.lspFactory) {
                legacyLspRegistration = this.registerLspFactory(provider.lspFactory);
            }
            return registration;
        } catch (error) {
            registration.dispose();
            throw error;
        }
    }

    /** Backfills an LSP factory into sessions created before language activation completed. */
    registerLspFactory(factory: ILanguageLspFactory, generation?: number): vscode.Disposable {
        const effectiveGeneration = generation ?? this._nextLegacyLspGeneration++;
        const previous = this._lspFactoriesByLanguageId.get(factory.languageId);
        const registrationToken = { disposed: false };
        this._lspFactoriesByLanguageId.set(factory.languageId, {
            factory,
            generation: effectiveGeneration,
            registrationToken,
        });
        // Binding must not run before the entire synchronous registration
        // commits; a failed bundle leaves existing sessions on their old LSP.
        queueMicrotask(() => {
            if (
                this._lspFactoriesByLanguageId.get(factory.languageId)?.registrationToken !==
                registrationToken
            ) {
                return;
            }
            for (const session of this._sessions.values()) {
                if (session.runtimeMetadata.languageId !== factory.languageId) {
                    continue;
                }
                void session.bindLspFactory(factory, effectiveGeneration).catch((error) => {
                    this._outputChannel.error(
                        `[RuntimeSession] Failed to attach late LSP factory to ` +
                            `${session.sessionId}: ${getErrorMessage(error)}`,
                    );
                });
            }
        });
        return new vscode.Disposable(() => {
            if (registrationToken.disposed) {
                return;
            }
            registrationToken.disposed = true;
            const current = this._lspFactoriesByLanguageId.get(factory.languageId);
            if (current?.registrationToken !== registrationToken) {
                return;
            }
            if (previous && !previous.registrationToken.disposed) {
                this._lspFactoriesByLanguageId.set(factory.languageId, previous);
                return;
            }
            this._lspFactoriesByLanguageId.delete(factory.languageId);
            queueMicrotask(() => {
                if (this._lspFactoriesByLanguageId.has(factory.languageId)) {
                    return;
                }
                for (const session of this._sessions.values()) {
                    if (session.runtimeMetadata.languageId === factory.languageId) {
                        void session.removeLspFactory(session.boundLspGeneration).catch((error) => {
                            this._outputChannel.warn(
                                `[RuntimeSession] Failed to remove LSP factory: ${getErrorMessage(error)}`,
                            );
                        });
                    }
                }
            });
        });
    }

    private _getLspFactory(languageId: string): ILanguageLspFactory | undefined {
        return this._lspFactoriesByLanguageId.get(languageId)?.factory;
    }

    private _getLspGeneration(languageId: string): number {
        return this._lspFactoriesByLanguageId.get(languageId)?.generation ?? 0;
    }

    registerNotebookController(
        controller: vscode.NotebookController,
        languageIds: readonly string[],
    ): vscode.Disposable {
        const normalizedLanguageIds = validateNotebookController(controller, languageIds);

        for (const languageId of normalizedLanguageIds) {
            const controllers =
                this._notebookControllersByLanguageId.get(languageId) ??
                new Set<vscode.NotebookController>();
            controllers.add(controller);
            this._notebookControllersByLanguageId.set(languageId, controllers);
            const leaseCounts =
                this._notebookControllerLeaseCountsByLanguageId.get(languageId) ??
                new Map<vscode.NotebookController, number>();
            leaseCounts.set(controller, (leaseCounts.get(controller) ?? 0) + 1);
            this._notebookControllerLeaseCountsByLanguageId.set(languageId, leaseCounts);
        }

        let disposed = false;
        return new vscode.Disposable(() => {
            if (disposed) {
                return;
            }
            disposed = true;
            for (const languageId of normalizedLanguageIds) {
                const leaseCounts = this._notebookControllerLeaseCountsByLanguageId.get(languageId);
                const remainingLeases = (leaseCounts?.get(controller) ?? 1) - 1;
                if (remainingLeases > 0) {
                    leaseCounts?.set(controller, remainingLeases);
                    continue;
                }
                leaseCounts?.delete(controller);
                if (leaseCounts?.size === 0) {
                    this._notebookControllerLeaseCountsByLanguageId.delete(languageId);
                }
                const controllers = this._notebookControllersByLanguageId.get(languageId);
                controllers?.delete(controller);
                if (controllers?.size === 0) {
                    this._notebookControllersByLanguageId.delete(languageId);
                }
            }
        });
    }

    getRuntimeProvider<TInstallation = unknown>(
        languageId: string,
    ): ILanguageRuntimeProvider<TInstallation> | undefined {
        return this._runtimeProviders.get(languageId) as
            ILanguageRuntimeProvider<TInstallation> | undefined;
    }

    private _getProviderLogChannel(languageId: string): vscode.LogOutputChannel {
        return this._runtimeProviderLogChannels.get(languageId) ?? this._outputChannel;
    }

    getDefaultInstallation<TInstallation = unknown>(languageId: string): TInstallation | undefined {
        return this._defaultInstallationsByLanguageId.get(languageId) as TInstallation | undefined;
    }

    setDefaultInstallation<TInstallation>(languageId: string, installation: TInstallation): void {
        if (installation === undefined) {
            this._defaultInstallationsByLanguageId.delete(languageId);
        } else {
            this._defaultInstallationsByLanguageId.set(languageId, installation);
        }
    }

    registerSessionManager(manager: ILanguageRuntimeSessionManager): vscode.Disposable {
        this._sessionManagers.unshift(manager);
        return new vscode.Disposable(() => {
            const index = this._sessionManagers.indexOf(manager);
            if (index >= 0) {
                this._sessionManagers.splice(index, 1);
            }
        });
    }

    registerDiscoveredRuntime<TInstallation>(
        languageId: string,
        installation: TInstallation,
        metadata: LanguageRuntimeMetadata,
    ): void {
        const previousInstallation = this._installationsByRuntimeId.get(metadata.runtimeId);
        this._availableRuntimeMetadataByRuntimeId.set(metadata.runtimeId, metadata);
        this._installationsByRuntimeId.set(metadata.runtimeId, installation);

        if (
            !this._defaultInstallationsByLanguageId.has(languageId) ||
            (previousInstallation !== undefined &&
                this._defaultInstallationsByLanguageId.get(languageId) === previousInstallation)
        ) {
            this._defaultInstallationsByLanguageId.set(languageId, installation);
        }
    }

    unregisterDiscoveredRuntime(runtimeId: string): void {
        const installation = this._installationsByRuntimeId.get(runtimeId);
        const metadata = this._availableRuntimeMetadataByRuntimeId.get(runtimeId);
        this._installationsByRuntimeId.delete(runtimeId);
        this._availableRuntimeMetadataByRuntimeId.delete(runtimeId);
        if (
            metadata &&
            this._defaultInstallationsByLanguageId.get(metadata.languageId) === installation
        ) {
            this._defaultInstallationsByLanguageId.delete(metadata.languageId);
        }
    }

    async initialize(): Promise<void> {
        if (this._initialized) {
            return;
        }

        this._outputChannel.debug('[RuntimeSession] Initializing...');

        try {
            for (const provider of this._runtimeProviders.values()) {
                this._outputChannel.debug(
                    `[RuntimeSession] Discovering initial ${provider.languageName} installations...`,
                );
                const installation = await provider.resolveInitialInstallation(
                    this._getProviderLogChannel(provider.languageId),
                );
                if (installation) {
                    this.setDefaultInstallation(provider.languageId, installation);
                    this._outputChannel.info(
                        `[RuntimeSession] Using ${provider.languageName} at ${provider.getRuntimePath(installation)}`,
                    );
                }
            }

            if (
                this._runtimeProviders.size > 0 &&
                this._defaultInstallationsByLanguageId.size === 0
            ) {
                this._outputChannel.warn(
                    '[RuntimeSession] No language installations found during initialization',
                );
            } else if (this._runtimeProviders.size === 0) {
                this._outputChannel.debug(
                    '[RuntimeSession] No language providers registered during initialization; awaiting language extensions',
                );
            }

            this._localSupervisor = new LocalSupervisorApi(this._context, this._outputChannel);
            await this._localSupervisor.initialize();

            if (this._sessionManagers.length === 0) {
                this._disposables.push(
                    this.registerSessionManager(this._createLocalSessionManager()),
                );
            }

            this._initialized = true;
            this.updateActiveLanguages();
            this._outputChannel.debug('[RuntimeSession] Initialized');
        } catch (error) {
            this._outputChannel.error(
                `[RuntimeSession] Error initializing: ${getErrorMessage(error)}`,
            );
            throw error;
        }
    }

    get isInitialized(): boolean {
        return this._initialized;
    }

    get isRestoringPersistedSessions(): boolean {
        return this._isRestoringPersistedSessions;
    }

    restorePersistedSessionsInBackground(): Promise<void> {
        if (this._persistedSessionRestorePromise) {
            return this._persistedSessionRestorePromise;
        }

        if (!this._persistedSessionRestoreHandler) {
            return Promise.resolve();
        }

        this._isRestoringPersistedSessions = true;
        this._persistedSessionRestorePromise = this._persistedSessionRestoreHandler().finally(
            () => {
                this._isRestoringPersistedSessions = false;
            },
        );
        return this._persistedSessionRestorePromise;
    }

    waitForPersistedSessionRestore(): Promise<void> {
        return this._persistedSessionRestorePromise ?? Promise.resolve();
    }

    registerPersistedSessionRestoreHandler(handler: () => Promise<void>): void {
        this._persistedSessionRestoreHandler = handler;
    }

    get activeSession(): RuntimeSession | undefined {
        return this.foregroundSession;
    }

    get foregroundSession(): RuntimeSession | undefined {
        return this._foregroundSessionId
            ? this._sessions.get(this._foregroundSessionId)
            : undefined;
    }

    set foregroundSession(session: RuntimeSession | undefined) {
        void this._setForegroundSession(session?.sessionId);
    }

    get activeSessions(): RuntimeSession[] {
        return Array.from(this._activeSessionsBySessionId.values()).map(
            (activeSession) => activeSession.session,
        );
    }

    get sessions(): RuntimeSession[] {
        return Array.from(this._sessions.values());
    }

    get activeSessionId(): string | undefined {
        return this._foregroundSessionId;
    }

    get implicitStartupSuppressed(): boolean {
        return this._implicitStartupSuppressed;
    }

    set implicitStartupSuppressed(value: boolean) {
        this._implicitStartupSuppressed = value;
    }

    get encounteredLanguages(): readonly string[] {
        return Array.from(this._encounteredLanguagesByLanguageId.values());
    }

    hasEncounteredLanguage(languageId: string): boolean {
        return this._encounteredLanguagesByLanguageId.has(languageId);
    }

    updateActiveLanguages(): void {
        for (const session of this._sessions.values()) {
            this._trackLanguage(session.runtimeMetadata.languageId);
        }

        for (const document of vscode.workspace.textDocuments) {
            this._trackLanguage(document.languageId);
        }

        for (const notebookDocument of vscode.workspace.notebookDocuments) {
            for (const cell of notebookDocument.getCells()) {
                this._trackLanguage(cell.document.languageId);
            }
        }

        for (const editor of vscode.window.visibleTextEditors) {
            this._trackLanguage(editor.document.languageId);
        }

        for (const editor of vscode.window.visibleNotebookEditors) {
            for (const cell of editor.notebook.getCells()) {
                this._trackLanguage(cell.document.languageId);
            }
        }
    }

    getActiveSession(sessionId: string): ActiveRuntimeSession | undefined {
        return this._activeSessionsBySessionId.get(sessionId);
    }

    getActiveSessions(): ActiveRuntimeSession[] {
        return Array.from(this._activeSessionsBySessionId.values());
    }

    getConsoleSessionForRuntime(
        runtimeId: string,
        includeExited: boolean = false,
    ): RuntimeSession | undefined {
        return Array.from(this._activeSessionsBySessionId.values())
            .map((info, index) => ({ info, index }))
            .sort(
                (left, right) =>
                    right.info.session.sessionMetadata.createdTimestamp -
                        left.info.session.sessionMetadata.createdTimestamp ||
                    right.index - left.index,
            )
            .find(
                ({ info }) =>
                    info.session.runtimeMetadata.runtimeId === runtimeId &&
                    info.session.sessionMetadata.sessionMode ===
                        LanguageRuntimeSessionMode.Console &&
                    (includeExited || info.state !== RuntimeState.Exited),
            )?.info.session;
    }

    getConsoleSessionForLanguage(languageId: string): RuntimeSession | undefined {
        const foregroundSession = this.foregroundSession;
        if (
            foregroundSession?.runtimeMetadata.languageId === languageId &&
            foregroundSession.sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Console
        ) {
            return foregroundSession;
        }

        return this._lastActiveConsoleSessionByLanguageId.get(languageId);
    }

    getNotebookSessionForNotebookUri(notebookUri: vscode.Uri): RuntimeSession | undefined {
        return this._notebookSessionsByNotebookUri.get(getNotebookSessionMapKey(notebookUri));
    }

    wasSessionRestored(sessionId: string): boolean {
        return this._restoredSessionIds.has(sessionId);
    }

    /**
     * Creates a console session from a provider installation selected by a UI.
     * Runtime pickers should use this shared path so metadata registration,
     * session startup, and activation stay consistent across entry points.
     */
    async startConsoleSessionFromInstallation<TInstallation>(
        languageId: string,
        installation: TInstallation,
        sessionName?: string,
        source = 'startConsoleSessionFromInstallation',
    ): Promise<RuntimeSession | undefined> {
        this._requireLocalSupervisor();

        const provider = this._requireRuntimeProvider<TInstallation>(languageId);
        const runtimeMetadata = provider.createRuntimeMetadata(
            this._context,
            installation,
            this._getProviderLogChannel(languageId),
        );
        this.registerDiscoveredRuntime(languageId, installation, runtimeMetadata);

        const resolvedSessionName = sessionName || provider.formatRuntimeName(installation);
        const sessionId = await this.startNewRuntimeSession(
            runtimeMetadata.runtimeId,
            resolvedSessionName,
            LanguageRuntimeSessionMode.Console,
            undefined,
            source,
            RuntimeStartMode.Starting,
            true,
        );
        const session = sessionId ? this.getSession(sessionId) : undefined;
        return session;
    }

    async startConsoleSession(sessionName?: string): Promise<RuntimeSession> {
        this._requireLocalSupervisor();

        const provider = this._getDefaultRuntimeProvider();
        return this._startConsoleSessionWithProvider(provider, sessionName, 'startConsoleSession');
    }

    async startConsoleSessionForLanguage(
        languageId: string,
        sessionName?: string,
    ): Promise<RuntimeSession> {
        this._requireLocalSupervisor();
        const provider = this._requireRuntimeProvider(languageId);
        return this._startConsoleSessionWithProvider(
            provider,
            sessionName,
            'startConsoleSessionForLanguage',
        );
    }

    private async _startConsoleSessionWithProvider(
        provider: ILanguageRuntimeProvider<any>,
        sessionName: string | undefined,
        source: string,
    ): Promise<RuntimeSession> {
        const installation = await this._resolveInstallationForNewSession(provider);
        const resolvedSessionName = sessionName || provider.formatRuntimeName(installation);
        const session = await this.startConsoleSessionFromInstallation(
            provider.languageId,
            installation,
            resolvedSessionName,
            source,
        );
        if (!session) {
            throw new Error(`Failed to start ${resolvedSessionName}`);
        }

        return session;
    }

    async startNewRuntimeSession(
        runtimeId: string,
        sessionName: string,
        sessionMode: LanguageRuntimeSessionMode,
        notebookUri: vscode.Uri | undefined,
        source: string,
        startMode: RuntimeStartMode = RuntimeStartMode.Starting,
        activate: boolean,
    ): Promise<string> {
        const sessionMapKey = getSessionMapKey(sessionMode, runtimeId, notebookUri);
        const existingStart = this._startingSessionsBySessionMapKey.get(sessionMapKey);
        if (existingStart) {
            return existingStart;
        }

        const startPromise = (async () => {
            const runtimeEntry = this._requireRuntimeEntry(runtimeId);
            this._assertNotebookControllerOwnership(sessionMode, runtimeEntry.metadata.languageId);
            const runningSessionId = this.validateRuntimeSessionStart(
                sessionMode,
                runtimeEntry.metadata,
                notebookUri,
                source,
            );
            if (runningSessionId) {
                return runningSessionId;
            }

            if (!vscode.workspace.isTrusted) {
                if (sessionMode === LanguageRuntimeSessionMode.Console) {
                    return this.autoStartRuntime(runtimeEntry.metadata, source, activate);
                }

                throw new Error(`Cannot start a ${sessionMode} session in an untrusted workspace.`);
            }

            return this._doCreateRuntimeSession(
                runtimeEntry.metadata,
                sessionName,
                sessionMode,
                notebookUri,
                source,
                startMode,
                this._shouldCreateConsole(sessionMode),
                sessionMode === LanguageRuntimeSessionMode.Console ? activate : false,
            );
        })().finally(() => {
            if (this._startingSessionsBySessionMapKey.get(sessionMapKey) === startPromise) {
                this._startingSessionsBySessionMapKey.delete(sessionMapKey);
            }
        });

        this._startingSessionsBySessionMapKey.set(sessionMapKey, startPromise);
        return startPromise;
    }

    async autoStartRuntime(
        metadata: LanguageRuntimeMetadata,
        source: string,
        activate: boolean,
    ): Promise<string> {
        if (!this._isAutoStartupAllowed(metadata.languageId)) {
            this._outputChannel.info(
                `[RuntimeSession] Skipping auto-start for ${metadata.runtimeName} because ` +
                    `startup is disabled or manual. Source: ${source}`,
            );
            return '';
        }

        const sessionManager = await this._getManagerForRuntime(metadata);
        const validatedMetadata = this._rememberRuntimeMetadata(
            await sessionManager.validateMetadata(metadata),
        );

        if (vscode.workspace.isTrusted) {
            this._outputChannel.info(
                `[RuntimeSession] Automatically starting ${validatedMetadata.runtimeName}. Source: ${source}`,
            );
            return this.startNewRuntimeSession(
                validatedMetadata.runtimeId,
                validatedMetadata.runtimeName,
                LanguageRuntimeSessionMode.Console,
                undefined,
                source,
                RuntimeStartMode.Starting,
                activate,
            );
        }

        if (this._deferredAutoStartDisposablesByRuntimeId.has(validatedMetadata.runtimeId)) {
            return '';
        }

        this._outputChannel.debug(
            `[RuntimeSession] Deferring auto-start for ${validatedMetadata.runtimeName} until workspace trust is granted. ` +
                `Source: ${source}`,
        );

        const disposable = vscode.workspace.onDidGrantWorkspaceTrust(() => {
            disposable.dispose();
            this._deferredAutoStartDisposablesByRuntimeId.delete(validatedMetadata.runtimeId);
            void this.startNewRuntimeSession(
                validatedMetadata.runtimeId,
                validatedMetadata.runtimeName,
                LanguageRuntimeSessionMode.Console,
                undefined,
                `${source} (after workspace trust)`,
                RuntimeStartMode.Starting,
                activate,
            );
        });
        this._deferredAutoStartDisposablesByRuntimeId.set(validatedMetadata.runtimeId, disposable);
        return '';
    }

    async startRuntime(
        metadata: LanguageRuntimeMetadata,
        source: string,
        activate: boolean,
    ): Promise<string> {
        const sessionManager = await this._getManagerForRuntime(metadata);
        const validatedMetadata = this._rememberRuntimeMetadata(
            await sessionManager.validateMetadata(metadata),
        );

        if (vscode.workspace.isTrusted) {
            this._outputChannel.info(
                `[RuntimeSession] Starting ${validatedMetadata.runtimeName}. Source: ${source}`,
            );
            return this.startNewRuntimeSession(
                validatedMetadata.runtimeId,
                validatedMetadata.runtimeName,
                LanguageRuntimeSessionMode.Console,
                undefined,
                source,
                RuntimeStartMode.Starting,
                activate,
            );
        }

        if (this._deferredAutoStartDisposablesByRuntimeId.has(validatedMetadata.runtimeId)) {
            return '';
        }

        this._outputChannel.debug(
            `[RuntimeSession] Deferring start for ${validatedMetadata.runtimeName} until workspace trust is granted. ` +
                `Source: ${source}`,
        );

        const disposable = vscode.workspace.onDidGrantWorkspaceTrust(() => {
            disposable.dispose();
            this._deferredAutoStartDisposablesByRuntimeId.delete(validatedMetadata.runtimeId);
            void this.startNewRuntimeSession(
                validatedMetadata.runtimeId,
                validatedMetadata.runtimeName,
                LanguageRuntimeSessionMode.Console,
                undefined,
                `${source} (after workspace trust)`,
                RuntimeStartMode.Starting,
                activate,
            );
        });
        this._deferredAutoStartDisposablesByRuntimeId.set(validatedMetadata.runtimeId, disposable);
        return '';
    }

    async createSession(
        runtimeMetadata: LanguageRuntimeMetadata,
        sessionMetadata: IRuntimeSessionMetadata,
        kernelSpec: JupyterKernelSpec,
        dynState: LanguageRuntimeDynState,
    ): Promise<RuntimeSession> {
        this._assertNotebookControllerOwnership(
            sessionMetadata.sessionMode,
            runtimeMetadata.languageId,
        );
        const provider = this._requireRuntimeProvider(runtimeMetadata.languageId);
        const normalizedRuntimeMetadata = this._rememberRuntimeMetadata(runtimeMetadata);
        const normalizedSessionMetadata: IRuntimeSessionMetadata = {
            ...sessionMetadata,
            sessionName: sessionMetadata.sessionName || normalizedRuntimeMetadata.runtimeName,
            workingDirectory: sessionMetadata.workingDirectory ?? dynState.currentWorkingDirectory,
            createdTimestamp: sessionMetadata.createdTimestamp ?? Date.now(),
        };

        let session!: RuntimeSession;
        session = this._createRuntimeSession(
            normalizedRuntimeMetadata,
            normalizedSessionMetadata,
            this._getLspFactory(provider.languageId) ?? provider.lspFactory,
            {
                lspGeneration: this._getLspGeneration(provider.languageId),
                localSupervisor: this._requireLocalSupervisor(),
                kernelSpec,
                kernelExtra: createJupyterKernelExtra(),
                setWorkingDirectory: provider.setWorkingDirectory
                    ? (workingDirectory) => provider.setWorkingDirectory!(session, workingDirectory)
                    : undefined,
                dynState,
            },
        );
        return session;
    }

    async restoreSession(
        runtimeMetadata: LanguageRuntimeMetadata,
        sessionMetadata: IRuntimeSessionMetadata,
        dynState: LanguageRuntimeDynState,
    ): Promise<RuntimeSession> {
        this._assertNotebookControllerOwnership(
            sessionMetadata.sessionMode,
            runtimeMetadata.languageId,
        );
        const provider = this._requireRuntimeProvider(runtimeMetadata.languageId);
        const normalizedRuntimeMetadata = this._rememberRuntimeMetadata(runtimeMetadata);
        const normalizedSessionMetadata: IRuntimeSessionMetadata = {
            ...sessionMetadata,
            sessionName: sessionMetadata.sessionName || normalizedRuntimeMetadata.runtimeName,
            workingDirectory: sessionMetadata.workingDirectory ?? dynState.currentWorkingDirectory,
            createdTimestamp: sessionMetadata.createdTimestamp ?? Date.now(),
        };

        let session!: RuntimeSession;
        session = this._createRuntimeSession(
            normalizedRuntimeMetadata,
            normalizedSessionMetadata,
            this._getLspFactory(provider.languageId) ?? provider.lspFactory,
            {
                lspGeneration: this._getLspGeneration(provider.languageId),
                localSupervisor: this._requireLocalSupervisor(),
                setWorkingDirectory: provider.setWorkingDirectory
                    ? (workingDirectory) => provider.setWorkingDirectory!(session, workingDirectory)
                    : undefined,
                dynState,
            },
        );
        return session;
    }

    async validateSession(sessionId: string): Promise<boolean> {
        return this._requireLocalSupervisor().validateSession(sessionId);
    }

    async selectRuntime(
        runtimeId: string,
        source: string,
        notebookUri?: vscode.Uri,
    ): Promise<void> {
        const runtimeEntry = this._requireRuntimeEntry(runtimeId);
        const sessionMode = notebookUri
            ? LanguageRuntimeSessionMode.Notebook
            : LanguageRuntimeSessionMode.Console;

        if (notebookUri) {
            const activeNotebookSession = this.getNotebookSessionForNotebookUri(notebookUri);
            if (activeNotebookSession?.runtimeMetadata.runtimeId === runtimeId) {
                return;
            }

            if (activeNotebookSession) {
                await this.shutdownNotebookSession(
                    notebookUri,
                    RuntimeExitReason.SwitchRuntime,
                    source,
                );
            }
        } else {
            const existingConsoleSession = this.getConsoleSessionForRuntime(runtimeId);
            if (existingConsoleSession) {
                await this.focusSession(existingConsoleSession.sessionId);
                return;
            }
        }

        await this.startNewRuntimeSession(
            runtimeId,
            runtimeEntry.metadata.runtimeName,
            sessionMode,
            notebookUri,
            source,
            notebookUri ? RuntimeStartMode.Switching : RuntimeStartMode.Starting,
            !notebookUri,
        );
    }

    async focusSession(sessionId: string): Promise<void> {
        const session = this._sessions.get(sessionId);
        if (!session) {
            throw new Error(`Session ${sessionId} not found`);
        }

        if (
            session.sessionMetadata.sessionMode !== LanguageRuntimeSessionMode.Console &&
            !(
                session.sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Notebook &&
                this._activeSessionsBySessionId.get(sessionId)?.hasConsole
            )
        ) {
            throw new Error('Cannot focus a session without a console');
        }

        await this._setForegroundSession(session.sessionId);
    }

    async selectInstallation<TInstallation>(
        languageId: string,
        options?: ILanguageInstallationPickerOptions,
    ): Promise<TInstallation | undefined> {
        const provider = this._requireRuntimeProvider<TInstallation>(languageId);
        const installation = await provider.promptForInstallation(
            this._getProviderLogChannel(languageId),
            options,
        );
        if (installation) {
            this.setDefaultInstallation(languageId, installation);
        }
        return installation;
    }

    async validateRuntimeSession(
        runtimeMetadata: LanguageRuntimeMetadata,
        sessionId: string,
    ): Promise<boolean> {
        try {
            const sessionManager = await this._getManagerForRuntime(runtimeMetadata);
            return sessionManager.validateSession(runtimeMetadata, sessionId);
        } catch (error) {
            this._outputChannel.error(
                `[RuntimeSession] Failed to validate session ${sessionId} for ${runtimeMetadata.runtimeName}: ${getErrorMessage(error)}`,
            );
            return false;
        }
    }

    async restoreRuntimeSession(
        runtimeMetadata: LanguageRuntimeMetadata,
        metadata: IRuntimeSessionMetadata,
        sessionName: string,
        hasConsole: boolean,
        activate: boolean,
        workingDirectory?: string,
    ): Promise<RuntimeSession> {
        this._assertNotebookControllerOwnership(metadata.sessionMode, runtimeMetadata.languageId);
        const existingSession = this._sessions.get(metadata.sessionId);
        if (existingSession) {
            await this._startExistingSession(existingSession.sessionId, {
                startMode: RuntimeStartMode.Reconnecting,
                hasConsole,
                activate,
            });
            return existingSession;
        }

        const sessionManager = await this._getManagerForRuntime(runtimeMetadata);
        const restoredRuntimeMetadata = this._rememberRuntimeMetadata(
            await sessionManager.validateMetadata(runtimeMetadata),
        );
        const session = (await sessionManager.restoreSession(
            restoredRuntimeMetadata,
            {
                ...metadata,
                sessionName,
                workingDirectory,
                createdTimestamp: metadata.createdTimestamp ?? Date.now(),
                startReason: metadata.startReason ?? 'restoreRuntimeSession',
            },
            sessionName,
        )) as RuntimeSession;

        this._restoredSessionIds.add(session.sessionId);
        await this.doStartRuntimeSession(
            session,
            RuntimeStartMode.Reconnecting,
            hasConsole,
            activate,
        );

        return session;
    }

    private _assertNotebookControllerOwnership(
        sessionMode: LanguageRuntimeSessionMode,
        languageId: string,
    ): void {
        if (sessionMode !== LanguageRuntimeSessionMode.Notebook) {
            return;
        }
        if ((this._notebookControllersByLanguageId.get(languageId)?.size ?? 0) > 0) {
            return;
        }

        throw new Error(
            `Cannot start or restore a notebook session for '${languageId}': ` +
                'no language extension has registered ownership of a VS Code NotebookController.',
        );
    }

    hasStartingOrRunningConsole(languageId?: string): boolean {
        return Array.from(this._activeSessionsBySessionId.values()).some((activeSession) => {
            if (!activeSession.hasConsole) {
                return false;
            }

            if (languageId && activeSession.session.runtimeMetadata.languageId !== languageId) {
                return false;
            }

            const state = activeSession.state;
            return (
                state !== RuntimeState.Uninitialized &&
                state !== RuntimeState.Exited &&
                state !== RuntimeState.Offline
            );
        });
    }

    getSession(sessionId: string): RuntimeSession | undefined {
        return this._sessions.get(sessionId);
    }

    updateSessionName(sessionId: string, newName: string): void {
        const session = this._sessions.get(sessionId);
        if (!session) {
            throw new Error(`Session ${sessionId} not found`);
        }

        const validatedName = newName.trim();
        if (validatedName.length === 0) {
            throw new Error('Session name cannot be empty');
        }

        session.updateSessionName(validatedName);
        this._onDidUpdateSessionName.fire(session);
    }

    async interruptSession(sessionId: string): Promise<void> {
        const session = this._sessions.get(sessionId);
        if (!session) {
            throw new Error(`Session ${sessionId} not found`);
        }

        await session.interrupt();
    }

    async forceQuitSession(sessionId: string): Promise<void> {
        const session = this._sessions.get(sessionId);
        if (!session) {
            throw new Error(`Session ${sessionId} not found`);
        }
        this._clearStateWatchdog(sessionId);
        await session.forceQuit();
    }

    async deleteSession(sessionId: string): Promise<boolean> {
        const pending = this._deletingSessionPromises.get(sessionId);
        if (pending) {
            return pending;
        }
        const deletion = this._deleteSession(sessionId).finally(() => {
            this._deletingSessionPromises.delete(sessionId);
        });
        this._deletingSessionPromises.set(sessionId, deletion);
        return deletion;
    }

    private async _deleteSession(sessionId: string): Promise<boolean> {
        const session = this._sessions.get(sessionId);
        if (!session) {
            throw new Error(`Session ${sessionId} not found`);
        }

        this._outputChannel.debug(`[RuntimeSession] Deleting session ${sessionId}...`);

        if (session.state === RuntimeState.Busy) {
            const interrupted = await this._promptToInterruptSession(session, 'delete');
            if (!interrupted) {
                return false;
            }
        }

        const started = Date.now();
        this._outputChannel.info?.(
            `[RuntimeSession] Closing session ${sessionId} from state '${session.state}'`,
        );
        let shutdownError: unknown;
        if (session.state !== RuntimeState.Uninitialized && session.state !== RuntimeState.Exited) {
            try {
                await session.shutdown();
                this._outputChannel.info?.(
                    `[RuntimeSession] Kernel ${sessionId} exited after ${Date.now() - started}ms`,
                );
            } catch (error) {
                this._outputChannel.warn(
                    `[RuntimeSession] Shutdown failed for ${sessionId}: ${getErrorMessage(error)}`,
                );
                // A failed request does not prove that the process exited.
                // Retain its connection and UI so shutdown can be retried.
                if (this._sessions.get(sessionId)?.state !== RuntimeState.Exited) {
                    throw error;
                }
                shutdownError = error;
            }
        }

        await this._removeSession(session);
        this._outputChannel.info?.(
            `[RuntimeSession] Session ${sessionId} cleanup completed after ${Date.now() - started}ms`,
        );
        if (shutdownError !== undefined) {
            throw shutdownError;
        }
        return true;
    }

    async restartSession(
        sessionId: string,
        source: string,
        interrupt: boolean = true,
    ): Promise<void> {
        const session = this._sessions.get(sessionId);
        if (!session) {
            throw new Error(`Session ${sessionId} not found`);
        }

        const existingRestart = this._restartingSessionPromises.get(sessionId);
        if (existingRestart) {
            return existingRestart;
        }

        this._outputChannel.info(
            `[RuntimeSession] Restarting session ${session.sessionId} from ` +
                `state '${session.state}'. Source: ${source}`,
        );

        const restartPromise = this._restartSession(session, interrupt).finally(() => {
            if (this._restartingSessionPromises.get(sessionId) === restartPromise) {
                this._restartingSessionPromises.delete(sessionId);
            }
        });

        this._restartingSessionPromises.set(sessionId, restartPromise);
        return restartPromise;
    }

    async shutdownNotebookSession(
        notebookUri: vscode.Uri,
        exitReason: RuntimeExitReason,
        _source: string,
    ): Promise<void> {
        const notebookKey = getNotebookSessionMapKey(notebookUri);
        const existingShutdown = this._shuttingDownNotebookSessionsByNotebookUri.get(notebookKey);
        if (existingShutdown) {
            return existingShutdown;
        }

        const shutdownPromise = (async () => {
            const session = this.getNotebookSessionForNotebookUri(notebookUri);
            if (!session) {
                return;
            }

            if (
                session.state !== RuntimeState.Uninitialized &&
                session.state !== RuntimeState.Exited
            ) {
                await session.shutdown(exitReason);
            }

            await this._removeSession(session);
        })().finally(() => {
            if (
                this._shuttingDownNotebookSessionsByNotebookUri.get(notebookKey) === shutdownPromise
            ) {
                this._shuttingDownNotebookSessionsByNotebookUri.delete(notebookKey);
            }
        });

        this._shuttingDownNotebookSessionsByNotebookUri.set(notebookKey, shutdownPromise);
        return shutdownPromise;
    }

    async updateNotebookSessionUri(
        oldUri: vscode.Uri,
        newUri: vscode.Uri,
    ): Promise<string | undefined> {
        const oldKey = getNotebookSessionMapKey(oldUri);
        const newKey = getNotebookSessionMapKey(newUri);
        const session = this._notebookSessionsByNotebookUri.get(oldKey);
        if (!session || session.state === RuntimeState.Exited) {
            return undefined;
        }

        this._notebookSessionsByNotebookUri.set(newKey, session);
        session.sessionMetadata.notebookUri = newUri;
        session.dynState.currentNotebookUri = newUri;
        this._notebookSessionsByNotebookUri.delete(oldKey);

        this._onDidUpdateNotebookSessionUri.fire({
            sessionId: session.sessionId,
            oldUri,
            newUri,
        });
        return session.sessionId;
    }

    getKallichorePath(): string | undefined {
        return this._localSupervisor?.getKallichorePath();
    }

    showSupervisorLog(): void {
        this._localSupervisor?.showLog();
    }

    getSupervisorState(): KallichoreServerState | undefined {
        return this._localSupervisor?.getServerState();
    }

    async restartSupervisor(): Promise<void> {
        await this._requireLocalSupervisor().restartSupervisor();
    }

    async shutdownSupervisor(): Promise<void> {
        await this._requireLocalSupervisor().shutdownSupervisor();
    }

    getSupervisorSessionConnection(sessionId: string) {
        const session = this._sessions.get(sessionId);
        const connection = this._localSupervisor?.getSessionConnectionInfo(sessionId);
        if (!session || !connection) {
            return undefined;
        }
        return {
            ...connection,
            canFocus:
                session.sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Console &&
                session.state !== RuntimeState.Exited,
        };
    }

    async reconnectSupervisorSession(sessionId: string): Promise<void> {
        if (!this._sessions.has(sessionId)) {
            throw new Error('Session is not managed by this window');
        }
        await this._requireLocalSupervisor().reconnectSession(sessionId);
    }

    getSessions(): Array<{
        id: string;
        name: string;
        runtimeName: string;
        state: string;
        runtimePath?: string;
        runtimeVersion?: string;
        runtimeSource?: string;
        base64EncodedIconSvg?: string;
    }> {
        return Array.from(this._sessions.entries()).map(([id, session]) => {
            const runtimeMetadata = this._applyRuntimeMetadataDefaults(session.runtimeMetadata);
            return {
                id,
                name:
                    session.dynState.sessionName ||
                    session.sessionMetadata.sessionName ||
                    runtimeMetadata.runtimeName,
                runtimeName: runtimeMetadata.runtimeName,
                state: this._mapStateToString(session.state),
                runtimePath: runtimeMetadata.runtimePath,
                runtimeVersion: runtimeMetadata.languageVersion,
                runtimeSource: runtimeMetadata.runtimeSource,
                base64EncodedIconSvg: runtimeMetadata.base64EncodedIconSvg,
            };
        });
    }

    emitTestRuntimeEvent(sessionId: string, name: UiFrontendEvent, data: unknown): void {
        const session = this._sessions.get(sessionId);
        if (!session) {
            throw new Error(`Session ${sessionId} not found`);
        }

        const normalizedData = this._normalizeRuntimeEvent(session, name, data);
        this._onDidReceiveRuntimeEvent.fire({
            session_id: sessionId,
            event: {
                name,
                data: normalizedData,
            },
        });
    }

    watchUiClient(
        sessionId: string,
        handler: (uiClient: IUiClientInstance) => vscode.Disposable | void,
    ): vscode.Disposable {
        const store: vscode.Disposable[] = [];
        let handlerDisposable: vscode.Disposable | undefined;

        const runHandler = (uiClient: UiClientInstance) => {
            handlerDisposable?.dispose();
            handlerDisposable = handler(uiClient) ?? undefined;
        };

        const currentUiClient = this._activeSessionsBySessionId.get(sessionId)?.uiClient;
        if (currentUiClient) {
            runHandler(currentUiClient);
        }

        store.push(
            this.onDidStartUiClient((event) => {
                if (event.sessionId === sessionId) {
                    runHandler(event.uiClient);
                }
            }),
        );

        return new vscode.Disposable(() => {
            handlerDisposable?.dispose();
            for (const disposable of store) {
                disposable.dispose();
            }
        });
    }

    async shutdown(): Promise<void> {
        if (this._shutdownPromise) {
            return this._shutdownPromise;
        }

        this._shutdownPromise = (async () => {
            const sessions = Array.from(this._sessions.values());
            for (const session of sessions) {
                try {
                    await session.shutdown();
                } catch (error) {
                    this._outputChannel.warn(
                        `[RuntimeSession] Error shutting down session ${session.sessionId}: ${getErrorMessage(error)}`,
                    );
                }

                try {
                    await this._removeSession(session);
                } catch (error) {
                    this._outputChannel.warn(
                        `[RuntimeSession] Error disposing session ${session.sessionId}: ${getErrorMessage(error)}`,
                    );
                }
            }

            for (const disposable of this._deferredAutoStartDisposablesByRuntimeId.values()) {
                disposable.dispose();
            }
            this._deferredAutoStartDisposablesByRuntimeId.clear();

            try {
                await this._localSupervisor?.shutdownForQuit();
            } catch (error) {
                this._outputChannel.warn(
                    `[RuntimeSession] Error shutting down the local supervisor on quit: ${getErrorMessage(error)}`,
                );
            }
            this._localSupervisor?.dispose();
            this._localSupervisor = undefined;
        })();

        return this._shutdownPromise;
    }

    async detachForExtensionHostShutdown(): Promise<void> {
        if (this._shutdownPromise) {
            return this._shutdownPromise;
        }

        this._shutdownPromise = (async () => {
            const sessions = Array.from(this._sessions.values());
            await Promise.all(
                sessions.map(async (session) => {
                    this._detachSessionFromServiceState(session);

                    try {
                        await session.detachForExtensionHostShutdown();
                    } catch (error) {
                        this._outputChannel.warn(
                            `[RuntimeSession] Error detaching session ${session.sessionId} for extension host shutdown: ${getErrorMessage(error)}`,
                        );
                    }
                }),
            );

            this._foregroundSessionId = undefined;
            this._startingConsolesByRuntimeId.clear();
            this._startingNotebooksByNotebookUri.clear();
            this._startingSessionsBySessionMapKey.clear();
            this._consoleSessionsByRuntimeId.clear();
            this._notebookSessionsByNotebookUri.clear();
            this._lastActiveConsoleSessionByLanguageId.clear();
            this._shuttingDownNotebookSessionsByNotebookUri.clear();
            this._restoredSessionIds.clear();
            this._restartingSessionPromises.clear();
            for (const sessionId of this._stateWatchdogs.keys()) {
                this._clearStateWatchdog(sessionId);
            }

            for (const disposable of this._deferredAutoStartDisposablesByRuntimeId.values()) {
                disposable.dispose();
            }
            this._deferredAutoStartDisposablesByRuntimeId.clear();

            this._localSupervisor?.dispose();
            this._localSupervisor = undefined;
        })();

        return this._shutdownPromise;
    }

    dispose(): void {
        void this.detachForExtensionHostShutdown().finally(() => {
            for (const disposable of this._disposables) {
                disposable.dispose();
            }
        });
    }

    protected async doStartRuntimeSession(
        session: RuntimeSession,
        startMode: RuntimeStartMode,
        hasConsole: boolean,
        activate: boolean,
        registeredStart = false,
    ): Promise<void> {
        this.prepareSessionStart(session, startMode, activate, hasConsole);
        const readyPromise = this._waitForSessionReady(session, 10000);
        // Readiness can time out before start() settles; the later await still propagates it.
        void readyPromise.catch(() => undefined);
        let finalized = false;
        let failed = false;

        const clearStartingState = () => {
            // Restores and independent console restarts don't own a runtime-wide start.
            if (!registeredStart) {
                return;
            }
            this.clearStartingSessionMaps(
                session.sessionMetadata.sessionMode,
                session.runtimeMetadata,
                session.sessionMetadata.notebookUri,
            );
        };

        const finalizeStart = async () => {
            if (finalized || failed) {
                return;
            }
            finalized = true;
            clearStartingState();

            if (session.sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Console) {
                this.addSessionToConsoleSessionMap(session);
            } else if (
                session.sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Notebook
            ) {
                const notebookUri = session.sessionMetadata.notebookUri;
                if (notebookUri) {
                    this._notebookSessionsByNotebookUri.set(
                        getNotebookSessionMapKey(notebookUri),
                        session,
                    );
                } else {
                    this._outputChannel.error(
                        `Notebook session ${session.sessionId} does not have a notebook URI.`,
                    );
                }
            }

            this._onDidStartRuntime.fire(session);

            if (
                session.sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Console &&
                (!this.foregroundSession || activate)
            ) {
                await this._setForegroundSession(session.sessionId);
            }
        };

        const failStart = () => {
            if (finalized || failed) {
                return;
            }
            failed = true;
            clearStartingState();
            this._onDidFailStartRuntime.fire(session);
        };

        try {
            await session.start();
            await readyPromise;
            await finalizeStart();
        } catch (error) {
            if (this._isSessionReadyTimeout(error) && this._isSessionUsable(session)) {
                await finalizeStart();
                return;
            }

            if (this._isSessionReadyTimeout(error) && session.state !== RuntimeState.Exited) {
                this._outputChannel.warn(
                    `[RuntimeSession] ${error.message}; continuing to observe ${session.sessionId} for a late ready event.`,
                );

                const lateStateDisposable = session.onDidChangeRuntimeState((state) => {
                    if (this._isUsableRuntimeState(state)) {
                        lateStateDisposable.dispose();
                        void finalizeStart().catch((finalizeError) => {
                            this._outputChannel.error(
                                `[RuntimeSession] Failed to finalize late start for ${session.sessionId}: ${getErrorMessage(finalizeError)}`,
                            );
                        });
                    } else if (state === RuntimeState.Exited) {
                        lateStateDisposable.dispose();
                        failStart();
                    }
                });
                this._sessionLifecycleDisposables.get(session.sessionId)?.push(
                    lateStateDisposable,
                    new vscode.Disposable(() => {
                        if (!finalized && !failed) {
                            failed = true;
                            clearStartingState();
                        }
                    }),
                );

                // Close the race between the state check above and listener registration.
                if (this._isSessionUsable(session)) {
                    lateStateDisposable.dispose();
                    await finalizeStart();
                } else if (this._isSessionExited(session)) {
                    lateStateDisposable.dispose();
                    failStart();
                }
                return;
            }

            failStart();
            throw error;
        }
    }

    protected prepareSessionStart(
        session: RuntimeSession,
        startMode: RuntimeStartMode,
        activate: boolean,
        hasConsole: boolean,
    ): void {
        this.attachToSession(session, hasConsole, activate);
        this._onWillStartSession.fire({
            session,
            startMode,
            activate,
            hasConsole,
        });
    }

    protected attachToSession(
        session: RuntimeSession,
        hasConsole: boolean,
        activate: boolean,
    ): ActiveRuntimeSession {
        this._disposeSessionLifecycleDisposables(session.sessionId);

        const activeSession = new ActiveRuntimeSession(session, hasConsole);
        const disposables: vscode.Disposable[] = [activeSession];

        disposables.push(
            activeSession.onDidReceiveRuntimeEvent((event) => {
                this._onDidReceiveRuntimeEvent.fire(event);
            }),
            activeSession.onUiClientStarted((uiClient) => {
                this._onDidStartUiClient.fire({ sessionId: session.sessionId, uiClient });
            }),
            session.onDidChangeRuntimeState((state) => {
                this._didChangeRuntimeState(session, activeSession, state);
            }),
            session.onDidEndSession(() => {
                this.updateSessionMapsAfterExit(session);
            }),
        );

        this._activeSessionsBySessionId.set(session.sessionId, activeSession);
        this._sessionLifecycleDisposables.set(session.sessionId, disposables);
        return activeSession;
    }

    private _createLocalSessionManager(): ILanguageRuntimeSessionManager {
        return {
            managesRuntime: async (runtimeMetadata) => {
                return !!this.getRuntimeProvider(runtimeMetadata.languageId);
            },
            createSession: async (runtimeMetadata, sessionMetadata, sessionName) => {
                const provider = this._requireRuntimeProvider(runtimeMetadata.languageId);
                const installation = await this._resolveInstallationForRuntime(
                    provider,
                    runtimeMetadata,
                );
                this.setDefaultInstallation(provider.languageId, installation);
                return this._createRuntimeSessionWithProvider(
                    provider,
                    installation,
                    this._rememberRuntimeMetadata(runtimeMetadata),
                    {
                        ...sessionMetadata,
                        sessionName,
                    },
                );
            },
            validateSession: async (runtimeMetadata, sessionId) => {
                const provider = this._requireRuntimeProvider(runtimeMetadata.languageId);
                if (provider.validateSession) {
                    return provider.validateSession(sessionId);
                }

                return this._requireLocalSupervisor().validateSession(sessionId);
            },
            restoreSession: async (runtimeMetadata, sessionMetadata, sessionName) => {
                const provider = this._requireRuntimeProvider(runtimeMetadata.languageId);
                return this._createRestoredRuntimeSession(
                    provider,
                    this._rememberRuntimeMetadata(runtimeMetadata),
                    {
                        ...sessionMetadata,
                        sessionName,
                    },
                );
            },
            validateMetadata: async (metadata) => {
                const provider = this._requireRuntimeProvider(metadata.languageId);
                const validatedMetadata = provider.validateMetadata
                    ? await provider.validateMetadata(metadata)
                    : metadata;
                return this._rememberRuntimeMetadata(validatedMetadata);
            },
        };
    }

    private async _getManagerForRuntime(
        runtimeMetadata: LanguageRuntimeMetadata,
    ): Promise<ILanguageRuntimeSessionManager> {
        for (const sessionManager of this._sessionManagers) {
            if (await sessionManager.managesRuntime(runtimeMetadata)) {
                return sessionManager;
            }
        }

        throw new Error(
            `No session manager found for runtime ${runtimeMetadata.runtimeName} ` +
                `(${this._sessionManagers.length} managers registered).`,
        );
    }

    private async _doCreateRuntimeSession(
        runtimeMetadata: LanguageRuntimeMetadata,
        sessionName: string,
        sessionMode: LanguageRuntimeSessionMode,
        notebookUri: vscode.Uri | undefined,
        source: string,
        startMode: RuntimeStartMode,
        hasConsole: boolean,
        activate: boolean,
    ): Promise<string> {
        this.setStartingSessionMaps(sessionMode, runtimeMetadata, notebookUri);
        try {
            const sessionManager = await this._getManagerForRuntime(runtimeMetadata);
            const sessionMetadata: IRuntimeSessionMetadata = {
                sessionId: this._generateSessionId(
                    runtimeMetadata.languageId,
                    this._toLanguageSessionMode(sessionMode),
                ),
                sessionName,
                sessionMode,
                notebookUri,
                createdTimestamp: Date.now(),
                startReason: source,
            };

            const session = (await sessionManager.createSession(
                runtimeMetadata,
                sessionMetadata,
                sessionName,
            )) as RuntimeSession;
            await this.doStartRuntimeSession(session, startMode, hasConsole, activate, true);
            return session.sessionId;
        } catch (error) {
            this.clearStartingSessionMaps(sessionMode, runtimeMetadata, notebookUri);
            throw error;
        }
    }

    private async _startExistingSession(
        sessionId: string,
        options: Partial<SessionStartOptions> = {},
    ): Promise<RuntimeSession> {
        const session = this._sessions.get(sessionId);
        if (!session) {
            throw new Error(`Session ${sessionId} not found`);
        }

        const { sessionMode, notebookUri } = session.sessionMetadata;
        const isConsole = sessionMode === LanguageRuntimeSessionMode.Console;
        const sessionMapKey = isConsole
            ? JSON.stringify(['existing-console', sessionId])
            : getSessionMapKey(sessionMode, session.runtimeMetadata.runtimeId, notebookUri);
        const existingStart = this._startingSessionsBySessionMapKey.get(sessionMapKey);
        if (existingStart) {
            await existingStart;
            return session;
        }

        switch (session.state) {
            case RuntimeState.Uninitialized:
            case RuntimeState.Exited: {
                if (!isConsole) {
                    this.setStartingSessionMaps(sessionMode, session.runtimeMetadata, notebookUri);
                }
                const startPromise = this.doStartRuntimeSession(
                    session,
                    options.startMode ??
                        (session.state === RuntimeState.Exited
                            ? RuntimeStartMode.Restarting
                            : RuntimeStartMode.Starting),
                    options.hasConsole ??
                        this._activeSessionsBySessionId.get(session.sessionId)?.hasConsole ??
                        true,
                    options.activate ?? true,
                    !isConsole,
                )
                    .then(() => session.sessionId)
                    .finally(() => {
                        if (
                            this._startingSessionsBySessionMapKey.get(sessionMapKey) ===
                            startPromise
                        ) {
                            this._startingSessionsBySessionMapKey.delete(sessionMapKey);
                        }
                    });
                this._startingSessionsBySessionMapKey.set(sessionMapKey, startPromise);
                await startPromise;
                return session;
            }

            case RuntimeState.Initializing:
            case RuntimeState.Starting:
            case RuntimeState.Restarting:
                await this._waitForSessionReady(session, 10000);
                return session;

            case RuntimeState.Ready:
            case RuntimeState.Idle:
            case RuntimeState.Busy:
            case RuntimeState.Interrupting:
                if (
                    (options.activate ?? true) &&
                    session.sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Console
                ) {
                    await this._setForegroundSession(session.sessionId);
                }
                return session;

            default:
                throw new Error(
                    `The ${session.runtimeMetadata.languageName} session is '${session.state}' and cannot be started.`,
                );
        }
    }

    private _getDefaultRuntimeProvider(): ILanguageRuntimeProvider<any> {
        const activeLanguageId = this.activeSession?.runtimeMetadata.languageId;
        if (activeLanguageId) {
            return this._requireRuntimeProvider(activeLanguageId);
        }

        const firstProvider = this._runtimeProviders.values().next().value;
        if (firstProvider) {
            return firstProvider;
        }

        throw new Error('No runtime providers registered');
    }

    private _requireRuntimeProvider<TInstallation>(
        languageId: string,
    ): ILanguageRuntimeProvider<TInstallation> {
        const provider = this.getRuntimeProvider<TInstallation>(languageId);
        if (!provider) {
            throw new Error(`No runtime provider registered for language ${languageId}`);
        }
        return provider;
    }

    private _trackLanguage(languageId: string): void {
        if (!languageId) {
            return;
        }

        this._encounteredLanguagesByLanguageId.add(languageId);
    }

    private _shouldCreateConsole(sessionMode: LanguageRuntimeSessionMode): boolean {
        if (sessionMode === LanguageRuntimeSessionMode.Console) {
            return true;
        }

        if (sessionMode !== LanguageRuntimeSessionMode.Notebook) {
            return false;
        }

        const config = vscode.workspace.getConfiguration(CoreConfigurationSections.supervisor);
        return config.get<boolean>('console.showNotebookConsoles', false);
    }

    private _isAutoStartupAllowed(languageId: string): boolean {
        const config = vscode.workspace.getConfiguration(CoreConfigurationSections.supervisor, {
            languageId,
        });
        const startupBehavior = config.get<string>('interpreters.startupBehavior', 'manual');
        return (
            startupBehavior === 'always' ||
            startupBehavior === 'auto' ||
            startupBehavior === 'recommended'
        );
    }

    private _toLanguageSessionMode(sessionMode: LanguageRuntimeSessionMode): LanguageSessionMode {
        return sessionMode === LanguageRuntimeSessionMode.Notebook
            ? 'notebook'
            : sessionMode === LanguageRuntimeSessionMode.Background
              ? 'background'
              : 'console';
    }

    private _normalizeRuntimeMetadata(metadata: LanguageRuntimeMetadata): LanguageRuntimeMetadata {
        const provider = this.getRuntimeProvider(metadata.languageId);
        return {
            ...metadata,
            extensionId: metadata.extensionId ?? provider?.extensionId,
            // Keep a defensive fallback for metadata persisted by older extension
            // versions, but never turn an omitted policy into eager startup.
            startupBehavior: metadata.startupBehavior ?? LanguageRuntimeStartupBehavior.Explicit,
            sessionLocation: metadata.sessionLocation ?? this.getSessionLocation(),
        };
    }

    private _rememberRuntimeMetadata(metadata: LanguageRuntimeMetadata): LanguageRuntimeMetadata {
        const normalizedRuntimeMetadata = this._normalizeRuntimeMetadata(
            this._applyRuntimeMetadataDefaults(metadata),
        );

        this._availableRuntimeMetadataByRuntimeId.set(
            normalizedRuntimeMetadata.runtimeId,
            normalizedRuntimeMetadata,
        );

        const provider = this.getRuntimeProvider(normalizedRuntimeMetadata.languageId);
        const installation = provider?.restoreInstallationFromMetadata?.(normalizedRuntimeMetadata);
        if (installation) {
            this.registerDiscoveredRuntime(
                normalizedRuntimeMetadata.languageId,
                installation,
                normalizedRuntimeMetadata,
            );
        }

        return normalizedRuntimeMetadata;
    }

    private _resolveRuntimeEntry(runtimeId: string):
        | {
              metadata: LanguageRuntimeMetadata;
              installation: unknown;
              provider: ILanguageRuntimeProvider<any>;
          }
        | undefined {
        const metadata = this._availableRuntimeMetadataByRuntimeId.get(runtimeId);
        if (!metadata) {
            return undefined;
        }

        const provider = this.getRuntimeProvider(metadata.languageId);
        if (!provider) {
            return undefined;
        }

        const installation =
            this._installationsByRuntimeId.get(runtimeId) ??
            provider.restoreInstallationFromMetadata?.(metadata);
        if (!installation) {
            return undefined;
        }

        return { metadata, installation, provider };
    }

    private _requireRuntimeEntry(runtimeId: string): {
        metadata: LanguageRuntimeMetadata;
        installation: unknown;
        provider: ILanguageRuntimeProvider<any>;
    } {
        const runtimeEntry = this._resolveRuntimeEntry(runtimeId);
        if (!runtimeEntry) {
            throw new Error(`No runtime with id '${runtimeId}' is available`);
        }

        return runtimeEntry;
    }

    private _requireLocalSupervisor(): LocalSupervisorApi {
        if (!this._localSupervisor) {
            throw new Error('Supervisor not initialized. Call initialize() first.');
        }
        return this._localSupervisor;
    }

    private async _resolveInstallationForNewSession<TInstallation>(
        provider: ILanguageRuntimeProvider<TInstallation>,
    ): Promise<TInstallation> {
        const cachedInstallation = this.getDefaultInstallation<TInstallation>(provider.languageId);
        if (cachedInstallation) {
            return cachedInstallation;
        }

        const installation = await provider.promptForInstallation(
            this._getProviderLogChannel(provider.languageId),
            {
                persistSelection: true,
            },
        );
        if (!installation) {
            throw new Error(
                `No ${provider.languageName} installation configured. Please configure a ${provider.languageName} runtime.`,
            );
        }

        this.setDefaultInstallation(provider.languageId, installation);
        return installation;
    }

    private async _resolveInstallationForRuntime<TInstallation>(
        provider: ILanguageRuntimeProvider<TInstallation>,
        runtimeMetadata: LanguageRuntimeMetadata,
    ): Promise<TInstallation> {
        const knownInstallation = this._installationsByRuntimeId.get(runtimeMetadata.runtimeId) as
            TInstallation | undefined;
        if (knownInstallation) {
            return knownInstallation;
        }

        const restoredInstallation = provider.restoreInstallationFromMetadata?.(runtimeMetadata);
        if (restoredInstallation) {
            this.registerDiscoveredRuntime(
                provider.languageId,
                restoredInstallation,
                this._normalizeRuntimeMetadata(runtimeMetadata),
            );
            return restoredInstallation;
        }

        if (runtimeMetadata.runtimeId || runtimeMetadata.runtimePath) {
            throw new Error(`No installation available for runtime ${runtimeMetadata.runtimeName}`);
        }

        return this._resolveInstallationForNewSession(provider);
    }

    private _applyRuntimeMetadataDefaults(
        metadata: LanguageRuntimeMetadata,
    ): LanguageRuntimeMetadata {
        if (metadata.base64EncodedIconSvg) {
            return metadata;
        }

        const provider = this.getRuntimeProvider(metadata.languageId);
        const installation = provider?.restoreInstallationFromMetadata?.(metadata);
        if (!provider || !installation) {
            return metadata;
        }

        const defaults = provider.createRuntimeMetadata(
            this._context,
            installation,
            this._getProviderLogChannel(provider.languageId),
        );
        return {
            ...metadata,
            base64EncodedIconSvg: defaults.base64EncodedIconSvg ?? metadata.base64EncodedIconSvg,
        };
    }

    private getSessionLocation(): LanguageRuntimeSessionLocation {
        const config = vscode.workspace.getConfiguration('kernelSupervisor');
        const shutdownTimeout = config.get<string>('shutdownTimeout', 'immediately');
        return shutdownTimeout !== 'immediately'
            ? LanguageRuntimeSessionLocation.Machine
            : LanguageRuntimeSessionLocation.Workspace;
    }

    private async _createRuntimeSessionWithProvider<TInstallation>(
        provider: ILanguageRuntimeProvider<TInstallation>,
        installation: TInstallation,
        runtimeMetadata: LanguageRuntimeMetadata,
        sessionMetadata: IRuntimeSessionMetadata,
        dynState?: LanguageRuntimeDynState,
    ): Promise<RuntimeSession> {
        const normalizedRuntimeMetadata = this._rememberRuntimeMetadata(runtimeMetadata);
        const normalizedSessionMetadata: IRuntimeSessionMetadata = {
            ...sessionMetadata,
            sessionName: sessionMetadata.sessionName || normalizedRuntimeMetadata.runtimeName,
            workingDirectory: sessionMetadata.workingDirectory ?? dynState?.currentWorkingDirectory,
            createdTimestamp: sessionMetadata.createdTimestamp ?? Date.now(),
        };
        const sessionMode = this._toLanguageSessionMode(normalizedSessionMetadata.sessionMode);

        const kernelSpec = await provider.createKernelSpec(
            this._context,
            installation,
            sessionMode,
            this._getProviderLogChannel(provider.languageId),
        );

        this._outputChannel.info(
            `[RuntimeSession] Creating session ${normalizedSessionMetadata.sessionId}...`,
        );
        this._outputChannel.debug(
            `[RuntimeSession] Prepared kernel spec with ${kernelSpec.argv.length} argument(s)`,
        );

        this.registerDiscoveredRuntime(
            provider.languageId,
            installation,
            normalizedRuntimeMetadata,
        );

        let session!: RuntimeSession;
        session = this._createRuntimeSession(
            normalizedRuntimeMetadata,
            normalizedSessionMetadata,
            this._getLspFactory(provider.languageId) ?? provider.lspFactory,
            {
                lspGeneration: this._getLspGeneration(provider.languageId),
                localSupervisor: this._requireLocalSupervisor(),
                kernelSpec,
                kernelExtra: createJupyterKernelExtra(),
                setWorkingDirectory: provider.setWorkingDirectory
                    ? (workingDirectory) => provider.setWorkingDirectory!(session, workingDirectory)
                    : undefined,
                dynState: dynState ?? {
                    sessionName: normalizedSessionMetadata.sessionName,
                    inputPrompt: '>',
                    continuationPrompt: '+',
                    busy: false,
                    currentWorkingDirectory: normalizedSessionMetadata.workingDirectory,
                    currentNotebookUri: normalizedSessionMetadata.notebookUri,
                },
            },
        );
        return session;
    }

    private _createRestoredRuntimeSession(
        provider: ILanguageRuntimeProvider<any>,
        runtimeMetadata: LanguageRuntimeMetadata,
        sessionMetadata: IRuntimeSessionMetadata,
    ): RuntimeSession {
        const normalizedRuntimeMetadata = this._rememberRuntimeMetadata(runtimeMetadata);
        const normalizedSessionMetadata: IRuntimeSessionMetadata = {
            ...sessionMetadata,
            sessionName: sessionMetadata.sessionName || normalizedRuntimeMetadata.runtimeName,
            createdTimestamp: sessionMetadata.createdTimestamp ?? Date.now(),
        };
        const dynState: LanguageRuntimeDynState = {
            sessionName: normalizedSessionMetadata.sessionName,
            inputPrompt: '>',
            continuationPrompt: '+',
            busy: false,
            currentWorkingDirectory: normalizedSessionMetadata.workingDirectory,
            currentNotebookUri: normalizedSessionMetadata.notebookUri,
        };

        let session!: RuntimeSession;
        session = this._createRuntimeSession(
            normalizedRuntimeMetadata,
            normalizedSessionMetadata,
            this._getLspFactory(provider.languageId) ?? provider.lspFactory,
            {
                lspGeneration: this._getLspGeneration(provider.languageId),
                localSupervisor: this._requireLocalSupervisor(),
                setWorkingDirectory: provider.setWorkingDirectory
                    ? (workingDirectory) => provider.setWorkingDirectory!(session, workingDirectory)
                    : undefined,
                dynState,
            },
        );
        return session;
    }

    private _createRuntimeSession(
        runtimeMetadata: LanguageRuntimeMetadata,
        sessionMetadata: IRuntimeSessionMetadata,
        lspFactory: ILanguageRuntimeProvider<any>['lspFactory'],
        provisioning?: RuntimeSessionProvisioningOptions,
    ): RuntimeSession {
        const session = new RuntimeSession(
            sessionMetadata.sessionId,
            runtimeMetadata,
            sessionMetadata,
            this._getProviderLogChannel(runtimeMetadata.languageId),
            sessionMetadata.sessionName,
            lspFactory,
            provisioning,
        );

        this._availableRuntimeMetadataByRuntimeId.set(runtimeMetadata.runtimeId, runtimeMetadata);
        this._sessions.set(session.sessionId, session);
        this._onDidCreateSession.fire(session);
        return session;
    }

    private _generateSessionId(languageId: string, sessionMode: LanguageSessionMode): string {
        const provider = this.getRuntimeProvider(languageId);
        const prefix = provider?.getSessionIdPrefix?.(sessionMode) ?? languageId;
        const id = `${prefix}-${sessionMode === 'notebook' ? 'notebook-' : ''}${Math.random().toString(16).slice(2, 10)}`;

        if (this._sessions.has(id)) {
            return this._generateSessionId(languageId, sessionMode);
        }

        return id;
    }

    private async _restartSession(session: RuntimeSession, interrupt?: boolean): Promise<void> {
        if (interrupt && session.state === RuntimeState.Busy) {
            if (!(await this._promptToInterruptSession(session, 'restart'))) {
                return;
            }
        }

        const { sessionMode, notebookUri } = session.sessionMetadata;
        if (sessionMode === LanguageRuntimeSessionMode.Notebook && notebookUri) {
            if (
                session.state === RuntimeState.Starting ||
                session.state === RuntimeState.Initializing ||
                session.state === RuntimeState.Restarting
            ) {
                await this._waitForSessionReady(session, 10000);
                return;
            }
            // A kernel switch may be starting another runtime for the same notebook.
            const key = getNotebookSessionMapKey(notebookUri);
            for (;;) {
                const starting = this._startingNotebooksByNotebookUri.get(key);
                if (!starting) {
                    break;
                }
                const pending = this._startingSessionsBySessionMapKey.get(
                    getSessionMapKey(sessionMode, starting.runtimeId, notebookUri),
                );
                if (!pending) {
                    // A late start is still waiting for a ready event.
                    return;
                }
                // A failed switch can leave the original session in charge.
                await pending.catch(() => undefined);
            }
            const owner = this.getNotebookSessionForNotebookUri(notebookUri);
            if (owner && owner !== session) {
                return;
            }
        }
        if (this._sessions.get(session.sessionId) !== session) {
            return;
        }

        const state = session.state;
        switch (state) {
            case RuntimeState.Uninitialized:
            case RuntimeState.Exited:
                await this._startExistingSession(session.sessionId, {
                    startMode: RuntimeStartMode.Restarting,
                    activate: session.sessionId === this._foregroundSessionId,
                    hasConsole:
                        this._activeSessionsBySessionId.get(session.sessionId)?.hasConsole ?? true,
                });
                return;

            case RuntimeState.Ready:
            case RuntimeState.Idle:
            case RuntimeState.Busy: {
                const restart = async () => {
                    await session.restart(session.workingDirectory);
                    await this._waitForSessionReady(session, 10000);
                    if (this._sessions.get(session.sessionId) === session) {
                        this.restoreSessionMapsAfterRestart(session);
                    }
                    return session.sessionId;
                };
                if (sessionMode === LanguageRuntimeSessionMode.Console) {
                    // Concurrent requests for this session already share _restartingSessionPromises.
                    await restart();
                    return;
                }

                const sessionMapKey = getSessionMapKey(
                    sessionMode,
                    session.runtimeMetadata.runtimeId,
                    notebookUri,
                );
                this.setStartingSessionMaps(sessionMode, session.runtimeMetadata, notebookUri);
                const restartPromise = restart().finally(() => {
                    if (
                        this._startingSessionsBySessionMapKey.get(sessionMapKey) === restartPromise
                    ) {
                        this._startingSessionsBySessionMapKey.delete(sessionMapKey);
                        this.clearStartingSessionMaps(
                            sessionMode,
                            session.runtimeMetadata,
                            notebookUri,
                        );
                    }
                });
                this._startingSessionsBySessionMapKey.set(sessionMapKey, restartPromise);
                await restartPromise;
                return;
            }

            case RuntimeState.Initializing:
            case RuntimeState.Starting:
            case RuntimeState.Restarting:
                await this._waitForSessionReady(session, 10000);
                return;

            default:
                throw new Error(
                    `The ${session.runtimeMetadata.languageName} session is '${state}' and cannot be restarted.`,
                );
        }
    }

    private async _promptToInterruptSession(
        session: RuntimeSession,
        action: string,
    ): Promise<boolean> {
        const choice = await vscode.window.showWarningMessage(
            `The runtime is busy. Do you want to interrupt it and ${action}? You'll lose any unsaved objects.`,
            { modal: true },
            'Yes',
            'No',
        );

        if (choice !== 'Yes') {
            return false;
        }

        await session.interrupt();

        try {
            await this._waitForSessionReady(session, 10000);
            return true;
        } catch (error) {
            void vscode.window.showWarningMessage(
                `Failed to interrupt the ${session.runtimeMetadata.languageName} session. Reason: ${getErrorMessage(error)}`,
            );
            return false;
        }
    }

    private _waitForSessionReady(session: RuntimeSession, timeoutMs: number): Promise<void> {
        if (
            session.state === RuntimeState.Ready ||
            session.state === RuntimeState.Idle ||
            session.state === RuntimeState.Busy
        ) {
            return Promise.resolve();
        }

        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                disposable.dispose();
                reject(new RuntimeSessionReadyTimeoutError(session.dynState.sessionName));
            }, timeoutMs);

            const disposable = session.onDidChangeRuntimeState((state) => {
                if (
                    state === RuntimeState.Ready ||
                    state === RuntimeState.Idle ||
                    state === RuntimeState.Busy
                ) {
                    clearTimeout(timeout);
                    disposable.dispose();
                    resolve();
                }
            });
        });
    }

    private async _setForegroundSession(sessionId: string | undefined): Promise<void> {
        await this._enqueueActiveSessionSwitch(() => this._setForegroundSessionInternal(sessionId));
    }

    private async _setForegroundSessionInternal(sessionId: string | undefined): Promise<void> {
        if (this._foregroundSessionId === sessionId) {
            this._onDidChangeForegroundSession.fire(this.foregroundSession);
            return;
        }

        const oldSession = this.foregroundSession;
        const newSession = sessionId ? this._sessions.get(sessionId) : undefined;

        if (oldSession && oldSession.sessionId !== sessionId) {
            oldSession.setForeground(false);
        }

        this._foregroundSessionId = sessionId;

        if (newSession) {
            newSession.setForeground(true);
            if (newSession.sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Console) {
                this._recentConsoleSessionIds.delete(newSession.sessionId);
                this._recentConsoleSessionIds.add(newSession.sessionId);
                this._lastActiveConsoleSessionByLanguageId.set(
                    newSession.runtimeMetadata.languageId,
                    newSession,
                );
            }
        }

        this._onDidChangeForegroundSession.fire(newSession);
        this._onDidChangeActiveSession.fire(newSession);
    }

    private async _enqueueActiveSessionSwitch(task: () => Promise<void>): Promise<void> {
        const switchPromise = this._activeSessionSwitchChain.catch(() => undefined).then(task);

        this._activeSessionSwitchChain = switchPromise;
        await switchPromise;
    }

    private _didChangeRuntimeState(
        session: RuntimeSession,
        activeSession: ActiveRuntimeSession,
        state: RuntimeState,
    ): void {
        const oldState = activeSession.state;
        activeSession.state = state;
        this._clearStateWatchdog(session.sessionId);

        this._onDidChangeSessionState.fire({
            sessionId: session.sessionId,
            state,
        });
        this._onDidChangeRuntimeState.fire({
            session_id: session.sessionId,
            old_state: oldState,
            new_state: state,
        });

        if (state === RuntimeState.Starting && oldState === RuntimeState.Exited) {
            this._onWillStartSession.fire({
                session,
                startMode: RuntimeStartMode.Restarting,
                activate: false,
                hasConsole: activeSession.hasConsole,
            });
        }

        if (state === RuntimeState.Ready) {
            void activeSession.startUiClient().catch(() => undefined);
        }

        // A new Console may already be selected while this runtime is still foreground.
        // Its state updates must not reactivate the previous Console.
        if (
            this._foregroundSessionId !== session.sessionId &&
            this._isUsableRuntimeState(state) &&
            session.sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Console &&
            (!this.foregroundSession || session.isForeground)
        ) {
            void this._setForegroundSession(session.sessionId).catch((error) => {
                this._outputChannel.error(
                    `[RuntimeSession] Failed to reconcile foreground session ${session.sessionId}: ${getErrorMessage(error)}`,
                );
            });
        }

        if (state === RuntimeState.Exited) {
            this.updateSessionMapsAfterExit(session);
        } else {
            this._startStateWatchdog(session, state);
        }
    }

    private _isSessionUsable(session: RuntimeSession): boolean {
        return this._isUsableRuntimeState(session.state);
    }

    private _isSessionExited(session: RuntimeSession): boolean {
        return session.state === RuntimeState.Exited;
    }

    private _isUsableRuntimeState(state: RuntimeState): boolean {
        return (
            state === RuntimeState.Ready ||
            state === RuntimeState.Idle ||
            state === RuntimeState.Busy
        );
    }

    private _isSessionReadyTimeout(error: unknown): error is RuntimeSessionReadyTimeoutError {
        return (
            error instanceof RuntimeSessionReadyTimeoutError ||
            (error instanceof Error && error.name === 'RuntimeSessionReadyTimeoutError')
        );
    }

    private _startStateWatchdog(session: RuntimeSession, state: RuntimeState): void {
        let timeoutMs: number | undefined;
        let expectedStates: readonly RuntimeState[] | undefined;
        let operation: string | undefined;

        switch (state) {
            case RuntimeState.Interrupting:
                timeoutMs = 10_000;
                expectedStates = [RuntimeState.Idle, RuntimeState.Ready];
                operation = 'interrupt';
                break;
            case RuntimeState.Exiting:
                timeoutMs = 10_000;
                expectedStates = [RuntimeState.Exited];
                operation = 'shut down';
                break;
            case RuntimeState.Offline:
                timeoutMs = 30_000;
                expectedStates = [RuntimeState.Ready, RuntimeState.Idle];
                operation = 'reconnect';
                break;
            default:
                return;
        }

        const timer = setTimeout(async () => {
            const watchdog = this._stateWatchdogs.get(session.sessionId);
            if (!watchdog || watchdog.timer !== timer) {
                return;
            }
            if (state === RuntimeState.Interrupting) {
                try {
                    await session.reconcileInterruptState();
                } catch (error) {
                    this._outputChannel.warn(
                        `[RuntimeSession] Could not reconcile interrupt for ${session.sessionId}: ${getErrorMessage(error)}`,
                    );
                }
                // Reconciliation may have delivered a state change or a newer
                // operation may have replaced this watchdog while querying.
                if (this._stateWatchdogs.get(session.sessionId) !== watchdog) {
                    return;
                }
            }
            this._stateWatchdogs.delete(session.sessionId);
            if (watchdog.expectedStates.includes(session.state)) {
                return;
            }
            void this._promptToForceQuitUnresponsiveSession(session, operation!);
        }, timeoutMs);
        this._stateWatchdogs.set(session.sessionId, { timer, expectedStates });
    }

    private _clearStateWatchdog(sessionId: string): void {
        const watchdog = this._stateWatchdogs.get(sessionId);
        if (!watchdog) {
            return;
        }
        clearTimeout(watchdog.timer);
        this._stateWatchdogs.delete(sessionId);
    }

    private async _promptToForceQuitUnresponsiveSession(
        session: RuntimeSession,
        operation: string,
    ): Promise<void> {
        const choice = await vscode.window.showWarningMessage(
            `${session.runtimeMetadata.runtimeName} did not ${operation} in time.`,
            { modal: true },
            'Force Quit',
            'Wait',
        );
        if (choice !== 'Force Quit' || session.state === RuntimeState.Exited) {
            return;
        }

        try {
            await this.forceQuitSession(session.sessionId);
        } catch (error) {
            this._outputChannel.error(
                `[RuntimeSession] Failed to force quit ${session.sessionId}: ${getErrorMessage(error)}`,
            );
            void vscode.window.showErrorMessage(
                `Failed to force quit ${session.runtimeMetadata.runtimeName}. See the Supervisor log for details.`,
            );
        }
    }

    private _normalizeRuntimeEvent(
        session: RuntimeSession,
        name: UiFrontendEvent,
        data: unknown,
    ): unknown {
        switch (name) {
            case UiFrontendEvent.Busy:
                return this._applyBusyState(session, (data ?? {}) as Partial<BusyEvent>);
            case UiFrontendEvent.PromptState:
                return this._applyPromptState(session, (data ?? {}) as Partial<PromptStateEvent>);
            case UiFrontendEvent.WorkingDirectory:
                return this._applyWorkingDirectoryState(
                    session,
                    (data ?? {}) as Partial<WorkingDirectoryEvent>,
                );
            default:
                return data;
        }
    }

    private _applyPromptState(
        session: RuntimeSession,
        state: Partial<PromptStateEvent>,
    ): PromptStateEvent {
        // Runtimes might supply prompts with trailing whitespace (e.g. R,
        // Python) that we trim here because we add our own whitespace later on.
        const inputPrompt = state.input_prompt?.trimEnd();
        const continuationPrompt = state.continuation_prompt?.trimEnd();

        if (inputPrompt) {
            session.dynState.inputPrompt = inputPrompt;
        }
        if (continuationPrompt) {
            session.dynState.continuationPrompt = continuationPrompt;
        }

        return {
            input_prompt: session.dynState.inputPrompt,
            continuation_prompt: session.dynState.continuationPrompt,
        };
    }

    private _applyBusyState(session: RuntimeSession, event: Partial<BusyEvent>): BusyEvent {
        const busy = !!event.busy;
        session.dynState.busy = busy;
        return { busy };
    }

    private _applyWorkingDirectoryState(
        session: RuntimeSession,
        event: Partial<WorkingDirectoryEvent>,
    ): WorkingDirectoryEvent {
        const directory =
            typeof event.directory === 'string'
                ? event.directory
                : (session.workingDirectory ?? session.dynState.currentWorkingDirectory ?? '');

        if (directory.length > 0) {
            session.updateWorkingDirectory(directory);
        }

        return { directory };
    }

    private async _removeSession(session: RuntimeSession): Promise<void> {
        // Disposal retires the session synchronously, then releases editor
        // resources. Publish removal before waiting for that asynchronous work.
        const cleanup = session.dispose().catch((error) => {
            this._outputChannel.warn(
                `[RuntimeSession] Cleanup failed for ${session.sessionId}: ${getErrorMessage(error)}`,
            );
        });
        const detachedForegroundSession = this._detachSessionFromServiceState(session);
        try {
            if (detachedForegroundSession) {
                const nextSessionId =
                    [...this._recentConsoleSessionIds]
                        .reverse()
                        .find(
                            (id) =>
                                this._sessions.get(id)?.sessionMetadata.sessionMode ===
                                LanguageRuntimeSessionMode.Console,
                        ) ??
                    this.sessions.find(
                        (candidate) =>
                            candidate.sessionMetadata.sessionMode ===
                            LanguageRuntimeSessionMode.Console,
                    )?.sessionId;
                await this._setForegroundSession(nextSessionId);
            }
        } finally {
            this._onDidDeleteSession.fire(session.sessionId);
            this._outputChannel.info(
                `[RuntimeSession] Session ${session.sessionId} removal published`,
            );
            await cleanup;
        }
    }

    private _detachSessionFromServiceState(session: RuntimeSession): boolean {
        const sessionId = session.sessionId;
        const notebookUri = session.sessionMetadata.notebookUri;
        const detachedForegroundSession = this._foregroundSessionId === sessionId;

        this._disposeSessionLifecycleDisposables(sessionId);
        this.updateSessionMapsAfterExit(session);
        this._sessions.delete(sessionId);
        this._recentConsoleSessionIds.delete(sessionId);
        this._restoredSessionIds.delete(sessionId);
        this._restartingSessionPromises.delete(sessionId);

        if (notebookUri) {
            this._shuttingDownNotebookSessionsByNotebookUri.delete(
                getNotebookSessionMapKey(notebookUri),
            );
        }

        const lastActiveConsoleSession = this._lastActiveConsoleSessionByLanguageId.get(
            session.runtimeMetadata.languageId,
        );
        if (lastActiveConsoleSession?.sessionId === sessionId) {
            const nextConsoleSession = this.activeSessions
                .filter(
                    (candidate) =>
                        candidate.runtimeMetadata.languageId ===
                            session.runtimeMetadata.languageId &&
                        candidate.sessionMetadata.sessionMode ===
                            LanguageRuntimeSessionMode.Console &&
                        candidate.sessionId !== sessionId &&
                        candidate.state !== RuntimeState.Exited,
                )
                .sort((left, right) => right.created - left.created)[0];
            if (nextConsoleSession) {
                this._lastActiveConsoleSessionByLanguageId.set(
                    session.runtimeMetadata.languageId,
                    nextConsoleSession,
                );
            } else {
                this._lastActiveConsoleSessionByLanguageId.delete(
                    session.runtimeMetadata.languageId,
                );
            }
        }

        if (detachedForegroundSession) {
            this._foregroundSessionId = undefined;
        }

        return detachedForegroundSession;
    }

    private _disposeSessionLifecycleDisposables(sessionId: string): void {
        this._clearStateWatchdog(sessionId);
        const sessionDisposables = this._sessionLifecycleDisposables.get(sessionId);
        if (sessionDisposables) {
            for (const disposable of sessionDisposables) {
                disposable.dispose();
            }
            this._sessionLifecycleDisposables.delete(sessionId);
        }

        this._activeSessionsBySessionId.delete(sessionId);
    }

    private validateRuntimeSessionStart(
        sessionMode: LanguageRuntimeSessionMode,
        runtimeMetadata: LanguageRuntimeMetadata,
        notebookUri: vscode.Uri | undefined,
        source?: string,
    ): string | undefined {
        if (sessionMode === LanguageRuntimeSessionMode.Console) {
            const startingRuntime = this._startingConsolesByRuntimeId.get(
                runtimeMetadata.runtimeId,
            );
            if (startingRuntime) {
                throw new Error(
                    `Session for runtime ${runtimeMetadata.runtimeName} cannot be started because ` +
                        `${startingRuntime.runtimeName} is already starting.` +
                        (source ? ` Request source: ${source}` : ''),
                );
            }
            return undefined;
        }

        if (sessionMode === LanguageRuntimeSessionMode.Notebook) {
            if (!notebookUri) {
                throw new Error(
                    'A notebook URI must be provided when starting a notebook session.',
                );
            }

            const notebookKey = getNotebookSessionMapKey(notebookUri);
            const startingRuntime = this._startingNotebooksByNotebookUri.get(notebookKey);
            if (startingRuntime) {
                throw new Error(
                    `Session for runtime ${runtimeMetadata.runtimeName} cannot be started because ` +
                        `${startingRuntime.runtimeName} is already starting for notebook ${notebookUri.toString()}.` +
                        (source ? ` Request source: ${source}` : ''),
                );
            }

            const runningSession = this.getNotebookSessionForNotebookUri(notebookUri);
            if (runningSession) {
                if (runningSession.runtimeMetadata.runtimeId === runtimeMetadata.runtimeId) {
                    return runningSession.sessionId;
                }

                throw new Error(
                    `Notebook ${notebookUri.toString()} already has runtime ` +
                        `${runningSession.runtimeMetadata.runtimeName}; cannot start ${runtimeMetadata.runtimeName}.` +
                        (source ? ` Request source: ${source}` : ''),
                );
            }
        }

        return undefined;
    }

    private setStartingSessionMaps(
        sessionMode: LanguageRuntimeSessionMode,
        runtimeMetadata: LanguageRuntimeMetadata,
        notebookUri?: vscode.Uri,
    ): void {
        if (sessionMode === LanguageRuntimeSessionMode.Console) {
            this._startingConsolesByRuntimeId.set(runtimeMetadata.runtimeId, runtimeMetadata);
            return;
        }

        if (sessionMode === LanguageRuntimeSessionMode.Notebook && notebookUri) {
            this._startingNotebooksByNotebookUri.set(
                getNotebookSessionMapKey(notebookUri),
                runtimeMetadata,
            );
        }
    }

    private clearStartingSessionMaps(
        sessionMode: LanguageRuntimeSessionMode,
        runtimeMetadata: LanguageRuntimeMetadata,
        notebookUri?: vscode.Uri,
    ): void {
        if (sessionMode === LanguageRuntimeSessionMode.Console) {
            this._startingConsolesByRuntimeId.delete(runtimeMetadata.runtimeId);
            return;
        }

        if (sessionMode === LanguageRuntimeSessionMode.Notebook && notebookUri) {
            this._startingNotebooksByNotebookUri.delete(getNotebookSessionMapKey(notebookUri));
        }
    }

    private restoreSessionMapsAfterRestart(session: RuntimeSession): void {
        if (session.sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Console) {
            this.addSessionToConsoleSessionMap(session);
            return;
        }

        if (
            session.sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Notebook &&
            session.sessionMetadata.notebookUri
        ) {
            this._notebookSessionsByNotebookUri.set(
                getNotebookSessionMapKey(session.sessionMetadata.notebookUri),
                session,
            );
        }
    }

    private updateSessionMapsAfterExit(session: RuntimeSession): void {
        if (session.sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Console) {
            const runtimeId = session.runtimeMetadata.runtimeId;
            const runtimeConsoleSessions = this._consoleSessionsByRuntimeId.get(runtimeId) || [];
            const nextRuntimeConsoleSessions = runtimeConsoleSessions.filter(
                (candidate) => candidate.sessionId !== session.sessionId,
            );

            if (nextRuntimeConsoleSessions.length > 0) {
                this._consoleSessionsByRuntimeId.set(runtimeId, nextRuntimeConsoleSessions);
            } else {
                this._consoleSessionsByRuntimeId.delete(runtimeId);
            }
            return;
        }

        if (
            session.sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Notebook &&
            session.sessionMetadata.notebookUri
        ) {
            const key = getNotebookSessionMapKey(session.sessionMetadata.notebookUri);
            if (this._notebookSessionsByNotebookUri.get(key) === session) {
                this._notebookSessionsByNotebookUri.delete(key);
            }
        }
    }

    private addSessionToConsoleSessionMap(session: RuntimeSession): void {
        const runtimeId = session.runtimeMetadata.runtimeId;
        const runtimeSessions = this._consoleSessionsByRuntimeId.get(runtimeId) || [];
        if (runtimeSessions.some((candidate) => candidate.sessionId === session.sessionId)) {
            return;
        }

        this._consoleSessionsByRuntimeId.set(runtimeId, [...runtimeSessions, session]);
    }

    private _mapStateToString(state: RuntimeState): string {
        return runtimeStateToConsoleState(state);
    }
}
