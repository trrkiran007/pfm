# CLAUDE.md — PropSquare engineering guardrails

PropSquare is a multi-tenant property and facility management SaaS (India launch): amenities and
bookings, recurring maintenance fees, online and offline payments, gapless receipts, communications.
One tenant (developer or management company) runs many properties from one account.

## 0. Where the truth lives

| Document | Purpose |
|---|---|
| `docs/brd/PropSquare-BRD-v0.0.2.extracted.txt` | Single source of truth for requirements. Read-only. |
| `docs/adr/` | Architecture decisions (index in `docs/adr/README.md`). Binding. |
| `docs/OPEN_QUESTIONS.md` | Gaps, conflicts, owner rulings, pre-I0 infra gate. |
| `docs/iterations/I<n>.md` | Plan for each iteration, written before any code of that iteration. |
| `CHANGELOG.md` | Updated with requirement IDs; iterations tagged `v0.1.0-i<n>`. |
| `docs/research/**` | Studies, reviews and draft artifacts (VX-xx, SV-xx, schema deltas, stories). Non-binding input only. |

Precedence: BRD section 7 (business rules) > owner rulings recorded in ADRs/OPEN_QUESTIONS > rest of
BRD > this file's conventions. If two binding sources conflict, STOP that work item, record it in
`docs/OPEN_QUESTIONS.md`, and continue with unrelated work. Never choose silently.

**Research is never a source of truth.** Anything under `docs/research/**` ranks below every source
above and below the code as it stands. Before a research artifact feeds an iteration plan, ADR or
migration:

1. Re-verify every file:line reference, schema assumption, event name and recommended rule against the
   current code.
2. Apply the study's own correction notices first (each study's `artifacts/README.md`).
3. Record each deviation found, and how it was resolved, in that iteration's `docs/iterations/I<n>.md`.

Never copy a research recommendation into code unverified.

## 1. Non-negotiables

1. **BRD-driven.** Build in iteration order I0–I8; do not start an iteration until the previous one
   meets its exit criteria. Implement only requirements tagged for the current release (MVP). R1–R3
   requirements shape schemas and APIs but are not built. Anything not in the BRD is out of scope:
   record it and move on.
2. **Requirement IDs everywhere.** Commits, PR descriptions, test names and changelog lines cite
   the ID (`BKG-05`, `BR-MNY-05`).
3. **Tenant isolation is a release blocker.** RLS on every tenant table plus application checks. A
   cross-tenant read or write in any test fails the build (NFR-08). Other tenants' records return 404.
4. **Boundaries are enforced, not advisory.** Clean Architecture layers and bounded-context
   boundaries are checked in CI by dependency-cruiser and ESLint boundary rules. Never weaken a rule
   to make code compile; fix the dependency direction.
5. **Money is integer paise (`bigint`).** No floating-point arithmetic on money anywhere (BR-MNY-01).
6. **Ledger-first, append-only finance.** Posted invoices, payments, receipts and ledger entries are
   never edited or deleted; corrections are reversals/cancellations (BR-MNY-03). Stored balance must
   equal the ledger recomputation (BR-MNY-04).
7. **Gapless numbering by row lock.** Invoice and receipt numbers come from a locked `number_series`
   row inside the posting transaction (BR-MNY-05). Never a database sequence, never assigned outside
   that transaction.
8. **Sequential numbers are never identifiers.** Human-visible invoice/receipt numbers are NEVER
   path segments, lookup keys in bodies, storage keys or public tokens. Every route uses the UUID v7
   `id`, guarded by RLS. The only exception is a `number` query filter on the authenticated staff
   list endpoints `GET /invoices` and `GET /receipts` (never `/me/*`, never public). Public receipt
   verification uses a separate random token and returns only number, date, amount, property name
   and a validity status (ADR-0008 and its addendum).
9. **Payment truth comes only from the gateway.** Success is set only by a signature-verified
   webhook or server-to-server verification (BR-PAY-01, PAY-03), idempotent on gateway payment id
   (BR-PAY-02). No card data on our servers (BR-PAY-09). Gateway credentials are encrypted per
   collecting entity and never returned by any API.
10. **No double bookings, proven in the database.** Exclusive amenities use a `btree_gist` exclusion
    constraint; shared amenities use a per-amenity lock plus sum check (BR-BKG-01, BR-BKG-02).
