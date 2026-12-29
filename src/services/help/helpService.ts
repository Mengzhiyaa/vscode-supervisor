/*---------------------------------------------------------------------------------------------
 *  PositronHelpService Implementation
 *  Handles Help comm events and routes them to the Help view.
 *--------------------------------------------------------------------------------------------*/

import { randomUUID } from 'node:crypto';
import { JsonRpcErrorCode } from '../../runtime/comms/positronBaseComm';
import { getErrorMessage } from '../../shared/errors';
import * as vscode from 'vscode';
import { RuntimeState } from '../../api';
import { CancellationTokenSource, type CancellationToken } from 'vscode-jsonrpc/node';
import { ViewIds } from '../../coreCommandIds';
import { RuntimeSessionService } from '../../runtime/runtimeSession';
import { RuntimeSession } from '../../runtime/session';
import { HelpClientInstance } from '../../runtime/HelpClientInstance';
import { ShowHelpEvent, ShowHelpKind } from '../../runtime/comms/positronHelpComm';
import { PositronHelpInstance } from './helpInstance';
import { HelpEntry } from './helpEntry';
import { IHelpEntry, IPositronHelpService } from './interfaces/helpService';
import { isLocalhost } from './utils';
import { HelpProxyService } from './helpProxyService';

export interface HelpViewProvider {
    reveal(preserveFocus: boolean): Promise<void>;
    find(): Promise<void>;
    focus?(): Promise<void>;
    getWelcomeUrl(): string | undefined;
}

/**
 * PositronHelpService class (aligned with Positron).
 */
export class PositronHelpService implements IPositronHelpService {
    private readonly _helpEntries: HelpEntry[] = [];
    private _helpEntryIndex = -1;
    private _helpViewProvider: HelpViewProvider | undefined;
    private _welcomeUrl: string | undefined;

    private readonly _clientChanged = new vscode.EventEmitter<void>();
    private _search?: { id: string; cancel(): void; shown(): void };
    private readonly _listeners: vscode.Disposable[] = [];
    private readonly _helpClients = new Map<string, HelpClientInstance>();
    private readonly _instancesBySessionId = new Map<string, PositronHelpInstance>();
    private readonly _proxyService: HelpProxyService;
    private readonly _pendingOrigins = new Map<string, number>();

    private readonly _onDidChangeCurrentHelpEntryEmitter = new vscode.EventEmitter<
        IHelpEntry | undefined
    >();

    constructor(
        private readonly _sessionManager: RuntimeSessionService,
        private readonly _outputChannel: vscode.LogOutputChannel,
        extensionUri: vscode.Uri,
    ) {
        this._proxyService = new HelpProxyService(extensionUri, _outputChannel);
    }

    //#region IPositronHelpService Implementation
    get helpEntries(): IHelpEntry[] {
        return this._helpEntries;
    }

    get currentHelpEntry(): IHelpEntry | undefined {
        if (this._helpEntryIndex < 0 || this._helpEntryIndex >= this._helpEntries.length) {
            return undefined;
        }
        return this._helpEntries[this._helpEntryIndex];
    }

    get canNavigateBackward(): boolean {
        return this._helpEntryIndex > 0;
    }

    get canNavigateForward(): boolean {
        return this._helpEntryIndex >= 0 && this._helpEntryIndex < this._helpEntries.length - 1;
    }

    readonly onDidChangeCurrentHelpEntry = this._onDidChangeCurrentHelpEntryEmitter.event;

    get foregroundSessionId() {
        return this._sessionManager.foregroundSession?.sessionId;
    }

    get onDidChangeForegroundSession() {
        return this._sessionManager.onDidChangeForegroundSession;
    }

    private async _idleClient(sessionId: string, token: CancellationToken) {
        const session = this._sessionManager.foregroundSession;
        if (!session || session.sessionId !== sessionId || token.isCancellationRequested) return;
        const listeners: vscode.Disposable[] = [];
        try {
            return await new Promise<HelpClientInstance | undefined>((resolve) => {
                const check = () => {
                    const client = this._helpClients.get(sessionId);
                    if (
                        this._sessionManager.foregroundSession !== session ||
                        this._sessionEnded(session.state) ||
                        token.isCancellationRequested
                    ) {
                        resolve(undefined);
                    } else if (
                        client &&
                        (session.state === RuntimeState.Idle ||
                            session.state === RuntimeState.Ready)
                    ) {
                        resolve(client);
                    }
                };
                listeners.push(
                    session.onDidChangeRuntimeState(check),
                    this.onDidChangeForegroundSession(check),
                    this._clientChanged.event(check),
                    token.onCancellationRequested(() => resolve(undefined)),
                );
                const timer = setTimeout(() => resolve(undefined), 30_000);
                listeners.push(new vscode.Disposable(() => clearTimeout(timer)));
                check();
            });
        } finally {
            listeners.forEach((listener) => listener.dispose());
        }
    }

