import { Args, Flags } from '@oclif/core';
import type { components, paths } from '../api/schema.js';
import { FilemaxCommand } from '../core/command.js';
import { formatDate } from '../core/format.js';
import { describeLimits, restrictionFlags } from './drop.js';

type DropLink = components['schemas']['DropLink'];
type DropLinkRequest = NonNullable<
    paths['/drop-link']['post']['requestBody']
>['content']['application/json'];

const settingFlags = {
    title: Flags.string({ description: 'Shown at the top of the page' }),
    instructions: Flags.string({
        description: 'Shown to people who open the link',
    }),
    'keep-days': Flags.option({
        options: ['7', '14', '30'] as const,
        description: 'Days each upload is kept',
    })(),
    'email-code': Flags.boolean({
        allowNo: true,
        description: 'Senders confirm their email with a code first',
    }),
    'daily-limit': Flags.integer({
        min: 5,
        max: 100,
        description: 'Uploads the link accepts a day',
    }),
    'sender-daily-limit': Flags.integer({
        min: 1,
        max: 20,
        description: 'Uploads one sender can make a day',
    }),
    'notify-each-upload': Flags.boolean({
        allowNo: true,
        description: 'Email you for every upload, not a daily summary',
    }),
    ...restrictionFlags,
};

type SettingFlags = { [K in keyof typeof settingFlags]?: unknown } & Record<
    string,
    unknown
>;

abstract class DropLinkCommand extends FilemaxCommand {
    async link(): Promise<DropLink> {
        const { data, error, response } = await (
            await this.api()
        ).GET('/drop-link');
        if (response.status === 404)
            this.error(
                'You have no Drop link in this organization. Turn one on with `filemax drop-link:create`.',
                { exit: 1 },
            );
        return (await this.call(Promise.resolve({ data, error, response })))
            .data;
    }

    print(link: DropLink): void {
        this.log(link.url ?? '(no link)');
        this.log(
            `Status:   ${link.paused_at ? `paused since ${formatDate(link.paused_at)}` : 'accepting files'}`,
        );
        this.log(`Title:    ${link.title}`);
        this.log(
            `Uploads:  ${link.today} of ${link.daily_limit} today, ${link.last_7_days.count} in the last 7 days${link.last_7_days.count ? ` (${link.last_7_days.size})` : ''}`,
        );
        this.log(
            `Senders:  ${link.require_email_code ? 'confirm their email with a code' : 'no email code'}, ${link.sender_daily_limit} uploads a day each`,
        );
        this.log(`Kept:     ${link.keep_days} days`);
        this.log(`Limits:   ${describeLimits(link)}`);
        if (link.blocked.length > 0)
            this.log(
                `Blocked:  ${link.blocked.map((sender) => sender.email).join(', ')}`,
            );
    }

    /** The request body: what the flags set, the rest from `base`. */
    body(base: DropLinkRequest, flags: SettingFlags): DropLinkRequest {
        const pick = <T>(value: unknown, fallback: T): T =>
            value === undefined ? fallback : (value as T);
        return {
            ...base,
            title: pick(flags.title, base.title),
            instructions: pick(flags.instructions, base.instructions),
            keep_days:
                flags['keep-days'] === undefined
                    ? base.keep_days
                    : (Number(flags['keep-days']) as 7 | 14 | 30),
            require_email_code: pick(
                flags['email-code'],
                base.require_email_code,
            ),
            daily_limit: pick(flags['daily-limit'], base.daily_limit),
            sender_daily_limit: pick(
                flags['sender-daily-limit'],
                base.sender_daily_limit,
            ),
            notify_each_upload: pick(
                flags['notify-each-upload'],
                base.notify_each_upload,
            ),
            max_file_size: pick(flags['max-file-size'], base.max_file_size),
            max_submission_size: pick(
                flags['max-upload-size'],
                base.max_submission_size,
            ),
            file_types: pick(flags['file-type'], base.file_types),
            extensions:
                flags.extension === undefined
                    ? base.extensions
                    : (flags.extension as string[]).map((extension) =>
                          extension.replace(/^\./, '').toLowerCase(),
                      ),
        };
    }
}

export class DropLinkShow extends DropLinkCommand {
    static override description =
        'Show your personal Drop link and its settings';

    async run(): Promise<DropLink> {
        await this.parse(DropLinkShow);
        const link = await this.link();
        this.print(link);
        return link;
    }
}

export class DropLinkCreate extends DropLinkCommand {
    static override description =
        'Turn on your personal Drop link, an always-open upload page at drop.filemax.dev/<handle>';
    static override args = {
        handle: Args.string({
            description: 'Your handle: lowercase letters, numbers and dashes',
        }),
    };
    static override flags = settingFlags;

