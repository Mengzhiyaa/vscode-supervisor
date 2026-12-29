/**
 * Positron API Compatibility Layer
 *
 * This module provides types and stubs for the Positron API that are used by
 * the supervisor code. In Positron IDE, these come from the 'positron' module.
 * For VS Code compatibility, we provide local definitions here.
 */

import { getErrorMessage } from '../shared/errors';
import * as vscode from 'vscode';
import { registerRuntimeClientInstance } from '../runtime/runtimeClientRegistry';
import {
    RuntimeMethodErrorCode,
    type LanguageRuntimeSession,
    RuntimeCodeExecutionMode,
    RuntimeErrorBehavior,
} from '../internal/runtimeTypes';

export * from '../api';
export * from '../internal/runtimeTypes';

const foregroundSessionChanged = new vscode.EventEmitter<void>();

let foregroundSessionProvider:
    | (() => LanguageRuntimeSession | undefined | Promise<LanguageRuntimeSession | undefined>)
    | undefined;
let sessionProvider:
    | ((
          sessionId: string,
      ) => LanguageRuntimeSession | undefined | Promise<LanguageRuntimeSession | undefined>)
    | undefined;
type PlotLocator = (request: {
    sessionId: string;
    plotId: string;
    width: number;
    height: number;
    executionId?: string;
}) => Promise<{ x: number; y: number } | null> | undefined;
let plotLocator: PlotLocator | undefined;

export function setPlotLocator(provider: PlotLocator): vscode.Disposable {
    plotLocator = provider;
    return new vscode.Disposable(() => {
        if (plotLocator === provider) {
            plotLocator = undefined;
        }
    });
}

let clearConsoleProvider: ((sessionId?: string) => boolean | Promise<boolean>) | undefined;

let compatibilityContext: vscode.ExtensionContext | undefined;
let consoleWidthSourceDisposable: vscode.Disposable | undefined;
let consoleWidthProvider: (() => number | Promise<number>) | undefined;
let consoleWidthSourceBound = false;
const consoleWidthEmitter = new vscode.EventEmitter<number>();
const registeredEnvironmentContributions = new Map<string, EnvironmentVariableAction[]>();

export function initializePositronCompatibility(context: vscode.ExtensionContext): void {
    compatibilityContext = context;
    context.subscriptions.push(
        new vscode.Disposable(() => {
            if (compatibilityContext === context) {
                compatibilityContext = undefined;
            }
            consoleWidthSourceDisposable?.dispose();
            consoleWidthSourceDisposable = undefined;
            consoleWidthProvider = undefined;
            consoleWidthSourceBound = false;
            registeredEnvironmentContributions.clear();
        }),
    );
}

/** Connects the compatibility API to the real Console width event. */
export function setConsoleWidthSource(
    event: vscode.Event<number>,
    getWidth?: () => number | Promise<number>,
): vscode.Disposable {
    consoleWidthSourceDisposable?.dispose();
    const registration = event((width) => consoleWidthEmitter.fire(width));
    consoleWidthSourceDisposable = registration;
    consoleWidthProvider = getWidth;
    consoleWidthSourceBound = true;

    return new vscode.Disposable(() => {
        // A stale owner must not dispose a newer source registration.
        if (consoleWidthSourceDisposable === registration) {
            registration.dispose();
            consoleWidthSourceDisposable = undefined;
            consoleWidthProvider = undefined;
            consoleWidthSourceBound = false;
        }
    });
}

export function setForegroundSessionProvider<T = void>(
    provider: typeof foregroundSessionProvider,
    onDidChange?: vscode.Event<T>,
): vscode.Disposable {
    foregroundSessionProvider = provider;
    const listener = onDidChange?.(() => foregroundSessionChanged.fire());
    foregroundSessionChanged.fire();
    return new vscode.Disposable(() => {
        listener?.dispose();
        if (foregroundSessionProvider === provider) {
            foregroundSessionProvider = undefined;
            foregroundSessionChanged.fire();
        }
    });
}

export function setRuntimeSessionProvider(provider: typeof sessionProvider): vscode.Disposable {
    sessionProvider = provider;
    return new vscode.Disposable(() => {
        if (sessionProvider === provider) {
            sessionProvider = undefined;
        }
    });
}

