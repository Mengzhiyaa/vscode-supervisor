import { expect, test } from '@playwright/test';
import {
    DataExplorerMethods,
    createDataExplorerBackendState,
    createDataExplorerSchemaColumn,
} from '../harness/domains';
import { openWebviewPage } from '../harness/page';

interface DataRequestParams {
    startRow: number;
    endRow: number;
    rowIndices?: number[];
    columns: number[];
    requestId: number;
    generation: number;
}

interface SchemaRequestParams {
    columns: number[];
    requestId: number;
}

async function initializeExplorerFixture(
    backend: Awaited<ReturnType<typeof openWebviewPage>>,
    options: {
        backendState?: ReturnType<typeof createDataExplorerBackendState>;
        columns?: ReturnType<typeof createDataExplorerSchemaColumn>[];
        data?: Array<Array<number | string>>;
    } = {},
) {
    const schemaColumns = options.columns ?? [
        createDataExplorerSchemaColumn({
            column_name: 'id',
            column_index: 0,
            type_name: 'INTEGER',
            type_display: 'integer',
        }),
        createDataExplorerSchemaColumn({
            column_name: 'species',
            column_index: 1,
            type_name: 'VARCHAR',
            type_display: 'string',
        }),
    ];
    backend.onNotification(DataExplorerMethods.requestSchema, async (notification) => {
        const params = notification.params as SchemaRequestParams;
        const requestedColumns = new Set(params.columns);
        await backend.notify(DataExplorerMethods.schema, {
            columns: schemaColumns.filter((column) => requestedColumns.has(column.column_index)),
            requestId: params.requestId,
        });
    });
    await backend.notify(DataExplorerMethods.initialize, {
        identifier: 'fixture-table',
        displayName: 'Fixture Table',
        backendState: options.backendState ?? createDataExplorerBackendState(),
    });
    await backend.notify(DataExplorerMethods.schema, {
        columns: schemaColumns,
    });
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.requestData))
        .toBeGreaterThan(0);
    const dataRequest = backend.notifications(DataExplorerMethods.requestData).at(-1)!;
    const dataRequestParams = dataRequest.params as DataRequestParams;
    const requestedRowCount =
        dataRequestParams.rowIndices?.length ??
        Math.max(0, dataRequestParams.endRow - dataRequestParams.startRow);
    const data = options.data ?? [
        ['1', '2', '3'],
        ['setosa', 'versicolor', 'virginica'],
    ];
    await backend.notify(DataExplorerMethods.data, {
        startRow: dataRequestParams.startRow,
        endRow: dataRequestParams.endRow,
        rowIndices: dataRequestParams.rowIndices,
        columnIndices: dataRequestParams.columns,
        requestId: dataRequestParams.requestId,
        generation: dataRequestParams.generation,
        columns: data.map((column) =>
            Array.from({ length: requestedRowCount }, (_, rowOffset) => column[rowOffset] ?? ''),
        ),
    });
}

function mirrorDataExplorerPanelState(backend: Awaited<ReturnType<typeof openWebviewPage>>) {
    backend.onNotification(DataExplorerMethods.setLayout, async (notification) => {
        const params = notification.params as { layout: 'SummaryOnLeft' | 'SummaryOnRight' };
        await backend.notify(DataExplorerMethods.layoutChanged, {
            layout: params.layout,
        });
    });

    backend.onNotification(DataExplorerMethods.setSummaryCollapsed, async (notification) => {
        const params = notification.params as { collapsed: boolean };
        await backend.notify(DataExplorerMethods.summaryCollapsedChanged, {
            collapsed: params.collapsed,
        });
    });

    backend.onNotification(DataExplorerMethods.setSummaryWidth, async (notification) => {
        const params = notification.params as { summaryWidth: number };
        await backend.notify(DataExplorerMethods.summaryWidthChanged, params);
    });

    backend.onNotification(DataExplorerMethods.setSelection, async (notification) => {
        await backend.notify(DataExplorerMethods.selectionChanged, notification.params);
    });
}

test('data explorer initializes, renders schema, and requests visible data', async ({ page }) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.ready), {
            timeout: 15_000,
        })
        .toBeGreaterThan(0);

    await backend.notify(DataExplorerMethods.initialize, {
        identifier: 'fixture-table',
        displayName: 'Fixture Table',
        backendState: createDataExplorerBackendState({
            table_shape: { num_rows: 120, num_columns: 2 },
            table_unfiltered_shape: { num_rows: 120, num_columns: 2 },
        }),
    });
    await backend.notify(DataExplorerMethods.schema, {
        columns: [
            createDataExplorerSchemaColumn({
                column_name: 'id',
                column_index: 0,
                type_name: 'INTEGER',
                type_display: 'integer',
            }),
            createDataExplorerSchemaColumn({
                column_name: 'species',
                column_index: 1,
                type_name: 'VARCHAR',
                type_display: 'string',
            }),
        ],
    });

    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.requestData))
        .toBeGreaterThan(0);
    const columnWidthRequest = backend.notifications(DataExplorerMethods.requestData)[0];
    const columnWidthRequestParams = columnWidthRequest.params as DataRequestParams;
    expect(columnWidthRequestParams.rowIndices).toHaveLength(10);
    await backend.notify(DataExplorerMethods.data, {
        startRow: columnWidthRequestParams.startRow,
        endRow: columnWidthRequestParams.endRow,
        rowIndices: columnWidthRequestParams.rowIndices,
        columnIndices: columnWidthRequestParams.columns,
        requestId: columnWidthRequestParams.requestId,
        generation: columnWidthRequestParams.generation,
        columns: columnWidthRequestParams.columns.map((columnIndex) =>
            columnWidthRequestParams.rowIndices!.map((rowIndex) => `${columnIndex}:${rowIndex}`),
        ),
    });
    await expect
        .poll(() =>
            backend.notifications(DataExplorerMethods.requestData).find((message) => {
                const params = message.params as {
                    columns?: number[];
                    rowIndices?: number[];
                };
                return (
                    Array.isArray(params.columns) &&
                    params.columns.includes(0) &&
                    params.columns.includes(1) &&
                    (params.rowIndices?.length ?? 0) > 50
                );
            }),
        )
        .toBeTruthy();
    const dataRequest = backend.notifications(DataExplorerMethods.requestData).find((message) => {
        const params = message.params as {
            columns?: number[];
            rowIndices?: number[];
        };
        return (
            Array.isArray(params.columns) &&
            params.columns.includes(0) &&
            params.columns.includes(1) &&
            (params.rowIndices?.length ?? 0) > 50
        );
    })!;
    expect(dataRequest.params).toMatchObject({
        columns: expect.arrayContaining([0, 1]),
    });
    const dataRequestParams = dataRequest.params as DataRequestParams;
    expect(dataRequestParams.rowIndices?.length).toBeGreaterThan(50);

    await backend.notify(DataExplorerMethods.data, {
        startRow: dataRequestParams.startRow,
        endRow: dataRequestParams.endRow,
        rowIndices: dataRequestParams.rowIndices,
        columnIndices: [0, 1],
        requestId: dataRequestParams.requestId,
        generation: dataRequestParams.generation,
        columns: [
            dataRequestParams.rowIndices!.map((rowIndex) => `${rowIndex + 1}`),
            dataRequestParams.rowIndices!.map(
                (rowIndex) => ['setosa', 'versicolor', 'virginica'][rowIndex] ?? '',
            ),
        ],
    });

    await expect(
        page
            .locator('.right-column .data-grid-column-header .title')
            .getByText('id', { exact: true }),
    ).toBeVisible();
    await expect(
        page
            .locator('.right-column .data-grid-column-header .title')
            .getByText('species', { exact: true }),
    ).toBeVisible();
    await expect(page.locator('.status-bar')).toContainText('120');
    await expect(page.locator('.status-bar')).toContainText('2');
});

