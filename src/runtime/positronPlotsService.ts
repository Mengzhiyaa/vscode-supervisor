/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2024-2025 Posit Software, PBC. All rights reserved.
 *  Licensed under the Elastic License 2.0. See LICENSE.txt for license information.
 *--------------------------------------------------------------------------------------------*/

import { getErrorMessage, formatErrorForLogging } from '../shared/errors';
import * as vscode from 'vscode';
import { LanguageRuntimeClientType, LanguageRuntimeSessionMode } from '../api';
import { PlotExportService } from './plotExportService';
import { offerPlotImageExport } from './plotImageExport';
import { CoreCommandIds } from '../coreCommandIds';
import type { IPlotSize, IPositronPlotSizingPolicy } from './sizingPolicy';
import { PlotSizingPolicyAuto } from './sizingPolicyAuto';
import { PlotSizingPolicyIntrinsic } from './sizingPolicyIntrinsic';
import { PlotSizingPolicyCustom } from './sizingPolicyCustom';
import { PlotSizingPolicyFill } from './sizingPolicyFill';
import { PlotSizingPolicySquare } from './sizingPolicySquare';
import { PlotSizingPolicyLandscape } from './sizingPolicyLandscape';
import { PlotSizingPolicyPortrait } from './sizingPolicyPortrait';
import {
    createPlotClient,
    PlotClientInstance,
    PlotMetadata as PlotClientMetadata,
    ZoomLevel,
} from './PlotClientInstance';
import { PositronPlotCommProxy } from './comms/positronPlotCommProxy';
import { PositronPlotRenderQueue, type IRuntimeSession } from './positronPlotRenderQueue';
import { StaticPlotClient } from './staticPlotClient';
import { HtmlPlotClient, IShowHtmlUriEvent } from './htmlPlotClient';
import { RuntimeClientInstance } from './RuntimeClientInstance';
import {
    RuntimeOutputKind,
    type LanguageRuntimeOutputWithKind,
    type LanguageRuntimeResultWithKind,
    type LanguageRuntimeUpdateOutputWithKind,
} from './runtimeOutputKind';
import { RuntimeSession } from './session';
import { RuntimeSessionService } from './runtimeSession';
import {
    type LanguageRuntimeMessageCommOpen,
    RuntimeClientType,
    RuntimeState,
} from '../internal/runtimeTypes';
import { parseDarkFilter, parseHistoryPolicy, parseHistoryPosition } from '../shared/plots';
import {
    type IPositronPlotsService,
    type IPositronPlotClient,
    type PlotRenderSettings,
    PlotRenderFormat,
    HistoryPolicy,
    HistoryPosition,
    DarkFilter,
    PlotsDisplayLocation,
} from './positronPlots';
import { PlotsConfiguration, readPlotsDarkFilter } from './plotsConfiguration';

/** The maximum number of recent executions to store. */
const MaxRecentExecutions = 10;

/** The maximum number of plots with an active webview. */
const MaxActiveWebviewPlots = 5;

const PlotMetadataStorageKeyPrefix = 'vscode-supervisor.plot.metadata.';
const CachedPlotThumbnailDescriptorsStorageKey =
    'vscode-supervisor.plots.cachedPlotThumbnailDescriptors';
const SelectedSizingPolicyStorageKey = 'vscode-supervisor.plots.selectedSizingPolicy';
const CustomPlotSizeStorageKey = 'vscode-supervisor.plots.customPlotSize';
const SelectedHistoryPolicyStorageKey = 'vscode-supervisor.plots.selectedHistoryPolicy';
const SelectedHistoryPositionStorageKey = 'vscode-supervisor.plots.selectedHistoryPosition';
const PreferredEditorTargetStorageKey = 'positronPlots.defaultOpenTarget';
const LegacyPreferredEditorTargetStorageKey = 'vscode-supervisor.plots.preferredEditorTarget';
const PlotStorageLocationView = 'view';
const PlotStorageLocationEditor = 'editor';
const LegacyPersistedPlotCodeChars = 2048;

type PreferredEditorTarget = 'activeGroup' | 'sideGroup' | 'newWindow';

/** Single Memento key for all plot metadata (batch write). */
const AllPlotMetadataStorageKey = 'vscode-supervisor.plots.allMetadata';

interface ICachedPlotThumbnailDescriptor {
    readonly plotClientId: string;
    readonly thumbnailURI: string;
}

export function resolveInitialPlotSizingPolicy(
    metadata: Pick<PlotClientMetadata, 'language' | 'sizing_policy'>,
    sizingPolicies: readonly IPositronPlotSizingPolicy[],
    defaultSizingPolicy: IPositronPlotSizingPolicy,
): IPositronPlotSizingPolicy {
    if (metadata.sizing_policy?.id === 'custom' && metadata.sizing_policy.size) {
        return new PlotSizingPolicyCustom(metadata.sizing_policy.size);
    }
    const languageDefault =
        metadata.language?.toLowerCase() === 'python' &&
        defaultSizingPolicy.id === PlotSizingPolicyAuto.ID
            ? (sizingPolicies.find((policy) => policy.id === PlotSizingPolicyIntrinsic.ID) ??
              defaultSizingPolicy)
            : defaultSizingPolicy;
    return (
        sizingPolicies.find((policy) => policy.id === metadata.sizing_policy?.id) ?? languageDefault
    );
}

/**
 * PositronPlotsService class.
 * Matches Positron's PositronPlotsService class.
 */
export class PositronPlotsService implements IPositronPlotsService, vscode.Disposable {
    /**
     * Cached plot thumbnail descriptors.
     */
    private readonly _cachedPlotThumbnailDescriptors = new Map<
        string,
        ICachedPlotThumbnailDescriptor
    >();

    /**
     * The list of all plot instances.
     */
    private readonly _plots: IPositronPlotClient[] = [];

    /**
     * The currently selected plot ID.
     */
    private _selectedPlotId: string | undefined;

    /**
     * The list of available sizing policies.
     */
    private readonly _sizingPolicies: IPositronPlotSizingPolicy[];

    /**
     * The currently selected sizing policy.
     */
    private _selectedSizingPolicy: IPositronPlotSizingPolicy;

    /**
     * Custom sizing policy (if set).
     */
    private _customSizingPolicy: PlotSizingPolicyCustom | undefined;

    /**
     * The current history policy.
     */
    private _historyPolicy: HistoryPolicy = HistoryPolicy.Automatic;

    /**
     * The current dark filter mode.
     */
    private _darkFilterMode: DarkFilter = DarkFilter.Auto;

    /**
     * The current history position policy.
     */
    private _historyPosition: HistoryPosition = HistoryPosition.Auto;

    /**
     * The current display location.
     */
    private _displayLocation: PlotsDisplayLocation = PlotsDisplayLocation.MainWindow;

    /**
     * Preferred target for opening plots in an editor.
     */
    private _preferredEditorTarget: PreferredEditorTarget = 'activeGroup';

    /**
     * The current render settings.
     */
    private _renderSettings: PlotRenderSettings = {
        size: { width: 800, height: 600 },
        pixel_ratio: 1,
        format: PlotRenderFormat.Png,
    };

    /**
     * Map of editor plot instances keyed by ID.
     */
    private readonly _editorPlotClients = new Map<string, IPositronPlotClient>();

    /**
     * Map of plot client instances keyed by ID.
     */
    private readonly _plotClients = new Map<string, PlotClientInstance>();

    /**
     * Map of plot client instances keyed by comm ID.
     * Matches Positron's _plotClientsByComm.
     */
    private readonly _plotClientsByComm = new Map<string, PlotClientInstance[]>();

    /**
     * Map of plot comm proxies keyed by comm ID.
     */
    private readonly _plotCommProxies = new Map<string, PositronPlotCommProxy>();

    /**
     * Render queues keyed by session ID (per-session rendering).
     */
    private readonly _renderQueues = new Map<string, PositronPlotRenderQueue>();

    /**
     * Recently executed code (parent_id -> code) for plot attribution.
     */
    private readonly _recentExecutions = new Map<string, string>();
    private readonly _recentExecutionIds: string[] = [];
    private readonly _surfacedPlotMessages = new Map<
        string,
        {
            session: RuntimeSession;
            htmlMetadata?: PlotClientMetadata;
            message:
                | LanguageRuntimeOutputWithKind
                | LanguageRuntimeResultWithKind
                | LanguageRuntimeUpdateOutputWithKind;
        }
    >();
    private readonly _lastSelectedTimeByPlotId = new Map<string, number>();
    private _selectionSequence = 0;
    private readonly _htmlPlotDisposables = new Map<string, vscode.Disposable>();

    /**
     * Track attached sessions and their disposables.
     */
    private readonly _attachedSessions = new Set<string>();
    private readonly _attachedClientManagers = new Set<string>();
    private readonly _sessionDisposables = new Map<string, vscode.Disposable[]>();

    /**
     * Session manager for multi-session plot routing.
     */
    private _sessionManager: RuntimeSessionService | undefined;

    /**
     * Disposables for cleanup.
     */
    private readonly _disposables: vscode.Disposable[] = [];

    // Event emitters
    private readonly _onDidSelectPlot = new vscode.EventEmitter<string>();
    private readonly _onDidEmitPlot = new vscode.EventEmitter<IPositronPlotClient>();
    private readonly _onDidRemovePlot = new vscode.EventEmitter<IPositronPlotClient>();
    private readonly _onDidChangeSizingPolicy =
        new vscode.EventEmitter<IPositronPlotSizingPolicy>();
    private readonly _onDidChangeHistoryPolicy = new vscode.EventEmitter<HistoryPolicy>();
    private readonly _onDidChangeHistoryPosition = new vscode.EventEmitter<HistoryPosition>();
    private readonly _onDidReplacePlots = new vscode.EventEmitter<IPositronPlotClient[]>();
    private readonly _onDidChangeDarkFilterMode = new vscode.EventEmitter<DarkFilter>();
    private readonly _onDidChangePlotsRenderSettings =
        new vscode.EventEmitter<PlotRenderSettings>();
    private readonly _onDidUpdatePlotMetadata = new vscode.EventEmitter<string>();
    private readonly _onDidChangeDisplayLocation = new vscode.EventEmitter<PlotsDisplayLocation>();
    private readonly _onDidChangeHtmlPlotState = new vscode.EventEmitter<{
        plotId: string;
        active: boolean;
    }>();

