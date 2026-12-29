/*---------------------------------------------------------------------------------------------
 *  Language Runtime Data Explorer Client
 *  1:1 port from Positron's languageRuntimeDataExplorerClient.ts
 *--------------------------------------------------------------------------------------------*/

import { getErrorMessage, getErrorSummary, formatErrorForLogging } from '../../shared/errors';
import * as vscode from 'vscode';
import {
    BackendState,
    TableSchema,
    TableData,
    TableRowLabels,
    FormatOptions,
    ColumnSchema,
    ColumnSelection,
    ColumnFilter,
    RowFilter,
    ColumnSortKey,
    ColumnProfileRequest,
    ColumnProfileResult,
    FilterResult,
    ExportedData,
    ExportFormat,
    TableSelection,
    ArraySelection,
    SchemaUpdateEvent,
    DataUpdateEvent,
    SupportedFeatures,
    SupportStatus,
    SearchSchemaResult,
    SearchSchemaSortOrder,
    ConvertedCode,
    CodeSyntaxName,
    DatasetImportOptions,
    SetDatasetImportOptionsResult,
    IDataExplorerComm,
} from '../../runtime/comms/positronDataExplorerComm';

/**
 * Data explorer client status
 */
export enum DataExplorerClientStatus {
    Idle = 'idle',
    Computing = 'computing',
    Disconnected = 'disconnected',
    Error = 'error',
}

/**
 * Default disconnected state
 */
export const DATA_EXPLORER_DISCONNECTED_STATE: BackendState = {
    display_name: 'disconnected',
    table_shape: { num_rows: 0, num_columns: 0 },
    table_unfiltered_shape: { num_rows: 0, num_columns: 0 },
    has_row_labels: false,
    column_filters: [],
    row_filters: [],
    sort_keys: [],
    supported_features: {
        search_schema: {
            support_status: SupportStatus.Unsupported,
            supported_types: [],
        },
        set_column_filters: {
            support_status: SupportStatus.Unsupported,
            supported_types: [],
        },
        set_row_filters: {
            support_status: SupportStatus.Unsupported,
            supports_conditions: SupportStatus.Unsupported,
            supported_types: [],
        },
        get_column_profiles: {
            support_status: SupportStatus.Unsupported,
            supported_types: [],
        },
        set_sort_columns: { support_status: SupportStatus.Unsupported },
        export_data_selection: {
            support_status: SupportStatus.Unsupported,
            supported_formats: [],
        },
        convert_to_code: {
            support_status: SupportStatus.Unsupported,
            code_syntaxes: [],
        },
    },
};

/**
 * Default format options for data values
 */
const DEFAULT_DATA_FORMAT_OPTIONS: FormatOptions = {
    large_num_digits: 2,
    small_num_digits: 4,
    max_integral_digits: 7,
    max_value_length: 1000,
    thousands_sep: '',
};

/**
 * Default format options for profile values
 */
const DEFAULT_PROFILE_FORMAT_OPTIONS: FormatOptions = {
    large_num_digits: 2,
    small_num_digits: 4,
    max_integral_digits: 7,
    max_value_length: 1000,
    thousands_sep: ',',
};

const BACKEND_STATE_MAX_ATTEMPTS = 2;

/**
 * A data explorer client instance that wraps an IDataExplorerComm
 * and provides a high-level API for data explorer operations.
 */
export class DataExplorerClientInstance implements vscode.Disposable {
    private readonly _disposables: vscode.Disposable[] = [];
    private _status: DataExplorerClientStatus = DataExplorerClientStatus.Idle;
    private _cachedBackendState: BackendState | undefined;
    private _backendPromise: Promise<BackendState> | undefined;
    private _numPendingTasks = 0;
    private _disposed = false;
    private _closeNotified = false;
    private _refreshing = false;

    // Format options
    private readonly _dataFormatOptions = DEFAULT_DATA_FORMAT_OPTIONS;
    private readonly _profileFormatOptions = DEFAULT_PROFILE_FORMAT_OPTIONS;

