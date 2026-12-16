# 01 — Enterprise system architecture

Snapshot 2026-11-26. Labels as defined in [README](README.md). Binding sources: ADR-0001 to ADR-0015,
`CLAUDE.md`, BRD section 10. Every claim about code cites the path it was read from.

## 1. Architecture in one page

PropSquare is a **modular monolith with Clean Architecture per bounded context** (ADR-0001). It ships
three deployables from one pnpm/Turborepo workspace (ADR-0003):

| Deployable | Tech | Role | Status |
|---|---|---|---|
| `apps/api` | NestJS 11, REST `/api/v1`, Zod contracts → OpenAPI | Presentation and composition root only | `[BUILT: I0–I4]` + payment settings and gateway credential routes `[IN PROGRESS: I5]` |
| `apps/worker` | Node, BullMQ | Outbox relay, event consumers, PDF render queue, scheduler | `[BUILT: I0–I4]` + render queue and id-only dead letters `[IN PROGRESS: I5]` |
| `apps/web` | Next.js + Tailwind PWA | Staff console and consumer app, uses only the generated client (API-01, API-04) | `[BUILT: I0–I4]`; I5 screens `[PENDING: I5]` |
| `apps/mobile`, `apps/desktop` | Expo, Tauri | Native clients | `[ROADMAP: R1–R3]` (not in the repo) |

Business logic lives in `packages/domain/<ctx>` (pure, deterministic TypeScript), use cases in
`packages/application/<ctx>`, adapters in `packages/infrastructure/<ctx>`. Layer and context
boundaries are enforced in CI by dependency-cruiser and ESLint (`pnpm arch:check`, `pnpm lint`).

Data lives in **PostgreSQL 16**, one schema per context, with `ENABLE` + `FORCE ROW LEVEL SECURITY` on
every tenant table and policies that fail closed when `app.tenant_id` is unset (ADR-0004). Redis
carries BullMQ queues and rate-limit counters and is treated as recoverable: Postgres outbox rows are
the source of truth (ADR-0006).

## 2. Enterprise system diagram

Solid boxes exist in code and run on Docker Compose today. The production topology (Akamai Mumbai)
is the accepted design of ADR-0009 and is **not provisioned** `[LAUNCH GATE / EXTERNAL]` (PI-01..16).

```mermaid
flowchart TB
    subgraph Clients["Clients"]
        PWA["Next.js PWA<br/>apps/web<br/>staff console + consumer<br/>[BUILT]"]
        SCRIPT["Partner script / E2E-09<br/>generated client packages/contracts<br/>[BUILT partial]"]
        MOB["Expo mobile / Tauri desktop<br/>[ROADMAP R1–R2]"]
    end

    subgraph Edge["Edge — [LAUNCH GATE] not provisioned"]
        CDN["CDN + TLS 1.2+<br/>propsquare.app"]
        LB["LKE ingress / load balancer"]
    end

    subgraph LKE["Akamai LKE, Mumbai (ADR-0009) — local: Docker Compose"]
        WEB["web pods<br/>Next.js"]
        API["api pods<br/>NestJS modular monolith<br/>/api/v1 + /webhooks/*"]
        WRK["worker pods<br/>BullMQ: domain-events,<br/>receivables-render [I5],<br/>scheduler, outbox relay"]
        CHR["headless Chromium<br/>(Playwright, in worker)"]
        PGB["PgBouncer<br/>transaction mode<br/>[PI-07, not in Compose]"]
        RDS[("Redis 7<br/>queues, rate limits<br/>self-run, recoverable")]
    end

    subgraph Data["Managed data services, Mumbai"]
        PG[("PostgreSQL 16<br/>schemas: platform, audit, tenancy,<br/>identity, property_registry, residency,<br/>bookings, receivables<br/>FORCE RLS, btree_gist")]
        REP[("Read replica<br/>reporting rpt_* views<br/>[PENDING I8, R-M]")]
        OBJ[("Akamai Object Storage<br/>S3-compatible, UUID keys,<br/>signed URLs ≤ 900 s<br/>local: SeaweedFS")]
        VAULT["Secrets vault / KMS<br/>AUDIT_KEK, RECEIVABLES_KEK,<br/>AUTH_OTP_PEPPER, JWT key<br/>[PI-10 · today env vars]"]
    end

    subgraph Ext["External providers"]
        RZP["Razorpay hosted checkout<br/>one merchant per collecting entity<br/>[I5: fake gateway · real adapter PENDING]"]
        WA["Touchbaze Engage WhatsApp<br/>[PENDING I7 · LG-02]"]
        MAIL["Email, India region (SES or equivalent)<br/>[PENDING I7]"]
        SMS["SMS + DLT (OTP)<br/>[PENDING I7 · LG-03]"]
        SEN["Sentry (PII scrubbed)<br/>[BUILT, off unless SENTRY_DSN]"]
        OTEL["OpenTelemetry collector<br/>OTLP HTTP traces<br/>[BUILT, off unless endpoint set]"]
    end

    PWA --> CDN
    SCRIPT --> CDN
    MOB -.-> CDN
    CDN --> LB
    LB --> WEB
    LB --> API
    WEB -->|"Bearer token, no cookies (API-02)"| API
    API --> PGB
    WRK --> PGB
    PGB --> PG
    PG -.->|"streaming replication"| REP
    API --> RDS
    WRK --> RDS
    WRK --> CHR
    API -->|"presign upload / download"| OBJ
    WRK -->|"put rendered PDF"| OBJ
    PWA -->|"signed URL direct"| OBJ
    API --> VAULT
    WRK --> VAULT
    API -->|"create order, server verify"| RZP
    RZP -->|"HMAC-signed webhook /webhooks/payments/razorpay/{credentialId}"| API
    WRK -->|"NotificationPort"| WA
    WRK --> MAIL
    API -->|"OtpSender"| SMS
    API --> SEN
    WRK --> SEN
    API --> OTEL
    WRK --> OTEL
```

