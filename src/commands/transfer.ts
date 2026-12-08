import { Args, Flags } from '@oclif/core';
import type { components } from '../api/schema.js';
import { FilemaxCommand } from '../core/command.js';
import { formatBytes, formatDate, table } from '../core/format.js';
import { downloadFiles, downloadFlags, type Downloaded } from './shared.js';

type Transfer = components['schemas']['Transfer'];

const transferArg = {
    transfer: Args.string({
        description: 'Transfer ID (leave out to pick one)',
    }),
};

export const pageFlags = {
    page: Flags.integer({ description: 'Page to show', default: 1, min: 1 }),
    'per-page': Flags.integer({
        description: 'Results per page',
        default: 25,
        min: 1,
        max: 50,
    }),
};

abstract class TransferCommand extends FilemaxCommand {
    /** The transfer named on the command line, or one picked from your latest. */
    async transferId(id: string | undefined): Promise<string> {
        if (id) return id;
        const { data } = await this.call(
            (await this.api()).GET('/transfers', {
                params: { query: { per_page: 50 } },
            }),
        );
        return this.choose(
            'Which transfer?',
            data.map((transfer) => ({
                value: transfer.id,
                label: transfer.title,
                hint: `${formatBytes(transfer.total_size)} · ${transfer.expires_in ?? transfer.status}`,
            })),
            'transfer argument',
        );
    }

    async transfer(id: string): Promise<Transfer> {
        return (
            await this.call(
                (await this.api()).GET('/transfers/{transfer}', {
                    params: { path: { transfer: id } },
                }),
            )
        ).data;
    }
}

export class TransferList extends TransferCommand {
    static override description = 'List the transfers you sent, newest first';

    static override flags = {
        status: Flags.option({
            options: ['all', 'active', 'soon', 'expired'] as const,
            default: 'all',
            description: 'Only these',
        })(),
        visibility: Flags.option({
            options: ['all', 'public', 'members'] as const,
            default: 'all',
            description: 'Only links open to these',
        })(),
        search: Flags.string({ description: 'Search titles and file names' }),
        ...pageFlags,
    };

    async run() {
        const { flags } = await this.parse(TransferList);
        const result = await this.call(
            (await this.api()).GET('/transfers', {
                params: {
                    query: {
                        status: flags.status,
                        filter: flags.visibility,
                        search: flags.search,
                        page: flags.page,
                        per_page: flags['per-page'],
                    },
                },
            }),
        );
        this.log(
            result.data.length === 0
                ? 'No transfers.'
                : table(
                      ['ID', 'Title', 'Files', 'Size', 'Expires', 'Downloads'],
                      result.data.map((transfer) => [
                          transfer.id,
                          transfer.title,
                          String(transfer.files_count),
                          formatBytes(transfer.total_size),
                          transfer.available
                              ? formatDate(transfer.expires_at)
                              : transfer.status,
                          String(transfer.download_count),
                      ]),
                  ),
        );
        return result;
    }
}

export class TransferShow extends TransferCommand {
    static override description = 'Show a transfer, its link and its files';
    static override args = transferArg;

    async run(): Promise<Transfer> {
        const { args } = await this.parse(TransferShow);
        const transfer = await this.transfer(
            await this.transferId(args.transfer),
        );
        this.log(transfer.title);
        this.log(`Link:      ${transfer.url ?? '(not finalized)'}`);
        this.log(
            `Access:    ${transfer.visibility === 'members' ? 'members only' : 'anyone with the link'}${transfer.password_protected ? ', password' : ''}`,
        );
        this.log(
            `Expires:   ${transfer.available ? formatDate(transfer.expires_at) : transfer.status}`,
        );
        this.log(`Downloads: ${transfer.download_count}`);
        if (transfer.message) this.log(`Message:   ${transfer.message}`);
        this.log('');
        this.log(
            table(
                ['ID', 'File', 'Size', 'Downloads'],
                transfer.files.map((file) => [
                    file.id,
                    `${file.folder ? `${file.folder}/` : ''}${file.original_name}`,
                    formatBytes(file.size),
                    String(file.download_count),
                ]),
            ),
        );
        return transfer;
    }
}

export class TransferDownload extends TransferCommand {
    static override description =
        "Download a transfer's files, keeping its folders";
    static override args = transferArg;
    static override flags = downloadFlags;

    async run(): Promise<Downloaded[]> {
        const { args, flags } = await this.parse(TransferDownload);
        const transfer = await this.transfer(
            await this.transferId(args.transfer),
        );
        return downloadFiles(this, transfer.id, transfer.files, flags);
    }
}

export class TransferExtend extends TransferCommand {
    static override description =
        'Add 7 days to a transfer (in its last 7 days, or up to 30 days after it expired)';
    static override args = transferArg;

    async run(): Promise<Transfer> {
        const { args } = await this.parse(TransferExtend);
        const current = await this.transfer(
            await this.transferId(args.transfer),
        );
        if (!current.can_extend || !current.expires_at)
            this.error('This transfer cannot be extended.', { exit: 1 });
        const { data } = await this.call(
            (await this.api()).POST('/transfers/{transfer}/extend', {
                params: { path: { transfer: current.id } },
                body: { expected_expires_at: current.expires_at },
            }),
        );
        this.log(`Now expires ${formatDate(data.expires_at)}.`);
        return data;
    }
}

export class TransferNotify extends TransferCommand {
    static override description = 'Email the link to more people';
    static override args = transferArg;
    static override flags = {
        to: Flags.string({
            description: 'Email address (up to 10)',
            multiple: true,
            required: true,
        }),
    };

    async run() {
        const { args, flags } = await this.parse(TransferNotify);
        const id = await this.transferId(args.transfer);
        await this.call(
            (await this.api()).POST('/transfers/{transfer}/recipients', {
                params: { path: { transfer: id } },
                body: { emails: flags.to },
            }),
        );
        this.log(`Emailed the link to ${flags.to.join(', ')}.`);
        return { id, emailed: flags.to };
    }
}

export class TransferDelete extends TransferCommand {
    static override description =
        "Stop a transfer's link working and delete its files";
    static override args = transferArg;
    static override flags = {
        force: Flags.boolean({ description: 'Do not ask first' }),
    };

    async run(): Promise<{ id: string; deleted: true }> {
        const { args, flags } = await this.parse(TransferDelete);
        const id = await this.transferId(args.transfer);
        await this.confirm(
            'Delete this transfer? Its link stops working and the files are deleted.',
            flags.force,
        );
        await this.call(
            (await this.api()).DELETE('/transfers/{transfer}', {
                params: { path: { transfer: id } },
            }),
        );
        this.log('Transfer deleted.');
        return { id, deleted: true };
    }
}