test('data explorer keeps scrollbar thumbs synchronized without changing the other axis', async ({
    page,
}) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });

    const columns = Array.from({ length: 20 }, (_, columnIndex) =>
        createDataExplorerSchemaColumn({
            column_name: `column_${columnIndex}`,
            column_index: columnIndex,
            type_name: 'INTEGER',
            type_display: 'integer',
        }),
    );

    backend.onNotification(DataExplorerMethods.requestData, async (notification) => {
        const params = notification.params as DataRequestParams;
        const rowCount = Math.max(0, params.endRow - params.startRow);
        await backend.notify(DataExplorerMethods.data, {
            startRow: params.startRow,
            endRow: params.endRow,
            rowIndices: params.rowIndices,
            columnIndices: params.columns,
            requestId: params.requestId,
            generation: params.generation,
            columns: params.columns.map((columnIndex) =>
                Array.from(
                    { length: rowCount },
                    (_, rowOffset) => `${columnIndex}:${params.startRow + rowOffset}`,
                ),
            ),
        });
    });

    await backend.notify(DataExplorerMethods.initialize, {
        identifier: 'scrollbar-fixture',
        displayName: 'Scrollbar Fixture',
        backendState: createDataExplorerBackendState({
            table_shape: { num_rows: 100, num_columns: columns.length },
            table_unfiltered_shape: { num_rows: 100, num_columns: columns.length },
        }),
    });
    await backend.notify(DataExplorerMethods.schema, { columns });
    const tableGrid = page.locator('.data-grid[data-grid-role="table"]');
    const waffle = tableGrid.locator('.data-grid-waffle');
    const horizontalScrollbar = tableGrid.locator(
        '[role="scrollbar"][aria-orientation="horizontal"]',
    );
    const verticalScrollbar = tableGrid.locator('[role="scrollbar"][aria-orientation="vertical"]');
    const horizontalThumb = horizontalScrollbar.locator('.thumb');
    const verticalThumb = verticalScrollbar.locator('.thumb');

    await expect(horizontalScrollbar).toBeVisible();
    await expect(verticalScrollbar).toBeVisible();
    await expect(horizontalScrollbar).toHaveAttribute('aria-valuenow', '0');
    await expect(verticalScrollbar).toHaveAttribute('aria-valuenow', '0');
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.requestData))
        .toBeGreaterThan(0);
    await page.waitForTimeout(100);
    const requestCountBeforeHorizontalScroll = backend.notificationCount(
        DataExplorerMethods.requestData,
    );

    await waffle.hover();
    await page.mouse.wheel(600, 0);

    await expect
        .poll(async () => Number(await horizontalScrollbar.getAttribute('aria-valuenow')))
        .toBeGreaterThan(0);
    await expect
        .poll(async () =>
            horizontalThumb.evaluate((element) =>
                Number.parseFloat(getComputedStyle(element).left),
            ),
        )
        .toBeGreaterThan(0);
    await expect(verticalScrollbar).toHaveAttribute('aria-valuenow', '0');
    await page.waitForTimeout(100);
    expect(backend.notificationCount(DataExplorerMethods.requestData)).toBe(
        requestCountBeforeHorizontalScroll,
    );

    const horizontalPosition = await horizontalScrollbar.getAttribute('aria-valuenow');
    const verticalThumbBox = await verticalThumb.boundingBox();
    expect(verticalThumbBox).not.toBeNull();
    await page.mouse.move(
        verticalThumbBox!.x + verticalThumbBox!.width / 2,
        verticalThumbBox!.y + verticalThumbBox!.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
        verticalThumbBox!.x + verticalThumbBox!.width / 2,
        verticalThumbBox!.y + verticalThumbBox!.height / 2 + 80,
    );
    await page.mouse.up();

    await expect
        .poll(async () => Number(await verticalScrollbar.getAttribute('aria-valuenow')))
        .toBeGreaterThan(0);
    await expect(horizontalScrollbar).toHaveAttribute('aria-valuenow', horizontalPosition!);

    await waffle.hover();
    await page.mouse.wheel(0, 1_600);
    const firstVisibleRow = Number(
        await tableGrid.locator('.data-grid-row-header').first().getAttribute('data-row-index'),
    );
    expect(
        backend
            .notifications(DataExplorerMethods.requestData)
            .some((notification) =>
                (notification.params as DataRequestParams).rowIndices?.includes(firstVisibleRow),
            ),
    ).toBe(true);
});

test('data explorer overscans rows and only processes the latest viewport while loading', async ({
    page,
}) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    await expect(page.locator('.positron-data-explorer')).toBeVisible({
        timeout: 15_000,
    });

    await backend.notify(DataExplorerMethods.initialize, {
        identifier: 'overscan-fixture',
        displayName: 'Overscan Fixture',
        backendState: createDataExplorerBackendState({
            table_shape: { num_rows: 1_000, num_columns: 2 },
            table_unfiltered_shape: { num_rows: 1_000, num_columns: 2 },
        }),
    });
    await backend.notify(DataExplorerMethods.schema, {
        columns: [
            createDataExplorerSchemaColumn({
                column_name: 'id',
                column_index: 0,
            }),
            createDataExplorerSchemaColumn({
                column_name: 'value',
                column_index: 1,
            }),
        ],
    });

    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.requestData))
        .toBeGreaterThan(0);
    const columnWidthRequest = backend.notifications(DataExplorerMethods.requestData)[0];
    const columnWidthParams = columnWidthRequest.params as DataRequestParams;
    expect(columnWidthParams.rowIndices).toHaveLength(10);
    await backend.notify(DataExplorerMethods.data, {
        startRow: columnWidthParams.startRow,
        endRow: columnWidthParams.endRow,
        rowIndices: columnWidthParams.rowIndices,
        columnIndices: columnWidthParams.columns,
        requestId: columnWidthParams.requestId,
        generation: columnWidthParams.generation,
        columns: columnWidthParams.columns.map((columnIndex) =>
            columnWidthParams.rowIndices!.map((rowIndex) => `${columnIndex}:${rowIndex}`),
        ),
    });

    await expect.poll(() => backend.notificationCount(DataExplorerMethods.requestData)).toBe(2);
    const initialRequest = backend.notifications(DataExplorerMethods.requestData)[1];
    const initialParams = initialRequest.params as DataRequestParams;
    expect(initialParams.rowIndices?.length).toBeGreaterThan(50);

    const tableGrid = page.locator('.data-grid[data-grid-role="table"]');
    const waffle = tableGrid.locator('.data-grid-waffle');
    const verticalScrollbar = tableGrid.locator('[role="scrollbar"][aria-orientation="vertical"]');
    await waffle.hover();
    await page.mouse.wheel(0, 2_000);
    await page.mouse.wheel(0, 4_000);
    await page.mouse.wheel(0, 8_000);
    await expect
        .poll(async () => Number(await verticalScrollbar.getAttribute('aria-valuenow')))
        .toBeGreaterThan(0);

    // The first request remains in flight. Like Positron, intermediate
    // viewports are overwritten instead of being sent to the kernel.
    await page.waitForTimeout(100);
    expect(backend.notificationCount(DataExplorerMethods.requestData)).toBe(2);

    await backend.notify(DataExplorerMethods.data, {
        startRow: initialParams.startRow,
        endRow: initialParams.endRow,
        rowIndices: initialParams.rowIndices,
        columnIndices: initialParams.columns,
        requestId: initialParams.requestId,
        generation: initialParams.generation,
        columns: initialParams.columns.map((columnIndex) =>
            initialParams.rowIndices!.map((rowIndex) => `${columnIndex}:${rowIndex}`),
        ),
    });

    await expect.poll(() => backend.notificationCount(DataExplorerMethods.requestData)).toBe(3);
    const latestParams = backend.notifications(DataExplorerMethods.requestData).at(-1)!
        .params as DataRequestParams;
    const firstVisibleRow = Number(
        await tableGrid
            .locator('.data-grid-row-header[data-row-index]')
            .first()
            .getAttribute('data-row-index'),
    );
    expect(latestParams.rowIndices).toContain(firstVisibleRow);
});