    // Async task tracking for column profiles
    private readonly _asyncTasks = new Map<
        string,
        {
            resolve: (value: ColumnProfileResult[]) => void;
            reject: (reason: Error) => void;
            timeoutHandle: ReturnType<typeof setTimeout>;
            cancellationDisposable?: vscode.Disposable;
        }
    >();

    // Event emitters
    private readonly _onDidClose = new vscode.EventEmitter<void>();
    private readonly _onDidSchemaUpdate = new vscode.EventEmitter<SchemaUpdateEvent>();
    private readonly _onDidDataUpdate = new vscode.EventEmitter<DataUpdateEvent>();
    private readonly _onDidStatusUpdate = new vscode.EventEmitter<DataExplorerClientStatus>();
    private readonly _onDidUpdateBackendState = new vscode.EventEmitter<BackendState>();

    constructor(
        private readonly _comm: IDataExplorerComm & { refresh?(): Promise<void> },
        private readonly _logChannel: vscode.LogOutputChannel,
    ) {
        this._disposables.push(this._onDidClose);
        this._disposables.push(this._onDidSchemaUpdate);
        this._disposables.push(this._onDidDataUpdate);
        this._disposables.push(this._onDidStatusUpdate);
        this._disposables.push(this._onDidUpdateBackendState);

        // Typed backend events.
        this._disposables.push(
            this._comm.onDidSchemaUpdate(() => {
                if (this._refreshing) return;
                this._logChannel.debug('DataExplorerClientInstance: Schema update received');
                this.updateBackendState().then(() => {
                    this._onDidSchemaUpdate.fire({});
                });
            }),
        );
        this._disposables.push(
            this._comm.onDidDataUpdate(() => {
                if (this._refreshing) return;
                this._logChannel.debug('DataExplorerClientInstance: Data update received');
                this.updateBackendState().then(() => {
                    this._onDidDataUpdate.fire({});
                });
            }),
        );
        this._disposables.push(
            this._comm.onDidReturnColumnProfiles((event) => {
                this._logChannel.debug('DataExplorerClientInstance: Column profiles returned');

                const pending = this._asyncTasks.get(event.callback_id);
                if (pending) {
                    clearTimeout(pending.timeoutHandle);
                    pending.cancellationDisposable?.dispose();
                    this._asyncTasks.delete(event.callback_id);
                    if (event.error_message) {
                        pending.reject(new Error(event.error_message));
                    } else {
                        pending.resolve(event.profiles || []);
                    }
                }
            }),
        );
        this._disposables.push(
            this._comm.onDidClose(() => {
                this._notifyClosed();
            }),
        );
    }

    /**
     * Gets the client ID (comm_id)
     */
    get clientId(): string {
        return this._comm.clientId;
    }

    /**
     * Gets the identifier (alias for clientId)
     */
    get identifier(): string {
        return this.clientId;
    }

    /**
     * Gets the current cached backend state
     */
    get cachedBackendState(): BackendState | undefined {
        return this._cachedBackendState;
    }

    /**
     * Gets the current status
     */
    get status(): DataExplorerClientStatus {
        return this._status;
    }

    /** Search uses the same rounding rules as the visible data cells. */
    get dataFormatOptions(): FormatOptions {
        return this._dataFormatOptions;
    }

    get profileFormatOptions(): FormatOptions {
        return this._profileFormatOptions;
    }

    // =========================================================================
    // Events
    // =========================================================================

    readonly onDidClose = this._onDidClose.event;
    readonly onDidSchemaUpdate = this._onDidSchemaUpdate.event;
    readonly onDidDataUpdate = this._onDidDataUpdate.event;
    readonly onDidStatusUpdate = this._onDidStatusUpdate.event;
    readonly onDidUpdateBackendState = this._onDidUpdateBackendState.event;

    // =========================================================================
    // Public Methods
    // =========================================================================

    /**
     * Get the current backend state
     */
    async getBackendState(waitForCompletedTasks?: boolean): Promise<BackendState> {
        if (this._backendPromise) {
            return this._backendPromise;
        }
        if (this._cachedBackendState === undefined) {
            return this.updateBackendState(waitForCompletedTasks);
        }
        if (this._numPendingTasks > 0 && waitForCompletedTasks) {
            return this.updateBackendState(waitForCompletedTasks);
        }
        return this._cachedBackendState;
    }

