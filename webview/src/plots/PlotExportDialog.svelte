<script lang="ts">
    import { onMount, untrack } from 'svelte';
    import { localize } from '$lib/localization';
    import { copyImageToClipboard } from '$lib/imageClipboard';
    import { getRpcConnection } from '$lib/rpc/client';
    import { getErrorMessage } from '@shared/errors';
    import type { PlotExportDefaults, PlotExportOptions } from '../../../src/rpc/webview/plots';

    let {
        plotId,
        mode,
        onclose,
    }: {
        plotId: string;
        mode: 'save' | 'copy';
        onclose: () => void;
    } = $props();

    const rpc = getRpcConnection();
    const title = $derived(
        mode === 'save'
            ? localize('plots.save', 'Save plot')
            : localize('plots.copyCustom', 'Copy plot at custom size'),
    );
    let dialog: HTMLDialogElement;
    let defaults = $state.raw<PlotExportDefaults>();
    let options = $state<PlotExportOptions>();
    let preview = $state('');
    let error = $state('');
    let previewError = $state('');
    let pending = $state(false);
    let pendingCopy = $state('');
    let ratio = 1;
    let pixels: PlotExportOptions | undefined;
    let page: PlotExportOptions | undefined;
    let previewInFlight: Promise<void> | undefined;
    let displayedKey = '';
    let disposed = false;
    const pdf = $derived(options?.format === 'pdf');
    const vector = $derived(pdf || options?.format === 'svg');
    const unit = $derived(pdf ? 'in' : 'px');
    const valid = $derived(
        !!options &&
            (options.intrinsic ||
                [options.width, options.height].every(
                    (n) =>
                        Number.isFinite(n) &&
                        (pdf
                            ? n >= 1 && n <= 100 && Math.round(n * 100) / 100 === n
                            : Number.isInteger(n) && n >= 100 && n <= 10000),
                )),
    );

    function setDimensions(width: number, height: number, preset: string) {
        if (!options) return;
        Object.assign(options, { width, height, preset });
        ratio = width / height;
    }

    function setPage(preset: string) {
        if (!defaults || !options) return;
        const size = defaults.pages[preset];
        if (size) {
            const landscape = options.width > options.height;
            setDimensions(
                landscape ? size.height : size.width,
                landscape ? size.width : size.height,
                preset,
            );
        } else if (preset === 'pane') {
            const { pane, ppi } = defaults;
            const scale = Math.max(ppi, pane.width / 100, pane.height / 100);
            const inches = (px: number) => Math.max(1, Math.round((px / scale) * 100) / 100);
            setDimensions(inches(pane.width), inches(pane.height), 'pane');
        } else {
            options.preset = 'custom';
        }
    }

    function setFormat(format: PlotExportOptions['format'], initial = false) {
        if (!options || !defaults) return;
        const wasPdf = options.format === 'pdf';
        if (!initial && wasPdf !== (format === 'pdf')) {
            if (valid) {
                if (wasPdf) page = $state.snapshot(options);
                else pixels = $state.snapshot(options);
            }
            const draft = wasPdf ? pixels : page;
            if (draft) {
                options = {
                    ...draft,
                    format,
                    locked: options.locked,
                    resolution: options.resolution,
                };
                ratio = options.width / options.height;
                return;
            }
        }
        options.format = format;
        if (format === 'pdf') {
            options.intrinsic = false;
            const saved = defaults.pdfSize;
            if (saved && saved.preset !== 'pane')
                setDimensions(saved.width, saved.height, saved.preset);
            else setPage('pane');
        } else if (initial || wasPdf) {
            const clamp = (n: number) => Math.min(10000, Math.max(100, Math.round(n)));
            setDimensions(clamp(defaults.pane.width), clamp(defaults.pane.height), 'custom');
        }
    }

    function resize(axis: 'width' | 'height', value: number) {
        if (!options) return;
        options[axis] = value;
        options.preset = 'custom';
        if (options.locked && value > 0 && Number.isFinite(ratio) && ratio > 0) {
            const round = (n: number) => (pdf ? Math.round(n * 100) / 100 : Math.round(n));
            if (axis === 'width') options.height = round(value / ratio);
            else options.width = round(value * ratio);
        }
    }

    onMount(() => {
        dialog.showModal();
        void rpc
            .sendRequest<PlotExportDefaults>('plots/exportDefaults', { plotId })
            .then((data) => {
                if (disposed) return;
                defaults = data;
                options = { ...data.options };
                setFormat(mode === 'copy' ? 'png' : options.format, true);
            })
            .catch((reason) => {
                if (!disposed) error = getErrorMessage(reason);
            });
        return () => {
            disposed = true;
            dialog?.close();
        };
    });

    // All previews are PNG at the same scale. Toggling the lock, format or output
    // resolution need not enqueue another render at the kernel.
    const previewKey = $derived(
        !valid || !options
            ? ''
            : options.intrinsic
              ? 'intrinsic'
              : `${unit}:${options.width}x${options.height}`,
    );

    $effect(() => {
        const key = previewKey;
        if (pending || (key && key === displayedKey)) return;
        displayedKey = '';
        preview = '';
        previewError = '';
        if (!key) return;
        const snapshot = untrack(() => $state.snapshot(options!));
        let stale = false;
        const timer = setTimeout(async () => {
            // Keep at most one automatic preview in the render queue.
            if (previewInFlight) await previewInFlight;
            if (stale || disposed || pending) return;
            previewInFlight = rpc
                .sendRequest<string>('plots/exportImage', {
                    plotId,
                    action: 'preview',
                    options: snapshot,
                })
                .then(
                    (result) => {
                        if (!stale) {
                            displayedKey = key;
                            preview = result;
                        }
                    },
                    (reason) => {
                        if (!stale) previewError = getErrorMessage(reason);
                    },
                );
            await previewInFlight;
            previewInFlight = undefined;
        }, 300);
        return () => {
            stale = true;
            clearTimeout(timer);
        };
    });

    $effect(() => {
        // Retry the exact render after a clipboard failure until its dimensions change.
        void previewKey;
        void options?.format;
        void options?.resolution;
        pendingCopy = '';
        error = '';
    });

    async function submit() {
        if (!valid || pending || !options) return;
        pending = true;
        error = '';
        try {
            const result =
                pendingCopy ||
                (await rpc.sendRequest<string | null>('plots/exportImage', {
                    plotId,
                    action: mode,
                    options: $state.snapshot(options),
                }));
            if (!result || disposed) return;
            if (mode === 'copy') {
                pendingCopy = result;
                await copyImageToClipboard(result);
            }
            onclose();
        } catch (reason) {
            error = pendingCopy
                ? localize(
                      'plots.copyUnavailable',
                      'Image could not be copied. Use Save Plot to export it.',
                  )
                : getErrorMessage(reason);
        } finally {
            pending = false;
        }
    }