export function setClearConsoleProvider(provider: typeof clearConsoleProvider): vscode.Disposable {
    clearConsoleProvider = provider;
    return new vscode.Disposable(() => {
        if (clearConsoleProvider === provider) {
            clearConsoleProvider = undefined;
        }
    });
}

class PositronCompatibilityError extends Error {
    constructor(
        message: string,
        readonly code: RuntimeMethodErrorCode,
    ) {
        super(message);
        this.name = 'PositronCompatibilityError';
    }
}

interface PositronRpcResult {
    result: unknown;
}

interface PositronRpcError {
    error: {
        code: RuntimeMethodErrorCode;
        message: string;
    };
}

type PositronRpcReply = PositronRpcResult | PositronRpcError;

function resultReply(result: unknown): PositronRpcResult {
    return { result };
}

function errorReply(code: RuntimeMethodErrorCode, message: string): PositronRpcError {
    return {
        error: {
            code,
            message,
        },
    };
}

type WhenClauseTokenType =
    'identifier' | 'string' | 'number' | 'boolean' | 'operator' | 'lparen' | 'rparen';

interface WhenClauseToken {
    type: WhenClauseTokenType;
    value: string | number | boolean;
}

function isDigit(char: string): boolean {
    return char >= '0' && char <= '9';
}

function isIdentifierStart(char: string): boolean {
    return /[A-Za-z_]/.test(char);
}

function isIdentifierPart(char: string): boolean {
    return /[A-Za-z0-9._-]/.test(char);
}

function readConfigurationValue(path: string): unknown {
    const parts = path.split('.');
    if (parts.length === 0) {
        return undefined;
    }

    if (parts.length === 1) {
        return vscode.workspace.getConfiguration().get(parts[0]);
    }

    const setting = parts[parts.length - 1];
    const section = parts.slice(0, -1).join('.');
    return vscode.workspace.getConfiguration(section).get(setting);
}

function readWhenClauseIdentifier(identifier: string): unknown {
    if (identifier.startsWith('config.')) {
        return readConfigurationValue(identifier.slice('config.'.length));
    }

    throw new Error(
        `Context key '${identifier}' is unavailable through the VS Code extension API; ` +
            'only config.* identifiers are supported',
    );
}

function compareWhenClauseValues(left: unknown, operator: string, right: unknown): boolean {
    const lhs = left as any;
    const rhs = right as any;

    switch (operator) {
        case '==':
            // Intentional loose equality to match VS Code context key semantics.
            // eslint-disable-next-line eqeqeq
            return lhs == rhs;
        case '!=':
            // Intentional loose inequality to match VS Code context key semantics.
            // eslint-disable-next-line eqeqeq
            return lhs != rhs;
        case '>':
            return lhs > rhs;
        case '>=':
            return lhs >= rhs;
        case '<':
            return lhs < rhs;
        case '<=':
            return lhs <= rhs;
        default:
            throw new Error(`Unsupported when clause operator '${operator}'`);
    }
}

function tokenizeWhenClause(whenClause: string): WhenClauseToken[] {
    const tokens: WhenClauseToken[] = [];

    for (let index = 0; index < whenClause.length;) {
        const char = whenClause[index];

        if (/\s/.test(char)) {
            index += 1;
            continue;
        }

        if (char === '(') {
            tokens.push({ type: 'lparen', value: char });
            index += 1;
            continue;
        }

        if (char === ')') {
            tokens.push({ type: 'rparen', value: char });
            index += 1;
            continue;
        }

        const twoCharOperator = whenClause.slice(index, index + 2);
        if (['&&', '||', '==', '!=', '>=', '<='].includes(twoCharOperator)) {
            tokens.push({ type: 'operator', value: twoCharOperator });
            index += 2;
            continue;
        }

        if (['!', '>', '<'].includes(char)) {
            tokens.push({ type: 'operator', value: char });
            index += 1;
            continue;
        }

        if (char === "'") {
            let value = '';
            index += 1;

            while (index < whenClause.length) {
                const next = whenClause[index];
                if (next === '\\' && index + 1 < whenClause.length) {
                    value += whenClause[index + 1];
                    index += 2;
                    continue;
                }
                if (next === "'") {
                    break;
                }
                value += next;
                index += 1;
            }

            if (index >= whenClause.length || whenClause[index] !== "'") {
                throw new Error(`Unterminated string literal in when clause '${whenClause}'`);
            }

            tokens.push({ type: 'string', value });
            index += 1;
            continue;
        }

        if (isDigit(char)) {
            let end = index + 1;
            while (end < whenClause.length && /[\d.]/.test(whenClause[end])) {
                end += 1;
            }
            tokens.push({
                type: 'number',
                value: Number(whenClause.slice(index, end)),
            });
            index = end;
            continue;
        }

        if (isIdentifierStart(char)) {
            let end = index + 1;
            while (end < whenClause.length && isIdentifierPart(whenClause[end])) {
                end += 1;
            }

            const identifier = whenClause.slice(index, end);
            if (identifier === 'true' || identifier === 'false') {
                tokens.push({
                    type: 'boolean',
                    value: identifier === 'true',
                });
            } else {
                tokens.push({
                    type: 'identifier',
                    value: identifier,
                });
            }
            index = end;
            continue;
        }

        throw new Error(`Unexpected token '${char}' in when clause '${whenClause}'`);
    }

    return tokens;
}

