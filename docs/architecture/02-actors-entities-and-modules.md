# 02 — Actors, entities and modules

Snapshot 2026-11-26. Labels as defined in [README](README.md). The permission matrix below is the
**code** (`packages/domain/shared-kernel/src/access/permissions.ts`), which owner ruling R-P confirmed
as the implementation of BRD section 4. The BRD's own matrix is garbled in the text extraction, so the
code is the more reliable reading.

## 1. Actors

| Actor | System role | Scope | Authentication | Created by | Status |
|---|---|---|---|---|---|
| Platform super admin (operator) | `PLATFORM_ADMIN` | Whole platform, **no tenant data** (ADR-0012) | Email + password (Argon2id), OTP; TOTP when `iam.mfa` on | Seeded | `[BUILT: I0–I4]` |
| Support engineer in a tenant | `PLATFORM_ADMIN` via support session | One tenant, time-boxed, audited (ADM-06) | As above + session grant | — | `[PENDING: I6–I8]` (I8) |
| Tenant admin (portfolio owner) | `TENANT_ADMIN` | All properties of one tenant | Password or OTP; TOTP optional, can be made mandatory (IAM-08, P1 flag) | Platform admin at provisioning, or another tenant admin | `[BUILT: I0–I4]` |
| Property manager | `PROPERTY_MANAGER` | Assigned properties | Password or OTP; TOTP optional | Tenant admin | `[BUILT: I0–I4]` |
| Accountant | `ACCOUNTANT` | Assigned properties | Password or OTP; TOTP optional | Tenant admin or property manager | `[BUILT: I0–I4]` |
| Front desk | `FRONT_DESK` | Assigned properties | Password or OTP | Property manager | `[BUILT: I0–I4]` |
| Auditor (committee, external auditor) | `AUDITOR` | Assigned properties, read-only | Password or OTP | Tenant admin | `[BUILT: I0–I4]` |
| Resident: owner, tenant-occupant, family | `CONSUMER` | Own units and memberships; a unit's financials only while holding an active occupancy (BR-ACC-02) | Mobile + OTP (primary), or email + password | Staff invitation, CSV import, or join code + staff approval (IAM-04/05) | `[BUILT: I0–I4]` |
| Club / non-resident member | `CONSUMER` on a member-only property | Own membership; no unit (OQ-46) | Mobile + OTP | Invitation or import | `[BUILT: I0–I4]` (billing); paid booking `[PENDING: I6–I8]` |
| Association office-bearer / member | `ASSOCIATION_*` | Property finances and audit, approvals under association control | — | — | `[ROADMAP: R1–R3]` (RWA-02..06) |
| Custom roles | — | — | — | — | `[ROADMAP: R1–R3]` (IAM-11, R2) |
| Payment gateway (Razorpay) | none (machine) | One credential, one collecting entity | HMAC-SHA256 signature with that credential's webhook secret, on `/webhooks/payments/razorpay/{credentialId}` | Credential written by tenant admin | `[PENDING: I5]` |
| Public verifier (anyone with a receipt QR) | none | Five fields of one receipt | ≥128-bit random token, stored as HMAC; rate-limited | Printed on receipt | `[PENDING: I5]` (OQ-98) |
| Scheduler, outbox relay | `ps_system` DB role | Enumerates tenants, then acts per tenant with RLS | Database credential from vault | Deployment | `[BUILT: I0–I4]` |
| Worker consumers | `ps_app` with RLS from job payload | One tenant per job | Database credential | Deployment | `[BUILT: I0–I4]` |
| Reporting reader | `ps_readonly` | `rpt_*` views only | Database credential | Deployment | `[PENDING: I6–I8]` (I8) |

One person (`identity.user`, global) can hold different roles in different tenants and properties and
switches context without signing out (IAM-06, `POST /auth/context`). `/me/*` is scoped to the active
context in the token (OQ-13).

### Session and credential policy (ADR-0013) `[BUILT: I0–I4]`

