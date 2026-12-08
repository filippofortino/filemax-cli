import * as prompts from '@clack/prompts';
import { Flags } from '@oclif/core';
import type { FilemaxCommand } from '../core/command.js';
import {
    downloadTo,
    exists,
    targetPath,
    type TransferFile,
} from '../core/download.js';
import { formatBytes } from '../core/format.js';

export const downloadFlags = {
    out: Flags.string({
        char: 'o',
        description: 'Folder to save into',
        default: '.',
    }),
    file: Flags.string({
        description: 'Only this file (name or ID); repeat for more',
        multiple: true,
    }),
    force: Flags.boolean({ description: 'Overwrite files that already exist' }),
};

export type Downloaded = {
    id: string;
    name: string;
    folder: string | null;
    size: number;
    path: string;
};

/** Downloads a transfer's files into `out`, keeping folders. Works for sent and received transfers. */
export async function downloadFiles(
    command: FilemaxCommand,
    transferId: string,
    files: TransferFile[],
    options: { out: string; file?: string[]; force: boolean },
): Promise<Downloaded[]> {
    const chosen = options.file?.length
        ? files.filter((file) =>
              options.file!.some((wanted) =>
                  [file.id, file.original_name].includes(wanted),
              ),
          )
        : files;
    if (chosen.length === 0)
        command.error('None of those files are in this transfer.', { exit: 2 });

    const planned = chosen.map((file) => ({
        file,
        path: targetPath(options.out, file),
    }));
    if (!options.force) {
        const clashes = (
            await Promise.all(
                planned.map(async (item) =>
                    (await exists(item.path)) ? item.path : null,
                ),
            )
        ).filter(Boolean);
        if (clashes.length > 0)
            command.error(
                `Already there (pass --force to overwrite):\n  ${clashes.join('\n  ')}`,
                { exit: 1 },
            );
    }

    const api = await command.api();
    const spin = command.interactive ? prompts.spinner() : undefined;
    const done: Downloaded[] = [];
    for (const [index, { file, path }] of planned.entries()) {
        spin?.start(
            `Downloading ${file.original_name} (${index + 1} of ${planned.length}, ${formatBytes(file.size)})`,
        );
        const { data } = await command.call(
            api.POST('/transfers/{transfer}/files/{file}/download', {
                params: { path: { transfer: transferId, file: file.id } },
            }),
        );
        await downloadTo(
            data.url,
            path,
            await command.storageHeaders(data.url),
            options.out,
        );
        done.push({
            id: file.id,
            name: file.original_name,
            folder: file.folder,
            size: file.size,
            path,
        });
    }
    spin?.stop(
        `Downloaded ${done.length} ${done.length === 1 ? 'file' : 'files'} to ${options.out}`,
    );
    return done;
}