    private readonly _onDidRequestShowPlot = new vscode.EventEmitter<string>();
    readonly onDidRequestShowPlot = this._onDidRequestShowPlot.event;
    private readonly _onDidCreateEditorPlot = new vscode.EventEmitter<IPositronPlotClient>();
    readonly onDidCreateEditorPlot = this._onDidCreateEditorPlot.event;

    // Events
    readonly onDidSelectPlot = this._onDidSelectPlot.event;
    readonly onDidEmitPlot = this._onDidEmitPlot.event;
    readonly onDidRemovePlot = this._onDidRemovePlot.event;
    readonly onDidChangeSizingPolicy = this._onDidChangeSizingPolicy.event;
    readonly onDidChangeHistoryPolicy = this._onDidChangeHistoryPolicy.event;
    readonly onDidChangeHistoryPosition = this._onDidChangeHistoryPosition.event;
    readonly onDidReplacePlots = this._onDidReplacePlots.event;
    readonly onDidChangeDarkFilterMode = this._onDidChangeDarkFilterMode.event;
    readonly onDidChangePlotsRenderSettings = this._onDidChangePlotsRenderSettings.event;
    readonly onDidUpdatePlotMetadata = this._onDidUpdatePlotMetadata.event;
    readonly onDidChangeDisplayLocation = this._onDidChangeDisplayLocation.event;
    readonly onDidChangeHtmlPlotState = this._onDidChangeHtmlPlotState.event;

    /**
     * Optional output channel for logging.
     */
    private readonly _outputChannel?: vscode.LogOutputChannel;

    /**
     * Workspace storage for plot persistence.
     */
    readonly plotExport: PlotExportService;
    private readonly _workspaceState?: vscode.Memento;

    /**
     * In-memory cache of all plot metadata keyed by storage key.
     * Loaded from a single Memento key at startup and flushed back as one batch.
     */
    private readonly _allPlotMetadata = new Map<string, PlotClientMetadata>();

    private _isRestoring = false;
    private _isShuttingDown = false;
    private _thumbnailPersistTimer?: ReturnType<typeof setTimeout>;
    private _thumbnailPersistenceDirty = false;
    private _plotMetadataDirty = false;

    constructor(outputChannel?: vscode.LogOutputChannel, context?: vscode.ExtensionContext) {
        this._outputChannel = outputChannel;
        this._workspaceState = context?.workspaceState;
        this.plotExport = new PlotExportService(this._workspaceState);

        this._loadAllPlotMetadata();
        // Initialize sizing policies (matching Positron's core policies)
        this._sizingPolicies = [
            new PlotSizingPolicyAuto(),
            new PlotSizingPolicyLandscape(),
            new PlotSizingPolicyPortrait(),
            new PlotSizingPolicySquare(),
            new PlotSizingPolicyFill(),
            new PlotSizingPolicyIntrinsic(),
        ];

        // Default to auto sizing policy
        this._selectedSizingPolicy = this._sizingPolicies[0];

        // Load configuration
        this._loadConfiguration();

        // Restore persisted settings/cached thumbnails (if available)
        if (this._workspaceState) {
            this._restorePersistedSettings();
            this._restoreCachedPlotThumbnails();
        }

        // Register emitters for disposal
        this._disposables.push(this._onDidRequestShowPlot, this._onDidCreateEditorPlot);
        this._disposables.push(this._onDidSelectPlot);
        this._disposables.push(this._onDidEmitPlot);
        this._disposables.push(this._onDidRemovePlot);
        this._disposables.push(this._onDidChangeSizingPolicy);
        this._disposables.push(this._onDidChangeHistoryPolicy);
        this._disposables.push(this._onDidChangeHistoryPosition);
        this._disposables.push(this._onDidReplacePlots);
        this._disposables.push(this._onDidChangeDarkFilterMode);
        this._disposables.push(this._onDidChangePlotsRenderSettings);
        this._disposables.push(this._onDidUpdatePlotMetadata);
        this._disposables.push(this._onDidChangeDisplayLocation);
        this._disposables.push(this._onDidChangeHtmlPlotState);

        // Listen for configuration changes
        this._disposables.push(
            vscode.workspace.onDidChangeConfiguration((e) => {
                if (
                    e.affectsConfiguration(PlotsConfiguration.defaultSizingPolicy) ||
                    e.affectsConfiguration(PlotsConfiguration.historyPolicy) ||
                    e.affectsConfiguration(PlotsConfiguration.darkFilter) ||
                    e.affectsConfiguration(PlotsConfiguration.legacyDarkFilterMode)
                ) {
                    this._loadConfiguration();
                }
            }),
        );

        // Listen for plot selection and update selected plot ID
        this._disposables.push(
            this._onDidSelectPlot.event((id) => {
                this._selectedPlotId = id || undefined;
                if (id) {
                    // A monotonic sequence preserves LRU ordering even when
                    // several selections occur in the same millisecond.
                    this._lastSelectedTimeByPlotId.set(id, ++this._selectionSequence);
                }
                const selectedPlot = this._plots.find((plot) => plot.id === id);
                if (selectedPlot instanceof PlotClientInstance) {
                    this._selectedSizingPolicy = selectedPlot.sizingPolicy;
                    this._onDidChangeSizingPolicy.fire(selectedPlot.sizingPolicy);
                }

                this._storeSelectedSizingPolicy();
            }),
        );
    }

    /**
     * Load configuration from settings.
     */
    private _loadConfiguration(): void {
        const config = vscode.workspace.getConfiguration();

        // Load history policy
        const historyPolicySetting = config.get<string>(
            PlotsConfiguration.historyPolicy,
            HistoryPolicy.Automatic,
        );
        this._historyPolicy = parseHistoryPolicy(historyPolicySetting);

        // Load dark filter mode
        const darkFilterSetting = readPlotsDarkFilter('auto');
        this._darkFilterMode = parseDarkFilter(darkFilterSetting);

        // Load default sizing policy
        const sizingPolicySetting = config.get<string>(
            PlotsConfiguration.defaultSizingPolicy,
            'auto',
        );
        const policy = this._sizingPolicies.find((p) => p.id === sizingPolicySetting);
        if (policy) {
            this._selectedSizingPolicy = policy;
        }
    }

    private _restorePersistedSettings(): void {
        if (!this._workspaceState) {
            return;
        }

        this._isRestoring = true;
        try {
            const customSize = this._getWorkspaceState<IPlotSize>(CustomPlotSizeStorageKey);
            if (customSize) {
                this.setCustomPlotSize(customSize);
            } else {
                const selectedSizingPolicyId = this._getWorkspaceState<string>(
                    SelectedSizingPolicyStorageKey,
                );
                if (selectedSizingPolicyId) {
                    try {
                        this.selectSizingPolicy(selectedSizingPolicyId);
                    } catch {
                        // ignore invalid policy id
                    }
                }
            }

            const selectedHistoryPolicy = this._getWorkspaceState<string>(
                SelectedHistoryPolicyStorageKey,
            );
            if (typeof selectedHistoryPolicy === 'string') {
                this._historyPolicy = parseHistoryPolicy(selectedHistoryPolicy);
            }

            const selectedHistoryPosition = this._getWorkspaceState<string>(
                SelectedHistoryPositionStorageKey,
            );
            if (typeof selectedHistoryPosition === 'string') {
                this._historyPosition = parseHistoryPosition(selectedHistoryPosition);
            }

            const preferredEditorTarget =
                this._getWorkspaceState<PreferredEditorTarget>(PreferredEditorTargetStorageKey) ??
                this._getWorkspaceState<PreferredEditorTarget>(
                    LegacyPreferredEditorTargetStorageKey,
                );
            switch (preferredEditorTarget) {
                case 'activeGroup':
                case 'sideGroup':
                case 'newWindow':
                    this._preferredEditorTarget = preferredEditorTarget;
                    break;
            }
        } finally {
            this._isRestoring = false;
        }
    }

    private _restoreCachedPlotThumbnails(): void {
        // Thumbnail payloads are intentionally not persisted.
        // Clear any stale entry and keep runtime cache in-memory only.
        this._cachedPlotThumbnailDescriptors.clear();
        if (this._workspaceState) {
            void this._workspaceState.update(CachedPlotThumbnailDescriptorsStorageKey, undefined);
        }
    }

    private _storeSelectedSizingPolicy(): void {
        if (!this._workspaceState || this._isRestoring) {
            return;
        }
        this._updateWorkspaceState(SelectedSizingPolicyStorageKey, this._selectedSizingPolicy.id);
    }

    private _storeCustomPlotSize(): void {
        if (!this._workspaceState || this._isRestoring) {
            return;
        }
        this._updateWorkspaceState(CustomPlotSizeStorageKey, this._customSizingPolicy?.size);
    }

    private _storeSelectedHistoryPolicy(): void {
        if (!this._workspaceState || this._isRestoring) {
            return;
        }
        this._updateWorkspaceState(SelectedHistoryPolicyStorageKey, this._historyPolicy);
    }

    private _storeSelectedHistoryPosition(): void {
        if (!this._workspaceState || this._isRestoring) {
            return;
        }
        this._updateWorkspaceState(SelectedHistoryPositionStorageKey, this._historyPosition);
    }

    private _storePreferredEditorTarget(): void {
        if (!this._workspaceState || this._isRestoring) {
            return;
        }
        this._updateWorkspaceState(PreferredEditorTargetStorageKey, this._preferredEditorTarget);
    }

