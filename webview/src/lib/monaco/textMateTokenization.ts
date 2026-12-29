import type { StateStack } from 'vscode-textmate';
import { loadWASM, type Grammar, type ITextMateWasm } from 'vscode-textmate/wasm';
import textMateWasmUrl from 'vscode-textmate/release/wasm/vscode-textmate.wasm?url';
import type * as MonacoTypes from 'monaco-editor/editor';
import type { ConsoleThemeData } from './languageSupport';

type MonacoApi = typeof import('monaco-editor/editor');

export interface LanguageTextMateGrammarDefinition {
    scopeName: string;
    grammarUrl: string;
}

type TokenizerCacheEntry = LanguageTextMateGrammarDefinition & {
    promise: Promise<void>;
    registration?: { provider: MonacoTypes.IDisposable; grammar: Grammar };
};

const tokenizerCache = new Map<string, TokenizerCacheEntry>();
let textMateWasmPromise: Promise<ITextMateWasm> | undefined;

function normalizeLanguageId(languageId: string): string {
    return languageId.trim().toLowerCase();
}

function normalizeHexColor(color?: string): string | undefined {
    if (!color) {
        return undefined;
    }

    const trimmed = color.trim();
    if (!trimmed) {
        return undefined;
    }

    return trimmed.startsWith('#') ? trimmed.slice(1) : trimmed;
}

function loadArrayBuffer(url: string): Promise<ArrayBuffer> {
    return new Promise<ArrayBuffer>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', url, true);
        xhr.responseType = 'arraybuffer';
        xhr.onload = () => {
            if (xhr.status === 200 || xhr.status === 0) {
                resolve(xhr.response as ArrayBuffer);
                return;
            }

            reject(new Error(`Failed to load '${url}': HTTP ${xhr.status}`));
        };
        xhr.onerror = () => reject(new Error(`Failed to load '${url}' via XHR`));
        xhr.send();
    });
}

async function loadText(url: string): Promise<string> {
    try {
        const response = await fetch(url);
        if (response.ok) {
            return await response.text();
        }
    } catch {
        // Fall back to XHR below.
    }

    return new Promise<string>((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        xhr.open('GET', url, true);
        xhr.responseType = 'text';
        xhr.onload = () => {
            if (xhr.status === 200 || xhr.status === 0) {
                resolve(xhr.responseText);
                return;
            }

            reject(new Error(`Failed to load '${url}': HTTP ${xhr.status}`));
        };
        xhr.onerror = () => reject(new Error(`Failed to load '${url}' via XHR`));
        xhr.send();
    });
}

function ensureTextMateWasmReady(): Promise<ITextMateWasm> {
    // A grammar and its line states must belong to the same WASM instance.
    if (!textMateWasmPromise) {
        textMateWasmPromise = loadArrayBuffer(textMateWasmUrl)
            .then((data) => loadWASM(data))
            .catch((error) => {
                textMateWasmPromise = undefined;
                throw error;
            });
    }
    return textMateWasmPromise;
}

async function loadGrammarInstance(
    definition: LanguageTextMateGrammarDefinition,
): Promise<{ grammar: Grammar; initial: StateStack }> {
    const [tm, text] = await Promise.all([
        ensureTextMateWasmReady(),
        loadText(definition.grammarUrl),
    ]);
    const registry = new tm.Registry({
        // The loader selects JSON by extension. Webview URLs can contain query strings.
        loadGrammar: async (scopeName) =>
            scopeName === definition.scopeName ? tm.parseRawGrammar(text, 'grammar.json') : null,
    });

    try {
        const grammar = await registry.loadGrammar(definition.scopeName);
        if (!grammar) {
            throw new Error(`Failed to load grammar '${definition.scopeName}'`);
        }
        return { grammar, initial: tm.INITIAL };
    } finally {
        // WASM grammars remain usable after their registry is released.
        registry.dispose();
    }
}

function scopesToMonacoToken(scopes: string[], rootScopeName: string): string {
    for (let index = scopes.length - 1; index >= 0; index -= 1) {
        if (scopes[index] !== rootScopeName) {
            return scopes[index];
        }
    }

    return '';
}

