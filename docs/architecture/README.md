# PropSquare — Enterprise Architecture & Product Blueprint

Snapshot date: **2026-11-26**. Written by read-only inspection of the repository on branch
`i5-payments-receipts` (83 commits ahead of `main`, last read at `c8dcd02`) and of `main` at tag `v0.1.0-i4`.

This folder is **descriptive, not binding**. Where it disagrees with a binding source, the binding
source wins, in this order: BRD section 7 (`docs/brd/PropSquare-BRD-v0.0.2.extracted.txt`) → owner
rulings in `docs/adr/` and `docs/OPEN_QUESTIONS.md` → rest of the BRD → `CLAUDE.md`. Nothing here
creates a requirement, a ruling or a decision. Gaps found while writing it are listed in document 04,
section 9; they are candidates for `docs/OPEN_QUESTIONS.md`, not rulings.

## Status labels used in every document

| Label | Meaning |
|---|---|
| `[BUILT: I0–I4]` | Released on `main`, tagged up to `v0.1.0-i4` (2026-11-25) |
| `[IN PROGRESS: I5]` | Exists on `i5-payments-receipts` (committed or in the working tree), not released |
| `[PENDING: I5]` | Planned in `docs/iterations/I5.md`, no code yet |
| `[PENDING: I6–I8]` | Scoped for the remaining MVP iterations |
| `[LAUNCH GATE / EXTERNAL]` | Staging gate `PI-01..16`, launch gates `LG-01..05`, other external confirmations |
| `[ROADMAP: R1–R3]` | Post-MVP; shapes schema/flags today, not built |

`[PENDING: I5]` is a refinement of the requested five labels: I5 is planned in ten slices and only
slices 0 and 1 have code, so a single "in progress" tag would overstate what exists.

## Documents

| # | Document | Audience | What it answers |
|---|---|---|---|
| 01 | [Enterprise system architecture](01-enterprise-system-architecture.md) | Engineering, auditors, investors (sections 1–2) | What runs where; layers, ports, security boundaries; request, outbox and money-posting flows |
| 02 | [Actors, entities and modules](02-actors-entities-and-modules.md) | Engineering, auditors, product | Who can do what (RBAC), every bounded context and aggregate, every external integration |
| 03 | [End-to-end user journeys](03-e2e-user-journeys.md) | Product, QA, sales, auditors | E2E-01 to E2E-10 and operational edge journeys, with status per step |
| 04 | [Bigger picture: readiness and gaps](04-bigger-picture-readiness-and-gaps.md) | Owner, investors, operations | What production, audit, sales and handover still need |
| 05 | [Web frontend user guide](05-web-frontend-user-guide.md) | Product, QA, demo | How to run the stack locally and walk every role through the built screens |

## MVP completion scorecard

### Iterations (BRD section 13, CLAUDE.md section 14)

| Iter | Scope | Exit criteria | Status | Evidence |
|---|---|---|---|---|
| I0 | Monorepo, Compose, migrations, CI, OpenAPI, seed, fakes, outbox/RLS plumbing | `pnpm dev` runs; CI green; **health endpoint on staging** | `[BUILT: I0–I4]` locally · staging part `[LAUNCH GATE / EXTERNAL]` | tag `v0.1.0-i0`; `docs/iterations/I0.md` still says staging sign-off waits on PI-01..14 |
| I1 | Tenancy, identity and access, audit | Cross-tenant suite; BR-ACC | `[BUILT: I0–I4]` | tag `v0.1.0-i1` (2026-11-22) |
| I2 | Property registry, parking, residency | E2E-01, E2E-10; BR-PRK | `[BUILT: I0–I4]` (APIs; registry and residency **screens moved to I8**, OQ-39) | tag `v0.1.0-i2` (2026-11-22) |
| I3 | Amenities and free booking | E2E-07; BR-BKG-01/02/04/07/08 | `[BUILT: I0–I4]` | tag `v0.1.0-i3` (2026-11-22) |
| I4 | Billing and maintenance fee runs | E2E-02; BR-MNY, BR-BIL | `[BUILT: I0–I4]` | tag `v0.1.0-i4` (2026-11-25) |
| I5 | Payments and gapless receipts | E2E-03, 04, 05; BR-PAY | `[IN PROGRESS: I5]` slice 0 done, slice 1 in review-fix round 2; slices 2–9 `[PENDING: I5]` | branch `i5-payments-receipts`; migrations 0045–0047 |
| I6 | Paid booking saga, deposits, defaulter block | E2E-06, 08; BR-BKG-03/05/06/09 | `[PENDING: I6–I8]` | — |
| I7 | Communications (templates, rules, channels) | BR-COM; simulated-clock reminders | `[PENDING: I6–I8]` (outbox and fake notification port exist since I0/I1) | — |
| I8 | Reports, hardening, all NFRs, deferred screens | All E2E on staging; NFR targets; no high findings | `[PENDING: I6–I8]` | — |

