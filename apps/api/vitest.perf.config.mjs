import { defineConfig } from 'vitest/config';

// I4 slice 8: NFR-02 performance harness (5,000 units in under 10 minutes). Run by test:perf, never by the gates.
export default defineConfig({
  test: {
    include: ['test/**/*.perf.test.ts'],
    environment: 'node',
    testTimeout: 1_800_000,
    hookTimeout: 900_000,
    pool: 'forks',
    fileParallelism: false,
  },
});
