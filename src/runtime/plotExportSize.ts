import * as vscode from 'vscode';
import type { PlotClientInstance } from './PlotClientInstance';
import { PlotRenderFormat, PlotUnit } from './comms/positronPlotComm';
import { PlotsConfiguration } from './plotsConfiguration';
import type { IPlotSize } from './sizingPolicy';

export const pages: Record<string, IPlotSize> = {
    Letter: { width: 8.5, height: 11 },
    Legal: { width: 8.5, height: 14 },
    A4: { width: 8.27, height: 11.69 },
    A5: { width: 5.83, height: 8.27 },
    A6: { width: 4.13, height: 5.83 },
    '4 × 6': { width: 4, height: 6 },
    '5 × 7': { width: 5, height: 7 },
    '6 × 8': { width: 6, height: 8 },
};

export function plotPixelsPerInch(plot: PlotClientInstance): number {
    const ppi = plot.lastRender?.pixelsPerInch;
    return ppi && Number.isFinite(ppi) && ppi > 0
        ? ppi
        : plot.metadata.language === 'python'
          ? 100
          : 96;
}

function toPixels(size: IPlotSize, factor: number): IPlotSize {
    return { width: Math.round(size.width * factor), height: Math.round(size.height * factor) };
}

function parseSize(value: string, inches: boolean): IPlotSize | undefined {
    const match = /^\s*(\d+(?:\.\d{1,2})?)\s*[x×]\s*(\d+(?:\.\d{1,2})?)\s*$/i.exec(value);
    if (!match) return;
    const width = Number(match[1]);
    const height = Number(match[2]);
    const valid = (n: number) =>
        inches ? n >= 1 && n <= 100 : Number.isInteger(n) && n >= 100 && n <= 10000;
    return valid(width) && valid(height) ? { width, height } : undefined;
}

async function askSize(title: string, initial: IPlotSize, inches: boolean) {
    const value = await vscode.window.showInputBox({
        title,
        prompt: inches
            ? vscode.l10n.t('Width x height in inches')
            : vscode.l10n.t('Width x height in logical pixels'),
        value: `${initial.width} x ${initial.height}`,
        validateInput: (text) =>
            parseSize(text, inches)
                ? undefined
                : inches
                  ? vscode.l10n.t(
                        'Enter dimensions from 1 to 100 inches with up to two decimal places.',
                    )
                  : vscode.l10n.t('Enter whole dimensions from 100 to 10000 pixels.'),
    });
    return value === undefined ? undefined : parseSize(value, inches);
}

interface ExportPreferences {
    resolution?: number;
    pdfSize?: IPlotSize & { preset: string };
}

async function askPage(
    title: string,
    pixels: IPlotSize | undefined,
    ppi: number,
    previous?: ExportPreferences['pdfSize'],
) {
    const divisor = pixels ? Math.max(ppi, pixels.width / 100, pixels.height / 100) : ppi;
    const round = (px: number) => Math.round((px / divisor) * 100) / 100;
    const pane =
        pixels && round(pixels.width) >= 1 && round(pixels.height) >= 1
            ? { width: round(pixels.width), height: round(pixels.height) }
            : { width: 7, height: 5 };
    const choices = [
        { label: vscode.l10n.t('Plot pane'), preset: 'pane', size: pane },
        ...Object.entries(pages).map(([label, size]) => ({ label, preset: label, size })),
        { label: vscode.l10n.t('Custom dimensions'), preset: 'custom', size: undefined },
    ];
    const preferred = choices.findIndex((item) => item.preset === previous?.preset);
    if (preferred > 0) choices.unshift(...choices.splice(preferred, 1));
    const choice = await vscode.window.showQuickPick(
        choices.map((item) => ({
            ...item,
            description: item.size
                ? vscode.l10n.t('{0} × {1} inches', item.size.width, item.size.height)
                : undefined,
        })),
        { title, placeHolder: vscode.l10n.t('PDF page size') },
    );
    if (!choice) return;
    const { preset, size } = choice;
    if (!size) {
        const custom = await askSize(title, previous?.preset === 'custom' ? previous : pane, true);
        return custom && { ...custom, preset };
    }
    const { width, height } = size;
    const orientationSize = previous?.preset === preset && preset !== 'pane' ? previous : pane;
    const landscape = { label: vscode.l10n.t('Landscape'), horizontal: true };
    const portrait = { label: vscode.l10n.t('Portrait'), horizontal: false };
    const orientation = await vscode.window.showQuickPick(
        orientationSize.width >= orientationSize.height
            ? [landscape, portrait]
            : [portrait, landscape],
        { title, placeHolder: vscode.l10n.t('Page orientation') },
    );
    if (!orientation) return;
    return orientation.horizontal === width >= height
        ? { width, height, preset }
        : { width: height, height: width, preset };
}

