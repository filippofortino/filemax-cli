import { defineConfig } from 'vite-plus';

export default defineConfig({
    // Same style as the filemax app.
    fmt: {
        printWidth: 80,
        tabWidth: 4,
        useTabs: false,
        semi: true,
        singleQuote: true,
        overrides: [{ files: ['**/*.yml'], options: { tabWidth: 2 } }],
    },
    test: { include: ['test/**/*.test.ts'], testTimeout: 20_000 },
});