    private _sessionEnded(state: RuntimeState): boolean {
        return [
            RuntimeState.Restarting,
            RuntimeState.Exiting,
            RuntimeState.Exited,
            RuntimeState.Offline,
        ].includes(state);
    }

    async suggestTopics(sessionId: string, query: string, token: CancellationToken) {
        if (!query.trim()) return [];
        const client = await this._idleClient(sessionId, token);
        if (!client || token.isCancellationRequested || this.foregroundSessionId !== sessionId)
            return [];
        const topics = await client.getHelpTopics(query.trim());
        if (
            token.isCancellationRequested ||
            this.foregroundSessionId !== sessionId ||
            client !== this._helpClients.get(sessionId)
        )
            return [];
        return topics
            .filter(
                (item) => item && typeof item.label === 'string' && typeof item.topic === 'string',
            )
            .slice(0, 50);
    }

    async searchForegroundHelp(
        sessionId: string,
        query: string,
        exact: boolean,
        packageName: string | undefined,
        token: CancellationToken,
    ): Promise<boolean> {
        const session = this._sessionManager.foregroundSession;
        if (
            !session ||
            session.sessionId !== sessionId ||
            !query.trim() ||
            token.isCancellationRequested
        )
            return false;
        this._search?.cancel();
        const id = randomUUID();
        const waiting = new CancellationTokenSource();
        let finish!: (shown: boolean) => void;
        const shown = new Promise<boolean>((resolve) => {
            finish = resolve;
        });
        const cancel = () => {
            if (this._search?.id === id) this._search = undefined;
            waiting.cancel();
            finish(false);
        };
        this._search = { id, cancel, shown: () => finish(true) };
        const cancellation = token.onCancellationRequested(cancel);
        const stateListener = session.onDidChangeRuntimeState((state) => {
            if (this._sessionEnded(state)) cancel();
        });
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            const client = await this._idleClient(sessionId, waiting.token);
            if (!client || this._search?.id !== id || this._helpClients.get(sessionId) !== client)
                return false;
            timer = setTimeout(cancel, 30_000);
            if (exact) return await Promise.race([client.showHelpTopic(query, packageName), shown]);

            // search_help acknowledges the request. The page arrives separately via show_help.
            const accepted = await Promise.race([client.searchHelp(query.trim(), id), shown]);
            return accepted && (await shown);
        } catch (error) {
            const client = this._helpClients.get(sessionId);
            if (
                !exact &&
                (error as { code?: number })?.code === JsonRpcErrorCode.MethodNotFound &&
                this._search?.id === id &&
                client
            ) {
                return await Promise.race([client.showHelpTopic(query.trim()), shown]);
            }
            throw error;
        } finally {
            clearTimeout(timer);
            stateListener.dispose();
            cancellation.dispose();
            cancel();
            waiting.dispose();
        }
    }

    initialize(): void {
        this._outputChannel.debug('[PositronHelpService] Initializing...');
        const foreground = this.onDidChangeForegroundSession?.(() => this._search?.cancel());
        if (foreground) this._listeners.push(foreground);
        this._listeners.push(
            this._sessionManager.onWillStartSession(({ session }) => this._ensureInstance(session)),
            this._sessionManager.onDidDeleteRuntimeSession((sessionId) => {
                this._disposeInstance(sessionId);
                this.deleteHelpEntriesForSession(sessionId);
            }),
        );

        for (const session of this._sessionManager.sessions) {
            this._ensureInstance(session);
        }

        this._outputChannel.debug('[PositronHelpService] Initialized');
    }

    openHelpEntryIndex(helpEntryIndex: number): void {
        if (helpEntryIndex < 0 || helpEntryIndex > this._helpEntries.length - 1) {
            this._outputChannel.error(
                `[PositronHelpService] Help entry index ${helpEntryIndex} is out of range.`,
            );
            return;
        }

        this._search?.cancel();
        this._helpEntryIndex = helpEntryIndex;
        this._onDidChangeCurrentHelpEntryEmitter.fire(this._helpEntries[this._helpEntryIndex]);
    }

    async showHelpTopic(languageId: string, topic: string): Promise<boolean> {
        for (const client of this._helpClients.values()) {
            if (client.languageId === languageId) {
                return client.showHelpTopic(topic);
            }
        }

        this._outputChannel.warn(
            `[PositronHelpService] Can't show help for ${topic}: no runtime for language ${languageId} is active.`,
        );
        return false;
    }

    /** Package editors route help to their originating session. */
    async showSessionHelpTopic(sessionId: string, topic: string): Promise<boolean> {
        return this._helpClients.get(sessionId)?.showHelpTopic(topic) ?? false;
    }

    navigate(fromUrl: string, toUrl: string): void {
        this._search?.cancel();
        void this._navigateAsync(fromUrl, toUrl);
    }

    navigateBackward(): void {
        if (this._helpEntryIndex > 0) {
            this._search?.cancel();
            this._helpEntryIndex -= 1;
            this._onDidChangeCurrentHelpEntryEmitter.fire(this._helpEntries[this._helpEntryIndex]);
        }
    }

    navigateForward(): void {
        if (this._helpEntryIndex < this._helpEntries.length - 1) {
            this._search?.cancel();
            this._helpEntryIndex += 1;
            this._onDidChangeCurrentHelpEntryEmitter.fire(this._helpEntries[this._helpEntryIndex]);
        }
    }

    async find(): Promise<void> {
        if (!this._helpViewProvider) {
            await this._revealHelpView(false);
        }

        await this._helpViewProvider?.find();
    }

    showWelcomePage(): void {
        if (!this._welcomeUrl) {
            this._outputChannel.debug('[PositronHelpService] Welcome URL not yet available.');
            return;
        }

        this._search?.cancel();
        const helpEntry = new HelpEntry(this._welcomeUrl, this._welcomeUrl, '', '', '');
        helpEntry.setTitle('Welcome');
        this._addHelpEntry(helpEntry);
    }

    dispose(): void {
        for (const instance of this._instancesBySessionId.values()) {
            instance.dispose();
        }
        this._instancesBySessionId.clear();
        this._search?.cancel();
        this._clientChanged.dispose();
        this._listeners.splice(0).forEach((listener) => listener.dispose());
        this._helpClients.clear();
        this._proxyService.dispose();
        this._onDidChangeCurrentHelpEntryEmitter.dispose();
    }
    //#endregion

    setHelpViewProvider(provider: HelpViewProvider | undefined): void {
        this._helpViewProvider = provider;
        this._welcomeUrl = provider?.getWelcomeUrl();
    }

    registerHelpClient(session: RuntimeSession, client: HelpClientInstance): void {
        if (
            this.foregroundSessionId === session.sessionId &&
            this._helpClients.has(session.sessionId)
        ) {
            this._search?.cancel();
        }
        this._helpClients.set(session.sessionId, client);
        this._clientChanged.fire();
    }

    unregisterHelpClient(sessionId: string): void {
        if (!this._helpClients.delete(sessionId)) return;
        if (this.foregroundSessionId === sessionId) this._search?.cancel();
    }

    updateCurrentEntryTitle(title?: string): void {
        const entry = this.currentHelpEntry as HelpEntry | undefined;
        entry?.setTitle(title);
    }

    updateCurrentEntryScroll(scrollX: number, scrollY: number): void {
        const entry = this.currentHelpEntry as HelpEntry | undefined;
        entry?.setScroll(scrollX, scrollY);
    }

    setProxyServerStyles(styles: Record<string, string | number>): void {
        this._proxyService.setStyles(styles);
    }

    async resolveHelpEntrySource(entry: IHelpEntry): Promise<void> {
        if (entry.targetUrl === 'help://welcome') {
            return;
        }
        const targetUrl = new URL(entry.targetUrl);
        if (!isLocalhost(targetUrl.hostname)) {
            return;
        }
        await this._withProxy(targetUrl, (sourceUrl) => {
            const stored = this._helpEntries.find((candidate) => candidate === entry);
            if (stored) stored.sourceUrl = sourceUrl;
        });
    }

    /** Keep shared origins alive while any navigation is still acquiring its URL. */
    private async _withProxy(target: URL, publish: (url: string) => void): Promise<void> {
        const origin = target.origin;
        this._pendingOrigins.set(origin, (this._pendingOrigins.get(origin) ?? 0) + 1);
        try {
            const proxy = await this._proxyService.startProxyServer(origin);
            publish(this._proxyService.buildProxyUrl(target, proxy));
        } catch (error) {
            this._outputChannel.error(
                `[PositronHelpService] Failed to prepare help for ${origin}: ${getErrorMessage(error)}`,
            );
        } finally {
            const remaining = (this._pendingOrigins.get(origin) ?? 1) - 1;
            if (remaining) this._pendingOrigins.set(origin, remaining);
            else this._pendingOrigins.delete(origin);
            this._stopUnusedProxy(origin);
        }
    }

    async handleShowHelpEvent(
        session: RuntimeSession,
        showHelpEvent: ShowHelpEvent,
    ): Promise<void> {
        const client = this._helpClients.get(session.sessionId);
        const current = () =>
            this._helpClients.get(session.sessionId) === client &&
            (!showHelpEvent.search_id ||
                (this._search?.id === showHelpEvent.search_id &&
                    this.foregroundSessionId === session.sessionId));
        const finishSearch = (success: boolean) => {
            if (!showHelpEvent.search_id || !current()) return;
            if (success) this._search?.shown();
            else this._search?.cancel();
        };
        if (!current()) return;
        if (showHelpEvent.kind !== ShowHelpKind.Url) {
            finishSearch(false);
            this._outputChannel.error(
                `[PositronHelpService] Unsupported help event kind: ${showHelpEvent.kind}`,
            );
            return;
        }

        let targetUrl: URL;
        try {
            targetUrl = new URL(showHelpEvent.content);
        } catch (error) {
            finishSearch(false);
            this._outputChannel.error(
                `[PositronHelpService] Invalid help URL: ${showHelpEvent.content}`,
            );
            return;
        }

        this._outputChannel.info(`[PositronHelpService] Show help for: ${targetUrl.toString()}`);

        if (!isLocalhost(targetUrl.hostname)) {
            try {
                finishSearch(await vscode.env.openExternal(vscode.Uri.parse(targetUrl.toString())));
            } catch {
                finishSearch(false);
                vscode.window.showErrorMessage(`Unable to open '${targetUrl.toString()}'.`);
            }
            return;
        }

        let published = false;
        await this._withProxy(targetUrl, (sourceUrl) => {
            if (!current()) return;
            this._addHelpEntry(
                new HelpEntry(
                    sourceUrl,
                    targetUrl.toString(),
                    session.runtimeMetadata.languageId,
                    session.sessionId,
                    session.runtimeMetadata.languageName,
                ),
            );
            published = true;
            finishSearch(true);
        });
        if (!published) {
            if (current()) {
                finishSearch(false);
                void vscode.window.showErrorMessage(
                    vscode.l10n.t('The help service is unavailable.'),
                );
            }
            return;
        }
        // Keep the requested topic even if opening the view is delayed or fails.
        await this._revealHelpView(!showHelpEvent.focus);
        if (showHelpEvent.focus && this.currentHelpEntry?.targetUrl === targetUrl.toString()) {
            await this._helpViewProvider?.focus?.();
        }
    }

    deleteHelpEntriesForSession(sessionId: string): void {
        const toDelete = this._helpEntries.filter((entry) => entry.sessionId === sessionId);
        if (!toDelete.length) {
            return;
        }

        const current = this.currentHelpEntry as HelpEntry | undefined;
        this._helpEntries.splice(
            0,
            this._helpEntries.length,
            ...this._helpEntries.filter((e) => e.sessionId !== sessionId),
        );

        if (current) {
            if (current.sessionId === sessionId) {
                this._helpEntryIndex = this._helpEntries.length
                    ? Math.min(this._helpEntryIndex, this._helpEntries.length - 1)
                    : -1;
            } else {
                this._helpEntryIndex = this._helpEntries.indexOf(current);
            }
            this._onDidChangeCurrentHelpEntryEmitter.fire(this.currentHelpEntry);
        } else {
            this._helpEntryIndex = this._helpEntries.length ? this._helpEntries.length - 1 : -1;
            this._onDidChangeCurrentHelpEntryEmitter.fire(this.currentHelpEntry);
        }

        this._disposeEntries(toDelete);
    }

    private _disposeEntries(entries: HelpEntry[]): void {
        const origins = new Set(entries.map((entry) => new URL(entry.targetUrl).origin));
        entries.forEach((entry) => entry.dispose());
        for (const origin of origins) this._stopUnusedProxy(origin);
    }

    private _stopUnusedProxy(origin: string): void {
        if (
            !this._pendingOrigins.has(origin) &&
            !this._helpEntries.some((entry) => new URL(entry.targetUrl).origin === origin)
        ) {
            this._proxyService.stopProxyServer(origin);
        }
    }

    private _ensureInstance(session: RuntimeSession): void {
        const previous = this._instancesBySessionId.get(session.sessionId);
        if (previous?.session === session) return;
        previous?.dispose();
        const instance = new PositronHelpInstance(session, this, this._outputChannel);
        this._instancesBySessionId.set(session.sessionId, instance);
    }

    private _disposeInstance(sessionId: string): void {
        const instance = this._instancesBySessionId.get(sessionId);
        if (instance) {
            instance.dispose();
            this._instancesBySessionId.delete(sessionId);
        }
    }

    private async _navigateAsync(fromUrl: string, toUrl: string): Promise<void> {
        const current = this.currentHelpEntry as HelpEntry | undefined;
        if (!current || current.sourceUrl !== fromUrl) {
            return;
        }

        let currentTarget: URL;
        let source: URL;
        let to: URL;
        try {
            currentTarget = new URL(current.targetUrl);
            source = new URL(current.sourceUrl);
            to = new URL(toUrl, source);
        } catch (error) {
            this._outputChannel.warn(`[PositronHelpService] Invalid help navigation URL: ${toUrl}`);
            return;
        }

        let targetUrl: URL;
        if (to.origin === source.origin) {
            targetUrl = new URL(to);
            targetUrl.protocol = currentTarget.protocol;
            targetUrl.hostname = currentTarget.hostname;
            targetUrl.port = currentTarget.port;
            const basePath = source.pathname.endsWith(currentTarget.pathname)
                ? source.pathname.slice(0, source.pathname.length - currentTarget.pathname.length)
                : '';
            if (basePath && targetUrl.pathname.startsWith(`${basePath}/`)) {
                targetUrl.pathname = targetUrl.pathname.slice(basePath.length);
            }
        } else {
            targetUrl = to;
        }

        const isPdf = targetUrl.pathname.toLowerCase().endsWith('.pdf');
        if (!isLocalhost(targetUrl.hostname) || isPdf) {
            try {
                await vscode.env.openExternal(vscode.Uri.parse(targetUrl.toString()));
            } catch {
                vscode.window.showErrorMessage(`Unable to open '${targetUrl.toString()}'.`);
            }
            return;
        }

        await this._withProxy(targetUrl, (sourceUrl) => {
            if (current !== this.currentHelpEntry) return;
            this._addHelpEntry(
                new HelpEntry(
                    sourceUrl,
                    targetUrl.toString(),
                    current.languageId,
                    current.sessionId,
                    current.languageName,
                ),
            );
        });
        if (current === this.currentHelpEntry && current.targetUrl !== targetUrl.toString()) {
            void vscode.window.showErrorMessage(vscode.l10n.t('The help service is unavailable.'));
        }
    }

    private _addHelpEntry(helpEntry: HelpEntry): void {
        const current = this._helpEntries[this._helpEntryIndex];
        if (
            current?.targetUrl === helpEntry.targetUrl &&
            current.sessionId === helpEntry.sessionId
        ) {
            current.sourceUrl = helpEntry.sourceUrl;
            helpEntry.dispose();
            // History deduplication must not suppress restoring the visible state.
            this._onDidChangeCurrentHelpEntryEmitter.fire(current);
            return;
        }

        const deletedHelpEntries = [
            ...this._helpEntries.splice(this._helpEntryIndex + 1, Infinity, helpEntry),
            ...this._helpEntries.splice(0, Math.max(0, this._helpEntries.length - 10)),
        ];

        this._disposeEntries(deletedHelpEntries);

        this._helpEntryIndex = this._helpEntries.length - 1;
        this._onDidChangeCurrentHelpEntryEmitter.fire(this.currentHelpEntry);
    }

    private async _revealHelpView(preserveFocus: boolean): Promise<void> {
        if (this._helpViewProvider) {
            await this._helpViewProvider.reveal(preserveFocus);
            return;
        }

        const editorToRestore = preserveFocus ? vscode.window.activeTextEditor : undefined;
        const restoreFocus = async (): Promise<void> => {
            if (!editorToRestore) {
                return;
            }
            await vscode.window.showTextDocument(editorToRestore.document, {
                viewColumn: editorToRestore.viewColumn,
                preserveFocus: false,
            });
        };

        try {
            await vscode.commands.executeCommand('workbench.views.action.showView', ViewIds.help);
        } finally {
            await restoreFocus();
        }
    }
}