class WhenClauseParser {
    private _index = 0;

    constructor(private readonly _tokens: WhenClauseToken[]) {}

    parse(): boolean {
        const result = this._parseOr();
        if (this._peek()) {
            throw new Error(`Unexpected trailing token '${this._peek()!.value}' in when clause`);
        }
        return result;
    }

    private _parseOr(): boolean {
        let result = this._parseAnd();
        while (this._matchOperator('||')) {
            const right = this._parseAnd();
            result = result || right;
        }
        return result;
    }

    private _parseAnd(): boolean {
        let result = this._parseUnary();
        while (this._matchOperator('&&')) {
            const right = this._parseUnary();
            result = result && right;
        }
        return result;
    }

    private _parseUnary(): boolean {
        if (this._matchOperator('!')) {
            return !this._parseUnary();
        }
        return this._parsePrimary();
    }

    private _parsePrimary(): boolean {
        if (this._match('lparen')) {
            const result = this._parseOr();
            this._expect('rparen');
            return result;
        }

        const left = this._parseValue(true);
        const operator = this._peek();
        if (
            operator?.type === 'operator' &&
            ['==', '!=', '>', '>=', '<', '<='].includes(String(operator.value))
        ) {
            this._advance();
            const right = this._parseValue(false);
            return compareWhenClauseValues(left, String(operator.value), right);
        }

        return Boolean(left);
    }

    private _parseValue(resolveIdentifier: boolean): unknown {
        const token = this._advance();
        if (!token) {
            throw new Error('Unexpected end of when clause');
        }

        switch (token.type) {
            case 'identifier':
                return resolveIdentifier
                    ? readWhenClauseIdentifier(String(token.value))
                    : token.value;
            case 'string':
            case 'number':
            case 'boolean':
                return token.value;
            default:
                throw new Error(`Unexpected token '${token.value}' in when clause`);
        }
    }

    private _peek(): WhenClauseToken | undefined {
        return this._tokens[this._index];
    }

    private _advance(): WhenClauseToken | undefined {
        const token = this._tokens[this._index];
        this._index += 1;
        return token;
    }

    private _match(type: WhenClauseTokenType): boolean {
        const token = this._peek();
        if (!token || token.type !== type) {
            return false;
        }
        this._advance();
        return true;
    }

    private _expect(type: WhenClauseTokenType): void {
        if (!this._match(type)) {
            const token = this._peek();
            throw new Error(`Expected ${type} but found '${token?.value ?? 'end of input'}'`);
        }
    }

    private _matchOperator(operator: string): boolean {
        const token = this._peek();
        if (!token || token.type !== 'operator' || token.value !== operator) {
            return false;
        }
        this._advance();
        return true;
    }
}

function evaluateWhenClause(whenClause: string): boolean {
    try {
        return new WhenClauseParser(tokenizeWhenClause(whenClause)).parse();
    } catch (error) {
        throw new PositronCompatibilityError(
            `Failed to evaluate when clause '${whenClause}': ${getErrorMessage(error)}`,
            RuntimeMethodErrorCode.InvalidParams,
        );
    }
}

async function executeCompatCommand(commandId: string): Promise<unknown> {
    const result = await vscode.commands.executeCommand(commandId);
    return result === undefined ? null : result;
}