**Iteration progress: 4 of 9 iterations released (I0 locally only), I5 about 15% (2 of 10 slices with code, 1 of them closed).**

### I5 slices (`docs/iterations/I5.md`)

| # | Slice | Status |
|---|---|---|
| 0 | Render queue, shared S3 factory, bucket checks (I4 carry-overs) | `[IN PROGRESS: I5]` code complete and reviewed (QA and fixes F1–F9 committed) |
| 1 | Payment settings, gateway credential, payment/cheque/receipt state machines, allocation domain | `[IN PROGRESS: I5]` code committed, second review-fix round open (allocation at invoice level with derived line breakdown, OQ-114, committed `c8dcd02`) |
| 2 | Offline non-cheque payments, receipts and numbers, approvals | `[PENDING: I5]` |
| 3 | Cheques, bounce, bounce charge, credit on receipt | `[PENDING: I5]` |
| 4 | Online orders, Razorpay webhook, verification, idempotency | `[PENDING: I5]` |
| 5 | Reversal with approval; partial payment and advance | `[PENDING: I5]` |
| 6 | Receipt PDFs, template, delivery, `/me`, public verification | `[PENDING: I5]` |
| 7 | Daily collections, receipt number search | `[PENDING: I5]` |
| 8 | Web screens, seed, E2E-03/04/05 in the browser | `[PENDING: I5]` |
| 9 | P1 behind flags: PAY-09, PAY-11, RCT-07 | `[PENDING: I5]` |

### End-to-end journeys (BRD E2E-01..10)

| Journey | Iteration | Status |
|---|---|---|
The IDs below are the BRD's (section 12). The brief for this blueprint called E2E-09 "reminders"
and E2E-10 "isolation and erasure". In the BRD, E2E-09 is the **no-browser client** journey and
E2E-10 is the **high-rise setup and parking draw**. Document 03 keeps the BRD numbering and covers
reminders, isolation and erasure as operational journeys OPS-01 to OPS-03.

| Journey (BRD) | Iteration | Status |
|---|---|---|
| E2E-01 Onboard a residential property (CSV import, OTP sign-in) | I2 | `[BUILT: I0–I4]` (API journey; registry and residency screens I8) |
| E2E-02 Monthly maintenance cycle | I4 | `[BUILT: I0–I4]` (API and browser) |
| E2E-03 Online payment | I5 | `[PENDING: I5]` (credential and state machines `[IN PROGRESS: I5]`) |
| E2E-04 Offline payments, cheque bounce | I5 | `[PENDING: I5]` (cheque machine `[IN PROGRESS: I5]`) |
| E2E-05 Partial payment and advance | I4 + I5 | Offset engine `[BUILT: I0–I4]`; payments `[PENDING: I5]` |
| E2E-06 Paid amenity booking | I6 | `[PENDING: I6–I8]` |
| E2E-07 Booking concurrency | I3 | `[BUILT: I0–I4]` |
| E2E-08 Club without units | I6 | `[PENDING: I6–I8]` (member billing and shared capacity `[BUILT: I0–I4]`) |
| E2E-09 No-browser client | I5–I6 | Partial: OTP sign-in and typed errors through the generated client `[BUILT: I0–I4]` (`apps/api/test/contract.int.test.ts`); payment order, receipt download `[PENDING: I5]`; paid booking `[PENDING: I6–I8]` |
| E2E-10 High-rise setup and parking draw | I2 | `[BUILT: I0–I4]` |
| OPS-01 Reminders, quiet hours, announcements | I7 | `[PENDING: I6–I8]` |
| OPS-02 Cross-tenant and cross-property isolation | every iteration | `[BUILT: I0–I4]` (NFR-08 suite in CI) |
| OPS-03 DPDP erasure by crypto-shredding | I1 mechanism, R1 endpoint | Mechanism `[BUILT: I0–I4]`; ADM-08 erasure flow `[ROADMAP: R1–R3]` |

