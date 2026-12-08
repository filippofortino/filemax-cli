import { Args, Flags } from '@oclif/core';
import type { components } from '../api/schema.js';
import { FilemaxCommand } from '../core/command.js';
import { formatBytes, formatDate, table } from '../core/format.js';
import { downloadFiles, downloadFlags, type Downloaded } from './shared.js';
import { pageFlags } from './transfer.js';

type Received = components['schemas']['ReceivedUpload'];

const uploadArg = {
    upload: Args.string({
        description: 'Received upload ID (leave out to pick one)',
    }),
};

const sender = (
    upload: Pick<Received, 'sender_name' | 'sender_email'>,
): string =>
    [upload.sender_name, upload.sender_email && `<${upload.sender_email}>`]
        .filter(Boolean)
        .join(' ') || 'Unknown sender';

abstract class ReceivedCommand extends FilemaxCommand {
    async uploadId(id: string | undefined): Promise<string> {
        if (id) return id;
        const { data } = await this.call(
            (await this.api()).GET('/received', {
                params: { query: { per_page: 50 } },
            }),
        );
        return this.choose(
            'Which upload?',
            data.map((upload) => ({
                value: upload.id,
                label: `${upload.is_new ? '● ' : ''}${upload.title}`,
                hint: `${sender(upload)} · ${formatBytes(upload.total_size)}`,
            })),
            'upload argument',
        );
    }

    async upload(id: string): Promise<Received> {
        return (
            await this.call(
                (await this.api()).GET('/received/{transfer}', {
                    params: { path: { transfer: id } },
                }),
            )
        ).data;
    }
}

export class ReceivedList extends ReceivedCommand {
    static override description =
        'List files people sent you through your Drops, newest first';
    static override flags = {
        search: Flags.string({
            description: 'Search titles, senders and file names',
        }),
        ...pageFlags,
    };

    async run() {
        const { flags } = await this.parse(ReceivedList);
        const result = await this.call(
            (await this.api()).GET('/received', {
                params: {
                    query: {
                        search: flags.search,
                        page: flags.page,
                        per_page: flags['per-page'],
                    },
                },
            }),
        );
        this.log(
            result.data.length === 0
                ? 'Nothing received yet.'
                : table(
                      [
                          'ID',
                          'New',
                          'From',
                          'Drop',
                          'Files',
                          'Size',
                          'Received',
                      ],
                      result.data.map((upload) => [
                          upload.id,
                          upload.is_new ? '●' : '',
                          sender(upload),
                          upload.drop?.title ?? '',
                          String(upload.files_count),
                          formatBytes(upload.total_size),
                          formatDate(upload.received_at),
                      ]),
                  ),
        );
        return result;
    }
}

export class ReceivedShow extends ReceivedCommand {
    static override description =
        'Show a received upload and its files (marks it as opened with a Full access token)';
    static override args = uploadArg;

    async run(): Promise<Received> {
        const { args } = await this.parse(ReceivedShow);
        const upload = await this.upload(await this.uploadId(args.upload));
        this.log(upload.title);
        this.log(
            `From:     ${sender(upload)}${upload.blocked ? ' (blocked)' : ''}`,
        );
        if (upload.drop) this.log(`Drop:     ${upload.drop.title}`);
        this.log(`Received: ${formatDate(upload.received_at)}`);
        this.log(
            `Kept:     ${upload.available ? `until ${formatDate(upload.expires_at)}` : 'deleted'}`,
        );
        if (upload.message) this.log(`Message:  ${upload.message}`);
        this.log('');
        this.log(
            table(
                ['ID', 'File', 'Size'],
                upload.files.map((file) => [
                    file.id,
                    `${file.folder ? `${file.folder}/` : ''}${file.original_name}`,
                    formatBytes(file.size),
                ]),
            ),
        );
        return upload;
    }
}

export class ReceivedDownload extends ReceivedCommand {
    static override description =
        "Download a received upload's files, keeping its folders";
    static override args = uploadArg;
    static override flags = downloadFlags;

    async run(): Promise<Downloaded[]> {
        const { args, flags } = await this.parse(ReceivedDownload);
        const upload = await this.upload(await this.uploadId(args.upload));
        return downloadFiles(this, upload.id, upload.files, flags);
    }
}

export class ReceivedDelete extends ReceivedCommand {
    static override description = 'Delete a received upload and its files';
    static override args = uploadArg;
    static override flags = {
        force: Flags.boolean({ description: 'Do not ask first' }),
    };

    async run(): Promise<{ id: string; deleted: true }> {
        const { args, flags } = await this.parse(ReceivedDelete);
        const id = await this.uploadId(args.upload);
        await this.confirm('Delete this upload and its files?', flags.force);
        await this.call(
            (await this.api()).DELETE('/received/{transfer}', {
                params: { path: { transfer: id } },
            }),
        );
        this.log('Upload deleted.');
        return { id, deleted: true };
    }
}

export class ReceivedBlock extends ReceivedCommand {
    static override description =
        'Block the sender of an upload from your Drop link';
    static override args = uploadArg;

    async run(): Promise<Received> {
        const { args } = await this.parse(ReceivedBlock);
        const id = await this.uploadId(args.upload);
        const { data } = await this.call(
            (await this.api()).POST('/received/{transfer}/block', {
                params: { path: { transfer: id } },
            }),
        );
        this.log(
            `Blocked ${sender(data)}. Unblock with \`filemax drop-link:unblock\`.`,
        );
        return data;
    }
}
