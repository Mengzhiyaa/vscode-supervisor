import { getErrorMessage } from '../../shared/errors';
import * as vscode from 'vscode';
import { LanguageRuntimeSessionMode, type IDataConnectionDriver } from '../../api';
import { RuntimeClientState, RuntimeClientType } from '../../internal/runtimeTypes';
import type { RuntimeClientInstance } from '../../runtime/RuntimeClientInstance';
import type { RuntimeClientManager } from '../../runtime/runtimeClientManager';
import type { RuntimeSession } from '../../runtime/session';
import type { RuntimeSessionService } from '../../runtime/runtimeSession';
import {
    type ConnectionFieldSchema,
    type ConnectionMetadata,
    type ConnectionObjectSchema,
    ConnectionsBackendRequest,
    PositronConnectionsComm,
} from '../../runtime/comms/positronConnectionsComm';
import {
    createSurfaceModelId,
    SurfaceLifecycleService,
    SurfaceModelKind,
    SurfaceSourceKind,
} from '../surfaces/surfaceLifecycleService';
import {
    DataConnection,
    DataConnectionNode,
    DataConnectionProfile,
    DataConnectionProfileStore,
    DataConnectionsDriverManager,
    DataConnectionDriver,
    getSecretParameterIds,
} from './dataConnections';

export interface ConnectionPathEntry extends ConnectionObjectSchema {
    readonly dtype?: string;
    readonly dataConnectionNode?: DataConnectionNode;
}

export interface PositronConnectionNode extends ConnectionPathEntry {
    readonly id: string;
    readonly path: readonly ConnectionPathEntry[];
    readonly containsData: boolean;
}

export interface IConnectionInstance extends vscode.Disposable {
    readonly sessionId: string;
    readonly clientId: string;
    readonly id: string;
    readonly metadata: ConnectionMetadata;
    readonly active: boolean;
    readonly onDidChange: vscode.Event<void>;
    readonly onDidFocus: vscode.Event<Record<string, never>>;
    getChildren(path?: readonly ConnectionPathEntry[]): Promise<readonly PositronConnectionNode[]>;
    preview(path: readonly ConnectionPathEntry[]): Promise<void>;
    refresh(): void;
    disconnect(): void;
}

export class PositronConnectionInstance implements IConnectionInstance {
    private readonly _disposables: vscode.Disposable[] = [];
    private readonly _children = new Map<string, readonly PositronConnectionNode[]>();
    private readonly _onDidChange = new vscode.EventEmitter<void>();
    private _active = true;

    readonly onDidChange = this._onDidChange.event;

    constructor(
        readonly sessionId: string,
        readonly clientId: string,
        readonly metadata: ConnectionMetadata,
        private readonly _comm: PositronConnectionsComm,
        private readonly _client: RuntimeClientInstance,
    ) {
        this._disposables.push(
            this._onDidChange,
            this._comm.onDidUpdate(() => this.refresh()),
            this._comm.onDidClose(() => {
                this._active = false;
                this._children.clear();
                this._onDidChange.fire();
            }),
            this._client.onDidChangeClientState((state) => {
                if (state === RuntimeClientState.Closed) {
                    this._active = false;
                    this._onDidChange.fire();
                }
            }),
        );
    }

    get id(): string {
        return `${this.sessionId}:${this.clientId}`;
    }

    get active(): boolean {
        return this._active;
    }

    get onDidFocus(): vscode.Event<Record<string, never>> {
        return this._comm.onDidFocus;
    }

    async getChildren(
        path: readonly ConnectionPathEntry[] = [],
    ): Promise<readonly PositronConnectionNode[]> {
        const key = JSON.stringify(path.map((entry) => [entry.name, entry.kind]));
        const cached = this._children.get(key);
        if (cached) {
            return cached;
        }

        let children: readonly ConnectionPathEntry[];
        if (path.length > 0 && (await this._comm.containsData(path))) {
            children = (await this._comm.listFields(path)).map((field: ConnectionFieldSchema) => ({
                name: field.name,
                kind: 'field',
                dtype: field.dtype,
                has_children: false,
            }));
        } else {
            children = await this._comm.listObjects(path);
        }

        const nodes = await Promise.all(
            children.map(async (child) => {
                const childPath = [...path, child];
                let containsData = false;
                if (child.kind !== 'field') {
                    try {
                        containsData = await this._comm.containsData(childPath);
                    } catch {
                        // A failed capability check must not hide the object tree.
                    }
                }
                return {
                    ...child,
                    id: childPath.map((entry) => `${entry.kind}:${entry.name}`).join('/'),
                    path: childPath,
                    containsData,
                };
            }),
        );
        this._children.set(key, nodes);
        return nodes;
    }

