#!/usr/bin/env -S npx tsx
import { execute, type Interfaces } from '@oclif/core';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Run the commands from source: point oclif at src/commands.ts instead of the last build.
const pjson = JSON.parse(
    readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
    (_key, value: unknown) =>
        value === './dist/commands.js' ? './src/commands.ts' : value,
) as Interfaces.PJSON;

await execute({
    development: true,
    loadOptions: {
        root: fileURLToPath(new URL('..', import.meta.url)),
        pjson,
        ignoreManifest: true,
    },
});