| Item | Value |
|---|---|
| Access token | JWT EdDSA (Ed25519, `jose`), 15 minutes |
| Refresh token | 256-bit random, stored as SHA-256, rotated on every use; reuse revokes the session family |
| OTP | 5 min expiry, 5 attempts, 5 requests per hour per identifier (BR-ACC-03); HMAC with `AUTH_OTP_PEPPER` |
| Password | Argon2id (19 MiB, 2 iterations), min 10 chars; 10 failures in 15 min lock password sign-in for 15 min (423, OQ-26), OTP still allowed |
| 2FA | TOTP (RFC 6238, 6 digits, 30 s) for staff, flag `iam.mfa`; secret encrypted with `MFA_SECRET_KEY` |
| Devices | Registered per session; per-device sign-out, sign out everywhere (IAM-07) |
| Cookies | None (API-02) |
| SSO (Google, Microsoft) | `[ROADMAP: R1–R3]` (IAM-10) |

## 2. RBAC matrix (MVP, as implemented)

C create · R read · U update · D delete/cancel. Qualifiers are enforced inside the owning use case.
Platform admin holds only `platform.*` permissions (tenants, plans, templates, feature flags, health).

| Resource | Tenant admin | Property manager | Accountant | Front desk | Auditor | Consumer |
|---|---|---|---|---|---|---|
| `tenant.settings` | CRUD | R | R | — | — | — |
| `property` | CRUD | RU | R | R | R | R own |
| `staff` | CRUD | CRU below own level | R | — | R | — |
| `structure` (nodes, units, parking) | CRUD | CRUD | R | R | R | R own |
| `member` (members, occupancy) | CRUD | CRUD | RU | CRU | R | RU own profile |
| `amenity` | CRUD | CRUD | R | R | R | R |
| `booking` | CRUD | CRUD | R | CRUD | R | CRD own |
| `fee_plan` | CRUD | CRUD | CRUD | — | R | — |
| `invoice` | CRUD | CRU | CRUD | R | R | R own |
| `payment` | CRU | CRU | CRU | C cash (any amount; above limit → pending, OQ-105) | R | C own (online) |
| `payment.reversal` | CRU | approve | request | — | R | — |
| `receipt` | R | R | R | R | R | R own |
| `announcement` | CRUD | CRUD | CR | CR | R | R |
| `report` | R | R | R | R bookings only | R | — |
| `audit` | R | R | R finance events only | — | R | — |
| `billing_setup` (OQ-73) | CRUD (entity writes only by this role) | R | RU (series, settings) | — | R | — |
| `payment_settings` (OQ-110) `[IN PROGRESS: I5]` | RU | RU | R | — | R | — |

Separation-of-duty rules on top of the matrix:

| Rule | Source | Status |
|---|---|---|
| Back-dated offline payment approved by property manager or tenant admin, never the recorder | OQ-106 | Domain `[IN PROGRESS: I5]`; endpoint `[PENDING: I5]` |
| Cash above limit confirmed by an accountant; self-approval forbidden; dual-role recorder is planned at their highest-ranked role | OQ-105, commit `6a0158e` | `[IN PROGRESS: I5]` |
| Reversal requested by accountant, approved by property manager or tenant admin | PAY-07 | `[PENDING: I5]` |
| Collecting entity and bank details: tenant admin only (fraud control) | OQ-73 | `[BUILT: I0–I4]` |
| Gateway credential: tenant admin only, write-only | PAY-08 | `[IN PROGRESS: I5]` |

### Data visibility boundaries

| Boundary | Enforcement |
|---|---|
| Tenant | RLS `tenant_isolation` policy on every tenant table; app checks; 404 + denial log |
| Property | RESTRICTIVE `property_scope` policy when `app.property_id` is set; tenant-wide roles rely on application authorisation (ADR-0004, OQ-21) |
| Consumer | Active occupancy for unit documents; only `active` members read `/me` documents (OQ-94); documents carry name and unit, never contact details (OQ-78) |
| Accountant audit view | Finance events only |
| Platform admin | No tenant data except through ADM-06 support session `[PENDING: I6–I8]` |

## 3. Bounded contexts and domain entities

