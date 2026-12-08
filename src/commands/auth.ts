import { Args, Flags } from '@oclif/core';
import {
    type Account,
    accountKey,
    DEFAULT_URL,
    normalizeUrl,
    readConfig,
    writeConfig,
} from '../core/config.js';
import { apiClient, describeError, FilemaxCommand } from '../core/command.js';

type User = {
    id: number | string;
    name: string;
    email: string;
    organization: Account['organization'];
    abilities: string[];
    token_expires_at: string | null;
};

export class Login extends FilemaxCommand {
    static override description =
        'Sign in with an API token from Settings › API tokens';
    static override examples = [
        '<%= config.bin %> login',
        'echo $TOKEN | <%= config.bin %> login --url https://filemax.test',
    ];

    static override flags = {
        token: Flags.string({
            description:
                'The token. Leave it out to paste it, or pipe it on stdin.',
        }),
        url: Flags.string({
            description: 'The Filemax server',
            default: process.env.FILEMAX_URL ?? DEFAULT_URL,
        }),
    };

    async run(): Promise<Omit<User, 'id'>> {
        const { flags } = await this.parse(Login);
        const url = normalizeUrl(flags.url);
        const token =
            flags.token ??
            (process.stdin.isTTY
                ? await this.ask(
                      `Paste a token from ${url}/account/settings/tokens`,
                      '--token',
                      { secret: true },
                  )
                : await readStdin());
        if (!token) this.error('Missing --token.', { exit: 2 });

        const { data, error, response } = await apiClient(url, token).GET(
            '/user',
        );
        if (!response.ok || !data)
            this.error(describeError(response.status, error), { exit: 1 });
        const user = data.data as unknown as User;

        const account: Account = {
            url,
            token,
            email: user.email,
            organization: user.organization,
        };
        const config = await readConfig();
        config.accounts = [
            ...config.accounts.filter(
                (existing) => accountKey(existing) !== accountKey(account),
            ),
            account,
        ];
        config.current = accountKey(account);
        await writeConfig(config);

        this.log(
            `Signed in as ${user.email} in ${user.organization.name}${user.abilities.includes('write') ? '' : ' (read only)'}.`,
        );
        const { id: _id, ...rest } = user;
        return rest;
    }
}

export class Logout extends FilemaxCommand {
    static override description =
        'Forget the token of the current organization (it stays valid until you revoke it on the web)';

    static override flags = {
        all: Flags.boolean({ description: 'Forget every stored token' }),
    };

    async run(): Promise<{ removed: number }> {
        const { flags } = await this.parse(Logout);
        const config = await readConfig();
        const before = config.accounts.length;
        config.accounts = flags.all
            ? []
            : config.accounts.filter(
                  (account) => accountKey(account) !== config.current,
              );
        config.current = config.accounts[0]
            ? accountKey(config.accounts[0])
            : undefined;
        await writeConfig(config);

        const removed = before - config.accounts.length;
        this.log(
            removed === 0
                ? 'You were not signed in.'
                : `Signed out${config.accounts[0] ? `. Now using ${config.accounts[0].organization.name}` : ''}.`,
        );
        return { removed };
    }
}

export class Whoami extends FilemaxCommand {
    static override description =
        'Show who the token acts as, in which organization';

    async run(): Promise<User> {
        await this.parse(Whoami);
        const { data } = await this.call((await this.api()).GET('/user'));
        const user = data as unknown as User;
        this.log(`${user.name} <${user.email}>`);
        this.log(
            `Organization: ${user.organization.name}${user.organization.personal ? ' (personal)' : ''}`,
        );
        this.log(
            `Access: ${user.abilities.includes('write') ? 'full' : 'read only'}`,
        );
        this.log(`Token expires: ${user.token_expires_at ?? 'never'}`);
        return user;
    }
}

export class OrgList extends FilemaxCommand {
    static override description = 'List the organizations you signed in to';

    async run(): Promise<
        Array<{
            id: string;
            name: string;
            url: string;
            email: string;
            current: boolean;
        }>
    > {
        await this.parse(OrgList);
        const config = await readConfig();
        const organizations = config.accounts.map((account) => ({
            id: account.organization.id,
            name: account.organization.name,
            url: account.url,
            email: account.email,
            current: accountKey(account) === config.current,
        }));
        if (organizations.length === 0)
            this.log(
                'No organizations yet. Run `filemax login` with a token from each organization.',
            );
        for (const organization of organizations) {
            this.log(
                `${organization.current ? '*' : ' '} ${organization.name}  ${organization.email}  ${organization.url}`,
            );
        }
        return organizations;
    }
}

export class OrgSwitch extends FilemaxCommand {
    static override description =
        'Use the token of another organization you signed in to';
    static override args = {
        organization: Args.string({ description: 'Organization name or ID' }),
    };
    static override flags = {
        url: Flags.string({
            description: 'Only organizations on this server',
        }),
    };

    async run(): Promise<{ id: string; name: string; url: string }> {
        const { args, flags } = await this.parse(OrgSwitch);
        const config = await readConfig();
        const candidates = config.accounts.filter(
            (candidate) =>
                (!flags.url || candidate.url === normalizeUrl(flags.url)) &&
                (!args.organization ||
                    [
                        candidate.organization.id,
                        candidate.organization.name.toLowerCase(),
                    ].includes(args.organization.toLowerCase())),
        );
        if (args.organization && candidates.length > 1)
            this.error(
                `${candidates.length} organizations match "${args.organization}", on ${candidates.map((candidate) => candidate.url).join(', ')}. Add --url, or pass the organization ID.`,
                { exit: 2 },
            );
        const account = args.organization
            ? candidates[0]
            : await this.choose(
                  'Which organization?',
                  candidates.map((candidate) => ({
                      value: candidate,
                      label: candidate.organization.name,
                      hint: `${candidate.email} · ${candidate.url}`,
                  })),
                  'organization argument',
              );
        if (!account)
            this.error(
                `No signed-in organization matches "${args.organization}". Run \`filemax org:list\`.`,
                { exit: 1 },
            );

        config.current = accountKey(account);
        await writeConfig(config);
        this.log(`Now using ${account.organization.name} on ${account.url}.`);
        return {
            id: account.organization.id,
            name: account.organization.name,
            url: account.url,
        };
    }
}

async function readStdin(): Promise<string> {
    let input = '';
    for await (const chunk of process.stdin) input += chunk;
    return input.trim();
}