    get supportsRefresh(): boolean {
        return (
            !this._disposed &&
            !this._closeNotified &&
            this._status !== DataExplorerClientStatus.Disconnected &&
            typeof this._comm.refresh === 'function'
        );
    }

    /** The editor serializes refresh with sort/filter edits and invalidates its caches afterwards. */
    async refresh(): Promise<void> {
        if (!this.supportsRefresh || !this._comm.refresh) {
            await this.updateBackendState();
            return;
        }

        const before = await this._runBackendTask(
            () => this._comm.getState(),
            () => DATA_EXPLORER_DISCONNECTED_STATE,
        );
        const sortColumns = await this.getSchema(before.sort_keys.map((key) => key.column_index));
        const names = new Map(
            sortColumns.columns.map((col) => [col.column_index, col.column_name]),
        );
        if (!this.supportsRefresh) return;

        // A driver may emit schema/data events as it rebuilds. Publish the final
        // state once, after restoring the user's view of the dataset.
        this._refreshing = true;
        let rebuilt = false;
        try {
            await this._comm.refresh();
            rebuilt = true;
            if (this.supportsRefresh && (before.sort_keys.length || before.row_filters.length)) {
                await this._restoreView(before, names);
            }
        } finally {
            this._refreshing = false;
            if (rebuilt && this.supportsRefresh) {
                // Do not reuse a state request issued against the old view.
                while (this._backendPromise) {
                    await this._backendPromise.catch(() => undefined);
                }
                await this.updateBackendState();
            }
        }
    }

    private async _restoreView(before: BackendState, names: Map<number, string>): Promise<void> {
        const required = new Set(names.values());
        for (const filter of before.row_filters) {
            if (filter.column_schema) required.add(filter.column_schema.column_name);
        }

        const columns = new Map<string, ColumnSchema>();
        if (required.size) {
            const state = await this._comm.getState();
            const count = state.table_unfiltered_shape.num_columns;
            // Avoid requesting a wide schema in a single message.
            for (
                let start = 0;
                start < count && required.size && this.supportsRefresh;
                start += 256
            ) {
                const indices = Array.from(
                    { length: Math.min(256, count - start) },
                    (_, i) => start + i,
                );
                for (const column of (await this.getSchema(indices)).columns) {
                    if (required.delete(column.column_name))
                        columns.set(column.column_name, column);
                }
            }
        }

        const keys: ColumnSortKey[] = [];
        for (const key of before.sort_keys) {
            const name = names.get(key.column_index);
            const column = name === undefined ? undefined : columns.get(name);
            if (column) keys.push({ ...key, column_index: column.column_index });
        }
        if (before.sort_keys.length) await this.setSortColumns(keys);
        if (!before.row_filters.length) return;

        const filters = before.row_filters.map((filter): RowFilter => {
            if (!filter.column_schema) return filter;
            const column = columns.get(filter.column_schema.column_name);
            if (!column) {
                return {
                    ...filter,
                    is_valid: false,
                    error_message: vscode.l10n.t('Column was removed'),
                };
            }
            const restored = { ...filter, column_schema: column };
            delete restored.is_valid;
            delete restored.error_message;
            return restored;
        });
        try {
            await this.setRowFilters(filters);
        } catch (error) {
            // A changed column type can invalidate the whole predicate. Keep
            // the expressions editable without applying an incompatible filter.
            const reason = getErrorMessage(error);
            try {
                await this.setRowFilters(
                    filters.map((filter) => ({
                        ...filter,
                        is_valid: false,
                        error_message: filter.error_message ?? reason,
                    })),
                );
            } catch {
                await this.setRowFilters([]);
                throw error;
            }
        }
    }

