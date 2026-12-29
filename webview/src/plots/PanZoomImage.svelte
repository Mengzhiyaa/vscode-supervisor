<script lang="ts">
    /**
     * PanZoomImage component.
     * A component to pan the image and set the image zoom (scale multiplier).
     * Matches Positron's PanZoomImage component.
     *
     * Copyright (C) 2024-2025 Posit Software, PBC. All rights reserved.
     * Licensed under the Elastic License 2.0. See LICENSE.txt for license information.
     */

    import { ZoomLevel } from './types';

    /**
     * PanZoomImageProps interface matching Positron's PanZoomImageProps.
     */
    interface Props {
        width: number;
        height: number;
        imageUri: string;
        description: string;
        zoom: ZoomLevel;
    }

    let { width, height, imageUri, description, zoom }: Props = $props();

    // State
    let naturalWidth = $state(0);
    let naturalHeight = $state(0);
    let scrollableElement: HTMLDivElement;

    // Handle mouse pan state
    let panPointer = $state<number>();
    let panStartX = 0;
    let panStartY = 0;
    let scrollStartX = 0;
    let scrollStartY = 0;

    const isFit = $derived(zoom === ZoomLevel.Fit);
    const adjustedWidth = $derived(isFit ? naturalWidth : naturalWidth * zoom);
    const adjustedHeight = $derived(isFit ? naturalHeight : naturalHeight * zoom);
    const scrollableWidth = $derived(isFit ? width : adjustedWidth);
    const scrollableHeight = $derived(isFit ? height : adjustedHeight);
    const imageWidth = $derived(isFit ? '100%' : `${adjustedWidth}px`);
    const imageHeight = $derived(isFit ? '100%' : `${adjustedHeight}px`);
    const imageCursor = $derived(
        isFit ? 'default' : panPointer !== undefined ? 'grabbing' : 'grab',
    );

    // Handle image load to get natural dimensions
    function handleImageLoad(event: Event) {
        const img = event.target as HTMLImageElement;
        naturalWidth = img.naturalWidth;
        naturalHeight = img.naturalHeight;
    }

    function startPan(event: PointerEvent) {
        if (isFit || event.button !== 0 || !event.isPrimary || event.pointerType === 'touch')
            return;
        // Let the native scrollbar handle drags on its own track.
        const bounds = scrollableElement.getBoundingClientRect();
        if (
            event.clientX - bounds.left >= scrollableElement.clientWidth ||
            event.clientY - bounds.top >= scrollableElement.clientHeight
        )
            return;
        scrollableElement.setPointerCapture(event.pointerId);
        panPointer = event.pointerId;
        panStartX = event.clientX;
        panStartY = event.clientY;
        scrollStartX = scrollableElement.scrollLeft;
        scrollStartY = scrollableElement.scrollTop;
        event.preventDefault();
    }

    function movePan(event: PointerEvent) {
        if (event.pointerId !== panPointer || isFit) return;
        scrollableElement.scrollLeft = scrollStartX + panStartX - event.clientX;
        scrollableElement.scrollTop = scrollStartY + panStartY - event.clientY;
    }

    function endPan(event: PointerEvent) {
        if (event.pointerId !== panPointer) return;
        panPointer = undefined;
        if (scrollableElement.hasPointerCapture(event.pointerId)) {
            scrollableElement.releasePointerCapture(event.pointerId);
        }
    }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<!-- svelte-ignore a11y_no_noninteractive_tabindex -->
<div
    class="pan-zoom-image-scrollable"
    style:width="{width}px"
    style:height="{height}px"
    style:overflow={isFit ? 'hidden' : 'auto'}
    bind:this={scrollableElement}
    onpointerdown={startPan}
    onpointermove={movePan}
    onpointerup={endPan}
    onpointercancel={endPan}
    onlostpointercapture={endPan}
    onwheel={(event) => {
        if (!event.ctrlKey) event.stopPropagation();
    }}
    role="application"
    tabindex="0"
    aria-label={description}
>
    <div
        class="pan-zoom-image-content"
        style:width="{scrollableWidth}px"
        style:height="{scrollableHeight}px"
    >
        <img
            alt={description}
            class="plot"
            style:width={imageWidth}
            style:height={imageHeight}
            style:object-fit={isFit ? 'contain' : null}
            style:cursor={imageCursor}
            draggable="false"
            src={imageUri}
            onload={handleImageLoad}
        />
    </div>
</div>

<style>
    .pan-zoom-image-scrollable {
        overflow: auto;
        position: relative;
    }

    .pan-zoom-image-scrollable::-webkit-scrollbar {
        width: 10px;
        height: 10px;
    }

    .pan-zoom-image-scrollable::-webkit-scrollbar-track {
        background: transparent;
    }

    .pan-zoom-image-scrollable::-webkit-scrollbar-thumb {
        background: var(--vscode-scrollbarSlider-background);
        border-radius: 5px;
    }

    .pan-zoom-image-scrollable::-webkit-scrollbar-thumb:hover {
        background: var(--vscode-scrollbarSlider-hoverBackground);
    }

    .pan-zoom-image-content {
        display: flex;
        justify-content: center;
        align-items: center;
        min-width: 100%;
        min-height: 100%;
    }

    img.plot {
        display: block;
        flex-shrink: 0;
        user-select: none;
    }
</style>
