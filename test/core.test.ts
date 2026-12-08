import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { describeError } from '../src/core/command.js';
import { targetPath } from '../src/core/download.js';
import { formatBytes, parseBytes } from '../src/core/format.js';
import { collectFiles, partCount } from '../src/core/upload.js';
import { tempDir } from './helpers.js';

describe('sizes', () => {
    it('formats like the web app', () => {
        expect(formatBytes(0)).toBe('0 B');
        expect(formatBytes(12_000_000)).toBe('12 MB');
        expect(formatBytes(1_536_000)).toBe('1.54 MB');
    });

    it('reads sizes', () => {
        expect(parseBytes('2GB')).toBe(2_000_000_000);
        expect(parseBytes('500 mb')).toBe(500_000_000);
        expect(parseBytes('1024')).toBe(1024);
        expect(() => parseBytes('lots')).toThrow('not a size');
    });
});

describe('targetPath', () => {
    it('keeps folders under the output folder', () => {
        expect(
            targetPath('/out', {
                folder: 'photos/day1',
                original_name: 'a.jpg',
            }),
        ).toBe('/out/photos/day1/a.jpg');
    });

    it('refuses paths that leave the output folder', () => {
        expect(() =>
            targetPath('/out', { folder: '../etc', original_name: 'passwd' }),
        ).toThrow('outside');
        expect(() =>
            targetPath('/out', { folder: null, original_name: '/etc/passwd' }),
        ).toThrow('outside');
    });
});

describe('collectFiles', () => {
    it('keeps the folder name and nesting, as the web page does', async () => {
        const dir = await tempDir();
        await mkdir(join(dir, 'photos', 'day1'), { recursive: true });
        await writeFile(join(dir, 'photos', 'a.txt'), 'a');
        await writeFile(join(dir, 'photos', 'day1', 'b.txt'), 'bb');
        await writeFile(join(dir, 'single.txt'), 'ccc');

        const files = await collectFiles([
            join(dir, 'single.txt'),
            join(dir, 'photos'),
        ]);
        expect(
            files.map(({ name, size, folder }) => ({ name, size, folder })),
        ).toEqual([
            { name: 'single.txt', size: 3, folder: null },
            { name: 'a.txt', size: 1, folder: 'photos' },
            { name: 'b.txt', size: 2, folder: 'photos/day1' },
        ]);
    });

    it('counts one part for an empty file', () => {
        expect(partCount(0, 5)).toBe(1);
        expect(partCount(11, 5)).toBe(3);
    });
});

describe('describeError', () => {
    it('lists every validation error', () => {
        const message = describeError(422, {
            message: 'The title is too long. (and 1 more error)',
            errors: {
                title: ['The title is too long.'],
                files: ['Add a file.'],
            },
        });
        expect(message).toBe('The title is too long.\n  Add a file.');
    });

    it('explains a read-only token', () => {
        expect(
            describeError(403, { message: 'Invalid ability provided.' }),
        ).toContain('Full access');
    });
});
