import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { accountKey, readConfig, writeConfig } from '../src/core/config.js';
import { secretKeys } from '../src/core/secret.js';
import { DropCreate } from '../src/commands/drop.js';
import { SecretCreate } from '../src/commands/secret.js';
import { Send } from '../src/commands/send.js';
import { filemax, runCommand, serve, tempDir } from './helpers.js';

/** Answers for the prompts, in order; each prompt's options are kept in `asked`. Without answers the real prompt runs. */
const wizard = vi.hoisted(() => ({
    answers: [] as unknown[],
    asked: [] as Array<{ message: string } & Record<string, unknown>>,
}));
vi.mock('@clack/prompts', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@clack/prompts')>();
    const scripted =
        <T extends (options: never) => unknown>(prompt: T) =>
        (options: Parameters<T>[0]) => {
            if (wizard.answers.length === 0) return prompt(options);
            wizard.asked.push(options as never);
            return Promise.resolve(wizard.answers.shift());
        };
    return {
        ...actual,
        text: scripted(actual.text),
        password: scripted(actual.password),
        path: scripted(actual.path),
        select: scripted(actual.select),
        multiselect: scripted(actual.multiselect),
        confirm: scripted(actual.confirm),
        progress: () => ({ start() {}, advance() {}, stop() {}, error() {} }),
    };
});

/** Runs the CLI as if in a terminal, answering its prompts in order. */
async function inTerminal(
    answers: unknown[],
    command: Parameters<typeof runCommand>[0],
    ...argv: string[]
) {
    const ci = process.env.CI;
    const tty = process.stdin.isTTY;
    delete process.env.CI;
    process.stdin.isTTY = true;
    wizard.answers = [...answers];
    wizard.asked = [];
    try {
        const result = await runCommand(command, ...argv);
        expect(wizard.answers).toEqual([]);
        return result;
    } finally {
        process.stdin.isTTY = tty;
        if (ci !== undefined) process.env.CI = ci;
        wizard.answers = [];
    }
}

const TOKEN = 'fmx_test';
const PERSONAL_TOKEN = 'fmx_personal';
const PART_SIZE = 4;

type FakeFile = {
    id: string;
    original_name: string;
    folder: string | null;
    size: number;
    part_size: number;
    position: number;
    status: string;
    parts: Map<number, Buffer>;
};

