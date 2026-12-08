import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const DEFAULT_URL = 'https://filemax.dev';

export type Account = {
    url: string;
    token: string;
    email: string;
    organization: { id: string; name: string; personal: boolean };
};

export type Config = { current?: string; accounts: Account[] };

/** One token per organization, so an account is keyed by server and organization. */
export const accountKey = (
    account: Pick<Account, 'url' | 'organization'>,
): string => `${account.url}#${account.organization.id}`;

export const configPath = (): string =>
    join(
        process.env.FILEMAX_CONFIG_DIR ?? join(homedir(), '.config', 'filemax'),
        'config.json',
    );

export async function readConfig(): Promise<Config> {
    try {
        const config = JSON.parse(
            await readFile(configPath(), 'utf8'),
        ) as Partial<Config>;
        return { current: config.current, accounts: config.accounts ?? [] };
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return { accounts: [] };
        }
        throw error;
    }
}

export async function writeConfig(config: Config): Promise<void> {
    const path = configPath();
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // Tokens live here: readable by the owner only.
    await writeFile(path, `${JSON.stringify(config, null, 2)}\n`, {
        mode: 0o600,
    });
    await chmod(path, 0o600);
}

export const currentAccount = (config: Config): Account | undefined =>
    config.accounts.find((account) => accountKey(account) === config.current);

export const normalizeUrl = (url: string): string =>
    url.trim().replace(/\/+$/, '');