### Environment matrix

| Environment | Composition | Status |
|---|---|---|
| Local | `docker-compose.yml`: `postgres:16-alpine`, `redis:7-alpine`, `chrislusf/seaweedfs` (S3); four DB roles from `infra/docker/postgres/init/01-roles.sql`; api, worker and web run on the host | `[BUILT: I0–I4]` |
| CI | GitHub Actions `.github/workflows/ci.yml`, one `verify` job: install, Chromium, build, lint, typecheck, arch:check, format:check, test, openapi:check, oasdiff, test:int (Testcontainers) | `[BUILT: I0–I4]` |
| Staging | LKE + managed PG16 + Object Storage, Mumbai | `[LAUNCH GATE / EXTERNAL]` PI-01..16; no Terraform, Helm or Dockerfiles in the repo |
| Production | As staging, plus read replica (I8), PITR 15 min (NFR-05) | `[LAUNCH GATE / EXTERNAL]` |

Note: ADR-0009 Addendum A names MinIO as the local object store; the repository uses SeaweedFS.
PgBouncer is in the production design (ADR-0004, PI-07) and absent from Compose, so
transaction-mode pooling has not been exercised.

## 3. Layers, ports and adapters

```mermaid
flowchart LR
    subgraph Presentation["Presentation (apps/api/src/modules, apps/worker/src)"]
        CTL["Controllers: parse (Zod) → use case → map DTO"]
        PROC["Job processors / event handlers"]
    end
    subgraph Composition["Composition root (apps/*/src/composition)"]
        BIND["binds ports → adapters"]
    end
    subgraph Application["Application (packages/application/ctx)"]
        UC["Use cases + permission checks"]
        PORT["Ports (ports.ts)"]
        PUB["public.ts: published queries / commands"]
    end
    subgraph Domain["Domain (packages/domain/ctx, shared-kernel)"]
        DOM["Entities, value objects, Money,<br/>state machines, allocation, tax, pro-rata,<br/>seeded PRNG — no I/O, no clock"]
    end
    subgraph Infra["Infrastructure (packages/infrastructure/ctx, platform)"]
        ADP["Drizzle repositories, UnitOfWork,<br/>outbox, S3, crypto vaults, BullMQ"]
    end
    CTL --> UC
    PROC --> UC
    UC --> DOM
    UC --> PORT
    UC --> PUB
    ADP -. implements .-> PORT
    ADP --> DOM
    BIND --> ADP
    BIND --> UC
```

