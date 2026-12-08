// The same scheme as Filemax's web app (resources/scripts/lib/secret.ts): the key never leaves this machine.
// Filemax stores the ciphertext and a hash of a verifier derived from the key, so it can count views.
const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const encoder = new TextEncoder();

const base64url = (bytes: Uint8Array): string =>
    Buffer.from(bytes).toString('base64url');

/** 20 Crockford base32 characters: 100 random bits, short enough to read out over the phone. */
export const createKey = (): string =>
    Array.from(
        crypto.getRandomValues(new Uint8Array(20)),
        (byte) => alphabet[byte & 31],
    ).join('');

export const formatKey = (key: string): string =>
    key.match(/.{1,4}/g)?.join('-') ?? key;

/** Derives the AES-GCM key and the server-side verifier from the same key, independently. */
export async function secretKeys(key: string) {
    const material = await crypto.subtle.importKey(
        'raw',
        encoder.encode(key),
        'HKDF',
        false,
        ['deriveKey', 'deriveBits'],
    );
    const hkdf = (info: string): HkdfParams => ({
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(),
        info: encoder.encode(info),
    });
    const [encryptionKey, verifierBits] = await Promise.all([
        crypto.subtle.deriveKey(
            hkdf('filemax-secret-encryption'),
            material,
            { name: 'AES-GCM', length: 256 },
            false,
            ['encrypt', 'decrypt'],
        ),
        crypto.subtle.deriveBits(
            hkdf('filemax-secret-verifier'),
            material,
            256,
        ),
    ]);
    return {
        verifier: base64url(new Uint8Array(verifierBits)),
        async decrypt(payload: string): Promise<string> {
            const bytes = Buffer.from(payload, 'base64');
            const padded = new Uint8Array(
                await crypto.subtle.decrypt(
                    { name: 'AES-GCM', iv: bytes.subarray(0, 12) },
                    encryptionKey,
                    bytes.subarray(12),
                ),
            );
            return new TextDecoder().decode(
                padded.subarray(0, padded.lastIndexOf(0x80)),
            );
        },
        async encrypt(text: string): Promise<string> {
            // Pad to 256-byte blocks (0x80 then zeros) so the ciphertext doesn't reveal the exact length.
            const bytes = encoder.encode(text);
            const padded = new Uint8Array(
                Math.ceil((bytes.length + 1) / 256) * 256,
            );
            padded.set(bytes);
            padded[bytes.length] = 0x80;
            const iv = crypto.getRandomValues(new Uint8Array(12));
            const ciphertext = new Uint8Array(
                await crypto.subtle.encrypt(
                    { name: 'AES-GCM', iv },
                    encryptionKey,
                    padded,
                ),
            );
            return Buffer.concat([iv, ciphertext]).toString('base64');
        },
    };
}

export async function encryptSecret(
    text: string,
): Promise<{ key: string; payload: string; verifier: string }> {
    const key = createKey();
    const keys = await secretKeys(key);
    return { key, payload: await keys.encrypt(text), verifier: keys.verifier };
}
