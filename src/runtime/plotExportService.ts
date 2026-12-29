import * as vscode from 'vscode';
import type { MessageConnection } from 'vscode-jsonrpc/node';
import {
    PlotExportDefaultsRequest,
    PlotExportRequest,
    type PlotExportDefaults,
    type PlotExportOptions,
} from '../rpc/webview/plots';
import { createReloadPersistentState, type EphemeralMemento } from './ephemeralState';
import { PlotRenderFormat, PlotUnit } from './comms/positronPlotComm';
import { exportResolutions, pages, plotPixelsPerInch, renderPlotForExport } from './plotExportSize';
import { PlotsConfiguration } from './plotsConfiguration';
import { pickPlotFormat, savePlotImage, saveRenderedPlot } from './plotImageExport';
import type { PlotClientInstance } from './PlotClientInstance';

interface SaveChoices {
    directory?: string;
    format?: PlotExportOptions['format'];
    resolution?: number;
    locked?: boolean;
    pdfSize?: PlotExportDefaults['pdfSize'];
}

const storageKey = 'plots.export.v1';

function resolutions() {
    return exportResolutions(
        vscode.workspace.getConfiguration().get(PlotsConfiguration.saveResolutions),
    );
}

function isDimension(value: number, pdf: boolean) {
    return (
        Number.isFinite(value) &&
        (pdf
            ? value >= 1 && value <= 100 && Math.round(value * 100) / 100 === value
            : Number.isInteger(value) && value >= 100 && value <= 10000)
    );
}

/** Shares export preferences across the gallery and editors, scoped to this workspace and app run. */
export class PlotExportService {
    private readonly storage?: EphemeralMemento;
    private choices: SaveChoices;

    constructor(workspace?: vscode.Memento) {
        this.storage = workspace && createReloadPersistentState(workspace);
        this.choices = this.storage?.get<SaveChoices>(storageKey) ?? {};
    }

    register(
        connection: MessageConnection,
        resolve: (id: string) => PlotClientInstance | undefined,
    ) {
        const get = (id: string) => {
            const plot = resolve(id);
            if (!plot) throw new Error(vscode.l10n.t('Plot not found'));
            return plot;
        };
        connection.onRequest(PlotExportDefaultsRequest.type, ({ plotId }) =>
            this.defaults(get(plotId)),
        );
        connection.onRequest(PlotExportRequest.type, async ({ plotId, options, action }) => {
            const plot = get(plotId);
            if (
                !options ||
                typeof options.intrinsic !== 'boolean' ||
                typeof options.locked !== 'boolean' ||
                typeof options.preset !== 'string' ||
                !['custom', 'pane', ...Object.keys(pages)].includes(options.preset)
            ) {
                throw new Error(vscode.l10n.t('Invalid export settings.'));
            }
            const format = options.format as PlotRenderFormat;
            const pdf = format === PlotRenderFormat.Pdf;
            const vector = pdf || format === PlotRenderFormat.Svg;
            if (
                !['save', 'preview', 'copy'].includes(action) ||
                !Object.values(PlotRenderFormat).includes(format) ||
                (action === 'copy' && format !== PlotRenderFormat.Png) ||
                (!vector && !resolutions().includes(options.resolution)) ||
                (options.intrinsic
                    ? pdf || !plot.intrinsicSize
                    : !isDimension(options.width, pdf) || !isDimension(options.height, pdf))
            ) {
                throw new Error(vscode.l10n.t('Invalid export settings.'));
            }
            const { width, height } = options;
            const factor = pdf ? plotPixelsPerInch(plot) : 1;
            const size = options.intrinsic
                ? undefined
                : { width: Math.round(width * factor), height: Math.round(height * factor) };
            const preview = action === 'preview';
            // Bound automatic preview work while preserving the requested logical layout.
            const ratio =
                preview && size
                    ? Math.min(1, 1600 / Math.max(size.width, size.height))
                    : preview || vector
                      ? 1
                      : options.resolution;
            const render = await plot.renderForExport(
                size,
                ratio,
                preview ? PlotRenderFormat.Png : format,
                pdf && !preview ? { width, height } : undefined,
            );
            if (resolve(plotId) !== plot) throw new Error(vscode.l10n.t('Plot not found'));
            if (action !== 'save') return render.uri;

            const directory = await this.lastDirectory();
            const uri = await saveRenderedPlot(plot, render.uri, format, directory);
            if (!uri) return null;
            await this.rememberSave(uri, {
                format,
                locked: options.locked,
                ...(!vector && { resolution: ratio }),
                ...(pdf && { pdfSize: { width, height, preset: options.preset } }),
            });
            void vscode.window.showInformationMessage(
                vscode.l10n.t('Plot exported to {0}', uri.fsPath),
            );
            return uri.fsPath;
        });
    }

    async saveDynamic(plot: PlotClientInstance): Promise<vscode.Uri | undefined> {
        const format = await pickPlotFormat(this.choices.format);
        if (!format) return;
        const result = await renderPlotForExport(
            plot,
            format,
            vscode.l10n.t('Export Plot'),
            this.choices,
        );
        if (!result) return;
        const { uri: data, ...preferences } = result;
        const uri = await saveRenderedPlot(plot, data, format, await this.lastDirectory());
        if (uri) await this.rememberSave(uri, { format, ...preferences });
        return uri;
    }

    async saveImage(data: string, fallbackName: string, suggestedName?: string) {
        const uri = await savePlotImage(
            data,
            fallbackName,
            suggestedName,
            await this.lastDirectory(),
        );
        // Static images do not offer a format choice.
        if (uri) await this.rememberSave(uri, {});
        return uri;
    }

    private async rememberSave(uri: vscode.Uri, choices: SaveChoices) {
        this.choices = {
            ...this.choices,
            ...choices,
            directory: vscode.Uri.joinPath(uri, '..').toString(),
        };
        try {
            await this.storage?.update(storageKey, this.choices);
        } catch {
            // Saving preferences must not turn a successful export into a failed one.
        }
    }

    private async lastDirectory() {
        if (!this.choices.directory) return undefined;
        try {
            const directory = vscode.Uri.parse(this.choices.directory);
            if ((await vscode.workspace.fs.stat(directory)).type & vscode.FileType.Directory)
                return directory;
        } catch {
            // The previously selected folder may have been removed or unmounted.
        }
        return undefined;
    }

    private async defaults(plot: PlotClientInstance): Promise<PlotExportDefaults> {
        const intrinsic = await plot.getIntrinsicSize().catch(() => undefined);
        const ppi = plotPixelsPerInch(plot);
        const factor = intrinsic?.unit === PlotUnit.Inches ? ppi : 1;
        const native = intrinsic && {
            width: Math.round(intrinsic.width * factor),
            height: Math.round(intrinsic.height * factor),
        };
        const pane = plot.lastRender?.size ?? native ?? { width: 800, height: 600 };
        const choices = resolutions();
        const preferred = this.choices.resolution ?? plot.lastRender?.pixel_ratio ?? 1;
        const resolution =
            choices.find((value) => value >= preferred) ?? choices[choices.length - 1];
        return {
            native,
            pane,
            pages,
            ppi,
            resolutions: choices,
            pdfSize: this.choices.pdfSize,
            options: {
                width: pane.width,
                height: pane.height,
                format: this.choices.format ?? 'png',
                resolution,
                intrinsic: false,
                locked: this.choices.locked ?? true,
                preset: 'pane',
            },
        };
    }
}