| Rule | Enforcement |
|---|---|
| Direction always inward; domain imports nothing with I/O | dependency-cruiser + ESLint boundary rules (`packages/config`) |
| Zod only in contracts, presentation, infrastructure parsing | lint rule |
| Domain deterministic: Clock, IdGenerator, seed injected | lint rule (`Date.now`, `Math.random`, `randomUUID` banned in domain) |
| Cross-context calls only through `public.ts` | dependency-cruiser |
| Permissions in use cases, not controllers | code review + permission tests per endpoint |

### Port inventory (abridged; full list in document 02, section 4)

| Port family | Examples | Adapters |
|---|---|---|
| Kernel | `AuditRecorder`, `AccessDenialLog`, `IdempotencyLedger`, `EventOutbox`, `NotificationPort`, `DbScope` (`packages/application/kernel/src`) | `PgAuditRecorder`, `PgIdempotencyLedger`, `SchemaOutbox`, `FakeNotificationPort` |
| Unit of work per context | `IdentityUnitOfWork`, `ReceivablesUnitOfWork`, … | `Pg*UnitOfWork` opening a tenant transaction |
| Security | `PasswordHasher`, `SecretHasher`, `AccessTokenIssuer`, `TotpService`, `RandomSource` | `Argon2PasswordHasher`, `HmacSecretHasher`, `JoseAccessTokenIssuer` (Ed25519), `RfcTotpService`, `CryptoRandomSource` |
| Delivery | `OtpSender`, `InvitationSender`, `NotificationPort` | **Fakes only, in every environment** until I7 |
| Storage | `ReceivablesObjectStore`, `UploadSigner`, `AmenityPhotoStorage` | `S3ReceivablesObjectStore`, `S3UploadSigner` via one `createS3Client` factory `[IN PROGRESS: I5]` |
| Rendering | `InvoicePdfRenderer`, `StatementPdfRenderer` | `ChromiumInvoicePdfRenderer` (Playwright) |
| Secrets | `BankVault`, `BillToSeal`, `GatewaySecretVault` `[IN PROGRESS: I5]` | AES-256-GCM envelope encryption, KEK from env; no KMS yet (PI-10) |
| Payment gateway | Razorpay order / fetch / signature | **No port or adapter yet** `[PENDING: I5]` slice 4 |

## 4. Security boundaries

```mermaid
flowchart TB
    subgraph Z0["Zone 0 — Internet (untrusted)"]
        U["Browsers, scripts"]
        GWX["Razorpay webhooks"]
        PUBV["Public receipt verification<br/>[PENDING I5]"]
    end
    subgraph Z1["Zone 1 — API edge (apps/api)"]
        RID["request id"] --> CV["client version (426)"] --> RL["rate limit (Redis)"] --> AG["AuthGuard (Bearer JWT, Ed25519)"] --> IDK["Idempotency interceptor"]
        WHV["Webhook: HMAC with the credential's secret [PENDING I5]"]
    end
    subgraph Z2["Zone 2 — Application"]
        PERM["permission matrix<br/>shared-kernel access/permissions.ts"]
    end
    subgraph Z3["Zone 3 — Database"]
        RLS["ps_app: NOBYPASSRLS, FORCE RLS,<br/>tenant policy + RESTRICTIVE property policy"]
        SYS["ps_system: BYPASSRLS<br/>relay, scheduler fan-out, dead letter"]
        RO["ps_readonly: reporting views"]
        MIG["ps_migrator: owner, DDL only"]
    end
    subgraph Z4["Zone 4 — Secrets"]
        KEK["AUDIT_KEK, RECEIVABLES_KEK,<br/>AUTH_OTP_PEPPER, MFA_SECRET_KEY,<br/>AUTH_JWT_PRIVATE_KEY"]
    end
    U --> RID
    GWX --> WHV
    PUBV --> RL
    IDK --> PERM --> RLS
    WHV --> SYS
    PERM -.-> KEK
```

