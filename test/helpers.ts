import { Config, run } from '@oclif/core';
import { mkdtemp, readFile } from 'node:fs/promises';
import {
    createServer,
    type IncomingMessage,
    type Server,
    type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';

const root = fileURLToPath(new URL('..', import.meta.url));

let config: Config | undefined;

/** oclif loaded from source: package.json's command target pointed at src/commands.ts. */
async function sourceConfig(): Promise<Config> {
    if (config) return config;
    const pjson = JSON.parse(
        await readFile(join(root, 'package.json'), 'utf8'),
        (_key, value: unknown) =>
            value === './dist/commands.js' ? './src/commands.ts' : value,
    );
    config = await Config.load({ root, pjson, ignoreManifest: true });
    return config;
}

/** Runs the CLI in-process (stdin is not a terminal, so it prints JSON) and parses what it printed. */
export async function filemax(
    ...argv: string[]
): Promise<{ json: any; exitCode: number }> {
    return capture(async () => run(argv, await sourceConfig()));
}

/**
 * Runs one command class imported by the test, so modules the test mocks apply to it
 * (oclif's own loader would import a separate copy).
 */
export async function runCommand(
    command: { run(argv: string[], config: Config): Promise<unknown> },
    ...argv: string[]
): Promise<{ json: any; exitCode: number }> {
    return capture(async () => {
        try {
            await command.run(argv, await sourceConfig());
        } catch (error) {
            // `run` above handles errors through oclif's handler; a class run leaves that to the caller.
            const exit = (error as { oclif?: { exit?: number } }).oclif?.exit;
            if (exit === undefined) throw error;
            process.exitCode = exit;
        }
    });
}

async function capture(
    execute: () => Promise<unknown>,
): Promise<{ json: any; exitCode: number }> {
    let output = '';
    // oclif prints through console.log.
    const write = vi
        .spyOn(console, 'log')
        .mockImplementation((line: unknown = '') => {
            output += `${String(line)}\n`;
        });
    process.exitCode = undefined;
    try {
        await execute();
    } finally {
        write.mockRestore();
    }
    const exitCode = Number(process.exitCode ?? 0);
    process.exitCode = undefined;
    let json: unknown;
    try {
        json = output.trim() ? JSON.parse(output) : undefined;
    } catch {
        // A command in a terminal prints text, not JSON.
    }
    return { json, exitCode };
}

export async function tempDir(): Promise<string> {
    return mkdtemp(join(tmpdir(), 'filemax-cli-'));
}

export type Handler = (
    request: IncomingMessage & { body: Buffer },
    response: ServerResponse,
) => unknown;

/** A local HTTP server; `handler` answers every request. */
export async function serve(
    handler: Handler,
): Promise<{ url: string; server: Server }> {
    const server = createServer(async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk as Buffer);
        const result = await handler(
            Object.assign(request, { body: Buffer.concat(chunks) }),
            response,
        );
        if (!response.writableEnded) {
            response.writeHead(result === undefined ? 204 : 200, {
                'Content-Type': 'application/json',
            });
            response.end(
                result === undefined ? undefined : JSON.stringify(result),
            );
        }
    });
    await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve),
    );
    return {
        url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
        server,
    };
}
