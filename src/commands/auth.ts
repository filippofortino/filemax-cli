import { Args, Flags } from '@oclif/core';
import type { paths } from '../api/schema.js';
import { openBrowser, startBrowserSignIn } from '../core/browser-login.js';
import {
    apiClient,
    describeError,
    FilemaxCommand,
    readStdin,
} from '../core/command.js';
import {
    type Account,
    accountKey,
    assertSecureUrl,
    currentAccount,
    DEFAULT_URL,
    normalizeUrl,
    readConfig,
    writeConfig,
} from '../core/config.js';

type User =
    paths['/user']['get']['responses'][200]['content']['application/json']['data'];

type SignedIn = {
    name: string;
    email: string;
    organizations: Array<
        Account['organization'] & {
            abilities: string[];
            token_expires_at: string | null;
        }
    >;
};

export class Login extends FilemaxCommand {
    static override description =
        'Sign in: in your browser from a terminal, or with an API token from Settings › API tokens';
    static override examples = [
        '<%= config.bin %> login',
        'echo $TOKEN | <%= config.bin %> login --url https://filemax.test',
    ];

    static override flags = {
        token: Flags.string({
            description: 'Sign in with this token. Or pipe it on stdin.',
            exclusive: ['browser'],
        }),
        browser: Flags.boolean({
            description:
                'Sign in in your browser, for one or more organizations (the default in a terminal)',
        }),
        url: Flags.string({
            description: 'The Filemax server',
            default: process.env.FILEMAX_URL ?? DEFAULT_URL,
        }),
    };

    async run(): Promise<SignedIn> {
        const { flags } = await this.parse(Login);
        const url = normalizeUrl(flags.url);
        assertSecureUrl(url);
        // A terminal with nobody to approve (-n, --json, CI) must not sit waiting for a browser.
        if (
            !flags.browser &&
            !flags.token &&
            !this.interactive &&
            process.stdin.isTTY
        )
            this.error('Missing --token. Pipe a token in, or pass --browser.', {
                exit: 2,
            });
        const signedIn =
            flags.browser || (!flags.token && process.stdin.isTTY)
                ? await this.signInWithBrowser(url)
                : await this.signInWithToken(
                      url,
                      flags.token ?? (await readStdin()).trim(),
                  );

        for (const organization of signedIn.organizations) {
            this.log(
                `Signed in as ${signedIn.email} in ${organization.name}${organization.abilities.includes('write') ? '' : ' (read only)'}.`,
            );
        }
        if (signedIn.organizations.length > 1) {
            const current = currentAccount(await readConfig());
            this.log(
                `Using ${current?.organization.name}: switch with \`filemax org:switch\`.`,
            );
        }
        return signedIn;
    }

    private async signInWithToken(
        url: string,
        token: string,
    ): Promise<SignedIn> {
        if (!token) this.error('Missing --token.', { exit: 2 });
        const { data, error, response } = await apiClient(url, token).GET(
            '/user',
        );
        if (!response.ok || !data)
            this.error(describeError(response.status, error), { exit: 1 });
        const { name, email, organization, abilities, token_expires_at } =
            data.data;

        await remember([{ url, token, email, organization }]);
        return {
            name,
            email,
            organizations: [{ ...organization, abilities, token_expires_at }],
        };
    }

    private async signInWithBrowser(url: string): Promise<SignedIn> {
        const { link, verifier, code } = await startBrowserSignIn(url);
        // On stderr, so it shows with --json too.
        console.error(
            `Opening your browser to sign in. If it doesn't open, visit:\n${link}`,
        );
        openBrowser(link);

        let received: string;
        try {
            received = await code;
        } catch (error) {
            this.error((error as Error).message, { exit: 1 });
        }
        const { data } = await this.call(
            apiClient(url).POST('/cli/token', {
                body: { code: received, code_verifier: verifier },
            }),
        );
        const { user, tokens } = data;
        if (tokens.length === 0)
            this.error(
                'You no longer belong to the organizations you chose. Run `filemax login` again.',
                { exit: 1 },
            );

        await remember(
            tokens.map(({ token, organization }) => ({
                url,
                token,
                email: user.email,
                organization,
            })),
        );
        return {
            name: user.name,
            email: user.email,
            organizations: tokens.map(
                ({ organization, abilities, expires_at }) => ({
                    ...organization,
                    abilities,
                    token_expires_at: expires_at,
                }),
            ),
        };
    }
}

/** Stores the accounts, replacing older tokens for the same organizations, and uses a shared one before Personal. */
async function remember(accounts: Account[]): Promise<void> {
    const keys = new Set(accounts.map(accountKey));
    const config = await readConfig();
    config.accounts = [
        ...config.accounts.filter(
            (existing) => !keys.has(accountKey(existing)),
        ),
        ...accounts,
    ];
    config.current = accountKey(
        accounts.find((account) => !account.organization.personal) ??
            accounts[0]!,
    );
    await writeConfig(config);
}

export class Logout extends FilemaxCommand {
    static override description =
        'Revoke and forget the token of the current organization';

    static override flags = {
        all: Flags.boolean({ description: 'Revoke and forget every token' }),
    };

    async run(): Promise<{ removed: number; not_revoked: string[] }> {
        const { flags } = await this.parse(Logout);
        const config = await readConfig();
        const leaving = config.accounts.filter(
            (account) => flags.all || accountKey(account) === config.current,
        );

        const notRevoked: string[] = [];
        for (const account of leaving) {
            // 401: the token already stopped working, which is the point.
            const status = await apiClient(account.url, account.token)
                .DELETE('/user/token')
                .then(({ response }) => response.status)
                .catch(() => 0);
            if (status !== 204 && status !== 401) {
                notRevoked.push(account.organization.name);
                console.error(
                    `Could not revoke the token for ${account.organization.name}. Revoke it at ${account.url}/account/settings/tokens.`,
                );
            }
        }

        // Re-read: another filemax may have saved an account, or a new token for one, while the revokes ran.
        const entry = (account: Account) =>
            `${accountKey(account)} ${account.token}`;
        const revoked = new Set(leaving.map(entry));
        const latest = await readConfig();
        config.accounts = latest.accounts.filter(
            (account) => !revoked.has(entry(account)),
        );
        config.current = config.accounts.some(
            (account) => accountKey(account) === latest.current,
        )
            ? latest.current
            : config.accounts[0] && accountKey(config.accounts[0]);
        await writeConfig(config);

        const now = currentAccount(config);
        this.log(
            leaving.length === 0
                ? 'You were not signed in.'
                : `Signed out${now ? `. Now using ${now.organization.name}` : ''}.`,
        );
        return { removed: leaving.length, not_revoked: notRevoked };
    }
}

export class Whoami extends FilemaxCommand {
    static override description =
        'Show who the token acts as, in which organization';

    async run(): Promise<User> {
        await this.parse(Whoami);
        const { data } = await this.call((await this.api()).GET('/user'));
        const user = data;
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