    async run(): Promise<DropLink> {
        const { args, flags } = await this.parse(DropLinkCreate);
        const api = await this.api();
        const handle =
            args.handle ??
            (await this.ask('Pick a handle', 'handle argument', {
                placeholder: 'your-name',
            }));

        const { data: check } = await this.call(
            api.GET('/drop-link/handle', { params: { query: { handle } } }),
        );
        if (!['available', 'current'].includes(check.status)) {
            this.error(
                [
                    check.message,
                    ...(check.suggestions.length
                        ? [`Free: ${check.suggestions.join(', ')}`]
                        : []),
                ].join('\n'),
                { exit: 1 },
            );
        }

        // The spec types /user loosely (organization as a string), so read it as the API sends it.
        const user = (await this.call(api.GET('/user'))).data as unknown as {
            name: string;
            organization: { id: string };
        };
        const firstName = String(user.name).trim().split(' ')[0];
        // The web form's defaults.
        const defaults: DropLinkRequest = {
            handle,
            organization_id: user.organization.id,
            title: `Send files to ${firstName}`,
            instructions: null,
            keep_days: 14,
            max_file_size: 2_000_000_000,
            max_submission_size: 10_000_000_000,
            file_types: null,
            extensions: null,
            require_email_code: true,
            daily_limit: 20,
            sender_daily_limit: 3,
            notify_each_upload: false,
        };
        const { data: link } = await this.call(
            api.POST('/drop-link', { body: this.body(defaults, flags) }),
        );
        this.log('Your Drop link is on:');
        this.print(link);
        return link;
    }
}

export class DropLinkUpdate extends DropLinkCommand {
    static override description =
        'Change your Drop link; settings you leave out stay as they are';
    static override flags = {
        handle: Flags.string({ description: 'A new handle' }),
        'clear-limits': Flags.boolean({
            description:
                'Remove the size, file type and extension limits (other limit flags then set new ones)',
        }),
        ...settingFlags,
    };

    async run(): Promise<DropLink> {
        const { flags } = await this.parse(DropLinkUpdate);
        const current = await this.link();
        const base: DropLinkRequest = {
            handle: flags.handle ?? current.handle ?? '',
            organization_id: current.organization.id,
            title: current.title,
            instructions: current.instructions,
            keep_days: current.keep_days as 7 | 14 | 30,
            max_file_size: current.max_file_size,
            max_submission_size: current.max_submission_size,
            file_types: current.file_types as DropLinkRequest['file_types'],
            extensions: current.extensions,
            require_email_code: current.require_email_code,
            daily_limit: current.daily_limit ?? 20,
            sender_daily_limit: current.sender_daily_limit ?? 3,
            notify_each_upload: current.notify_each_upload,
            ...(flags['clear-limits'] && {
                max_file_size: null,
                max_submission_size: null,
                file_types: null,
                extensions: null,
            }),
        };
        const { data: link } = await this.call(
            (await this.api()).PUT('/drop-link', {
                body: this.body(base, flags),
            }),
        );
        this.log('Drop link updated.');
        this.print(link);
        return link;
    }
}

export class DropLinkPause extends DropLinkCommand {
    static override description =
        'Pause your Drop link; uploads already started can finish';

    async run(): Promise<DropLink> {
        await this.parse(DropLinkPause);
        const { data } = await this.call(
            (await this.api()).POST('/drop-link/pause'),
        );
        this.log('Drop link paused.');
        return data;
    }
}

export class DropLinkResume extends DropLinkCommand {
    static override description =
        'Start accepting files on your Drop link again';

    async run(): Promise<DropLink> {
        await this.parse(DropLinkResume);
        const { data } = await this.call(
            (await this.api()).DELETE('/drop-link/pause'),
        );
        this.log('Drop link accepts files again.');
        return data;
    }
}

export class DropLinkDelete extends DropLinkCommand {
    static override description =
        'Turn off your Drop link; files you received stay, and the handle stays yours for 90 days';
    static override flags = {
        force: Flags.boolean({ description: 'Do not ask first' }),
    };

    async run(): Promise<{ deleted: true }> {
        const { flags } = await this.parse(DropLinkDelete);
        await this.confirm('Turn off your Drop link?', flags.force);
        await this.call((await this.api()).DELETE('/drop-link'));
        this.log('Drop link turned off.');
        return { deleted: true };
    }
}

export class DropLinkUnblock extends DropLinkCommand {
    static override description =
        'Let a blocked sender use your Drop link again';
    static override args = {
        sender: Args.string({
            description:
                'Email address or blocked-sender ID (leave out to pick one)',
        }),
    };

    async run(): Promise<{ id: string; email: string }> {
        const { args } = await this.parse(DropLinkUnblock);
        const { blocked } = await this.link();
        const sender = args.sender
            ? blocked.find((candidate) =>
                  [candidate.id, candidate.email.toLowerCase()].includes(
                      args.sender!.toLowerCase(),
                  ),
              )
            : await this.choose(
                  'Unblock whom?',
                  blocked.map((candidate) => ({
                      value: candidate,
                      label: candidate.email,
                  })),
                  'sender argument',
              );
        if (!sender) this.error(`${args.sender} is not blocked.`, { exit: 1 });
        await this.call(
            (await this.api()).DELETE('/drop-link/blocked/{blockedSender}', {
                params: { path: { blockedSender: sender.id } },
            }),
        );
        this.log(`Unblocked ${sender.email}.`);
        return { id: sender.id, email: sender.email };
    }
}