/** Just enough of Filemax's API v1, with object storage on a second host. */
async function fakeFilemax(options: { failPartOnce?: number } = {}) {
    const transfers = new Map<
        string,
        { id: string; status: string; url: string | null; files: FakeFile[] }
    >();
    const storageAuth: Array<string | undefined> = [];
    const validTokens = new Set([TOKEN, PERSONAL_TOKEN]);
    const revoked: string[] = [];
    const exchanges: Array<{ code: string; code_verifier: string }> = [];
    const secrets = new Map<string, Record<string, unknown>>();
    const drops: Array<Record<string, unknown>> = [];
    const hooks: { onRevoke?: () => Promise<void>; failEmails?: boolean } = {};
    const created: Array<Record<string, unknown>> = [];
    const emailed: string[][] = [];
    let failures = options.failPartOnce === undefined ? 0 : 1;
    let nextId = 1;

    const resource = (transfer: {
        id: string;
        status: string;
        url: string | null;
        files: FakeFile[];
    }) => ({
        ...transfer,
        title: 'Test',
        files: transfer.files.map(({ parts: _parts, ...file }) => file),
    });

    const storage = await serve((request, response) => {
        storageAuth.push(request.headers.authorization);
        const [, kind, id, part] = request.url!.split('/');
        const file = [...transfers.values()]
            .flatMap((transfer) => transfer.files)
            .find((candidate) => candidate.id === id)!;
        if (kind === 'parts') {
            if (failures > 0 && Number(part) === options.failPartOnce) {
                failures--;
                response.writeHead(500).end();
                return;
            }
            file.parts.set(Number(part), request.body);
            return;
        }
        response
            .writeHead(200)
            .end(
                Buffer.concat(
                    [...file.parts.entries()]
                        .sort(([a], [b]) => a - b)
                        .map(([, bytes]) => bytes),
                ),
            );
    });

    const api = await serve(async (request, response) => {
        if (request.method === 'POST' && request.url === '/api/v1/cli/token') {
            const exchange = JSON.parse(request.body.toString());
            exchanges.push(exchange);
            if (exchange.code !== 'good-code') {
                response
                    .writeHead(400, { 'Content-Type': 'application/json' })
                    .end(JSON.stringify({ message: 'Invalid code.' }));
                return;
            }
            return {
                data: {
                    user: {
                        id: 'u1',
                        name: 'Ada Lovelace',
                        email: 'ada@example.com',
                    },
                    tokens: [
                        {
                            token: PERSONAL_TOKEN,
                            organization: {
                                id: 'org0',
                                name: 'Personal',
                                personal: true,
                            },
                            abilities: ['read', 'write'],
                            expires_at: null,
                        },
                        {
                            token: TOKEN,
                            organization: {
                                id: 'org1',
                                name: 'Mediamax',
                                personal: false,
                            },
                            abilities: ['read'],
                            expires_at: '2027-03-08T12:00:00+00:00',
                        },
                    ],
                },
            };
        }
        const bearer = /^Bearer (.+)$/.exec(
            request.headers.authorization ?? '',
        )?.[1];
        if (!bearer || !validTokens.has(bearer)) {
            response
                .writeHead(401, { 'Content-Type': 'application/json' })
                .end(JSON.stringify({ message: 'Unauthenticated.' }));
            return;
        }
        const body = request.body.length
            ? JSON.parse(request.body.toString())
            : {};
        const route = `${request.method} ${request.url!.replace(/^\/api\/v1/, '').replace(/[0-9a-f-]{36}|t\d+|f\d+/g, ':id')}`;
        const [transferId, fileId] = request.url!.match(/t\d+|f\d+/g) ?? [];
        const transfer = transferId ? transfers.get(transferId) : undefined;
        const file = transfer?.files.find(
            (candidate) => candidate.id === fileId,
        );

        switch (route) {
            case 'GET /user':
                return {
                    data: {
                        id: 1,
                        name: 'Ada Lovelace',
                        email: 'ada@example.com',
                        organization:
                            bearer === PERSONAL_TOKEN
                                ? {
                                      id: 'org0',
                                      name: 'Personal',
                                      personal: true,
                                  }
                                : {
                                      id: 'org1',
                                      name: 'Mediamax',
                                      personal: false,
                                  },
                        abilities: ['read', 'write'],
                        token_expires_at: null,
                    },
                };
            case 'DELETE /user/token':
                validTokens.delete(bearer);
                revoked.push(bearer);
                await hooks.onRevoke?.();
                return;
            case 'POST /secrets': {
                const secret = {
                    id: randomUUID(),
                    ...body,
                    title: body.label ?? 'Unlabelled secret',
                    view_count: 0,
                    available: true,
                    reason: null,
                    created_at: new Date().toISOString(),
                    expires_at: new Date(
                        Date.now() + body.expires_in_hours * 3_600_000,
                    ).toISOString(),
                };
                secrets.set(secret.id, secret);
                response
                    .writeHead(201, { 'Content-Type': 'application/json' })
                    .end(
                        JSON.stringify({
                            data: { ...secret, url: `${api.url}/s/abc` },
                        }),
                    );
                return;
            }
            case 'POST /drops':
                drops.push(body);
                return {
                    data: {
                        id: randomUUID(),
                        ...body,
                        url: `${api.url}/d/abc`,
                        closes_at: new Date().toISOString(),
                    },
                };
            case 'GET /secrets?status=all&page=1&per_page=25':
                return { data: [...secrets.values()] };
            case 'DELETE /secrets/:id':
                secrets.get(request.url!.split('/').pop()!)!.reason = 'deleted';
                return;
            case 'POST /transfers': {
                created.push(body);
                const id = `t${nextId++}`;
                const files = (
                    body.files as Array<{
                        name: string;
                        size: number;
                        folder: string | null;
                    }>
                ).map((input, position) => ({
                    id: `f${nextId++}`,
                    original_name: input.name,
                    folder: input.folder,
                    size: input.size,
                    part_size: PART_SIZE,
                    position,
                    status: 'uploading',
                    parts: new Map(),
                }));
                transfers.set(id, { id, status: 'draft', url: null, files });
                response
                    .writeHead(201, { 'Content-Type': 'application/json' })
                    .end(
                        JSON.stringify({ data: resource(transfers.get(id)!) }),
                    );
                return;
            }
            case 'GET /transfers/:id':
                return { data: resource(transfer!) };
            case 'POST /transfers/:id/files/:id/parts':
                return {
                    data: (body.parts as number[]).map((part) => ({
                        part,
                        url: `${storage.url}/parts/${file!.id}/${part}`,
                        method: 'PUT',
                        headers: { 'Content-Type': 'application/octet-stream' },
                        completed: file!.parts.has(part),
                    })),
                };
            case 'POST /transfers/:id/files/:id/complete': {
                const expected = Math.max(1, Math.ceil(file!.size / PART_SIZE));
                if (file!.parts.size !== expected) {
                    response
                        .writeHead(422, { 'Content-Type': 'application/json' })
                        .end(JSON.stringify({ message: 'Parts are missing.' }));
                    return;
                }
                file!.status = 'ready';
                return { data: file };
            }
            case 'POST /transfers/:id/recipients':
                if (hooks.failEmails) break;
                emailed.push(body.emails);
                return { data: resource(transfer!) };
            case 'POST /transfers/:id/finalize':
                transfer!.status = 'ready';
                transfer!.url = `${api.url}/t/share-${transfer!.id}`;
                return { data: resource(transfer!) };
            case 'POST /transfers/:id/files/:id/download':
                return {
                    data: {
                        url: `${storage.url}/files/${file!.id}`,
                        expires_at: new Date().toISOString(),
                    },
                };
        }
        response
            .writeHead(404, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ message: 'Not found.' }));
    });

    return {
        url: api.url,
        transfers,
        storageAuth,
        revoked,
        exchanges,
        secrets,
        drops,
        created,
        emailed,
        hooks,
        servers: [api.server, storage.server] as Server[],
    };
}

