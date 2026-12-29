/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2024-2025 Posit Software, PBC. All rights reserved.
 *  Licensed under the Elastic License 2.0. See LICENSE.txt for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import type { IPlotSize } from './sizingPolicy';
import { PlotRenderFormat, type IntrinsicSize, type PlotMetadata } from './comms/positronPlotComm';

/**
 * The type of operation being queued.
 * Matches Positron's OperationType enum.
 */
export enum OperationType {
    Render = 'render',
    GetIntrinsicSize = 'get_intrinsic_size',
    GetMetadata = 'get_metadata',
}

/**
 * The result of a plot operation.
 * Matches Positron's PlotOperationResult type.
 */
export type PlotOperationResult = IRenderedPlot | IntrinsicSize | PlotMetadata | undefined;

/**
 * A rendered plot.
 * Matches Positron's IRenderedPlot interface.
 */
export interface IRenderedPlot {
    /** Format is part of the render cache key. */
    format?: PlotRenderFormat;
    /** The size of the plot, in logical pixels, if known */
    size?: IPlotSize;

    /** The pixel ratio of the device for which the plot was rendered */
    pixel_ratio: number;

    /** The plot's image URI. The URI includes the plot itself as a base64-encoded string. */
    uri: string;

    /** The time to render the plot. */
    renderTimeMs: number;
    pixelsPerInch?: number;
}

/**
 * A request to perform an operation on a plot (render or get intrinsic size).
 * Matches Positron's PlotOperationRequest interface.
 */
export interface PlotOperationRequest {
    /** Identifies the display surface whose queued renders may be superseded. */
    owner?: object;
    /** Export requests are not superseded by viewport renders. */
    preview?: boolean;
    /** Exact PDF page dimensions. size remains the legacy logical pixel fallback. */
    inches?: IPlotSize;
    /**
     * The type of operation to perform.
     */
    type: OperationType;

    /**
     * For render operations: the size of the plot, in logical pixels.
     * If undefined, the plot will be rendered at its intrinsic size, if known.
     * For intrinsic size operations: not used.
     */
    size?: IPlotSize;

    /** For render operations: the pixel ratio of the device for which the plot was rendered */
    pixel_ratio?: number;

    /** For render operations: the format of the plot */
    format?: PlotRenderFormat;
}

/**
 * A request to render a plot.
 * Matches Positron's RenderRequest interface.
 */
export interface RenderRequest {
    /**
     * The size of the plot, in logical pixels. If undefined, the plot will be rendered at its
     * intrinsic size, if known.
     */
    size?: IPlotSize;

    /** The pixel ratio of the device for which the plot was rendered */
    pixel_ratio: number;

    /** The format of the plot */
    format: PlotRenderFormat;
}

/**
 * A deferred promise that can be resolved or rejected externally.
 * Matches VS Code's DeferredPromise pattern.
 */
class DeferredPromise<T> {
    public readonly p: Promise<T>;
    private _resolve!: (value: T) => void;
    private _reject!: (reason?: any) => void;
    private _isSettled = false;

    constructor() {
        this.p = new Promise<T>((resolve, reject) => {
            this._resolve = resolve;
            this._reject = reject;
        });
    }

    get isSettled(): boolean {
        return this._isSettled;
    }

    complete(value: T): void {
        if (!this._isSettled) {
            this._isSettled = true;
            this._resolve(value);
        }
    }

    error(err: Error): void {
        if (!this._isSettled) {
            this._isSettled = true;
            this._reject(err);
        }
    }

    cancel(): void {
        if (!this._isSettled) {
            this._isSettled = true;
            this._reject(new Error('Canceled'));
        }
    }
}

/**
 * A deferred plot operation request. Used to track the state of an operation request
 * that hasn't been fulfilled; mostly a thin wrapper over a `DeferredPromise` that
 * includes the original operation request.
 *
 * Matches Positron's DeferredPlotOperation class.
 */