    async preview(path: readonly ConnectionPathEntry[]): Promise<void> {
        await this._comm.previewObject(path);
    }

    refresh(): void {
        this._children.clear();
        this._onDidChange.fire();
    }

    disconnect(): void {
        this._client.dispose();
    }

    dispose(): void {
        this._comm.dispose();
        this._disposables.forEach((disposable) => disposable.dispose());
    }
}

class ProfileConnectionInstance implements IConnectionInstance {
    private readonly _onDidChange = new vscode.EventEmitter<void>();
    private readonly _onDidFocus = new vscode.EventEmitter<Record<string, never>>();
    private _active = true;
    private _disposed = false;
    private _disconnectPromise: Promise<void> | undefined;
    private _disposePromise: Promise<void> | undefined;

    readonly sessionId = 'profile';
    readonly clientId: string;
    metadata: ConnectionMetadata;
    readonly onDidChange = this._onDidChange.event;
    readonly onDidFocus = this._onDidFocus.event;

    constructor(
        public profile: DataConnectionProfile,
        readonly driver: DataConnectionDriver,
        private readonly _handle: DataConnection,
        private readonly _outputChannel: vscode.LogOutputChannel,
    ) {
        this.clientId = profile.id;
        this.metadata = {
            name: profile.connectionName,
            language_id: driver.supportedLanguageIds[0] ?? 'unknown',
            type: driver.name,
            host:
                typeof profile.parameterValues.host === 'string'
                    ? profile.parameterValues.host
                    : undefined,
        };
    }

    get id(): string {
        return `${this.sessionId}:${this.clientId}`;
    }
    get active(): boolean {
        return this._active;
    }

    updateProfile(profile: DataConnectionProfile): void {
        this.profile = profile;
        this.metadata = { ...this.metadata, name: profile.connectionName };
        this._onDidChange.fire();
    }

    async getChildren(
        path: readonly ConnectionPathEntry[] = [],
    ): Promise<readonly PositronConnectionNode[]> {
        const parent = path.at(-1);
        const children =
            parent?.dataConnectionNode === undefined
                ? await this._handle.getChildren()
                : ((await parent.dataConnectionNode.getChildren?.()) ?? []);
        return children.map((child) => {
            const entry: ConnectionPathEntry = {
                name: child.name,
                kind: child.kind,
                dtype: child.dataType,
                has_children: !!child.getChildren,
                dataConnectionNode: child,
            };
            const childPath = [...path, entry];
            return {
                ...entry,
                id: childPath.map((item) => `${item.kind}:${item.name}`).join('/'),
                path: childPath,
                containsData: !!child.preview,
            };
        });
    }

    async preview(path: readonly ConnectionPathEntry[]): Promise<void> {
        const node = path.at(-1)?.dataConnectionNode;
        if (!node?.preview) {
            throw new Error('The selected connection node cannot be previewed.');
        }
        await node.preview();
    }

    refresh(): void {
        this._onDidChange.fire();
    }

    disconnect(): void {
        void this._disconnect().catch((error) => {
            this._outputChannel.error(
                `[Connections] Failed to disconnect ${this.id}: ${getErrorMessage(error)}`,
            );
        });
    }

    private _disconnect(): Promise<void> {
        if (!this._disconnectPromise) {
            this._disconnectPromise = Promise.resolve()
                .then(() => this._handle.disconnect())
                .then(() => {
                    this._active = false;
                    if (!this._disposed) {
                        this._onDidChange.fire();
                    }
                })
                .catch((error) => {
                    this._disconnectPromise = undefined;
                    throw error;
                });
        }
        return this._disconnectPromise;
    }