test('data explorer preserves numeric special-value sentinels without reclassifying literal strings', async ({
    page,
}) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });

    await initializeExplorerFixture(backend, {
        data: [[0], ['NULL']],
    });

    const sentinelValue = page.locator(
        '.data-grid-row-cell[data-column-index="0"][data-row-index="0"] .text-value',
    );
    const literalValue = page.locator(
        '.data-grid-row-cell[data-column-index="1"][data-row-index="0"] .text-value',
    );
    await expect(sentinelValue).toHaveText('NULL');
    await expect(sentinelValue).toHaveClass(/special-value/);
    await expect(literalValue).toHaveText('NULL');
    await expect(literalValue).not.toHaveClass(/special-value/);
});

test('data explorer requests visible schema for a zero-row table', async ({ page }) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });

    await backend.notify(DataExplorerMethods.initialize, {
        identifier: 'empty-table',
        displayName: 'Empty Table',
        backendState: createDataExplorerBackendState({
            table_shape: { num_rows: 0, num_columns: 2 },
            table_unfiltered_shape: { num_rows: 0, num_columns: 2 },
        }),
    });

    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.requestData))
        .toBeGreaterThan(0);
    const request = backend.notifications(DataExplorerMethods.requestData).at(-1)!;
    const params = request.params as DataRequestParams;
    expect(params).toMatchObject({
        startRow: 0,
        endRow: 0,
        columns: expect.arrayContaining([0, 1]),
    });

    const schema = [
        createDataExplorerSchemaColumn({
            column_name: 'id',
            column_index: 0,
            type_name: 'INTEGER',
            type_display: 'integer',
        }),
        createDataExplorerSchemaColumn({
            column_name: 'species',
            column_index: 1,
            type_name: 'VARCHAR',
            type_display: 'string',
        }),
    ];
    await backend.notify(DataExplorerMethods.data, {
        startRow: 0,
        endRow: 0,
        columnIndices: params.columns,
        columns: params.columns.map(() => []),
        schema,
        requestId: params.requestId,
        generation: params.generation,
    });

    await expect(
        page
            .locator('.data-grid-column-header[data-column-index="0"]')
            .getByText('id', { exact: true }),
    ).toBeVisible();
    await expect(
        page
            .locator('.data-grid-column-header[data-column-index="1"]')
            .getByText('species', { exact: true }),
    ).toBeVisible();
    await expect(page.locator('.status-bar')).toContainText('0');
});

test('data explorer ignores a data response from an invalidated generation', async ({ page }) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    await initializeExplorerFixture(backend);

    const initialRequest = backend.notifications(DataExplorerMethods.requestData).at(-1)!;
    const initialParams = initialRequest.params as DataRequestParams;
    const requestCount = backend.notificationCount(DataExplorerMethods.requestData);
    await backend.notify(DataExplorerMethods.dataInvalidated, {
        generation: initialParams.generation + 1,
        schemaChanged: false,
    });
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.requestData))
        .toBeGreaterThan(requestCount);
    await expect
        .poll(() =>
            backend
                .notifications(DataExplorerMethods.requestData)
                .some(
                    (request) =>
                        (request.params as DataRequestParams).generation ===
                        initialParams.generation + 1,
                ),
        )
        .toBe(true);
    const currentRequest = backend
        .notifications(DataExplorerMethods.requestData)
        .find(
            (request) =>
                (request.params as DataRequestParams).generation === initialParams.generation + 1,
        )!;
    const currentParams = currentRequest.params as DataRequestParams;

    await backend.notify(DataExplorerMethods.data, {
        startRow: initialParams.startRow,
        endRow: initialParams.endRow,
        columnIndices: initialParams.columns,
        columns: [['stale'], ['stale']],
        requestId: initialParams.requestId,
        generation: initialParams.generation,
    });
    await backend.notify(DataExplorerMethods.data, {
        startRow: currentParams.startRow,
        endRow: currentParams.endRow,
        rowIndices: currentParams.rowIndices,
        columnIndices: currentParams.columns,
        columns: currentParams.columns.map(() => currentParams.rowIndices!.map(() => 'fresh')),
        requestId: currentParams.requestId,
        generation: currentParams.generation,
    });

    await expect(
        page.locator('.data-grid-row-cell').filter({ hasText: 'fresh' }).first(),
    ).toBeVisible();
    await expect(page.getByText('stale')).toHaveCount(0);
});

test('data explorer renders row-label placeholders until row labels are cached', async ({
    page,
}) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.ready), {
            timeout: 15_000,
        })
        .toBeGreaterThan(0);

    await backend.notify(DataExplorerMethods.initialize, {
        identifier: 'fixture-table',
        displayName: 'Fixture Table',
        backendState: createDataExplorerBackendState({
            table_shape: { num_rows: 12, num_columns: 2 },
            table_unfiltered_shape: { num_rows: 12, num_columns: 2 },
            has_row_labels: true,
        }),
    });
    await backend.notify(DataExplorerMethods.schema, {
        columns: [
            createDataExplorerSchemaColumn({
                column_name: 'id',
                column_index: 0,
                type_name: 'INTEGER',
                type_display: 'integer',
            }),
            createDataExplorerSchemaColumn({
                column_name: 'species',
                column_index: 1,
                type_name: 'VARCHAR',
                type_display: 'string',
            }),
        ],
    });

    const firstRowHeader = page.locator('.data-grid-row-header[data-row-index="0"]');
    await expect(firstRowHeader).toContainText('...');

    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.requestData))
        .toBeGreaterThan(0);
    const dataRequest = backend.notifications(DataExplorerMethods.requestData).at(-1)!;
    const dataRequestParams = dataRequest.params as DataRequestParams;

    await backend.notify(DataExplorerMethods.data, {
        startRow: dataRequestParams.startRow,
        endRow: dataRequestParams.endRow,
        columnIndices: dataRequestParams.columns,
        requestId: dataRequestParams.requestId,
        generation: dataRequestParams.generation,
        rowLabels: ['iris_1', 'iris_2', 'iris_3'],
        columns: [
            ['1', '2', '3'],
            ['setosa', 'versicolor', 'virginica'],
        ],
    });

    await expect(firstRowHeader).toContainText('iris_1');
});

test('data explorer sends toolbar and schema-expansion notifications', async ({ page }) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    mirrorDataExplorerPanelState(backend);
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.ready), {
            timeout: 15_000,
        })
        .toBeGreaterThan(0);

    await initializeExplorerFixture(backend, {
        backendState: createDataExplorerBackendState({
            table_shape: { num_rows: 12, num_columns: 3 },
            table_unfiltered_shape: { num_rows: 12, num_columns: 3 },
            sort_keys: [{ column_index: 0, ascending: true }],
        }),
    });

    // Test clear sort via column header context menu
    const clearSort = backend.waitForNextNotification(DataExplorerMethods.clearSort);
    await backend.notify(DataExplorerMethods.showColumnContextMenu);
    await page.getByText('Clear Sorting').click();
    expect((await clearSort).params).toEqual({ type: 'clearSort' });

    // Test layout change via splitter double-click
    const setLayout = backend.waitForNextNotification(DataExplorerMethods.setLayout);
    const splitter = page.locator('.vertical-splitter .sash');
    const box = await splitter.boundingBox();
    await splitter.dblclick({ position: { x: 1, y: 64 } });
    expect((await setLayout).params).toEqual({
        type: 'setLayout',
        layout: 'SummaryOnRight',
    });
    await expect(page.locator('.data-explorer')).toHaveClass(/summary-on-right/);

    // Test move to new window (triggered via backend notification)
    const moveToNewWindow = backend.waitForNextNotification(DataExplorerMethods.moveToNewWindow);
    await backend.notify(DataExplorerMethods.moveToNewWindow);
    expect((await moveToNewWindow).params).toEqual({ type: 'moveToNewWindow' });

    // Test request schema via add filter from cell context menu
    const requestSchema = backend.waitForNextNotification(DataExplorerMethods.requestSchema);
    await backend.notify(DataExplorerMethods.showCellContextMenu);
    await page.getByText('Add Filter').click();
    await page.locator('.drop-down-column-selector').click();
    expect((await requestSchema).params).toMatchObject({
        type: 'requestSchema',
        columns: [2],
        requestId: expect.any(Number),
    });
});