export function exportResolutions(configured: unknown): number[] {
    const valid = Array.isArray(configured)
        ? configured.filter((n): n is number => typeof n === 'number' && n > 0 && n <= 10)
        : [];
    return valid.length ? [...new Set(valid)].sort((a, b) => a - b) : [1, 2, 3];
}

async function askResolution(title: string, ratio: number, size: IPlotSize | undefined) {
    const choices = exportResolutions(
        vscode.workspace.getConfiguration().get(PlotsConfiguration.saveResolutions),
    );
    const preferred = choices.find((value) => value >= ratio) ?? choices[choices.length - 1];
    const items = [preferred, ...choices.filter((value) => value !== preferred)].map((value) => {
        const pixels = size && toPixels(size, value);
        return {
            label: `${value}×`,
            value,
            description: pixels ? `${pixels.width} × ${pixels.height} px` : undefined,
        };
    });
    const result = await vscode.window.showQuickPick(items, {
        title,
        placeHolder: vscode.l10n.t('Image resolution'),
    });
    return result?.value;
}

export async function renderPlotForExport(
    plot: PlotClientInstance,
    format: PlotRenderFormat,
    title: string,
    previous: ExportPreferences = {},
): Promise<({ uri: string } & ExportPreferences) | undefined> {
    const intrinsic = await plot.getIntrinsicSize().catch(() => undefined);
    const ppi = plotPixelsPerInch(plot);
    const native = intrinsic && toPixels(intrinsic, intrinsic.unit === PlotUnit.Inches ? ppi : 1);
    const pixels = plot.lastRender?.size ?? native;
    if (format === PlotRenderFormat.Pdf) {
        const pdfSize = await askPage(title, pixels, ppi, previous.pdfSize);
        if (!pdfSize) return;
        const { width, height } = pdfSize;
        const render = await plot.renderForExport(toPixels(pdfSize, ppi), 1, format, {
            width,
            height,
        });
        return { uri: render.uri, pdfSize };
    }

    const mode = intrinsic
        ? await vscode.window.showQuickPick(
              [
                  { label: vscode.l10n.t('Custom dimensions'), intrinsic: false },
                  { label: vscode.l10n.t('Intrinsic size'), intrinsic: true },
              ],
              { title },
          )
        : { intrinsic: false };
    if (!mode) return;
    const size = mode.intrinsic
        ? undefined
        : await askSize(title, pixels ?? { width: 800, height: 600 }, false);
    if (!mode.intrinsic && !size) return;
    const ratio =
        format === PlotRenderFormat.Svg
            ? 1
            : await askResolution(
                  title,
                  previous.resolution ?? plot.lastRender?.pixel_ratio ?? 1,
                  size ?? native,
              );
    if (ratio === undefined) return;
    const render = await plot.renderForExport(size, ratio, format);
    return format === PlotRenderFormat.Svg
        ? { uri: render.uri }
        : { uri: render.uri, resolution: ratio };
}