export class DeferredPlotOperation {
    private readonly deferred: DeferredPromise<PlotOperationResult>;

    constructor(public readonly operationRequest: PlotOperationRequest) {
        this.deferred = new DeferredPromise<PlotOperationResult>();
    }

    /**
     * Whether the operation request has been completed in some way (either by
     * completing successfully, or by being cancelled or errored).
     */
    get isComplete(): boolean {
        return this.deferred.isSettled;
    }

    /**
     * Cancel the operation request.
     */
    cancel(): void {
        this.deferred.cancel();
    }

    /**
     * Report an error to the operation request.
     */
    error(err: Error): void {
        this.deferred.error(err);
    }

    /**
     * Complete the operation request.
     */
    complete(result: PlotOperationResult): void {
        this.deferred.complete(result);
    }

    get promise(): Promise<PlotOperationResult> {
        return this.deferred.p;
    }
}

/**
 * A deferred render request. Used to track the state of a render request that
 * hasn't been fulfilled; mostly a thin wrapper over a `DeferredPromise` that
 * includes the original render request.
 *
 * Matches Positron's DeferredRender class.
 */
export class DeferredRender {
    private readonly deferred: DeferredPromise<IRenderedPlot>;

    constructor(
        public readonly renderRequest: RenderRequest,
        public readonly options: {
            inches?: IPlotSize;
            preview?: boolean;
            owner?: object;
            onStart?: () => void;
        } = {},
    ) {
        this.deferred = new DeferredPromise<IRenderedPlot>();
    }

    /**
     * Whether the render request has been completed in some way (either by
     * completing successfully, or by being cancelled or errored).
     */
    get isComplete(): boolean {
        return this.deferred.isSettled;
    }

    /**
     * Cancel the render request.
     */
    cancel(): void {
        this.deferred.cancel();
    }

    /**
     * Report an error to the render request.
     */
    error(err: Error): void {
        this.deferred.error(err);
    }

    /**
     * Complete the render request.
     */
    complete(plot: IRenderedPlot): void {
        this.deferred.complete(plot);
    }

    get promise(): Promise<IRenderedPlot> {
        return this.deferred.p;
    }
}

/**
 * Interface for plot comm that can perform RPC operations.
 * Matches the interface expected by PositronPlotRenderQueue.
 */
export interface IPlotComm {
    readonly clientId: string;
    onDidClose: vscode.Event<void>;
    render(
        size: IPlotSize | undefined,
        pixelRatio: number,
        format: PlotRenderFormat,
        preview?: boolean,
        inches?: IPlotSize,
    ): Promise<{
        data: string;
        mime_type: string;
        pixels_per_inch?: number | null;
    }>;
    getIntrinsicSize(): Promise<IntrinsicSize | undefined>;
    getMetadata(): Promise<PlotMetadata>;
}

/**
 * Queued operation wrapper.
 * Matches Positron's QueuedOperation class.
 */
export class QueuedOperation {
    constructor(
        public readonly operation: DeferredPlotOperation,
        public readonly comm: IPlotComm,
        public readonly onStart?: () => void,
    ) {}
}

/**
 * Queued render wrapper.
 * Matches Positron's QueuedRender class.
 */
export class QueuedRender {
    constructor(
        public readonly render: DeferredRender,
        public readonly comm: IPlotComm,
    ) {}
}

/**
 * Runtime state enum matching Positron's RuntimeState.
 */
export enum RuntimeState {
    Uninitialized = 'uninitialized',
    Initializing = 'initializing',
    Starting = 'starting',
    Ready = 'ready',
    Idle = 'idle',
    Busy = 'busy',
    Exiting = 'exiting',
    Exited = 'exited',
    Offline = 'offline',
}

/**
 * Interface for a runtime session that can provide state information.
 */
export interface IRuntimeSession {
    readonly sessionId: string;
    getRuntimeState(): RuntimeState;
    onDidChangeRuntimeState: vscode.Event<RuntimeState>;
}