function readStringParam(methodName: string, params: unknown, key: string): string {
    if (!params || typeof params !== 'object') {
        throw new PositronCompatibilityError(
            `Missing params for '${methodName}'`,
            RuntimeMethodErrorCode.InvalidParams,
        );
    }

    const value = (params as Record<string, unknown>)[key];
    if (typeof value !== 'string') {
        throw new PositronCompatibilityError(
            `Expected string param '${key}' for '${methodName}'`,
            RuntimeMethodErrorCode.InvalidParams,
        );
    }

    return value;
}

function readParams(methodName: string, params: unknown): Record<string, unknown> {
    if (!params || typeof params !== 'object') {
        throw new PositronCompatibilityError(
            `Missing params for '${methodName}'`,
            RuntimeMethodErrorCode.InvalidParams,
        );
    }
    return params as Record<string, unknown>;
}

function optionalString(params: Record<string, unknown>, key: string): string | undefined {
    const value = params[key];
    return value === undefined || value === null
        ? undefined
        : typeof value === 'string'
          ? value
          : undefined;
}

async function getSessionForCall(
    options?: PositronMethodsCallOptions,
): Promise<LanguageRuntimeSession | undefined> {
    if (options?.sessionId && sessionProvider) {
        return sessionProvider(options.sessionId);
    }
    return foregroundSessionProvider?.();
}

// ============================================================================
// Runtime Methods
// ============================================================================

export interface PositronMethodsCallOptions {
    readonly parentId?: string;
    readonly sessionId?: string;
}