    dispose(): Promise<void> {
        if (!this._disposePromise) {
            this._disposed = true;
            this._active = false;
            this._disposePromise = this._disconnect().finally(() => {
                try {
                    const disposable = this._handle as DataConnection & Partial<vscode.Disposable>;
                    disposable.dispose?.();
                } finally {
                    this._onDidChange.dispose();
                    this._onDidFocus.dispose();
                }
            });
        }
        return this._disposePromise;
    }
}

class StoredProfileConnectionInstance implements IConnectionInstance {
    private readonly _onDidChange = new vscode.EventEmitter<void>();
    private readonly _onDidFocus = new vscode.EventEmitter<Record<string, never>>();
    readonly sessionId = 'profile';
    readonly clientId: string;
    readonly active = false;
    readonly onDidChange = this._onDidChange.event;
    readonly onDidFocus = this._onDidFocus.event;
    readonly metadata: ConnectionMetadata;

    constructor(readonly profile: DataConnectionProfile) {
        this.clientId = profile.id;
        this.metadata = {
            name: profile.connectionName,
            language_id: 'unknown',
            type: profile.driverId,
            host:
                typeof profile.parameterValues.host === 'string'
                    ? profile.parameterValues.host
                    : undefined,
        };
    }

    get id(): string {
        return `profile:${this.clientId}`;
    }
    async getChildren(): Promise<readonly PositronConnectionNode[]> {
        return [];
    }
    async preview(): Promise<void> {
        throw new Error('Connect this profile before previewing data.');
    }
    refresh(): void {
        this._onDidChange.fire();
    }
    disconnect(): void {}
    dispose(): void {
        this._onDidChange.dispose();
        this._onDidFocus.dispose();
    }
}

export class PositronConnectionsService implements vscode.Disposable {
    private readonly _dataConnectionsEnabled = vscode.workspace
        .getConfiguration()
        .get<boolean>('dataConnections.enabled', true);
    private readonly _instances = new Map<string, IConnectionInstance>();
    private readonly _sessionDisposables = new Map<string, vscode.Disposable[]>();
    private readonly _attachedManagers = new WeakSet<RuntimeClientManager>();
    private readonly _pendingClients = new Set<string>();
    private readonly _disposables: vscode.Disposable[] = [];
    private readonly _onDidChangeConnections = new vscode.EventEmitter<
        readonly IConnectionInstance[]
    >();
    private readonly _onDidFocusConnection = new vscode.EventEmitter<IConnectionInstance>();
    private readonly _pendingProfiles = new Map<string, Promise<IConnectionInstance>>();
    readonly driverManager = new DataConnectionsDriverManager();
    readonly profileStore: DataConnectionProfileStore;
    private _initialized = false;
    private _disposed = false;

    readonly onDidChangeConnections = this._onDidChangeConnections.event;
    readonly onDidFocusConnection = this._onDidFocusConnection.event;

    constructor(
        private readonly _sessionManager: RuntimeSessionService,
        private readonly _lifecycle: SurfaceLifecycleService,
        private readonly _outputChannel: vscode.LogOutputChannel,
        profileState: vscode.Memento,
        secretStorage: vscode.SecretStorage,
        workspaceState?: vscode.Memento,
    ) {
        this.profileStore = new DataConnectionProfileStore(
            profileState,
            secretStorage,
            workspaceState,
        );
        this._disposables.push(
            this._onDidChangeConnections,
            this._onDidFocusConnection,
            this.driverManager,
            this.profileStore,
            this.driverManager.onDidChangeDrivers(() => this._loadProfiles()),
            this.profileStore.onDidChangeProfiles(() =>
                this._onDidChangeConnections.fire(this.connections),
            ),
        );
    }

    get connections(): readonly IConnectionInstance[] {
        return [...this._instances.values()].filter(
            (instance) =>
                this._dataConnectionsEnabled || instance instanceof PositronConnectionInstance,
        );
    }

