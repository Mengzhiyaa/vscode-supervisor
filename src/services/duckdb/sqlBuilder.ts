/*---------------------------------------------------------------------------------------------
 *  SQL Builder Utilities for DuckDB Data Explorer
 *  Generates SQL queries from Data Explorer filter, sort, and profile specifications
 *--------------------------------------------------------------------------------------------*/

import {
    ColumnDisplayType,
    FilterComparisonOp,
    type FilterGlobalSearch,
    parseSearchNumber,
    searchesMissingValues,
} from '../../shared/dataExplorer';
import {
    RowFilter,
    RowFilterType,
    ColumnSortKey,
    ColumnSchema,
    ColumnSelection,
    FilterComparison,
    FilterBetween,
    FilterTextSearch,
    FilterSetMembership,
    TextSearchType,
    FormatOptions,
    DataSelectionRange,
    TableSelection,
    TableSelectionKind,
    DataSelectionSingleCell,
    DataSelectionCellRange,
    DataSelectionRange as DataSelectionColumnRange,
} from '../../runtime/comms/positronDataExplorerComm';

// ============================================================================
// SQL escaping utilities
// ============================================================================

/**
 * Escape a SQL identifier (column name, table name) by double-quoting it.
 */
export function escapeIdentifier(name: string): string {
    return `"${name.replace(/"/g, '""')}"`;
}

/**
 * Escape a SQL string value by single-quoting it.
 */
export function escapeValue(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
}

const COMPARISON_OPS: ReadonlySet<string> = new Set(Object.values(FilterComparisonOp));

/** Validates a comparison operator coming from the (untrusted) wire protocol. */
export function validatedComparisonOp(op: string): string {
    if (!COMPARISON_OPS.has(op)) {
        throw new Error(`Unsupported filter comparison operator: ${JSON.stringify(op)}`);
    }
    return op;
}

/** Validates a LIMIT/OFFSET/count value before it is interpolated into SQL. */
export function assertSafeRowInt(value: number, label: string): number {
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error(`Invalid ${label}: ${value}`);
    }
    return value;
}

export function sqlLimitOffset(limit: number, offset: number): string {
    return `LIMIT ${assertSafeRowInt(limit, 'LIMIT')} OFFSET ${assertSafeRowInt(offset, 'OFFSET')}`;
}

// ============================================================================
// WHERE clause generation
// ============================================================================

/**
 * Build a WHERE clause from an array of RowFilters.
 * Returns empty string if no filters.
 */
export function buildWhereClause(filters: RowFilter[]): string {
    const activeFilters = filters.filter((f) => f.is_valid !== false);
    if (activeFilters.length === 0) {
        return '';
    }

    const conditions = activeFilters.map((f) => filterToSql(f));
    const validConditions = conditions.filter((c) => c !== '');
    if (validConditions.length === 0) {
        return '';
    }

    return `WHERE ${validConditions.join(' AND ')}`;
}

/**
 * Convert a single RowFilter to a SQL condition.
 */
function filterToSql(filter: RowFilter): string {
    if (!filter.column_schema) {
        throw new Error('Column filter requires a column schema');
    }
    const col = escapeIdentifier(filter.column_schema.column_name);

    switch (filter.filter_type) {
        case RowFilterType.IsNull:
            return `${col} IS NULL`;
        case RowFilterType.NotNull:
            return `${col} IS NOT NULL`;
        case RowFilterType.IsTrue:
            return `${col} = TRUE`;
        case RowFilterType.IsFalse:
            return `${col} = FALSE`;
        case RowFilterType.IsEmpty:
            return `${col} = ''`;
        case RowFilterType.NotEmpty:
            return `${col} != ''`;
        case RowFilterType.Compare: {
            const params = filter.params as FilterComparison;
            if (!params) {
                return '';
            }
            return `${col} ${validatedComparisonOp(params.op)} ${escapeValue(params.value)}`;
        }
        case RowFilterType.Between: {
            const params = filter.params as FilterBetween;
            if (!params) {
                return '';
            }
            return `${col} BETWEEN ${escapeValue(params.left_value)} AND ${escapeValue(params.right_value)}`;
        }
        case RowFilterType.NotBetween: {
            const params = filter.params as FilterBetween;
            if (!params) {
                return '';
            }
            return `${col} NOT BETWEEN ${escapeValue(params.left_value)} AND ${escapeValue(params.right_value)}`;
        }
        case RowFilterType.Search: {
            const params = filter.params as FilterTextSearch;
            if (!params) {
                return '';
            }
            return textSearchToSql(col, params);
        }
        case RowFilterType.SetMembership: {
            const params = filter.params as FilterSetMembership;
            if (!params) {
                return '';
            }
            const valueList = params.values.map((v) => escapeValue(v)).join(', ');
            const op = params.inclusive ? 'IN' : 'NOT IN';
            return `${col} ${op} (${valueList})`;
        }
        default:
            return '';
    }
}

