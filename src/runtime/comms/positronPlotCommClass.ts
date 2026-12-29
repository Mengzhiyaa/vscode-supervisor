/*---------------------------------------------------------------------------------------------
 *  Copyright (C) 2024-2025 Posit Software, PBC. All rights reserved.
 *  Licensed under the Elastic License 2.0. See LICENSE.txt for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { JsonRpcErrorCode, PositronBaseComm, PositronCommOptions } from './positronBaseComm';
import { RuntimeClientInstance } from '../RuntimeClientInstance';
import {
    IntrinsicSize,
    PlotMetadata,
    PlotRenderFormat,
    PlotResult,
    PlotSize,
    PlotUnit,
    UpdateEvent,
    ShowEvent,
    PlotBackendRequest,
} from './positronPlotComm';

/**
 * PositronPlotComm is a comm interface for plot communication.
 * This class extends PositronBaseComm and provides typed RPC methods
 * for plot-related operations.
 *
 * Matches Positron's auto-generated PositronPlotComm class.
 */
export class PositronPlotCommClass extends PositronBaseComm {
    /**
     * Event that fires when the plot has been updated on the backend.
     */
    public readonly onDidUpdate: vscode.Event<UpdateEvent>;

    /**
     * Event that fires when the plot should be shown.
     */
    public readonly onDidShow: vscode.Event<ShowEvent>;

    constructor(
        instance: RuntimeClientInstance,
        options?: PositronCommOptions<PlotBackendRequest>,
    ) {
        super(instance, options);

        // Create event emitters for plot events
        this.onDidUpdate = this.createEventEmitter<UpdateEvent>('update', ['pre_render']);
        this.onDidShow = this.createEventEmitter<ShowEvent>('show', ['pre_render']);
    }

    /**
     * Get the intrinsic size of a plot, if known.
     *
     * The intrinsic size of a plot is the size at which a plot would be if
     * no size constraints were applied by Positron.
     *
     * @returns The intrinsic size of a plot, if known
     */
    getIntrinsicSize(): Promise<IntrinsicSize | undefined> {
        return this.performRpc('get_intrinsic_size', [], []);
    }

    /**
     * Get metadata for the plot
     *
     * @returns The plot's metadata
     */
    async getMetadata(): Promise<PlotMetadata> {
        return this.performRpc<PlotMetadata>('get_metadata', [], []);
    }

    /**
     * Render a plot
     *
     * Requests a plot to be rendered. The plot data is returned in a
     * base64-encoded string.
     *
     * @param size The requested size of the plot. If not provided, the plot
     *   will be rendered at its intrinsic size.
     * @param pixelRatio The pixel ratio of the display device
     * @param format The requested plot format
     * @param preview Whether this is a one-off export.
     *
     * @returns A rendered plot
     */
    async render(
        size: PlotSize | undefined,
        pixelRatio: number,
        format: PlotRenderFormat,
        preview = false,
        inches?: PlotSize,
    ): Promise<PlotResult> {
        // Keep the logical pixel size for older backends without unit support.
        const requested = inches
            ? { ...inches, unit: PlotUnit.Inches }
            : size && { ...size, unit: PlotUnit.Pixels };
        try {
            return await this.performRpc<PlotResult>(
                'render',
                preview
                    ? ['size', 'pixel_ratio', 'format', 'preview']
                    : ['size', 'pixel_ratio', 'format'],
                preview ? [requested, pixelRatio, format, true] : [requested, pixelRatio, format],
            );
        } catch (error) {
            if (
                (!size && !preview) ||
                !error ||
                typeof error !== 'object' ||
                !('code' in error) ||
                error.code !== JsonRpcErrorCode.InvalidParams
            ) {
                throw error;
            }
        }
        return this.performRpc<PlotResult>(
            'render',
            ['size', 'pixel_ratio', 'format'],
            [size, pixelRatio, format],
        );
    }
}
