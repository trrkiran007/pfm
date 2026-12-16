# 03 — End-to-end user journeys

Snapshot 2026-11-26. Labels as defined in [README](README.md). Journey IDs and acceptance outcomes are
the BRD's (section 12, "MVP is accepted when the ten end-to-end journeys below pass as automated tests
on staging"). Step detail comes from the iteration plans, the owner rulings in `docs/OPEN_QUESTIONS.md`
and the code.

> **Numbering note.** The brief for this blueprint listed E2E-09 as "reminders and announcements" and
> E2E-10 as "isolation and erasure". The BRD defines **E2E-09 = no-browser client** and **E2E-10 =
> high-rise setup and parking draw**. This document keeps the BRD's IDs and covers the requested topics
> as operational journeys **OPS-01** (reminders, quiet hours, announcements), **OPS-02** (isolation)
> and **OPS-03** (DPDP erasure and audit trail). The requested "E2E-01 … parking draw" content is split
> the BRD's way: CSV onboarding in E2E-01, structure and draw in E2E-10.

## Journey status at a glance

| ID | Journey | Primary actors | Iteration | Automated test today | Status |
|---|---|---|---|---|---|
| E2E-01 | Onboard a residential property | Tenant admin, resident | I2 | `apps/api/test/residency-e2e.int.test.ts`, `property-registry.int.test.ts` | `[BUILT: I0–I4]` API; screens for registry and residency `[PENDING: I6–I8]` (OQ-39, moved to I8) |
| E2E-02 | Monthly maintenance cycle | Accountant, resident | I4 | `apps/api/test/e2e-02.e2e.test.ts`, `e2e-02-browser.e2e.test.ts` | `[BUILT: I0–I4]` API and browser |
| E2E-03 | Online payment | Resident, Razorpay, worker | I5 | none | `[PENDING: I5]` (slice 4, 6, 8) |
| E2E-04 | Offline payments and cheque bounce | Front desk, accountant | I5 | none | `[PENDING: I5]` (slices 2, 3, 8) |
| E2E-05 | Partial payment and advance | Resident, scheduler | I4 + I5 | Offset half only (I4 advance-credit tests) | Offset `[BUILT: I0–I4]`; payments `[PENDING: I5]` (slice 5) |
| E2E-06 | Paid amenity booking | Resident | I6 | none | `[PENDING: I6–I8]` |
| E2E-07 | Booking concurrency | 50 parallel clients | I3 | `apps/api/test/bookings-core.int.test.ts` (+ `pnpm test:concurrency`) | `[BUILT: I0–I4]` |
| E2E-08 | Club without units | Club member, accountant | I6 | member billing and shared capacity tested separately | `[PENDING: I6–I8]` |
| E2E-09 | No-browser client | Script using generated client | I5–I6 | `apps/api/test/contract.int.test.ts` "E2E-09 precursor" | Partial: sign-in and typed errors `[BUILT: I0–I4]`; dues, payment order, receipt `[PENDING: I5]`; booking with fee `[PENDING: I6–I8]` |
| E2E-10 | High-rise setup and parking draw | Property manager | I2 | `apps/api/test/parking-rules.int.test.ts`, `property-registry.int.test.ts` | `[BUILT: I0–I4]` |
| OPS-01 | Reminders, quiet hours, announcements | System, residents | I7 | booking reminders only (fake channel) | `[PENDING: I6–I8]` |
| OPS-02 | Cross-tenant and cross-property isolation | Any actor | every iteration | `pnpm test:isolation` in CI | `[BUILT: I0–I4]` and extended per iteration |
| OPS-03 | DPDP erasure, 8-year audit trail | Tenant admin, data principal | I1 + R1 | audit crypto-shredding tests | Mechanism `[BUILT: I0–I4]`; ADM-08 erasure flow `[ROADMAP: R1–R3]` |
| OPS-04 | Nightly reconciliation alert | Scheduler, on-call | I4 | reconciliation job tests | Job `[BUILT: I0–I4]`; alert routing `[PENDING: I6–I8]` |
| OPS-05 | Dead-letter and outbox recovery | Worker, on-call | I0–I5 | dead-letter tests in `apps/worker` | Recording `[BUILT: I0–I4]`; id-only dead letters `[IN PROGRESS: I5]`; replay tool `[PENDING: I6–I8]` |

