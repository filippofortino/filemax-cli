const RETRYABLE = new Set([429, 503]);

/** Storage can fail a part now and then; a part PUT is safe to repeat. */
export const RETRYABLE_UPLOAD = new Set([429, 500, 502, 503, 504]);

const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => setTimeout(resolve, ms));

/** fetch that waits out a 429 (for Retry-After seconds) or a 503, up to three times. */
export async function fetchWithRetry(
    input: Request,
    retryOn = RETRYABLE,
    attempts = 3,
): Promise<Response> {
    for (let attempt = 0; ; attempt++) {
        const response = await fetch(input.clone());

        if (!retryOn.has(response.status) || attempt >= attempts) {
            return response;
        }

        const retryAfter = Number(response.headers.get('Retry-After'));
        await response.body?.cancel();
        await sleep(
            Number.isFinite(retryAfter) && retryAfter > 0
                ? retryAfter * 1000
                : 2 ** attempt * 1000,
        );
    }
}
