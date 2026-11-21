# Changelog

All notable changes, with requirement IDs. Iterations are tagged `v0.1.0-i<n>`.

## [Unreleased] — I0 Foundation

### Added
- Monorepo: pnpm workspaces + Turborepo; packages `@propsquare/config`, `@propsquare/shared-kernel`,
  `@propsquare/contracts`, `@propsquare/platform`; apps `api`, `worker`, `web` (ADR-0001, ADR-0003, OQ-22).
- Architecture boundaries enforced by dependency-cruiser and ESLint import rules, including
  unresolvable-import detection (ADR-0001, CLAUDE.md §4–5).
- Domain shared kernel: integer-paise `Money` with half-up rounding and lossless allocation
  (BR-MNY-01, BR-MNY-02 primitive, BR-BIL-07 primitive), `Result`, `DomainError`, UUID-branded ids,
  `Clock`/`IdGenerator` ports, declarative state machines (409 `INVALID_STATE`), local dates in the
  property timezone (BR-MNY-06), financial year April–March default (BR-MNY-05).
- PostgreSQL 16 platform migration `0001_platform`: `btree_gist`, fail-closed RLS context functions,
  default privileges for `ps_app`/`ps_system`/`ps_readonly` (ADR-0004); local role bootstrap.
- Migration runner with checksum ledger and advisory lock (NFR-18).
- Transaction-local tenant context (`withTenantTransaction`) and `ps_system` transactions (ADR-0004).
- Transactional outbox writer, `FOR UPDATE SKIP LOCKED` relay, BullMQ publisher with
  `jobId = event id`, event envelope contract, per-context outbox/inbox/idempotency DDL template
  (ADR-0006, OQ-12).
- API: `/api/v1` URI versioning, `GET /health`, `GET /health/ready`, error envelope filter, request
  ids, `X-Client-Version` minimum check → 426 `CLIENT_UPDATE_REQUIRED` (API-01, API-05, section 11).
- OpenAPI 3.1 generated from Zod, committed, with generated types and typed client (API-03, NFR-17).
- Worker: outbox relay loop and domain-event dispatcher skeleton.
- Web: Next.js + Tailwind PWA shell calling the API only through the generated client (API-01).
- Observability: pino with PII redaction, OpenTelemetry and Sentry (strict scrubbing) when configured
  (NFR-13, OQ-17).
- Local stack: Docker Compose with PostgreSQL 16, Redis 7, SeaweedFS S3 gateway (NFR-19).
- CI workflow: build, lint, typecheck, boundaries, format, unit, OpenAPI drift, oasdiff, integration.

### Tests
- 85 unit tests (shared-kernel 53 with 100% line coverage, api 24, worker 5, contracts 3) and 54
  Testcontainers integration tests (platform 52: migrations, `btree_gist` exclusion BR-BKG-01, RLS
  isolation NFR-08 incl. context-leak and concurrency checks, outbox commit/rollback, SKIP LOCKED
  relay, BullMQ jobId dedupe; api 2: readiness against real PostgreSQL/Redis).

### Docs
- CLAUDE.md, ADR-0000…0011 (with addenda to 0008, 0009, 0011), OPEN_QUESTIONS with owner rulings
  R-A…R-O and launch gates LG-01…LG-04, iteration plan `docs/iterations/I0.md`.