Every journey runs today only on Docker Compose and CI. The BRD acceptance condition ("on staging")
waits on the staging gate PI-01..16 `[LAUNCH GATE / EXTERNAL]`.

---

## E2E-01 — Onboard a residential property `[BUILT: I0–I4]`

**BRD outcome.** A tenant admin creates a property from the Residential template, imports 200 units and
250 members by CSV with 3 deliberate errors; the 3 bad rows are reported and the rest load; an invited
resident signs in by OTP and sees their flat.

**Pre-conditions.** Tenant provisioned by the platform admin (`POST /platform/tenants`), Residential
template seeded (migration 0006), tenant admin signed in.

```mermaid
sequenceDiagram
    autonumber
    actor TA as Tenant admin
    participant API as API (apps/api)
    participant TEN as tenancy
    participant REG as property-registry
    participant RES as residency
    participant OB as outbox (same tx)
    participant W as worker
    participant N as Notification port (fake)
    actor R as Resident
    TA->>API: POST /properties (template = Residential)
    API->>TEN: create property, modules, terminology from template
    TA->>API: POST /properties/{id}/units/import (CSV, 200 rows)
    API->>REG: validate rows, load valid, report bad rows
    API-->>TA: 200 loaded, row errors with line numbers
    TA->>API: POST /properties/{id}/members/import (CSV, 250 rows, 3 bad)
    API->>RES: create members + occupancies · bad rows reported
    RES->>OB: invitation.created events (same transaction)
    API-->>TA: invitesQueued (OQ-30), 3 row errors
    W->>OB: relay (FOR UPDATE SKIP LOCKED)
    W->>N: send invitation (deduplicated by event id)
    R->>API: POST /invitations/otp, /invitations/accept
    R->>API: POST /auth/otp/request, /auth/otp/verify
    API-->>R: access token (15 min) + rotating refresh
    R->>API: GET /me/units
    API-->>R: own flat only (BR-ACC-02)
```

| Step | System action | State / side effect | Status |
|---|---|---|---|
| Create property | Template copies modules, terminology and settings defaults (ORG-03, ORG-04) | `tenancy.property`, `property_module` | `[BUILT: I0–I4]` |
| Import units | CSV validated per row; valid rows load (PRP-*) | `property_registry.unit` | `[BUILT: I0–I4]` |
| Import members | Members, occupancies, primary contact (MEM-05); invitations via outbox | `residency.member`, `occupancy`; `outbox_event` | `[BUILT: I0–I4]` |
| Invite delivery | Worker handler, fake sender in all environments until I7 (OQ-36) | message logged, not delivered | `[BUILT: I0–I4]` fake · real SMS/email `[PENDING: I6–I8]` · DLT `[LAUNCH GATE / EXTERNAL]` LG-03 |
| OTP sign-in | 5 min, 5 attempts, 5/hour (BR-ACC-03) | `identity.otp`, session | `[BUILT: I0–I4]` |
| Self-registration (alt path) | Join code → join request → staff approval (IAM-05) | `residency.join_request` | `[BUILT: I0–I4]` |
| Staff screens for registry and members | Web | — | `[PENDING: I6–I8]` (OQ-39) |

---

## E2E-02 — Monthly maintenance cycle `[BUILT: I0–I4]`

**BRD outcome.** An accountant sets a fee plan (fixed line plus per-sq-ft line, 18% tax), previews and
posts the run: 200 invoices with correct amounts and sequential numbers; re-running the period creates
0 invoices; residents are notified.

