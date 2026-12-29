<!--
    ActionBar.svelte

    Toolbar component for console actions.
    Uses DynamicActionBar for overflow support.
    Mirrors: positron/.../components/actionBar.tsx
-->
<script lang="ts">
    import ActionBarButton from '../shared/ActionBarButton.svelte';
    import type { ConsoleState } from '../types/console';
    import DynamicActionBar, { type DynamicAction } from '../shared/DynamicActionBar.svelte';
    import CurrentWorkingDirectory from './CurrentWorkingDirectory.svelte';
    import ConsoleInfoButton from './ConsoleInfoButton.svelte';
    import ConsoleResourceMonitor from './ConsoleResourceMonitor.svelte';
    import ContextMenu, { type ContextMenuEntry } from '../shared/ContextMenu.svelte';
    import { localize } from '$lib/localization';

    interface SessionInfo {
        id: string;
        name: string;
        runtimeName: string;
        state: ConsoleState;
        runtimeState: ConsoleState;
        runtimePath?: string;
        runtimeDisplayPath?: string;
        runtimeVersion?: string;
        runtimeSource?: string;
    }

    interface ActionBarProps {
        readonly currentWorkingDirectory: string;
        readonly stateLabel: string;
        readonly interruptible: boolean;
        readonly submitting?: boolean;
        readonly interrupting: boolean;
        readonly restarting: boolean;
        readonly showDeleteButton?: boolean;
        readonly canShutdown: boolean;
        readonly canStart: boolean;
        readonly traceEnabled: boolean;
        readonly session?: SessionInfo;
        readonly switchableSessions: SessionInfo[];
        readonly onSelectSession: (id: string) => void;
        readonly onShowTabs: () => void;
        readonly resourceUsageHistory?: Array<{ cpu_percent: number; memory_bytes: number }>;
        readonly showResourceMonitor?: boolean;
        readonly onInterrupt: () => void;
        readonly onRestart: () => void;
        readonly onClear: () => void;
        readonly onToggleWordWrap: () => void;
        readonly onToggleTrace: () => void;
        readonly onDeleteSession: () => void;
        readonly onOpenInEditor: () => void;
        readonly onToggleResourceMonitor?: () => void;
    }

    let {
        currentWorkingDirectory,
        stateLabel,
        interruptible,
        submitting = false,
        interrupting,
        restarting,
        showDeleteButton = false,
        canShutdown,
        canStart,
        traceEnabled,
        session,
        switchableSessions,
        onSelectSession,
        onShowTabs,
        resourceUsageHistory = [],
        showResourceMonitor = true,
        onInterrupt,
        onRestart,
        onClear,
        onToggleWordWrap,
        onToggleTrace,
        onDeleteSession,
        onOpenInEditor,
        onToggleResourceMonitor,
    }: ActionBarProps = $props();

    let actionBarElement = $state<HTMLDivElement | null>(null);
    let contextMenuPoint = $state<{ x: number; y: number } | null>(null);
    const contextMenuEntries = $derived.by((): ContextMenuEntry[] => [
        {
            label: localize('console.showResourceMonitor', 'Show Resource Monitor'),
            checked: showResourceMonitor,
            onSelected: () => onToggleResourceMonitor?.(),
        },
    ]);

    // Localized strings (Positron pattern)
    const positronInterruptExecution = localize(
        'console.interruptExecution',
        'Interrupt Execution',
    );
    const positronRestartSession = $derived(
        localize(
            'console.restartLanguage',
            'Restart {0}',
            session?.runtimeName ?? localize('console.session', 'Session'),
        ),
    );
    const positronToggleWordWrap = localize('console.toggleWordWrap', 'Toggle Word Wrap');
    const positronClearConsole = localize('console.clearConsole', 'Clear Console');
    const positronToggleTrace = localize('console.toggleTrace', 'Toggle Trace');
    const positronDeleteSession = localize('console.deleteSession', 'Delete Session');
    const positronOpenInEditor = localize('console.openInEditor', 'Open in Editor');
    const RESOURCE_MONITOR_MAX_WIDTH = 180;

    // --- Build DynamicActionBar actions ---
    const leftActions: DynamicAction[] = $derived.by(() => [
        {
            fixedWidth: 24,
            text: currentWorkingDirectory,
            minWidth: 84,
            separator: false,
            component: cwdSnippet,
        },
    ]);

    const rightActions: DynamicAction[] = $derived.by(() => {
        const actions: DynamicAction[] = [];

        // State label (Positron: appears first, followed by separator)
        if (stateLabel.length) {
            actions.push({
                fixedWidth: 4,
                text: stateLabel,
                minWidth: 28,
                separator: false,
                component: stateLabelSnippet,
            });
        }

        // Interrupt (conditional).
        if (interruptible || submitting) {
            actions.push({
                fixedWidth: 24,
                separator: false,
                component: interruptSnippet,
                overflowMenuItem: {
                    label: positronInterruptExecution,
                    icon: 'positron-interrupt-runtime',
                    disabled: interrupting,
                    onSelected: () => onInterrupt(),
                },
            });
        }

        // Match Positron's right-hand action group: the interrupt button is
        // followed immediately by the resource monitor. The monitor remains
        // shrinkable so the working directory yields space gracefully.
        if (showResourceMonitor && resourceUsageHistory.length > 0 && session?.state !== 'exited') {
            actions.push({
                fixedWidth: RESOURCE_MONITOR_MAX_WIDTH,
                minWidth: 92,
                separator: true,
                component: resourceMonitorSnippet,
            });
        }

        // Restart (separator after restart, before word wrap group)
        actions.push({
            fixedWidth: 24,
            separator: true,
            component: restartSnippet,
            overflowMenuItem: {
                label: positronRestartSession,
                icon: 'refresh',
                disabled: !canShutdown || restarting,
                onSelected: () => onRestart(),
            },
        });

        if (showDeleteButton) {
            actions.push({
                fixedWidth: 24,
                separator: false,
                component: deleteSnippet,
                overflowMenuItem: {
                    label: positronDeleteSession,
                    icon: 'trash',
                    disabled: !(canShutdown || canStart),
                    onSelected: () => onDeleteSession(),
                },
            });
        }

        // Console Info (separator after, before trace/word wrap group)
        actions.push({
            fixedWidth: 24,
            separator: true,
            component: consoleInfoSnippet,
        });

        if (import.meta.env.DEV || traceEnabled) {
            actions.push({
                fixedWidth: 24,
                separator: false,
                component: traceSnippet,
                overflowMenuItem: {
                    label: positronToggleTrace,
                    icon: 'wand',
                    onSelected: () => onToggleTrace(),
                },
            });
        }

        // Toggle Word Wrap
        actions.push({
            fixedWidth: 24,
            separator: true,
            component: wordWrapSnippet,
            overflowMenuItem: {
                label: positronToggleWordWrap,
                icon: 'word-wrap',
                onSelected: () => onToggleWordWrap(),
            },
        });

        // Open in Editor
        actions.push({
            fixedWidth: 24,
            separator: true,
            component: openInEditorSnippet,
            overflowMenuItem: {
                label: positronOpenInEditor,
                icon: 'positron-open-in-editor',
                onSelected: () => onOpenInEditor(),
            },
        });

        // Clear console (last, no separator)
        actions.push({
            fixedWidth: 24,
            separator: false,
            component: clearSnippet,
            overflowMenuItem: {
                label: positronClearConsole,
                icon: 'clear-all',
                onSelected: () => onClear(),
            },
        });

        return actions;
    });
