export type {
    LspTunnelOpenParams,
    LspTunnelOpenResult,
    LspTunnelKey,
    LspTunnelMessage,
    LspTunnelState,
    LspTunnelOpenDocument,
    LspTunnelConfigurationChanged,
    LspTunnelAvailabilityChanged,
} from '../../../src/shared/lspTunnel';

export const LspTunnelMethods = {
    open: 'lspTunnel/open',
    send: 'lspTunnel/send',
    close: 'lspTunnel/close',
    message: 'lspTunnel/message',
    state: 'lspTunnel/state',
    openDocument: 'lspTunnel/openDocument',
    configurationChanged: 'lspTunnel/configurationChanged',
    availabilityChanged: 'lspTunnel/availabilityChanged',
} as const;

export interface SessionInfo {
    id: string;
    name: string;
    runtimeName: string;
    languageId?: string;
    sessionMode: 'console' | 'notebook' | 'background';
    createdTimestamp: number;
    state:
        | 'uninitialized'
        | 'starting'
        | 'ready'
        | 'busy'
        | 'offline'
        | 'interrupting'
        | 'restarting'
        | 'exiting'
        | 'exited'
        | 'disconnected';
    runtimeState:
        | 'uninitialized'
        | 'starting'
        | 'ready'
        | 'busy'
        | 'offline'
        | 'interrupting'
        | 'restarting'
        | 'exiting'
        | 'exited'
        | 'disconnected';
    runtimePath?: string;
    runtimeDisplayPath?: string;
    runtimeVersion?: string;
    runtimeSource?: string;
    base64EncodedIconSvg?: string;
    promptActive: boolean;
    runtimeAttached: boolean;
}

export interface ConsoleSettings {
    tabsEnabled?: boolean;
    inlineSuggestions?: import('../../../src/rpc/webview/console').ConsoleInlineSuggestions;
    scrollbackSize: number;
    fontFamily: string;
    fontSize: number;
    lineHeight: number;
    fontLigatures: string;
    fontVariations: string;
    fontWeight: string;
    letterSpacing: number;
    showResourceMonitor: boolean;
    promptWhenIncomplete: boolean;
    sashSize: number;
}

export interface VariablesInstanceInfo {
    sessionId: string;
    state: 'uninitialized' | 'opening' | 'connected' | 'closing' | 'closed';
    status: 'idle' | 'busy' | 'disconnected';
    grouping: 'none' | 'kind' | 'size';
    sorting: 'name' | 'size' | 'recent';
    filterText: string;
    highlightRecent: boolean;
}

export interface VariableEntry {
    type: 'group' | 'item' | 'overflow';
    id?: string;
    title?: string;
    isExpanded?: boolean;
    indentLevel?: number;
    path?: string[];
    displayName?: string;
    displayValue?: string;
    displayType?: string;
    size?: number;
    kind?: string;
    hasChildren?: boolean;
    hasViewer?: boolean;
    isRecent?: boolean;
    updatedTime?: number;
    overflowValues?: number;
}

export type DataExplorerLayout = 'SummaryOnLeft' | 'SummaryOnRight';

export interface DataExplorerSchemaColumn {
    column_name: string;
    column_label?: string;
    column_index: number;
    type_name: string;
    type_display:
        | 'boolean'
        | 'string'
        | 'date'
        | 'datetime'
        | 'time'
        | 'interval'
        | 'object'
        | 'array'
        | 'struct'
        | 'unknown'
        | 'floating'
        | 'integer'
        | 'decimal';
    description?: string;
}