/**
 * Pad base64 string to ensure proper decoding.
 * Matches Positron's padBase64 function.
 */
function padBase64(data: string): string {
    const padding = data.length % 4;
    if (padding > 0) {
        return data + '='.repeat(4 - padding);
    }
    return data;
}

/**
 * This class manages a queue of plot operations (rendering and intrinsic size
 * requests) for a given runtime session.
 *
 * We queue the plot operations to ensure that only one operation is performed
 * at a time; otherwise, operations such as generating a batch of plots in a
 * loop can result in multiple plots all trying to render at once, which can
 * result in some of them timing out.
 *
 * Matches Positron's PositronPlotRenderQueue class (569 lines).
 */
export class PositronPlotRenderQueue implements vscode.Disposable {
    private readonly _queue: QueuedOperation[] = [];
    private _isProcessing = false;
    private _activeOperation: QueuedOperation | undefined;
    private _disposed = false;
    private readonly _disposables: vscode.Disposable[] = [];

    /**
     * Map of comm close listeners, keyed by comm client ID. This ensures we only
     * register one listener per comm and can clean them up properly.
     */
    private readonly _commCloseListeners = new Map<string, vscode.Disposable>();

    /**
     * Output channel for logging.
     */
    private readonly _outputChannel: vscode.LogOutputChannel;

    constructor(private readonly _session: IRuntimeSession) {
        this._outputChannel = vscode.window.createOutputChannel(
            `Plot Render Queue [${_session.sessionId}]`,
            { log: true },
        );
        this._disposables.push(this._outputChannel);

        this.trace(`Initializing`);

        this._disposables.push(
            this._session.onDidChangeRuntimeState((state) => {
                if (state === RuntimeState.Idle || state === RuntimeState.Ready) {
                    if (this._queue.length > 0) {
                        this.trace(`Runtime ready, processing queue.`);
                        this.processQueue();
                    }
                } else if (state === RuntimeState.Exited) {
                    if (this._activeOperation) {
                        this._activeOperation.operation.cancel();
                        this.trace(
                            `Runtime exited, cancelling active operation: ` +
                                `${JSON.stringify(this._activeOperation.operation.operationRequest)} ` +
                                `(${this._activeOperation.comm.clientId})`,
                        );
                        this._activeOperation = undefined;
                        this._isProcessing = false;
                    }
                    this._queue.forEach((queuedOperation) => {
                        queuedOperation.operation.cancel();
                        this.trace(
                            `Runtime exited, cancelling operation: ` +
                                `${JSON.stringify(queuedOperation.operation.operationRequest)} (${queuedOperation.comm.clientId})`,
                        );
                    });
                    this._queue.length = 0;
                    this.cleanupUnusedCloseListeners();
                }
            }),
        );
    }

    /**
     * Queue a plot operation request.
     *
     * @param request The operation request to queue
     * @param comm The comm to use for the operation
     */
    public queueOperation(
        request: PlotOperationRequest,
        comm: IPlotComm,
        onStart?: () => void,
    ): DeferredPlotOperation {
        const deferredOperation = new DeferredPlotOperation(request);
        if (this._disposed) {
            deferredOperation.cancel();
            return deferredOperation;
        }
        this._queue.push(new QueuedOperation(deferredOperation, comm, onStart));

        // Ensure we have a close listener for this comm
        this.ensureCommCloseListener(comm);

        this.trace(
            `Received request for ${request.type} operation: ` +
                JSON.stringify(request) +
                ` (${comm.clientId}); queue length: ${this._queue.length})`,
        );

        // If the session is idle or ready, start processing the queue.
        const state = this._session.getRuntimeState();
        if (state === RuntimeState.Idle || state === RuntimeState.Ready) {
            this.processQueue();
        }
        return deferredOperation;
    }

