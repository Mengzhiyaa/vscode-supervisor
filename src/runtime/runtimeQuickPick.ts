import * as vscode from 'vscode';

export interface RuntimeQuickPickCandidate {
    languageId: string;
    languageName: string;
    languageVersion?: string;
    runtimeName: string;
    runtimePath: string;
    runtimeSource: string;
    iconPath?: vscode.IconPath;
    installation: unknown;
    group?: string;
    description?: string;
    reason?: string;
    unsupported?: boolean;
    preferred: boolean;
    active: boolean;
}

export interface RuntimeQuickPickItem extends vscode.QuickPickItem {
    languageId?: string;
    runtimePath?: string;
    installation?: unknown;
}

type RuntimeLanguage = Pick<RuntimeQuickPickCandidate, 'languageId' | 'languageName'>;

export function compareRuntimeLanguages(
    a: RuntimeLanguage,
    b: RuntimeLanguage,
    order: readonly string[],
): number {
    const left = order.indexOf(a.languageId);
    const right = order.indexOf(b.languageId);
    if (left !== right) {
        if (left === -1) return 1;
        if (right === -1) return -1;
        return left - right;
    }
    return a.languageName.localeCompare(b.languageName) || a.languageId.localeCompare(b.languageId);
}

interface RuntimeQuickPickGroup extends RuntimeLanguage {
    primary?: RuntimeQuickPickCandidate;
    alternates: RuntimeQuickPickCandidate[];
}

function compareVersionsDescending(left: string | undefined, right: string | undefined): number {
    if (!left || !right) {
        return 0;
    }

    const leftParts = left.split('.').map((part) => Number.parseInt(part, 10));
    const rightParts = right.split('.').map((part) => Number.parseInt(part, 10));
    const length = Math.max(leftParts.length, rightParts.length);
    for (let index = 0; index < length; index++) {
        const difference = (rightParts[index] || 0) - (leftParts[index] || 0);
        if (difference !== 0) {
            return difference;
        }
    }
    return 0;
}

function toQuickPickItem(
    candidate: RuntimeQuickPickCandidate,
    suggested = false,
): RuntimeQuickPickItem {
    return {
        label: candidate.runtimeName,
        description: [
            candidate.description ?? candidate.runtimeSource,
            suggested ? candidate.reason : undefined,
        ]
            .filter(Boolean)
            .join(' · '),
        detail: candidate.runtimePath,
        iconPath: candidate.iconPath,
        picked: candidate.active,
        languageId: candidate.languageId,
        runtimePath: candidate.runtimePath,
        installation: candidate.installation,
    };
}

/**
 * Builds the cross-language interpreter list using Positron's grouping model:
 * one preferred runtime per language under Suggested, followed by alternate
 * runtimes grouped by their source.
 */
export function buildRuntimeQuickPickItems(
    candidates: readonly RuntimeQuickPickCandidate[],
    languageOrder: readonly string[] = [],
): RuntimeQuickPickItem[] {
    const candidatesByLanguage = new Map<string, RuntimeQuickPickCandidate[]>();
    for (const candidate of candidates) {
        const languageCandidates = candidatesByLanguage.get(candidate.languageId) ?? [];
        languageCandidates.push(candidate);
        candidatesByLanguage.set(candidate.languageId, languageCandidates);
    }

    const groups: RuntimeQuickPickGroup[] = [];
    for (const languageCandidates of candidatesByLanguage.values()) {
        const eligible = languageCandidates.filter((candidate) => !candidate.unsupported);
        const primary = eligible.find((candidate) => candidate.preferred) ?? eligible[0];
        groups.push({
            languageName: languageCandidates[0].languageName,
            languageId: languageCandidates[0].languageId,
            primary,
            alternates: languageCandidates.filter((candidate) => candidate !== primary),
        });
    }
    groups.sort((a, b) => compareRuntimeLanguages(a, b, languageOrder));

    const items: RuntimeQuickPickItem[] = [];
    if (groups.some((group) => group.primary)) {
        items.push({ kind: vscode.QuickPickItemKind.Separator, label: vscode.l10n.t('Suggested') });
        for (const group of groups) {
            if (group.primary) items.push(toQuickPickItem(group.primary, true));
        }
    }

    for (const group of groups) {
        const candidatesBySource = new Map<string, RuntimeQuickPickCandidate[]>();
        for (const candidate of group.alternates) {
            const source = candidate.unsupported
                ? vscode.l10n.t('Unsupported')
                : candidate.group || candidate.runtimeSource || group.languageName;
            const sourceCandidates = candidatesBySource.get(source) ?? [];
            sourceCandidates.push(candidate);
            candidatesBySource.set(source, sourceCandidates);
        }

        for (const [source, sourceCandidates] of candidatesBySource) {
            items.push({
                kind: vscode.QuickPickItemKind.Separator,
                label: source,
            });
            sourceCandidates
                .sort(
                    (left, right) =>
                        compareVersionsDescending(left.languageVersion, right.languageVersion) ||
                        left.runtimeName.localeCompare(right.runtimeName),
                )
                .forEach((candidate) => items.push(toQuickPickItem(candidate)));
        }
    }

    return items;
}
