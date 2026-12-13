import type { WorkspaceConfiguration } from 'vscode';
import type { ConsoleEditorSettings, ConsoleInlineSuggestions } from '../rpc/webview/console';

export interface InspectableConfigValue<T> {
    defaultValue?: T;
    defaultLanguageValue?: T;
    globalValue?: T;
    globalLanguageValue?: T;
    workspaceValue?: T;
    workspaceLanguageValue?: T;
    workspaceFolderValue?: T;
    workspaceFolderLanguageValue?: T;
}

export interface ResolveConsoleAppearanceOptions {
    configuredFontFamily?: string;
    editorFontFamily?: string;
    configuredFontSize?: number;
    configuredFontSizeInspection?: InspectableConfigValue<number>;
    editorFontSize?: number;
    configuredLineHeight?: number;
    configuredLineHeightInspection?: InspectableConfigValue<number>;
    editorLineHeight?: number;
}

export interface ResolvedConsoleAppearance {
    fontFamily: string;
    fontSize: number;
    lineHeight: number;
}

const DEFAULT_CONSOLE_FONT_SIZE = 14;
const DEFAULT_CONSOLE_LINE_HEIGHT = 1.4;
const MIN_CONSOLE_FONT_SIZE = 6;
const MAX_CONSOLE_FONT_SIZE = 100;
const MIN_CONSOLE_LINE_HEIGHT = 1;
const MAX_CONSOLE_LINE_HEIGHT = 3;

function hasExplicitConfigValue<T>(inspection?: InspectableConfigValue<T>): boolean {
    if (!inspection) {
        return false;
    }

    return (
        inspection.globalValue !== undefined ||
        inspection.workspaceValue !== undefined ||
        inspection.workspaceFolderValue !== undefined ||
        inspection.globalLanguageValue !== undefined ||
        inspection.workspaceLanguageValue !== undefined ||
        inspection.workspaceFolderLanguageValue !== undefined
    );
}

export function resolveConsoleEditorSettings(
    config: WorkspaceConfiguration,
    supervisorConfig: WorkspaceConfiguration,
): ConsoleEditorSettings {
    const configuredQuickSuggestions =
        config.inspect<ConsoleEditorSettings['quickSuggestions']>('quickSuggestions');
    let quickSuggestions: ConsoleEditorSettings['quickSuggestions'] = {
        other: 'offWhenInlineCompletions',
        comments: 'off',
        strings: 'off',
    };
    for (const value of [
        configuredQuickSuggestions?.globalValue,
        configuredQuickSuggestions?.workspaceValue,
        configuredQuickSuggestions?.workspaceFolderValue,
    ]) {
        if (value !== undefined) {
            quickSuggestions =
                typeof quickSuggestions === 'object' && typeof value === 'object'
                    ? { ...quickSuggestions, ...value }
                    : value;
        }
    }

    const hoverEnabled = config.get<boolean | ConsoleEditorSettings['hover']['enabled']>(
        'hover.enabled',
    );
    return {
        quickSuggestions,
        quickSuggestionsDelay: hasExplicitConfigValue(config.inspect('quickSuggestionsDelay'))
            ? config.get('quickSuggestionsDelay', 250)
            : 250,
        quickSuggestionsMinimumLength: Math.trunc(
            clampFiniteNumber(
                supervisorConfig.get<number>('console.quickSuggestionsMinimumLength'),
                3,
                1,
                10,
            ),
        ),
        suggestOnTriggerCharacters: config.get('suggestOnTriggerCharacters', true),
        acceptSuggestionOnEnter: config.get<ConsoleEditorSettings['acceptSuggestionOnEnter']>(
            'acceptSuggestionOnEnter',
            'on',
        ),
        tabCompletion: config.get<ConsoleEditorSettings['tabCompletion']>('tabCompletion', 'off'),
        tabFocusMode: config.get('tabFocusMode', false),
        tabSuggest: supervisorConfig.get('console.tabSuggest') === 'off' ? 'off' : 'on',
        hover: {
            ...config.get<ConsoleEditorSettings['hover']>('hover'),
            enabled:
                typeof hoverEnabled === 'boolean' ? (hoverEnabled ? 'on' : 'off') : hoverEnabled,
        },
        parameterHints: {
            enabled: config.get('parameterHints.enabled', true),
            cycle: hasExplicitConfigValue(config.inspect('parameterHints.cycle'))
                ? config.get('parameterHints.cycle', true)
                : true,
        },
        suggest: config.get<ConsoleEditorSettings['suggest']>('suggest', {}),
    };
}