    /**
     * Force refresh of backend state
     */
    async updateBackendState(waitForCompletedTasks?: boolean): Promise<BackendState> {
        if (this._backendPromise) {
            return this._backendPromise;
        }

        if (this._numPendingTasks > 0 && waitForCompletedTasks) {
            await this._waitForPendingTasks();
        }

        const backendPromise = this._runBackendTask(
            () => this._requestBackendState(),
            () => DATA_EXPLORER_DISCONNECTED_STATE,
        );
        this._backendPromise = backendPromise;

        try {
            this._cachedBackendState = await backendPromise;

            if (this._cachedBackendState.connected === false) {
                if (this.status !== DataExplorerClientStatus.Disconnected) {
                    this._setStatus(DataExplorerClientStatus.Disconnected);
                }
            }

            this._onDidUpdateBackendState.fire(this._cachedBackendState);
            return this._cachedBackendState;
        } finally {
            // A rejected get_state request must not poison future refreshes.
            // Only clear the request that this invocation installed so a newer
            // request can never be removed by an older completion.
            if (this._backendPromise === backendPromise) {
                this._backendPromise = undefined;
            }
        }
    }

    /**
     * Get schema for specified columns
     */
    async getSchema(columnIndices: number[]): Promise<TableSchema> {
        if (columnIndices.length === 0) {
            return { columns: [] };
        }
        return this._runBackendTask(
            () => this._comm.getSchema(columnIndices),
            () => ({ columns: [] }),
        );
    }

    /**
     * Get data values for specified columns
     */
    async getDataValues(columns: ColumnSelection[]): Promise<TableData> {
        if (columns.length === 0) {
            return { columns: [] };
        }
        return this._runBackendTask(
            () => this._comm.getDataValues(columns, this._dataFormatOptions),
            () => ({ columns: [[]] }),
        );
    }

    /**
     * Get row labels
     */
    async getRowLabels(selection: ArraySelection): Promise<TableRowLabels> {
        return this._runBackendTask(
            () => this._comm.getRowLabels(selection, this._dataFormatOptions),
            () => ({ row_labels: [[]] }),
        );
    }

    /**
     * Set row filters
     */
    async setRowFilters(filters: RowFilter[]): Promise<FilterResult> {
        return this._runBackendTask(
            () => this._comm.setRowFilters(filters),
            () => ({ selected_num_rows: 0 }),
        );
    }

    /**
     * Set sort columns
     */
    async setSortColumns(sortKeys: ColumnSortKey[]): Promise<void> {
        return this._runBackendTask(
            () => this._comm.setSortColumns(sortKeys),
            () => {},
        );
    }

    /**
     * Set column filters
     */
    async setColumnFilters(filters: ColumnFilter[]): Promise<void> {
        return this._runBackendTask(
            () => this._comm.setColumnFilters(filters),
            () => {},
        );
    }

    /**
     * Search schema
     */
    async searchSchema(
        filters: ColumnFilter[],
        sortOrder: SearchSchemaSortOrder,
    ): Promise<SearchSchemaResult> {
        return this._runBackendTask(
            () => this._comm.searchSchema(filters, sortOrder),
            () => ({ matches: [] }),
        );
    }

    /**
     * Get column profiles (async with callback)
     */
    async getColumnProfiles(callbackId: string, profiles: ColumnProfileRequest[]): Promise<void> {
        if (profiles.length === 0) {
            return;
        }
        return this._runBackendTask(
            () => this._comm.getColumnProfiles(callbackId, profiles, this._profileFormatOptions),
            () => {},
        );
    }

