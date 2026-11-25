import { defineConfig } from 'vitest/config';

// I4 slice 8: the E2E journeys (BRD section 10). Separate from test:int, so gate 14 keeps its scope; run by test:e2e.
export default defineConfig({
  test: {
    include: ['test/**/*.e2e.test.ts'],
    environment: 'node',
    testTimeout: 900_000,
    hookTimeout: 900_000,
    pool: 'forks',
    fileParallelism: false,
  },
});
