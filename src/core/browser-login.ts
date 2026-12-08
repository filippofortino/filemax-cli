import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname } from 'node:os';

const page = (message: string): string =>
    `<!doctype html><meta charset="utf-8"><title>Filemax CLI</title><body style="font:16px system-ui;margin:4rem auto;max-width:32rem"><p>${message}</p>`;

/**
 * The CLI half of a browser sign-in (OAuth-style PKCE): Filemax hands a one-time code back to 127.0.0.1,
 * and only this process knows the verifier that turns it into tokens.
 */
export async function startBrowserSignIn(
    url: string,
    timeoutMs = 10 * 60_000,
): Promise<{ link: string; verifier: string; code: Promise<string> }> {
    const verifier = randomBytes(32).toString('base64url');
    const state = randomBytes(16).toString('base64url');
    let settle!: { resolve(code: string): void; reject(error: Error): void };
    const code = new Promise<string>((resolve, reject) => {
        settle = { resolve, reject };
    });

    const server = createServer((request, response) => {
        const callback = new URL(request.url ?? '/', 'http://127.0.0.1');
        // Anything else on this port, or a stale tab from an earlier try, is not ours to answer.
        if (
            callback.pathname !== '/callback' ||
            callback.searchParams.get('state') !== state
        ) {
            response.writeHead(404).end();
            return;
        }
        const received = callback.searchParams.get('code');
        response
            .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
            .end(
                page(
                    received
                        ? 'You are signed in. Close this tab and go back to the terminal.'
                        : 'Sign-in cancelled. You can close this tab.',
                ),
            );
        if (received) settle.resolve(received);
        else settle.reject(new Error('Sign-in was cancelled in the browser.'));
    });
    await new Promise<void>((resolve, reject) =>
        server.once('error', reject).listen(0, '127.0.0.1', resolve),
    );
    const timer = setTimeout(
        () =>
            settle.reject(
                new Error(
                    'Gave up waiting for the browser. Run `filemax login` again.',
                ),
            ),
        timeoutMs,
    );
    code.finally(() => {
        clearTimeout(timer);
        server.close();
    }).catch(() => {});

    const link = `${url}/cli/authorize?${new URLSearchParams({
        challenge: createHash('sha256').update(verifier).digest('base64url'),
        port: String((server.address() as AddressInfo).port),
        state,
        name: `Filemax CLI on ${hostname()}`.slice(0, 100),
    })}`;
    return { link, verifier, code };
}

/** Opens a link in the default browser. BROWSER names another command, or none. */
export function openBrowser(link: string): void {
    const command =
        process.env.BROWSER ??
        { darwin: 'open', win32: 'explorer' }[process.platform as string] ??
        'xdg-open';
    if (command === 'none') return;
    spawn(command, [link], { stdio: 'ignore', detached: true })
        .on('error', () => {})
        .unref();
}