| Boundary | Control | Source | Status |
|---|---|---|---|
| Transport | TLS 1.2+, HSTS at edge | NFR-06 | `[LAUNCH GATE / EXTERNAL]` |
| Authentication | 15-min EdDSA JWT; 256-bit rotating refresh stored as SHA-256 with reuse detection; OTP 5 min / 5 attempts / 5 per hour; Argon2id; lockout 10 fails / 15 min; TOTP 2FA for staff (`iam.mfa`) | ADR-0013 | `[BUILT: I0–I4]` |
| No cookies | Access token in memory, refresh in scoped storage, CORS `credentials:false` | ADR-0013, API-02 | `[BUILT: I0–I4]` |
| Authorisation | Matrix per role and resource, qualifiers `own`, `cash_within_limit`, `below_own_level`… | `packages/domain/shared-kernel/src/access/permissions.ts` | `[BUILT: I0–I4]`; `payment_settings` row `[IN PROGRESS: I5]` (OQ-110) |
| Tenant isolation | RLS + application checks, other tenants' records 404 and logged | ADR-0004, ADR-0012, NFR-08 | `[BUILT: I0–I4]` |
| Platform admin reach into tenant data | Time-boxed, audited support session | ADM-06 | `[PENDING: I6–I8]` (I8) |
| Money credentials | Gateway key secret and webhook secret sealed per credential, versioned KEK, credential id as AAD, write-only API | `packages/infrastructure/receivables/src/gateway-vault.ts` | `[IN PROGRESS: I5]` |
| Card data | Hosted checkout only; gateway ids and masked identifiers stored | BR-PAY-09 | `[PENDING: I5]` |
| Public identifiers | UUID v7 everywhere; document numbers never in paths; receipt verification token ≥128-bit CSPRNG stored as HMAC | ADR-0008 + addendum | `[BUILT: I0–I4]` for invoices; receipt token `[PENDING: I5]` |
| PII in telemetry | pino `REDACT_PATHS`; Sentry without bodies, cookies, headers, user | `packages/infrastructure/platform/src/logging`, `telemetry` | `[BUILT: I0–I4]` |
| CSP | Inline scripts allowed for Next.js hydration; nonce CSP before launch | OQ-29 | `[PENDING: I6–I8]` |

## 5. Data flow and transactional integrity

### 5a. Tenant-scoped HTTP request lifecycle `[BUILT: I0–I4]`

Read from `apps/api/src/create-app.ts`, `apps/api/src/http/*`,
`packages/infrastructure/platform/src/db/tenant-context.ts`, ADR-0007, ADR-0014.

```mermaid
sequenceDiagram
    autonumber
    actor C as Client
    participant MW as Middleware chain
    participant G as AuthGuard
    participant I as IdempotencyInterceptor
    participant CT as Controller
    participant UC as Use case
    participant UOW as UnitOfWork (platform)
    participant PG as PostgreSQL (ps_app)
    participant AU as audit.audit_log
    C->>MW: POST /api/v1/properties/{pid}/invoices<br/>Authorization: Bearer, Idempotency-Key, X-Client-Version
    MW->>MW: request id → body limits → CORS → pino-http
    MW->>MW: X-Client-Version < MIN → 426 CLIENT_UPDATE_REQUIRED
    MW->>MW: auth endpoints: Redis rate limit (20 / 60 s / IP)
    MW->>G: route
    G->>G: verify EdDSA JWT → actor {userId, tenantId, roles}
    G->>I: @Idempotent route? key present and well-formed?
    I->>CT: pass key (missing → 400 IDEMPOTENCY_KEY_REQUIRED)
    CT->>CT: Zod parse body → DTO
    CT->>UC: execute(actor, dto, key)
    UC->>UC: permission check (matrix + qualifier)
    UC->>UOW: begin
    UOW->>PG: BEGIN
    UOW->>PG: SELECT set_config('app.tenant_id', $1, true),<br/>set_config('app.property_id', $2, true), app.user_id, app.scope
    UOW->>PG: claim idempotency_key (same key + same hash → stored response · different payload → 422 IDEMPOTENCY_KEY_REUSED)
    UC->>PG: business reads/writes (RLS filters every row)
    UC->>AU: audit row · PII fields AES-GCM with per-subject DEK (ADR-0014)
    UC->>PG: outbox_event row (same tx)
    UOW->>PG: COMMIT (settings vanish: transaction-local, PgBouncer-safe)
    UC-->>CT: Result
    CT-->>C: 201 DTO, or envelope {error:{code,message,details,requestId}}
```

Key properties:

- **Fail closed.** Policies compare `tenant_id` with `platform.current_tenant_id()`; with no setting,
  zero rows. A forgotten context returns nothing rather than everything.