    /**
     * Request column profiles and await results
     */
    async requestColumnProfiles(
        profiles: ColumnProfileRequest[],
        token?: vscode.CancellationToken,
    ): Promise<ColumnProfileResult[]> {
        if (
            profiles.length === 0 ||
            this._disposed ||
            this._status === DataExplorerClientStatus.Disconnected
        ) {
            return [];
        }
        if (token?.isCancellationRequested) {
            return [];
        }
        const callbackId = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
        const promise = new Promise<ColumnProfileResult[]>((resolve, reject) => {
            const timeoutMs = 60000;
            const timeoutHandle = setTimeout(() => {
                const pendingTask = this._asyncTasks.get(callbackId);
                if (!pendingTask) {
                    return;
                }

                pendingTask.cancellationDisposable?.dispose();
                this._asyncTasks.delete(callbackId);
                const timeoutSeconds = Math.round(timeoutMs / 100) / 10;
                reject(new Error(`get_column_profiles timed out after ${timeoutSeconds} seconds`));
            }, timeoutMs);

            const pendingTask: {
                resolve: (value: ColumnProfileResult[]) => void;
                reject: (reason: Error) => void;
                timeoutHandle: ReturnType<typeof setTimeout>;
                cancellationDisposable?: vscode.Disposable;
            } = { resolve, reject, timeoutHandle };
            this._asyncTasks.set(callbackId, pendingTask);
            pendingTask.cancellationDisposable = token?.onCancellationRequested(() => {
                if (this._asyncTasks.get(callbackId) !== pendingTask) {
                    return;
                }
                clearTimeout(timeoutHandle);
                pendingTask.cancellationDisposable?.dispose();
                this._asyncTasks.delete(callbackId);
                resolve([]);
            });

            if (token?.isCancellationRequested) {
                clearTimeout(timeoutHandle);
                pendingTask.cancellationDisposable?.dispose();
                this._asyncTasks.delete(callbackId);
                resolve([]);
            }
        });
        if (token?.isCancellationRequested) {
            return promise;
        }
        // The callback event owns completion. Waiting for the RPC acknowledgement
        // first would prevent cancellation from releasing a slow backend wait.
        void this.getColumnProfiles(callbackId, profiles).catch((error) => {
            const pendingTask = this._asyncTasks.get(callbackId);
            if (pendingTask) {
                clearTimeout(pendingTask.timeoutHandle);
                pendingTask.cancellationDisposable?.dispose();
                this._asyncTasks.delete(callbackId);
                pendingTask.reject(error instanceof Error ? error : new Error(String(error)));
            }
        });
        return this._runBackendTask(
            () => promise,
            () => [],
        );
    }

    /**
     * Export data selection
     */
    async exportDataSelection(
        selection: TableSelection,
        format: ExportFormat,
    ): Promise<ExportedData> {
        return this._runBackendTask(
            () => this._comm.exportDataSelection(selection, format),
            () => ({ data: '', format }),
        );
    }

    /**
     * Suggest a code syntax for converting the current view to code.
     */
    async suggestCodeSyntax(): Promise<CodeSyntaxName | undefined> {
        await this._ensureConvertToCodeSupported();
        return this._runBackendTask(
            () => this._comm.suggestCodeSyntax(),
            () => undefined,
        );
    }

    /**
     * Ask the backend to open a new standalone Data Explorer for this dataset.
     */
    async openDataExplorer(): Promise<void> {
        return this._comm.openDataExplorer();
    }

    /**
     * Convert current filters and sort keys to code in the selected syntax.
     */
    async convertToCode(desiredSyntax: CodeSyntaxName): Promise<ConvertedCode> {
        const state = await this.getBackendState(true);
        await this._ensureConvertToCodeSupported(state);

        const supportedSyntaxes = state.supported_features.convert_to_code.code_syntaxes;
        if (
            desiredSyntax &&
            supportedSyntaxes &&
            supportedSyntaxes.length > 0 &&
            !supportedSyntaxes.some(
                (syntax) => syntax.code_syntax_name === desiredSyntax.code_syntax_name,
            )
        ) {
            throw new Error(
                `Code syntax "${desiredSyntax.code_syntax_name}" is not supported by this backend.`,
            );
        }

        return this._runBackendTask(
            () =>
                this._comm.convertToCode(
                    state.column_filters,
                    state.row_filters,
                    state.sort_keys,
                    desiredSyntax,
                ),
            () => ({ converted_code: [''] }),
        );
    }

    /**
     * Set import options for file-based data sources.
     */
    async setDatasetImportOptions(
        options: DatasetImportOptions,
    ): Promise<SetDatasetImportOptionsResult> {
        return this._runBackendTask(
            () => this._comm.setDatasetImportOptions(options),
            () => ({
                error_message: 'The dataset is disconnected. File options were not changed.',
            }),
        );
    }