```mermaid
sequenceDiagram
    autonumber
    actor AC as Accountant
    participant API
    participant RCV as receivables (one tx per batch)
    participant Q as published queries (registry, residency)
    participant W as worker
    participant S3 as object storage
    actor R as Resident
    AC->>API: POST charge-heads, fee-plans, fee-plan-assignments
    AC->>API: POST /invoice-runs (preview, Idempotency-Key)
    API->>Q: snapshot area, ancestry, primary occupant, parking (batched)
    API->>RCV: compute lines (tax half-up, CGST/SGST split, round-off line)
    API-->>AC: 200 subjects, exceptions (NO_FEE_PLAN, UNIT_BLOCKED …)
    AC->>API: POST /invoice-runs/{runId}/post
    API->>RCV: re-snapshot · differs → 409 PREVIEW_STALE (OQ-66)
    RCV->>RCV: gate FOR SHARE → accounts asc → invoices → number_series FOR UPDATE
    RCV->>RCV: insert invoice, apply advance lots, ledger_entry, outbox invoice.posted.v1
    W->>S3: render PDF via receivables-render queue (I5 slice 0)
    W-->>R: notification (fake port)
    R->>API: GET /me/invoices, /me/invoices/{id}/pdf (signed URL)
    AC->>API: POST /invoice-runs (same period again)
    API-->>AC: 0 new invoices (BR-BIL-01, OQ-03)
```

| Concern | Guarantee | Where |
|---|---|---|
| Amounts | Integer paise, tax per line half-up, round-off separate (BR-MNY-01/02) | `packages/domain/receivables` |
| Numbers | Gapless per property, entity, series, FY; format `INV/2627/000001` (OQ-82) | `number_series` row lock |
| Idempotent run | Unique account + plan + period among non-cancelled recurring invoices | migration 0031 constraint |
| Resumable | Run fixes issue date and snapshot; resume reuses them (NFR-02) | `receivables.invoice-run-sweep` job |
| Scheduler | Auto-run on invoice day with catch-up (OQ-89, OQ-90) | `receivables.invoice-run-schedule` |
| Notifications | Event emitted and asserted; delivery fake until I7 (OQ-12) | `apps/worker/src/receivables/notification-handler.ts` |
| PDF | Issue facts only; cancelled → re-rendered with CANCELLED mark (OQ-93) | render queue `[IN PROGRESS: I5]` replaced the I4 polling path |
| Performance | 5,000 units under 10 min (NFR-02) | `pnpm test:perf` locally; staging run `[PENDING: I6–I8]` |

---

## E2E-03 — Online payment through Razorpay `[PENDING: I5]`

**BRD outcome.** A resident pays an invoice through the gateway sandbox; the webhook marks it paid; a
receipt PDF with the next number is issued and emailed; the ledger balance is zero; a replayed webhook
changes nothing.

**Pre-conditions.** Collecting entity with a gateway credential (`PUT .../gateway-credential`,
`[IN PROGRESS: I5]`, write-only, envelope-encrypted); posted invoice; resident with active occupancy.
CI uses a fake gateway that signs exactly like Razorpay; a live sandbox run with the owner's own test
keys is a manual pre-launch check (OQ-101) `[LAUNCH GATE / EXTERNAL]`.

```mermaid
sequenceDiagram
    autonumber
    actor R as Resident (PWA)
    participant API
    participant RCV as receivables
    participant GW as PaymentGateway port (Razorpay adapter)
    participant RZP as Razorpay hosted checkout
    participant WH as Webhook endpoint
    participant W as worker
    R->>API: POST /me/invoices/{invoiceId}/pay (Idempotency-Key)
    API->>RCV: validate amount in [minimum, open total] (BR-PAY-01, OQ-08)
    RCV->>GW: create order with the entity's credential
    RCV->>RCV: payment = initiated (unique gateway order id)
    API-->>R: order id + key id for hosted checkout
    R->>RZP: pay by UPI / card / net banking (no card data reaches us, BR-PAY-09)
    RZP-->>R: redirect (never trusted, PAY-03)
    R->>API: POST .../payments/{id}/verify
    API->>GW: server-to-server fetch
    RZP->>WH: POST /webhooks/payments/razorpay/{credentialId}
    WH->>WH: HMAC verify with that credential's webhook secret · bad → 400 + alert
    WH->>RCV: store raw gateway_event · answer 200 fast
    RCV->>RCV: ONE tx: gate → account → invoices → number_series (receipt)
    RCV->>RCV: payment success, allocate oldest-due-first, ledger, receipt number + token hash, outbox
    W->>W: render receipt PDF (≤ 60 s, RCT-01), notify (fake until I7)
    RZP->>WH: same webhook again
    WH->>RCV: unique (gateway, gateway_payment_id) → no change (BR-PAY-02)
```