- **No query outside a transaction**, so settings are never left on a pooled connection.
- **Other tenants' records are 404**, and the denial is logged (`AccessDenialLog`, BR-ACC-01).
- **Crypto-shredding.** Personal data in audit before/after values is encrypted with a per-subject key
  wrapped by `AUDIT_KEK`; erasure deletes the wrapped key and never touches audit rows.
- **Optimistic concurrency.** Updates carry `version`; stale → 409 `VERSION_CONFLICT`.

### 5b. Transactional outbox → BullMQ → worker → dead letter

Read from `packages/infrastructure/platform/src/outbox/*`, `apps/worker/src/main.ts`,
`apps/worker/src/render/*`, ADR-0006, CLAUDE.md section 9.

```mermaid
sequenceDiagram
    autonumber
    participant UC as Use case tx (ps_app)
    participant OB as ctx.outbox_event
    participant RL as Outbox relay (worker, ps_system)
    participant RQ as Redis / BullMQ
    participant DQ as queue domain-events
    participant RR as queue receivables-render [I5]
    participant H as Consumer (per context)
    participant IN as ctx.inbox_event
    participant DL as platform.dead_letter
    participant AL as AlertSink (log + Sentry)
    UC->>OB: INSERT event {id v7, type ctx.agg.evt.vN, tenantId, propertyId, aggregateId, payload, traceparent}
    UC->>UC: COMMIT with the state change (no dual write)
    loop every tick, each schema in OUTBOX_SCHEMAS
        RL->>OB: SELECT … FOR UPDATE SKIP LOCKED
        RL->>RQ: FanOutPublisher: add(jobId = event id)
        RQ->>DQ: all events
        RQ->>RR: invoice posted / cancelled, statement requested
        RL->>OB: stamp published_at (batch rolls back if either queue fails)
    end
    DQ->>H: job {tenantId, propertyId, ids}
    H->>H: BEGIN · set RLS context from payload
    H->>IN: INSERT (consumer, event_id) — duplicate → skip
    H->>H: effect + own outbox events, COMMIT
    alt transient failure
        H-->>DQ: retry, exponential backoff, 5 attempts
    else attempts exhausted
        DQ->>DL: ids only (queue, jobId, event id, type), no payload [I5]
        DL->>AL: alert once
    end
    RR->>RR: render lease held elsewhere → delay 5 s, no attempt spent
    RR->>RR: malformed payload → unrecoverable, straight to dead letter
```

| Property | How |
|---|---|
| At-least-once, unordered | `jobId = event id` collapses duplicates in Redis; inbox collapses duplicates in Postgres |
| Redis loss | Postgres is the truth; unpublished or re-flagged rows are re-relayed (PI-11 drill pending) |
| Per-tenant work | Every job carries `tenantId`/`propertyId`; the processor sets RLS before any query |
| Cross-tenant jobs | Scheduler enumerates tenants as `ps_system` (`SystemTenantDirectory`) and fans out per tenant |
| No silent drops | Exhausted → `platform.dead_letter` + alert (NFR-13 "dead-letter growth") |
| Replay | No operator tool yet `[PENDING: I6–I8]` |

Scheduler jobs `[BUILT: I0–I4]`: `bookings.reminder-dispatch`, `bookings.stale-hold-sweep`,
`bookings.idempotency-purge`, `receivables.idempotency-purge`, `receivables.invoice-run-schedule`,
`receivables.invoice-run-sweep`, `receivables.reconciliation`, plus daily
`audit.ensure_partitions(3)` (`apps/worker/src/scheduler/composition.ts`).

### 5c. Financial ACID lock hierarchy and gapless numbering (BR-MNY-05)

**Correction to the brief.** The brief describes the order as `collecting_entity → billable_account →
invoices → number_series`. The binding order (ADR-0015 Decision, Addenda B and C; CLAUDE.md section 7)
starts with the **`property_billing` posting gate**, not the collecting entity:

1. Idempotency claim (`idempotency_key`)
2. `receivables.property_billing` row of the property — `FOR SHARE` for posting, cancellation and
   payments; `FOR UPDATE` for setup writes such as a collecting-entity change
3. (setup writes only) the entity rows being changed, then a transaction-scoped advisory lock per tax
   registration in ascending key order (`receivables.prefix:<tenant>:<registration>`)
4. `billable_account` rows, ascending id
5. `invoice` rows, ascending id
6. `number_series` row, **last**, `FOR UPDATE`