    initialize(): void {
        if (this._initialized) {
            return;
        }
        this._initialized = true;
        if (this._dataConnectionsEnabled) {
            for (const profile of this.profileStore.getProfiles()) {
                this._registerProfileDescriptor(profile);
            }
        }
        this._loadProfiles();
        this._sessionManager.sessions.forEach((session) => this._attachSession(session));
        this._disposables.push(
            this._sessionManager.onDidCreateSession((session) => this._attachSession(session)),
            this._sessionManager.onDidDeleteRuntimeSession((sessionId) =>
                this._detachSession(sessionId),
            ),
        );
    }

    getConnection(id: string): IConnectionInstance | undefined {
        return this._instances.get(id);
    }

    registerDriver(driver: DataConnectionDriver | IDataConnectionDriver): vscode.Disposable {
        return this.driverManager.registerDriver(driver);
    }

    async addUpdateProfile(
        profile: DataConnectionProfile,
        connect = true,
    ): Promise<DataConnectionProfile> {
        const driver = this.driverManager.getDriver(profile.driverId);
        if (!driver) {
            throw new Error(`Data connection driver '${profile.driverId}' is not registered.`);
        }
        const previous = this.profileStore.getProfile(profile.id);
        const secretIds = new Set([
            ...this.profileStore.getSecretParameterIds(profile.id),
            ...getSecretParameterIds(driver, profile.mechanismId),
        ]);
        // Compare before saving: secret storage has already replaced the old
        // value afterwards. Re-entering a secret also retires the old channel.
        const parametersChanged =
            previous !== undefined &&
            (previous.driverId !== profile.driverId ||
                previous.mechanismId !== profile.mechanismId ||
                [...secretIds].some(
                    (id) =>
                        profile.parameterValues[id] !== undefined &&
                        profile.parameterValues[id] !== '',
                ) ||
                [
                    ...new Set([
                        ...Object.keys(previous.parameterValues),
                        ...Object.keys(profile.parameterValues),
                    ]),
                ].some(
                    (id) =>
                        !secretIds.has(id) &&
                        previous.parameterValues[id] !== profile.parameterValues[id],
                ));
        if (parametersChanged) {
            this._pendingProfiles.delete(profile.id);
        }
        const stored = await this.profileStore.addUpdateProfile(
            profile,
            getSecretParameterIds(driver, profile.mechanismId),
        );
        if (parametersChanged) {
            const old = this._instances.get(`profile:${profile.id}`);
            this._instances.delete(`profile:${profile.id}`);
            await this._disposeConnection(old);
        }
        this._registerProfileDescriptor(stored);
        this._onDidChangeConnections.fire(this.connections);
        if (connect) {
            await this.connectProfile(stored.id);
        }
        return stored;
    }

    connectProfile(profileId: string): Promise<IConnectionInstance> {
        if (this._disposed) {
            return Promise.reject(new Error('Connections service is disposed.'));
        }
        const pending = this._pendingProfiles.get(profileId);
        if (pending) {
            return pending;
        }
        const instanceId = `profile:${profileId}`;
        const existing = this._instances.get(instanceId);
        if (existing?.active) {
            return Promise.resolve(existing);
        }
        // Register before the first await, including SecretStorage reads.
        const pendingConnection: Promise<IConnectionInstance> = Promise.resolve()
            .then(() =>
                this._connectProfile(
                    profileId,
                    () =>
                        !this._disposed &&
                        this._pendingProfiles.get(profileId) === pendingConnection,
                ),
            )
            .finally(() => {
                if (this._pendingProfiles.get(profileId) === pendingConnection) {
                    this._pendingProfiles.delete(profileId);
                }
            });
        this._pendingProfiles.set(profileId, pendingConnection);
        return pendingConnection;
    }