export interface DataExplorerBackendState {
    global_search_rows_scanned?: number;
    total_num_rows?: number;
    display_name: string;
    table_shape: {
        num_rows: number;
        num_columns: number;
    };
    table_unfiltered_shape: {
        num_rows: number;
        num_columns: number;
    };
    has_row_labels: boolean;
    column_filters: unknown[];
    row_filters: unknown[];
    sort_keys: Array<{
        column_index: number;
        ascending: boolean;
    }>;
    supported_features: {
        search_schema: {
            support_status: 'unsupported' | 'supported';
            supported_types: unknown[];
        };
        set_column_filters: {
            support_status: 'unsupported' | 'supported';
            supported_types: unknown[];
        };
        set_row_filters: {
            support_status: 'unsupported' | 'supported';
            supports_conditions: 'unsupported' | 'supported';
            supported_types: unknown[];
        };
        get_column_profiles: {
            support_status: 'unsupported' | 'supported';
            supported_types: unknown[];
        };
        set_sort_columns: {
            support_status: 'unsupported' | 'supported';
        };
        export_data_selection: {
            support_status: 'unsupported' | 'supported';
            supported_formats: Array<'csv' | 'tsv' | 'html'>;
        };
        convert_to_code: {
            support_status: 'unsupported' | 'supported';
            code_syntaxes?: Array<{
                code_syntax_name: string;
            }>;
        };
    };
    connected?: boolean;
    error_message?: string;
    __ark_file_options?: {
        supportsFileOptions?: boolean;
        fileHasHeaderRow?: boolean;
        availableSheets?: string[];
        selectedSheet?: string;
        supportsOpenAsSpreadsheet?: boolean;
    };
    __ark_window_state?: {
        inNewWindow?: boolean;
    };
}

export const SessionMethods = {
    list: 'session/list',
    create: 'session/create',
    stop: 'session/stop',
    restart: 'session/restart',
    switch: 'session/switch',
    rename: 'session/rename',
    listOutputChannels: 'session/listOutputChannels',
    showOutputChannel: 'session/showOutputChannel',
    info: 'session/info',
} as const;

export const ConsoleMethods = {
    getInputDraft: 'console/getInputDraft',
    applyInputEdit: 'console/applyInputEdit',
    inputDraftChanged: 'console/inputDraftChanged',
    submissionStateChanged: 'console/submissionStateChanged',
    isComplete: 'console/isComplete',
    submitCode: 'console/submitCode',
    cancelCompletenessCheck: 'console/cancelCompletenessCheck',
    cancelSubmission: 'console/cancelSubmission',
    execute: 'console/execute',
    interrupt: 'console/interrupt',
    writeClipboardText: 'console/writeClipboardText',
    clearConsole: 'console/clearConsole',
    toggleWordWrap: 'console/toggleWordWrap',
    toggleTrace: 'console/toggleTrace',
    replyPrompt: 'console/replyPrompt',
    getInlineSuggestions: 'console/getInlineSuggestions',
    setTabsEnabled: 'console/setTabsEnabled',
    getSettings: 'console/getSettings',
    setShowResourceMonitor: 'console/setShowResourceMonitor',
    requestFullState: 'console/requestFullState',
    findCommand: 'console/findCommand',
    contextKeysChanged: 'console/contextKeysChanged',
    revealExecution: 'console/revealExecution',
    clear: 'console/clear',
    restoreState: 'console/restoreState',
    runtimeChanges: 'console/runtimeChanges',
    runErrorSuggestion: 'console/runErrorSuggestion',
    sessionMetadataChanged: 'console/sessionMetadataChanged',
    focusInput: 'console/focusInput',
    pasteText: 'console/pasteText',
    selectAll: 'console/selectAll',
    historyNavigateUp: 'console/historyNavigateUp',
    historyNavigateDown: 'console/historyNavigateDown',
    historyClear: 'console/historyClear',
    setPendingCode: 'console/setPendingCode',
    pendingInputChanged: 'console/pendingInputChanged',
    historyAdd: 'console/historyAdd',
    settingsChanged: 'console/settingsChanged',
    resourceUsage: 'console/resourceUsage',
    resourceUsageSnapshot: 'console/resourceUsageSnapshot',
    resourceUsageSnapshotAck: 'console/resourceUsageSnapshotAck',
    themeChanged: 'console/themeChanged',
    languageSupportAssetsChanged: 'console/languageSupportAssetsChanged',
    runtimeStartupPhase: 'console/runtimeStartupPhase',
    requestWorkspaceTrust: 'console/requestWorkspaceTrust',
    setWidthInChars: 'console/setWidthInChars',
    openExternal: 'console/openExternal',
    openFile: 'console/openFile',
    ready: 'console/ready',
} as const;

