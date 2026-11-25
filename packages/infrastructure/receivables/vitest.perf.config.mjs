import { defineConfig } from 'vitest/config';

// NFR-02 harness (I4 slice 5): not a gate. Run with `pnpm test:perf`.
export default defineConfig({
  test: {
    include: ['perf/**/*.perf.test.ts'],
    environment: 'node',
    testTimeout: 60 * 60 * 1000,
    hookTimeout: 240_000,
    pool: 'forks',
    fileParallelism: false,
  },
});