Status per context reflects `main` plus the branch. "Machine" = implemented with `defineStateMachine`
(`packages/domain/shared-kernel/src/state-machine.ts`), with one test per legal and illegal transition.

### 3.0 Shared kernel `[BUILT: I0–I4]`

`packages/domain/shared-kernel`: `Money` (integer paise, `bigint`), `Id` (UUID v7), `Clock` and
`IdGenerator` interfaces, `Result`, `DomainError`, local-date types, role ranks, the permission matrix,
the state-machine helper.

### 3.1 Audit (shared module, schema `audit`) `[BUILT: I0–I4]`

| Entity | Notes |
|---|---|
| `audit_log` | Append-only, partitioned by month, default partition, retention by dropping partitions (8 years configurable, NFR-12) |
| `pii_subject_key` | Per-subject DEK wrapped by `AUDIT_KEK`, `kek_version`, `shredded_at` (ADR-0014) |
| Access-denial log | Every cross-tenant/property attempt (BR-ACC-01) |

Ports: `AuditRecorder`, `AccessDenialLog`. Reads: `GET /audit-logs`, `GET /audit-logs/export`.

### 3.2 Tenancy (schema `tenancy`) `[BUILT: I0–I4]`

| Aggregate | States | Notes |
|---|---|---|
| Tenant | `active`, `suspended` (not yet enforced at sign-in, OQ-28) | Plan, limits, branding, usage |
| Plan | — | Seeded placeholders Starter / Growth / Enterprise (OQ-24, Q-02 open) |
| Property template | — | Residential, Clubhouse/Gym in MVP; Commercial, Mall, Venue `[ROADMAP: R1–R3]` |
| Property | Machine: `active` → `archived` | Modules (ORG-04), terminology, settings |
| Feature flag | — | Platform default + tenant override; I5 adds `pay.convenience_fee`, `pay.settlement_import`, `rct.duplicate_reprint` (migration 0047) `[IN PROGRESS: I5]` |

Published `TenancyQueries`: `getPlanLimits`, `getTenantSettings`, `getTenantBrief`, `getProperties`,
`isModuleEnabled`, `getFlags`, `getBillingProfile`.

### 3.3 Identity (schema `identity`, global user) `[BUILT: I0–I4]`

| Aggregate | States |
|---|---|
| User (global, no `tenant_id`) | `active`, `disabled` |
| Role assignment | `active`, `revoked` |
| Invitation | Machine: `pending` → `accepted` / `revoked` / `expired` (7 days default) |
| OTP, session, device | session `active` / `revoked`; global lookups without RLS (OQ-25) |

Published: `IdentityQueries` (`resolveActor`, `countActiveStaff`, `personSubjectId`),
`IdentityCommands` (`inviteFirstTenantAdmin`).

### 3.4 Property registry (schema `property_registry`) `[BUILT: I0–I4]`

| Aggregate | States / notes |
|---|---|
| Structure level, structure node | Tree (tower, floor, wing…), bulk generator (PRP-*) |
| Unit type, unit | Unit status `occupied`, `vacant`, `blocked`; `isParkingSpace` fact |
| Parking space | Machine: `assignable` ↔ `locked` (reason) → `allotted`; tandem pair key (OQ-32) |
| Serving tag, entitlement | Tower-to-basement matching (BR-PRK-03) |
| Allotment run (draw), allotment | Seeded PRNG in domain; reproducible (BR-PRK-06); one active allotment per space by constraint (BR-PRK-01) |

Published `PropertyRegistryQueries`: `getUnitTypes`, `getUnitFacts`, `getStructureAncestry`,
`getParkingAllotments`, `countUnits`, `unitsExist`, `unitIdsByCodes`.

### 3.5 Residency (schema `residency`) `[BUILT: I0–I4]`

| Aggregate | States |
|---|---|
| Member | Machine: `invited` → `active` ↔ `suspended`; any → `archived` (BR-ACC-04) |
| Occupancy, primary billing contact | Dated; drives BR-ACC-02 and billing snapshots |
| Join code, join request | code `active`/`disabled`; request `pending` → `approved`/`rejected` |
| Family invitation | `pending` → `approved`/`rejected` |