| Step | Status | Notes |
|---|---|---|
| Payment settings, gateway credential | `[IN PROGRESS: I5]` | `apps/api/src/modules/receivables-payments.controller.ts`; migrations 0045, 0046 |
| Payment and receipt state machines, allocation function | `[IN PROGRESS: I5]` | `packages/domain/receivables` (slice 1, under review) |
| Order creation, verify, webhook route | `[PENDING: I5]` slice 4 | No webhook controller exists yet. **Open point:** `razorpayWebhookPath()` in `packages/contracts/src/v1/receivables.ts` returns `/api/v1/webhooks/...`, while `create-app.ts` excludes `webhooks/*` from the `/api` prefix. Settle before slice 4 |
| Unknown order or replaced credential | `[PENDING: I5]` | Stored, 200, flagged and alerted (OQ-107); replaced credential still verifies its own orders (OQ-115) |
| Paid-meanwhile → advance credit | `[PENDING: I5]` | BR-PAY-03, `payment_overpayment` lot |
| Receipt PDF, public QR verification | `[PENDING: I5]` slice 6 | `GET /public/receipts/verify/{token}`: number, date, amount, property name, status only (OQ-98, ADR-0008 A2) |
| Email delivery | `[PENDING: I6–I8]` (I7) | Fake port in I5; receipt always under `/me` (OQ-108) |
| Live sandbox | `[LAUNCH GATE / EXTERNAL]` | OQ-101 |

---

## E2E-04 — Offline payments and cheque bounce `[PENDING: I5]`

**BRD outcome.** Front desk records cash; the accountant records a cheque covering two invoices; the
cheque bounces: allocations reverse, invoices reopen, the receipt shows cancelled, the audit log shows
each step. The run uses "credit on receipt" **on** (OQ-05).

```mermaid
stateDiagram-v2
    direction LR
    [*] --> pending_confirmation: cash above limit (BR-PAY-07) or back-dated > 30 d (BR-PAY-06)
    [*] --> received: cheque recorded
    pending_confirmation --> received: approved (cheque)
    pending_confirmation --> success: approved (non-cheque)
    pending_confirmation --> rejected: declined, reason, no number (OQ-07, OQ-112)
    [*] --> success: offline non-cheque within rules
    received --> deposited
    deposited --> cleared
    deposited --> bounced
    cleared --> reversed: PAY-07 approval
    success --> reversed: PAY-07 approval
```

| Step | Actor | System action | Financial effect | Status |
|---|---|---|---|---|
| Record cash | Front desk | Any cash amount; above limit (default 2,000,000 paise) → `pending_confirmation` for an accountant; front desk records no other mode (OQ-105) | Within limit: payment, allocation, ledger, receipt number in one tx | `[PENDING: I5]` slice 2 |
| Approve back-dated | Property manager or tenant admin, never the recorder (OQ-106) | Posting transaction runs at approval | Receipt numbered only now | `[PENDING: I5]` slice 2 |
| Record cheque, two invoices | Accountant | `received`; provisional receipt "Subject to Realisation" (BR-PAY-05) | Credit on receipt on: allocations effective now; off: provisional until `cleared` (OQ-05) | `[PENDING: I5]` slice 3 |
| Deposit, then bounce | Accountant | `deposited` → `bounced` | Reversing ledger entries, allocations reversed, invoices back to `posted`, receipt `cancelled` keeping its number (RCT-06) | `[PENDING: I5]` slice 3 |
| Bounce charge | System | Ad-hoc invoice in the bounce transaction if a charge head and amount are configured (OQ-103) | New invoice number | `[PENDING: I5]` slice 3 |
| Audit | System | Audit row per write (ADM-01) | Append-only | Mechanism `[BUILT: I0–I4]` |
| Daily collection summary | Accountant | By mode and collector for cash handover (PAY-10) | Read only | `[PENDING: I5]` slice 7 |
| Payment settings (limits, credit on receipt) | Tenant admin, property manager | `GET/PATCH .../payment-settings` (OQ-110) | — | `[IN PROGRESS: I5]` |

---

## E2E-05 — Partial payment and advance credit

**BRD outcome.** A resident pays 40% of an invoice, then the rest plus INR 500; the invoice is paid,
INR 500 (50,000 paise) sits as advance, and the next run applies it.