export const methods = {
    async call(
        methodName: string,
        params?: unknown,
        options?: PositronMethodsCallOptions,
    ): Promise<PositronRpcReply> {
        try {
            switch (methodName) {
                case 'clear_console':
                    await clearConsoleProvider?.(options?.sessionId);
                    return resultReply(null);

                case 'prompt_state':
                    // Prompt rendering is owned by the Console model. The
                    // reverse UI call is accepted here so kernels can update
                    // their prompt without receiving MethodNotFound.
                    return resultReply(null);

                case 'clear_webview_preloads':
                    return resultReply(null);

                case 'show_message': {
                    const message = readStringParam(methodName, params, 'message');
                    await vscode.window.showInformationMessage(message);
                    return resultReply(null);
                }

                case 'show_question': {
                    const values = readParams(methodName, params);
                    const title = optionalString(values, 'title');
                    const message = readStringParam(methodName, values, 'message');
                    const ok = optionalString(values, 'ok_button_title') ?? vscode.l10n.t('OK');
                    const cancel =
                        optionalString(values, 'cancel_button_title') ?? vscode.l10n.t('Cancel');
                    const selected = await vscode.window.showWarningMessage(
                        title ? `${title}: ${message}` : message,
                        { modal: true },
                        ok,
                        cancel,
                    );
                    return resultReply(selected === ok);
                }

                case 'show_dialog': {
                    const values = readParams(methodName, params);
                    await vscode.window.showInformationMessage(
                        optionalString(values, 'title') ?? '',
                        { modal: true, detail: optionalString(values, 'message') ?? '' },
                    );
                    return resultReply(null);
                }

                case 'locate_plot_point': {
                    const values = readParams(methodName, params);
                    const plotId = readStringParam(methodName, values, 'plot_id');
                    const { width, height } = values;
                    if (
                        !plotId ||
                        typeof width !== 'number' ||
                        !Number.isFinite(width) ||
                        width <= 0 ||
                        typeof height !== 'number' ||
                        !Number.isFinite(height) ||
                        height <= 0
                    ) {
                        throw new PositronCompatibilityError(
                            'Expected a plot ID and positive image dimensions',
                            RuntimeMethodErrorCode.InvalidParams,
                        );
                    }
                    if (!options?.sessionId || !plotLocator) {
                        return resultReply(null);
                    }
                    const point = await plotLocator({
                        sessionId: options.sessionId,
                        plotId,
                        width,
                        height,
                        executionId: options.parentId || undefined,
                    });
                    return resultReply(point ?? null);
                }

                case 'select_file': {
                    const values = readParams(methodName, params);
                    const title = readStringParam(methodName, values, 'title');
                    if (typeof values.existing !== 'boolean') {
                        throw new PositronCompatibilityError(
                            "Expected boolean param 'existing' for 'select_file'",
                            RuntimeMethodErrorCode.InvalidParams,
                        );
                    }
                    let directory =
                        values.default_dir == null
                            ? undefined
                            : readStringParam(methodName, values, 'default_dir');
                    if (directory === undefined) {
                        const session = await getSessionForCall(options);
                        directory =
                            session?.dynState?.currentWorkingDirectory ??
                            session?.metadata?.workingDirectory;
                    }
                    const defaultUri = directory ? vscode.Uri.file(directory) : undefined;
                    const selected = values.existing
                        ? (
                              await vscode.window.showOpenDialog({
                                  title,
                                  defaultUri,
                                  canSelectFiles: true,
                                  canSelectFolders: false,
                                  canSelectMany: false,
                              })
                          )?.[0]
                        : await vscode.window.showSaveDialog({ title, defaultUri });
                    return resultReply(selected?.fsPath ?? null);
                }

                case 'show_prompt':
                case 'ask_for_password': {
                    const values = readParams(methodName, params);
                    const prompt =
                        optionalString(
                            values,
                            methodName === 'show_prompt' ? 'message' : 'prompt',
                        ) ?? '';
                    const value = await vscode.window.showInputBox({
                        title: optionalString(values, 'title'),
                        prompt,
                        value: optionalString(values, 'default'),
                        password: methodName === 'ask_for_password',
                    });
                    return resultReply(value ?? null);
                }

                case 'debug_sleep': {
                    const values = readParams(methodName, params);
                    const ms = typeof values.ms === 'number' && values.ms >= 0 ? values.ms : 0;
                    await new Promise((resolve) => setTimeout(resolve, ms));
                    return resultReply(null);
                }

                case 'workspace_folder':
                    return resultReply(vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? null);

                case 'open_with_system': {
                    const file = readStringParam(methodName, params, 'path');
                    return resultReply(await vscode.env.openExternal(vscode.Uri.file(file)));
                }

                case 'show_url': {
                    const url = readStringParam(methodName, params, 'url');
                    return resultReply(await vscode.env.openExternal(vscode.Uri.parse(url)));
                }

                case 'show_html_file': {
                    const file = readStringParam(methodName, params, 'path');
                    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file));
                    return resultReply(null);
                }

                case 'open_workspace': {
                    const values = readParams(methodName, params);
                    const folder = readStringParam(methodName, values, 'path');
                    await vscode.commands.executeCommand(
                        'vscode.openFolder',
                        vscode.Uri.file(folder),
                        values.new_window === true,
                    );
                    return resultReply(null);
                }

                case 'new_document': {
                    const values = readParams(methodName, params);
                    const document = await vscode.workspace.openTextDocument({
                        content: optionalString(values, 'contents') ?? '',
                        language: optionalString(values, 'language_id'),
                    });
                    await vscode.window.showTextDocument(document);
                    return resultReply(null);
                }

                case 'open_editor': {
                    const values = readParams(methodName, params);
                    const file = readStringParam(methodName, values, 'file');
                    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
                    const editor = await vscode.window.showTextDocument(document, {
                        preview: values.pinned !== true,
                    });
                    const line = typeof values.line === 'number' ? Math.max(0, values.line - 1) : 0;
                    const column =
                        typeof values.column === 'number' ? Math.max(0, values.column - 1) : 0;
                    const position = new vscode.Position(line, column);
                    editor.selection = new vscode.Selection(position, position);
                    editor.revealRange(new vscode.Range(position, position));
                    return resultReply(null);
                }

                case 'last_active_editor_context': {
                    const editor = vscode.window.activeTextEditor;
                    if (!editor) {
                        return resultReply(null);
                    }
                    const selection = editor.selection;
                    const toPosition = (position: vscode.Position) => ({
                        line: position.line,
                        character: position.character,
                    });
                    return resultReply({
                        document: {
                            path: editor.document.uri.toString(),
                            eol: editor.document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n',
                            is_closed: false,
                            is_dirty: editor.document.isDirty,
                            is_untitled: editor.document.isUntitled,
                            language_id: editor.document.languageId,
                            line_count: editor.document.lineCount,
                            version: editor.document.version,
                        },
                        contents: editor.document.getText().split(/\r?\n/),
                        selection: {
                            active: toPosition(selection.active),
                            start: toPosition(selection.start),
                            end: toPosition(selection.end),
                            text: editor.document.getText(selection),
                        },
                        selections: editor.selections.map((current) => ({
                            active: toPosition(current.active),
                            start: toPosition(current.start),
                            end: toPosition(current.end),
                            text: editor.document.getText(current),
                        })),
                    });
                }

                case 'set_editor_selections': {
                    const editor = vscode.window.activeTextEditor;
                    const values = readParams(methodName, params);
                    if (editor && Array.isArray(values.selections)) {
                        editor.selections = values.selections.map((entry: any) => {
                            const start = new vscode.Position(
                                entry.start.line,
                                entry.start.character,
                            );
                            const end = new vscode.Position(entry.end.line, entry.end.character);
                            return new vscode.Selection(start, end);
                        });
                    }
                    return resultReply(null);
                }

                case 'modify_editor_selections': {
                    const editor = vscode.window.activeTextEditor;
                    const values = readParams(methodName, params);
                    if (
                        editor &&
                        Array.isArray(values.selections) &&
                        Array.isArray(values.values)
                    ) {
                        const ranges = values.selections as any[];
                        const replacements = values.values as unknown[];
                        await editor.edit((editBuilder) => {
                            ranges.forEach((entry, index) => {
                                if (typeof replacements[index] !== 'string') {
                                    return;
                                }
                                const range = new vscode.Range(
                                    new vscode.Position(entry.start.line, entry.start.character),
                                    new vscode.Position(entry.end.line, entry.end.character),
                                );
                                editBuilder.replace(range, replacements[index] as string);
                            });
                        });
                    }
                    return resultReply(null);
                }

                case 'working_directory': {
                    const session = await getSessionForCall(options);
                    const directory = readStringParam(methodName, params, 'directory');
                    if (session?.setWorkingDirectory) {
                        await session.setWorkingDirectory(directory);
                    }
                    return resultReply(null);
                }

                case 'execute_code': {
                    const values = readParams(methodName, params);
                    const code = readStringParam(methodName, values, 'code');
                    const session = await getSessionForCall(options);
                    if (!session) {
                        throw new PositronCompatibilityError(
                            'No active runtime session',
                            RuntimeMethodErrorCode.InternalError,
                        );
                    }
                    session.execute(
                        code,
                        `ui-comm-${Date.now()}-${Math.random().toString(36).slice(2)}`,
                        RuntimeCodeExecutionMode.Interactive,
                        RuntimeErrorBehavior.Continue,
                    );
                    return resultReply(null);
                }

                case 'evaluate_when_clause': {
                    const whenClause = readStringParam(methodName, params, 'when_clause');
                    return resultReply(evaluateWhenClause(whenClause));
                }

                case 'execute_command': {
                    const commandId = readStringParam(methodName, params, 'command');
                    return resultReply(await executeCompatCommand(commandId));
                }

                default:
                    return errorReply(
                        RuntimeMethodErrorCode.MethodNotFound,
                        `Unsupported method '${methodName}'`,
                    );
            }
        } catch (error) {
            if (error instanceof PositronCompatibilityError) {
                return errorReply(error.code, error.message);
            }
            return errorReply(RuntimeMethodErrorCode.InternalError, getErrorMessage(error));
        }
    },
};

