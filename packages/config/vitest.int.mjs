// Shared Vitest preset for integration tests (Testcontainers: real PostgreSQL and Redis).
import { defineConfig } from 'vitest/config';

export function intConfig() {
  return defineConfig({
    test: {
      include: ['test/**/*.int.test.ts'],
      environment: 'node',
      testTimeout: 120_000,
      hookTimeout: 180_000,
      pool: 'forks',
      fileParallelism: false,
    },
  });
}