let fake: Awaited<ReturnType<typeof fakeFilemax>>;

/** Starts `login --browser` and waits (at most 5s) for the sign-in link it prints on stderr. */
async function browserLogin(url: string) {
    process.env.BROWSER = 'none';
    let stderr = '';
    const spy = vi
        .spyOn(console, 'error')
        .mockImplementation((line: unknown) => {
            stderr += String(line);
        });
    const login = filemax('login', '--browser', '--url', url);
    let ended = false;
    void login.finally(() => (ended = true));
    try {
        for (
            const deadline = Date.now() + 5000;
            Date.now() < deadline && !ended;
        ) {
            const found = /http\S+\/cli\/authorize\S+/.exec(stderr)?.[0];
            if (found) return { login, link: new URL(found) };
            await new Promise((resolve) => setTimeout(resolve, 10));
        }
        throw new Error(`login printed no sign-in link: ${stderr}`);
    } finally {
        spy.mockRestore();
    }
}
let work: string;

beforeEach(async () => {
    work = await tempDir();
    process.env.FILEMAX_CONFIG_DIR = join(work, 'config');
    delete process.env.FILEMAX_TOKEN;
});

afterEach(() => {
    fake?.servers.forEach((server) => server.close());
});

async function sampleFiles(): Promise<string[]> {
    await mkdir(join(work, 'photos', 'day1'), { recursive: true });
    await writeFile(join(work, 'report.txt'), 'quarterly numbers');
    await writeFile(join(work, 'photos', 'day1', 'beach.txt'), 'sand and sea');
    await writeFile(join(work, 'photos', 'empty.txt'), '');
    return [join(work, 'report.txt'), join(work, 'photos')];
}