// ============================================================================
// Positron Window API compatibility bridge
// ============================================================================

export const window = {
    createRawLogOutputChannel(name: string): vscode.OutputChannel {
        // Plain OutputChannel is the only public VS Code API that preserves
        // producer-formatted timestamps, levels, continuations, and blank lines.
        return vscode.window.createOutputChannel(name);
    },

    onDidChangeConsoleWidth: consoleWidthEmitter.event,

    async getConsoleWidth(): Promise<number> {
        if (!consoleWidthProvider) {
            throw new PositronCompatibilityError(
                'Console width is unavailable before the Console service is initialized',
                RuntimeMethodErrorCode.InternalError,
            );
        }
        return consoleWidthProvider();
    },

    async showSimpleModalDialogMessage(
        title: string,
        message: string,
        okButtonTitle?: string,
    ): Promise<null> {
        await vscode.window.showInformationMessage(
            title,
            { modal: true, detail: message },
            okButtonTitle ?? vscode.l10n.t('OK'),
        );
        return null;
    },

    async showSimpleModalDialogPrompt(
        title: string,
        message: string,
        okButtonTitle?: string,
        cancelButtonTitle?: string,
    ): Promise<boolean> {
        const ok = okButtonTitle ?? vscode.l10n.t('OK');
        const cancel = cancelButtonTitle ?? vscode.l10n.t('Cancel');
        const result = await vscode.window.showWarningMessage(
            title,
            { modal: true, detail: message },
            ok,
            cancel,
        );
        return result === ok;
    },

    async showSimpleModalDialogInputPrompt(
        title: string,
        message: string,
        placeholder?: string,
    ): Promise<string | undefined> {
        // VS Code has no modal input API. showInputBox is the closest public,
        // cancellable equivalent and is reported as a fallback capability.
        return vscode.window.showInputBox({
            title,
            prompt: message,
            placeHolder: placeholder,
        });
    },
};