Every receivables transaction runs with `lock_timeout` 2 s; a lock timeout (55P03) is a retryable 409
`CONFLICT`, never a 500.

```mermaid
sequenceDiagram
    autonumber
    participant T1 as Posting tx A
    participant T2 as Posting tx B (same property)
    participant PB as property_billing (gate)
    participant BA as billable_account
    participant INV as invoice
    participant NS as number_series
    participant LE as ledger_entry
    T1->>PB: SELECT … FOR SHARE
    T2->>PB: SELECT … FOR SHARE (compatible, both proceed)
    T1->>BA: FOR UPDATE ascending id
    T1->>INV: insert / lock ascending id
    T1->>NS: SELECT … FOR UPDATE (series, FY, entity)
    T2->>NS: FOR UPDATE → waits (≤ 2 s, else 409 CONFLICT)
    T1->>NS: next_number = n + 1, format INV/2627/00000n
    T1->>LE: ledger rows (balance_delta, advance_delta, *_after, seq)
    T1->>T1: outbox invoice.posted.v1 · COMMIT (releases all)
    T2->>NS: acquires → n + 2 (no gap: rollback of A before commit would have released n)
```

Why this is gapless: the number is read and incremented under a row lock **inside** the transaction
that inserts the document. A rollback also rolls back the increment. No database sequence is used
anywhere (sequences are non-transactional and leak numbers).

| Guarantee | Mechanism | Status |
|---|---|---|
| Gapless, increasing per property, entity, series, FY (BR-MNY-05, OQ-01) | Row lock, assigned in posting tx | `[BUILT: I0–I4]` invoices and openings; receipts `[PENDING: I5]` slice 2 |
| 20 concurrent postings → 20 consecutive numbers (RCT-02) | Concurrency harness | Invoice variant `[BUILT: I0–I4]`; receipt variant `[PENDING: I5]` |
| Draft has no number; cancelled keeps its number (BIL-10, RCT-06) | CHECK constraints, migration 0031 | `[BUILT: I0–I4]` |
| Append-only finance (BR-MNY-03) | `ps_app` has no DELETE; triggers freeze posted substance | `[BUILT: I0–I4]`; payment/receipt tables `[PENDING: I5]` |
| Stored balance = ledger (BR-MNY-04) | Nightly `receivables.reconciliation`, alert, never auto-fix | `[BUILT: I0–I4]` |
| Entity change cannot race posting (OQ-67) | Gate `FOR UPDATE` vs `FOR SHARE`; 409 `ENTITY_CHANGE_PENDING` | `[BUILT: I0–I4]` |
| One payment, allocation, ledger, advance and receipt commit together (ADR-0007) | Single receivables transaction, same lock order | `[PENDING: I5]` |
| Series exhaustion | 422 `NUMBER_SERIES_EXHAUSTED` after 999,999 | `[BUILT: I0–I4]` |

### 5d. Booking integrity (for completeness) `[BUILT: I0–I4]`

Exclusive amenities: `btree_gist` exclusion constraint on `(amenity_id, tstzrange incl. buffers)` for
statuses `held`, `pending_approval`, `confirmed`, `checked_in` (OQ-52). The insert transaction first
expires stale holds for that amenity. Shared amenities: per-amenity lock plus capacity sum check. See
document 03, E2E-07.

## 6. Layer-by-layer functional description

