// Shared Vitest preset for unit tests (fast, no containers).
import { defineConfig } from 'vitest/config';

/** @param {{ coverageThreshold?: number, testTimeout?: number }} [opts] */
export function unitConfig(opts = {}) {
  const threshold = opts.coverageThreshold ?? 0;
  return defineConfig({
    test: {
      include: ['src/**/*.test.ts'],
      exclude: ['**/dist/**', '**/*.int.test.ts'],
      environment: 'node',
      // Packages without unit tests yet (apps) must not fail the run; domain packages enforce coverage instead.
      passWithNoTests: true,
      // A package with exhaustive property tests may raise the per-test budget (CI runners with coverage are slower).
      ...(opts.testTimeout ? { testTimeout: opts.testTimeout } : {}),
      coverage: {
        provider: 'v8',
        include: ['src/**/*.ts'],
        exclude: ['src/**/*.test.ts', 'src/**/index.ts', 'src/generated/**'],
        thresholds: {
          lines: threshold,
          functions: threshold,
          statements: threshold,
          branches: Math.max(0, threshold - 10),
        },
      },
    },
  });
}