test('data explorer notifies summary collapse changes from the splitter control', async ({
    page,
}) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    mirrorDataExplorerPanelState(backend);
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.ready), {
            timeout: 15_000,
        })
        .toBeGreaterThan(0);

    await initializeExplorerFixture(backend);
    const splitterButton = page.locator('.vertical-splitter > .expand-collapse-button');
    await expect.poll(() => splitterButton.getAttribute('aria-label')).toBe('Collapse summary');

    const collapseSummary = backend.waitForNextNotification(
        DataExplorerMethods.setSummaryCollapsed,
    );
    await splitterButton.focus();
    await splitterButton.press('Enter');
    expect((await collapseSummary).params).toEqual({
        type: 'setSummaryCollapsed',
        collapsed: true,
    });
    await expect.poll(() => splitterButton.getAttribute('aria-label')).toBe('Expand summary');

    const expandSummary = backend.waitForNextNotification(DataExplorerMethods.setSummaryCollapsed);
    await splitterButton.press('Enter');
    expect((await expandSummary).params).toEqual({
        type: 'setSummaryCollapsed',
        collapsed: false,
    });
    await expect.poll(() => splitterButton.getAttribute('aria-label')).toBe('Collapse summary');
});

test('data explorer summary uses Positron font, action bar, and splitter geometry', async ({
    page,
}) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    mirrorDataExplorerPanelState(backend);
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    await initializeExplorerFixture(backend);

    const metrics = await page.evaluate(() => {
        const getElement = (selector: string): HTMLElement => {
            const element = document.querySelector<HTMLElement>(selector);
            if (!element) {
                throw new Error(`Missing element: ${selector}`);
            }
            return element;
        };

        const actionBar = getElement('.summary-row-action-bar');
        const filter = getElement('.summary-row-action-bar .action-bar-filter-container');
        const leftRegion = getElement('.summary-row-action-bar .action-bar-region-left');
        const rightRegion = getElement('.summary-row-action-bar .action-bar-region-right');
        const summaryRows = getElement('.left-column .data-grid-rows-container');
        const tableRows = getElement('.right-column .data-grid-rows-container');
        const splitter = getElement('.vertical-splitter');
        const splitterFace = getElement('.expand-collapse-button-face');

        const actionBarRect = actionBar.getBoundingClientRect();
        const filterRect = filter.getBoundingClientRect();
        const splitterRect = splitter.getBoundingClientRect();
        const splitterFaceRect = splitterFace.getBoundingClientRect();
        const splitterFaceStyle = getComputedStyle(splitterFace);

        return {
            actionBarRight: actionBarRect.right,
            filterRight: filterRect.right,
            filterWidth: filterRect.width,
            filterRightInset: actionBarRect.right - filterRect.right,
            leftRegionFlexGrow: getComputedStyle(leftRegion).flexGrow,
            rightRegionFlexGrow: getComputedStyle(rightRegion).flexGrow,
            bodyFontFamily: getComputedStyle(document.body).fontFamily,
            summaryFontFamily: getComputedStyle(summaryRows).fontFamily,
            tableFontFamily: getComputedStyle(tableRows).fontFamily,
            splitterCenter: splitterRect.left + splitterRect.width / 2,
            splitterFaceCenter: splitterFaceRect.left + splitterFaceRect.width / 2,
            splitterFaceWidth: splitterFaceRect.width,
            splitterFaceHeight: splitterFaceRect.height,
            splitterFaceBorderRadius: splitterFaceStyle.borderRadius,
            splitterFaceBorderStyle: splitterFaceStyle.borderStyle,
            splitterFaceBackgroundColor: splitterFaceStyle.backgroundColor,
        };
    });

    expect(metrics.summaryFontFamily).toBe(metrics.bodyFontFamily);
    expect(metrics.tableFontFamily).not.toBe(metrics.summaryFontFamily);
    expect(metrics.leftRegionFlexGrow).toBe('1');
    expect(metrics.rightRegionFlexGrow).toBe('1');
    expect(metrics.filterWidth).toBeCloseTo(140, 0);
    expect(metrics.filterRight).toBeLessThanOrEqual(metrics.actionBarRight);
    expect(metrics.filterRightInset).toBeCloseTo(14, 0);
    expect(metrics.splitterFaceCenter).toBeCloseTo(metrics.splitterCenter, 0);
    expect(metrics.splitterFaceWidth).toBeCloseTo(25, 0);
    expect(metrics.splitterFaceHeight).toBeCloseTo(25, 0);
    expect(metrics.splitterFaceBorderRadius).toBe('50%');
    expect(metrics.splitterFaceBorderStyle).toBe('solid');
    expect(metrics.splitterFaceBackgroundColor).not.toBe('rgba(0, 0, 0, 0)');
});

test('data explorer toggles the summary layout from splitter double click', async ({ page }) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    mirrorDataExplorerPanelState(backend);
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.ready), {
            timeout: 15_000,
        })
        .toBeGreaterThan(0);

    await initializeExplorerFixture(backend);

    const splitterSash = page.locator('.vertical-splitter .sash');
    const switchToRight = backend.waitForNextNotification(DataExplorerMethods.setLayout);
    await splitterSash.dblclick({ position: { x: 1, y: 64 } });
    expect((await switchToRight).params).toEqual({
        type: 'setLayout',
        layout: 'SummaryOnRight',
    });
    await expect(page.locator('.data-explorer')).toHaveClass(/summary-on-right/);

    const switchToLeft = backend.waitForNextNotification(DataExplorerMethods.setLayout);
    await splitterSash.dblclick({ position: { x: 1, y: 64 } });
    expect((await switchToLeft).params).toEqual({
        type: 'setLayout',
        layout: 'SummaryOnLeft',
    });
    await expect(page.locator('.data-explorer')).toHaveClass(/summary-on-left/);
});

test('data explorer supports keyboard resizing, collapse, and layout inversion', async ({
    page,
}) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    mirrorDataExplorerPanelState(backend);
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    await initializeExplorerFixture(backend);

    const sash = page.getByRole('separator', { name: 'Resize summary panel' });
    await expect(sash).toHaveAttribute('aria-valuenow', '350');

    const resize = backend.waitForNextNotification(DataExplorerMethods.setSummaryWidth);
    await sash.focus();
    await sash.press('ArrowRight');
    expect((await resize).params).toEqual({
        type: 'setSummaryWidth',
        summaryWidth: 360,
    });
    await expect(sash).toHaveAttribute('aria-valuenow', '360');

    const invert = backend.waitForNextNotification(DataExplorerMethods.setLayout);
    await sash.press('Enter');
    expect((await invert).params).toEqual({
        type: 'setLayout',
        layout: 'SummaryOnRight',
    });

    const collapse = backend.waitForNextNotification(DataExplorerMethods.setSummaryCollapsed);
    await sash.press('Home');
    expect((await collapse).params).toEqual({
        type: 'setSummaryCollapsed',
        collapsed: true,
    });
});