</script>

<dialog
    bind:this={dialog}
    aria-label={title}
    oncancel={(event) => {
        event.preventDefault();
        if (!pending) onclose();
    }}
>
    <form
        onsubmit={(event) => {
            event.preventDefault();
            void submit();
        }}
    >
        <h2>{title}</h2>
        {#if options && defaults}
            {const size = $derived(
                options.intrinsic && defaults.native ? defaults.native : options,
            )}
            <fieldset disabled={pending}>
                {#if mode === 'save'}
                    <label
                        >{localize('plots.format', 'Format')}
                        <select
                            value={options.format}
                            onchange={(e) =>
                                setFormat(e.currentTarget.value as PlotExportOptions['format'])}
                        >
                            {#each ['png', 'svg', 'jpeg', 'pdf', 'tiff'] as format}
                                <option value={format}>{format.toUpperCase()}</option>
                            {/each}
                        </select>
                    </label>
                {/if}
                {#if pdf}
                    <label
                        >{localize('plots.page', 'PDF page size')}
                        <select
                            value={options.preset}
                            onchange={(e) => setPage(e.currentTarget.value)}
                        >
                            <option value="pane">{localize('plots.pane', 'Plot pane')}</option>
                            {#each Object.keys(defaults.pages) as name}<option value={name}
                                    >{name}</option
                                >{/each}
                            <option value="custom"
                                >{localize('plots.dimensions', 'Custom dimensions')}</option
                            >
                        </select>
                    </label>
                    <label
                        >{localize('plots.orientation', 'Page orientation')}
                        <select
                            value={size.width > size.height ? 'landscape' : 'portrait'}
                            onchange={() =>
                                options &&
                                setDimensions(options.height, options.width, options.preset)}
                        >
                            <option value="portrait"
                                >{localize('plots.portrait', 'Portrait')}</option
                            >
                            <option value="landscape"
                                >{localize('plots.landscape', 'Landscape')}</option
                            >
                        </select>
                    </label>
                {:else if defaults.native}
                    <label class="check"
                        ><input
                            type="checkbox"
                            checked={options.intrinsic}
                            onchange={(event) => {
                                if (options) options.intrinsic = event.currentTarget.checked;
                            }}
                        />
                        {localize('plots.native', 'Intrinsic size')}</label
                    >
                {/if}
                {#each ['width', 'height'] as axis}
                    <label
                        >{axis === 'width'
                            ? localize('plots.sizeWidth', 'Width ({0})', unit)
                            : localize('plots.sizeHeight', 'Height ({0})', unit)}
                        <input
                            type="number"
                            required
                            disabled={options.intrinsic}
                            min={pdf ? 1 : 100}
                            max={pdf ? 100 : 10000}
                            step={pdf ? 0.01 : 1}
                            value={axis === 'width' ? size.width : size.height}
                            oninput={(e) =>
                                resize(
                                    axis === 'width' ? 'width' : 'height',
                                    e.currentTarget.valueAsNumber,
                                )}
                        />
                    </label>
                {/each}
                <label class="check"
                    ><input
                        type="checkbox"
                        disabled={options.intrinsic || (!options.locked && !valid)}
                        checked={options.locked}
                        onchange={(event) => {
                            if (!options) return;
                            options.locked = event.currentTarget.checked;
                            if (options.locked) ratio = size.width / size.height;
                        }}
                    />
                    {localize('plots.lock', 'Maintain aspect ratio')}</label
                >
                {#if !vector}
                    <label
                        >{localize('plots.resolution', 'Image resolution')}
                        <select
                            value={options.resolution}
                            onchange={(event) => {
                                if (options) options.resolution = Number(event.currentTarget.value);
                            }}
                        >
                            {#each defaults.resolutions as resolution}
                                <option value={resolution}>{resolution}×</option>
                            {/each}
                        </select>
                    </label>
                    {#if valid}<output
                            >{Math.round(size.width * options.resolution)} × {Math.round(
                                size.height * options.resolution,
                            )} px</output
                        >{/if}
                {/if}
            </fieldset>
            {#if !valid}
                <div role="alert">
                    {localize(
                        'plots.invalidDimensions',
                        'Each dimension must be 100–10000 px or 1–100 inches for PDF.',
                    )}
                </div>
            {:else}
                <div class="preview">
                    {#if preview}<img
                            src={preview}
                            alt={localize('plots.preview', 'Plot preview')}
                        />
                    {:else if previewError}<span>{previewError}</span>
                    {:else}<span class="codicon codicon-loading codicon-modifier-spin"></span>{/if}
                </div>
            {/if}
        {/if}
        {#if error}<div role="alert">{error}</div>{/if}
        <footer>
            <button type="button" disabled={pending} onclick={onclose}
                >{localize('common.cancel', 'Cancel')}</button
            >
            <button class="primary" type="submit" disabled={!valid || pending}>
                {pendingCopy
                    ? localize('plots.retryCopy', 'Retry copy')
                    : mode === 'save'
                      ? title
                      : localize('common.copy', 'Copy')}
            </button>
        </footer>
    </form>
</dialog>

<style>
    dialog {
        box-sizing: border-box;
        width: min(440px, 96vw);
        max-width: 96vw;
        max-height: 96vh;
        padding: 12px;
        border: 1px solid var(--vscode-widget-border, var(--vscode-panel-border));
        color: var(--vscode-foreground);
        background: var(--vscode-editorWidget-background, var(--vscode-editor-background));
        box-shadow: 0 4px 18px var(--vscode-widget-shadow);
        overflow: auto;
        scrollbar-width: thin;
        scrollbar-color: var(--vscode-scrollbarSlider-background) transparent;
    }
    dialog::backdrop {
        background: rgb(0 0 0 / 35%);
    }
    h2 {
        font-size: 14px;
        margin: 0 0 10px;
    }
    fieldset {
        padding: 0;
        margin: 0;
        border: none;
        min-width: 0;
        display: grid;
        gap: 7px;
    }
    label {
        display: grid;
        grid-template-columns: 1fr minmax(70px, 48%);
        align-items: center;
        gap: 5px;
    }
    .check {
        display: flex;
    }
    select,
    input,
    button {
        min-width: 0;
        font: inherit;
    }
    input,
    select {
        color: var(--vscode-input-foreground);
        background: var(--vscode-input-background);
        border: 1px solid var(--vscode-input-border, transparent);
        padding: 3px;
    }
    .preview {
        height: clamp(64px, 28vh, 240px);
        margin: 10px 0;
        display: grid;
        grid-template: minmax(0, 1fr) / minmax(0, 1fr);
        place-items: center;
        overflow: hidden;
    }
    img {
        width: 100%;
        height: 100%;
        object-fit: contain;
        min-height: 0;
    }
    output {
        text-align: right;
        color: var(--vscode-descriptionForeground);
    }
    [role='alert'] {
        color: var(--vscode-errorForeground);
        margin-top: 8px;
    }
    footer {
        display: flex;
        justify-content: flex-end;
        gap: 6px;
        margin-top: 12px;
    }
    button {
        cursor: pointer;
        border: none;
        padding: 5px 10px;
        background: var(--vscode-button-secondaryBackground);
        color: var(--vscode-button-secondaryForeground);
    }
    .primary {
        background: var(--vscode-button-background);
        color: var(--vscode-button-foreground);
    }
    button:disabled {
        opacity: 0.6;
        cursor: default;
    }
    :focus-visible {
        outline: 1px solid var(--vscode-focusBorder);
    }
</style>