Published `ResidencyQueries` (12, incl. `getPrimaryOccupants`, `getBillableMembers`,
`activeUnitIdsForUser`, `bookingEligibility`, `consumerFactsForUser`) and `ResidencyCommands`
(`linkInvitedMember`).

### 3.6 Bookings (schema `bookings`) `[BUILT: I0–I4]`

| Aggregate | States / notes |
|---|---|
| Amenity | Schedule, blackouts, price rules (stored, not charged), cancellation policy (default 100% ≥24 h, OQ-41), photos |
| Booking | Machine: `held` → `confirmed` / `pending_approval` / `expired` / `cancelled`; `pending_approval` → `confirmed` / `rejected` / `cancelled`; `confirmed` → `checked_in` / `cancelled` / `no_show`; `checked_in` → `completed`. `expired` → `confirmed` from the payment handler only `[PENDING: I6–I8]` (OQ-09) |
| Booking settings | Advance window, limits (OQ-45), no-show grace 30 min |
| Hold and reminder jobs | Swept by scheduler |
| Deposits | `[PENDING: I6–I8]` |

Published interface: types only today. `AccountStanding` (defaulter block, BR-BKG-06) is a
**receivables** query to be built in I6 `[PENDING: I6–I8]`.

### 3.7 Receivables (schema `receivables`): Billing `[BUILT: I0–I4]`, Payments and Receipts `[IN PROGRESS: I5]`

One context on purpose: payment, allocation, ledger, advance, series and receipt commit in one
transaction (CLAUDE.md section 3).

| Aggregate | States / notes | Status |
|---|---|---|
| Collecting entity | Effective-dated, change next local day, bank details envelope-encrypted and masked (RWA-01, OQ-85/86) | `[BUILT: I0–I4]` |
| Property billing (posting gate + settings) | Cycle, invoice day, due offset, batch size; I5 adds partial payments, credit on receipt, cash limit, back-date days, bounce charge (migration 0045) | `[BUILT: I0–I4]` / `[IN PROGRESS: I5]` |
| Number series | Keyed property × entity × series × FY; prefix locked after first use; `PREFIX/YYYY/NNNNNN` | `[BUILT: I0–I4]`; `receipt` series `[PENDING: I5]` |
| Charge head, fee plan (+lines), fee-plan assignment | Resolution individual → nearest node → unit type (BR-BIL-02); member targets (OQ-64) | `[BUILT: I0–I4]` |
| Invoice run (+items) | Run: `previewed`, `awaiting_approval`, `posting`, `posted`, `failed`, `discarded`; item: `ready`, `posted`, `skipped`, `exception` | `[BUILT: I0–I4]` |
| Invoice (+lines) | Machine: `draft` → `posted` → `partially_paid` / `paid` / `cancelled`; `is_overdue` computed (BR-BIL-06) | `[BUILT: I0–I4]` |
| Billable account | `balance`, `advance_balance`, both ledger-derived | `[BUILT: I0–I4]` |
| Ledger entry | Append-only, per-account sequence, `business_date` | `[BUILT: I0–I4]` |
| Advance credit lot, credit application, reversals | Oldest-first application; explicit reversal (OQ-62) | `[BUILT: I0–I4]` |
| Opening import | Opening dues as `source = opening` invoices on a separate series (OQ-02) | `[BUILT: I0–I4]` |
| Statement export | Rendered asynchronously, signed links | `[BUILT: I0–I4]` |
| Reconciliation finding | Nightly job output | `[BUILT: I0–I4]` |
| Gateway credential | `live` / `replaced`, one live per entity, sealed secrets, no DELETE grant (migration 0046) | `[IN PROGRESS: I5]` |
| Payment | Online: `initiated` → `success` / `failed`; `success` → `reversed`. Offline: `pending_confirmation` → `success` / `rejected`; `success` → `reversed`. Cheque: [`pending_confirmation` →] `received` → `deposited` → `cleared` / `bounced`; `cleared` → `reversed` | Machine `[IN PROGRESS: I5]`; tables `[PENDING: I5]` |
| Payment approval | Kinds `cash_limit`, `backdate`, `reversal` | Domain `[IN PROGRESS: I5]` |
| Allocation | Pure function: oldest due first, then charge-head priority; line breakdown replays prior settlement (OQ-114); round-off last | Domain `[IN PROGRESS: I5]` (invoice-level allocation, commit `c8dcd02`) |
| Receipt | Machine: `provisional` → `issued` / `cancelled`; `issued` → `cancelled`; number kept; verification token hash | Machine `[IN PROGRESS: I5]`; table `[PENDING: I5]` |
| Gateway event (raw webhook store) | Signature result, payload hash | `[PENDING: I5]` |
| Document template | Logo, signature, footer per property (OQ-100) | `[PENDING: I5]` |
| Credit notes, refunds to source, late fees | — | `[ROADMAP: R1–R3]` |