test('data explorer publishes model-owned summary width and selection intents', async ({
    page,
}) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    mirrorDataExplorerPanelState(backend);
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    await initializeExplorerFixture(backend);

    const selectionChanged = backend.waitForNextNotification(DataExplorerMethods.setSelection);
    await page.locator('.data-grid-row-cell[data-column-index="1"][data-row-index="0"]').click();
    expect((await selectionChanged).params).toMatchObject({
        type: 'setSelection',
        selectionType: 'cell',
        columnIndex: 1,
        rowIndex: 0,
    });

    const sash = page.locator('.vertical-splitter .sash');
    const box = await sash.boundingBox();
    expect(box).not.toBeNull();
    const widthChanged = backend.waitForNextNotification(DataExplorerMethods.setSummaryWidth);
    await page.mouse.move(box!.x + box!.width / 2, box!.y + 60);
    await page.mouse.down();
    await page.mouse.move(box!.x + 50, box!.y + 60);
    await page.mouse.up();
    const widthParams = (await widthChanged).params as {
        type: string;
        summaryWidth: number;
    };
    expect(widthParams.type).toBe('setSummaryWidth');
    expect(widthParams.summaryWidth).toBeGreaterThan(350);
});

test('data explorer bridges convert-to-code, file options, and focus changes', async ({ page }) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    mirrorDataExplorerPanelState(backend);
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.ready), {
            timeout: 15_000,
        })
        .toBeGreaterThan(0);

    await backend.notify(DataExplorerMethods.initialize, {
        identifier: 'fixture-table',
        displayName: 'Fixture Table',
        backendState: createDataExplorerBackendState({
            __ark_file_options: {
                supportsFileOptions: true,
                fileHasHeaderRow: false,
            },
        }),
    });
    await backend.notify(DataExplorerMethods.schema, {
        columns: [
            createDataExplorerSchemaColumn({
                column_name: 'id',
                column_index: 0,
            }),
            createDataExplorerSchemaColumn({
                column_name: 'species',
                column_index: 1,
                type_name: 'VARCHAR',
                type_display: 'string',
            }),
        ],
    });

    const previewRequest = backend.waitForNextNotification(
        DataExplorerMethods.requestConvertToCodePreview,
    );
    await backend.notify(DataExplorerMethods.convertToCode, {
        suggestedSyntax: 'python',
        availableSyntaxes: ['python', 'r'],
    });

    await expect(page.getByRole('dialog', { name: 'Convert to Code' })).toBeVisible();
    const previewMessage = await previewRequest;
    expect(previewMessage.params).toMatchObject({
        desiredSyntax: 'python',
        type: 'requestConvertToCodePreview',
    });

    await backend.notify(DataExplorerMethods.convertToCodePreview, {
        desiredSyntax: 'python',
        requestId: (previewMessage.params as { requestId: number }).requestId,
        code: 'print(df.head())',
    });

    const runConvertToCode = backend.waitForNextNotification(DataExplorerMethods.runConvertToCode);
    await page.getByRole('button', { name: 'Copy Code' }).click();
    expect((await runConvertToCode).params).toEqual({
        type: 'runConvertToCode',
        desiredSyntax: 'python',
    });

    await backend.notify(DataExplorerMethods.toggleFileOptions, {
        hasHeaderRow: false,
        supportsFileOptions: true,
        availableSheets: ['Summary', 'People'],
        selectedSheet: 'Summary',
    });
    await expect(page.getByRole('dialog', { name: 'File Options' })).toBeVisible();

    const applyFileOptions = backend.waitForNextNotification(DataExplorerMethods.applyFileOptions);
    await page.getByRole('checkbox').click();
    await page.getByLabel('Worksheet').selectOption('People');
    await page.getByRole('button', { name: 'Apply' }).click();
    expect((await applyFileOptions).params).toEqual({
        type: 'applyFileOptions',
        hasHeaderRow: true,
        sheetName: 'People',
    });

    await page.evaluate(() => {
        const button = document.createElement('button');
        button.id = 'outside-focus-target';
        button.textContent = 'outside';
        button.style.position = 'fixed';
        button.style.top = '4px';
        button.style.right = '4px';
        document.body.append(button);
    });

    // Focus on summary sort dropdown button
    const focusIn = backend.waitForNextNotification(DataExplorerMethods.focusChanged);
    await page.locator('.summary-sort-button').focus();
    expect((await focusIn).params).toEqual({
        type: 'focusChanged',
        focused: true,
    });

    const focusOut = backend.waitForNextNotification(DataExplorerMethods.focusChanged);
    await page.locator('#outside-focus-target').focus();
    expect((await focusOut).params).toEqual({
        type: 'focusChanged',
        focused: false,
    });
});

test('data explorer restores the last focused control when the host regains focus', async ({
    page,
}) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    await initializeExplorerFixture(backend);

    const focusTarget = page.locator('.summary-sort-button');
    await focusTarget.focus();
    await page.evaluate(() => {
        const outside = document.createElement('button');
        outside.id = 'outside-focus-restore';
        document.body.append(outside);
        outside.focus();
    });
    await expect(page.locator('#outside-focus-restore')).toBeFocused();

    await backend.notify(DataExplorerMethods.focus);
    await expect(focusTarget).toBeFocused();
});

test('data explorer disables advanced features for large-column datasets', async ({ page }) => {
    await page.emulateMedia({ forcedColors: 'active' });
    const backend = await openWebviewPage(page, 'dataExplorer');
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });

    await backend.notify(DataExplorerMethods.initialize, {
        identifier: 'large-workbook',
        displayName: 'Large Workbook',
        backendState: createDataExplorerBackendState({
            table_shape: { num_rows: 1, num_columns: 10_000_000 },
            table_unfiltered_shape: { num_rows: 1, num_columns: 10_000_000 },
        }),
    });

    // The summary row action bar should be disabled for large-column datasets
    const summaryActionBar = page.locator('.summary-row-action-bar');
    await expect(summaryActionBar).toBeVisible();

    // Check that the sort dropdown is disabled
    const sortDropdown = page.locator('.summary-sort-button');
    await expect(sortDropdown).toBeVisible();
    await expect(sortDropdown).toHaveAttribute('disabled', '');

    // Check that the filter input is disabled
    const filterInput = page.locator('.summary-row-filter-bar input');
    await expect(filterInput).toBeVisible();
    await expect(filterInput).toHaveAttribute('disabled', '');
});

test('data explorer syncs model-owned panel state, metadata, status indicators, and closed overlays', async ({
    page,
}) => {
    const backend = await openWebviewPage(page, 'dataExplorer', {
        initialState: {
            dataExplorerPanel: {
                layout: 'SummaryOnLeft',
                summaryWidth: 350,
                isSummaryCollapsed: false,
            },
        },
    });
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.ready), {
            timeout: 15_000,
        })
        .toBeGreaterThan(0);

    await initializeExplorerFixture(backend, {
        backendState: createDataExplorerBackendState({
            table_shape: { num_rows: 12, num_columns: 2 },
            table_unfiltered_shape: { num_rows: 12, num_columns: 2 },
        }),
    });

    await backend.notify(DataExplorerMethods.layoutChanged, {
        layout: 'SummaryOnRight',
    });
    await expect(page.locator('.data-explorer')).toHaveClass(/summary-on-right/);

    await backend.notify(DataExplorerMethods.summaryCollapsedChanged, {
        collapsed: true,
    });
    await expect(page.getByLabel('Expand summary')).toBeVisible();

    await backend.notify(DataExplorerMethods.metadata, {
        displayName: 'Updated Table',
        numRows: 24,
        numColumns: 3,
    });
    await expect(page.locator('.status-bar')).toContainText('24');
    await expect(page.locator('.status-bar')).toContainText('3');

    await backend.notify(DataExplorerMethods.loading, {
        isLoading: true,
    });
    await expect(page.locator('.status-bar-indicator .icon')).toHaveAttribute(
        'aria-label',
        'Computing',
    );

    await backend.notify(DataExplorerMethods.loading, {
        isLoading: false,
    });
    await expect
        .poll(async () => {
            return page.locator('.status-bar-indicator .icon').getAttribute('aria-label');
        })
        .toBe('Idle');

    await backend.notify(DataExplorerMethods.error, {
        message: 'Broken backend',
        operation: 'requestData',
        severity: 'error',
        recoverable: true,
        requestId: 9,
    });
    await expect(page.locator('.status-bar-indicator .icon')).toHaveAttribute(
        'aria-label',
        'Error',
    );
    const errorBanner = page.locator('.data-explorer-error-banner');
    await expect(errorBanner).toContainText('Broken backend');
    await expect(errorBanner).toHaveAttribute('data-operation', 'requestData');
    await page.getByLabel('Dismiss error').click();
    await expect(errorBanner).toBeHidden();

    await backend.notify(DataExplorerMethods.backendState, {
        state: createDataExplorerBackendState({
            table_shape: { num_rows: 24, num_columns: 3 },
            table_unfiltered_shape: { num_rows: 24, num_columns: 3 },
            connected: false,
            error_message: 'Connection lost',
        }),
    });
    await expect(page.getByText('Error Opening Data Explorer')).toBeVisible();
    await expect(page.getByText('Connection lost')).toBeVisible();

    const closeRequest = backend.waitForNextNotification(DataExplorerMethods.close);
    await page.getByLabel('Close Data Explorer').click();
    expect((await closeRequest).params).toEqual({ type: 'close' });

    await backend.notify(DataExplorerMethods.backendState, {
        state: createDataExplorerBackendState({
            table_shape: { num_rows: 24, num_columns: 3 },
            table_unfiltered_shape: { num_rows: 24, num_columns: 3 },
            connected: false,
        }),
    });
    await expect(page.getByText('Connection Closed')).toBeVisible();
});

