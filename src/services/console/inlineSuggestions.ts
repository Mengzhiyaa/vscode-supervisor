import * as vscode from 'vscode';
import type { ILanguageStatementRangeProvider } from '../../api';
import type { ConsoleInlineSuggestions } from '../../rpc/webview/console';
import type { InputHistoryEntry } from './executionHistoryService';

const week = 7 * 24 * 60 * 60 * 1000;
const followInterval = 10 * 60 * 1000;

export function suggestFromHistory(
    history: readonly InputHistoryEntry[],
    prefix: string,
    options: ConsoleInlineSuggestions,
    sessionStart: number,
    now = Date.now(),
): string[] {
    const predict = prefix.trim().length < options.minCharacters;
    if (
        options.mode === 'off' ||
        (predict && (!options.suggestNextCommand || history.at(-1)?.failed))
    ) {
        return [];
    }
    const entries = history.filter((entry) => !entry.failed);
    const last = entries.at(-1)?.input.trimEnd();
    if (!last) return [];

    const candidates = new Map<
        string,
        {
            text: string;
            recent: boolean;
            score: number;
            follows: number;
            count: number;
            order: number;
        }
    >();
    let total = 0;
    let previous: InputHistoryEntry | undefined;
    let previousWeight = 0;
    for (const entry of entries) {
        const text = entry.input.trimEnd();
        const weight = 2 ** (-Math.max(0, now - entry.when) / week);
        let follow = 0;
        if (previous && previous.input.trimEnd() === last && text !== last) {
            total += previousWeight;
            if (entry.when - previous.when <= followInterval) follow = previousWeight;
        }
        previous = entry;
        previousWeight = weight;
        if (
            text.length <= prefix.length ||
            !text.startsWith(prefix) ||
            text.split('\n').length > options.maxLines
        )
            continue;

        const candidate = candidates.get(text) ?? {
            text,
            recent: false,
            score: 0,
            follows: 0,
            count: 0,
            order: candidates.size,
        };
        candidate.recent ||= entry.when >= sessionStart;
        candidate.score += weight + 3 * follow;
        candidate.follows += follow;
        if (follow > 0) candidate.count++;
        candidates.set(text, candidate);
    }
    const ranked = [...candidates.values()];
    if (predict) {
        const next = ranked.find((item) => item.count >= 3 && item.follows >= total * 0.6);
        return next ? [next.text] : [];
    }
    return ranked
        .sort(
            (a, b) => Number(b.recent) - Number(a.recent) || b.score - a.score || b.order - a.order,
        )
        .slice(0, 20)
        .map((item) => item.text);
}

// Reuse a provider result as the user extends the same prefix. A document edit
// or a replacement language client invalidates the entry.
const statements = new WeakMap<
    vscode.TextDocument,
    {
        provider: ILanguageStatementRangeProvider;
        version: number;
        lines: Map<number, string>;
    }
>();

async function statementAt(
    document: vscode.TextDocument,
    line: number,
    provider: ILanguageStatementRangeProvider,
    token: vscode.CancellationToken,
): Promise<string | undefined> {
    let cache = statements.get(document);
    if (!cache || cache.version !== document.version || cache.provider !== provider) {
        cache = { provider, version: document.version, lines: new Map() };
        statements.set(document, cache);
    }
    if (cache.lines.has(line)) return cache.lines.get(line);
    try {
        const statement = await provider.provideStatementRange(
            document,
            new vscode.Position(line, 0),
            token,
        );
        if (
            !statement ||
            statement.range.start.line !== line ||
            token.isCancellationRequested ||
            document.isClosed ||
            document.version !== cache.version
        )
            return;
        const text = (statement.code ?? document.getText(statement.range))
            .replace(/\r\n/g, '\n')
            .trimEnd();
        if (cache.lines.size >= 100) cache.lines.clear();
        if (text.length < 10000) cache.lines.set(line, text);
        return text;
    } catch {
        return;
    }
}

// Only inspect documents already open in an editor tab. A language server can
// also have invisible documents open, including the Console's own draft.
export async function suggestFromOpenFiles(
    language: string,
    prefix: string,
    maxLines: number,
    provider: ILanguageStatementRangeProvider | undefined,
    token: vscode.CancellationToken,
): Promise<string[]> {
    if (!provider || !vscode.workspace.isTrusted || !prefix.trim() || prefix.includes('\n'))
        return [];
    const open = new Set<string>();
    for (const group of vscode.window.tabGroups.all) {
        for (const { input } of group.tabs) {
            if (input instanceof vscode.TabInputText || input instanceof vscode.TabInputNotebook) {
                open.add(input.uri.toString());
            }
        }
    }
    for (const notebook of vscode.workspace.notebookDocuments) {
        if (!open.has(notebook.uri.toString())) continue;
        for (const cell of notebook.getCells()) open.add(cell.document.uri.toString());
    }
    const active = vscode.window.activeTextEditor;
    const candidates: { document: vscode.TextDocument; line: number; distance: number }[] = [];
    const documents = vscode.workspace.textDocuments
        .slice()
        .sort((a, b) => Number(active?.document === b) - Number(active?.document === a));
    for (const document of documents) {
        if (token.isCancellationRequested) return [];
        if (candidates.length >= 5) break;
        if (
            document.languageId !== language ||
            !open.has(document.uri.toString()) ||
            !['file', 'untitled', 'vscode-remote', 'vscode-notebook-cell'].includes(
                document.uri.scheme,
            ) ||
            document.lineCount > 50000 ||
            document.offsetAt(document.lineAt(document.lineCount - 1).range.end) > 2_000_000
        )
            continue;
        const source = document.getText();
        for (
            let i = source.indexOf(prefix);
            i >= 0;
            i = source.indexOf(prefix, i + prefix.length)
        ) {
            if (i && source[i - 1] !== '\n') continue;
            const line = document.positionAt(i).line;
            const distance =
                active?.document === document
                    ? Math.abs(active.selection.active.line - line)
                    : Number.MAX_SAFE_INTEGER;
            candidates.push({ document, line, distance });
            if (distance === Number.MAX_SAFE_INTEGER && candidates.length >= 5) break;
        }
    }
    candidates.sort((a, b) => a.distance - b.distance);
    const results = await Promise.all(
        candidates.slice(0, 5).map(async ({ document, line }) => {
            const text = await statementAt(document, line, provider, token);
            if (
                text &&
                text.startsWith(prefix) &&
                text.length > prefix.length &&
                text.split('\n').length <= maxLines &&
                !/^\s*(#|\/\/)/.test(text)
            )
                return text;
        }),
    );
    return token.isCancellationRequested
        ? []
        : [...new Set(results.filter((value): value is string => value !== undefined))];
}