    /**
     * Queue a render request.
     *
     * @param deferredRender The render request to queue
     * @param comm The comm to use for the operation
     */
    public queue(deferredRender: DeferredRender, comm: IPlotComm): DeferredRender {
        // Supersede only renders belonging to this display surface.
        if (!deferredRender.options.preview) {
            this.cancelExistingOperations(comm, OperationType.Render, deferredRender.options.owner);
        }

        // Convert render request to operation request for unified handling
        const operationRequest: PlotOperationRequest = {
            type: OperationType.Render,
            preview: deferredRender.options.preview,
            inches: deferredRender.options.inches,
            owner: deferredRender.options.owner,
            size: deferredRender.renderRequest.size,
            pixel_ratio: deferredRender.renderRequest.pixel_ratio,
            format: deferredRender.renderRequest.format,
        };

        const deferredOperation = this.queueOperation(
            operationRequest,
            comm,
            deferredRender.options.onStart,
        );

        // A surface may close or accept a kernel pre-render before its queued RPC starts.
        const cancelPendingOperation = () => {
            if (!deferredOperation.isComplete) {
                deferredOperation.cancel();
            }
        };
        void deferredRender.promise.then(cancelPendingOperation, cancelPendingOperation);

        // Bridge the operation result to the render result
        deferredOperation.promise
            .then((result) => {
                if (result && typeof result === 'object' && 'uri' in result) {
                    deferredRender.complete(result as IRenderedPlot);
                } else {
                    deferredRender.error(new Error('Invalid render result'));
                }
            })
            .catch((err) => {
                deferredRender.error(err);
            });

        return deferredRender;
    }

    /**
     * Queue an intrinsic size request.
     *
     * @param comm The comm to use for the operation
     */
    public queueIntrinsicSizeRequest(comm: IPlotComm): Promise<IntrinsicSize | undefined> {
        // Cancel any existing intrinsic size requests for the same plot
        this.cancelExistingOperations(comm, OperationType.GetIntrinsicSize);

        const operationRequest: PlotOperationRequest = {
            type: OperationType.GetIntrinsicSize,
        };

        const deferredOperation = this.queueOperation(operationRequest, comm);
        return deferredOperation.promise.then((result) => {
            if (result === null) {
                return undefined; // No intrinsic size available
            } else if (
                result === undefined ||
                (typeof result === 'object' && 'width' in result && 'height' in result)
            ) {
                return result as IntrinsicSize | undefined;
            } else {
                throw new Error('Invalid intrinsic size result');
            }
        });
    }

    /**
     * Queue a metadata request.
     *
     * @param comm The comm to use for the operation
     */
    public queueMetadataRequest(comm: IPlotComm): Promise<PlotMetadata> {
        // Cancel any existing metadata requests for the same plot
        this.cancelExistingOperations(comm, OperationType.GetMetadata);

        const operationRequest: PlotOperationRequest = {
            type: OperationType.GetMetadata,
        };

        const deferredOperation = this.queueOperation(operationRequest, comm);
        return deferredOperation.promise.then((result) => {
            if (result && typeof result === 'object' && 'name' in result && 'kind' in result) {
                return result as PlotMetadata;
            } else {
                throw new Error('Invalid metadata result');
            }
        });
    }

    /**
     * Cancel existing operations in the queue for the same plot and operation
     * type.  Used to avoid unnecessary work, e.g. when a new render request is
     * made before the previous one has started processing.
     *
     * @param comm The comm to match against
     * @param operationType The type of operation to cancel
     * @param owner The display surface owning render operations
     */
    private cancelExistingOperations(
        comm: IPlotComm,
        operationType: OperationType,
        owner?: object,
    ): void {
        // Iterate through the queue in reverse order to safely remove items
        for (let i = this._queue.length - 1; i >= 0; i--) {
            const queuedOperation = this._queue[i];

            // Check if this is the same plot and operation type
            if (
                queuedOperation.comm.clientId === comm.clientId &&
                !queuedOperation.operation.operationRequest.preview &&
                (operationType !== OperationType.Render ||
                    queuedOperation.operation.operationRequest.owner === owner) &&
                queuedOperation.operation.operationRequest.type === operationType
            ) {
                // Cancel the operation
                queuedOperation.operation.cancel();

                // Remove it from the queue
                this._queue.splice(i, 1);

                this.trace(
                    `Cancelled existing ${operationType} operation for plot ${comm.clientId}`,
                );
            }
        }
    }

