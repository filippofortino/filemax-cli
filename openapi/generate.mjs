import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import openapiTS, { astToString, COMMENT_HEADER } from 'openapi-typescript';

/**
 * Generates `src/api/schema.ts` from `openapi/api.json`, the spec Filemax exports with
 * `php artisan scramble:export` (or `npm run api:fetch` from a running server).
 */
const spec = JSON.parse(
    readFileSync(new URL('api.json', import.meta.url), 'utf8'),
);

// Scramble types `Rule::in([7, 14, 30])` as an integer whose enum holds strings; the API wants numbers.
const fixIntegerEnums = (node) => {
    if (node === null || typeof node !== 'object') return;
    if (node.type === 'integer' && Array.isArray(node.enum))
        node.enum = node.enum.map(Number);
    Object.values(node).forEach(fixIntegerEnums);
};
fixIntegerEnums(spec);

const out = fileURLToPath(new URL('../src/api/schema.ts', import.meta.url));
const ast = await openapiTS(spec, { defaultNonNullable: false });
writeFileSync(out, `${COMMENT_HEADER}${astToString(ast)}`);
console.log(`Wrote ${out}.`);
