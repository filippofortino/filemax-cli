import { createWriteStream } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { access, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import type { components } from '../api/schema.js';

export type TransferFile = components['schemas']['TransferFile'];

/** Where a file lands under `out`, keeping its folder. Refuses any path that would leave `out`. */
export function targetPath(
    out: string,
    file: Pick<TransferFile, 'folder' | 'original_name'>,
): string {
    const root = resolve(out);
    const target = resolve(root, file.folder ?? '', file.original_name);
    if (!target.startsWith(root + sep)) {
        throw new Error(
            `Refusing to write "${file.original_name}" outside ${root}.`,
        );
    }
    return target;
}

export async function exists(path: string): Promise<boolean> {
    return access(path).then(
        () => true,
        () => false,
    );
}

/**
 * Streams a URL to disk through a temporary file of its own, so an interrupted download never looks
 * finished. `root` is the output folder: a symlinked folder inside it can't redirect the write elsewhere.
 */
export async function downloadTo(
    url: string,
    target: string,
    headers: Record<string, string>,
    root: string,
): Promise<void> {
    const response = await fetch(url, { headers });
    if (!response.ok || !response.body) {
        throw new Error(
            `Download failed with ${response.status} for ${target}.`,
        );
    }
    await mkdir(root, { recursive: true });
    const realRoot = await realpath(root);
    const assertInside = async (folder: string): Promise<void> => {
        const real = await realpath(folder);
        if (real !== realRoot && !real.startsWith(realRoot + sep)) {
            await response.body?.cancel();
            throw new Error(
                `Refusing to write ${target}: its folder leads outside ${root}.`,
            );
        }
    };
    // Check the deepest folder that exists before creating any, so a symlink can't make mkdir write elsewhere.
    let existing = dirname(target);
    while (!(await exists(existing))) {
        existing = dirname(existing);
    }
    await assertInside(existing);
    await mkdir(dirname(target), { recursive: true });
    await assertInside(dirname(target));
    // A fixed-length name: a long file name plus a suffix could pass the file system's limit.
    const partial = join(dirname(target), `.${randomUUID()}.part`);
    // Opened before the try: if it already exists, it isn't ours to remove.
    const file = await open(partial, 'wx');
    try {
        await pipeline(
            Readable.fromWeb(response.body as WebReadableStream),
            file.createWriteStream(),
        );
        await rename(partial, target);
    } catch (error) {
        await rm(partial, { force: true });
        throw error;
    }
}
