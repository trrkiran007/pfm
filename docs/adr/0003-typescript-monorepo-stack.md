# ADR-0003: TypeScript monorepo stack

- Status: Accepted
- Date: 2026-11-21

## Context

Section 10 recommends TypeScript end to end so one language serves API, web, mobile and desktop,
with shared types and a generated API client (API-03). Assumption A-10 accepts that stack. This ADR
fixes the concrete choices left open by the BRD.

## Decision

| Concern | Choice |
|---|---|
| Language | TypeScript (strict), Node.js LTS |
| Repository | Monorepo: pnpm workspaces + Turborepo |
| API | NestJS, REST under `/api/v1` |
| Contracts | Zod schemas in code → generated OpenAPI document → generated typed client, all in `packages/contracts` |
| Worker | BullMQ on Redis; headless Chromium for HTML-to-PDF |
| Web | Next.js + React + Tailwind, installable PWA |
| Mobile / desktop | Expo (R1), Tauri (R2) |
| Data access | Drizzle ORM + hand-written SQL migrations (ADR-0004) |
| Unit/integration tests | Vitest, Testcontainers (real PostgreSQL and Redis), Supertest |
| E2E / load / contract | Playwright, k6, oasdiff |
| Boundaries | dependency-cruiser + ESLint boundary rules |
| Logging / telemetry | pino, OpenTelemetry, Sentry |

Layout follows BRD section 13, adjusted: `packages/domain/<context>` per bounded context, plus
`packages/application/<context>` and `packages/infrastructure/<context>` so the worker and the API
share use cases. `packages/contracts`, `packages/ui`, `packages/config`, `infra/`, `docs/` as in
the BRD.

Rules that follow:

- NestJS is confined to `apps/api` and `apps/worker`. Application and domain packages are plain
  classes and functions, wired by providers in the composition root.
- The OpenAPI document is generated from code, committed, and diffed with oasdiff in CI: no
  breaking change without a version bump.
- Clients (`apps/web`, later mobile and desktop) depend only on `packages/contracts`, `packages/ui`
  and `packages/config`. They never import domain or application packages (API-04).
- The same Zod definitions are the single source for REST now and the GraphQL schema in R1.
- Next.js server rendering is used for delivery only; every data access, including the public
  receipt page, goes through the documented API (API-01).
- The exact Zod-to-OpenAPI library and the domain date-time library are chosen in I0 and recorded
  as an addendum ADR.

## Consequences

- Positive: one toolchain; shared types end to end; contract drift caught in CI; generated client
  proves the API is usable without a browser (E2E-09).
- Negative: NestJS decorators tempt business logic into controllers and providers; boundary rules
  must block it. Turborepo caching needs care with generated artefacts.
- Negative: headless Chromium makes worker images large and memory-hungry; the worker scales
  separately from the API.

## Alternatives considered

- Prisma: rejected (ADR-0004).
- OpenAPI written by hand, or generated from NestJS decorators: rejected; two sources of truth for
  validation and documentation.
- Separate repositories per app: rejected; breaks shared contracts and atomic changes.
- Express/Fastify without a framework: rejected; BRD default is NestJS and its module system maps
  to contexts.

## Related requirements

Section 10 recommended stack; API-01, API-03, API-04, API-08, API-09; NFR-17, NFR-18, NFR-19;
A-10; E2E-09; section 12 test layers.