    /**
     * Process the operation queue. If an operation is already in progress, this will
     * do nothing.
     */
    private processQueue(): void {
        if (this._disposed) {
            return;
        }

        // The active operation is outside _queue. An empty queue must not
        // release the session lock while that operation is still running.
        if (this._isProcessing) {
            return;
        }

        // Nothing to do if the queue is empty.
        if (this._queue.length === 0) {
            this._isProcessing = false;
            // Clean up any unused close listeners when queue is empty
            this.cleanupUnusedCloseListeners();
            return;
        }

        const runtimeState = this._session.getRuntimeState();
        if (runtimeState !== RuntimeState.Idle && runtimeState !== RuntimeState.Ready) {
            return;
        }

        this._isProcessing = true;
        let nextOperation = this._queue.shift();
        while (nextOperation?.operation.isComplete) {
            nextOperation = this._queue.shift();
        }
        const queuedOperation = nextOperation;
        if (!queuedOperation) {
            this._isProcessing = false;
            this.cleanupUnusedCloseListeners();
            return;
        }
        this._activeOperation = queuedOperation;
        queuedOperation.onStart?.();

        this.trace(
            `Processing ${queuedOperation.operation.operationRequest.type} request: ` +
                `${JSON.stringify(queuedOperation.operation.operationRequest)} ` +
                `(${queuedOperation.comm.clientId}); queue length: ${this._queue.length})`,
        );

        // Record the time that the operation started
        const startedTime = Date.now();
        const operationRequest = queuedOperation.operation.operationRequest;

        if (operationRequest.type === OperationType.Render) {
            // Handle render operation
            queuedOperation.comm
                .render(
                    operationRequest.size,
                    operationRequest.pixel_ratio!,
                    operationRequest.format!,
                    operationRequest.preview,
                    operationRequest.inches,
                )
                .then((response) => {
                    // The render was successful; record the render time
                    const finishedTime = Date.now();
                    const renderTimeMs = finishedTime - startedTime;

                    // The server returned a rendered plot image; save it and resolve the promise
                    const uri = `data:${response.mime_type};base64,${padBase64(response.data)}`;
                    const renderResult: IRenderedPlot = {
                        size: operationRequest.size,
                        pixel_ratio: operationRequest.pixel_ratio!,
                        format: operationRequest.format,
                        uri,
                        renderTimeMs,
                        pixelsPerInch: response.pixels_per_inch ?? undefined,
                    };
                    queuedOperation.operation.complete(renderResult);
                })
                .catch((err) => {
                    queuedOperation.operation.error(err);
                })
                .finally(() => {
                    this.finishOperation(queuedOperation);
                });
        } else if (operationRequest.type === OperationType.GetIntrinsicSize) {
            // Handle intrinsic size operation
            queuedOperation.comm
                .getIntrinsicSize()
                .then((intrinsicSize) => {
                    queuedOperation.operation.complete(intrinsicSize);
                })
                .catch((err) => {
                    // Handle the error
                    queuedOperation.operation.error(err);
                })
                .finally(() => {
                    this.finishOperation(queuedOperation);
                });
        } else if (operationRequest.type === OperationType.GetMetadata) {
            // Handle metadata operation
            queuedOperation.comm
                .getMetadata()
                .then((metadata) => {
                    queuedOperation.operation.complete(metadata);
                })
                .catch((err) => {
                    // Handle the error
                    queuedOperation.operation.error(err);
                })
                .finally(() => {
                    this.finishOperation(queuedOperation);
                });
        } else {
            // Unknown operation type
            queuedOperation.operation.error(
                new Error(`Unknown operation type: ${operationRequest.type}`),
            );
            this.finishOperation(queuedOperation);
        }
    }

