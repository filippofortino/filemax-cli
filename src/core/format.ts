const UNITS = ['B', 'KB', 'MB', 'GB', 'TB'];

/** Decimal units with up to two decimals, as the web app shows them. */
export function formatBytes(bytes: number): string {
    const unit =
        bytes > 0
            ? Math.min(
                  Math.floor(Math.log(bytes) / Math.log(1000)),
                  UNITS.length - 1,
              )
            : 0;
    return `${new Intl.NumberFormat('en-GB', { maximumFractionDigits: 2 }).format(bytes / 1000 ** unit)} ${UNITS[unit]}`;
}

/** Reads sizes like 500MB, 2 GB or 1000000 (bytes). */
export function parseBytes(input: string): number {
    const match = /^\s*(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb)?\s*$/i.exec(input);
    if (!match) {
        throw new Error(
            `"${input}" is not a size. Use a number of bytes or a size like 500MB or 2GB.`,
        );
    }
    const unit = UNITS.indexOf((match[2] ?? 'B').toUpperCase());
    return Math.round(Number(match[1]) * 1000 ** unit);
}

export function formatDate(iso: string | null | undefined): string {
    if (!iso) return '-';
    return new Date(iso).toLocaleString(undefined, {
        dateStyle: 'medium',
        timeStyle: 'short',
    });
}

/** Plain aligned columns: no borders, so the output stays easy to grep. */
export function table(headers: string[], rows: string[][]): string {
    const widths = headers.map((header, column) =>
        Math.max(
            header.length,
            ...rows.map((row) => (row[column] ?? '').length),
        ),
    );
    const line = (cells: string[]): string =>
        cells
            .map((cell, column) => cell.padEnd(widths[column] ?? 0))
            .join('  ')
            .trimEnd();
    return [line(headers), ...rows.map(line)].join('\n');
}
