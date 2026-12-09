import * as prompts from '@clack/prompts';
import { Command, Flags } from '@oclif/core';
import createClient, { type Client } from 'openapi-fetch';
import type { paths } from '../api/schema.js';
import {
    assertSecureUrl,
    type Account,
    currentAccount,
    DEFAULT_URL,
    normalizeUrl,
    readConfig,
} from './config.js';
import { fetchWithRetry } from './http.js';

export type Api = Client<paths>;

type ApiResult<T> = { data?: T; error?: unknown; response: Response };

type Choice<T> = { value: T; label: string; hint?: string };

/**
 * Every command prints JSON instead of text, and never prompts, with `--json`, `-n`, in CI or when
 * stdin is not a terminal. A command returns what `--json` prints.
 */
export abstract class FilemaxCommand extends Command {
    static override enableJsonFlag = true;

    static override baseFlags = {
        'no-interaction': Flags.boolean({
            char: 'n',
            description: 'Never prompt; print JSON.',
            helpGroup: 'GLOBAL',
        }),
    };

    private cachedAccount?: Account;

    get interactive(): boolean {
        return (
            !super.jsonEnabled() &&
            !this.argv.includes('-n') &&
            !this.argv.includes('--no-interaction') &&
            process.stdin.isTTY === true &&
            !process.env.CI
        );
    }

    override jsonEnabled(): boolean {
        return !this.interactive;
    }

    /** The token to use: FILEMAX_TOKEN wins over the signed-in account and is never stored. */
    async account(): Promise<Account> {
        if (this.cachedAccount) return this.cachedAccount;
        const token = process.env.FILEMAX_TOKEN;
        if (token) {
            return (this.cachedAccount = {
                url: normalizeUrl(process.env.FILEMAX_URL ?? DEFAULT_URL),
                token,
                email: '',
                organization: { id: '', name: '', personal: false },
            });
        }
        const account = currentAccount(await readConfig());
        if (!account) {
            this.error(
                'You are not signed in. Run `filemax login` first, or set FILEMAX_TOKEN.',
                { exit: 2 },
            );
        }
        return (this.cachedAccount = account);
    }

    async api(): Promise<Api> {
        const { url, token } = await this.account();
        return apiClient(url, token);
    }

    /** The response body of a successful call, or a readable error built from the API's message. */
    async call<T>(request: Promise<ApiResult<T>>): Promise<T> {
        const { data, error, response } = await request;
        if (response.ok) return data as T;
        this.error(describeError(response.status, error), { exit: 1 });
    }

    /** Headers for a storage URL: the token goes only to the API's own host, never to object storage. */
    async storageHeaders(
        url: string,
        headers: Record<string, string> = {},
    ): Promise<Record<string, string>> {
        const account = await this.account();
        return new URL(url).origin === new URL(account.url).origin
            ? { ...headers, Authorization: `Bearer ${account.token}` }
            : headers;
    }

    /**
     * Whether to walk through every setting: `--interactive` was passed (which needs a terminal),
     * or the command was typed bare in a terminal.
     */
    wizard(asked: boolean): boolean {
        if (asked && !this.interactive)
            this.error(
                '--interactive needs a terminal. Pass the settings as flags instead.',
                { exit: 2 },
            );
        return asked || (this.interactive && this.argv.length === 0);
    }

    /** Asks when interactive; otherwise stops and says which argument or flag is missing. */
    async choose<T>(
        message: string,
        choices: Choice<T>[],
        missing: string,
        initialValue?: T,
    ): Promise<T> {
        if (!this.interactive) this.error(`Missing ${missing}.`, { exit: 2 });
        if (choices.length === 0)
            this.error(`Nothing to choose from: ${message.toLowerCase()}`, {
                exit: 1,
            });
        return this.answer<T>(
            await prompts.select<T>({
                message,
                options: choices as prompts.Option<T>[],
                initialValue,
            }),
        );
    }

    async ask(
        message: string,
        missing: string,
        options: {
            placeholder?: string;
            initialValue?: string;
            secret?: boolean;
        } = {},
    ): Promise<string> {
        if (!this.interactive) this.error(`Missing ${missing}.`, { exit: 2 });
        const validate = (value: string | undefined): string | undefined =>
            value?.trim() ? undefined : 'Required';
        return this.answer<string>(
            options.secret
                ? await prompts.password({ message, validate })
                : await prompts.text({
                      message,
                      placeholder: options.placeholder,
                      initialValue: options.initialValue,
                      validate,
                  }),
        ).trim();
    }

    /** Asks for text that may be left empty, which answers undefined. Only call it when interactive. */
    async askOptional(
        message: string,
        options: {
            placeholder?: string;
            initialValue?: string;
            validate?: (value: string) => string | undefined;
        } = {},
    ): Promise<string | undefined> {
        const { validate, ...rest } = options;
        const value = this.answer<string | undefined>(
            await prompts.text({
                message,
                ...rest,
                validate: (input) =>
                    input?.trim() && validate
                        ? validate(input.trim())
                        : undefined,
            }),
        );
        return value?.trim() || undefined;
    }

    /** A yes or no question. Only call it when interactive. */
    async askYesNo(message: string, initialValue: boolean): Promise<boolean> {
        return this.answer<boolean>(
            await prompts.confirm({ message, initialValue }),
        );
    }

    /** Asks before something that can't be undone; `--force` (or no terminal) skips the question. */
    async confirm(message: string, force: boolean): Promise<void> {
        if (force) return;
        if (!this.interactive)
            this.error('Pass --force to confirm.', { exit: 2 });
        if (
            !this.answer(
                await prompts.confirm({ message, initialValue: false }),
            )
        )
            this.exit(1);
    }

    answer<T>(value: T | symbol): T {
        if (prompts.isCancel(value)) {
            prompts.cancel('Cancelled.');
            this.exit(1);
        }
        return value as T;
    }
}

/** A client for the API; without a token, for the calls that sign in. */
export function apiClient(url: string, token?: string): Api {
    assertSecureUrl(url);
    return createClient<paths>({
        baseUrl: `${normalizeUrl(url)}/api/v1`,
        headers: {
            ...(token && { Authorization: `Bearer ${token}` }),
            Accept: 'application/json',
        },
        fetch: (request) => fetchWithRetry(request),
    });
}

export function describeError(status: number, error: unknown): string {
    const body = (error ?? {}) as {
        message?: string;
        errors?: Record<string, string[]>;
    };
    if (status === 401)
        return 'Filemax rejected the token: it may have expired or been revoked. Run `filemax login` again.';
    if (
        status === 403 &&
        (!body.message?.trim() || /ability/i.test(body.message))
    )
        return 'This token cannot do that. Making changes needs a token with Full access.';
    if (status === 404)
        return "Not found. Filemax hides what is outside the token's organization, so check you are in the right one (`filemax whoami`).";
    const fields = Object.values(body.errors ?? {}).flat();
    const message = body.message ?? `Filemax answered ${status}.`;
    return fields.length > 0
        ? [
              message.split(' (and')[0],
              ...fields.slice(1).map((line) => `  ${line}`),
          ].join('\n')
        : message;
}

/** Everything piped in, as it came. */
export async function readStdin(): Promise<string> {
    // Decode once at the end, so a character split across chunks survives.
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString('utf8');
}