    private _persistCachedPlotThumbnails(): void {
        if (this._isRestoring) {
            return;
        }

        // Keep thumbnails in memory only. Persisting data URIs is expensive
        // and unnecessary for reload recovery.
        this._thumbnailPersistenceDirty = true;
    }

    private _flushThumbnailPersistence(force = false): void {
        if (this._thumbnailPersistTimer) {
            clearTimeout(this._thumbnailPersistTimer);
            this._thumbnailPersistTimer = undefined;
        }
        if (!this._thumbnailPersistenceDirty && !force) {
            return;
        }

        if (this._workspaceState) {
            void this._workspaceState.update(CachedPlotThumbnailDescriptorsStorageKey, undefined);
        }

        this._thumbnailPersistenceDirty = false;
    }

    /**
     * Flush all plot metadata to a single Memento key.
     * Called once on dispose — no intermediate writes during runtime.
     */
    private _flushPlotMetadataPersistence(): void {
        if (!this._plotMetadataDirty || !this._workspaceState) {
            return;
        }

        const entries: Record<string, PlotClientMetadata> = {};
        for (const [key, metadata] of this._allPlotMetadata.entries()) {
            entries[key] = metadata;
        }

        this._updateWorkspaceState(
            AllPlotMetadataStorageKey,
            Object.keys(entries).length > 0 ? entries : undefined,
        );

        this._plotMetadataDirty = false;
    }

    /**
     * Load all plot metadata from the single Memento key at startup.
     */
    private _loadAllPlotMetadata(): void {
        if (!this._workspaceState) {
            return;
        }

        const stored =
            this._getWorkspaceState<Record<string, PlotClientMetadata>>(AllPlotMetadataStorageKey);
        if (stored) {
            for (const [key, metadata] of Object.entries(stored)) {
                if (metadata?.id && metadata?.session_id) {
                    // Old versions silently truncated exactly at this boundary.
                    if (
                        metadata.code_is_truncated === undefined &&
                        metadata.code?.length === LegacyPersistedPlotCodeChars
                    ) {
                        metadata.code_is_truncated = true;
                    }
                    const location = this._storageLocationFromKey(key);
                    const minimized = this._toPersistedPlotMetadata(metadata, location);
                    if (minimized) {
                        this._allPlotMetadata.set(
                            this._plotStorageKey(minimized.session_id, minimized.id, location),
                            minimized,
                        );
                    }
                }
            }
        }
    }

    private _plotStorageKey(
        sessionId: string,
        plotId: string,
        location = PlotStorageLocationView,
    ): string {
        return `${PlotMetadataStorageKeyPrefix}${sessionId}.${plotId}.${location}`;
    }

    private _plotStoragePrefixForSession(sessionId: string): string {
        return `${PlotMetadataStorageKeyPrefix}${sessionId}.`;
    }

    private _getWorkspaceState<T>(key: string): T | undefined {
        if (!this._workspaceState) {
            return undefined;
        }

        return this._workspaceState.get<T>(key);
    }

    private _updateWorkspaceState(key: string, value: unknown): void {
        if (!this._workspaceState) {
            return;
        }

        void this._workspaceState.update(key, value);
    }

    private _storageLocationFromKey(key: string): string {
        if (key.endsWith(`.${PlotStorageLocationEditor}`)) {
            return PlotStorageLocationEditor;
        }
        return PlotStorageLocationView;
    }

    private _toPersistedPlotMetadata(
        metadata: PlotClientMetadata,
        location: string,
    ): PlotClientMetadata | undefined {
        if (!metadata?.id || !metadata?.session_id) {
            return undefined;
        }

        if (metadata.kind === 'html') {
            if (!metadata.html_uri || metadata.html_uri.startsWith('data:')) {
                return undefined;
            }
        }

        // Persist executable code intact; image bytes remain excluded.
        const storedMetadata: PlotClientMetadata = {
            id: metadata.id,
            created: metadata.created,
            kind: metadata.kind,
            name: metadata.name,
            execution_id: metadata.execution_id,
            code: metadata.code,
            code_is_truncated: metadata.code_is_truncated ?? false,
            origin: metadata.origin,
            session_id: metadata.session_id,
            output_id: metadata.output_id,
            location,
            suggested_file_name: metadata.suggested_file_name,
            html_uri: metadata.html_uri,
            language: metadata.language,
            sizing_policy: metadata.sizing_policy,
        };

        if (typeof metadata.zoom_level !== 'undefined') {
            storedMetadata.zoom_level = metadata.zoom_level;
        }

        return storedMetadata;
    }

    private _getStoredPlotMetadata(
        sessionId: string,
        plotId: string,
        location = PlotStorageLocationView,
    ): PlotClientMetadata | undefined {
        const key = this._plotStorageKey(sessionId, plotId, location);
        return this._allPlotMetadata.get(key);
    }

    private _listStoredPlotMetadataEntries(): Array<[string, PlotClientMetadata]> {
        return Array.from(this._allPlotMetadata.entries());
    }

    private _storePlotMetadata(
        metadata: PlotClientMetadata,
        location = PlotStorageLocationView,
    ): void {
        if (!this._workspaceState || this._isRestoring || this._isShuttingDown) {
            return;
        }

        const storedMetadata = this._toPersistedPlotMetadata(metadata, location);
        if (!storedMetadata) {
            return;
        }

        this._allPlotMetadata.set(
            this._plotStorageKey(metadata.session_id, metadata.id, location),
            storedMetadata,
        );
        this._plotMetadataDirty = true;
    }

    private _removeStoredPlotMetadata(
        metadata: PlotClientMetadata,
        location = PlotStorageLocationView,
    ): void {
        if (!this._workspaceState || this._isShuttingDown) {
            return;
        }

        this._allPlotMetadata.delete(
            this._plotStorageKey(metadata.session_id, metadata.id, location),
        );
        this._plotMetadataDirty = true;

        if (location === PlotStorageLocationView) {
            this._cachedPlotThumbnailDescriptors.delete(metadata.id);
            this._persistCachedPlotThumbnails();
        }
    }

    // Getters
    get positronPlotInstances(): IPositronPlotClient[] {
        return [...this._plots];
    }

    get selectedPlotId(): string | undefined {
        return this._selectedPlotId;
    }

    get sizingPolicies(): IPositronPlotSizingPolicy[] {
        return [...this._sizingPolicies];
    }

    get selectedSizingPolicy(): IPositronPlotSizingPolicy {
        return this._selectedSizingPolicy;
    }

    get historyPolicy(): HistoryPolicy {
        return this._historyPolicy;
    }

    get historyPosition(): HistoryPosition {
        return this._historyPosition;
    }

    get darkFilterMode(): DarkFilter {
        return this._darkFilterMode;
    }

    get displayLocation(): PlotsDisplayLocation {
        return this._displayLocation;
    }

    /**
     * Gets the cached plot thumbnail URI for a given plot ID.
     */
    getCachedPlotThumbnailURI(plotId: string): string | undefined {
        return this._cachedPlotThumbnailDescriptors.get(plotId)?.thumbnailURI;
    }

    /**
     * Caches a plot thumbnail URI.
     */
    cachePlotThumbnailURI(plotId: string, thumbnailURI: string): void {
        this._cachedPlotThumbnailDescriptors.set(plotId, {
            plotClientId: plotId,
            thumbnailURI,
        });
        this._persistCachedPlotThumbnails();
    }

    /**
     * Selects the plot with the specified ID.
     */
    selectPlot(id: string): void {
        const plot = this._plots.find((p) => p.id === id);
        if (plot) {
            this._onDidSelectPlot.fire(id);
            return;
        }
        const cached = this._surfacedPlotMessages.get(id);
        if (cached) {
            const recreated = cached.htmlMetadata?.html_uri
                ? HtmlPlotClient.fromMetadata(
                      cached.htmlMetadata,
                      vscode.Uri.parse(cached.htmlMetadata.html_uri),
                  )
                : this._createPlotFromOutput(cached.message, cached.session);
            if (recreated) {
                this.registerNewPlotClient(recreated);
            }
        }
    }

    /** Marks an independently hosted HTML plot as recently used without changing global selection. */
    markHtmlPlotSelected(plotId: string): void {
        this._lastSelectedTimeByPlotId.set(plotId, ++this._selectionSequence);
    }

    /**
     * Selects the next plot in the list of plots.
     */
    selectNextPlot(): void {
        if (this._plots.length === 0) {
            return;
        }

        if (!this._selectedPlotId) {
            // Select the first plot if none is selected
            this._onDidSelectPlot.fire(this._plots[0].id);
            return;
        }

        const currentIndex = this._plots.findIndex((p) => p.id === this._selectedPlotId);
        if (currentIndex === -1) {
            // Current plot not found, select first
            this._onDidSelectPlot.fire(this._plots[0].id);
        } else if (currentIndex < this._plots.length - 1) {
            // Select next plot
            this._onDidSelectPlot.fire(this._plots[currentIndex + 1].id);
        }
        // If already at the last plot, do nothing
    }

    /**
     * Selects the previous plot in the list of plots.
     */
    selectPreviousPlot(): void {
        if (this._plots.length === 0) {
            return;
        }

        if (!this._selectedPlotId) {
            // Select the last plot if none is selected
            this._onDidSelectPlot.fire(this._plots[this._plots.length - 1].id);
            return;
        }

        const currentIndex = this._plots.findIndex((p) => p.id === this._selectedPlotId);
        if (currentIndex === -1) {
            // Current plot not found, select last
            this._onDidSelectPlot.fire(this._plots[this._plots.length - 1].id);
        } else if (currentIndex > 0) {
            // Select previous plot
            this._onDidSelectPlot.fire(this._plots[currentIndex - 1].id);
        }
        // If already at the first plot, do nothing
    }

