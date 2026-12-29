import * as vscode from 'vscode';
import { LanguageRuntimeSessionMode, RuntimeState } from '../../api';
import type { RuntimeSessionService } from '../../runtime/runtimeSession';
import { getDataExplorerLanguageIdAtPosition } from '../dataExplorer/positronDataExplorerResolveDataFrame';

/** A document without a session must not inherit the foreground console's status. */
export class DocumentSessionStatus implements vscode.Disposable {
    private readonly _selected = new Set<WeakSet<vscode.NotebookDocument>>();
    private readonly _item = vscode.window.createStatusBarItem(
        'supervisor.documentSession',
        vscode.StatusBarAlignment.Right,
    );
    private readonly _listeners: vscode.Disposable[];
    private _timer?: ReturnType<typeof setTimeout>;
    private _disposed = false;

    constructor(private readonly _sessions: RuntimeSessionService) {
        this._item.name = vscode.l10n.t('Document session');
        const update = () => this._update();
        this._listeners = [
            vscode.window.onDidChangeActiveNotebookEditor(update),
            vscode.window.onDidChangeActiveTextEditor(update),
            vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => {
                if (textEditor.document.languageId === 'quarto') this._scheduleUpdate();
            }),
            vscode.workspace.onDidChangeTextDocument(({ document }) => {
                if (
                    document.languageId === 'quarto' &&
                    document === vscode.window.activeTextEditor?.document
                ) {
                    this._scheduleUpdate();
                }
            }),
            _sessions.onDidCreateSession(update),
            _sessions.onDidStartRuntime(update),
            _sessions.onDidFailStartRuntime(update),
            _sessions.onDidDeleteRuntimeSession(update),
            _sessions.onDidChangeRuntimeState(({ old_state, new_state }) => {
                if (old_state === RuntimeState.Exited || new_state === RuntimeState.Exited)
                    update();
            }),
            _sessions.onDidUpdateNotebookSessionUri(update),
        ];
        this._update();
    }

    watchController(controller: vscode.NotebookController): vscode.Disposable {
        const documents = new WeakSet<vscode.NotebookDocument>();
        this._selected.add(documents);
        const listener = controller.onDidChangeSelectedNotebooks?.(({ notebook, selected }) => {
            if (selected) documents.add(notebook);
            else documents.delete(notebook);
            this._update();
        });
        return new vscode.Disposable(() => {
            listener?.dispose();
            this._selected.delete(documents);
            this._update();
        });
    }

    // Allow language registration to finish before looking up the provider.
    private _scheduleUpdate(): void {
        clearTimeout(this._timer);
        this._timer = setTimeout(() => this._update(), 120);
    }

    watchLanguage(): vscode.Disposable {
        this._scheduleUpdate();
        return new vscode.Disposable(() => {
            if (!this._disposed) this._scheduleUpdate();
        });
    }

    private _update(): void {
        if (this._disposed) return;
        const notebook = vscode.window.activeNotebookEditor?.notebook;
        const editor = vscode.window.activeTextEditor;
        if (notebook && [...this._selected].some((documents) => documents.has(notebook))) {
            const session = this._sessions.getNotebookSessionForNotebookUri(notebook.uri);
            if (!session || session.state === RuntimeState.Exited) {
                this._item.text = vscode.l10n.t('$(circle-outline) Notebook not started');
                this._item.tooltip = vscode.l10n.t('Run a cell to start the notebook session.');
                this._item.show();
                return;
            }
        } else if (editor?.document.languageId === 'quarto') {
            const language = getDataExplorerLanguageIdAtPosition(
                editor.document,
                editor.selection.active,
            );
            const provider = language && this._sessions.getRuntimeProvider(language);
            if (
                provider &&
                !this._sessions.activeSessions.some(
                    (session) =>
                        session.sessionMetadata.sessionMode ===
                            LanguageRuntimeSessionMode.Console &&
                        session.runtimeMetadata.languageId === language &&
                        session.state !== RuntimeState.Exited,
                )
            ) {
                this._item.text = vscode.l10n.t(
                    '$(circle-outline) {0} not started',
                    provider.languageName,
                );
                this._item.tooltip = vscode.l10n.t(
                    'No console session for this Quarto code block.',
                );
                this._item.show();
                return;
            }
        }
        this._item.hide();
    }

    dispose(): void {
        this._disposed = true;
        clearTimeout(this._timer);
        this._listeners.forEach((listener) => listener.dispose());
        this._selected.clear();
        this._item.dispose();
    }
}
