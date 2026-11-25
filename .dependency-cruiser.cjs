/**
 * Architecture boundary rules (CLAUDE.md §4–5, ADR-0001, ADR-0002, ADR-0005).
 * Paths are resolved real paths, so workspace imports are checked by where the code lives.
 * A violation fails `pnpm arch:check` and CI. Exceptions require an ADR.
 */
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-circular',
      severity: 'error',
      from: {},
      to: { circular: true },
    },
    {
      name: 'not-to-unresolvable',
      comment: 'Every import must resolve (catches imports of packages not declared in package.json).',
      severity: 'error',
      from: {},
      to: { couldNotResolve: true },
    },
    {
      name: 'domain-no-npm-or-builtins',
      comment: 'Domain is pure TypeScript: no npm packages and no Node built-ins.',
      severity: 'error',
      from: { path: '^packages/domain/[^/]+/src/', pathNot: '\\.test\\.ts$' },
      to: {
        dependencyTypes: [
          'npm',
          'npm-dev',
          'npm-optional',
          'npm-peer',
          'npm-no-pkg',
          'npm-unknown',
          'core',
          'unknown',
          'undetermined',
        ],
      },
    },
    {
      name: 'domain-only-own-context-or-shared-kernel',
      comment: 'A context domain may import only itself and the shared kernel.',
      severity: 'error',
      from: { path: '^packages/domain/([^/]+)/src/', pathNot: '\\.test\\.ts$' },
      to: { path: '^packages/', pathNot: ['^packages/domain/$1/', '^packages/domain/shared-kernel/'] },
    },
    {
      name: 'outer-layers-only-own-domain',
      comment: 'Application and infrastructure of a context use only their own domain and the shared kernel.',
      severity: 'error',
      from: { path: '^packages/(application|infrastructure)/([^/]+)/' },
      to: { path: '^packages/domain/', pathNot: ['^packages/domain/$2/', '^packages/domain/shared-kernel/'] },
    },
    {
      name: 'presentation-no-direct-persistence',
      comment:
        'Controllers/processors never touch the database directly; only composition roots (main.ts, src/composition) wire adapters.',
      severity: 'error',
      from: { path: '^apps/(api|worker)/src/', pathNot: '^apps/(api|worker)/src/(main\\.ts|composition/)' },
      to: { path: '(node_modules/.*/(drizzle-orm|pg|ioredis)/|^packages/infrastructure/(?!platform/))' },
    },
    {
      name: 'controllers-no-infrastructure',
      comment: 'API controllers call application services only; never DB/transaction helpers (I1 review M11).',
      severity: 'error',
      from: { path: '^apps/api/src/modules/' },
      to: { path: '^packages/infrastructure/' },
    },
    {
      name: 'presentation-no-domain',
      comment:
        'Presentation reaches domain types and helpers through the application package (CLAUDE.md §4, OQ-61). Type-only imports count. apps/*/scripts and apps/*/test are not presentation: the seed and the tests may use domain packages.',
      severity: 'error',
      from: { path: '^apps/(api|worker)/src/', pathNot: '^apps/(api|worker)/src/(main\\.ts|composition/)' },
      to: { path: '^packages/domain/(?!shared-kernel/)' },
    },
    {
      name: 'infrastructure-only-own-application',
      comment: 'A context adapter implements its own application ports (plus kernel/audit ports).',
      severity: 'error',
      from: { path: '^packages/infrastructure/([^/]+)/' },
      to: {
        path: '^packages/application/',
        pathNot: ['^packages/application/$1/', '^packages/application/kernel/', '^packages/application/audit/'],
      },
    },
    {
      name: 'contracts-are-leaf',
      comment: 'The API contract never depends on domain, application or infrastructure code.',
      severity: 'error',
      from: { path: '^packages/contracts/' },
      to: { path: '^packages/(domain|application|infrastructure)/' },
    },
    {
      name: 'application-no-infrastructure-or-apps',
      severity: 'error',
      from: { path: '^packages/application/' },
      to: { path: '^(packages/infrastructure/|apps/)' },
    },
    {
      name: 'application-no-frameworks',
      severity: 'error',
      from: { path: '^packages/application/', pathNot: '\\.test\\.ts$' },
      to: {
        dependencyTypes: ['npm', 'npm-dev', 'npm-optional', 'npm-peer'],
        path: '(@nestjs|drizzle-orm|/pg/|ioredis|bullmq|zod|pino|@opentelemetry|@sentry)',
      },
    },
    {
      name: 'application-cross-context-only-via-public',
      comment: 'Other contexts are reachable only through their src/public.ts (ADR-0005).',
      severity: 'error',
      from: { path: '^packages/application/([^/]+)/' },
      to: {
        path: '^packages/application/[^/]+/',
        pathNot: [
          '^packages/application/$1/',
          '^packages/application/kernel/', // shared ports/types (ADR-0012)
          '^packages/application/[^/]+/(src|dist)/public\\.(ts|js|d\\.ts)$',
        ],
      },
    },
    {
      name: 'infrastructure-no-apps-or-nest',
      severity: 'error',
      from: { path: '^packages/infrastructure/' },
      to: { path: '(^apps/|@nestjs)' },
    },
    {
      name: 'infrastructure-no-other-context-infrastructure',
      comment: 'A context adapter must not reach into another context schema/adapters. platform is shared.',
      severity: 'error',
      from: { path: '^packages/infrastructure/([^/]+)/' },
      to: {
        path: '^packages/infrastructure/',
        pathNot: [
          '^packages/infrastructure/$1/',
          '^packages/infrastructure/platform/',
          '^packages/infrastructure/audit/', // shared audit module (ADR-0002, ADR-0014)
        ],
      },
    },
    {
      name: 'packages-never-import-apps',
      severity: 'error',
      from: { path: '^packages/' },
      to: { path: '^apps/' },
    },
    {
      name: 'apps-do-not-import-each-other',
      severity: 'error',
      from: { path: '^apps/([^/]+)/' },
      to: { path: '^apps/', pathNot: '^apps/$1/' },
    },
    {
      name: 'clients-only-contracts-ui-config',
      comment: 'API-04: no business logic in clients.',
      severity: 'error',
      from: { path: '^apps/(web|mobile|desktop)/' },
      to: { path: '^packages/(domain|application|infrastructure)/' },
    },
    {
      name: 'receivables-system-entry-allowlist',
      comment:
        'I4 S6 m7 (CLAUDE.md sections 4 and 5, R3 widened to an allowlist): the actor-less system entry point of the receivables context is imported by the worker composition root and the worker tests only. Presentation code, the HTTP API and every other app may not import it, so the run jobs take built services and never the classes.',
      severity: 'error',
      from: { path: '^apps/', pathNot: '^apps/worker/(src/composition/|test/)' },
      to: { path: 'receivables/(src|dist)/system-entry\\.(ts|js|d\\.ts)$' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: '(/dist/|/\\.next/|/\\.next-e2e/|/apps/web/var/|/coverage/|/src/generated/|next-env\\.d\\.ts)' },
    tsPreCompilationDeps: true,
    combinedDependencies: true,
    preserveSymlinks: false,
    tsConfig: { fileName: 'tsconfig.depcruise.json' },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['types', 'import', 'require', 'node', 'default'],
      extensions: ['.ts', '.tsx', '.js', '.d.ts'],
      mainFields: ['types', 'main'],
    },
  },
};