    /**
     * Removes the plot with the specified ID.
     */
    removePlot(id: string): void {
        const index = this._plots.findIndex((p) => p.id === id);
        if (index === -1) {
            return;
        }

        const [removedPlot] = this._plots.splice(index, 1);

        // Clean up the underlying client/comm
        this.unregisterPlotClient(removedPlot);

        // Remove cached thumbnail
        this._cachedPlotThumbnailDescriptors.delete(id);
        this._persistCachedPlotThumbnails();

        // Publish selection first so following views never echo a temporary fallback.
        if (this._selectedPlotId === id) {
            const next =
                this._plots.find((plot, i) => i >= index && !this._isClosingPlot(plot)) ??
                this._plots
                    .slice(0, index)
                    .reverse()
                    .find((plot) => !this._isClosingPlot(plot));
            this._onDidSelectPlot.fire(next?.id ?? '');
        }
        this._onDidRemovePlot.fire(removedPlot);
    }

    private _isClosingPlot(plot: IPositronPlotClient): boolean {
        if (!(plot instanceof PlotClientInstance)) {
            return false;
        }
        const state = this._sessionManager?.getSession(plot.metadata.session_id)?.state;
        return (
            state === RuntimeState.Restarting ||
            state === RuntimeState.Exiting ||
            state === RuntimeState.Exited
        );
    }

    /**
     * Removes the selected plot.
     */
    removeSelectedPlot(): void {
        if (this._selectedPlotId) {
            this.removePlot(this._selectedPlotId);
        }
    }

    /**
     * Removes all the plots in the service.
     */
    removeAllPlots(): void {
        // Detach the whole list before disposal: close events may re-enter removal.
        const plots = this._plots.splice(0);
        for (const plot of plots) {
            this.unregisterPlotClient(plot);
        }

        this._selectedPlotId = undefined;
        this._cachedPlotThumbnailDescriptors.clear();
        this._persistCachedPlotThumbnails();

        // Notify UI with a replace event (Positron pattern)
        this._onDidSelectPlot.fire('');
        this._onDidReplacePlots.fire(this._plots);
    }

    /**
     * Selects a sizing policy.
     */
    selectSizingPolicy(id: string): void {
        if (this.selectedSizingPolicy.id === id) {
            return;
        }

        const policy = this._sizingPolicies.find((p) => p.id === id);
        if (!policy) {
            throw new Error(`Invalid sizing policy ID: ${id}`);
        }

        this._selectedSizingPolicy = policy;
        this._onDidChangeSizingPolicy.fire(policy);

        const selectedPlot = this._plots.find((plot) => this._selectedPlotId === plot.id);
        if (selectedPlot instanceof PlotClientInstance) {
            selectedPlot.sizingPolicy = policy;
        }

        this._storeSelectedSizingPolicy();
    }

    /**
     * Sets a custom plot size (and selects the custom sizing policy).
     */
    setCustomPlotSize(size: IPlotSize): void {
        if (this._customSizingPolicy) {
            const index = this._sizingPolicies.indexOf(this._customSizingPolicy);
            if (index >= 0) {
                this._sizingPolicies.splice(index, 1);
            }
        }

        const policy = new PlotSizingPolicyCustom(size);
        this._sizingPolicies.push(policy);
        this._selectedSizingPolicy = policy;
        this._customSizingPolicy = policy;
        this._onDidChangeSizingPolicy.fire(policy);

        const selectedPlot = this._plots.find((plot) => this._selectedPlotId === plot.id);
        if (selectedPlot instanceof PlotClientInstance) {
            selectedPlot.sizingPolicy = policy;
        }

        this._storeCustomPlotSize();
        this._storeSelectedSizingPolicy();
    }

    /**
     * Clears the custom plot size.
     */
    clearCustomPlotSize(): void {
        if (this._customSizingPolicy) {
            const currentPolicy = this._customSizingPolicy === this._selectedSizingPolicy;

            const index = this._sizingPolicies.indexOf(this._customSizingPolicy);
            if (index >= 0) {
                this._sizingPolicies.splice(index, 1);
            }
            // Switch back to auto if currently using custom
            if (currentPolicy) {
                this._selectedSizingPolicy = new PlotSizingPolicyAuto();
                this._onDidChangeSizingPolicy.fire(this._selectedSizingPolicy);

                const selectedPlot = this._plots.find((plot) => this._selectedPlotId === plot.id);
                if (selectedPlot instanceof PlotClientInstance) {
                    selectedPlot.sizingPolicy = this._selectedSizingPolicy;
                }
            }
            this._customSizingPolicy = undefined;
        }

        this._storeCustomPlotSize();
        this._storeSelectedSizingPolicy();
    }

    /**
     * Selects a history policy.
     */
    selectHistoryPolicy(policy: HistoryPolicy): void {
        if (policy !== this._historyPolicy) {
            this._historyPolicy = policy;
            this._onDidChangeHistoryPolicy.fire(policy);
            this._storeSelectedHistoryPolicy();
        }
    }

    /**
     * Selects a history position policy.
     */
    selectHistoryPosition(position: HistoryPosition): void {
        if (position !== this._historyPosition) {
            this._historyPosition = position;
            this._onDidChangeHistoryPosition.fire(position);
            this._storeSelectedHistoryPosition();
        }
    }

    /**
     * Copies the currently selected plot to the clipboard.
     */
    async copyViewPlotToClipboard(): Promise<void> {
        await offerPlotImageExport(() => this.saveViewPlot());
    }

    async saveViewPlot(): Promise<void> {
        const plot = this._plots.find((candidate) => candidate.id === this._selectedPlotId);
        await this._saveImagePlot(plot);
    }

    async exportPlot(plotId: string, editor = false): Promise<vscode.Uri | undefined> {
        const plot =
            (editor ? this._editorPlotClients.get(plotId) : undefined) ??
            this._plots.find((plot) => plot.id === plotId);
        // RPC and editor handlers report their own errors. A write/render
        // failure must not be reported to those callers as user cancellation.
        return this._saveImagePlot(plot, false);
    }

    private async _saveImagePlot(
        plot: IPositronPlotClient | undefined,
        reportErrors = true,
    ): Promise<vscode.Uri | undefined> {
        const data =
            plot instanceof StaticPlotClient
                ? plot.uri
                : plot instanceof PlotClientInstance
                  ? plot.lastRender?.uri
                  : undefined;
        if (!plot || (!(plot instanceof PlotClientInstance) && !data)) {
            void vscode.window.showWarningMessage('No rendered plot available to save.');
            return;
        }
        try {
            const uri =
                plot instanceof PlotClientInstance
                    ? await this.plotExport.saveDynamic(plot)
                    : await this.plotExport.saveImage(
                          data!,
                          `plot-${plot.id}`,
                          plot.metadata.suggested_file_name,
                      );
            if (uri) {
                void vscode.window.showInformationMessage(
                    vscode.l10n.t('Plot exported to {0}', uri.fsPath),
                );
            }
            return uri;
        } catch (error) {
            if (!reportErrors) {
                throw error;
            }
            void vscode.window.showErrorMessage(
                vscode.l10n.t('Failed to export plot: {0}', getErrorMessage(error)),
            );
        }
    }

    /**
     * Sets the display location of the plots pane.
     */
    setDisplayLocation(location: PlotsDisplayLocation): void {
        if (this._displayLocation !== location) {
            this._displayLocation = location;
            this._onDidChangeDisplayLocation.fire(location);
        }
    }

    /**
     * Sets a new dark filter mode.
     */
    setDarkFilterMode(mode: DarkFilter): void {
        if (this._darkFilterMode !== mode) {
            this._darkFilterMode = mode;
            this._onDidChangeDarkFilterMode.fire(mode);
        }
    }

    /**
     * Gets the current plot rendering settings.
     */
    getPlotsRenderSettings(): PlotRenderSettings {
        return { ...this._renderSettings };
    }

    /**
     * Sets the current plot rendering settings.
     */
    setPlotsRenderSettings(settings: PlotRenderSettings): void {
        // Skip if settings haven't actually changed.  Without this guard,
        // every plot-selection triggers didChangePlotsRenderSettings on the
        // R kernel, which re-renders ALL existing plot comms and sends the
        // full base64 pre_render data back through the comm channel — a huge
        // amount of SSH traffic in Remote-SSH environments.
        if (
            this._renderSettings &&
            this._renderSettings.size.width === settings.size.width &&
            this._renderSettings.size.height === settings.size.height &&
            this._renderSettings.pixel_ratio === settings.pixel_ratio &&
            this._renderSettings.format === settings.format
        ) {
            return;
        }

        this._renderSettings = { ...settings };
        this._onDidChangePlotsRenderSettings.fire(this._renderSettings);

        // Broadcast settings to all sessions via UI comm
        if (this._sessionManager) {
            for (const session of this._sessionManager.sessions) {
                void session.updatePlotsRenderSettings(this._renderSettings);
            }
        }
    }

    /**
     * Removes the plot client and if no other clients are connected to the plot comm, disposes it.
     */
    unregisterPlotClient(
        plotClient: IPositronPlotClient,
        location = PlotStorageLocationView,
    ): void {
        const id = plotClient.id;
        if (location === PlotStorageLocationEditor) {
            if (this._editorPlotClients.get(id) === plotClient) {
                this._editorPlotClients.delete(id);
            }
        } else if (this._plotClients.get(id) === plotClient) {
            this._plotClients.delete(id);
        }
        if (!this._isShuttingDown) {
            this._removeStoredPlotMetadata(plotClient.metadata, location);
        }

        // HTML models may be shared directly by the view and editor. Dynamic
        // editor clients are distinct instances sharing only the comm proxy.
        if (this._plots.includes(plotClient) || this._editorPlotClients.get(id) === plotClient) {
            return;
        }
        if (!this._plots.some((plot) => plot.id === id)) {
            this._lastSelectedTimeByPlotId.delete(id);
        }
        if (plotClient instanceof HtmlPlotClient) {
            this._htmlPlotDisposables.get(id)?.dispose();
            this._htmlPlotDisposables.delete(id);
        }
        if (plotClient instanceof PlotClientInstance) {
            const clients = this._plotClientsByComm.get(id);
            const index = clients?.indexOf(plotClient) ?? -1;
            if (index >= 0) {
                clients!.splice(index, 1);
            }
            plotClient.dispose();
            if (clients?.length === 0) {
                const proxy = this._plotCommProxies.get(id);
                this._plotClientsByComm.delete(id);
                this._plotCommProxies.delete(id);
                proxy?.dispose();
            }
        } else if (plotClient instanceof StaticPlotClient || plotClient instanceof HtmlPlotClient) {
            plotClient.dispose();
        }
    }

