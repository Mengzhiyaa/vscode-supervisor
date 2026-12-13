import * as vscode from 'vscode';
import { decodeImageDataUri, imageExtension, imageFileName } from '../shared/imageDataUri';
import type { PlotClientInstance } from './PlotClientInstance';
import { PlotRenderFormat } from './comms/positronPlotComm';
import { renderPlotForExport } from './plotExportSize';
import { decodeImageDataUrl } from './imageDataUrl';

/** Export settings never change the plot's display sizing policy or cached image. */
export async function saveDynamicPlot(plot: PlotClientInstance): Promise<vscode.Uri | undefined> {
    const format = await vscode.window.showQuickPick(
        [
            { label: 'PNG', format: PlotRenderFormat.Png },
            { label: 'SVG', format: PlotRenderFormat.Svg },
            { label: 'JPEG', format: PlotRenderFormat.Jpeg },
            { label: 'PDF', format: PlotRenderFormat.Pdf },
            { label: 'TIFF', format: PlotRenderFormat.Tiff },
        ],
        {
            title: vscode.l10n.t('Export Plot'),
            placeHolder: vscode.l10n.t('Select the export format'),
        },
    );
    if (!format) {
        return undefined;
    }
    const data = await renderPlotForExport(plot, format.format, vscode.l10n.t('Export Plot'));
    if (!data) return undefined;
    if (format.format !== PlotRenderFormat.Pdf) {
        return savePlotImage(data, `plot-${plot.id}`, plot.metadata.suggested_file_name);
    }
    const pdf = decodeImageDataUrl(data);
    if (pdf.mimeType !== 'application/pdf') {
        throw new Error(vscode.l10n.t('The runtime did not return a PDF plot.'));
    }
    const uri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(
            imageFileName('image/pdf', `plot-${plot.id}`, plot.metadata.suggested_file_name),
        ),
        filters: { PDF: ['pdf'] },
    });
    if (uri) {
        await vscode.workspace.fs.writeFile(uri, pdf.bytes);
    }
    return uri;
}

/** Cancellation returns undefined; decoding and filesystem errors reach the caller. */
export async function savePlotImage(
    data: string,
    fallbackName: string,
    suggestedFileName?: string,
): Promise<vscode.Uri | undefined> {
    const image = decodeImageDataUri(data);
    const extension = imageExtension(image.mimeType);
    const uri = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(imageFileName(image.mimeType, fallbackName, suggestedFileName)),
        filters: { [`${extension.toUpperCase()} Image`]: [extension] },
    });
    if (uri) {
        await vscode.workspace.fs.writeFile(uri, image.bytes);
    }
    return uri;
}

/** The public VS Code clipboard API cannot write image bytes. */
export async function offerPlotImageExport(save: () => Promise<unknown>): Promise<string> {
    const message = vscode.l10n.t('Image clipboard is not available in this environment.');
    const action = vscode.l10n.t('Save Plot');
    if ((await vscode.window.showWarningMessage(message, action)) === action) {
        await save();
    }
    return message;
}