</script>

<!-- Svelte Snippets -->
{#snippet cwdSnippet()}
    <CurrentWorkingDirectory directoryLabel={currentWorkingDirectory} />
{/snippet}

{#snippet stateLabelSnippet()}
    <div class="state-label" role="status" aria-live="polite">{stateLabel}</div>
{/snippet}

{#snippet resourceMonitorSnippet()}
    <ConsoleResourceMonitor busy={interruptible} {resourceUsageHistory} />
{/snippet}

{#snippet interruptSnippet()}
    <ActionBarButton
        icon="positron-interrupt-runtime"
        buttonClass="interrupt"
        ariaLabel={positronInterruptExecution}
        tooltip={positronInterruptExecution}
        disabled={interrupting}
        onclick={() => onInterrupt()}
    />
{/snippet}

{#snippet restartSnippet()}
    <ActionBarButton
        icon="refresh"
        ariaLabel={positronRestartSession}
        tooltip={positronRestartSession}
        disabled={!canShutdown || restarting}
        onclick={() => onRestart()}
    />
{/snippet}

{#snippet deleteSnippet()}
    <ActionBarButton
        icon="trash"
        ariaLabel={positronDeleteSession}
        tooltip={positronDeleteSession}
        disabled={!(canShutdown || canStart)}
        onclick={() => onDeleteSession()}
    />
{/snippet}

{#snippet consoleInfoSnippet()}
    <ConsoleInfoButton {session} />
{/snippet}

{#snippet traceSnippet()}
    <ActionBarButton
        icon="wand"
        ariaLabel={positronToggleTrace}
        tooltip={positronToggleTrace}
        onclick={() => onToggleTrace()}
    />
{/snippet}

{#snippet wordWrapSnippet()}
    <ActionBarButton
        icon="word-wrap"
        ariaLabel={positronToggleWordWrap}
        tooltip={positronToggleWordWrap}
        onclick={() => onToggleWordWrap()}
    />
{/snippet}

{#snippet openInEditorSnippet()}
    <ActionBarButton
        icon="positron-open-in-editor"
        ariaLabel={positronOpenInEditor}
        tooltip={positronOpenInEditor}
        onclick={() => onOpenInEditor()}
    />
{/snippet}

{#snippet clearSnippet()}
    <ActionBarButton
        icon="clear-all"
        ariaLabel={positronClearConsole}
        tooltip={positronClearConsole}
        onclick={() => onClear()}
    />
{/snippet}

<div
    bind:this={actionBarElement}
    class="console-action-bar"
    role="toolbar"
    aria-label={localize('console.actions', 'Console actions')}
    tabindex="-1"
    data-trace-enabled={traceEnabled}
    oncontextmenu={(event) => {
        // The host stops publishing samples when the monitor is hidden.
        if (!onToggleResourceMonitor || !session || session.state === 'exited') return;
        const target = event.target as Element;
        if (
            target.closest('button, select, input, a') &&
            !target.closest('.console-resource-monitor')
        )
            return;
        event.preventDefault();
        contextMenuPoint = { x: event.clientX, y: event.clientY };
    }}
>
    {#if switchableSessions.length > 1}
        <select
            class="session-selector"
            aria-label={localize('console.switchSession', 'Switch Console Session')}
            value={session?.id}
            onchange={(event) => {
                const selector = event.currentTarget;
                const index = selector.selectedIndex;
                selector.value = session?.id ?? '';
                if (index < 0) return;
                if (index < switchableSessions.length)
                    onSelectSession(switchableSessions[index].id);
                else onShowTabs();
            }}
        >
            {#each switchableSessions as item (item.id)}
                <option value={item.id}>
                    {item.state === 'exited'
                        ? localize(
                              'console.exitedSession',
                              '{0} (Exited)',
                              item.name || item.runtimeName,
                          )
                        : item.name || item.runtimeName}
                </option>
            {/each}
            <option disabled>────────</option>
            <option>{localize('console.showTabs', 'Show Tabs')}</option>
        </select>
    {/if}
    <DynamicActionBar
        {leftActions}
        {rightActions}
        paddingLeft={8}
        paddingRight={8}
        borderTop={true}
        borderBottom={true}
    />
</div>

{#if contextMenuPoint && actionBarElement}
    <ContextMenu
        entries={contextMenuEntries}
        anchorEl={actionBarElement}
        anchorPoint={contextMenuPoint}
        onclose={() => (contextMenuPoint = null)}
    />
{/if}

<style>
    .session-selector {
        max-width: min(36%, 220px);
        margin: 3px 0 3px 6px;
        color: var(--vscode-dropdown-foreground);
        background: var(--vscode-dropdown-background);
        border: 1px solid var(--vscode-dropdown-border, transparent);
    }

    .console-action-bar {
        display: flex;
        --positron-action-bar-bg: var(
            --vscode-positronActionBar-background,
            var(--vscode-panel-background, var(--vscode-editor-background))
        );
        --positron-action-bar-border: var(
            --vscode-positronActionBar-border,
            var(--vscode-panel-border)
        );
        --console-action-bar-foreground: var(
            --vscode-positronActionBar-foreground,
            var(--vscode-foreground)
        );
        --console-action-bar-hover-background: var(
            --vscode-positronActionBar-hoverBackground,
            var(--vscode-toolbar-hoverBackground)
        );
    }

    .console-action-bar :global(.positron-dynamic-action-bar) {
        flex: 1;
        min-width: 0;
        height: var(--vscode-positronActionBar-height, 28px);
    }

    .console-action-bar :global(.action-bar-button),
    .console-action-bar :global(.action-bar-menu-button) {
        width: 24px;
        justify-content: center;
        color: var(--console-action-bar-foreground);
    }

    .console-action-bar :global(.action-bar-button:disabled) {
        opacity: 0.4;
    }

    .console-action-bar :global(.action-bar-button:hover:not(:disabled)),
    .console-action-bar :global(.action-bar-menu-button:hover:not(:disabled)) {
        background: var(--console-action-bar-hover-background);
    }

    .console-action-bar :global(.action-bar-separator::after) {
        background: var(--vscode-positronActionBar-separator, var(--positron-action-bar-border));
    }

    .console-action-bar :global(.action-bar-button.interrupt .action-bar-button-icon::before) {
        color: var(--vscode-errorForeground, #f44747);
    }

    .state-label {
        color: var(--console-action-bar-foreground);
        font-size: 12px;
        min-width: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }
</style>