    /**
     * Sets the sizing policy for a specific plot (editor).
     */
    setEditorSizingPolicy(plotId: string, policyId: string): void {
        const plot = this._editorPlotClients.get(plotId);
        if (!(plot instanceof PlotClientInstance)) {
            return;
        }

        const policy = this._sizingPolicies.find((p) => p.id === policyId);
        if (!policy) {
            vscode.window.showWarningMessage(`Invalid sizing policy: ${policyId}`);
            return;
        }

        plot.sizingPolicy = policy;
    }
    /**
     * Saves the plot from the editor tab.
     */
    async saveEditorPlot(plotId: string): Promise<void> {
        await this._saveImagePlot(
            this._editorPlotClients.get(plotId) ?? this._plots.find((plot) => plot.id === plotId),
        );
    }

    async copyEditorPlotToClipboard(plotId: string): Promise<void> {
        await offerPlotImageExport(() => this.saveEditorPlot(plotId));
    }
    restoreStaticEditorInstance(
        metadata: PlotClientMetadata,
        mimeType: string,
        data: string,
    ): StaticPlotClient {
        const plot = StaticPlotClient.fromMetadata(metadata, mimeType, data);
        plot.zoomLevel = metadata.zoom_level ?? ZoomLevel.Fit;
        this._editorPlotClients.set(plot.id, plot);
        this._storePlotMetadata(plot.metadata, PlotStorageLocationEditor);
        this._disposables.push(
            plot.onDidChangeZoomLevel(() =>
                this._storePlotMetadata(plot.metadata, PlotStorageLocationEditor),
            ),
        );
        this._onDidCreateEditorPlot.fire(plot);
        return plot;
    }

    /** Restore the editor model without opening a second panel. */
    getOrCreateEditorInstance(
        plotId: string,
        metadata?: PlotClientMetadata,
    ): IPositronPlotClient | undefined {
        const viewPlot = this._plots.find((plot) => plot.id === plotId);
        if (!viewPlot) {
            return this._editorPlotClients.get(plotId);
        }
        metadata ??= this._getStoredPlotMetadata(
            viewPlot.metadata.session_id,
            plotId,
            PlotStorageLocationEditor,
        );
        let editorPlot = this._editorPlotClients.get(plotId);
        if (!editorPlot) {
            if (viewPlot instanceof PlotClientInstance) {
                const commProxy = this._plotCommProxies.get(plotId);
                if (!commProxy) {
                    vscode.window.showWarningMessage('Plot communication channel not found.');
                    return;
                }

                const editorMetadata: PlotClientMetadata = {
                    ...viewPlot.metadata,
                    ...metadata,
                    id: plotId,
                    session_id: viewPlot.metadata.session_id,
                };

                const plotCopy = this.createRuntimePlotClient(commProxy, editorMetadata, viewPlot);
                if (!metadata?.sizing_policy) {
                    plotCopy.sizingPolicy = viewPlot.sizingPolicy;
                }
                plotCopy.zoomLevel = metadata?.zoom_level ?? viewPlot.zoomLevel;
                this._editorPlotClients.set(plotId, plotCopy);
                this._storePlotMetadata(plotCopy.metadata, PlotStorageLocationEditor);
                this._disposables.push(
                    plotCopy.onDidClose(() => {
                        this._removeStoredPlotMetadata(
                            plotCopy.metadata,
                            PlotStorageLocationEditor,
                        );
                        if (this._editorPlotClients.get(plotId) === plotCopy) {
                            this._editorPlotClients.delete(plotId);
                        }
                    }),
                    plotCopy.onDidUpdateMetadata((updatedMetadata) => {
                        this._storePlotMetadata(updatedMetadata, PlotStorageLocationEditor);
                    }),
                    plotCopy.onDidChangeZoomLevel(() => {
                        this._storePlotMetadata(plotCopy.metadata, PlotStorageLocationEditor);
                    }),
                    plotCopy.onDidChangeSizingPolicy(() => {
                        this._storePlotMetadata(plotCopy.metadata, PlotStorageLocationEditor);
                    }),
                );
                editorPlot = plotCopy;
            } else if (viewPlot instanceof StaticPlotClient) {
                const plotCopy = StaticPlotClient.fromMetadata(
                    { ...viewPlot.metadata, ...metadata },
                    viewPlot.mimeType,
                    viewPlot.data,
                );
                plotCopy.zoomLevel = metadata?.zoom_level ?? viewPlot.zoomLevel;
                this._editorPlotClients.set(plotId, plotCopy);
                this._storePlotMetadata(plotCopy.metadata, PlotStorageLocationEditor);
                this._disposables.push(
                    plotCopy.onDidChangeZoomLevel(() =>
                        this._storePlotMetadata(plotCopy.metadata, PlotStorageLocationEditor),
                    ),
                );
                editorPlot = plotCopy;
            } else if (viewPlot instanceof HtmlPlotClient) {
                // The editor renders the URI in its own iframe. Reuse the
                // URI-backed model instead of duplicating a runtime comm.
                editorPlot = viewPlot;
                this._editorPlotClients.set(plotId, viewPlot);
                this._storePlotMetadata(viewPlot.metadata, PlotStorageLocationEditor);
            } else {
                vscode.window.showWarningMessage(
                    'Opening this plot type in editor is not supported yet.',
                );
                return;
            }
        }

        if (editorPlot) {
            this._onDidCreateEditorPlot.fire(editorPlot);
        }
        return editorPlot;
    }

    /**
     * Opens the given plot in an editor.
     */
    async openEditor(
        plotId: string,
        groupType?: number,
        metadata?: PlotClientMetadata,
        moveToNewWindow?: boolean,
    ): Promise<void> {
        const viewPlot = this._plots.find((plot) => plot.id === plotId);
        if (!viewPlot) {
            vscode.window.showWarningMessage('Plot not found.');
            return;
        }

        const editorPlot = this.getOrCreateEditorInstance(plotId, metadata);
        if (!editorPlot) {
            return;
        }

        let plotData: string | { kind: 'html'; uri: string; title?: string } | undefined;
        if (editorPlot instanceof PlotClientInstance) {
            let rendered = editorPlot.lastRender;
            if (!rendered) {
                try {
                    rendered = await editorPlot.renderWithSizingPolicy(
                        this._renderSettings.size,
                        this._renderSettings.pixel_ratio,
                        this._renderSettings.format,
                    );
                } catch (error) {
                    vscode.window.showErrorMessage(
                        `Failed to render plot for editor: ${getErrorMessage(error)}`,
                    );
                    return;
                }
            }
            plotData = rendered?.uri;
        } else if (editorPlot instanceof StaticPlotClient) {
            plotData = editorPlot.uri;
        } else if (editorPlot instanceof HtmlPlotClient) {
            plotData = {
                kind: 'html',
                uri: editorPlot.uri.toString(true),
                title: editorPlot.metadata.name,
            };
        }

        if (!plotData) {
            vscode.window.showWarningMessage('No rendered plot available to open in editor.');
            return;
        }

        const selectedTarget: PreferredEditorTarget = moveToNewWindow
            ? 'newWindow'
            : groupType === vscode.ViewColumn.Beside
              ? 'sideGroup'
              : typeof groupType === 'number'
                ? 'activeGroup'
                : this._preferredEditorTarget;
        const viewColumn =
            selectedTarget === 'sideGroup' ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active;

        await vscode.commands.executeCommand(
            CoreCommandIds.openPlotInEditor,
            plotId,
            plotData,
            viewColumn,
            selectedTarget === 'newWindow',
        );

        // HTML popout is distinct from the image editor's new-window target.
        // Match Positron's active-group fallback when the next plot is an image.
        this.setPreferredEditorTarget(
            editorPlot instanceof HtmlPlotClient && moveToNewWindow
                ? 'activeGroup'
                : selectedTarget,
        );
    }

    setPreferredEditorTarget(target: PreferredEditorTarget): void {
        if (this._preferredEditorTarget === target) {
            return;
        }

        this._preferredEditorTarget = target;
        this._storePreferredEditorTarget();
    }

    getPreferredEditorTarget(): PreferredEditorTarget {
        return this._preferredEditorTarget;
    }

    /**
     * Gets the preferred editor group for opening the plot in an editor tab.
     */
    getPreferredEditorGroup(): number {
        return this._preferredEditorTarget === 'sideGroup'
            ? vscode.ViewColumn.Beside
            : vscode.ViewColumn.Active;
    }

    /**
     * Gets the plot client that is connected to an editor for the specified id.
     */
    getEditorInstance(id: string): IPositronPlotClient | undefined {
        return this._editorPlotClients.get(id);
    }

    /**
     * Remove an editor plot.
     */
    removeEditorPlot(id: string): void {
        const editorClient = this._editorPlotClients.get(id);
        if (editorClient) {
            this.unregisterPlotClient(editorClient, PlotStorageLocationEditor);
        }
    }

    // =====================================================================
    // Session Attachment (Positron-style multi-session plot management)
    // =====================================================================