| Layer / component | Responsibility | Key files | Status |
|---|---|---|---|
| Web PWA | Staff console (`/app/...`: properties, staff, settings, audit, amenities, bookings, billing hub with entities, series, charge heads, fee plans, assignments, runs, invoices, accounts, opening balances); consumer (`/app/book`, `/app/my-bookings`, `/app/my-billing`) | `apps/web/src/app` | `[BUILT: I0–I4]`; registry and residency screens `[PENDING: I6–I8]` (OQ-39); payment and receipt screens `[PENDING: I5]` |
| API edge | Request id, body limits, CORS, client version, rate limit, prefix (`/api/v1`, webhooks excluded), auth guard, idempotency interceptor, error envelope | `apps/api/src/create-app.ts`, `apps/api/src/http/*` | `[BUILT: I0–I4]` |
| API modules | 151 paths / 191 operations in `packages/contracts/openapi/openapi.json` | `apps/api/src/modules/*` | `[BUILT: I0–I4]` + 4 payment operations `[IN PROGRESS: I5]` |
| Contracts | Zod route schemas, generated OpenAPI, typed client, event envelope and schemas; oasdiff gate against last tag | `packages/contracts`, `infra/ci/openapi-diff.sh` | `[BUILT: I0–I4]` |
| Application | Use cases, permission checks, ports, published queries | `packages/application/*` | `[BUILT: I0–I4]` |
| Domain | Money, tax, allocation, pro-rata, state machines (`defineStateMachine`), parking draw PRNG, amount in words | `packages/domain/*` | `[BUILT: I0–I4]`; payment, receipt, allocation, approvals `[IN PROGRESS: I5]` |
| Infrastructure per context | Drizzle repositories, UnitOfWork, outbox/inbox/idempotency tables, vaults | `packages/infrastructure/*` | `[BUILT: I0–I4]` |
| Platform | Tenant/system transactions, outbox relay, dead letter, pino, OTel + Sentry, Redis rate limiter, scheduler, cursor paging, migration runner, env parsing | `packages/infrastructure/platform/src` | `[BUILT: I0–I4]`; S3 factory `[IN PROGRESS: I5]` |
| Migrations | 45 hand-written forward-only SQL files, 0001–0047 (0018, 0019 unused), one schema per file | `infra/db/migrations` | `[BUILT: I0–I4]` to 0044; 0045–0047 `[IN PROGRESS: I5]` |
| Worker | Relay, `domain-events` consumers, `receivables-render`, scheduler | `apps/worker/src` | `[BUILT: I0–I4]` + `[IN PROGRESS: I5]` |

## 7. Observability

| Signal | Implementation | Status |
|---|---|---|
| Logs | pino JSON with `tenantId`, `propertyId`, `requestId`, `traceId`; redaction paths | `[BUILT: I0–I4]` |
| Traces | OpenTelemetry NodeSDK, OTLP HTTP, auto-instrumentation; trace context in outbox envelope (`traceparent`) | `[BUILT: I0–I4]` (exporter off unless configured); span linkage for S3 `[PENDING: I5]` |
| Errors | Sentry with scrubbing, no bodies, cookies, headers or user | `[BUILT: I0–I4]` (off unless `SENTRY_DSN`) |
| Alerts | `LoggingAlertSink` (log + Sentry `captureMessage`) for dead letters, reconciliation mismatch | `[BUILT: I0–I4]` as events; routing to on-call `[PENDING: I6–I8]` |
| Metrics, dashboards, uptime checks | NFR-13 list: payment failure rate, webhook verification failures, notification failure rate, outbox lag, dead-letter growth, reconciliation mismatch, number-series gap | `[PENDING: I6–I8]` (I8) |

## 8. Architecture risks visible in the code today

| # | Risk | Evidence | Suggested owner action |
|---|---|---|---|
| A1 | Webhook path mismatch: contracts build `/api/v1/webhooks/...`, the API excludes `webhooks/*` from the `/api` prefix | `packages/contracts/src/v1/receivables.ts` (`razorpayWebhookPath`), `apps/api/src/create-app.ts` | Settle before I5 slice 4; record in OPEN_QUESTIONS |
| A2 | I5 plan migration numbers are off by one (0047 became `tenancy_flags_i5`) | `docs/iterations/I5.md` schema table vs `infra/db/migrations` | Update the plan table |
| A3 | No PgBouncer locally, so transaction-mode pooling is untested | `docker-compose.yml` | Add to Compose or prove in PI-07 |
| A4 | KEKs and peppers are environment variables, no KMS | `env.example`, vault adapters | PI-10, PI-15, PI-16 |
| A5 | All outbound delivery (OTP, invitations, notifications) is fake in every environment | composition roots | I7; OTP needs a real SMS adapter before any pilot sign-in |
| A6 | No deployable artefacts: no Dockerfiles, Helm, Terraform modules | `infra/` | Document 04, section 1 |
| A7 | `docs/adr/README.md` index omits ADR-0015 | `docs/adr/README.md` | Add the row |

Checked and not a risk: `apps/api/src/composition/build.ts` falls back to `InMemoryRateLimiter`, but
`apps/api/src/main.ts` injects `RedisRateLimiter`, so multi-pod limits are shared (NFR-03).