11. **No dual writes.** Every cross-context side effect leaves through the transactional outbox in
    the same transaction as the state change. Consumers are idempotent.
12. **Configuration is data.** "Configurable" means a stored setting with the BRD default, never a
    hard-coded constant, never a code branch per organisation type.
13. **API first, logic on the server.** The web app uses only the public documented API (API-01).
    Pricing, tax, allocation and booking rules exist only on the server (API-04).
14. **Tests first, no real secrets or PII.** Write tests from acceptance criteria before
    implementation. Never put real provider credentials or real personal data in code, tests, seeds,
    fixtures, logs or docs.

## 2. Repo layout

Scripts, packages and tools named here are created in I0; until then they are the intended names.

```
apps/
  api/        NestJS REST API (/api/v1). Presentation + composition root only.
  worker/     BullMQ processors, outbox relay, scheduler. Presentation + composition root only.
  web/        Next.js + Tailwind PWA (staff console and consumer). Uses packages/contracts client only.
  mobile/     Expo (R1). Not built in MVP.
  desktop/    Tauri (R2). Not built in MVP.
packages/
  domain/<context>/           Pure TypeScript domain layer. Zero I/O. One workspace package per context.
  domain/shared-kernel/       Money, Id, Clock/IdGenerator interfaces, Result, DomainError, date types.
  application/<context>/      Use cases, ports, published interface (src/public.ts).
  infrastructure/<context>/   Drizzle schema + repositories, provider adapters, outbox/inbox tables.
  infrastructure/platform/    DB transaction + RLS context, outbox relay, logger, telemetry, crypto.
  contracts/                  Zod schemas, generated OpenAPI document, generated client, event schemas.
  ui/                         Design system components.
  config/                     ESLint, tsconfig, Vitest presets, dependency-cruiser rules.
infra/
  db/migrations/              Hand-written, forward-only SQL. One ordered stream; one context schema per file.
  terraform/  helm/  docker/  ci/
docs/
  brd/  adr/  iterations/  runbooks/  OPEN_QUESTIONS.md
```

Package names: `@propsquare/domain-<ctx>`, `@propsquare/application-<ctx>`,
`@propsquare/infrastructure-<ctx>` (the ESLint and dependency-cruiser rules key on these).
`packages/application` and `packages/infrastructure` extend the BRD section 13 layout so that
`apps/api` and `apps/worker` share use cases without importing each other (see OQ-22).
Environment template file is `env.example` (no leading dot); `.env*` files are never read or written
by Claude Code.

## 3. Bounded contexts

| # | Context | PG schema | Owns |
|---|---|---|---|
| 1 | tenancy | `tenancy` | tenant, plan, property_template, property, property_module, terminology, settings, support sessions |
| 2 | identity | `identity` | user (global), role_assignment, invitation, OTP, session, device |
| 3 | property-registry | `property_registry` | structure_node, unit_type, unit, parking_space, parking_serving_tag, parking_entitlement, parking_allotment_run, parking_allotment |
| 4 | residency | `residency` | member, occupancy, primary billing contact, join requests |
| 5 | bookings | `bookings` | amenity, amenity_schedule, amenity_blackout, amenity_price_rule, cancellation_policy, holds, booking, deposits |
| 6 | receivables | `receivables` | collecting_entity, gateway_credential, charge_head, fee_plan(+line), fee_plan_assignment, invoice_run, invoice(+line), payment, payment_allocation, billable_account, ledger_entry, advance_credit, credit_application, number_series, receipt |
| 7 | communications | `communications` | notification_template, notification_rule, message, announcement, notification_preference, delivery log |
| 8 | reporting | `reporting` | Read models only. No business rules, no writes to other schemas. |
| — | audit (shared module) | `audit` | audit_log: append-only, partitioned by month, retention 8 years (configurable) |

Receivables is deliberately one context: BR-MNY-04/05, BR-PAY-08 and PAY-05 need single ACID
transactions across invoice, payment, allocation, ledger, number series and receipt. Do not split it.
Association governance (RWA-02 to 06) is R1.

## 4. Clean Architecture dependency rules

Direction is always inward: presentation → application → domain; infrastructure → application/domain.