describe('login', () => {
    it('checks the token and stores it readable by the owner only', async () => {
        fake = await fakeFilemax();
        const { json } = await filemax(
            'login',
            '--token',
            TOKEN,
            '--url',
            `${fake.url}/`,
        );
        expect(json.organizations[0].name).toBe('Mediamax');

        const config = JSON.parse(
            await readFile(join(work, 'config', 'config.json'), 'utf8'),
        );
        expect(config.accounts[0]).toMatchObject({
            url: fake.url,
            token: TOKEN,
            email: 'ada@example.com',
        });
        expect(
            (await stat(join(work, 'config', 'config.json'))).mode & 0o777,
        ).toBe(0o600);

        expect((await filemax('whoami')).json.email).toBe('ada@example.com');
    });

    it('rejects a bad token without storing it', async () => {
        fake = await fakeFilemax();
        const { json, exitCode } = await filemax(
            'login',
            '--token',
            'fmx_wrong',
            '--url',
            fake.url,
        );
        expect(exitCode).toBe(1);
        expect(json.error.message).toContain('rejected the token');
        expect((await filemax('org:list')).json).toEqual([]);
    });

    it('refuses an organization name that matches on two servers', async () => {
        fake = await fakeFilemax();
        const other = await fakeFilemax();
        await filemax('login', '--token', TOKEN, '--url', fake.url);
        await filemax('login', '--token', TOKEN, '--url', other.url);
        other.servers.forEach((server) => server.close());

        const ambiguous = await filemax('org:switch', 'Mediamax');
        expect(ambiguous.exitCode).toBe(2);
        expect(ambiguous.json.error.message).toContain('--url');

        const chosen = await filemax(
            'org:switch',
            'Mediamax',
            '--url',
            fake.url,
        );
        expect(chosen.json.url).toBe(fake.url);
    });

    it('signs in through the browser with a PKCE-bound code, one token per organization', async () => {
        fake = await fakeFilemax();
        const { login, link } = await browserLogin(fake.url);
        const callback = `http://127.0.0.1:${link.searchParams.get('port')}/callback`;

        expect(
            (await fetch(`${callback}?code=good-code&state=forged`)).status,
        ).toBe(404);
        expect(fake.exchanges).toEqual([]);
        const page = await fetch(
            `${callback}?code=good-code&state=${link.searchParams.get('state')}`,
            { redirect: 'manual' },
        );
        expect(page.headers.get('location')).toBe(`${fake.url}/cli/signed-in`);

        const { json, exitCode } = await login;
        expect(exitCode).toBe(0);
        expect(
            json.organizations.map((org: { name: string }) => org.name),
        ).toEqual(['Personal', 'Mediamax']);
        expect(fake.exchanges).toHaveLength(1);
        const [exchange] = fake.exchanges;
        expect(
            createHash('sha256')
                .update(exchange!.code_verifier)
                .digest('base64url'),
        ).toBe(link.searchParams.get('challenge'));

        const accounts = (await filemax('org:list')).json;
        expect(accounts).toHaveLength(2);
        expect(
            accounts.find((account: { current: boolean }) => account.current)
                .name,
        ).toBe('Mediamax');
    });

    it('stops when the sign-in is cancelled in the browser', async () => {
        fake = await fakeFilemax();
        const { login, link } = await browserLogin(fake.url);
        const page = await fetch(
            `http://127.0.0.1:${link.searchParams.get('port')}/callback?error=access_denied&state=${link.searchParams.get('state')}`,
            { redirect: 'manual' },
        );
        expect(page.headers.get('location')).toBe(`${fake.url}/cli/cancelled`);

        const { json, exitCode } = await login;
        expect(exitCode).toBe(1);
        expect(json.error.message).toContain('cancelled');
        expect(fake.exchanges).toEqual([]);
    });

    it('revokes the tokens it forgets on logout', async () => {
        fake = await fakeFilemax();
        await filemax('login', '--token', TOKEN, '--url', fake.url);
        await filemax('login', '--token', PERSONAL_TOKEN, '--url', fake.url);

        const { json } = await filemax('logout', '--all');
        expect(json).toEqual({ removed: 2, not_revoked: [] });
        expect(fake.revoked.sort()).toEqual([PERSONAL_TOKEN, TOKEN].sort());
        expect((await filemax('org:list')).json).toEqual([]);
    });

    it('keeps a token another sign-in saved while logout revoked the old one', async () => {
        fake = await fakeFilemax();
        await filemax('login', '--token', TOKEN, '--url', fake.url);
        fake.hooks.onRevoke = async () => {
            const config = await readConfig();
            config.accounts[0]!.token = 'fmx_newer';
            await writeConfig(config);
        };

        await filemax('logout');
        const config = await readConfig();
        expect(config.accounts.map((account) => account.token)).toEqual([
            'fmx_newer',
        ]);
        expect(config.current).toBe(accountKey(config.accounts[0]!));
    });

    it('still forgets a token it could not revoke, and says so', async () => {
        fake = await fakeFilemax();
        await filemax('login', '--token', TOKEN, '--url', fake.url);
        fake.servers.forEach((server) => server.close());
        const spy = vi.spyOn(console, 'error').mockImplementation(() => {});

        const { json } = await filemax('logout');
        spy.mockRestore();
        expect(json.not_revoked).toEqual(['Mediamax']);
        expect((await filemax('org:list')).json).toEqual([]);
    });

    it('asks you to sign in first', async () => {
        const { json, exitCode } = await filemax('transfer:list');
        expect(exitCode).toBe(2);
        expect(json.error.message).toContain('filemax login');
    });
});

