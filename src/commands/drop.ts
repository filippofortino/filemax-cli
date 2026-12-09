import * as prompts from '@clack/prompts';
import { Args, Flags, type Interfaces } from '@oclif/core';
import type { components } from '../api/schema.js';
import { FilemaxCommand } from '../core/command.js';
import { formatBytes, formatDate, parseBytes, table } from '../core/format.js';
import { splitList } from './send.js';
import { pageFlags } from './transfer.js';

type Drop = components['schemas']['Drop'];
type DropFlags = Interfaces.InferredFlags<typeof DropCreate.flags>;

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
        interactive: Flags.boolean({
            char: 'i',
            description:
                'Choose each setting step by step; flags you pass become the suggested answers',
        }),
    };

    async run(): Promise<Drop> {
        const { flags: parsed } = await this.parse(DropCreate);
        const flags = { ...parsed };
        if (this.wizard(flags.interactive))
            Object.assign(flags, await dropSettings(this, flags));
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

/** The Drop wizard: asks for each setting, suggesting what the flags said. */
async function dropSettings(
    command: FilemaxCommand,
    flags: DropFlags,
): Promise<Partial<DropFlags>> {
    const title = await command.ask(
        'What are you asking people to send?',
        '--title',
        { placeholder: 'Photos from the shoot', initialValue: flags.title },
    );
    const instructions = await command.askOptional('Instructions (optional)', {
        initialValue: flags.instructions,
        placeholder: 'Shown to people who open the link',
    });
    const days = <T extends string>(options: readonly T[]) =>
        options.map((value) => ({
            value,
            label: value === '1' ? '1 day' : `${value} days`,
        }));
    const acceptDays = await command.choose(
        'How long does the link accept uploads?',
        days(['1', '7', '14', '30'] as const),
        '--accept-days',
        flags['accept-days'],
    );
    const keepDays = await command.choose(
        'How long is each upload kept?',
        days(['7', '14', '30'] as const),
        '--keep-days',
        flags['keep-days'],
    );
    const limited =
        flags['max-file-size'] !== undefined ||
        flags['max-upload-size'] !== undefined ||
        Boolean(flags['file-type']?.length || flags.extension?.length);
    if (!(await command.askYesNo('Limit what people can send?', limited)))
        return {
            title,
            instructions,
            'accept-days': acceptDays,
            'keep-days': keepDays,
            'max-file-size': undefined,
            'max-upload-size': undefined,
            'file-type': undefined,
            extension: undefined,
        };

    const fileTypes = command.answer<Array<'documents' | 'images' | 'videos'>>(
        await prompts.multiselect({
            message: 'Only these kinds of files (none selected: any kind)',
            options: (['documents', 'images', 'videos'] as const).map(
                (value) => ({ value, label: value }),
            ),
            initialValues: flags['file-type'] ?? [],
            required: false,
        }),
    );
    const extensions = await command.askOptional(
        'Only these extensions (optional)',
        {
            initialValue: flags.extension?.join(', '),
            placeholder: 'pdf, indd',
            validate: (value) =>
                splitList(value).length > 20
                    ? 'Up to 20 extensions'
                    : undefined,
        },
    );
    const size = (message: string, initial: number | undefined) =>
        command.askOptional(message, {
            initialValue:
                initial === undefined ? undefined : formatBytes(initial),
            placeholder: '2GB',
            validate: (value) => {
                try {
                    parseBytes(value);
                    return undefined;
                } catch (error) {
                    return (error as Error).message;
                }
            },
        });
    const maxFile = await size(
        'Largest file people can send (optional)',
        flags['max-file-size'],
    );
    const maxUpload = await size(
        'Largest total per upload (optional)',
        flags['max-upload-size'],
    );
    return {
        title,
        instructions,
        'accept-days': acceptDays,
        'keep-days': keepDays,
        'file-type': fileTypes.length > 0 ? fileTypes : undefined,
        extension: extensions ? splitList(extensions) : undefined,
        'max-file-size': maxFile ? parseBytes(maxFile) : undefined,
        'max-upload-size': maxUpload ? parseBytes(maxUpload) : undefined,
    };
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
