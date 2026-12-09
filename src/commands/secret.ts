import { readFile } from 'node:fs/promises';
import { Args, Flags } from '@oclif/core';
import type { components } from '../api/schema.js';
import { FilemaxCommand, readStdin } from '../core/command.js';
import { formatDate, table } from '../core/format.js';
import { encryptSecret, formatKey } from '../core/secret.js';
import { pageFlags } from './transfer.js';

type Secret = components['schemas']['Secret'];

const EXPIRIES = { '1h': 1, '24h': 24, '7d': 168 } as const;

const describeStatus = (secret: Secret): string =>
    secret.available
        ? `${secret.max_views - secret.view_count} view${secret.max_views - secret.view_count === 1 ? '' : 's'} left, expires ${formatDate(secret.expires_at)}`
        : (secret.reason ?? 'unavailable');

export class SecretCreate extends FilemaxCommand {
    static override description =
        'Share text that opens a limited number of times. It is encrypted here: Filemax never sees it or its key.';
    static override examples = [
        'cat .env | <%= config.bin %> secret:create --label "Staging .env"',
        '<%= config.bin %> secret:create --file id_ed25519 --views 5 --expires 7d',
        '<%= config.bin %> secret:create --split',
        '<%= config.bin %> secret:create --file id_ed25519 --interactive',
    ];
    static override flags = {
        file: Flags.string({
            description: 'Share the text of this file instead of stdin',
        }),
        label: Flags.string({
            description: 'Shown to you only, in your list of secrets',
        }),
        views: Flags.option({
            options: ['1', '5'] as const,
            default: '1',
            description: 'How many times it opens',
        })(),
        expires: Flags.option({
            options: ['1h', '24h', '7d'] as const,
            default: '24h',
            description: 'When it stops opening',
        })(),
        split: Flags.boolean({
            description:
                'Print the link and its key apart, to send them through different channels',
        }),
        interactive: Flags.boolean({
            char: 'i',
            description:
                'Choose each setting step by step; flags you pass become the suggested answers',
        }),
    };

    async run(): Promise<Secret & { link: string; key: string }> {
        const { flags: parsed } = await this.parse(SecretCreate);
        const flags = { ...parsed };
        const wizard = this.wizard(flags.interactive);
        const text = flags.file
            ? await readFile(flags.file, 'utf8')
            : process.stdin.isTTY
              ? await this.ask('Text to share', '--file or text on stdin', {
                    secret: true,
                })
              : await readStdin();
        if (!text.trim()) this.error('Nothing to share: the text is empty.');
        if (wizard) {
            flags.label = await this.askOptional('Label (optional)', {
                initialValue: flags.label,
                placeholder: 'Shown to you only, in your list of secrets',
            });
            flags.views = await this.choose(
                'How many times does it open?',
                [
                    { value: '1', label: 'Once' },
                    { value: '5', label: '5 times' },
                ] as const,
                '--views',
                flags.views,
            );
            flags.expires = await this.choose(
                'When does it stop opening?',
                [
                    { value: '1h', label: 'In 1 hour' },
                    { value: '24h', label: 'In 24 hours' },
                    { value: '7d', label: 'In 7 days' },
                ] as const,
                '--expires',
                flags.expires,
            );
            flags.split = await this.askYesNo(
                'Print the link and its key apart, to send them through different channels?',
                flags.split,
            );
        }

        const { key, payload, verifier } = await encryptSecret(text);
        // The server's limit on the ciphertext, checked here so the text is never sent in vain.
        if (payload.length > 60_000)
            this.error(
                'That is too long for a secret (about 44 KB at most). Send it as a file with `filemax send` instead.',
            );

        const { data } = await this.call(
            (await this.api()).POST('/secrets', {
                body: {
                    label: flags.label,
                    payload,
                    verifier,
                    max_views: Number(flags.views) as 1 | 5,
                    expires_in_hours: EXPIRIES[flags.expires],
                },
            }),
        );
        // With --split the key travels apart, so the link must not carry it.
        const link = flags.split ? data.url! : `${data.url}#${key}`;
        const limits = `Opens ${data.max_views === 1 ? 'once' : `${data.max_views} times`}, until ${formatDate(data.expires_at)}.`;
        if (flags.split) {
            this.log(`Link: ${data.url}\nKey:  ${formatKey(key)}\n${limits}`);
        } else {
            this.log(`${link}\n${limits}`);
        }
        return { ...data, link, key };
    }
}

export class SecretList extends FilemaxCommand {
    static override description = 'List your secrets, newest first';
    static override flags = {
        status: Flags.option({
            options: ['all', 'active', 'soon', 'expired'] as const,
            default: 'all',
            description:
                'Only these (soon: still open, expiring within 24 hours)',
        })(),
        ...pageFlags,
    };

    async run() {
        const { flags } = await this.parse(SecretList);
        const result = await this.call(
            (await this.api()).GET('/secrets', {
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
                ? 'No secrets.'
                : table(
                      ['ID', 'Label', 'Status', 'Created'],
                      result.data.map((secret) => [
                          secret.id,
                          secret.title,
                          describeStatus(secret),
                          formatDate(secret.created_at),
                      ]),
                  ),
        );
        return result;
    }
}

export class SecretRevoke extends FilemaxCommand {
    static override description =
        "Stop a secret's link working before anyone opens it";
    static override args = {
        secret: Args.string({
            description: 'Secret ID (leave out to pick one)',
        }),
    };
    static override flags = {
        force: Flags.boolean({ description: 'Do not ask first' }),
    };

    async run(): Promise<{ id: string; revoked: true }> {
        const { args, flags } = await this.parse(SecretRevoke);
        const api = await this.api();
        const id =
            args.secret ??
            (await this.choose(
                'Which secret?',
                (
                    await this.call(
                        api.GET('/secrets', {
                            params: {
                                query: { status: 'active', per_page: 50 },
                            },
                        }),
                    )
                ).data.map((secret) => ({
                    value: secret.id,
                    label: secret.title,
                    hint: describeStatus(secret),
                })),
                'secret argument',
            ));
        await this.confirm(
            'Revoke this secret? Its link stops working.',
            flags.force,
        );
        await this.call(
            api.DELETE('/secrets/{secret}', {
                params: { path: { secret: id } },
            }),
        );
        this.log('Secret revoked.');
        return { id, revoked: true };
    }
}