| Layer | Location | May import | Must NOT import |
|---|---|---|---|
| Domain | `packages/domain/<ctx>` | Own context domain, `domain/shared-kernel`, the pure libraries on the allowlist in `packages/config` | `@nestjs/*`, `drizzle-orm`, `pg`, `ioredis`, `bullmq`, `zod`, `pino`, `@opentelemetry/*`, `@sentry/*`, any HTTP/FS/crypto-random API, `process.env`, other contexts' domain, application, infrastructure, contracts |
| Application | `packages/application/<ctx>` | Own domain, shared-kernel, own ports, other contexts' `public.ts` only | `@nestjs/*`, `drizzle-orm`, `pg`, `ioredis`, `bullmq`, `zod`, HTTP clients, provider SDKs, any infrastructure package, other contexts' internals |
| Infrastructure | `packages/infrastructure/<ctx>` | Own application ports + domain, `infrastructure/platform`, `drizzle-orm`, `pg`, `ioredis`, `bullmq`, provider SDKs, `zod` (parsing external payloads only) | `@nestjs/*`, other contexts' infrastructure or schema objects, presentation |
| Presentation | `apps/api/src/modules/<ctx>`, `apps/worker/src/<ctx>` | `@nestjs/*`, `zod`, `packages/contracts`, own context's application use cases | Repositories or Drizzle directly, domain entities in responses (map to DTOs), other contexts' infrastructure |
| Composition root | `apps/*/src/composition` | Everything | — (the only place ports are bound to adapters) |
| Clients | `apps/web`, later mobile/desktop | `packages/contracts`, `packages/ui`, `packages/config` | Any domain, application or infrastructure package (API-04) |

Decisions inside these rules:

- **Zod is not allowed in domain or application.** Domain invariants are enforced by value objects
  and factory functions returning `Result`; Zod describes transport shape and generates OpenAPI.
  Keeping it out removes a framework-version coupling from the code that carries money rules and
  keeps one definition of each invariant. Zod lives in `packages/contracts`, presentation, and
  infrastructure parsing of provider payloads/env.
- **Domain is deterministic.** No `Date.now()`, `new Date()` without argument, `Math.random()`,
  `crypto.randomUUID()`. Time, ids and random seeds are passed in (Clock, IdGenerator, seed).
  Parking draw (BR-PRK-06) uses a seeded PRNG implemented in the domain.
- **Money, tax, allocation, pricing, pro-rata, policy tiers and every state machine** are pure
  functions in `packages/domain` (BRD working rule 3).
- **Permission checks live in application use cases**, not controllers, so a GraphQL resolver (R1,
  API-09) can call them unchanged. Controllers are thin: parse, call use case, map result.
- **Batch loading.** Application queries that resolve relations accept id lists (no N+1).

## 5. Cross-context rules

- A context touches only its own schema. No cross-schema joins, views, foreign keys or Drizzle
  imports. Cross-context references are UUIDs without FK constraints.
- Synchronous calls go only through the target context's `packages/application/<ctx>/src/public.ts`
  (interfaces plus plain DTOs). Published **queries** are read-only and may be stale; never rely on
  transactional consistency with another context. Published **commands** run in the callee's own
  transaction, must be idempotent, and the caller must tolerate their failure.
- A database transaction never writes to two contexts' schemas. Only exception: the audit module's
  `AuditRecorder` and the context's own outbox/inbox/idempotency tables, written in the same transaction.
- Anything that must happen "because X happened" in another context is an outbox event.
- Reporting reads only versioned reporting views that each context publishes (`<schema>.rpt_*`), on
  the read replica where available. It never reads base tables and never writes outside `reporting`.
- Named flows:
  - **Paid booking saga** (choreographed, ADR-0006): hold → Receivables order → verified webhook →
    `PaymentSucceeded` → booking confirms, else the money stays as advance credit (BR-BKG-03).
  - **Defaulter block** (BR-BKG-06): Bookings calls Receivables' published `AccountStanding` query.
  - **Invoice run**: Receivables snapshots unit area, structure ancestry, primary occupant and
    parking allotments through published queries and stores the snapshot with the run; the run is
    resumable and idempotent (NFR-02, BR-BIL-01, BR-BIL-03).

## 6. Data and tenancy rules

- PostgreSQL 16. One schema per context. Drizzle ORM for typed queries; schema changes only through
  hand-written SQL in `infra/db/migrations/` (`drizzle-kit generate` may draft, the committed SQL is
  authoritative, `drizzle-kit check` guards drift, `drizzle-kit push` is forbidden).
- Migrations: one per change, forward-only, backward compatible with the previous release
  (expand → migrate → contract across releases). Never edit a merged migration. Each file touches
  exactly one context schema.
