import { writeFileSync } from 'node:fs';

/** Saves the OpenAPI spec of FILEMAX_URL (default filemax.dev) as openapi/api.json. */
const url = `${(process.env.FILEMAX_URL ?? 'https://filemax.dev').replace(/\/+$/, '')}/docs/api.json`;
const response = await fetch(url);
if (!response.ok) {
    console.error(`${url} answered ${response.status}.`);
    process.exit(1);
}
writeFileSync(new URL('api.json', import.meta.url), await response.text());
console.log(`Saved ${url}.`);