    private finishOperation(operation: QueuedOperation): void {
        if (this._activeOperation !== operation) {
            return;
        }
        this._activeOperation = undefined;
        this._isProcessing = false;
        this.processQueue();
    }

    /**
     * Emit a trace log message for the render queue.
     *
     * @param message The message to log
     */
    private trace(message: string): void {
        this._outputChannel.trace(message);
    }

    /**
     * Ensure that a close listener is registered for the given comm.
     *
     * @param comm The comm to register a close listener for
     */
    private ensureCommCloseListener(comm: IPlotComm): void {
        const clientId = comm.clientId;

        // If we already have a listener for this comm, don't register another
        if (this._commCloseListeners.has(clientId)) {
            return;
        }

        // Register a close listener for this comm
        const closeListener = comm.onDidClose(() => {
            this.cancelOperationsForClosedComm(clientId);
            // Clean up the listener from our map
            this._commCloseListeners.delete(clientId);
        });
        this._commCloseListeners.set(clientId, closeListener);
    }

    /**
     * Cancel all pending operations for a comm that has closed.
     *
     * @param clientId The client ID of the comm that closed
     */
    private cancelOperationsForClosedComm(clientId: string): void {
        let cancelledCount = 0;

        if (this._activeOperation?.comm.clientId === clientId) {
            this._activeOperation.operation.cancel();
            this._activeOperation = undefined;
            this._isProcessing = false;
            cancelledCount++;
        }

        // Iterate through the queue in reverse order to safely remove items
        for (let i = this._queue.length - 1; i >= 0; i--) {
            const queuedOperation = this._queue[i];

            // Check if this operation belongs to the closed comm
            if (queuedOperation.comm.clientId === clientId) {
                // Cancel the operation
                queuedOperation.operation.cancel();

                // Remove it from the queue
                this._queue.splice(i, 1);
                cancelledCount++;
            }
        }

        if (cancelledCount > 0) {
            this.trace(`Cancelled ${cancelledCount} operations for closed comm ${clientId}`);
        }
        this.processQueue();
    }

    /**
     * Clean up close listeners for comms that no longer have any operations in the queue.
     * This helps prevent memory leaks by removing unnecessary listeners.
     */
    private cleanupUnusedCloseListeners(): void {
        // Get all comm client IDs that currently have operations in the queue
        const activeCommIds = new Set(this._queue.map((op) => op.comm.clientId));
        if (this._activeOperation) {
            activeCommIds.add(this._activeOperation.comm.clientId);
        }

        // Find close listeners for comms that are no longer in the queue
        const unusedListeners: string[] = [];
        for (const [clientId] of this._commCloseListeners) {
            if (!activeCommIds.has(clientId)) {
                unusedListeners.push(clientId);
            }
        }

        // Dispose and remove unused listeners
        for (const clientId of unusedListeners) {
            const listener = this._commCloseListeners.get(clientId);
            if (listener) {
                listener.dispose();
                this._commCloseListeners.delete(clientId);
            }
        }
    }

    /**
     * Dispose the render queue and clean up resources.
     */
    dispose(): void {
        if (this._disposed) {
            return;
        }
        this._disposed = true;

        this._activeOperation?.operation.cancel();
        this._activeOperation = undefined;
        this._isProcessing = false;

        // Cancel any remaining operations in the queue
        for (const queuedOperation of this._queue) {
            queuedOperation.operation.cancel();
        }
        this._queue.length = 0;

        // Dispose all close listeners
        for (const [clientId, listener] of this._commCloseListeners) {
            listener.dispose();
            this.trace(`Cleaned up close listener for comm ${clientId}`);
        }
        this._commCloseListeners.clear();

        // Dispose other resources
        this._disposables.forEach((d) => d.dispose());
    }
}