- Common columns on every table (BRD section 8): `id` (UUID v7, app-generated), `tenant_id`,
  `created_at`, `updated_at`, `created_by`, `updated_by`, `deleted_at`, `version`. Property-scoped
  tables add `property_id`. `identity.user`, sessions, devices and OTPs are global (no `tenant_id`).
- RLS: `ENABLE` and `FORCE ROW LEVEL SECURITY` on every tenant table. Policies compare `tenant_id`
  to `current_setting('app.tenant_id', true)`; a missing setting yields no rows (fail closed).
  Property policy applies when `app.property_id` is set; tenant-wide roles leave it unset and are
  constrained by application authorisation (ADR-0004).
- Every query runs inside a transaction that first sets context with
  `set_config('app.tenant_id', $1, true)` / `app.property_id` (transaction-local, PgBouncer
  transaction-mode safe). Never string-interpolate these values. No query outside a transaction.
- DB roles: `ps_migrator` (owns objects, DDL only), `ps_app` (runtime, not owner, no bypass),
  `ps_system` (cross-tenant scheduler/outbox relay only; every use names an explicit tenant and is
  covered by isolation tests), `ps_readonly` (reporting).
- Soft delete via `deleted_at` (BR-ACC-04). Financial records are never deleted at all.
- Optimistic concurrency: updates include `version`; stale → 409 `VERSION_CONFLICT`.
- Timestamps stored in UTC (`timestamptz`); document dates computed in the property timezone (BR-MNY-06).
- Bookings: exclusion constraint on `tstzrange` including buffers for statuses `held`,
  `pending_approval`, `confirmed`, `checked_in` (OQ-52). The insert transaction first expires stale holds for that amenity.
  Availability reads treat an expired hold as free even before it is swept (BKG-04).
- Parking: one active allotment per space enforced by a database constraint (BR-PRK-01).

## 7. Money, numbering and identifiers

- Amounts: `bigint` paise in DB, integer minor units + `currency` in the API, a `Money` value object
  in the domain. Tax per line rounded half-up; total is the sum of rounded lines; rupee round-off is
  a separate line (BR-MNY-02).
- Every financial change writes a `ledger_entry` in the same transaction. Lock order inside
  Receivables: `property_billing` posting gate (ADR-0015) → `billable_account` rows (ascending id) →
  invoices → `number_series` last.
- Numbers are gapless and strictly increasing per property, series and financial year
  (default April–March). A cancelled document keeps its number (BIL-10, RCT-06). A draft has no number.
- Number assigned in the posting transaction; the PDF is rendered asynchronously by the worker
  (receipt available within 60 s, RCT-01).
- A nightly reconciliation job recomputes balances from the ledger and checks series for gaps;
  a mismatch alerts and is never auto-corrected (R-01).
- **Identifier rule (owner security rule, ADR-0008):**
  - All ids are UUID v7. All routes and params use `id`.
  - Invoice/receipt numbers appear only as display fields in response bodies and on documents.
  - Object-storage keys use UUIDs, never numbers; downloads use short-lived signed URLs (API-07).
  - `receipt` carries a verification token: at least 128 bits from a CSPRNG, stored only as a hash
    or HMAC, used solely for the public verification link/QR (RCT-08). The public page reveals only
    number, date, amount and property name.

## 8. API conventions

- Base path `/api/v1`. JSON, camelCase. Timestamps ISO 8601 UTC; dates `YYYY-MM-DD`.
- OpenAPI is generated from Zod schemas in code, committed in `packages/contracts`, and diffed in CI
  with oasdiff: no breaking change without a version bump. The typed client is generated from it (API-03).
- Auth: `Authorization: Bearer <access token>`; never cookie-dependent (API-02). Tenant from the
  token; property in the path `/properties/{propertyId}/...`. Consumer reads under `/me/...`.
- Client version (API-05): clients send `X-Client-Version` (semver) and `X-Client-Platform`. Below
  the configured minimum the server returns 426 with code `CLIENT_UPDATE_REQUIRED`.
- `Idempotency-Key` header is required on every write that creates money or bookings; repeating the
  key returns the first result; same key with a different payload is rejected.
- Updates send `version`; stale → 409 `VERSION_CONFLICT`. Illegal transition → 409 `INVALID_STATE`.
- Error envelope: `{ "error": { "code", "message", "details": [], "requestId" } }`. Codes are stable
  and documented; messages are translatable.