    private async _connectProfile(
        profileId: string,
        isCurrent: () => boolean,
    ): Promise<IConnectionInstance> {
        const modelId = createSurfaceModelId(SurfaceModelKind.Connection, 'profile', profileId);
        const assertCurrent = () => {
            if (!isCurrent() || !this.profileStore.getProfile(profileId)) {
                throw new Error(`Data connection profile '${profileId}' connection was cancelled.`);
            }
        };
        let instance: ProfileConnectionInstance | undefined;
        let published = false;
        try {
            assertCurrent();
            const profile = await this.profileStore.getProfileWithSecrets(profileId);
            assertCurrent();
            if (!profile) {
                throw new Error(`Data connection profile '${profileId}' was not found.`);
            }
            const driver = this.driverManager.getDriver(profile.driverId);
            if (!driver) {
                throw new Error(`Data connection driver '${profile.driverId}' is not registered.`);
            }
            this._lifecycle.setRestoreState(modelId, 'backend', 'pending');
            const handle = await driver.connect(profile.mechanismId, profile.parameterValues);
            instance = new ProfileConnectionInstance(profile, driver, handle, this._outputChannel);
            assertCurrent();
            // Only update the stored timestamp; never save a stale profile or secrets.
            await this.profileStore.markProfileUsed(profileId, Date.now());
            assertCurrent();
            await this._disposeConnection(this._instances.get(instance.id));
            assertCurrent();
            this._instances.set(instance.id, instance);
            published = true;
            const connectedInstance = instance;
            this._disposables.push(
                instance.onDidChange(() => {
                    this._updateModel(connectedInstance);
                    this._onDidChangeConnections.fire(this.connections);
                }),
            );
            this._updateModel(instance);
            this._lifecycle.setRestoreState(modelId, 'backend', 'ready');
            this._onDidChangeConnections.fire(this.connections);
            return instance;
        } catch (error) {
            if (!published) {
                await this._disposeConnection(instance);
            }
            if (isCurrent() && this.profileStore.getProfile(profileId)) {
                this._lifecycle.setRestoreState(modelId, 'backend', 'failed', error);
            }
            throw error;
        }
    }

    async removeProfile(profileId: string): Promise<boolean> {
        this._pendingProfiles.delete(profileId);
        const instance = this._instances.get(`profile:${profileId}`);
        this._instances.delete(`profile:${profileId}`);
        this._lifecycle.disposeModel(
            createSurfaceModelId(SurfaceModelKind.Connection, 'profile', profileId),
            'profile-removed',
        );
        // Remove the descriptor immediately, even if disconnect takes time.
        const [removed] = await Promise.all([
            this.profileStore.removeProfile(profileId),
            this._disposeConnection(instance),
        ]);
        return removed;
    }

    private async _disposeConnection(instance: IConnectionInstance | undefined): Promise<void> {
        try {
            await instance?.dispose();
        } catch (error) {
            this._outputChannel.warn(
                `[Connections] Failed to dispose ${instance?.id}: ${getErrorMessage(error)}`,
            );
        }
    }

    private _attachSession(session: RuntimeSession): void {
        if (this._sessionDisposables.has(session.sessionId)) {
            return;
        }
        const disposables: vscode.Disposable[] = [];
        this._sessionDisposables.set(session.sessionId, disposables);
        const attachManager = (manager: RuntimeClientManager) => {
            if (this._attachedManagers.has(manager)) {
                return;
            }
            this._attachedManagers.add(manager);
            if (
                this._dataConnectionsEnabled &&
                session.sessionMetadata.sessionMode !== LanguageRuntimeSessionMode.Notebook
            ) {
                disposables.push(
                    manager.watchClient(RuntimeClientType.Connection, (client) => client.dispose()),
                );
                return;
            }
            disposables.push(
                manager.registerClientHandler({
                    clientType: RuntimeClientType.Connection,
                    callback: (client, params) => {
                        void this._registerConnection(
                            session,
                            client,
                            params as Record<string, unknown>,
                        );
                        return true;
                    },
                }),
            );
            for (const client of manager.clientInstances) {
                if (client.getClientType() === RuntimeClientType.Connection) {
                    void this._registerConnection(session, client, client.message.data);
                }
            }
        };
        if (session.clientManager) {
            attachManager(session.clientManager);
        }
        disposables.push(session.onDidCreateClientManager(attachManager));
    }