Published today: `CollectingEntityChange` event types and `UnitInvoiceQuery` (used by
property-registry). To come: `AccountStanding` (I6), reporting views (I8).

Domain helpers `[IN PROGRESS: I5]`: `amount-words.ts` (Indian system, OQ-104), `payment-settings.ts`,
`payment-approvals.ts` (modes cash, cheque, bank transfer, UPI, demand draft).

### 3.8 Communications (schema `communications`) `[PENDING: I6–I8]`

Templates, notification rules, messages (machine `queued` → `sent` → `delivered` / `failed`;
`delivered` → `read`), announcements, preferences, delivery log, metering (BR-COM-01..06). Today only
the kernel `NotificationPort` with `FakeNotificationPort` exists (OQ-12).

### 3.9 Reporting (schema `reporting`) `[PENDING: I6–I8]`

Read models over versioned `<schema>.rpt_*` views, as `ps_readonly`, on the primary until the replica
arrives in I8 (R-M). RPT-01..08. No business rules, no writes elsewhere.

### 3.10 Platform schema (infrastructure, not a business context) `[BUILT: I0–I4]`

`platform.current_tenant_id()`, `platform.current_property_id()`, `platform.dead_letter`, migration
bookkeeping.

### Context map

```mermaid
flowchart LR
    TEN[tenancy] -->|TenancyQueries| REG[property-registry]
    TEN --> RES[residency]
    TEN --> BKG[bookings]
    TEN --> RCV[receivables]
    IDN[identity] -->|IdentityQueries| RES
    RES -->|ResidencyCommands.linkInvitedMember| IDN
    REG -->|PropertyRegistryQueries| RES
    REG --> BKG
    REG -->|area, ancestry, parking snapshot| RCV
    RES -->|occupants, billable members| RCV
    RES -->|bookingEligibility| BKG
    RCV -->|UnitInvoiceQuery| REG
    RCV -.->|AccountStanding I6| BKG
    RCV -.->|payment.succeeded.v1 outbox I5/I6| BKG
    BKG -.->|booking events| COM[communications I7]
    RCV -.->|invoice / receipt events| COM
    ALL[all contexts] -.->|rpt_* views| RPT[reporting I8]
    ALL -->|AuditRecorder, same tx| AUD[audit]
```

Solid arrows: synchronous published queries/commands (read-only, may be stale). Dashed: outbox events
or not yet built.

## 4. External integrations and ports