```mermaid
flowchart LR
    A[Invoice posted<br/>BUILT I4] --> B["Pay 40%<br/>partial_payments_enabled<br/>PENDING I5 s5"]
    B --> C[state partially_paid]
    C --> D[Pay remainder + 50,000 paise<br/>PENDING I5 s5]
    D --> E[state paid]
    D --> F[advance_credit lot<br/>origin payment_overpayment<br/>PENDING I5]
    F --> G[Next invoice run posts<br/>BUILT I4]
    G --> H[credit_application<br/>oldest lot first, BR-BIL-05<br/>BUILT I4]
```

| Piece | Status |
|---|---|
| Partial-payment setting and minimum (`partial_minimum_minor`, null by default, OQ-111) | `[IN PROGRESS: I5]` (settings stored, migration 0045) |
| Payment creating an advance lot | `[PENDING: I5]` slice 5 |
| Advance applied at posting, oldest lot first, never beyond the total, never to opening dues | `[BUILT: I0–I4]` |
| Explicit credit-application reversal so a wrong invoice can be cancelled (OQ-62) | `[BUILT: I0–I4]` |
| Balance and advance caches equal ledger recomputation (BR-MNY-04), nightly check | `[BUILT: I0–I4]` |

---

## E2E-06 — Paid amenity booking `[PENDING: I6–I8]`

**BRD outcome.** A resident books a party hall with fee and deposit, pays within the hold, gets a
confirmation and reminders; a second resident sees the slot unavailable; cancelling 3 days ahead
refunds per policy, as account credit.

```mermaid
sequenceDiagram
    autonumber
    actor R as Resident
    participant BKG as bookings
    participant ST as receivables AccountStanding (published query)
    participant RCV as receivables
    participant W as worker
    R->>BKG: POST /bookings (Idempotency-Key)
    BKG->>ST: overdue beyond N days? (BR-BKG-06, default 60, OQ-20)
    ST-->>BKG: standing (may be stale · tolerated)
    BKG->>BKG: hold 10 min, exclusion constraint (BR-BKG-01)
    BKG-->>R: held, payment order via receivables
    R->>RCV: pay (hosted checkout, E2E-03 path)
    RCV->>RCV: payment.succeeded.v1 in outbox
    W->>BKG: consume event (inbox, idempotent)
    alt hold still valid or slot still free (OQ-09)
        BKG->>BKG: held/expired → confirmed · booking invoice posted (OQ-11)
    else slot taken
        BKG->>RCV: money stays advance credit (BR-BKG-03), resident notified
    end
    R->>BKG: cancel 3 days ahead
    BKG->>RCV: refund = fee × tier % · deposit refunded in full → advance credit (BR-BKG-05)
```

| Piece | Status |
|---|---|
| Hold, exclusion constraint, hold expiry sweep, availability treating expired holds as free | `[BUILT: I0–I4]` (I3) |
| Quote with price rules; creation of a non-zero quote refused 422 `PAID_BOOKING_NOT_AVAILABLE` (OQ-40) | `[BUILT: I0–I4]` |
| `receivables.payment.succeeded.v1` contract | `[PENDING: I5]` |
| Saga consumer, `expired → confirmed`, booking invoice, deposit line, refund preview (OQ-56) | `[PENDING: I6–I8]` |
| `AccountStanding` published query, defaulter override with reason | `[PENDING: I6–I8]` |
| Reminders | Booking reminders `[BUILT: I0–I4]` on the fake port; real channels `[PENDING: I6–I8]` |

---

## E2E-07 — Booking concurrency `[BUILT: I0–I4]`

**BRD outcome.** 50 parallel requests for one exclusive slot → exactly 1 held or confirmed booking and
49 `BOOKING_SLOT_TAKEN`.

```mermaid
sequenceDiagram
    autonumber
    participant C as 50 parallel clients
    participant API
    participant PG as PostgreSQL (bookings schema)
    C->>API: 50 × POST /bookings, same slot, distinct Idempotency-Keys
    API->>PG: per tx: expire stale holds for this amenity, insert booking
    PG->>PG: EXCLUDE USING gist (amenity_id =, blocked tstzrange &&)<br/>for held, pending_approval, confirmed, checked_in (OQ-52)
    PG-->>API: 1 insert commits
    PG-->>API: 49 × exclusion_violation (23P01)
    API-->>C: 1 × 201, 49 × 409 BOOKING_SLOT_TAKEN
```