test('data explorer bridges copy, open, and data-grid context menu notifications', async ({
    page,
}) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.ready), {
            timeout: 15_000,
        })
        .toBeGreaterThan(0);

    await initializeExplorerFixture(backend, {
        backendState: createDataExplorerBackendState({
            table_shape: { num_rows: 12, num_columns: 2 },
            table_unfiltered_shape: { num_rows: 12, num_columns: 2 },
        }),
    });

    const firstCell = page.locator(
        '.right-column .data-grid-row-cell[data-column-index="0"][data-row-index="0"]',
    );
    await firstCell.click();

    await firstCell.click({ button: 'right' });
    await expect(page.getByText('Add Filter')).toBeVisible();
    await page.keyboard.press('Escape');

    const copyCurrentSelection = backend.waitForNextNotification(
        DataExplorerMethods.copyToClipboard,
    );
    await backend.notify(DataExplorerMethods.copy);
    expect((await copyCurrentSelection).params).toEqual({
        type: 'copyToClipboard',
        selectionType: 'cell',
        columnIndex: 0,
        rowIndex: 0,
    });

    const copyTableData = backend.waitForNextNotification(DataExplorerMethods.copyTableData);
    await backend.notify(DataExplorerMethods.copyTableData);
    expect((await copyTableData).params).toEqual({ type: 'copyTableData' });

    const openAsPlaintext = backend.waitForNextNotification(DataExplorerMethods.openAsPlaintext);
    await backend.notify(DataExplorerMethods.openAsPlaintext);
    expect((await openAsPlaintext).params).toEqual({ type: 'openAsPlaintext' });

    const sortRequest = backend.waitForNextNotification(DataExplorerMethods.sort);
    await backend.notify(DataExplorerMethods.showColumnContextMenu);
    await page.getByText('Sort Ascending').click();
    expect((await sortRequest).params).toMatchObject({
        sortKeys: [{ columnIndex: 0, ascending: true }],
    });

    const copyRow = backend.waitForNextNotification(DataExplorerMethods.copyToClipboard);
    await backend.notify(DataExplorerMethods.showRowContextMenu);
    await page.getByText('Copy Row').click();
    expect((await copyRow).params).toEqual({
        type: 'copyToClipboard',
        selectionType: 'cells',
        columnIndexes: [0, 1],
        rowIndexes: [0],
    });

    await backend.notify(DataExplorerMethods.showCellContextMenu);
    await page.getByText('Add Filter').click();
    await expect(page.getByRole('button', { name: 'Apply Filter' })).toBeVisible();
    await expect(page.locator('.drop-down-column-selector')).toContainText('id');
});

test('data explorer clears the old cursor and selection when the schema changes', async ({
    page,
}) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    mirrorDataExplorerPanelState(backend);
    await initializeExplorerFixture(backend, {
        backendState: createDataExplorerBackendState({
            table_shape: { num_rows: 3, num_columns: 2 },
            table_unfiltered_shape: { num_rows: 3, num_columns: 2 },
        }),
    });
    const table = page.locator('.data-grid[data-grid-role="table"]');
    await table.locator('.data-grid-row-cell[data-column-index="1"][data-row-index="1"]').click();
    await table
        .locator('.data-grid-row-cell[data-column-index="1"][data-row-index="2"]')
        .click({ modifiers: ['Shift'] });
    await expect
        .poll(() => backend.notifications(DataExplorerMethods.setSelection).at(-1)?.params)
        .toMatchObject({ selectionType: 'cells', columnIndexes: [1], rowIndexes: [1, 2] });

    await backend.notify(DataExplorerMethods.dataInvalidated, {
        generation: 1,
        schemaChanged: true,
    });
    await expect
        .poll(() => backend.notifications(DataExplorerMethods.setSelection).at(-1)?.params)
        .toMatchObject({ selectionType: 'cell', columnIndex: 0, rowIndex: 0 });
    const copied = backend.waitForNextNotification(DataExplorerMethods.copyToClipboard);
    await backend.notify(DataExplorerMethods.copy);
    expect((await copied).params).toEqual({
        type: 'copyToClipboard',
        selectionType: 'cell',
        columnIndex: 0,
        rowIndex: 0,
    });
});

test('data explorer replaces an in-flight summary retry after scrolling to new columns', async ({
    page,
}) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    let fail = true;
    backend.onNotification(DataExplorerMethods.requestColumnProfiles, async ({ params }) => {
        if (!fail) {
            return;
        }
        const request = params as { requestId: number; generation: number };
        await backend.notify(DataExplorerMethods.columnProfiles, {
            profiles: [],
            error: 'Profile calculation failed.',
            requestId: request.requestId,
            generation: request.generation,
        });
    });
    const columns = Array.from({ length: 120 }, (_, column_index) =>
        createDataExplorerSchemaColumn({ column_index, column_name: `column_${column_index}` }),
    );
    await initializeExplorerFixture(backend, {
        columns,
        data: columns.map(() => ['0']),
        backendState: createDataExplorerBackendState({
            table_shape: { num_rows: 1, num_columns: columns.length },
            table_unfiltered_shape: { num_rows: 1, num_columns: columns.length },
            supported_features: {
                ...createDataExplorerBackendState().supported_features,
                get_column_profiles: {
                    support_status: 'supported',
                    supported_types: [{ profile_type: 'null_count', support_status: 'supported' }],
                },
            },
        }),
    });
    await expect(page.getByRole('button', { name: 'Retry', exact: true })).toBeVisible();
    fail = false;
    const retryRequest = backend.waitForNextNotification(DataExplorerMethods.requestColumnProfiles);
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    const retry = (await retryRequest).params as { requestId: number; columnIndices: number[] };
    const summary = page.locator('.data-grid[data-grid-role="summary"]');
    await summary.hover();
    await page.mouse.wheel(0, 3_000);
    await expect
        .poll(() =>
            backend
                .notifications(DataExplorerMethods.cancelColumnProfiles)
                .some(({ params }) =>
                    (params as { requestIds: number[] }).requestIds.includes(retry.requestId),
                ),
        )
        .toBe(true);
    await expect
        .poll(() =>
            backend.notifications(DataExplorerMethods.requestColumnProfiles).some(({ params }) => {
                const request = params as { requestId: number; columnIndices: number[] };
                return (
                    request.requestId > retry.requestId &&
                    request.columnIndices.some((column) => !retry.columnIndices.includes(column))
                );
            }),
        )
        .toBe(true);
});