    /**
     * Get supported features
     */
    getSupportedFeatures(): SupportedFeatures {
        if (this._cachedBackendState === undefined) {
            return DATA_EXPLORER_DISCONNECTED_STATE.supported_features;
        }
        return this._cachedBackendState.supported_features;
    }

    dispose(): void {
        if (this._disposed) {
            return;
        }
        this._disposed = true;

        for (const [callbackId, pendingTask] of this._asyncTasks) {
            clearTimeout(pendingTask.timeoutHandle);
            pendingTask.cancellationDisposable?.dispose();
            pendingTask.reject(
                new Error('Data Explorer client disposed while waiting for column profiles.'),
            );
            this._asyncTasks.delete(callbackId);
        }
        // Notify owners before disposing our event emitters. In particular, the
        // Data Explorer service removes the corresponding instance from its
        // registry in response to this event.
        this._notifyClosed();
        this._disposables.forEach((d) => d.dispose());
        this._comm.closeClient();
        this._comm.dispose();
    }

    // =========================================================================
    // Private Methods
    // =========================================================================

    private _notifyClosed(): void {
        if (this._closeNotified) {
            return;
        }
        this._closeNotified = true;
        this._setStatus(DataExplorerClientStatus.Disconnected);
        this._onDidClose.fire();
    }

    private async _requestBackendState(): Promise<BackendState> {
        for (let attempt = 1; attempt <= BACKEND_STATE_MAX_ATTEMPTS; attempt++) {
            try {
                const state = await this._comm.getState();
                if (attempt > 1) {
                    this._logChannel.info(
                        `DataExplorerClientInstance: get_state recovered on attempt ${attempt}.`,
                    );
                }
                return state;
            } catch (error) {
                if (attempt === BACKEND_STATE_MAX_ATTEMPTS) {
                    throw error;
                }
                this._logChannel.warn(
                    `DataExplorerClientInstance: get_state attempt ${attempt}/${BACKEND_STATE_MAX_ATTEMPTS} failed: ${getErrorSummary(error)}; retrying. ` +
                        `details=${formatErrorForLogging(error)}`,
                );
            }
        }

        throw new Error('Data Explorer get_state retry loop exited unexpectedly.');
    }

    private async _runBackendTask<T>(
        task: () => Promise<T>,
        disconnectedResult: () => T,
    ): Promise<T> {
        if (this._status === DataExplorerClientStatus.Disconnected) {
            return disconnectedResult();
        }

        this._numPendingTasks += 1;
        this._setStatus(DataExplorerClientStatus.Computing);

        try {
            return await task();
        } finally {
            this._numPendingTasks -= 1;
            if (
                this._numPendingTasks === 0 &&
                !this._disposed &&
                !this._closeNotified &&
                this.status !== DataExplorerClientStatus.Disconnected
            ) {
                this._setStatus(DataExplorerClientStatus.Idle);
            }
        }
    }

    private _setStatus(status: DataExplorerClientStatus): void {
        this._status = status;
        this._onDidStatusUpdate.fire(status);
    }

    private async _waitForPendingTasks(timeoutMs: number = 30000): Promise<void> {
        await new Promise<void>((resolve, reject) => {
            let disposable: vscode.Disposable | undefined;
            const timeoutHandle = setTimeout(() => {
                disposable?.dispose();
                const timeoutSeconds = Math.round(timeoutMs / 100) / 10;
                reject(
                    new Error(
                        `Waiting for pending tasks timed out after ${timeoutSeconds} seconds`,
                    ),
                );
            }, timeoutMs);

            disposable = this.onDidStatusUpdate((status) => {
                if (status !== DataExplorerClientStatus.Idle) {
                    return;
                }

                disposable?.dispose();
                clearTimeout(timeoutHandle);
                resolve();
            });
        });
    }

    private async _ensureConvertToCodeSupported(backendState?: BackendState): Promise<void> {
        const state = backendState ?? (await this.getBackendState());
        if (state.supported_features.convert_to_code.support_status === SupportStatus.Unsupported) {
            throw new Error('Code syntax conversion is not supported by this backend.');
        }
    }
}
