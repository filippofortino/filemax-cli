import { existsSync } from 'node:fs';
import * as prompts from '@clack/prompts';
import { Flags, type Interfaces } from '@oclif/core';
import type { components } from '../api/schema.js';
import { FilemaxCommand } from '../core/command.js';
import { formatBytes } from '../core/format.js';
import { fetchWithRetry, RETRYABLE_UPLOAD } from '../core/http.js';
import {
    collectFiles,
    eachLimit,
    type LocalFile,
    partCount,
    readPart,
} from '../core/upload.js';

type Transfer = components['schemas']['Transfer'];
type SendFlags = Interfaces.InferredFlags<typeof Send.flags>;
type TransferFile = components['schemas']['TransferFile'];

const SIGN_BATCH = 100;
const FILES_AT_ONCE = 3;
const PARTS_AT_ONCE = 4;

export class Send extends FilemaxCommand {
    static override description =
        'Send files and folders as a new transfer and print its link';
    static override strict = false;
    static override examples = [
        '<%= config.bin %> send report.pdf photos/',
        '<%= config.bin %> send cut.mov --title "Final cut" --expires 14 --to anna@example.com',
        '<%= config.bin %> send cut.mov --interactive',
        '<%= config.bin %> send --resume 9b1c… report.pdf photos/',
    ];

    static override flags = {
        title: Flags.string({
            exclusive: ['resume'],
            description: 'Title shown on the transfer page',
        }),
        message: Flags.string({
            exclusive: ['resume'],
            description: 'Message for the people you send it to',
        }),
        expires: Flags.option({
            options: ['1', '7', '14', '30'] as const,
            description: 'Days until the link expires',
            default: '7',
            exclusive: ['resume'],
        })(),
        members: Flags.boolean({
            exclusive: ['resume'],
            description: "Only your organization's members can open the link",
        }),
        password: Flags.string({
            exclusive: ['resume'],
            description:
                'Protect a public link with a password (8 characters or more)',
        }),
        to: Flags.string({
            description: 'Email the link to this address (up to 10)',
            multiple: true,
        }),
        interactive: Flags.boolean({
            char: 'i',
            exclusive: ['resume'],
            description:
                'Choose each setting step by step; flags you pass become the suggested answers',
        }),
        resume: Flags.string({
            description:
                'Finish uploading a draft transfer from an earlier interrupted run',
            helpValue: 'transfer-id',
        }),
    };