- Status codes: 400 validation, 401 unauthenticated, 403 forbidden or `MODULE_DISABLED`, 404 not
  found **including other tenants' and other properties' records** (attempt is logged, BR-ACC-01),
  409 conflict/invalid state (`BOOKING_SLOT_TAKEN`), 422 business rule violation
  (`PLAN_LIMIT_REACHED`), 429 rate limited.
- Lists: cursor pagination (`limit`, `cursor`) in connection style, `sort`, filters named after
  fields. Every read accepts `fields` and `include` (API-08). No offset pagination.
- Inbound webhooks: `/webhooks/payments/razorpay/{credentialId}`, `/webhooks/messaging/{provider}`.
  Verify the signature with the credential that owned the order, persist raw, acknowledge fast,
  process idempotently.
- Files move through signed upload/download links; payments through hosted checkout (API-07).

## 9. Async and outbox rules

- Each context schema has `outbox_event`, `inbox_event` and `idempotency_key` tables. The outbox,
  relay and a thin notification port with fake adapters exist from I0/I1 (OQ-12); Communications
  proper (templates, rules, preferences, delivery log) arrives in I7.
- Events are written in the same transaction as the change. Envelope: `id` (UUID v7), `type`
  (`<context>.<aggregate>.<event>.v<n>`), `occurredAt`, `tenantId`, `propertyId`, `aggregateId`,
  `payload`, `traceparent`. Schemas live in `packages/contracts/events`; changes are additive only,
  a breaking change is a new `v<n>` published alongside the old one for one release.
- Relay (worker) reads outbox with `FOR UPDATE SKIP LOCKED` and enqueues to BullMQ with
  `jobId = event id`. Postgres is the source of truth; Redis loss is recovered by re-relay.
- Delivery is at-least-once and unordered. Every consumer records `(consumer, event_id)` in its
  inbox in the same transaction as its effect and must tolerate duplicates and reordering.
- Every job payload carries `tenantId` (and `propertyId`); the processor opens its transaction with
  the RLS context before any query. Cross-tenant scheduler jobs only enumerate and fan out.
- Retries: exponential backoff, default 5 attempts; notifications 3 retries then `failed`
  (BR-COM-04). Exhausted jobs go to a dead-letter record with an alert. No silent drops.
- No Kafka/NATS in MVP. gRPC only if a context is extracted.

## 10. Observability

- pino structured JSON logs with `tenantId`, `propertyId`, `requestId`, `traceId` on every line.
- OpenTelemetry traces and metrics; trace context propagates HTTP → outbox event → job.
- Sentry for errors with PII scrubbing on.
- **No PII in logs, traces, metrics or Sentry**: no names, mobiles, emails, addresses, OTPs, tokens,
  instrument details, message bodies. Log ids.
- Required alerts (NFR-13): payment failure rate, webhook verification failures, notification
  failure rate, outbox lag, dead-letter growth, reconciliation mismatch, number-series gap.

## 11. Security

- OWASP ASVS Level 2 baseline. TLS 1.2+ everywhere; encryption at rest; secrets only in the vault.
- Argon2id password hashing. Short-lived JWT access token; rotating refresh token with reuse
  detection (reuse revokes the session family). Device registration and per-device sign-out.
- OTP: 5-minute expiry, 5 attempts, 5 requests/hour/identifier (BR-ACC-03). Rate limits on auth,
  OTP and payment endpoints; account lockout (NFR-07).
- Authorisation on every request in the application layer (BR-ACC-01); UI hiding is not a control.
- Platform admins reach tenant data only through a time-boxed, audited support session (ADM-06).
- Gateway credentials: envelope-encrypted per collecting entity, write-only through the API.
- Hosted checkout only. Store only gateway tokens and masked identifiers (BR-PAY-09).
- Audit event for every write, login, permission change, export and financial event (ADM-01).
  Personal-data fields in audit before/after values are stored encrypted with a per-member key;
  erasure (ADM-08) destroys the key (crypto-shredding) and never alters audit rows (OQ-16).
- Never read, print or commit `.env*`, keys, kubeconfigs, tfstate or anything under `infra/**/secrets/`.

## 12. State machines

Only listed transitions are legal; anything else → 409 `INVALID_STATE`. Implemented as pure domain
functions with one test per legal and illegal transition.