Shared amenities take a per-amenity lock plus a capacity sum check (BR-BKG-02); buffers count against
capacity (OQ-42). Both are covered by `pnpm test:concurrency`.

---

## E2E-08 — Club without units `[PENDING: I6–I8]`

**BRD outcome.** A Clubhouse/Gym property with members and no units invoices members directly, takes
payment, and lets a member book a shared pool slot up to capacity and no further. Seed: "Meadows Club",
150 members.

| Piece | Status |
|---|---|
| Clubhouse template, member-only property (no unit required on booking, OQ-46) | `[BUILT: I0–I4]` |
| Member fee-plan assignment and property default for members (OQ-64, OQ-88, OQ-95) | `[BUILT: I0–I4]` |
| Shared-capacity booking | `[BUILT: I0–I4]` |
| Member pays invoice online or offline | `[PENDING: I5]` |
| Paid pool slot | `[PENDING: I6–I8]` |
| Membership plans and passes | `[ROADMAP: R1–R3]` (OQ-37 keeps a reserved plan list on the amenity) |

---

## E2E-09 — No-browser client (API-01, API-03) — partial

**BRD outcome.** A script using only the generated API client signs in by OTP, lists dues, creates a
payment order, books an amenity and downloads a receipt. Nothing needs the web app.

```mermaid
flowchart LR
    A[createPropSquareClient<br/>packages/contracts] --> B[OTP sign-in<br/>BUILT]
    B --> C[GET /me/invoices<br/>BUILT I4]
    C --> D[POST /me/invoices/id/pay<br/>PENDING I5]
    D --> E[POST /bookings paid<br/>PENDING I6]
    E --> F[GET /me/receipts/id/pdf<br/>PENDING I5]
```

Today's precursor (`apps/api/test/contract.int.test.ts`) proves OTP sign-in, typed 401, 404 across
tenants, 426 `CLIENT_UPDATE_REQUIRED` and `VERSION_CONFLICT` through the generated client.

---

## E2E-10 — High-rise setup and parking draw `[BUILT: I0–I4]`

**BRD outcome.** A manager bulk-generates Tower A and Tower Z (floors B2 to 20, 4 flats per floor) and
their basement spaces, locks 5 spaces, sets entitlements and runs the draw: every Tower A flat gets
only Tower A spaces; locked spaces are untouched; a deliberate Tower Z shortfall is reported and blocks
confirmation; the same seed gives the same result.

```mermaid
sequenceDiagram
    autonumber
    actor PM as Property manager
    participant API
    participant REG as property-registry (domain: seeded PRNG)
    PM->>API: PUT structure-levels · POST structure-nodes/generate
    PM->>API: POST parking/spaces/generate · PATCH spaces (lock 5, reason)
    PM->>API: PUT parking/entitlements
    PM->>API: POST parking/draws (seed)
    API->>REG: assignable spaces only (BR-PRK-02), serving tags (BR-PRK-03)
    REG->>REG: order accessible → EV → tandem → others, random within group (BR-PRK-04)
    API-->>PM: run with Tower Z shortfall (BR-PRK-05)
    PM->>API: POST draws/{runId}/confirm
    API-->>PM: 409/422 blocked until shortfall resolved
    PM->>API: same seed again → identical result (BR-PRK-06)
```

One active allotment per space is a database constraint (BR-PRK-01). A confirmed draw is immutable;
later changes are swaps or releases with a reason (BR-PRK-07). Parking billing (BR-PRK-08, PRK-09) puts
the charge on the flat's invoice `[BUILT: I0–I4]`.

---

## OPS-01 — Reminders, quiet hours and announcements `[PENDING: I6–I8]`

Built in I7 (COM-01..09, COM-15). Today the outbox, inbox and a fake notification port exist and
booking and invoice notifications are emitted and asserted (OQ-12).