// ============================================================================
// Positron Runtime API compatibility bridge
// ============================================================================

export const runtime = {
    onDidChangeForegroundSession: foregroundSessionChanged.event,
    registerClientInstance(clientId: string): vscode.Disposable {
        return registerRuntimeClientInstance(clientId);
    },

    async getForegroundSession(): Promise<LanguageRuntimeSession | undefined> {
        return foregroundSessionProvider?.();
    },
};

// ============================================================================
// Positron Environment API compatibility bridge
// ============================================================================

export interface EnvironmentVariableAction {
    action: vscode.EnvironmentVariableMutatorType;
    name: string;
    value: string;
    /** Whether this contribution is inherited by newly spawned processes. */
    applyAtProcessCreation?: boolean;
}

export enum EnvironmentContributionFilter {
    ProcessCreation = 'processCreation',
}

/**
 * Registers environment mutations owned by another extension. VS Code's
 * public API only exposes an extension's own collection, so language
 * extensions use this explicit bridge to provide Positron-equivalent data.
 */
export function registerEnvironmentContributions(
    extensionId: string,
    actions: readonly EnvironmentVariableAction[],
): vscode.Disposable {
    const registration = actions.map((action) => ({ ...action }));
    registeredEnvironmentContributions.set(extensionId, registration);
    return new vscode.Disposable(() => {
        const current = registeredEnvironmentContributions.get(extensionId);
        if (current === registration) {
            registeredEnvironmentContributions.delete(extensionId);
        }
    });
}

export const environment = {
    async getEnvironmentContributions(
        filter?: EnvironmentContributionFilter,
    ): Promise<Record<string, EnvironmentVariableAction[]>> {
        const result: Record<string, EnvironmentVariableAction[]> = Object.create(null);
        for (const [extensionId, actions] of registeredEnvironmentContributions) {
            result[extensionId] = actions
                .filter(
                    (action) =>
                        filter !== EnvironmentContributionFilter.ProcessCreation ||
                        action.applyAtProcessCreation !== false,
                )
                .map((action) => ({ ...action }));
        }

        const context = compatibilityContext;
        if (context) {
            const ownActions: EnvironmentVariableAction[] = [];
            context.environmentVariableCollection.forEach((name, mutator) => {
                ownActions.push({
                    action: mutator.type,
                    name,
                    value: mutator.value,
                });
            });
            if (ownActions.length > 0) {
                result[context.extension.id] = ownActions;
            }
        }

        return result;
    },
};

export interface PositronCompatibilityCapabilities {
    readonly consoleWidthEvents: boolean;
    readonly consoleWidthValue: boolean;
    readonly modalDialogs: true;
    readonly modalInput: 'quick-input-fallback';
    readonly rawLogOutput: 'vscode-log-output-fallback';
    readonly environmentContributions: 'registered-and-own-extension';
    readonly whenClauseEvaluation: 'configuration-subset';
}

export function getPositronCompatibilityCapabilities(): PositronCompatibilityCapabilities {
    return {
        consoleWidthEvents: consoleWidthSourceBound,
        consoleWidthValue: consoleWidthProvider !== undefined,
        modalDialogs: true,
        modalInput: 'quick-input-fallback',
        rawLogOutput: 'vscode-log-output-fallback',
        environmentContributions: 'registered-and-own-extension',
        whenClauseEvaluation: 'configuration-subset',
    };
}

// ============================================================================
// Version info
// ============================================================================

export const version = '1.0.0';
export const buildNumber = 1;