describe('send and download', () => {
    beforeEach(async () => {
        fake = await fakeFilemax({ failPartOnce: 2 });
        process.env.FILEMAX_TOKEN = TOKEN;
        process.env.FILEMAX_URL = fake.url;
    });

    it('uploads every part (retrying a failed one), keeps folders, and never sends the token to storage', async () => {
        const { json, exitCode } = await filemax(
            'send',
            ...(await sampleFiles()),
            '--title',
            'Test',
        );
        expect(exitCode).toBe(0);
        expect(json.url).toMatch(/\/t\/share-t1$/);

        const [transfer] = [...fake.transfers.values()];
        const uploaded = Object.fromEntries(
            transfer!.files.map((file) => [
                `${file.folder ?? ''}/${file.original_name}`,
                Buffer.concat(
                    [...file.parts.entries()]
                        .sort(([a], [b]) => a - b)
                        .map(([, bytes]) => bytes),
                ).toString(),
            ]),
        );
        expect(uploaded).toEqual({
            '/report.txt': 'quarterly numbers',
            'photos/day1/beach.txt': 'sand and sea',
            'photos/empty.txt': '',
        });
        expect(fake.storageAuth.every((header) => header === undefined)).toBe(
            true,
        );

        const out = join(work, 'out');
        const downloaded = await filemax(
            'transfer:download',
            't1',
            '--out',
            out,
        );
        expect(downloaded.json).toHaveLength(3);
        expect(
            await readFile(join(out, 'photos', 'day1', 'beach.txt'), 'utf8'),
        ).toBe('sand and sea');

        const again = await filemax('transfer:download', 't1', '--out', out);
        expect(again.exitCode).toBe(1);
        expect(again.json.error.message).toContain('--force');
    });

    it('resumes a draft, skipping parts already uploaded', async () => {
        const paths = await sampleFiles();
        await filemax('send', ...paths);
        const [first] = [...fake.transfers.values()];
        first!.status = 'draft';
        first!.files[0]!.status = 'uploading';
        first!.files[0]!.parts.delete(3);
        const before = fake.storageAuth.length;

        const { json, exitCode } = await filemax(
            'send',
            '--resume',
            first!.id,
            ...paths,
        );
        expect(exitCode).toBe(0);
        expect(json.status).toBe('ready');
        expect(fake.storageAuth.length - before).toBe(1);
    });

    it('resumes by completing a file whose parts were all uploaded', async () => {
        const paths = await sampleFiles();
        await filemax('send', ...paths);
        const [first] = [...fake.transfers.values()];
        first!.status = 'draft';
        first!.files[0]!.status = 'uploading';
        const before = fake.storageAuth.length;

        const { json } = await filemax('send', '--resume', first!.id, ...paths);
        expect(json.status).toBe('ready');
        expect(fake.storageAuth.length).toBe(before);
    });

    it('refuses sharing options that a resumed draft would ignore', async () => {
        const paths = await sampleFiles();
        const { exitCode } = await filemax(
            'send',
            '--resume',
            't1',
            '--members',
            ...paths,
        );
        expect(exitCode).toBe(2);
    });

    it('prints the live link when emailing it fails', async () => {
        const paths = await sampleFiles();
        fake.hooks.failEmails = true;
        let stderr = '';
        const spy = vi
            .spyOn(console, 'error')
            .mockImplementation((line: unknown) => {
                stderr += String(line);
            });
        try {
            const { exitCode } = await filemax(
                'send',
                ...paths,
                '--to',
                'anna@example.com',
            );
            expect(exitCode).not.toBe(0);
        } finally {
            spy.mockRestore();
        }
        expect(stderr).toContain('/t/share-t1');
        expect(stderr).toContain(
            'filemax transfer:notify t1 --to anna@example.com',
        );
    });

    it('refuses to resume with different files', async () => {
        const paths = await sampleFiles();
        await filemax('send', ...paths);
        const { json, exitCode } = await filemax(
            'send',
            '--resume',
            't1',
            paths[0]!,
        );
        expect(exitCode).toBe(2);
        expect(json.error.message).toContain('same paths');
    });
});

