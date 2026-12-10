import type { editor, IDisposable } from 'monaco-editor/editor';
import { getVsCodeState, setVsCodeState } from '$lib/rpc/client';

interface SuggestTrigger {
    auto: boolean;
    triggerKind?: number;
    triggerCharacter?: string;
    retrigger?: boolean;
}

interface SuggestContribution extends editor.IEditorContribution {
    model?: { trigger(options: SuggestTrigger): void };
    widget?: { readonly value: { _storageService?: SuggestStorage } };
}

interface SuggestStorage {
    getBoolean(key: string, scope: number): boolean | undefined;
    store(key: string, value: boolean, scope: number, target: number): void;
    onDidChangeValue(
        scope: number,
        key: string,
        disposables: { add(disposable: IDisposable): void },
    ): (listener: () => void) => IDisposable;
}

const expandSuggestionDocs = 'expandSuggestionDocs';
const profileStorageScope = 0;
const userStorageTarget = 0;

function initializeSuggestionDocs(storage: SuggestStorage, disposables: IDisposable[]): void {
    // Monaco standalone keeps this preference in memory. Restore the Console Webview's choice.
    if (storage.getBoolean(expandSuggestionDocs, profileStorageScope) === undefined) {
        const state = getVsCodeState<{ expandSuggestionDocs?: boolean }>();
        storage.store(
            expandSuggestionDocs,
            state?.expandSuggestionDocs ?? true,
            profileStorageScope,
            userStorageTarget,
        );
    }
    const onDidChange = storage.onDidChangeValue(profileStorageScope, expandSuggestionDocs, {
        add(disposable) {
            disposables.push(disposable);
        },
    });
    disposables.push(
        onDidChange(() => {
            const state = getVsCodeState<Record<string, unknown>>();
            setVsCodeState({
                ...state,
                expandSuggestionDocs: storage.getBoolean(expandSuggestionDocs, profileStorageScope),
            });
        }),
    );
}

export function configureConsoleSuggestions(
    codeEditor: editor.IStandaloneCodeEditor,
    isHistoryActive: () => boolean,
    getMinimumLength: () => number,
): { dispose(): void } | undefined {
    const contribution = codeEditor.getContribution<SuggestContribution>(
        'editor.contrib.suggestController',
    );
    const model = contribution?.model;
    if (!model || typeof model.trigger !== 'function') {
        return;
    }

    // Monaco 0.58 does not expose Positron's quick-suggest word length or a
    // pre-trigger event. The native model still owns the requests and widgets.
    const trigger = model.trigger;
    const disposables: IDisposable[] = [];
    let docsInitialized = false;
    model.trigger = (options) => {
        if (isHistoryActive()) {
            return;
        }
        if (
            options.auto &&
            options.triggerKind === undefined &&
            !options.triggerCharacter &&
            !options.retrigger
        ) {
            const position = codeEditor.getPosition();
            const word = position && codeEditor.getModel()?.getWordUntilPosition(position);
            if (!word || word.word.length < getMinimumLength()) {
                return;
            }
        }
        if (!docsInitialized) {
            docsInitialized = true;
            const storage = contribution?.widget?.value._storageService;
            if (storage) {
                initializeSuggestionDocs(storage, disposables);
            }
        }
        trigger.call(model, options);
    };
    return {
        dispose: () => {
            model.trigger = trigger;
            for (const disposable of disposables) {
                disposable.dispose();
            }
        },
    };
}