function registerTextMateTokensProvider(
    monaco: MonacoApi,
    languageId: string,
    rootScopeName: string,
    grammar: Grammar,
    initial: StateStack,
): MonacoTypes.IDisposable {
    return monaco.languages.setTokensProvider(languageId, {
        getInitialState(): MonacoTypes.languages.IState {
            return new TextMateState(initial);
        },

        tokenize(
            line: string,
            state: MonacoTypes.languages.IState,
        ): MonacoTypes.languages.ILineTokens {
            const textMateState = state as TextMateState;
            const result = grammar.tokenizeLine(line, textMateState.ruleStack);

            return {
                tokens: result.tokens.map((token) => ({
                    startIndex: token.startIndex,
                    scopes: scopesToMonacoToken(token.scopes, rootScopeName),
                })),
                endState: new TextMateState(result.ruleStack),
            };
        },
    });
}

export function getLanguageTextMateGrammarDefinition(
    languageId: string,
): LanguageTextMateGrammarDefinition | undefined {
    const normalizedLanguageId = normalizeLanguageId(languageId);
    if (!normalizedLanguageId) {
        return undefined;
    }

    return globalThis.__arkLanguageTextMateGrammars?.[normalizedLanguageId];
}

function invalidateStaleTokenizer(
    languageId: string,
    definition: LanguageTextMateGrammarDefinition | undefined,
): void {
    const entry = tokenizerCache.get(languageId);
    if (
        !entry ||
        (entry.grammarUrl === definition?.grammarUrl && entry.scopeName === definition?.scopeName)
    ) {
        return;
    }
    tokenizerCache.delete(languageId);
    entry.registration?.provider.dispose();
    entry.registration?.grammar.dispose();
}

export function replaceLanguageTextMateGrammars(
    grammars: Record<string, LanguageTextMateGrammarDefinition>,
): void {
    globalThis.__arkLanguageTextMateGrammars = grammars;
    // Inactive languages may never request a tokenizer again after an asset refresh.
    for (const languageId of tokenizerCache.keys()) {
        invalidateStaleTokenizer(languageId, grammars[languageId]);
    }
}

export async function ensureLanguageTextMateTokenizerReady(
    monaco: MonacoApi,
    languageId: string,
): Promise<void> {
    const normalizedLanguageId = normalizeLanguageId(languageId);
    if (!normalizedLanguageId) {
        return;
    }

    const definition = getLanguageTextMateGrammarDefinition(normalizedLanguageId);
    invalidateStaleTokenizer(normalizedLanguageId, definition);
    if (!definition) {
        return;
    }

    const existingEntry = tokenizerCache.get(normalizedLanguageId);
    if (existingEntry) {
        return existingEntry.promise;
    }

    const entry: TokenizerCacheEntry = {
        ...definition,
        promise: loadGrammarInstance(definition)
            .then(({ grammar, initial }) => {
                const current = getLanguageTextMateGrammarDefinition(normalizedLanguageId);
                invalidateStaleTokenizer(normalizedLanguageId, current);
                // Entry identity also distinguishes an asset removed and re-added at the same URL.
                if (tokenizerCache.get(normalizedLanguageId) !== entry) {
                    grammar.dispose();
                    return;
                }
                try {
                    const provider = registerTextMateTokensProvider(
                        monaco,
                        normalizedLanguageId,
                        definition.scopeName,
                        grammar,
                        initial,
                    );
                    entry.registration = { provider, grammar };
                } catch (error) {
                    grammar.dispose();
                    throw error;
                }
            })
            .catch((error) => {
                // Highlighting is optional. Let the editor start and retry on the next request.
                if (tokenizerCache.get(normalizedLanguageId) === entry) {
                    tokenizerCache.delete(normalizedLanguageId);
                    console.warn(
                        `[TextMate] Failed to initialize '${normalizedLanguageId}'`,
                        error,
                    );
                }
            }),
    };
    tokenizerCache.set(normalizedLanguageId, entry);
    return entry.promise;
}

export function getTextMateThemeRules(
    theme: ConsoleThemeData,
): MonacoTypes.editor.ITokenThemeRule[] {
    return theme.rules.map((rule) => ({
        token: rule.token,
        foreground: normalizeHexColor(rule.foreground),
        background: normalizeHexColor(rule.background),
        fontStyle: rule.fontStyle,
    }));
}

class TextMateState implements MonacoTypes.languages.IState {
    constructor(public readonly ruleStack: StateStack) {}

    clone(): TextMateState {
        return new TextMateState(this.ruleStack.clone());
    }

    equals(other: MonacoTypes.languages.IState): boolean {
        return other instanceof TextMateState && this.ruleStack.equals(other.ruleStack);
    }
}