    private _attachSession(session: RuntimeSession): void {
        const sessionId = session.sessionId;
        if (this._attachedSessions.has(sessionId)) {
            return;
        }

        this._attachedSessions.add(sessionId);
        const disposables: vscode.Disposable[] = [];
        this._sessionDisposables.set(sessionId, disposables);

        // Replay the latest settings for existing, newly created and recreated UI clients.
        // Global settings deduplication must not suppress a new client's initial sync.
        disposables.push(
            session.watchRuntimeClient(LanguageRuntimeClientType.Ui, () => {
                void session.updatePlotsRenderSettings(this.getPlotsRenderSettings());
            }),
        );

        // Direct typed message subscriptions (1:1 Positron pattern)
        disposables.push(
            session.onDidReceiveRuntimeMessageInput((msg) => {
                const code = msg.code;
                if (!code) {
                    return;
                }
                this._recentExecutionIds.push(msg.parent_id);
                if (this._recentExecutionIds.length > MaxRecentExecutions) {
                    const id = this._recentExecutionIds.shift();
                    if (id) {
                        this._recentExecutions.delete(id);
                    }
                }
                this._recentExecutions.set(msg.parent_id, code);
            }),
        );
        disposables.push(
            session.onDidReceiveRuntimeMessageOutput((msg) => {
                this._handleStaticPlotOutput(session, msg);
            }),
        );
        disposables.push(
            session.onDidReceiveRuntimeMessageResult((msg) => {
                this._handleStaticPlotOutput(session, msg);
            }),
        );
        disposables.push(
            session.onDidReceiveRuntimeMessageUpdateOutput((msg) => {
                this._handleUpdateOutput(session, msg);
            }),
        );

        // Plot comm/client manager attachment

        // Attach plot comms when client manager becomes available
        const tryAttachClientManager = () => {
            if (this._attachedClientManagers.has(sessionId)) {
                return;
            }

            const manager = session.clientManager;
            if (!manager) {
                return;
            }

            this._attachedClientManagers.add(sessionId);

            // Subscribe with existing+future semantics.
            disposables.push(
                manager.watchClient(RuntimeClientType.Plot, (client, message) => {
                    this._handlePlotClient(session, client, message);
                }),
            );
        };

        tryAttachClientManager();

        // If client manager isn't ready yet, retry on state change
        if (!this._attachedClientManagers.has(sessionId)) {
            disposables.push(
                session.onDidChangeRuntimeState(() => {
                    tryAttachClientManager();
                }),
            );
        }
    }

    private _detachSession(sessionId: string): void {
        for (const [id, cached] of this._surfacedPlotMessages) {
            if (cached.session.sessionId === sessionId) {
                this._surfacedPlotMessages.delete(id);
            }
        }
        const disposables = this._sessionDisposables.get(sessionId);
        if (disposables) {
            disposables.forEach((d) => d.dispose());
            this._sessionDisposables.delete(sessionId);
        }

        this._attachedSessions.delete(sessionId);
        this._attachedClientManagers.delete(sessionId);

        const renderQueue = this._renderQueues.get(sessionId);
        if (renderQueue) {
            renderQueue.dispose();
            this._renderQueues.delete(sessionId);
        }

        const prefix = this._plotStoragePrefixForSession(sessionId);
        const stalePlotIds = new Set<string>();
        for (const [key, metadata] of this._listStoredPlotMetadataEntries()) {
            if (key.startsWith(prefix)) {
                stalePlotIds.add(metadata.id);
                this._allPlotMetadata.delete(key);
            }
        }
        if (stalePlotIds.size > 0) {
            this._plotMetadataDirty = true;
        }

        for (const plotId of stalePlotIds) {
            this._cachedPlotThumbnailDescriptors.delete(plotId);
        }
        if (stalePlotIds.size > 0) {
            this._persistCachedPlotThumbnails();
        }
    }

    getPlotsPaneBehavior(sessionId: string): { surface: boolean; raisePane: boolean } {
        const session = this._sessionManager?.getSession(sessionId);
        if (
            !session ||
            session.sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Console
        ) {
            return { surface: true, raisePane: true };
        }
        return {
            surface:
                session.sessionMetadata.sessionMode === LanguageRuntimeSessionMode.Notebook &&
                this._sessionManager?.getActiveSession(sessionId)?.hasConsole === true,
            raisePane: false,
        };
    }

    private _handleStaticPlotOutput(
        session: RuntimeSession,
        message: LanguageRuntimeOutputWithKind | LanguageRuntimeResultWithKind,
    ): void {
        const behavior = this.getPlotsPaneBehavior(session.sessionId);
        if (!behavior.surface) {
            return;
        }
        if (this.hasPlot(session.sessionId, message.id)) {
            return;
        }

        const plot = this._createPlotFromOutput(message, session);
        if (!plot) {
            return;
        }

        this._rememberSurfacedPlot(plot.id, message, session);

        if (message.output_id) {
            const existingPlot = this.getPlotForOutput(session.sessionId, message.output_id);
            if (existingPlot) {
                this._surfacedPlotMessages.delete(existingPlot.id);
                this._rememberSurfacedPlot(plot.id, message, session);
                this.replacePlot(existingPlot.id, plot, behavior.raisePane);
                return;
            }
        }

        this.registerNewPlotClient(plot, behavior.raisePane);
    }

    private _handleUpdateOutput(
        session: RuntimeSession,
        message: LanguageRuntimeUpdateOutputWithKind,
    ): void {
        const behavior = this.getPlotsPaneBehavior(session.sessionId);
        if (!behavior.surface) {
            return;
        }
        const plot = this._createPlotFromOutput(message, session);
        if (!plot) {
            return;
        }

        const existingPlot = this.getPlotForOutput(session.sessionId, message.output_id);
        if (existingPlot) {
            this._surfacedPlotMessages.delete(existingPlot.id);
            this._rememberSurfacedPlot(plot.id, message, session);
            this.replacePlot(existingPlot.id, plot, behavior.raisePane);
        } else {
            const cached = [...this._surfacedPlotMessages].find(
                ([, entry]) =>
                    entry.session.sessionId === session.sessionId &&
                    entry.message.output_id === message.output_id,
            );
            if (cached) {
                this._surfacedPlotMessages.delete(cached[0]);
                this._rememberSurfacedPlot(plot.id, message, session);
            }
        }
    }

    private _rememberSurfacedPlot(
        id: string,
        message:
            | LanguageRuntimeOutputWithKind
            | LanguageRuntimeResultWithKind
            | LanguageRuntimeUpdateOutputWithKind,
        session: RuntimeSession,
    ): void {
        if (!this.getPlotsPaneBehavior(session.sessionId).surface) {
            return;
        }
        this._surfacedPlotMessages.delete(id);
        this._surfacedPlotMessages.set(id, { message, session });
        if (this._surfacedPlotMessages.size > 32) {
            const oldest = this._surfacedPlotMessages.keys().next().value;
            if (oldest !== undefined) {
                this._surfacedPlotMessages.delete(oldest);
            }
        }
    }

    private _originForExecution(
        session: RuntimeSession,
        executionId: string,
    ): PlotClientMetadata['origin'] {
        const location = session.getExecutionCodeLocation?.(executionId);
        return (
            location && {
                uri: location.uri.toString(),
                range: {
                    start_line: location.range.start.line,
                    start_character: location.range.start.character,
                    end_line: location.range.end.line,
                    end_character: location.range.end.character,
                },
            }
        );
    }

    private _createPlotFromOutput(
        message:
            | LanguageRuntimeOutputWithKind
            | LanguageRuntimeResultWithKind
            | LanguageRuntimeUpdateOutputWithKind,
        session: RuntimeSession,
    ): IPositronPlotClient | undefined {
        const code = this._recentExecutions.get(message.parent_id) ?? '';

        if (message.kind === RuntimeOutputKind.StaticImage) {
            const data = message.data;
            if (!data) {
                return undefined;
            }

            const imageEntry = Object.entries(data).find(([mimeType]) =>
                mimeType.startsWith('image/'),
            );
            if (!imageEntry) {
                return undefined;
            }

            const [mimeType, content] = imageEntry;
            const payload = typeof content === 'string' ? content : String(content ?? '');
            const plot = StaticPlotClient.fromMessage(
                session.sessionId,
                message.id,
                message.when,
                mimeType,
                payload,
                code,
                message.output_id,
            );
            plot.metadata.origin = this._originForExecution(session, message.parent_id);
            plot.metadata.language = session.runtimeMetadata.languageId;
            return plot;
        }

        if (message.kind === RuntimeOutputKind.PlotWidget) {
            // RichOutputRouter owns renderer-backed plots and registers their
            // URI-backed models through addHtmlOutputPlot. Do not interpret MIME here.
            return undefined;
        }

        return undefined;
    }