```mermaid
flowchart TD
    E[Due-date reached<br/>scheduler tick, injected clock] --> R{invoice still posted<br/>or partially_paid?<br/>BR-COM-03, checked at send}
    R -- no --> X[skip]
    R -- yes --> C{channel enabled for property<br/>→ plan allows → recipient opted in<br/>BR-COM-01}
    C -- no --> S[skipped_no_channel, OQ-108]
    C -- yes --> Q{quiet hours?<br/>BR-COM-05}
    Q -- yes, not transactional --> D[defer to window end]
    Q -- no, or OTP/payment confirmation --> K[idempotency key<br/>event + recipient + channel<br/>BR-COM-02]
    K --> P[Channel adapter<br/>WhatsApp Touchbaze / email / SMS]
    P -- failure --> RT[3 retries, backoff, then failed<br/>BR-COM-04]
    P --> M["meter against plan<br/>alert admin at 100%, BR-COM-06"]
```

| Piece | Status |
|---|---|
| Notification port, fake adapter, event emission | `[BUILT: I0–I4]` |
| Templates, rules, preferences, message table, delivery log, announcements | `[PENDING: I6–I8]` |
| WhatsApp through Touchbaze Engage (COM-15), Meta template approval | `[PENDING: I6–I8]` build · approval `[LAUNCH GATE / EXTERNAL]` |
| SMS DLT registration, residency confirmations | `[LAUNCH GATE / EXTERNAL]` LG-02, LG-03 |
| Push notifications, SMS notifications | `[ROADMAP: R1–R3]` |

---

## OPS-02 — Cross-tenant and cross-property isolation `[BUILT: I0–I4]`

```mermaid
sequenceDiagram
    autonumber
    actor U as Staff of tenant A
    participant API
    participant UC as use case (application)
    participant PG as PostgreSQL (ps_app, FORCE RLS)
    participant AU as audit
    U->>API: GET /properties/{propertyOfTenantB}/invoices/{id}
    API->>UC: actor from JWT (tenant A)
    UC->>PG: BEGIN · set_config('app.tenant_id', A, true) · set_config('app.property_id', …)
    PG-->>UC: 0 rows (policy tenant_id = current_setting, fail closed)
    UC->>AU: denial row (BR-ACC-01)
    API-->>U: 404 NOT_FOUND (never 403, existence not revealed)
```

Every endpoint has isolation tests; the suite also covers worker jobs and every `ps_system` path
(NFR-08). Known global lookup tables without RLS (`identity.session`, `identity.invitation_token`) are
recorded and accepted (OQ-25).

## OPS-03 — DPDP erasure and the 8-year audit trail

```mermaid
flowchart LR
    W[Write with personal data] --> A[audit_log row<br/>monthly partition]
    A --> P[PII fields encrypted with<br/>per-subject DEK]
    P --> K[DEK wrapped by AUDIT_KEK<br/>audit.pii_subject_key]
    E[Erasure request ADM-08<br/>R1] --> D[wrapped_dek = NULL<br/>shredded_at = now]
    D --> U[PII unreadable · rows unchanged ·<br/>financial rows keep ids]
    D --> F[bill-to name on invoices shredded,<br/>rendered PDFs removed, OQ-78]
```

| Piece | Status |
|---|---|
| Partitioned append-only audit log, retention by dropping partitions (8 years configurable) | `[BUILT: I0–I4]` |
| Per-subject DEK, KEK rotation by re-wrap (migration 0008) | `[BUILT: I0–I4]` |
| Erasure endpoint and flow (ADM-08), data export | `[ROADMAP: R1–R3]` |
| DPDP legal review, retention period confirmation | `[LAUNCH GATE / EXTERNAL]` LG-04 |

## OPS-04 — Nightly reconciliation alert

The `receivables.reconciliation` scheduler job recomputes balances and advance from `ledger_entry` and
checks every series for gaps (R-01). A mismatch alerts and is **never** auto-corrected. Job
`[BUILT: I0–I4]`; alert routing to an on-call channel and the triage runbook `[PENDING: I6–I8]` (see
document 04).

## OPS-05 — Outbox, dead letter and recovery

Covered in document 01, section 5b. Postgres is the source of truth: if Redis is lost, the relay
re-enqueues from `outbox_event` (`jobId = event id`, so duplicates collapse). Exhausted jobs write
`platform.dead_letter` with envelope ids only `[IN PROGRESS: I5]` and raise an alert. A replay command
and runbook do not exist yet `[PENDING: I6–I8]`.