/**
 * Convert a text search filter to SQL.
 */
function textSearchToSql(col: string, params: FilterTextSearch): string {
    const term = params.term;
    const colExpr = params.case_sensitive ? col : `LOWER(${col})`;
    const termLower = params.case_sensitive ? term : term.toLowerCase();

    switch (params.search_type) {
        case TextSearchType.Contains:
            return `${colExpr} LIKE ${escapeValue(`%${escapeLike(termLower)}%`)} ESCAPE ${escapeValue('\\')}`;
        case TextSearchType.NotContains:
            return `${colExpr} NOT LIKE ${escapeValue(`%${escapeLike(termLower)}%`)} ESCAPE ${escapeValue('\\')}`;
        case TextSearchType.StartsWith:
            return `${colExpr} LIKE ${escapeValue(`${escapeLike(termLower)}%`)} ESCAPE ${escapeValue('\\')}`;
        case TextSearchType.EndsWith:
            return `${colExpr} LIKE ${escapeValue(`%${escapeLike(termLower)}`)} ESCAPE ${escapeValue('\\')}`;
        case TextSearchType.RegexMatch:
            return `regexp_matches(${col}, ${escapeValue(term)}${params.case_sensitive ? '' : ", 'i'"})`;
        default:
            return '';
    }
}

/**
 * Escape LIKE pattern special characters.
 */
function escapeLike(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

// ============================================================================
// ORDER BY clause generation
// ============================================================================

/**
 * Build an ORDER BY clause from sort keys.
 */
export function buildOrderByClause(sortKeys: ColumnSortKey[], schema: ColumnSchema[]): string {
    if (sortKeys.length === 0) {
        return '';
    }

    const clauses = sortKeys
        .map((key) => {
            const col = schema[key.column_index];
            if (!col) {
                return '';
            }
            const dir = key.ascending ? 'ASC' : 'DESC';
            return `${escapeIdentifier(col.column_name)} ${dir}`;
        })
        .filter((c) => c !== '');

    if (clauses.length === 0) {
        return '';
    }

    return `ORDER BY ${clauses.join(', ')}`;
}

// ============================================================================
// Full query builders
// ============================================================================

/**
 * Build a complete SELECT query for data retrieval.
 */
export function buildSelectQuery(
    tableName: string,
    columns: ColumnSelection[],
    schema: ColumnSchema[],
    filters: RowFilter[],
    sortKeys: ColumnSortKey[],
    formatOptions?: FormatOptions,
): string {
    // Build column list
    const colExprs = columns.map((col) => {
        const colSchema = schema[col.column_index];
        if (!colSchema) {
            return '*';
        }
        const colName = escapeIdentifier(colSchema.column_name);

        // Build row range extraction
        return colName;
    });

    const selectCols = colExprs.length > 0 ? colExprs.join(', ') : '*';
    const where = buildWhereClause(filters);
    const orderBy = buildOrderByClause(sortKeys, schema);

    // Get the row range from the first column selection
    let limitOffset = '';
    if (columns.length > 0) {
        const sel = columns[0].spec;
        if ('first_index' in sel && 'last_index' in sel) {
            const range = sel as DataSelectionRange;
            const count = range.last_index - range.first_index + 1;
            limitOffset = sqlLimitOffset(count, range.first_index);
        }
    }

    const parts = [
        `SELECT ${selectCols}`,
        `FROM ${escapeIdentifier(tableName)}`,
        where,
        orderBy,
        limitOffset,
    ].filter((p) => p !== '');

    return parts.join(' ');
}

/**
 * Build a COUNT query with optional filters.
 */
export function buildCountQuery(tableName: string, filters: RowFilter[]): string {
    const where = buildWhereClause(filters);
    const parts = [`SELECT COUNT(*) AS cnt`, `FROM ${escapeIdentifier(tableName)}`, where].filter(
        (p) => p !== '',
    );

    return parts.join(' ');
}

/**
 * Build a query for exporting a data selection.
 */
export function buildExportQuery(
    tableName: string,
    selection: TableSelection,
    schema: ColumnSchema[],
    filters: RowFilter[],
    sortKeys: ColumnSortKey[],
): string {
    const where = buildWhereClause(filters);
    const orderBy = buildOrderByClause(sortKeys, schema);

    switch (selection.kind) {
        case TableSelectionKind.SingleCell: {
            const cell = selection.selection as DataSelectionSingleCell;
            const col = schema[cell.column_index];
            if (!col) {
                return `SELECT * FROM ${escapeIdentifier(tableName)} LIMIT 0`;
            }
            return `SELECT ${escapeIdentifier(col.column_name)} FROM ${escapeIdentifier(tableName)} ${where} ${orderBy} ${sqlLimitOffset(1, cell.row_index)}`;
        }
        case TableSelectionKind.CellRange: {
            const range = selection.selection as DataSelectionCellRange;
            const cols = [];
            assertSafeRowInt(range.first_column_index, 'column index');
            assertSafeRowInt(range.last_column_index, 'column index');
            for (let i = range.first_column_index; i <= range.last_column_index; i++) {
                if (schema[i]) {
                    cols.push(escapeIdentifier(schema[i].column_name));
                }
            }
            const colList = cols.length > 0 ? cols.join(', ') : '*';
            const rowCount = range.last_row_index - range.first_row_index + 1;
            return `SELECT ${colList} FROM ${escapeIdentifier(tableName)} ${where} ${orderBy} ${sqlLimitOffset(rowCount, range.first_row_index)}`;
        }
        case TableSelectionKind.ColumnRange: {
            const range = selection.selection as DataSelectionColumnRange;
            const cols = [];
            assertSafeRowInt(range.first_index, 'column index');
            assertSafeRowInt(range.last_index, 'column index');
            for (let i = range.first_index; i <= range.last_index; i++) {
                if (schema[i]) {
                    cols.push(escapeIdentifier(schema[i].column_name));
                }
            }
            const colList = cols.length > 0 ? cols.join(', ') : '*';
            return `SELECT ${colList} FROM ${escapeIdentifier(tableName)} ${where} ${orderBy}`;
        }
        case TableSelectionKind.RowRange: {
            const range = selection.selection as DataSelectionColumnRange;
            const rowCount = range.last_index - range.first_index + 1;
            return `SELECT * FROM ${escapeIdentifier(tableName)} ${where} ${orderBy} ${sqlLimitOffset(rowCount, range.first_index)}`;
        }
        default:
            return `SELECT * FROM ${escapeIdentifier(tableName)} ${where} ${orderBy}`;
    }
}

/**
 * Format an Arrow result row/value as a string, applying FormatOptions.
 */
export function formatValue(value: unknown, _formatOptions?: FormatOptions): string {
    if (value === null || value === undefined) {
        return '';
    }
    if (typeof value === 'bigint') {
        return value.toString();
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            return value > 0 ? 'Inf' : value < 0 ? '-Inf' : 'NaN';
        }
        return String(value);
    }
    if (typeof value === 'boolean') {
        return value ? 'TRUE' : 'FALSE';
    }
    if (value instanceof Date) {
        return value.toISOString();
    }
    return String(value);
}