describe('secrets', () => {
    beforeEach(async () => {
        fake = await fakeFilemax();
        process.env.FILEMAX_TOKEN = TOKEN;
        process.env.FILEMAX_URL = fake.url;
    });

    it('encrypts here and sends Filemax only the ciphertext and verifier', async () => {
        const text = 'DB_PASSWORD=hunter2\nAPI_KEY=àèì\n';
        await writeFile(join(work, '.env'), text);

        const { json, exitCode } = await filemax(
            'secret:create',
            '--file',
            join(work, '.env'),
            '--label',
            'Staging .env',
            '--views',
            '5',
            '--expires',
            '7d',
        );
        expect(exitCode).toBe(0);
        expect(json.link).toBe(`${fake.url}/s/abc#${json.key}`);

        const [sent] = [...fake.secrets.values()];
        expect(sent).toMatchObject({
            label: 'Staging .env',
            max_views: 5,
            expires_in_hours: 168,
        });
        expect(JSON.stringify(sent)).not.toContain('hunter2');
        expect(JSON.stringify(sent)).not.toContain(json.key);
        const keys = await secretKeys(json.key);
        expect(sent!.verifier).toBe(keys.verifier);
        expect(await keys.decrypt(sent!.payload as string)).toBe(text);
    });

    it('lists and revokes secrets', async () => {
        await writeFile(join(work, 'key.txt'), 'ssh-ed25519 AAAA');
        const { json: created } = await filemax(
            'secret:create',
            '--file',
            join(work, 'key.txt'),
            '--split',
        );
        expect(created.link).toBe(`${fake.url}/s/abc`);

        expect((await filemax('secret:list')).json.data).toHaveLength(1);
        expect((await filemax('secret:revoke', created.id)).exitCode).toBe(2);
        expect(
            (await filemax('secret:revoke', created.id, '--force')).json,
        ).toEqual({ id: created.id, revoked: true });
        expect(fake.secrets.get(created.id)!.reason).toBe('deleted');
    });
});