- **Booking:** `held` → `confirmed` | `pending_approval` | `expired`; `pending_approval` →
  `confirmed` | `rejected`; `confirmed` → `checked_in` | `cancelled` | `no_show`; `checked_in` →
  `completed`. Accepted additions (OQ-09, OQ-10, OQ-256): `expired` → `confirmed`, or → `pending_approval` on an
  approval amenity, only from the payment-event handler after re-checking the constraint or capacity; `held` →
  `cancelled`; `pending_approval` → `cancelled`.
- **Invoice (settlement state):** `draft` → `posted`; `posted` → `partially_paid` | `paid` |
  `cancelled`; `partially_paid` → `paid` | `posted`; `paid` → `partially_paid` | `posted` (only by
  payment reversal, cheque bounce or an explicit credit-application reversal, OQ-62). **`overdue` is not a state.** `is_overdue` is computed:
  true from the start of the day after `due_date` in the property timezone while state is `posted`
  or `partially_paid` (BR-BIL-06). Reminders and ageing use `is_overdue`, so partially paid past-due
  invoices are included.
- **Payment (online):** `initiated` → `success` | `failed`; `failed` → `success` only from a verified gateway
  capture (ADR-0011 addendum C, OQ-141); `success` → `reversed`.
- **Payment (offline, non-cheque):** recorded as `success`, or as `pending_confirmation` when it is
  front-desk cash above the per-property limit (BR-PAY-07) or back-dated beyond the configured
  30 days (BR-PAY-06); `pending_confirmation` → `success` | `rejected` (terminal, reason required).
  No receipt and no number until confirmed. A payment needing both approvals needs each (OQ-07).
- **Payment (cheque):** [`pending_confirmation` →] `received` → `deposited` → `cleared` | `bounced`.
  `received` issues a provisional receipt watermarked "Subject to Realisation" (BR-PAY-05).
  `cleared` finalises the receipt and marks invoices paid unless "credit on receipt" already did.
  `bounced` reverses allocations, cancels the receipt keeping its number, reopens invoices and
  optionally raises a bounce charge (PAY-05).
- **Payment reversal:** `success` → `reversed` and cheque `cleared` → `reversed`, both under PAY-07 approval.
- **Receipt:** `provisional` → `issued` | `cancelled`; `issued` → `cancelled` (OQ-06 accepted).
- **Member:** `invited` → `active`; `active` ↔ `suspended`; any → `archived`.
- **Message:** `queued` → `sent` → `delivered` | `failed`; `delivered` → `read`. Accepted additions
  (OQ-335, BR-COM-04): `queued` → `failed` (retries exhausted or rejected before acceptance); `queued` →
  `cancelled` (BR-COM-03 settled invoice, opted out meanwhile, property archived).
- **Announcement (OQ-335):** `draft` → `scheduled` | `sending` | `cancelled`; `scheduled` → `sending` |
  `cancelled`; `sending` → `sent`.

## 13. Testing rules

- Tooling: Vitest (unit), Testcontainers with real PostgreSQL and Redis + Supertest (integration),
  Playwright (E2E), k6 (concurrency, performance), oasdiff (contract), axe (accessibility).
- Every business rule has at least one test whose name starts with its ID, e.g.
  `it('BR-MNY-05: receipt numbers are gapless under 20 concurrent postings', ...)`.
  Requirement tests likewise: `describe('BIL-05 invoice run preview', ...)`.
- Unit tests cover domain logic at ≥ 80% line coverage (NFR-17); no mocks of the database in
  integration tests; provider fakes only at the adapter boundary.
- Every endpoint has: happy path, validation, permission, and tenant-isolation tests. Isolation
  tests also cover worker jobs and every `ps_system` code path. Any failure blocks release.
- Concurrency tests are mandatory for bookings (E2E-07), number series (RCT-02), webhooks
  (BR-PAY-02) and invoice runs (BR-BIL-01).
- Time-dependent rules use an injected clock (reminders verified with a simulated clock).
- All tests start from the seed: tenant "Demo Estates", properties "Green Meadows" and "Meadows
  Club", 6 amenities, 2 fee plans, one user per role. Synthetic data only.

## 14. Workflow

Per iteration:

1. Write `docs/iterations/I<n>.md`: requirements covered, schema changes, endpoints, events, tests.
2. Check `docs/OPEN_QUESTIONS.md` for items blocking the iteration; do not build past an open blocker.
3. Deliver in vertical slices. Per slice, strictly in this order:
   Domain (pure, unit-tested) → Application (use cases, ports) → Infrastructure (migration, Drizzle
   repositories, adapters) → API (controller, Zod contract, OpenAPI).
4. Before the next slice: run the verification subagents (architecture boundaries, security,
   tenancy) and the contract-tester agent, which writes and runs unit plus Testcontainers
   integration tests for the slice. A slice is not complete with a failing or skipped test.
5. Meet the iteration exit criteria from BRD section 13, update `CHANGELOG.md`, tag `v0.1.0-i<n>`.

| Iter | Delivers | Exit criteria |
|---|---|---|
| I0 | Monorepo, skeletons, Compose, migrations, CI, OpenAPI generation, seed, provider fakes, outbox/RLS platform plumbing | `pnpm dev` runs the stack; CI green; health endpoint on staging |
| I1 | Tenancy and access (ORG-01–08, IAM-01–09, ADM-01/02/05, API-01–08) | Cross-tenant suite passes; BR-ACC tested |
| I2 | Property and people (PRP-01–07, 09–14, PRK-01–08, 10, MEM-01–09) | E2E-01, E2E-10; BR-PRK tested |
| I3 | Amenities and free booking (AMN-01–09 pricing stored, AMN-13, BKG-01–03, 05–11) | E2E-07; BR-BKG-01, 02, 04, 07, 08 |
| I4 | Billing (BIL-01–14, ADM-04, RWA-01, PRK-09) | E2E-02; BR-MNY, BR-BIL tested |
| I5 | Payments and receipts (PAY-01–11, RCT-01–07) | E2E-03, 04, 05; BR-PAY tested |
| I6 | Paid booking (BKG-04, 12, AMN-04, 08 charged) | E2E-06, 08; BR-BKG-03, 05, 06, 09 |
| I7 | Communications (COM-01–09, COM-15) | BR-COM tested; simulated-clock reminders |
| I8 | Reports and hardening (RPT-01–08, ADM-03, 06, ORG-05–07, IAM-08, all NFRs) | All E2E on staging; NFR targets; no high findings |

Scope ruling (Q-12): every P0 MVP item is strict scope. P1 MVP items (ORG-05, ORG-07, IAM-08,
MEM-07, BKG-11, BKG-12, BIL-14, PAY-09, PAY-11, RCT-07, COM-09, ADM-06, PRP-11, PRP-13, AMN-13,
PRK-09, PRK-10) are built as separate, feature-flagged slices and must never block a P0 item.
Q-13 (payment-aggregator regulation) is a launch gate, not a build blocker.

Record every significant technical choice as an ADR in `docs/adr/`.

## 15. Commands (intended names, created in I0)

```
pnpm install              install workspace
pnpm dev                  start Compose (Postgres, Redis, object store) + api + worker + web
pnpm build                turbo run build
pnpm lint                 ESLint incl. boundary rules
pnpm typecheck            tsc --noEmit across the workspace
pnpm arch:check           dependency-cruiser layer and context rules
pnpm test                 unit tests (Vitest)
pnpm test:int             integration tests (Testcontainers)
pnpm test:isolation       cross-tenant isolation suite
pnpm test:concurrency     booking / numbering / webhook / invoice-run harness
pnpm test:e2e             Playwright journeys
pnpm test:perf            k6
pnpm openapi:generate     regenerate OpenAPI document and client
pnpm openapi:diff         oasdiff breaking-change gate
pnpm db:migrate           apply migrations to the LOCAL database
pnpm db:seed              load the demo seed
pnpm db:reset             drop, migrate and seed the LOCAL database
pnpm db:check             drizzle-kit check (schema/migration drift)
pnpm format               prettier
```

Never run migrations, Terraform, Helm or kubectl changes against staging or production from a
Claude Code session; those go through CI.

## 16. Definition of done (every requirement)

- Acceptance criteria automated and passing, named with the requirement ID.
- Permission and tenant-isolation tests included.
- Endpoint documented in OpenAPI with examples; oasdiff gate green.
- Audit events emitted for writes.
- Outbox events emitted where another context must react; consumer idempotency tested.
- UI responsive at 360 px and 1280 px, keyboard accessible, strings externalised.
- Empty, loading and error states implemented.
- No lint, type, boundary (`arch:check`) or security-scan errors.
- Changelog updated with the requirement ID.
