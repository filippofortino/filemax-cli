import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { filemax, serve, tempDir } from './helpers.js';

const TOKEN = 'fmx_test';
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

    const api = await serve((request, response) => {
        if (request.headers.authorization !== `Bearer ${TOKEN}`) {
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
                        organization: {
                            id: 'org1',
                            name: 'Mediamax',
                            personal: false,
                        },
                        abilities: ['read', 'write'],
                        token_expires_at: null,
                    },
                };
            case 'POST /transfers': {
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
        servers: [api.server, storage.server] as Server[],
    };
}

let fake: Awaited<ReturnType<typeof fakeFilemax>>;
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
        expect(json.organization.name).toBe('Mediamax');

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