    async run(): Promise<Transfer> {
        const { argv, flags: parsed } = await this.parse(Send);
        const paths = argv as string[];
        const flags = {
            ...parsed,
            interactive: this.wizard(parsed.interactive),
        };
        if (flags.interactive && paths.length === 0)
            paths.push(...(await this.askPaths()));
        if (paths.length === 0)
            this.error(
                'Name the files or folders to send, like `filemax send report.pdf photos/`.',
                { exit: 2 },
            );
        if ((flags.to?.length ?? 0) > 10)
            this.error('A transfer can be emailed to 10 addresses at a time.', {
                exit: 2,
            });

        // Before reading the files, so they can't change between being listed and uploaded.
        if (flags.interactive) Object.assign(flags, await this.settings(flags));

        const local = await collectFiles(paths).catch((error: Error) =>
            this.error(error.message, { exit: 2 }),
        );
        if (local.length === 0)
            this.error('Those folders have no files in them.', { exit: 2 });
        if (local.length > 1000)
            this.error(
                `A transfer holds up to 1,000 files; these paths have ${local.length}.`,
                { exit: 2 },
            );

        const api = await this.api();
        const draft = flags.resume
            ? (
                  await this.call(
                      api.GET('/transfers/{transfer}', {
                          params: { path: { transfer: flags.resume } },
                      }),
                  )
              ).data
            : (
                  await this.call(
                      api.POST('/transfers', {
                          body: {
                              title: flags.title ?? null,
                              message: flags.message ?? null,
                              visibility: flags.members ? 'members' : 'public',
                              password_protected: flags.password !== undefined,
                              password: flags.password ?? null,
                              expires_in_days: Number(flags.expires) as
                                  | 1
                                  | 7
                                  | 14
                                  | 30,
                              files: local.map((file) => ({
                                  name: file.name,
                                  size: file.size,
                                  folder: file.folder,
                              })),
                          },
                      }),
                  )
              ).data;

        const pairs = this.pair(local, draft.files, Boolean(flags.resume));
        const total = local.reduce((sum, file) => sum + file.size, 0);
        const bar = this.interactive
            ? prompts.progress({ max: Math.max(total, 1), style: 'heavy' })
            : undefined;
        bar?.start(
            `Uploading ${local.length} ${local.length === 1 ? 'file' : 'files'} (${formatBytes(total)})`,
        );

        let transfer: Transfer;
        try {
            await eachLimit(pairs, FILES_AT_ONCE, async ([file, remote]) =>
                this.upload(
                    draft.id,
                    file,
                    remote,
                    Boolean(flags.resume),
                    (bytes) => bar?.advance(bytes),
                ),
            );
            // Inside the try: if finalizing fails, resuming finalizes the same draft instead of starting over.
            ({ data: transfer } = await this.call(
                api.POST('/transfers/{transfer}/finalize', {
                    params: { path: { transfer: draft.id } },
                }),
            ));
        } catch (error) {
            bar?.error('Upload stopped');
            // console.error, not logToStderr: recovery hints must reach stderr in JSON mode too.
            console.error(
                `Nothing is lost: run \`filemax send --resume ${draft.id} ${(flags.to ?? []).map((email) => `--to ${shellQuote(email)} `).join('')}-- ${paths.map(shellQuote).join(' ')}\` to finish it.`,
            );
            throw error;
        }

        bar?.stop(`Uploaded ${formatBytes(total)}`);

        if (flags.to?.length) {
            await this.call(
                api.POST('/transfers/{transfer}/recipients', {
                    params: { path: { transfer: draft.id } },
                    body: { emails: flags.to },
                }),
            ).catch((error: unknown) => {
                console.error(
                    `The link is live at ${transfer.url ?? ''} but emailing it failed: run \`filemax transfer:notify ${draft.id} ${flags.to!.map((email) => `--to ${shellQuote(email)}`).join(' ')}\` to try again.`,
                );
                throw error;
            });
            this.log(`Emailed the link to ${flags.to.join(', ')}.`);
        }

        this.log(transfer.url ?? '');
        return transfer;
    }

    /** The wizard's first step when no paths were typed: one file or folder at a time. */
    private async askPaths(): Promise<string[]> {
        const paths: string[] = [];
        do {
            paths.push(
                this.answer<string>(
                    await prompts.path({
                        message:
                            paths.length === 0
                                ? 'What do you want to send?'
                                : 'Also send',
                        validate: (value) =>
                            value && existsSync(value)
                                ? undefined
                                : 'No file or folder there',
                    }),
                ),
            );
        } while (await this.askYesNo('Add another file or folder?', false));
        return paths;
    }

    /** The wizard: asks for each setting, suggesting what the flags said. */
    private async settings(
        flags: Pick<
            SendFlags,
            'title' | 'message' | 'expires' | 'members' | 'password' | 'to'
        >,
    ): Promise<Partial<SendFlags>> {
        const title = await this.askOptional('Title (optional)', {
            initialValue: flags.title,
            placeholder: 'Shown on the transfer page',
        });
        const message = await this.askOptional('Message (optional)', {
            initialValue: flags.message,
            placeholder: 'For the people you send it to',
        });
        const expires = await this.choose(
            'When does the link expire?',
            (['1', '7', '14', '30'] as const).map((days) => ({
                value: days,
                label: days === '1' ? 'In 1 day' : `In ${days} days`,
            })),
            '--expires',
            flags.expires,
        );
        // A personal account only takes public links, but an explicit --members is never silently widened.
        const members =
            (await this.account()).organization.personal && !flags.members
                ? false
                : await this.choose(
                      'Who can open it?',
                      [
                          { value: false, label: 'Anyone with the link' },
                          {
                              value: true,
                              label: "Only your organization's members",
                          },
                      ],
                      '--members',
                      flags.members,
                  );
        const protect =
            !members &&
            (await this.askYesNo(
                'Protect the link with a password?',
                flags.password !== undefined,
            ));
        const password = !protect
            ? undefined
            : flags.password !== undefined &&
                (await this.askYesNo('Keep the password you passed?', true))
              ? flags.password
              : this.answer<string>(
                    await prompts.password({
                        message: 'Password',
                        validate: (value) =>
                            (value?.length ?? 0) >= 8
                                ? undefined
                                : 'Use 8 characters or more',
                    }),
                );
        const to = await this.askOptional('Email the link to (optional)', {
            initialValue: flags.to?.join(', '),
            placeholder: 'anna@example.com, ben@example.com',
            validate: (value) => {
                const emails = splitList(value);
                if (emails.length > 10) return 'Up to 10 addresses';
                const wrong = emails.find(
                    (email) => !/^\S+@\S+\.\S+$/.test(email),
                );
                return wrong ? `${wrong} is not an email address` : undefined;
            },
        });
        return {
            title,
            message,
            expires,
            members,
            password,
            to: to ? splitList(to) : undefined,
        };
    }