export const VariablesMethods = {
    ready: 'variables/ready',
    instanceStarted: 'variables/instanceStarted',
    instanceStopped: 'variables/instanceStopped',
    activeInstanceChanged: 'variables/activeInstanceChanged',
    entriesChanged: 'variables/entriesChanged',
    listEntries: 'variables/listEntries',
    refresh: 'variables/refresh',
    setActiveSession: 'variables/setActiveSession',
    setGrouping: 'variables/setGrouping',
    setSorting: 'variables/setSorting',
    setFilter: 'variables/setFilter',
    setHighlightRecent: 'variables/setHighlightRecent',
    expandGroup: 'variables/expandGroup',
    collapseGroup: 'variables/collapseGroup',
    expandItem: 'variables/expandItem',
    collapseItem: 'variables/collapseItem',
    formatForClipboard: 'variables/formatForClipboard',
    clear: 'variables/clear',
    view: 'variables/view',
    getMemoryUsage: 'variables/getMemoryUsage',
    memoryUsageUpdated: 'variables/memoryUsageUpdated',
    memoryUsageEnabledChanged: 'variables/memoryUsageEnabledChanged',
    openMemorySettings: 'variables/openMemorySettings',
} as const;

export const PlotsMethods = {
    ready: 'plots/ready',
    locatePoint: 'plots/locatePoint',
    list: 'plots/list',
    render: 'plots/render',
    getCachedRender: 'plots/getCachedRender',
    claimHtmlPlot: 'plots/claimHtmlPlot',
    releaseHtmlPlot: 'plots/releaseHtmlPlot',
    layoutHtmlPlot: 'plots/layoutHtmlPlot',
    getHistoryState: 'plots/getHistoryState',
    getDarkFilterMode: 'plots/getDarkFilterMode',
    getPreferredEditorTarget: 'plots/getPreferredEditorTarget',
    select: 'plots/select',
    selectZoom: 'plots/selectZoom',
    selectDarkFilterMode: 'plots/selectDarkFilterMode',
    selectSizingPolicy: 'plots/selectSizingPolicy',
    getIntrinsicSize: 'plots/getIntrinsicSize',
    setCustomSize: 'plots/setCustomSize',
    clear: 'plots/clear',
    delete: 'plots/delete',
    openInEditor: 'plots/openInEditor',
    openInNewWindow: 'plots/openInNewWindow',
    openGalleryInNewWindow: 'plots/openGalleryInNewWindow',
    revealInConsole: 'plots/revealInConsole',
    runCodeAgain: 'plots/runCodeAgain',
    activateConsoleSession: 'plots/activateConsoleSession',
    openOriginFile: 'plots/openOriginFile',
    openDarkFilterSettings: 'plots/openDarkFilterSettings',
    closeAuxPanel: 'plots/closeAuxPanel',
    save: 'plots/save',
    renderForCopy: 'plots/renderForCopy',
    copy: 'plots/copy',
    added: 'plots/added',
    selectedChanged: 'plots/selectedChanged',
    sizingPolicyChanged: 'plots/sizingPolicyChanged',
    historyPolicyChanged: 'plots/historyPolicyChanged',
    historyPositionChanged: 'plots/historyPositionChanged',
    darkFilterModeChanged: 'plots/darkFilterModeChanged',
    plotStateChanged: 'plots/plotStateChanged',
    renderCompleted: 'plots/renderCompleted',
    updated: 'plots/updated',
    htmlPlotStateChanged: 'plots/htmlPlotStateChanged',
    zoomChanged: 'plots/zoomChanged',
    viewportChanged: 'plots/viewportChanged',
    cleared: 'plots/cleared',
    removed: 'plots/removed',
} as const;

export const ViewerMethods = {
    getDefaultOpenTarget: 'viewer/getDefaultOpenTarget',
    open: 'viewer/open',
    navigate: 'viewer/navigate',
    navigateBack: 'viewer/navigateBack',
    navigateForward: 'viewer/navigateForward',
    reload: 'viewer/reload',
    clear: 'viewer/clear',
    openInBrowser: 'viewer/openInBrowser',
    openInEditor: 'viewer/openInEditor',
    openInNewWindow: 'viewer/openInNewWindow',
    interrupt: 'viewer/interrupt',
    show: 'viewer/show',
    updateNavState: 'viewer/updateNavState',
    updateInterruptState: 'viewer/updateInterruptState',
} as const;

