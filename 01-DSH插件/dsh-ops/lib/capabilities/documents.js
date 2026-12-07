const string = { type: 'string' };
const integer = { type: 'integer' };
const boolean = { type: 'boolean' };
const strings = { type: 'array', items: string };
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
export const DOCUMENT_PARAMETERS = Object.freeze({
    read_pdf: object({
        path: { ...string, description: 'Regular PDF file path relative to the current session cwd.' },
        offset: { type: 'integer', default: 1, description: '1-32 pages, 1-based.' },
        limit: { type: 'integer', default: 10, description: '1-32 pages.' },
    }, ['path']),
    read_docx: object({
        path: { ...string, description: 'Regular DOCX file path relative to the current session cwd. Binary DOC is unsupported.' },
        offset: { type: 'integer', default: 1, description: '1-100000 main-body paragraphs, 1-based.' },
        limit: { type: 'integer', default: 200, description: '1-1000 paragraphs.' },
    }, ['path']),
    read_table: object({
        path: { ...string, description: 'Regular file path relative to the current session cwd.' },
        format: { type: 'string', enum: ['csv', 'tsv'], description: 'Default tsv for .tsv paths, otherwise csv.' },
        encoding: { type: 'string', enum: ['utf-8', 'utf-16le', 'utf-16be'], default: 'utf-8', description: 'Strict decoding; conflicting BOMs fail. No replacement characters.' },
        header: { type: 'boolean', default: true, description: 'First record is columns when true; empty/duplicate column names stay positional.' },
        offset: { type: 'integer', default: 1, description: '1-100000 data rows, 1-based; header is excluded.' },
        limit: { type: 'integer', default: 200, description: '1-1000 data rows.' },
    }, ['path']),
});
export const DOCUMENT_DESCRIPTIONS = Object.freeze({
    read_pdf: 'Read bounded PDF page text and runs. Text layer only; no OCR or images. 16 MiB input, 32 pages per call. Failures return error.code, never throw.',
    read_table: 'Read bounded CSV/TSV rows as string cells; quoted multiline records preserved. 32 MiB, 1000 rows per call; no formulas or type coercion. Failures return error.code, never throw.',
    read_docx: 'Read bounded DOCX main-body paragraphs with table/row/cell coordinates. Body only; no headers, notes or metadata. 32 MiB archive, 1000 paragraphs per call; no binary DOC. Failures return error.code, never throw.',
});
export const DOCUMENT_FACTS = {
    scope: string, excludedContent: strings, blocksObserved: integer, pagesObserved: integer, decodedBytes: integer, processedBytes: integer,
    format: string, encoding: string, header: boolean, columns: strings, columnCount: integer,
    bytes: integer, bytesRead: integer, rowsObserved: integer, skipped: integer,
    scanComplete: boolean, pageComplete: boolean, complete: boolean, truncated: boolean,
    truncatedBy: string, nextOffset: integer, total: integer, rowCount: integer, omitted: integer, revision: string,
};
export const DOCUMENT_SOURCE = { type: 'object', properties: { ...DOCUMENT_FACTS, root: string,
        itemEncoding: string, capturedItems: integer, captureComplete: boolean } };
// 2026-11-20 声明瘦身:文档类出参只留分页与状态字段，其余形状见工具说明
const TABLE_OUTPUT = {
    type: 'object', properties: {
        status: string, path: string, revision: string, complete: boolean,
        scanComplete: boolean, pageComplete: boolean, nextOffset: integer, total: integer, truncated: boolean,
        items: { type: 'array', items: object({ row: integer, cells: strings, lineStart: integer, lineEnd: integer }, ['row', 'cells', 'lineStart', 'lineEnd']) },
        nextAction: string, error: { type: 'object' },
    },
};
const DOCX_OUTPUT = { ...TABLE_OUTPUT, properties: { ...TABLE_OUTPUT.properties,
        items: { type: 'array', items: object({ block: integer, type: { type: 'string', enum: ['paragraph'] }, text: string,
                table: integer, row: integer, cell: integer }, ['block', 'type', 'text']) },
    } };
const PDF_OUTPUT = { ...TABLE_OUTPUT, properties: { ...TABLE_OUTPUT.properties,
        items: { type: 'array', items: object({ page: integer, text: string, runs: strings }, ['page', 'text', 'runs']) },
    } };
export function isDocumentTool(tool) { return Object.hasOwn(DOCUMENT_PARAMETERS, tool); }
export function documentOutput(tool) { return tool === 'read_pdf' ? PDF_OUTPUT : tool === 'read_docx' ? DOCX_OUTPUT : tool === 'read_table' ? TABLE_OUTPUT : undefined; }
