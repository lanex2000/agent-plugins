import { NATIVE_RESULT_PARAMETERS } from './result.js';
const string = { type: 'string' };
const integer = { type: 'integer' };
const object = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });
export const PARAMETERS = {
    batch: object({
        root: string,
        action: { type: 'string', enum: ['plan', 'run', 'resume'] },
        operations: { type: 'array', description: '1-512 operations; enforced by the native worker.', items: object({ op: { type: 'string', enum: ['copy', 'move', 'remove'] }, path: string, to: string }, ['op', 'path']) },
        operationsRef: string,
        protect: { type: 'array', description: 'At most 128 protected relative paths.', items: string },
        id: string,
    }, ['action']),
    result: NATIVE_RESULT_PARAMETERS,
};
// Open JSON values exist only in the data plane (caller-owned rows), not in operation inputs.
// 2026-11-20 声明瘦身:批处理与结果类出参只留常用字段，完整形状见工具说明
export const OUTPUT = {
    type: 'object', properties: {
        status: string, complete: { type: 'boolean' }, done: integer, total: integer, failed: integer,
        nextOffset: integer, items: { type: 'array', items: { type: 'object' } },
        nextAction: string, error: { type: 'object' },
    },
};
export const DESCRIPTIONS = {
    batch: 'Preflight and verify copy/move/remove. plan creates a no-effect audit plan, resume executes that exact plan by id, run executes immediately. Paths are relative; no overwrite or link traversal. root must be absolute when supplied.',
    result: 'Session-owned object rows: put, page, release. Defaults offset=0, limit=64, maxBytes=16384; follow nextOffset until complete. equals filters top-level values before fields; an oversized row returns OUTPUT_LIMIT, raise maxBytes (max 65536) or project fewer fields.',
};