test('data explorer requests summary schema and column profiles from summary interactions', async ({
    page,
}) => {
    const pageErrors: string[] = [];
    page.on('pageerror', (error) => pageErrors.push(error.message));
    const backend = await openWebviewPage(page, 'dataExplorer');
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.ready), {
            timeout: 15_000,
        })
        .toBeGreaterThan(0);

    await initializeExplorerFixture(backend, {
        backendState: createDataExplorerBackendState({
            table_shape: { num_rows: 12, num_columns: 2 },
            table_unfiltered_shape: { num_rows: 12, num_columns: 2 },
            supported_features: {
                ...createDataExplorerBackendState().supported_features,
                get_column_profiles: {
                    support_status: 'supported',
                    supported_types: [
                        {
                            profile_type: 'summary_stats',
                            support_status: 'supported',
                        },
                        {
                            profile_type: 'small_histogram',
                            support_status: 'supported',
                        },
                        {
                            profile_type: 'small_frequency_table',
                            support_status: 'supported',
                        },
                    ],
                },
            },
        }),
    });

    const profileCountBeforeInvalidation = backend.notificationCount(
        DataExplorerMethods.requestColumnProfiles,
    );
    await backend.notify(DataExplorerMethods.dataInvalidated, {
        generation: 0,
        schemaChanged: true,
    });
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.requestColumnProfiles))
        .toBeGreaterThan(profileCountBeforeInvalidation);
    const initialProfileRequest = backend
        .notifications(DataExplorerMethods.requestColumnProfiles)
        .at(-1)!;
    expect(initialProfileRequest.params).toMatchObject({
        type: 'requestColumnProfiles',
        columnIndices: expect.arrayContaining([0]),
        generation: 0,
    });

    const summarySearchInput = page.locator('.summary-row-filter-bar input[placeholder="Filter"]');
    const searchCountBeforeFiltering = backend.notificationCount(DataExplorerMethods.searchSchema);
    const cancelCountBeforeFiltering = backend.notificationCount(
        DataExplorerMethods.cancelColumnProfiles,
    );
    await summarySearchInput.fill('spe');
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.searchSchema))
        .toBeGreaterThan(searchCountBeforeFiltering);
    const searchedRequest = backend.notifications(DataExplorerMethods.searchSchema).at(-1)!;
    expect(searchedRequest.params).toMatchObject({
        type: 'searchSchema',
        text: 'spe',
    });

    await backend.notify(DataExplorerMethods.summarySchema, {
        columns: [],
        columnIndices: [1],
        requestId: (searchedRequest.params as { requestId?: number }).requestId,
    });

    const basicProfileRequest = initialProfileRequest;
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.cancelColumnProfiles))
        .toBeGreaterThan(cancelCountBeforeFiltering);
    expect(
        backend.notifications(DataExplorerMethods.cancelColumnProfiles).at(-1)?.params,
    ).toMatchObject({
        requestIds: expect.arrayContaining([
            (basicProfileRequest.params as { requestId: number }).requestId,
        ]),
    });
    await backend.notify(DataExplorerMethods.columnProfiles, {
        profiles: [
            {
                columnIndex: 0,
                profile: {
                    profile_type: 'summary_stats',
                    summary_stats: {
                        type_display: 'integer',
                        null_count: 0,
                    },
                },
            },
            {
                columnIndex: 1,
                profile: {
                    profile_type: 'summary_stats',
                    summary_stats: {
                        type_display: 'string',
                        null_count: 0,
                    },
                },
            },
        ],
        requestId: (basicProfileRequest?.params as { requestId?: number } | undefined)?.requestId,
        generation: (basicProfileRequest?.params as { generation?: number } | undefined)
            ?.generation,
    });

    expect(pageErrors).toEqual([]);
    const summary = page.getByRole('region', { name: 'Column Summary' });
    const species = summary.getByRole('row').filter({ hasText: 'species' });
    const summaryToggleButton = species.getByRole('button');
    await expect(summaryToggleButton).toBeEnabled();
    const beforeExpand = backend.notificationCount(DataExplorerMethods.requestColumnProfiles);
    await summaryToggleButton.click();
    const expandedRequests = () =>
        backend.notifications(DataExplorerMethods.requestColumnProfiles).slice(beforeExpand);
    await expect.poll(() => expandedRequests().length).toBeGreaterThan(0);
    const expandedProfileRequest = expandedRequests()[0];
    expect(expandedProfileRequest.params).toMatchObject({
        type: 'requestColumnProfiles',
        columnIndices: expect.arrayContaining([1]),
        expandedColumnIndices: expect.arrayContaining([1]),
    });

    await backend.notify(DataExplorerMethods.columnProfiles, {
        profiles: [
            {
                columnIndex: 1,
                profile: {
                    small_frequency_table: { values: ['setosa'], counts: [12] },
                    summary_stats: {
                        type_display: 'string',
                        string_stats: { num_empty: 0, num_unique: 1 },
                    },
                },
            },
        ],
        requestId: (expandedProfileRequest.params as { requestId?: number }).requestId,
        generation: (expandedProfileRequest.params as { generation?: number }).generation,
    });
    await expect(species.locator('.tabular-info .value')).toHaveText(['0', '1']);

    const requestCountAfterExpanded = backend.notificationCount(
        DataExplorerMethods.requestColumnProfiles,
    );
    await summaryToggleButton.click();
    await summaryToggleButton.click();
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.requestColumnProfiles))
        .toBe(requestCountAfterExpanded);
    expect(pageErrors).toEqual([]);
});

test('data explorer batches null counts and adapts detail profile requests like Positron', async ({
    page,
}) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    interface ColumnProfilesRequestParams {
        columnIndices: number[];
        profiles: Array<{
            column_index: number;
            profiles: Array<{ profile_type: string }>;
        }>;
        requestId: number;
        generation: number;
    }
    // Leave the initial pass pending; invalidation must replace it with generation 1.
    backend.onNotification(DataExplorerMethods.requestColumnProfiles, async (notification) => {
        const params = notification.params as ColumnProfilesRequestParams;
        if (params.generation !== 1) {
            return;
        }
        await backend.notify(DataExplorerMethods.columnProfiles, {
            profiles: params.profiles.map((request) => ({
                columnIndex: request.column_index,
                profile: Object.fromEntries(
                    request.profiles.map(({ profile_type }) => [
                        profile_type,
                        profile_type === 'null_count'
                            ? 0
                            : { bin_edges: ['0', '1'], bin_counts: [1] },
                    ]),
                ),
            })),
            requestId: params.requestId,
            generation: params.generation,
        });
    });
    const columns = Array.from({ length: 12 }, (_, columnIndex) =>
        createDataExplorerSchemaColumn({
            column_name: `column_${columnIndex}`,
            column_index: columnIndex,
            type_name: 'INTEGER',
            type_display: 'integer',
        }),
    );
    await initializeExplorerFixture(backend, {
        backendState: createDataExplorerBackendState({
            table_shape: { num_rows: 1, num_columns: columns.length },
            table_unfiltered_shape: { num_rows: 1, num_columns: columns.length },
            supported_features: {
                ...createDataExplorerBackendState().supported_features,
                get_column_profiles: {
                    support_status: 'supported',
                    supported_types: [
                        { profile_type: 'null_count', support_status: 'supported' },
                        { profile_type: 'small_histogram', support_status: 'supported' },
                    ],
                },
            },
        }),
        columns,
        data: columns.map((_, columnIndex) => [`${columnIndex}:0`]),
    });
    const summaryGrid = page.locator('.data-grid[data-grid-role="summary"]');
    await summaryGrid.evaluate((element) => {
        (element as HTMLElement).style.height = '500px';
    });
    await expect.poll(() => summaryGrid.evaluate((element) => element.clientHeight)).toBe(500);
    await expect
        .poll(() => summaryGrid.locator('.data-grid-row').count())
        .toBeGreaterThanOrEqual(columns.length);
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.requestColumnProfiles))
        .toBeGreaterThan(0);
    await backend.notify(DataExplorerMethods.dataInvalidated, {
        generation: 1,
        schemaChanged: true,
    });
    const profileRequests = () =>
        backend
            .notifications(DataExplorerMethods.requestColumnProfiles)
            .map(({ params }) => params as ColumnProfilesRequestParams)
            .filter((params) => params.generation === 1);
    const detailRequests = () =>
        profileRequests().filter((request) =>
            request.profiles.some((column) =>
                column.profiles.some(({ profile_type }) => profile_type === 'small_histogram'),
            ),
        );
    await expect
        .poll(() => new Set(detailRequests().flatMap((request) => request.columnIndices)).size)
        .toBe(columns.length);

    const nullCountRequests = profileRequests().filter((request) =>
        request.profiles.every((column) =>
            column.profiles.every(({ profile_type }) => profile_type === 'null_count'),
        ),
    );
    expect(nullCountRequests).toHaveLength(1);
    expect(nullCountRequests[0].columnIndices).toEqual(
        columns.map((column) => column.column_index),
    );
    expect(nullCountRequests[0].profiles).toEqual(
        columns.map(({ column_index }) => ({
            column_index,
            profiles: [{ profile_type: 'null_count' }],
        })),
    );
    expect(profileRequests()[0]).toEqual(nullCountRequests[0]);
    expect(detailRequests()[0].columnIndices).toHaveLength(1);
    expect(detailRequests().some((request) => request.columnIndices.length > 1)).toBe(true);
    for (const request of detailRequests()) {
        expect(request.columnIndices.length).toBeGreaterThan(0);
        expect(request.columnIndices.length).toBeLessThanOrEqual(8);
        expect(request.profiles).toEqual(
            request.columnIndices.map((column_index) => ({
                column_index,
                profiles: [{ profile_type: 'small_histogram' }],
            })),
        );
    }
});

