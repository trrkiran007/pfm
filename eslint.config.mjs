// ESLint flat config. Layer/context boundaries are enforced twice: here (fast, per-file
// import bans) and in .dependency-cruiser.cjs (resolved dependency graph). See CLAUDE.md §4.
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const FRAMEWORK_AND_IO = [
  '@nestjs/*',
  'drizzle-orm',
  'drizzle-orm/*',
  'pg',
  'ioredis',
  'bullmq',
  'zod',
  'pino',
  'pino-*',
  '@opentelemetry/*',
  '@sentry/*',
  'uuid',
  'next',
  'next/*',
  'react',
  'react-dom',
];

const NODE_BUILTINS = [
  'node:*',
  'fs',
  'fs/*',
  'path',
  'crypto',
  'http',
  'https',
  'net',
  'child_process',
  'os',
  'process',
];

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/.next/**',
      '**/.next-e2e/**',
      'apps/web/var/**',
      '**/coverage/**',
      '**/node_modules/**',
      '**/src/generated/**',
      '**/next-env.d.ts',
      '.turbo/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': 'error',
    },
  },
  // Domain layer: pure TypeScript, deterministic (ADR-0001).
  {
    files: ['packages/domain/**/*.ts'],
    ignores: ['packages/domain/**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [...FRAMEWORK_AND_IO, ...NODE_BUILTINS],
              message: 'Domain must not import frameworks, I/O or Node built-ins (CLAUDE.md §4).',
            },
            {
              group: [
                '@propsquare/platform',
                '@propsquare/contracts',
                '@propsquare/application-*',
                '@propsquare/infrastructure-*',
              ],
              message: 'Domain may import only its own context and @propsquare/shared-kernel.',
            },
          ],
        },
      ],
      'no-restricted-globals': [
        'error',
        { name: 'process', message: 'No process/env access in domain.' },
        { name: 'fetch', message: 'No I/O in domain.' },
        { name: 'setTimeout', message: 'No timers in domain; inject a Clock.' },
      ],
      'no-restricted-properties': [
        'error',
        { object: 'Date', property: 'now', message: 'Inject a Clock (CLAUDE.md §4).' },
        { object: 'Math', property: 'random', message: 'Inject a seed/random source (CLAUDE.md §4).' },
        { object: 'crypto', property: 'randomUUID', message: 'Inject an IdGenerator (CLAUDE.md §4).' },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "NewExpression[callee.name='Date'][arguments.length=0]",
          message: 'new Date() without argument reads the clock; inject a Clock.',
        },
      ],
    },
  },
  // Application layer: use cases and ports, no frameworks or adapters.
  {
    files: ['packages/application/**/*.ts'],
    ignores: ['packages/application/**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [...FRAMEWORK_AND_IO],
              message: 'Application must not import frameworks or adapters (CLAUDE.md §4).',
            },
            {
              group: ['@propsquare/platform', '@propsquare/infrastructure-*'],
              message: 'Application depends on ports, never on infrastructure.',
            },
          ],
        },
      ],
    },
  },
  // Infrastructure: no NestJS, no apps.
  {
    files: ['packages/infrastructure/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        { patterns: [{ group: ['@nestjs/*'], message: 'NestJS is confined to apps/api and apps/worker.' }] },
      ],
    },
  },
  // Presentation: domain only through the application package (OQ-61).
  {
    files: ['apps/api/src/**/*.ts', 'apps/worker/src/**/*.ts'],
    ignores: ['apps/*/src/main.ts', 'apps/*/src/composition/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@propsquare/domain-*'],
              message: 'Presentation imports through @propsquare/application-<ctx>, never the domain (CLAUDE.md §4).',
            },
          ],
        },
      ],
    },
  },
  // Clients: only contracts, ui and config (API-04).
  {
    files: ['apps/web/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                '@propsquare/shared-kernel',
                '@propsquare/domain-*',
                '@propsquare/application-*',
                '@propsquare/infrastructure-*',
                '@propsquare/platform',
              ],
              message: 'Clients use only @propsquare/contracts and @propsquare/ui (API-04).',
            },
          ],
        },
      ],
    },
  },
  // Logging goes through pino; tests and CLI scripts may print.
  {
    files: ['**/*.test.ts', '**/test/**/*.ts', '**/scripts/**/*.ts'],
    rules: { 'no-console': 'off' },
  },
);
