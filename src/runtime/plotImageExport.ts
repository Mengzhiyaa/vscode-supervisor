import * as vscode from 'vscode';
import { decodeImageDataUri, imageExtension, imageFileName } from '../shared/imageDataUri';
import type { PlotClientInstance } from './PlotClientInstance';
import { PlotRenderFormat } from './comms/positronPlotComm';
import { decodeImageDataUrl } from './imageDataUrl';

export async function pickPlotFormat(previous?: string): Promise<PlotRenderFormat | undefined> {
    const formats = Object.values(PlotRenderFormat);
    const preferred = formats.find((format) => format === previous) ?? PlotRenderFormat.Png;
    const choices = [preferred, ...formats.filter((format) => format !== preferred)];
    const item = await vscode.window.showQuickPick(
        choices.map((format) => ({ label: format.toUpperCase(), format })),
        {
            title: vscode.l10n.t('Export Plot'),
            placeHolder: vscode.l10n.t('Select the export format'),
        },
    );
    return item?.format;
}

function saveTarget(filename: string, directory?: vscode.Uri) {
    return directory ? vscode.Uri.joinPath(directory, filename) : vscode.Uri.file(filename);
}

export async function saveRenderedPlot(
    plot: PlotClientInstance,
    data: string,
    format: PlotRenderFormat,
    directory?: vscode.Uri,
): Promise<vscode.Uri | undefined> {
    if (format !== PlotRenderFormat.Pdf) {
        return savePlotImage(data, `plot-${plot.id}`, plot.metadata.suggested_file_name, directory);
    }
    const pdf = decodeImageDataUrl(data);
    if (pdf.mimeType !== 'application/pdf') {
        throw new Error(vscode.l10n.t('The runtime did not return a PDF plot.'));
    }
    const uri = await vscode.window.showSaveDialog({
        defaultUri: saveTarget(
            imageFileName('image/pdf', `plot-${plot.id}`, plot.metadata.suggested_file_name),
            directory,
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
    directory?: vscode.Uri,
): Promise<vscode.Uri | undefined> {
    const image = decodeImageDataUri(data);
    const extension = imageExtension(image.mimeType);
    const uri = await vscode.window.showSaveDialog({
        defaultUri: saveTarget(
            imageFileName(image.mimeType, fallbackName, suggestedFileName),
            directory,
        ),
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