    private _handlePlotClient(
        session: RuntimeSession,
        client: RuntimeClientInstance,
        message: LanguageRuntimeMessageCommOpen,
    ): void {
        const clientId = client.message.comm_id;
        const existingPlot = this._plots.find(
            (plot) =>
                plot.metadata.session_id === session.sessionId && plot.metadata.id === clientId,
        );
        if (existingPlot && existingPlot instanceof PlotClientInstance) {
            return;
        }

        const code = this._recentExecutions.get(message.parent_id) ?? '';
        const data = message.data as
            Pick<PlotClientMetadata, 'pre_render' | 'execution_id' | 'name' | 'kind'> | undefined;

        const storedMetadata = this._getStoredPlotMetadata(
            session.sessionId,
            clientId,
            PlotStorageLocationView,
        );

        const metadata: PlotClientMetadata = storedMetadata
            ? {
                  ...storedMetadata,
                  id: clientId,
                  session_id: session.sessionId,
                  language: session.runtimeMetadata.languageId,
                  pre_render: data?.pre_render ?? storedMetadata.pre_render,
                  name: data?.name ?? storedMetadata.name,
                  kind: data?.kind ?? storedMetadata.kind,
                  execution_id: data?.execution_id ?? storedMetadata.execution_id,
                  code: code || storedMetadata.code || '',
                  code_is_truncated: code ? false : storedMetadata.code_is_truncated,
              }
            : {
                  id: clientId,
                  created: Date.parse(message.when),
                  session_id: session.sessionId,
                  code,
                  pre_render: data?.pre_render,
                  zoom_level: ZoomLevel.Fit,
                  language: session.runtimeMetadata.languageId,
                  name: data?.name,
                  kind: data?.kind,
                  execution_id: data?.execution_id,
              };

        metadata.origin ??= this._originForExecution(session, message.parent_id);
        const commProxy = this.createCommProxy(client, metadata);
        const plotClient = this.createRuntimePlotClient(commProxy, metadata, client);
        if (storedMetadata?.sizing_policy?.id) {
            const preferredPolicy = this._sizingPolicies.find(
                (policy) => policy.id === storedMetadata.sizing_policy?.id,
            );
            if (preferredPolicy) {
                this._selectedSizingPolicy = preferredPolicy;
                this._storeSelectedSizingPolicy();
            }
        }
        if (metadata.zoom_level !== undefined) {
            plotClient.zoomLevel = metadata.zoom_level;
        }

        // Fetch additional metadata from backend
        this.fetchAndUpdateMetadata(commProxy, metadata, plotClient);

        if (existingPlot) {
            this.replacePlot(existingPlot.id, plotClient);
        } else {
            this.registerPlotClient(plotClient, true);
        }
        const editorMetadata = this._getStoredPlotMetadata(
            session.sessionId,
            clientId,
            PlotStorageLocationEditor,
        );
        if (editorMetadata) {
            this.getOrCreateEditorInstance(clientId, editorMetadata);
        }
    }

    /**
     * Initializes the plots service and attaches to runtime sessions.
     */
    initialize(sessionManager?: RuntimeSessionService): void {
        if (sessionManager) {
            this._sessionManager = sessionManager;

            this._restorePlotMetadataForSessions(sessionManager.sessions);

            // Attach to existing sessions
            for (const session of sessionManager.sessions) {
                this._attachSession(session);
            }

            // Attach to new sessions as they start
            this._disposables.push(
                sessionManager.onWillStartSession(({ session }) => {
                    this._restorePlotMetadataForSessions([session]);
                    this._attachSession(session);
                }),
            );

            // Clean up per-session resources when sessions are deleted
            this._disposables.push(
                sessionManager.onDidDeleteRuntimeSession((sessionId) => {
                    this._detachSession(sessionId);
                }),
            );
        }
    }

    private _restorePlotMetadataForSessions(sessions: readonly RuntimeSession[]): void {
        if (sessions.length === 0) {
            return;
        }

        const validSessionIds = new Set(sessions.map((session) => session.sessionId));
        const restoredHtml = new Set<string>();

        for (const [, metadata] of this._listStoredPlotMetadataEntries()) {
            if (!validSessionIds.has(metadata.session_id)) {
                continue;
            }

            if (metadata.location === PlotStorageLocationEditor) {
                if (
                    metadata.kind === 'html' &&
                    metadata.html_uri &&
                    !this._editorPlotClients.has(metadata.id)
                ) {
                    const restored = HtmlPlotClient.fromMetadata(
                        metadata,
                        vscode.Uri.parse(metadata.html_uri),
                    );
                    this._editorPlotClients.set(restored.id, restored);
                    this._onDidCreateEditorPlot.fire(restored);
                }
                continue;
            }

            if (
                this._plots.some(
                    (plot) =>
                        plot.metadata.session_id === metadata.session_id && plot.id === metadata.id,
                )
            ) {
                continue;
            }

            if (metadata.kind === 'html') {
                const storedUri = metadata.html_uri;
                if (!storedUri) {
                    continue;
                }

                try {
                    const restored = HtmlPlotClient.fromMetadata(
                        metadata,
                        vscode.Uri.parse(storedUri),
                    );
                    this._plots.push(restored);
                    this._registerWebviewPlotClient(restored);
                    this._storePlotMetadata(restored.metadata, PlotStorageLocationView);
                    restoredHtml.add(restored.id);
                    if (
                        this._getStoredPlotMetadata(
                            restored.metadata.session_id,
                            restored.id,
                            PlotStorageLocationEditor,
                        )
                    ) {
                        this.getOrCreateEditorInstance(restored.id);
                    }
                } catch {
                    // ignore malformed URI metadata
                }
            }
        }

        if (restoredHtml.size > 0) {
            this._plots.sort(
                (left, right) => (left.metadata.created ?? 0) - (right.metadata.created ?? 0),
            );
            this._onDidReplacePlots.fire([...this._plots]);
            if (
                !this._selectedPlotId ||
                !this._plots.some((plot) => plot.id === this._selectedPlotId)
            ) {
                const lastPlot = this._plots[this._plots.length - 1];
                if (lastPlot) {
                    this._onDidSelectPlot.fire(lastPlot.id);
                }
            }
        }
    }

    private createCommProxy(
        client: RuntimeClientInstance,
        metadata: PlotClientMetadata,
    ): PositronPlotCommProxy {
        let renderQueue = this._renderQueues.get(metadata.session_id);
        if (!renderQueue) {
            const session = this._sessionManager?.getSession(metadata.session_id);
            if (!session) {
                this._outputChannel?.error(
                    `[PositronPlotsService] Cannot find session ${metadata.session_id} for plot ${metadata.id}`,
                );
                throw new Error(
                    `Cannot find session ${metadata.session_id} for plot ${metadata.id}`,
                );
            }

            const runtimeSession: IRuntimeSession = {
                sessionId: session.sessionId,
                getRuntimeState: () => session.state as any,
                onDidChangeRuntimeState: session.onDidChangeRuntimeState as any,
            };

            renderQueue = new PositronPlotRenderQueue(runtimeSession);
            this._disposables.push(renderQueue);
            this._renderQueues.set(metadata.session_id, renderQueue);
        }

        const commProxy = new PositronPlotCommProxy(client, renderQueue);
        this._plotCommProxies.set(metadata.id, commProxy);

        this._disposables.push(
            commProxy.onDidClose(() => {
                const plotClients = this._plotClientsByComm.get(metadata.id);
                if (plotClients) {
                    for (const plotClient of [...plotClients]) {
                        plotClient.dispose();
                    }
                }
                this._plotClientsByComm.delete(metadata.id);
                this._plotCommProxies.delete(metadata.id);
            }),
        );

        this._disposables.push(commProxy);
        return commProxy;
    }

    private createRuntimePlotClient(
        commProxy: PositronPlotCommProxy,
        metadata: PlotClientMetadata,
        client: RuntimeClientInstance,
    ): PlotClientInstance {
        const sizingPolicy = resolveInitialPlotSizingPolicy(
            metadata,
            this._sizingPolicies,
            this._getDefaultSizingPolicy(),
        );
        const plotClient = createPlotClient(
            client.message,
            client.sender,
            () => undefined, // The shared comm proxy owns the kernel client.
            metadata.session_id,
            sizingPolicy,
            commProxy,
        );

        // Merge in session-specific metadata (code, pre_render, language, etc.)
        plotClient.updateMetadata(metadata);

        if (plotClient.sizingPolicy.id === PlotSizingPolicyAuto.ID) {
            this._disposables.push(
                plotClient.onDidSetIntrinsicSize((intrinsicSize) => {
                    if (intrinsicSize && plotClient.sizingPolicy.id === PlotSizingPolicyAuto.ID) {
                        plotClient.sizingPolicy = this._getIntrinsicSizingPolicy();
                    }
                }),
            );
        }

        let plotClients = this._plotClientsByComm.get(metadata.id);
        if (!plotClients) {
            plotClients = [];
            this._plotClientsByComm.set(metadata.id, plotClients);
        }
        plotClients.push(plotClient);

        return plotClient;
    }

    private async fetchAndUpdateMetadata(
        commProxy: PositronPlotCommProxy,
        metadata: PlotClientMetadata,
        plotClient?: PlotClientInstance,
    ): Promise<void> {
        try {
            const backendMetadata = await commProxy.getMetadata();
            metadata.kind = backendMetadata.kind;
            metadata.name = backendMetadata.name;
            metadata.execution_id = backendMetadata.execution_id;
            metadata.origin = backendMetadata.origin ?? metadata.origin;
            if ((!metadata.code || metadata.code_is_truncated) && backendMetadata.code) {
                metadata.code = backendMetadata.code;
                metadata.code_is_truncated = false;
            }

            if (plotClient) {
                plotClient.updateMetadata({
                    kind: backendMetadata.kind,
                    name: backendMetadata.name,
                    execution_id: backendMetadata.execution_id,
                    code: metadata.code,
                    code_is_truncated: metadata.code_is_truncated,
                    origin: metadata.origin,
                });

                this._storePlotMetadata(plotClient.metadata, PlotStorageLocationView);
            } else {
                this._storePlotMetadata(metadata, PlotStorageLocationView);
            }

            this._onDidUpdatePlotMetadata.fire(metadata.id);
        } catch (err) {
            this._outputChannel?.warn(
                `[PositronPlotsService] Failed to fetch metadata for plot ${metadata.id}: ${formatErrorForLogging(err)}`,
            );
        }
    }

