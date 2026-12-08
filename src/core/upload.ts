import { open, readdir, stat } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';

export type LocalFile = {
    path: string;
    name: string;
    size: number;
    folder: string | null;
};

/**
 * The files to send: each file as given, and every file inside each folder with the folder's own
 * name kept, as when you drop a folder on the web page. Symlinks and other special files are skipped.
 */
export async function collectFiles(paths: string[]): Promise<LocalFile[]> {
    const files: LocalFile[] = [];
    for (const input of paths) {
        const path = resolve(input);
        const info = await stat(path);
        if (info.isFile()) {
            files.push({
                path,
                name: basename(path),
                size: info.size,
                folder: null,
            });
            continue;
        }
        if (!info.isDirectory())
            throw new Error(`${input} is not a file or folder.`);
        const entries = await readdir(path, {
            recursive: true,
            withFileTypes: true,
        });
        for (const entry of entries
            .filter((candidate) => candidate.isFile())
            .sort((a, b) =>
                join(a.parentPath, a.name).localeCompare(
                    join(b.parentPath, b.name),
                ),
            )) {
            const full = join(entry.parentPath, entry.name);
            const folder = join(
                basename(path),
                relative(path, entry.parentPath),
            )
                .split('\\')
                .join('/');
            files.push({
                path: full,
                name: entry.name,
                size: (await stat(full)).size,
                folder,
            });
        }
    }
    return files;
}

export const partCount = (size: number, partSize: number): number =>
    Math.max(1, Math.ceil(size / partSize));

/** Bytes of part `part` (from 1), as the API counts them. */
export async function readPart(
    path: string,
    part: number,
    partSize: number,
    size: number,
): Promise<Buffer> {
    const start = (part - 1) * partSize;
    const length = Math.max(0, Math.min(partSize, size - start));
    const handle = await open(path, 'r');
    try {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, start);
        if (bytesRead !== length)
            throw new Error(`${path} changed while uploading.`);
        return buffer;
    } finally {
        await handle.close();
    }
}

/** Runs `worker` over `items`, at most `limit` at a time, and stops at the first failure. */
export async function eachLimit<T>(
    items: T[],
    limit: number,
    worker: (item: T) => Promise<void>,
): Promise<void> {
    let next = 0;
    let failed = false;
    const run = async (): Promise<void> => {
        while (!failed && next < items.length) {
            const item = items[next++] as T;
            try {
                await worker(item);
            } catch (error) {
                failed = true;
                throw error;
            }
        }
    };
    await Promise.all(
        Array.from({ length: Math.min(limit, items.length) }, run),
    );
}