export const HelpMethods = {
    state: 'help/state',
    styles: 'help/styles',
    navigate: 'help/navigate',
    navigateBackward: 'help/navigateBackward',
    navigateForward: 'help/navigateForward',
    openHistory: 'help/openHistory',
    showWelcome: 'help/showWelcome',
    find: 'help/find',
    scroll: 'help/scroll',
    complete: 'help/complete',
    executeCommand: 'help/executeCommand',
    copySelection: 'help/copySelection',
    themeChanged: 'help/themeChanged',
} as const;

export const DataExplorerMethods = {
    ready: 'dataExplorer/ready',
    visibilityChanged: 'dataExplorer/visibilityChanged',
    initialize: 'dataExplorer/initialize',
    metadata: 'dataExplorer/metadata',
    schema: 'dataExplorer/schema',
    data: 'dataExplorer/data',
    backendState: 'dataExplorer/backendState',
    loading: 'dataExplorer/loading',
    error: 'dataExplorer/error',
    copy: 'dataExplorer/copy',
    copyTableData: 'dataExplorer/copyTableData',
    exportData: 'dataExplorer/exportData',
    moveToNewWindow: 'dataExplorer/moveToNewWindow',
    convertToCode: 'dataExplorer/convertToCode',
    openAsPlaintext: 'dataExplorer/openAsPlaintext',
    openAsSpreadsheet: 'dataExplorer/openAsSpreadsheet',
    toggleFileOptions: 'dataExplorer/toggleFileOptions',
    runConvertToCode: 'dataExplorer/runConvertToCode',
    applyFileOptions: 'dataExplorer/applyFileOptions',
    requestConvertToCodePreview: 'dataExplorer/requestConvertToCodePreview',
    setLayout: 'dataExplorer/setLayout',
    setSummaryCollapsed: 'dataExplorer/setSummaryCollapsed',
    setSummaryWidth: 'dataExplorer/setSummaryWidth',
    setSelection: 'dataExplorer/setSelection',
    focusChanged: 'dataExplorer/focusChanged',
    focus: 'dataExplorer/focus',
    requestData: 'dataExplorer/requestData',
    requestSchema: 'dataExplorer/requestSchema',
    searchSchema: 'dataExplorer/searchSchema',
    requestColumnProfiles: 'dataExplorer/requestColumnProfiles',
    cancelColumnProfiles: 'dataExplorer/cancelColumnProfiles',
    refresh: 'dataExplorer/refresh',
    sort: 'dataExplorer/sort',
    clearSort: 'dataExplorer/clearSort',
    clearFilters: 'dataExplorer/clearFilters',
    setSearch: 'dataExplorer/setSearch',
    addFilter: 'dataExplorer/addFilter',
    updateFilter: 'dataExplorer/updateFilter',
    removeFilter: 'dataExplorer/removeFilter',
    copyToClipboard: 'dataExplorer/copyToClipboard',
    layoutChanged: 'dataExplorer/layoutChanged',
    summaryCollapsedChanged: 'dataExplorer/summaryCollapsedChanged',
    summaryWidthChanged: 'dataExplorer/summaryWidthChanged',
    selectionChanged: 'dataExplorer/selectionChanged',
    summarySchema: 'dataExplorer/summarySchema',
    columnProfiles: 'dataExplorer/columnProfiles',
    dataInvalidated: 'dataExplorer/dataInvalidated',
    convertToCodePreview: 'dataExplorer/convertToCodePreview',
    showColumnContextMenu: 'dataExplorer/showColumnContextMenu',
    showRowContextMenu: 'dataExplorer/showRowContextMenu',
    showCellContextMenu: 'dataExplorer/showCellContextMenu',
    close: 'dataExplorer/close',
} as const;

export const PlotEditorMethods = {
    ready: 'plotEditor/ready',
    setContent: 'plotEditor/setContent',
    selectSizingPolicy: 'plotEditor/selectSizingPolicy',
    render: 'plotEditor/render',
    save: 'plotEditor/save',
    copy: 'plotEditor/copy',
    close: 'plotEditor/close',
    setImage: 'plotEditor/setImage',
    renderResult: 'plotEditor/renderResult',
    state: 'plotEditor/state',
    selectZoom: 'plotEditor/selectZoom',
} as const;