    /** New drafts list files in the order sent; a resumed one is matched by folder, name and size. */
    private pair(
        local: LocalFile[],
        remote: TransferFile[],
        resuming: boolean,
    ): Array<[LocalFile, TransferFile]> {
        const ordered = [...remote].sort((a, b) => a.position - b.position);
        if (!resuming)
            return local.map((file, index) => [
                file,
                ordered[index] as TransferFile,
            ]);

        const key = (
            folder: string | null,
            name: string,
            size: number,
        ): string => `${folder ?? ''}/${name}:${size}`;
        const byKey = new Map(
            ordered.map((file) => [
                key(file.folder, file.original_name, file.size),
                file,
            ]),
        );
        if (local.length !== ordered.length)
            this.error(
                `That transfer has ${ordered.length} files but these paths have ${local.length}. Pass the same paths as the first run.`,
                { exit: 2 },
            );
        return local.map((file) => {
            const match = byKey.get(key(file.folder, file.name, file.size));
            if (!match)
                this.error(
                    `${file.folder ? `${file.folder}/` : ''}${file.name} is not in that transfer, or its size changed.`,
                    { exit: 2 },
                );
            return [file, match];
        });
    }

    private async upload(
        transferId: string,
        file: LocalFile,
        remote: TransferFile,
        resuming: boolean,
        advance: (bytes: number) => void,
    ): Promise<void> {
        const api = await this.api();
        const path = { transfer: transferId, file: remote.id };
        if (remote.status === 'ready') return advance(file.size);
        // Storage may have assembled the file before an earlier completion failed: finishing it comes first.
        if (resuming) {
            const { response } = await api.POST(
                '/transfers/{transfer}/files/{file}/complete',
                { params: { path } },
            );
            if (response.ok) return advance(file.size);
        }

        const parts = Array.from(
            { length: partCount(file.size, remote.part_size) },
            (_, index) => index + 1,
        );
        for (let start = 0; start < parts.length; start += SIGN_BATCH) {
            const { data: signed } = await this.call(
                api.POST('/transfers/{transfer}/files/{file}/parts', {
                    params: { path },
                    body: { parts: parts.slice(start, start + SIGN_BATCH) },
                }),
            );
            await eachLimit(signed, PARTS_AT_ONCE, async (part) => {
                const bytes = Math.max(
                    0,
                    Math.min(
                        remote.part_size,
                        file.size - (part.part - 1) * remote.part_size,
                    ),
                );
                if (part.completed) return advance(bytes);
                const body = await readPart(
                    file.path,
                    part.part,
                    remote.part_size,
                    file.size,
                );
                const response = await fetchWithRetry(
                    new Request(part.url, {
                        method: part.method,
                        headers: await this.storageHeaders(
                            part.url,
                            part.headers,
                        ),
                        body: new Uint8Array(body),
                    }),
                    RETRYABLE_UPLOAD,
                );
                await response.body?.cancel();
                if (!response.ok)
                    throw new Error(
                        `Storage refused part ${part.part} of ${file.name} with ${response.status}.`,
                    );
                advance(bytes);
            });
        }
        await this.call(
            api.POST('/transfers/{transfer}/files/{file}/complete', {
                params: { path },
            }),
        );
    }
}

/** Splits a list typed with commas or spaces. */
export const splitList = (value: string): string[] =>
    value.split(/[\s,]+/).filter(Boolean);

/** Quotes a path for a POSIX shell, leaving plain ones as they are. */
export const shellQuote = (path: string): string =>
    /^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replaceAll("'", `'\\''`)}'`;
