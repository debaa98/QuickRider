import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Six pooled connections per server, a few servers per file: stays under Postgres' default 100.
    maxWorkers: 4,
    // Every integration file makes its own database and Redis prefix, so files run in parallel.
    testTimeout: 20_000,
    hookTimeout: 30_000,
    include: ['tests/**/*.test.ts'],
  },
});
