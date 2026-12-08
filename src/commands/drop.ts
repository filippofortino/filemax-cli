import { Args, Flags } from '@oclif/core';
import type { components } from '../api/schema.js';
import { FilemaxCommand } from '../core/command.js';
import { formatBytes, formatDate, parseBytes, table } from '../core/format.js';
import { pageFlags } from './transfer.js';

type Drop = components['schemas']['Drop'];

const dropArg = {
    drop: Args.string({ description: 'Drop ID (leave out to pick one)' }),
};

const bytes = (description: string) =>
    Flags.custom<number>({
        description,
        helpValue: '2GB',
        parse: async (input) => parseBytes(input),
    })();

/** Limits shared by Drops and the Drop link. */
export const restrictionFlags = {
    'max-file-size': bytes('Largest file people can send'),
    'max-upload-size': bytes('Largest total per upload'),
    'file-type': Flags.option({
        options: ['documents', 'images', 'videos'] as const,
        multiple: true,
        description: 'Only accept these kinds of files',
    })(),
    extension: Flags.string({
        multiple: true,
        description: 'Only accept these extensions, like pdf or indd',
    }),
};

export const describeLimits = (
    drop: Pick<
        Drop,
        'max_file_size' | 'max_submission_size' | 'file_types' | 'extensions'
    >,
): string =>
    [
        drop.max_file_size && `files up to ${formatBytes(drop.max_file_size)}`,
        drop.max_submission_size &&
            `uploads up to ${formatBytes(drop.max_submission_size)}`,
        [
            ...drop.file_types,
            ...drop.extensions.map((extension) => `.${extension}`),
        ].join(', '),
    ]
        .filter(Boolean)
        .join('; ') || 'none';

abstract class DropCommand extends FilemaxCommand {
    async dropId(id: string | undefined): Promise<string> {
        if (id) return id;
        const { data } = await this.call(
            (await this.api()).GET('/drops', {
                params: { query: { per_page: 50 } },
            }),
        );
        return this.choose(
            'Which Drop?',
            data.map((drop) => ({
                value: drop.id,
                label: drop.title,
                hint: drop.open
                    ? `open until ${formatDate(drop.closes_at)}`
                    : 'closed',
            })),
            'drop argument',
        );
    }
}

export class DropList extends DropCommand {
    static override description = 'List your Drops, newest first';
    static override flags = {
        status: Flags.option({
            options: ['all', 'open', 'closed'] as const,
            default: 'all',
            description: 'Only these',
        })(),
        ...pageFlags,
    };

    async run() {
        const { flags } = await this.parse(DropList);
        const result = await this.call(
            (await this.api()).GET('/drops', {
                params: {
                    query: {
                        status: flags.status,
                        page: flags.page,
                        per_page: flags['per-page'],
                    },
                },
            }),
        );
        this.log(
            result.data.length === 0
                ? 'No Drops.'
                : table(
                      ['ID', 'Title', 'Status', 'Uploads', 'Link'],
                      result.data.map((drop) => [
                          drop.id,
                          drop.title,
                          drop.open
                              ? `open until ${formatDate(drop.closes_at)}`
                              : 'closed',
                          String(drop.uploads_count),
                          drop.url,
                      ]),
                  ),
        );
        return result;
    }
}

export class DropShow extends DropCommand {
    static override description = 'Show a Drop and its link';
    static override args = dropArg;

    async run(): Promise<Drop> {
        const { args } = await this.parse(DropShow);
        const { data: drop } = await this.call(
            (await this.api()).GET('/drops/{drop}', {
                params: { path: { drop: await this.dropId(args.drop) } },
            }),
        );
        this.log(drop.title);
        this.log(`Link:    ${drop.url}`);
        this.log(
            `Status:  ${drop.open ? `open until ${formatDate(drop.closes_at)}` : `closed ${formatDate(drop.closed_at)}`}`,
        );
        this.log(`Uploads: ${drop.uploads_count}, kept ${drop.keep_days} days`);
        this.log(`Limits:  ${describeLimits(drop)}`);
        if (drop.instructions) this.log(`Instructions: ${drop.instructions}`);
        return drop;
    }
}

export class DropCreate extends DropCommand {
    static override description =
        'Create a Drop: a link people use to upload files to you';
    static override examples = [
        '<%= config.bin %> drop:create --title "Photos from the shoot" --accept-days 14 --file-type images',
    ];
    static override flags = {
        title: Flags.string({ description: 'What you are asking for' }),
        instructions: Flags.string({
            description: 'Shown to people who open the link',
        }),
        'accept-days': Flags.option({
            options: ['1', '7', '14', '30'] as const,
            default: '7',
            description: 'Days the link accepts uploads',
        })(),
        'keep-days': Flags.option({
            options: ['7', '14', '30'] as const,
            default: '30',
            description: 'Days each upload is kept',
        })(),
        ...restrictionFlags,
    };

    async run(): Promise<Drop> {
        const { flags } = await this.parse(DropCreate);
        const title =
            flags.title ??
            (await this.ask('What are you asking people to send?', '--title', {
                placeholder: 'Photos from the shoot',
            }));
        const { data: drop } = await this.call(
            (await this.api()).POST('/drops', {
                body: {
                    title,
                    instructions: flags.instructions ?? null,
                    accept_days: Number(flags['accept-days']) as
                        | 1
                        | 7
                        | 14
                        | 30,
                    keep_days: Number(flags['keep-days']) as 7 | 14 | 30,
                    max_file_size: flags['max-file-size'] ?? null,
                    max_submission_size: flags['max-upload-size'] ?? null,
                    file_types: flags['file-type'] ?? null,
                    extensions:
                        flags.extension?.map((extension) =>
                            extension.replace(/^\./, '').toLowerCase(),
                        ) ?? null,
                },
            }),
        );
        this.log(`Drop is open until ${formatDate(drop.closes_at)}:`);
        this.log(drop.url);
        return drop;
    }
}

export class DropClose extends DropCommand {
    static override description = 'Stop a Drop accepting uploads now';
    static override args = dropArg;
    static override flags = {
        force: Flags.boolean({ description: 'Do not ask first' }),
    };

    async run(): Promise<Drop> {
        const { args, flags } = await this.parse(DropClose);
        const id = await this.dropId(args.drop);
        await this.confirm(
            'Close this Drop? It stops accepting uploads now.',
            flags.force,
        );
        const { data } = await this.call(
            (await this.api()).POST('/drops/{drop}/close', {
                params: { path: { drop: id } },
            }),
        );
        this.log('Drop closed. What you already received stays.');
        return data;
    }
}