test('data explorer renders, searches, and selects columns in the row-filter selector', async ({
    page,
}) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });

    const columns = Array.from({ length: 12 }, (_, columnIndex) =>
        createDataExplorerSchemaColumn({
            column_name: columnIndex === 11 ? 'target_column' : `field_${columnIndex}`,
            column_index: columnIndex,
            type_name: 'INTEGER',
            type_display: 'integer',
        }),
    );
    await initializeExplorerFixture(backend, {
        backendState: createDataExplorerBackendState({
            table_shape: { num_rows: 12, num_columns: columns.length },
            table_unfiltered_shape: {
                num_rows: 12,
                num_columns: columns.length,
            },
        }),
        columns,
    });

    await page.getByRole('button', { name: 'Add Filter' }).click();
    await page.locator('.drop-down-column-selector').click();

    const selectorGrid = page.locator('.data-grid[data-grid-role="column-selector"]');
    await expect(selectorGrid).toBeVisible();
    await expect(page.getByRole('option', { name: 'field_0' })).toBeVisible();
    const selectorPopup = page
        .locator('.positron-modal-popup')
        .filter({ has: selectorGrid })
        .last();
    const initialPopupBox = await selectorPopup.boundingBox();
    expect(initialPopupBox).not.toBeNull();

    const searchInput = page.getByPlaceholder('search');
    await searchInput.fill('target');
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.searchSchema))
        .toBeGreaterThan(0);
    const searchRequest = backend.notifications(DataExplorerMethods.searchSchema).at(-1)!;
    await backend.notify(DataExplorerMethods.summarySchema, {
        columns: [],
        columnIndices: [11],
        requestId: (searchRequest.params as { requestId: number }).requestId,
    });
    await expect(page.getByRole('option', { name: 'target_column' })).toBeVisible();
    await expect(page.getByRole('option', { name: 'field_0' })).toHaveCount(0);
    await expect
        .poll(async () => (await selectorPopup.boundingBox())?.height ?? 0)
        .toBeLessThan(initialPopupBox!.height);

    await searchInput.press('Enter');
    await expect(selectorGrid).toHaveCount(0);
    await expect(page.locator('.drop-down-column-selector')).toContainText('target_column');
});

test('data explorer adds, updates, removes, and clears row filters through the UI', async ({
    page,
}) => {
    const backend = await openWebviewPage(page, 'dataExplorer');
    await expect(page.locator('.positron-data-explorer')).toBeVisible({ timeout: 15_000 });
    await expect
        .poll(() => backend.notificationCount(DataExplorerMethods.ready), {
            timeout: 15_000,
        })
        .toBeGreaterThan(0);

    await initializeExplorerFixture(backend, {
        backendState: createDataExplorerBackendState({
            table_shape: { num_rows: 12, num_columns: 2 },
            table_unfiltered_shape: { num_rows: 12, num_columns: 2 },
            row_filters: [],
        }),
    });

    await page.locator('.data-grid-row-cell[data-column-index="1"][data-row-index="0"]').click();
    await backend.notify(DataExplorerMethods.showCellContextMenu);
    await page.getByText('Add Filter').click();
    await page.locator('.drop-down-list-box').click();
    await page.getByText('contains').click();
    await page.getByPlaceholder('value').fill('set');

    const addFilter = backend.waitForNextNotification(DataExplorerMethods.addFilter);
    await page.getByRole('button', { name: 'Apply Filter' }).click();
    expect((await addFilter).params).toMatchObject({
        type: 'addFilter',
        filter: expect.objectContaining({
            filter_type: 'search',
            condition: 'and',
            column_schema: expect.objectContaining({
                column_name: 'species',
                column_index: 1,
            }),
            params: expect.objectContaining({
                search_type: 'contains',
                term: 'set',
            }),
        }),
    });

    await backend.notify(DataExplorerMethods.backendState, {
        state: createDataExplorerBackendState({
            table_shape: { num_rows: 12, num_columns: 2 },
            table_unfiltered_shape: { num_rows: 12, num_columns: 2 },
            row_filters: [
                {
                    filter_id: 'filter-1',
                    filter_type: 'search',
                    column_schema: createDataExplorerSchemaColumn({
                        column_name: 'species',
                        column_index: 1,
                        type_name: 'VARCHAR',
                        type_display: 'string',
                    }),
                    condition: 'and',
                    is_valid: true,
                    params: {
                        search_type: 'contains',
                        term: 'set',
                        case_sensitive: false,
                    },
                },
            ],
        }),
    });

    const updateFilter = backend.waitForNextNotification(DataExplorerMethods.updateFilter);
    await page.locator('.row-filter-widget').click();
    await page.getByPlaceholder('value').fill('vir');
    await page.getByRole('button', { name: 'Apply Filter' }).click();
    expect((await updateFilter).params).toMatchObject({
        type: 'updateFilter',
        filter: expect.objectContaining({
            filter_id: 'filter-1',
            params: expect.objectContaining({
                term: 'vir',
            }),
        }),
    });

    const removeFilter = backend.waitForNextNotification(DataExplorerMethods.removeFilter);
    await page.getByLabel('Clear Filter').click();
    expect((await removeFilter).params).toEqual({
        type: 'removeFilter',
        filterId: 'filter-1',
    });

    await backend.notify(DataExplorerMethods.backendState, {
        state: createDataExplorerBackendState({
            table_shape: { num_rows: 12, num_columns: 2 },
            table_unfiltered_shape: { num_rows: 12, num_columns: 2 },
            row_filters: [
                {
                    filter_id: 'filter-1',
                    filter_type: 'search',
                    column_schema: createDataExplorerSchemaColumn({
                        column_name: 'species',
                        column_index: 1,
                        type_name: 'VARCHAR',
                        type_display: 'string',
                    }),
                    condition: 'and',
                    is_valid: true,
                    params: {
                        search_type: 'contains',
                        term: 'vir',
                        case_sensitive: false,
                    },
                },
            ],
        }),
    });

    const clearFilters = backend.waitForNextNotification(DataExplorerMethods.clearFilters);
    await page.getByLabel('Manage Filters').click();
    await page.getByText('Clear Filters').click();
    expect((await clearFilters).params).toEqual({ type: 'clearFilters' });
});