/** The same expression drives both row filtering and per-cell highlights. */
export function searchPredicate(column: ColumnSchema, search: FilterGlobalSearch): string {
    const name = escapeIdentifier(column.column_name);
    const type = column.type_display;
    if (/^(?:STRUCT|MAP|UNION)\(|\[\d*\]$/i.test(column.type_name)) {
        return 'FALSE';
    }
    const tests: string[] = [];
    if (searchesMissingValues(search.term)) {
        tests.push(`${name} IS NULL`);
        if (type === ColumnDisplayType.Floating) {
            tests.push(`isnan(${name})`);
        }
    }
    if (
        type === ColumnDisplayType.Integer ||
        type === ColumnDisplayType.Floating ||
        type === ColumnDisplayType.Decimal
    ) {
        const number = parseSearchNumber(search.term);
        if (number) {
            if (type === ColumnDisplayType.Integer && !number.decimals) {
                // Preserve exact integers beyond Number.MAX_SAFE_INTEGER.
                return `${name} = ${BigInt(number.text.replace(/\.$/, ''))}`;
            }
            let value = name;
            const format = search.format_options;
            if (
                format &&
                (type === ColumnDisplayType.Floating || type === ColumnDisplayType.Decimal)
            ) {
                const digits = (n: number) => (Number.isInteger(n) && n >= 0 && n <= 38 ? n : 0);
                value =
                    `(CASE WHEN abs(${name}) >= 1e${digits(format.max_integral_digits)} THEN NULL ` +
                    `WHEN abs(${name}) < 1 THEN round(${name}, ${digits(format.small_num_digits)}) ` +
                    `ELSE round(${name}, ${digits(format.large_num_digits)}) END)`;
            }
            const { lower, upper } = number;
            tests.push(
                number.value === lower && number.value === upper
                    ? `${value} = ${number.value}`
                    : `(${value} ${number.value > 0 ? '>=' : '>'} ${lower} AND ` +
                          `${value} ${number.value < 0 ? '<=' : '<'} ${upper})`,
            );
        }
    } else {
        tests.push(`contains(lower(CAST(${name} AS VARCHAR)), lower(${escapeValue(search.term)}))`);
    }
    return tests.length ? `(${tests.join(' OR ')})` : 'FALSE';
}