    private registerPlotClient(
        plotClient: PlotClientInstance,
        fireEvents: boolean,
        index = this._plots.length,
    ): void {
        // Add to plots list
        this._plots.splice(index, 0, plotClient);

        // Track by ID for render requests
        this._plotClients.set(plotClient.id, plotClient);

        this._disposables.push(
            plotClient.onDidChangeSizingPolicy((policy) => {
                // A background plot can freeze when its first render finishes.
                // Keep its policy local and project the actual policy object
                // only when this plot is selected (custom sizes are per plot).
                if (
                    this._selectedPlotId === plotClient.id &&
                    this._selectedSizingPolicy !== policy
                ) {
                    this._selectedSizingPolicy = policy;
                    this._onDidChangeSizingPolicy.fire(policy);
                    this._storeSelectedSizingPolicy();
                }
                this._storePlotMetadata(plotClient.metadata, PlotStorageLocationView);
            }),
            plotClient.onDidCompleteRender((rendered) => {
                this.cachePlotThumbnailURI(plotClient.id, rendered.uri);
                this._storePlotMetadata(plotClient.metadata, PlotStorageLocationView);
            }),
            plotClient.onDidChangeZoomLevel(() => {
                this._storePlotMetadata(plotClient.metadata, PlotStorageLocationView);
            }),
            plotClient.onDidUpdateMetadata((metadata) => {
                this._storePlotMetadata(metadata, PlotStorageLocationView);
            }),
        );

        this._storePlotMetadata(plotClient.metadata, PlotStorageLocationView);

        if (fireEvents) {
            this._onDidEmitPlot.fire(plotClient);
            this._onDidSelectPlot.fire(plotClient.id);
            this._onDidRequestShowPlot.fire(plotClient.id);
        }

        // Remove when closed
        this._disposables.push(
            plotClient.onDidClose(() => {
                if (this._plots.includes(plotClient)) {
                    this.removePlot(plotClient.id);
                }
            }),
        );
    }

    private registerNewPlotClient(client: IPositronPlotClient, raisePane = true): void {
        this._plots.unshift(client);

        if (client instanceof HtmlPlotClient) {
            this._registerWebviewPlotClient(client);
            client.metadata.html_uri = client.uri.toString();
            this._storePlotMetadata(client.metadata, PlotStorageLocationView);
        }

        this._onDidEmitPlot.fire(client);
        this._onDidSelectPlot.fire(client.id);
        if (raisePane) {
            this._onDidRequestShowPlot.fire(client.id);
        }
    }

    private replacePlot(id: string, newPlot: IPositronPlotClient, raisePane = true): void {
        const index = this._plots.findIndex((plot) => plot.id === id);
        if (index < 0) {
            return;
        }

        const oldPlot = this._plots[index];
        // Remove the view owner before releasing its resources. The unregister
        // path preserves clients that are still owned by a view or editor.
        this._plots.splice(index, 1);
        this.unregisterPlotClient(oldPlot);

        if (newPlot instanceof PlotClientInstance) {
            this.registerPlotClient(newPlot, false, index);
        } else {
            this._plots.splice(index, 0, newPlot);
            if (newPlot instanceof StaticPlotClient || newPlot instanceof HtmlPlotClient) {
                if (newPlot instanceof HtmlPlotClient) {
                    this._registerWebviewPlotClient(newPlot);
                }
                this._storePlotMetadata(newPlot.metadata, PlotStorageLocationView);

                if (newPlot instanceof StaticPlotClient) {
                    this._disposables.push(
                        newPlot.onDidChangeZoomLevel(() => {
                            this._storePlotMetadata(newPlot.metadata, PlotStorageLocationView);
                        }),
                    );
                }
            }
        }

        this._onDidRemovePlot.fire(oldPlot);
        this._onDidEmitPlot.fire(newPlot);
        this._onDidSelectPlot.fire(newPlot.id);
        if (raisePane) {
            this._onDidRequestShowPlot.fire(newPlot.id);
        }
    }

    private _getDefaultSizingPolicy(): IPositronPlotSizingPolicy {
        const id = vscode.workspace
            .getConfiguration()
            .get<string>(PlotsConfiguration.defaultSizingPolicy, PlotSizingPolicyAuto.ID);
        return (
            this._sizingPolicies.find((policy) => policy.id === id) ??
            this._sizingPolicies.find((policy) => policy.id === PlotSizingPolicyAuto.ID)!
        );
    }

    private _getIntrinsicSizingPolicy(): IPositronPlotSizingPolicy {
        return this._sizingPolicies.find((policy) => policy.id === PlotSizingPolicyIntrinsic.ID)!;
    }

    private _registerWebviewPlotClient(plotClient: HtmlPlotClient): void {
        this._htmlPlotDisposables.get(plotClient.id)?.dispose();
        const disposables = [
            plotClient.onDidActivate(() => {
                this._onDidChangeHtmlPlotState.fire({ plotId: plotClient.id, active: true });
                const activeWebviewPlots = this._plots.filter(
                    (plot): plot is HtmlPlotClient =>
                        plot instanceof HtmlPlotClient && plot.isActive,
                );
                if (activeWebviewPlots.length <= MaxActiveWebviewPlots) {
                    return;
                }

                const oldest = activeWebviewPlots.sort(
                    (left, right) =>
                        (this._lastSelectedTimeByPlotId.get(left.id) ?? 0) -
                        (this._lastSelectedTimeByPlotId.get(right.id) ?? 0),
                )[0];
                if (oldest) {
                    this._outputChannel?.debug(
                        `[PositronPlotsService] Deactivating HTML plot '${oldest.id}'; maximum active webviews reached.`,
                    );
                    oldest.deactivate();
                }
            }),
            plotClient.onDidDeactivate(() => {
                this._onDidChangeHtmlPlotState.fire({ plotId: plotClient.id, active: false });
            }),
        ];
        this._htmlPlotDisposables.set(
            plotClient.id,
            new vscode.Disposable(() => {
                disposables.forEach((disposable) => disposable.dispose());
            }),
        );
    }

    private getPlotForOutput(sessionId: string, outputId: string): IPositronPlotClient | undefined {
        return this._plots.find(
            (plot) =>
                plot.metadata.session_id === sessionId && plot.metadata.output_id === outputId,
        );
    }

    private hasPlot(sessionId: string, plotId: string): boolean {
        return this._plots.some(
            (plot) => plot.metadata.session_id === sessionId && plot.metadata.id === plotId,
        );
    }

    /**
     * Adds a plot client instance to the service.
     */
    addPlotClient(client: PlotClientInstance): void {
        this.registerPlotClient(client, true);
    }

    /**
     * Adds an HTML plot (webview-based) to the plots service.
     * Used for show_html_file events from the UI comm.
     */
    addHtmlPlot(sessionId: string, event: IShowHtmlUriEvent): void {
        // Get the most recent execution ID and code, if available.
        const executionId =
            this._recentExecutionIds.length > 0
                ? this._recentExecutionIds[this._recentExecutionIds.length - 1]
                : undefined;
        const code = executionId ? this._recentExecutions.get(executionId) : undefined;

        const plotClient = new HtmlPlotClient(sessionId, event, executionId, code);
        plotClient.metadata.html_uri = plotClient.uri.toString();
        this.registerNewPlotClient(plotClient);
    }

    /**
     * Adds or updates an HTML plot produced by a runtime output message.
     * Unlike UI-client HTML plots, runtime outputs carry stable message and
     * output IDs that must be preserved for `update_display_data` semantics.
     */
    addHtmlOutputPlot(
        sessionId: string,
        event: IShowHtmlUriEvent,
        message:
            | LanguageRuntimeOutputWithKind
            | LanguageRuntimeResultWithKind
            | LanguageRuntimeUpdateOutputWithKind,
    ): void {
        const behavior = this.getPlotsPaneBehavior(sessionId);
        if (!behavior.surface) {
            return;
        }
        const plotClient = new HtmlPlotClient(
            sessionId,
            event,
            message.parent_id,
            this._recentExecutions.get(message.parent_id),
        );
        plotClient.metadata.id = message.id || plotClient.metadata.id;
        plotClient.metadata.output_id = message.output_id;
        plotClient.metadata.execution_id = message.parent_id;
        plotClient.metadata.html_uri = plotClient.uri.toString();
        const session = this._sessionManager?.getSession(sessionId);
        if (session) {
            plotClient.metadata.origin = this._originForExecution(session, message.parent_id);
            plotClient.metadata.language = session.runtimeMetadata.languageId;
            this._rememberSurfacedPlot(plotClient.id, message, session);
            const cached = this._surfacedPlotMessages.get(plotClient.id);
            if (cached) {
                cached.htmlMetadata = { ...plotClient.metadata };
            }
        }

        const existingPlot = message.output_id
            ? this.getPlotForOutput(sessionId, message.output_id)
            : this._plots.find(
                  (plot) => plot.metadata.session_id === sessionId && plot.id === plotClient.id,
              );
        if (existingPlot) {
            if (existingPlot.id !== plotClient.id) {
                this._surfacedPlotMessages.delete(existingPlot.id);
            }
            this.replacePlot(existingPlot.id, plotClient, behavior.raisePane);
            return;
        }

        this.registerNewPlotClient(plotClient, behavior.raisePane);
    }

    /**
     * Gets a plot client instance by ID.
     */
    getPlotClient(id: string): PlotClientInstance | undefined {
        return this._plotClients.get(id);
    }

    /**
     * Dispose the service and clean up resources.
     */
    prepareForShutdown(): void {
        this._isShuttingDown = true;
        this._flushPlotMetadataPersistence();
    }

    dispose(): void {
        this._surfacedPlotMessages.clear();
        this._flushPlotMetadataPersistence();
        this._isShuttingDown = true;
        this._flushThumbnailPersistence(true);
        this._persistCachedPlotThumbnails = () => {}; // prevent further debounced writes
        this._storeSelectedSizingPolicy();
        this._storeCustomPlotSize();

        // Dispose all clients
        for (const client of this._plots.splice(0)) {
            this.unregisterPlotClient(client);
        }
        for (const id of [...this._editorPlotClients.keys()]) {
            this.removeEditorPlot(id);
        }
        this._plotClients.clear();

        // Dispose all disposables
        this._disposables.forEach((d) => d.dispose());
    }
}