describe('interactive wizard', () => {
    beforeEach(async () => {
        fake = await fakeFilemax();
        process.env.FILEMAX_TOKEN = TOKEN;
        process.env.FILEMAX_URL = fake.url;
    });

    it('asks for every transfer setting, suggesting what the flags said', async () => {
        const { exitCode } = await inTerminal(
            [
                'Final cut',
                '',
                '14',
                false,
                true,
                'correct horse',
                'anna@example.com, ben@example.com',
            ],
            Send,
            ...(await sampleFiles()),
            '-i',
            '--title',
            'Draft cut',
            '--expires',
            '30',
        );
        expect(exitCode).toBe(0);
        expect(wizard.asked[0]).toMatchObject({ initialValue: 'Draft cut' });
        expect(wizard.asked[2]).toMatchObject({ initialValue: '30' });

        const [transfer] = [...fake.transfers.values()];
        expect(transfer!.status).toBe('ready');
        expect(fake.emailed).toEqual([['anna@example.com', 'ben@example.com']]);
        expect(fake.created[0]).toMatchObject({
            title: 'Final cut',
            message: null,
            expires_in_days: 14,
            visibility: 'public',
            password_protected: true,
            password: 'correct horse',
        });
    });

    it('asks for Drop limits only when wanted', async () => {
        const { exitCode } = await inTerminal(
            [
                'Photos from the shoot',
                'RAW files please',
                '14',
                '7',
                true,
                ['images'],
                '.CR3, nef',
                '2GB',
                '',
            ],
            DropCreate,
            '--interactive',
        );
        expect(exitCode).toBe(0);
        expect(fake.drops).toEqual([
            {
                title: 'Photos from the shoot',
                instructions: 'RAW files please',
                accept_days: 14,
                keep_days: 7,
                max_file_size: 2_000_000_000,
                max_submission_size: null,
                file_types: ['images'],
                extensions: ['cr3', 'nef'],
            },
        ]);
    });

    it('asks for the secret settings after its text', async () => {
        await writeFile(join(work, 'key.txt'), 'ssh-ed25519 AAAA');
        const { exitCode } = await inTerminal(
            ['Deploy key', '5', '1h', false],
            SecretCreate,
            '--file',
            join(work, 'key.txt'),
            '-i',
        );
        expect(exitCode).toBe(0);
        expect([...fake.secrets.values()][0]).toMatchObject({
            label: 'Deploy key',
            max_views: 5,
            expires_in_hours: 1,
        });
    });

    it('lets you keep or drop a password and size limit passed as flags', async () => {
        const { exitCode } = await inTerminal(
            ['', '', '7', false, true, true, ''],
            Send,
            ...(await sampleFiles()),
            '-i',
            '--password',
            'existing password',
        );
        expect(exitCode).toBe(0);
        expect(fake.created[0]).toMatchObject({
            password_protected: true,
            password: 'existing password',
        });

        await inTerminal(
            ['Scans', '', '7', '30', true, [], '', '1234567', ''],
            DropCreate,
            '-i',
            '--max-file-size',
            '1234567',
        );
        expect(wizard.asked[7]).toMatchObject({ initialValue: '1234567' });
        expect(fake.drops[0]).toMatchObject({ max_file_size: 1_234_567 });
    });

    it('opens when a command is typed bare in a terminal', async () => {
        const [report, photos] = await sampleFiles();
        const { exitCode } = await inTerminal(
            [report, true, photos, false, '', '', '1', false, false, ''],
            Send,
        );
        expect(exitCode).toBe(0);
        expect(fake.created[0]).toMatchObject({
            expires_in_days: 1,
            visibility: 'public',
        });
        expect(fake.created[0]!.files).toHaveLength(3);

        expect(
            (await inTerminal(['Contracts', '', '7', '30', false], DropCreate))
                .exitCode,
        ).toBe(0);
        expect(fake.drops[0]).toMatchObject({
            title: 'Contracts',
            file_types: null,
        });
    });

    it('needs a terminal', async () => {
        const { exitCode } = await filemax('drop:create', '-i');
        expect(exitCode).toBe(2);
    });
});