| Integration | Port | Adapter today | Production adapter | Compliance / residency | Status |
|---|---|---|---|---|---|
| Razorpay (orders, server verify) | to be added (`PaymentGateway`) | none | Razorpay REST, one credential per collecting entity | Hosted checkout keeps PCI scope minimal (NFR-09); own-merchant model needs legal confirmation (LG-01) | `[PENDING: I5]` slice 4 |
| Razorpay webhooks | webhook controller + `GatewaySecretVault` | vault built | HMAC verify per credential | Raw event stored, idempotent on payment id | Vault `[IN PROGRESS: I5]`; route `[PENDING: I5]` |
| Razorpay live sandbox | — | — | owner's own test keys, manual | No real keys in code/CI (OQ-101) | `[LAUNCH GATE / EXTERNAL]` |
| Razorpay settlement report | settlement import | — | file import | P1 flag `pay.settlement_import` | `[PENDING: I5]` slice 9 |
| WhatsApp (Touchbaze Engage) | `NotificationPort` | `FakeNotificationPort` | Touchbaze send API | Meta template approval; written residency confirmation (LG-02) | `[PENDING: I6–I8]` |
| Email (India region, SES or equivalent) | `NotificationPort`, `InvitationSender` | fakes | SES ap-south-1 or equivalent | India region (R-L) | `[PENDING: I6–I8]` |
| SMS for OTP | `OtpSender` | `FakeOtpSender` (logs, drops) | DLT-registered provider, not yet chosen | DLT sender and templates (LG-03), residency (LG-02) | `[PENDING: I6–I8]` + `[LAUNCH GATE / EXTERNAL]` |
| Push (FCM, APNs) | `NotificationPort` channel `push` | — | — | — | `[ROADMAP: R1–R3]` |
| Object storage | `ReceivablesObjectStore`, `UploadSigner`, `AmenityPhotoStorage` | `S3*` adapters over one `createS3Client`; SeaweedFS locally; fakes when unconfigured locally | Akamai Object Storage, Mumbai | Encryption mode and policy conditions unverified (OQ-109, PI-09); UUID keys; signed URLs ≤ 900 s | `[BUILT: I0–I4]` + factory `[IN PROGRESS: I5]` |
| PDF rendering | `InvoicePdfRenderer`, `StatementPdfRenderer` | `ChromiumInvoicePdfRenderer` (Playwright, pinned Chromium, OQ-79) | same in worker image | Worker sizing (PI-12) | `[BUILT: I0–I4]`; receipts `[PENDING: I5]` |
| Envelope encryption | `BankVault`, `BillToSeal`, `GatewaySecretVault`, audit PII crypto | AES-256-GCM, KEK from env | Vault/KMS-sourced KEKs | PI-10, PI-15, PI-16 | `[BUILT: I0–I4]` / `[IN PROGRESS: I5]` |
| Error tracking | Sentry SDK | real, scrubbing on | Sentry (region per R-L) | No PII (CLAUDE.md section 10) | `[BUILT: I0–I4]` |
| Tracing | OpenTelemetry NodeSDK | real, OTLP HTTP | collector + backend not chosen | — | `[BUILT: I0–I4]` exporter; backend `[PENDING: I6–I8]` |
| Rate limiting | `RateLimiter` | `RedisRateLimiter` in prod composition | same | NFR-07 | `[BUILT: I0–I4]` |
| Clock, ids | `Clock`, `IdGenerator` | `SystemClock`, `UuidV7Generator` | same | — | `[BUILT: I0–I4]` |
| Accounting export (Tally, Zoho Books) | — | — | — | — | `[ROADMAP: R1–R3]` (R2) |
| Public API and outbound webhooks | — | — | — | — | `[ROADMAP: R1–R3]` (R3) |
| Access control / IoT | — | — | — | — | `[ROADMAP: R1–R3]` (R3) |

## 5. Module inventory (feature flags and modules)

| Flag / module | Requirement | Default | Status |
|---|---|---|---|
| Modules per property (bookings, billing, members, parking…) → 403 `MODULE_DISABLED` | ORG-04 | per template | `[BUILT: I0–I4]` |
| `iam.mfa` | IAM-08 (P1) | per platform | `[BUILT: I0–I4]` |
| `bil.pro_rata` | BIL-14 (P1) | on | `[BUILT: I0–I4]` |
| `prk.billing` | PRK-09 (P1) | on | `[BUILT: I0–I4]` |
| `pay.convenience_fee` | PAY-09 (P1) | on (platform row) | flag `[IN PROGRESS: I5]`; feature `[PENDING: I5]` |
| `pay.settlement_import` | PAY-11 (P1) | on | flag `[IN PROGRESS: I5]`; feature `[PENDING: I5]` |
| `rct.duplicate_reprint` | RCT-07 (P1) | on | flag `[IN PROGRESS: I5]`; feature `[PENDING: I5]` |