export function resolveInlineSuggestions(config: WorkspaceConfiguration): ConsoleInlineSuggestions {
    const mode = config.get<string>('console.inlineSuggestions', 'historyAndFiles');
    const integer = (key: string, fallback: number, min: number, max: number) =>
        Math.trunc(clampFiniteNumber(config.get<number>(key), fallback, min, max));
    return {
        mode: mode === 'historyAndFiles' || mode === 'history' ? mode : 'off',
        suggestNextCommand: config.get('console.suggestNextCommand', true),
        minCharacters: integer('console.inlineSuggestionsMinCharacters', 3, 1, 10),
        maxLines: integer('console.inlineSuggestionsMaxLines', 3, 1, Number.MAX_SAFE_INTEGER),
        delay: integer('console.inlineSuggestionsDelay', 50, 50, 5000),
    };
}

function clampFiniteNumber(
    value: number | undefined,
    fallback: number,
    min: number,
    max: number,
): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return fallback;
    }

    return Math.min(max, Math.max(min, value));
}

function normalizeFontFamily(
    configuredFontFamily: string | undefined,
    editorFontFamily: string | undefined,
): string {
    const trimmedConfiguredFontFamily = configuredFontFamily?.trim();
    if (trimmedConfiguredFontFamily) {
        return trimmedConfiguredFontFamily;
    }

    const trimmedEditorFontFamily = editorFontFamily?.trim();
    return trimmedEditorFontFamily || 'monospace';
}

function deriveEditorLineHeightRatio(
    editorLineHeight: number | undefined,
    fontSize: number,
): number {
    if (
        typeof editorLineHeight !== 'number' ||
        !Number.isFinite(editorLineHeight) ||
        editorLineHeight <= 0
    ) {
        return DEFAULT_CONSOLE_LINE_HEIGHT;
    }

    // Monaco treats values below 8 as a font-size multiplier.
    const effectiveLineHeightPx =
        editorLineHeight < 8 ? editorLineHeight * fontSize : editorLineHeight;

    return clampFiniteNumber(
        effectiveLineHeightPx / fontSize,
        DEFAULT_CONSOLE_LINE_HEIGHT,
        MIN_CONSOLE_LINE_HEIGHT,
        MAX_CONSOLE_LINE_HEIGHT,
    );
}

export function resolveConsoleAppearance(
    options: ResolveConsoleAppearanceOptions,
): ResolvedConsoleAppearance {
    const fontFamily = normalizeFontFamily(options.configuredFontFamily, options.editorFontFamily);

    // The package.json defaults are static. Only explicit user/workspace values
    // should override the editor's font settings.
    const fontSizeSource = hasExplicitConfigValue(options.configuredFontSizeInspection)
        ? options.configuredFontSize
        : options.editorFontSize;
    const fontSize = clampFiniteNumber(
        fontSizeSource,
        DEFAULT_CONSOLE_FONT_SIZE,
        MIN_CONSOLE_FONT_SIZE,
        MAX_CONSOLE_FONT_SIZE,
    );

    const configuredLineHeight = options.configuredLineHeight ?? 0;
    const lineHeight =
        hasExplicitConfigValue(options.configuredLineHeightInspection) && configuredLineHeight > 0
            ? configuredLineHeight < 8
                ? clampFiniteNumber(
                      configuredLineHeight,
                      DEFAULT_CONSOLE_LINE_HEIGHT,
                      MIN_CONSOLE_LINE_HEIGHT,
                      MAX_CONSOLE_LINE_HEIGHT,
                  )
                : clampFiniteNumber(
                      configuredLineHeight / fontSize,
                      DEFAULT_CONSOLE_LINE_HEIGHT,
                      MIN_CONSOLE_LINE_HEIGHT,
                      MAX_CONSOLE_LINE_HEIGHT,
                  )
            : deriveEditorLineHeightRatio(options.editorLineHeight, fontSize);

    return {
        fontFamily,
        fontSize,
        lineHeight,
    };
}