    private async _registerConnection(
        session: RuntimeSession,
        client: RuntimeClientInstance,
        params: Record<string, unknown>,
    ): Promise<void> {
        const id = `${session.sessionId}:${client.getClientId()}`;
        if (this._instances.has(id) || this._pendingClients.has(id)) {
            return;
        }
        this._pendingClients.add(id);
        const comm = new PositronConnectionsComm(client, {
            [ConnectionsBackendRequest.ListObjects]: { timeout: undefined },
            [ConnectionsBackendRequest.PreviewObject]: { timeout: undefined },
        });
        try {
            const metadata = isConnectionMetadata(params) ? params : await comm.getMetadata();
            const instance = new PositronConnectionInstance(
                session.sessionId,
                client.getClientId(),
                metadata,
                comm,
                client,
            );
            this._instances.set(id, instance);
            this._disposables.push(
                instance.onDidChange(() => {
                    this._updateModel(instance);
                    this._onDidChangeConnections.fire(this.connections);
                }),
                instance.onDidFocus(() => this._onDidFocusConnection.fire(instance)),
            );
            this._updateModel(instance);
            this._onDidChangeConnections.fire(this.connections);
        } catch (error) {
            comm.dispose();
            this._outputChannel.error(
                `[Connections] Failed to register ${id}: ${getErrorMessage(error)}`,
            );
        } finally {
            this._pendingClients.delete(id);
        }
    }

    private _registerProfileDescriptor(profile: DataConnectionProfile): void {
        this._lifecycle.upsertModel({
            id: createSurfaceModelId(SurfaceModelKind.Connection, 'profile', profile.id),
            kind: SurfaceModelKind.Connection,
            resourceId: `profile:${profile.id}`,
            title: profile.connectionName,
            source: { kind: SurfaceSourceKind.Extension, id: profile.driverId },
            retention: 'persistent',
            backendState: 'ready',
            payload: {
                profileId: profile.id,
                driverId: profile.driverId,
                mechanismId: profile.mechanismId,
                active: false,
            },
        });
        const instanceId = `profile:${profile.id}`;
        const existing = this._instances.get(instanceId);
        if (existing?.active && existing instanceof ProfileConnectionInstance) {
            existing.updateProfile(profile);
        } else if (!existing?.active) {
            void this._disposeConnection(this._instances.get(instanceId));
            this._instances.set(instanceId, new StoredProfileConnectionInstance(profile));
        }
    }

    private _loadProfiles(): void {
        if (!this._dataConnectionsEnabled) {
            return;
        }
        for (const profile of this.profileStore.getProfiles()) {
            this._registerProfileDescriptor(profile);
        }
    }

    private _updateModel(instance: IConnectionInstance): void {
        const profileBacked = instance.sessionId === 'profile';
        this._lifecycle.upsertModel({
            id: createSurfaceModelId(
                SurfaceModelKind.Connection,
                instance.sessionId,
                instance.clientId,
            ),
            kind: SurfaceModelKind.Connection,
            resourceId: instance.id,
            title: instance.metadata.name,
            source: {
                kind: SurfaceSourceKind.Runtime,
                id: instance.clientId,
                sessionId: instance.sessionId,
            },
            retention: profileBacked ? 'persistent' : 'retain-on-detach',
            backendState: instance.active ? 'ready' : 'pending',
            payload: {
                active: instance.active,
                host: instance.metadata.host,
                connectionType: instance.metadata.type,
                languageId: instance.metadata.language_id,
            },
        });
    }

    private _detachSession(sessionId: string): void {
        this._sessionDisposables.get(sessionId)?.forEach((disposable) => disposable.dispose());
        this._sessionDisposables.delete(sessionId);
        for (const [id, instance] of [...this._instances]) {
            if (instance.sessionId === sessionId) {
                instance.dispose();
                this._instances.delete(id);
            }
        }
        this._onDidChangeConnections.fire(this.connections);
    }

    dispose(): void {
        if (this._disposed) {
            return;
        }
        this._disposed = true;
        this._pendingProfiles.clear();
        this._sessionDisposables.forEach((disposables) =>
            disposables.forEach((disposable) => disposable.dispose()),
        );
        this._sessionDisposables.clear();
        this._instances.forEach((instance) => {
            void this._disposeConnection(instance);
        });
        this._instances.clear();
        this._disposables.forEach((disposable) => disposable.dispose());
    }
}

function isConnectionMetadata(
    value: Record<string, unknown>,
): value is Record<string, unknown> & ConnectionMetadata {
    return typeof value.name === 'string' && typeof value.language_id === 'string';
}
