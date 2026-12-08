import { createWriteStream } from 'node:fs';
import { access, mkdir, rename, rm } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';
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

/** Streams a URL to disk through a `.part` file, so an interrupted download never looks finished. */
export async function downloadTo(
    url: string,
    target: string,
    headers: Record<string, string>,
): Promise<void> {
    const response = await fetch(url, { headers });
    if (!response.ok || !response.body) {
        throw new Error(
            `Download failed with ${response.status} for ${target}.`,
        );
    }
    await mkdir(dirname(target), { recursive: true });
    const partial = `${target}.part`;
    try {
        await pipeline(
            Readable.fromWeb(response.body as WebReadableStream),
            createWriteStream(partial),
        );
        await rename(partial, target);
    } catch (error) {
        await rm(partial, { force: true });
        throw error;
    }
}
