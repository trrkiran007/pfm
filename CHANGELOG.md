# Changelog

All notable changes, with requirement IDs. Iterations are tagged `v0.1.0-i<n>`.

## v0.1.0-i1 — I1 Tenancy, Identity & Access, Audit (2026-11-22)

### Added
- Tenancy context (ORG-01..08, ADM-05): tenant provisioning with first-admin invitation, profile and
  signed logo upload (ORG-02, API-07), properties created from copied templates (ORG-03), module
  flags with 403 `MODULE_DISABLED` guard (ORG-04), terminology (ORG-05, flag `org.terminology`), plan
  limits and usage with 422 `PLAN_LIMIT_REACHED` (ORG-06), archive (ORG-07, flag
  `org.property_archive`), property switcher (ORG-08), platform console and feature flags (ADM-05).
- Identity context (IAM-01..09, BR-ACC-03): OTP and password sign-in with verified identifiers,
  Argon2id + lockout (NFR-07), password reset, staff and consumer invitations (IAM-03, IAM-04
  partial — import and self-registration move to I2, OQ-23), RBAC in application use cases with
  404 for out-of-scope records (IAM-05, BR-ACC-01), context switching (IAM-06), Ed25519 access tokens
  with rotating refresh and reuse-family revocation, sessions and devices (IAM-07, API-02), TOTP 2FA
  (IAM-08, flag `iam.mfa`), staff deactivation revoking sessions at once (IAM-09).
- Audit module (ADM-01, ADM-02, OQ-16): append-only monthly-partitioned `audit_log`, crypto-shredded
  PII side-car, search with role scoping, audited CSV export.
- Access policy in the shared kernel (section 4 matrix, ADR-0012); application kernel ports.
- API v1: 42 paths generated from one route table; `fields`/`include` (API-08); auth rate limits.
- Web: sign-in (password and code), invitation acceptance, context switcher, properties, staff,
  organisation, audit and platform screens (strings externalised, 360 px responsive).
- Demo seed (`pnpm db:seed`): Demo Estates, Green Meadows, Meadows Club, one user per role.

### Changed (I0 carry-over hardening)
- H-1 `ps_system` narrowed to outbox tables; H-2 UUID v7 enforced on path ids; H-3 dead-letter
  table and alert hook; H-4 webhooks outside `/api` and exempt from the client-version check;
  H-5 Redis readiness grace at startup.
- Single `@opentelemetry/api` version across the workspace (prevented duplicate drizzle instances).

### Security fixes from the I1 architecture review
- B1: listing users requires `staff:read` (and `member:read` for consumers) without self-scoped
  qualifiers; consumers and front desk can no longer list people's contact details.
- M1: property scope and qualifiers derived only from grants that carry the permission, per property
  (audit search, user and invitation lists); multi-property audit search keeps its cursor.
- M2: platform feature-flag defaults written in platform scope; unknown tenant → 404.
- M3: `ps_readonly` has no access to identity tables (migration 0007).
- M4: `NODE_ENV` is required — development secret fallbacks never apply by default; seed refuses
  non-local databases.
- M5/M6: lockout counters row-locked; wrong TOTP counts as a failed attempt; auto-selected login
  context respects `mfaRequiredForStaff`.
- M7: invitation accept/revoke use optimistic versions (no grants from a revoked invitation).
- M8: invite/revoke/deactivate out-of-scope paths are audited 404s.
- M9: invitee PII encrypted under an identifier-derived subject; all tenant contact fields are PII;
  KEK rotation by re-wrapping allowed (migration 0008); unreadable keys read as `[erased]`.
- M10: web Content-Security-Policy and security headers; refresh serialised across tabs (Web Locks).
- M11: new boundary rules (controllers ↛ infrastructure, adapters ↛ other contexts' application,
  contracts are a leaf); idempotent `inviteFirstTenantAdmin` published in identity `public.ts`.
- Front desk may invite consumers in its own properties (IAM-04, section 4 `member:create`).

### Tests
- 561 unit tests (domain coverage: shared-kernel 93.7%, tenancy 99.2%, identity 100% lines) and 651
  Testcontainers integration tests, incl. the access-control matrix for every role, NFR-08
  cross-tenant isolation over every tenant table, refresh-reuse races, OTP/lockout limits,
  crypto-shredding, contract route parity and the E2E-09 generated-client precursor.

### Docs
- ADR-0012 (platform scope, access policy), ADR-0013 (authentication), ADR-0014 (audit
  crypto-shredding) with addenda; `docs/iterations/I1.md`; OQ-23 to OQ-29.

## v0.1.0-i0 — I0 Foundation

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