**4 of 10 BRD journeys pass today (E2E-01, 02, 07, 10), all on local Compose and CI. The BRD accepts
MVP only when all ten pass on staging, and staging does not exist yet.**

### Staging deployment gate (`docs/OPEN_QUESTIONS.md` section 4)

| Gate | Check | Status |
|---|---|---|
| PI-01 | `btree_gist` on managed PostgreSQL 16 | `[LAUNCH GATE / EXTERNAL]` Open |
| PI-02 | PITR with 15-minute recovery point, restore demonstrated | Open |
| PI-03 | Read replica in Mumbai (needed by I8 only) | Open |
| PI-04 | PostgreSQL 16 and upgrade policy | Open |
| PI-05 | Non-owner runtime role, `FORCE RLS`, `ps_system` model | Open |
| PI-06 | Daily backups kept 35 days | Open |
| PI-07 | Transaction-mode pooling with transaction-local settings | Open |
| PI-08 | Private networking LKE ↔ PostgreSQL, TLS enforced | Open |
| PI-09 | Object storage: encryption at rest, signed URLs, lifecycle (see OQ-109) | Open |
| PI-10 | Secrets vault and KMS for envelope encryption | Open |
| PI-11 | Redis on LKE with persistence and re-relay drill | Open |
| PI-12 | Worker sizing for headless Chromium | Open |
| PI-13 | Monthly cost against NFR-20 (USD 300) | Open |
| PI-14 | Stable egress IP for allow-listing | Open |
| PI-15 | `AUTH_OTP_PEPPER` identical on API and worker | Open |
| PI-16 | `RECEIVABLES_KEK` vault-sourced, distinct, enforced at start | Open (start-up enforcement built in I4) |

**0 of 16 staging checks closed. No staging environment exists yet.**

### Launch gates

| Gate | Item | Status |
|---|---|---|
| LG-01 | Q-13 payment-aggregator regulation, written legal confirmation | `[LAUNCH GATE / EXTERNAL]` Open |
| LG-02 | Touchbaze Engage and SMS provider data-residency confirmation (OQ-17) | Open |
| LG-03 | SMS provider choice and DLT sender/template registration (OQ-19) | Open |
| LG-04 | DPDP legal review (Q-08) and retention period (Q-09) | Open |
| LG-05 | Chartered accountant: GST numbering and format, tax split defaults (OQ-69, OQ-70, OQ-82) | Open |
| — | Razorpay live-sandbox check with the owner's test keys, outside CI (OQ-101) | Open |
| — | Akamai Object Storage policy conditions and encryption mode (OQ-109) | Open |
| — | Real plan tiers and limits (Q-02, OQ-24) | Open |

**0 of 5 launch gates closed.**

## One-paragraph summary for executives

PropSquare is a multi-tenant SaaS for Indian residential societies and clubs, built as a TypeScript
modular monolith (NestJS API, BullMQ worker, Next.js PWA) on PostgreSQL 16 with one schema per
business context and fail-closed row-level security. The foundation, tenancy and access, property and
parking registry, residents, amenity booking and the full billing engine (gapless GST-ready
invoices, opening balances, advance credit, monthly runs) are built, tested and tagged. Payments and
receipts are under construction; paid bookings, communications, reporting and production hardening
follow. No cloud environment has been provisioned yet, and the five legal, tax and messaging
launch gates are all open. Those two tracks, not the code, set the earliest launch date.
