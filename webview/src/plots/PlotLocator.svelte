<script lang="ts">
    import { onMount } from 'svelte';
    import { localize } from '$lib/localization';
    import type { LocatePointRequest } from '../../../src/rpc/webview/plots';

    let {
        request,
        finish,
        markers,
    }: {
        request: LocatePointRequest.Params;
        finish: (point: LocatePointRequest.Point | null) => void;
        markers: LocatePointRequest.Point[];
    } = $props();
    let dialog: HTMLDialogElement;
    let image: HTMLImageElement;
    let loaded = $state(false);
    let paneWidth = $state(0);
    let paneHeight = $state(0);
    let ratio = $state(1);
    const width = $derived(Math.min(paneWidth, paneHeight * ratio));
    const hint = localize(
        'plots.locator.hint',
        'Click a point on the plot. Press Escape to finish.',
    );

    onMount(() => {
        const element = dialog;
        element.showModal();
        return () => element.close();
    });

    function pick(event: MouseEvent) {
        if (!loaded || event.button !== 0 || !image.complete) return;
        const box = image.getBoundingClientRect();
        if (box.width <= 0 || box.height <= 0) return;
        const x = (event.clientX - box.left) / box.width;
        const y = (event.clientY - box.top) / box.height;
        if (x >= 0 && x <= 1 && y >= 0 && y <= 1) finish({ x, y });
    }
</script>

<dialog bind:this={dialog} aria-label={hint} oncancel={() => finish(null)}>
    <div class="prompt">
        <span>{hint}</span>
        <button onclick={() => finish(null)}
            >{localize('plots.locator.finish', 'Finish picking points')}</button
        >
    </div>
    <div class="pane" bind:clientWidth={paneWidth} bind:clientHeight={paneHeight}>
        <button
            class="bitmap"
            aria-label={hint}
            style:width="{width}px"
            style:height="{width / ratio}px"
            disabled={!loaded}
            onclick={pick}
            oncontextmenu={(e) => {
                e.preventDefault();
                finish(null);
            }}
        >
            <img
                bind:this={image}
                alt={hint}
                src={request.imageUri}
                draggable="false"
                onerror={() => finish(null)}
                onload={() => {
                    if (!image.naturalWidth || !image.naturalHeight) return finish(null);
                    ratio = image.naturalWidth / image.naturalHeight;
                    loaded = true;
                }}
            />
            {#each markers as point}
                <span class="point" style:left="{point.x * 100}%" style:top="{point.y * 100}%"
                ></span>
            {/each}
        </button>
    </div>
</dialog>

<style>
    dialog[open] {
        display: grid;
        grid-template-rows: auto minmax(0, 1fr);
        padding: 0;
        border: none;
        width: 100%;
        height: 100%;
        max-width: none;
        max-height: none;
        color: var(--vscode-foreground);
        background: var(--vscode-editor-background);
    }
    .prompt {
        display: flex;
        justify-content: space-between;
        align-items: center;
        gap: 8px;
        padding: 6px;
    }
    .prompt button {
        flex: none;
        padding: 4px 8px;
        border: none;
        color: var(--vscode-button-foreground);
        background: var(--vscode-button-background);
        cursor: pointer;
    }
    .pane {
        display: grid;
        place-items: center;
        min-height: 0;
        min-width: 0;
    }
    .bitmap {
        position: relative;
        padding: 0;
        border: 0;
        background: transparent;
        cursor: crosshair;
    }
    img {
        display: block;
        width: 100%;
        height: 100%;
        user-select: none;
    }
    .point {
        position: absolute;
        width: 8px;
        height: 8px;
        border: 2px solid white;
        box-shadow: 0 0 0 1px black;
        border-radius: 50%;
        transform: translate(-50%, -50%);
        pointer-events: none;
    }
</style>
