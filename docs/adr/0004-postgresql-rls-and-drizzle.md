# ADR-0004: PostgreSQL 16 with row-level security, Drizzle and hand-written migrations

- Status: Accepted
- Date: 2026-11-21

## Context

Tenant isolation must be enforced in the database in addition to application checks (section 5,
NFR-08), and a cross-tenant access in any test is a release blocker. The design relies on
PostgreSQL features an ORM migration generator cannot express well: RLS policies, exclusion
constraints, partial unique indexes, partitioning and row locks. Connections go through PgBouncer
in transaction mode.

## Decision

Data access

- Drizzle ORM for typed queries. Drizzle table definitions live in
  `packages/infrastructure/<context>` and describe only that context's schema.
- Schema changes are hand-written SQL files in `infra/db/migrations/`, one ordered stream, one
  context schema per file, forward-only, backward compatible with the previous release
  (expand, migrate, contract). `drizzle-kit generate` may draft; the committed SQL is authoritative;
  `drizzle-kit check` runs in CI; `drizzle-kit push` is never used.
- IDs are UUID v7 generated in the application. Money columns are `bigint`. Common columns as in
  BRD section 8, with `version` for optimistic locking.

Row-level security

- Every tenant-owned table has `ENABLE` and `FORCE ROW LEVEL SECURITY`.
- Tenant policy: `tenant_id` equals `current_setting('app.tenant_id', true)` cast to uuid. A
  missing or empty setting yields no rows: fail closed.
- Property policy: when `app.property_id` is set, `property_id` must equal it. Tenant-wide
  operations (tenant admin portfolio views, property switcher) leave it unset and rely on the
  tenant policy plus application authorisation.
- Each unit of work opens a transaction and sets context with transaction-local
  `set_config(..., true)` (the parameterised form of `SET LOCAL`) before any other statement.
  No query runs outside such a transaction. This is safe under PgBouncer transaction pooling.
- Global identity tables (`user`, `session`, `device`, OTP) are not tenant tables; they are
  reachable only through the identity context and never listable by tenant-scoped callers.

Roles

- `ps_migrator`: owns all objects; used only by the migration job.
- `ps_app`: API and worker runtime; not an owner; no bypass; DML on context schemas only.
- `ps_system`: used only by cross-tenant scheduler jobs and the outbox relay. Bypass is granted
  either by the `BYPASSRLS` attribute or, where the managed service cannot grant it, by explicit
  permissive policies for this role. Every code path using it takes an explicit tenant id, and each
  has an isolation test. It enumerates and fans out; per-tenant work runs as `ps_app`.
- `ps_readonly`: reporting, on the replica.

Unauthenticated entry points (payment webhook, public receipt verification) resolve their tenant
through a narrow, single-purpose lookup and then continue under normal tenant context.

## Consequences

- Positive: a missed `WHERE tenant_id` cannot leak data; isolation is testable at the SQL level;
  constraints carry the BRD's "enforced in the database" rules.
- Negative: every query pays for a transaction and two `set_config` calls; acceptable against
  NFR-01. Prepared-statement behaviour under PgBouncer transaction mode must be configured in I0.
- Negative: property-level RLS is conditional, so property scoping for tenant-wide roles is
  enforced by application authorisation and tests, not by the database alone.
- Negative: hand-written migrations need review discipline; drift is caught by `drizzle-kit check`.
- Risk: managed PostgreSQL may not allow `BYPASSRLS` or the needed extensions; covered by the
  pre-I0 gate (ADR-0009).

## Alternatives considered

- Prisma: rejected; weaker support for RLS session context, exclusion constraints and raw-SQL-first
  migrations; heavier runtime.
- Schema or database per tenant: rejected; operational cost at 200+ properties, cross-tenant jobs
  and migrations become fleet operations.
- Application-only tenant filtering: rejected; violates section 5 and NFR-08.
- Session-level `SET`: rejected; leaks context across pooled connections.

## Related requirements

Section 5 "Isolation"; section 8 common columns; NFR-05, NFR-08, NFR-18; BR-ACC-01, BR-ACC-04,
BR-BKG-01, BR-PRK-01, BR-MNY-01; BRD working rule 4; risk R-07.
