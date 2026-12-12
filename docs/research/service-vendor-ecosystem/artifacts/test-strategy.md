# Test strategy — service-vendor ecosystem

2026-12-13 · research artifact · **descriptive, non-binding**

> Starting test strategy for the vendor layer if the business says Go and a BRD revision assigns requirement IDs.
> It applies CLAUDE.md §13 unchanged and extends it for the risks in
> [security-privacy-model.md](security-privacy-model.md) (threats T-V01..T-V30). Source: R3 §6–§7 and R2 §6–§7,
> adopted by [03-cross-functional-review.md](../03-cross-functional-review.md) (R3-F21, R3-F25, R2-F01, R2-F19).
> Packs and sizes follow the revised report §12 (Revision 2). The earlier study's
> [test-strategy.md](../../vertical-expansion/artifacts/test-strategy.md) (CAP-01..18, E2E-V01..V15, its seed and
> SLO proposals) stays in force; this file adds to it. IDs here: journeys **E2E-SV01..SV15**, concurrency cases
> **CC-SV01..**, clock cases **CLK-SV01..**, perf profiles **PERF-SV01..**. Nothing here is a requirement.

---

## 1. Principles

1. **CLAUDE.md §13 unchanged:** Vitest unit (≥ 80% line coverage of domain), Testcontainers with real PostgreSQL
   16 and Redis plus Supertest, Playwright, k6, oasdiff, axe. No database mocks; provider fakes (AV scanner,
   partner, messaging, object store) only at the adapter boundary.
2. **Requirement IDs in names** (§2). Research IDs (SVC-, DLS-, REG-, T-V, CC-SV) appear only after the BRD ID.
3. **Every new BRD requirement names its isolation, concurrency and simulated-clock tests** (R3-F21). A requirement
   without them is not ready for an iteration plan.
4. **Guards before vendor code:** G1–G8 land first (report §12.2 step G, 0.5–1 TI) and are red-green tested
   against a deliberately bad fixture before any `vendors`, `visitors`, `integrations` or `estate-ops` source exists.
5. **New schemas join the `pg_namespace`-derived isolation suite automatically** (OQ-344,
   `apps/api/test/tenant-isolation.int.test.ts`). The suite must have rows in both tenants for every new table
   (its "not vacuous" check), so the seed (§9) populates both.
6. **Every `ps_system` path names an explicit tenant and has its own isolation test** (R2-F19).
7. **Controls are never behind a flag:** each control test also runs with every sub-feature flag off and on.
8. **Synthetic data only** (NN 14): no real names, mobiles, GSTINs, PANs or Aadhaar-shaped values except negative
   tests that must be rejected (VB-09).

### 1.1 Repo conventions to reuse

| Convention | Where it is today | Use for the vendor layer |
|---|---|---|
| Integration tests | `apps/api/test/<context>-<slice>.int.test.ts`, `apps/worker/test/*.int.test.ts`, `packages/infrastructure/<ctx>/test/*.int.test.ts` | `visitors-gate.int.test.ts`, `vendors-register.int.test.ts`, `estate-ops-permits.int.test.ts`, `integrations-partners.int.test.ts` |
| Tags run by `pnpm test:isolation` / `pnpm test:concurrency` | `vitest -t @isolation`, `-t @concurrency` in `apps/api/package.json` | Every isolation `describe` carries `@isolation`; every race test carries `@concurrency` |
| Boundary source scans | `packages/application/bookings/src/receivables-boundary.test.ts`, `apps/api/src/composition/system-boundary.test.ts`, `packages/application/receivables/src/webhook-path-boundary.test.ts` | Clone for G1, G3, G5 |
| Allowlist contract tests | `packages/contracts/src/events/communications-allowlist.test.ts` (OQ-341) | One per new context's event and webhook schemas |
| PII / redaction tests | `apps/api/test/residency-audit-pii.int.test.ts`, `packages/infrastructure/receivables/test/error-redaction.int.test.ts` | Log-redaction test per new context |
| Injected clock | `packages/domain/shared-kernel/src/clock.ts` | All CLK-SV cases |
| E2E | `apps/api/test/*.e2e.test.ts` and `*-browser.e2e.test.ts` (`vitest.e2e.config.mjs`, Playwright Chromium) | `e2e-sv01-browser.e2e.test.ts` … |
| Performance | `apps/api/test/nfr-02.perf.test.ts` (`vitest.perf.config.mjs`); **no k6 script exists yet** | k6 scripts proposed under `apps/api/perf/k6/` with the profiles in §7 |
| Seed | `apps/api/scripts/seed-core.ts`, `seed.ts`; checked by `receivables-qa-s8-seed.int.test.ts` | Vendor seed additions (§9) behind the module flags |

---

## 2. Naming

- **BRD IDs first.** Proposed prefixes from the report §12.1: `VND` (vendors), `VIS` (visitors and gate), `MLR`
  (mailroom), `PMT` (permits), `PRC` (procurement), `MTR` (metering), plus `BR-VND`, `BR-VIS`, … for business rules.
- **Until IDs exist**, names start with the placeholder `SV-<pack>` and a CI check refuses `SV-` prefixes after the
  BRD rename date (the earlier study's `VX-` pattern).
- Examples:
  - `it('BR-VIS-03 (T-V07): a handover code locks the parcel after exactly 5 wrong attempts', …)`
  - `it('BR-VIS-05 (T-V09): a replayed partner request creates no pass', …)`
  - `describe('PMT-02 move-out permit dues check', …)`
  - `describe('@isolation NFR-08 VIS gate device of property P1 sees nothing of P2', …)`
  - `it('BR-VND-01 (G6): collecting_entity.relationship_code admits no vendor', …)`
  - `it('MTR-04 @concurrency (T-V29): the same readings file imported twice at once makes one batch', …)`

---

## 3. Test pyramid per pack

Counts are rough planning numbers per pack, not targets. "Domain" = pure Vitest in `packages/domain/<ctx>`.

| Pack (report §12) | Domain (unit) | Application (unit with fakes) | Integration (Testcontainers) | Contract | E2E | Perf |
|---|---|---|---|---|---|---|
| **G guard work** | — | — | Schema/catalogue tests (G6, G7) | Source scans and dependency-cruiser (G1–G5), OpenAPI lint (G8) | — | — |
| **Permit v0** (`estate-ops`) | Permit state machine (one test per legal and illegal transition), rule evaluation (hours, notice days, midnight crossing), maker-checker policy (shared-kernel approval) | Use cases with fake `AccountStandingQuery`, fake clock | Endpoints (happy, validation, permission, isolation), fee-event consumer idempotency, lift-slot race, permit QR resolve | Events kebab-case, allowlist; G3 binding test (`estate-ops` binds only `AccountStandingQuery`) | E2E-SV01 | — |
| **Developer handover** (full permits) | Process manager steps, compensations, aggregate versions, deposit decision | Saga handlers re-read state | Out-of-order and duplicate events, `invoice.reopened` compensation, VX-10a deposit lot, document pipeline | Origin keys (R2-F15) | E2E-SV02 | — |
| **Register** (`vendors`) | Approval states, document validity, suspension with review date, related-party rule (P4), essential-access rule | Expiry reminder use cases on clock | Org-scoped grants (`subject_org_id`), external roles not counted as staff, document pipeline, `ps_system` reminder fan-out | Allowlist; G8 lint on `vendors` tags | E2E-SV07, SV08, SV14 | — |
| **Gate, daily help, mailroom** (`visitors`) | Pass validity in property TZ, token generation and verification (hash, entropy, non-sequence), handover lockout, rule kinds (no standing predicate), sensitive labels, anomaly rules, offline event re-evaluation | Check-in, batch ingest, handover with fakes | Gate-device credential and PIN, rate limits, concurrency harness (§5), partitioned `gate_event`, retention sweeper, partner webhook | Allowlist; `SecretMessageCommand` only; no phone fields in guard responses | E2E-SV03..SV06, SV15 | PERF-SV01..05 |
| **Club** (vendor bookings) | Vendor booker kinds, prime-time caps, series | Caps on clock | Bookings E2E-07 harness re-run with vendor bookers | Roster never returned to vendors | E2E-SV13 | — |
| **Property income** | Revenue share vs minimum guarantee, declaration immutability | Licence schedule publishing | Full Receivables BR-MNY concurrency suite re-run; vendor party CHECK; `invoice_guard` fail-closed schema test (R2-F08) | G4 effect-class map | E2E-SV09, SV10 | PERF-SV07 |
| **Utilities** | Slab tariffs, monotonic readings, anomaly thresholds, missing-reading policy per line | Import use case | Import concurrency, run snapshot covers readings (`PREVIEW_STALE`) | `*Qty`/`*Units` allowlist | E2E-SV11 | PERF-SV06, SV07 |
| **Institution / procurement** | SoD matrix per transition, three-quote rule, three-way match | Export builder (idempotent GUIDs) | No `receivables` writes; export audit | G7 (`recorded_*_minor` only) | E2E-SV12 | — |
| **Cross-cutting** | Retention class evaluation, legal hold | Sweeper fan-out | Sweeper isolation, redaction per context, AV pipeline | PII allowlist per context | — | — |

---

## 4. Isolation (NFR-08, release blocker)

All tagged `@isolation`. Two tenants ("Demo Estates" and the synthetic "Isolation Holdings") with twin records and
overlapping external references (same vendor GSTIN-shaped synthetic value, same worker display name, same partner
request id) so every cross-tenant attempt has a target.

### 4.1 Every new endpoint

For each `vendors`, `visitors`, `estate-ops`, `integrations` endpoint (and each extended bookings/receivables/
identity endpoint): cross-tenant and cross-property read, update, delete and list → **404** (never 403), with the
attempt logged (BR-ACC-01). A generated test matrix iterates the OpenAPI document by tag so a new operation without
an isolation case fails CI (pattern: assert every operation id appears in the matrix).

### 4.2 Vendor across tenants and across vendors

| Case | Expectation |
|---|---|
| Vendor supervisor with grants in tenants A and B, token for B | Nothing of A in API, notification centre, search, exports (T-V12, T-V13) |
| Same human worker enrolled in A and B | Two `pass_holder` rows, two subject keys; erasure in A leaves B intact; no query in B can return A's id |
| Vendor A supervisor in property P reads vendor B's workers, passes, documents, work orders in P | **404** with audited denial (`subject_org_id`, `own_vendor`, R2-F05) |
| `VENDOR_*` external role in staff audiences, plan-limit counts, `/me` flows | Excluded (R2-F06); role × audience table test |
| Suspension in tenant A | Invisible in B (T-V18) |
| Copy-on-consent (only if `vendors.cross_tenant_copy` is ever built) | Copies only after consent recorded in the target tenant; negative test without consent copies nothing; job names both tenants |

### 4.3 Organisation-scoped and device-scoped grants

| Case | Expectation |
|---|---|
| Gate-device credential for P1 | Reads nothing of P2 in the same tenant; `app.property_id` set from the device |
| Gate-device credential on resident search, member list, balances, standing | 403 |
| Expired external grant (`expires_at` passed on the injected clock) | 401/403 on next request; sessions for that tenant end |
| Platform-suspended vendor user | All sessions revoked in every tenant |

### 4.4 Worker jobs (each opens its transaction with the payload's tenant and property)

Document-expiry reminders; grant-expiry sweep; pass-expiry sweep; retention sweeper per class; aggregator inbox
consumer; offline-batch ingest; meter-import processor; AV scan and EXIF job; permit liveness sweeper; suspension
review-date job; licence schedule publisher. Test per job: a payload for tenant A cannot read or write B; a payload
with a missing or garbage tenant fails closed.

### 4.5 `ps_system` paths (one test each)

| Path | Test |
|---|---|
| Scheduler fan-out for reminders, expiries, retention | Only enumerates tenants and enqueues; per-tenant work runs as `ps_app` (assert `current_user` inside the job) |
| Partner-callback re-match (ADR-0018 addendum C pattern), if used for platform-level partners | Names one tenant per match; unmatched never leaks across |
| Copy-on-consent (if built) | Two-tenant test plus negative |
| Partner webhook path | Holds **no** `ps_system` pool (ADR-0016 shape): source-scan test like `webhook-path-boundary.test.ts` |

---

## 5. Concurrency harness additions

All tagged `@concurrency`; Testcontainers for correctness, k6 for load. Each case runs ≥ 20 parallel clients unless
stated.

| ID | Case | Expectation |
|---|---|---|
| CC-SV01 | Same pass checked in at two gates at once | One `checked_in` transition; the second event is recorded and flagged (T-V01) |
| CC-SV02 | Same offline batch posted twice and while the device is online | No duplicate `gate_event` (`client_event_id` UNIQUE); same response for the same `Idempotency-Key` |
| CC-SV03 | Same parcel handed over twice at once | One handover; the other 409 `INVALID_STATE` |
| CC-SV04 | 10 parallel wrong handover codes | Lock at exactly 5 attempts; counter never exceeds 5 |
| CC-SV05 | Keypad brute force from 3 devices | Per-device and per-pass limits both enforced; 429 then lockout |
| CC-SV06 | Permit approval by two approvers at once | One transition; the other 409 `VERSION_CONFLICT` |
| CC-SV07 | Requester approves own permit or own bill in a race with a second approver | Maker-checker refuses the requester regardless of order |
| CC-SV08 | Lift or loading-bay slot for permits, 50 clients (E2E-07 pattern) | One winner (exclusion constraint) |
| CC-SV09 | Permit fee event delivered twice and as a v1/v2 pair | One invoice (origin key partial unique, R2-F15) |
| CC-SV10 | Deposit decision (full permits): release and deduction submitted together | One outcome; SoD enforced; ledger recomputation equals stored balance (BR-MNY-04) |
| CC-SV11 | Licence invoice run with vendor accounts, run twice and resumed after a crash | No duplicates; gapless numbers (BR-BIL-01, BR-MNY-05) |
| CC-SV12 | Same meter-readings file imported concurrently | One batch; the other idempotent |
| CC-SV13 | Readings imported while a utility run preview is open | Run confirm fails `PREVIEW_STALE` |
| CC-SV14 | Aggregator duplicate requests (same partner request id) | One pending request |
| CC-SV15 | Pass revoked while a check-in is in flight | Either refused or recorded then flagged; never a silent success after revoke commit |
| CC-SV16 | Household link created twice for the same worker and unit | One active link (exclusion on active links) |
| CC-SV17 | Two staff suspend and reinstate the same vendor concurrently | One wins; version conflict for the other; audit has both attempts |

---

## 6. Guard contract tests G1–G8

The guards land before any vendor code. Each is shown red against a fixture file in a test-only directory
(`test/fixtures/guard-violations/`) and green on the real tree.

**G1: no vendor-side source imports Receivables.**

```ts
// packages/config/test/guard-g1-no-receivables.test.ts (proposed)
const VENDOR_SIDE = ['vendors', 'visitors', 'integrations', 'estate-ops'].flatMap((ctx) => [
  `packages/domain/${ctx}/src`, `packages/application/${ctx}/src`, `packages/infrastructure/${ctx}/src`,
  `apps/api/src/modules/${ctx}`, `apps/worker/src/${ctx}`,
]);
it('BR-VND-xx (G1, T-V23): no vendors, visitors, integrations or estate-ops source imports any receivables spec', () => {
  const offenders = VENDOR_SIDE.filter(exists).flatMap(sourceFiles).flatMap((f) =>
    importsOf(f).filter((s) => /receivables/.test(s)).map((s) => `${rel(f)} -> ${s}`));
  expect(offenders).toEqual([]);
});
// plus a dependency-cruiser `forbidden` rule in .dependency-cruiser.cjs with the same paths
```

**G2: Receivables' published surface split.**

```ts
it('G2: application-receivables/public.ts exports only query interfaces (no *Command, *Checkout, *Payments, *Settlement)', () => {
  const names = exportedNames('packages/application/receivables/src/public.ts');
  expect(names.filter((n) => /Command|Checkout|Payments|Settlement|Order/.test(n))).toEqual([]);
});
it('G2: only composition/bookings.ts (api and worker) imports application-receivables/public-commands', () => {
  const importers = allSourceFiles().filter((f) => importsOf(f).some((s) => s.endsWith('/public-commands')));
  expect(importers.map(rel).sort()).toEqual(['apps/api/src/composition/bookings.ts', 'apps/worker/src/composition/bookings.ts']);
});
```

**G3: one composition file per context, with a binding test.**

```ts
it('G3: composition/{vendors,visitors,integrations}.ts import nothing from application-receivables', …);
it('G3 (T-V19): composition/estate-ops.ts binds exactly AccountStandingQuery from receivables public.ts', () => {
  const c = buildEstateOpsComposition(fakeDeps());
  expect(Object.keys(c.receivablesPorts)).toEqual(['accountStanding']);
});
it('G3 (T-V19): composition/visitors.ts binds no AccountStandingQuery (essential-access rule)', …);
```

**G4: Receivables consumer table is a declared effect-class map.**

```ts
it('G4: every receivables consumer is declared with an effect class', () => {
  const registered = registeredReceivablesConsumers();            // read from the worker registration
  expect(registered.map((c) => c.eventType).sort()).toEqual(Object.keys(RECEIVABLES_CONSUMER_MAP).sort());
});
it('G4: no vendors.*, visitors.* or integrations.* event drives a receivables effect', () => {
  expect(Object.keys(RECEIVABLES_CONSUMER_MAP).filter((t) => /^(vendors|visitors|integrations)\./.test(t))).toEqual([]);
});
it('G4: estate-ops events map only to draft_or_autopost_by_receivables_rule or assignment_only', …);
```

**G5: gateway order creation is reachable only from online payments and booking checkout.**

```ts
it('G5: PaymentGateway.createOrder and the gateway vault are referenced only from the allowlisted files', () => {
  const refs = grepSources(/createOrder\(|gateway-vault|razorpay-gateway/);
  expect(refs.map(rel).filter((f) => !G5_ALLOWLIST.some((a) => f.startsWith(a)))).toEqual([]);
});
```

**G6: schema pins (SQL catalogue test, Testcontainers).**

```ts
it('G6 (BR-VND-xx): payment.purpose CHECK admits exactly {invoices, booking}', async () => {
  expect(await checkValues('receivables', 'payment', 'purpose')).toEqual(['booking', 'invoices']);
});
it('G6: collecting_entity.relationship_code admits no vendor code', async () => {
  expect(await checkValues('receivables', 'collecting_entity', 'relationship_code'))
    .toEqual(['affiliate_counsel_approved', 'developer_agency', 'institution', 'owner_association']);
});
it('G6: number_series.series kinds are pinned; any widening migration header cites an ADR', …);
```

**G7: no money-movement columns outside Receivables.**

```ts
it('G7 (T-V23): no column outside receivables matches gateway_|order_id|payout|commission|settlement|wallet', async () => {
  const rows = await sql`SELECT table_schema, table_name, column_name FROM information_schema.columns
    WHERE table_schema NOT IN ('receivables','pg_catalog','information_schema')
      AND column_name ~ '(gateway_|order_id|payout|commission|settlement|wallet)'`;
  expect(rows).toEqual([]);
});
it('G7: every *_minor column outside receivables is named recorded_*_minor', …);
```

**G8: OpenAPI lint.**

```ts
it('G8: no operation tagged vendors, visitors or integrations has checkout, order or pay semantics', () => {
  const ops = operations(openapi).filter((o) => o.tags.some((t) => ['vendors', 'visitors', 'integrations'].includes(t)));
  expect(ops.filter((o) => /checkout|order|pay(?!load)/i.test(o.operationId + o.path))).toEqual([]);
});
it('G8: no response schema on those tags has a property matching secret|credential|keyId|amountMinor (except recorded*Minor)', …);
it('G8 (T-V23): the vendor payment handle schema has only {kind, displayValue}; no amount or reference', …);
```

Guards run in `pnpm arch:check` (G1–G3, G5), `pnpm test` (G2, G4, G8) and `pnpm test:int` (G6, G7).

### 6.1 Other contract tests

- **PII allowlist** (OQ-341/OQ-345) extended to every `vendors`, `visitors`, `estate-ops`, `integrations` event and
  webhook schema; suffixes gain `*Qty` and `*Units` (integers).
- **Vocabularies are data:** categories, document types, rule kinds and permit kinds are never `z.enum` in
  published contracts (oasdiff stays green when a tenant adds a code).
- **Event names:** `EVENT_TYPE_RE` (kebab-case) test over the new catalogue (R2-F11).
- **Guard responses:** no `phone`, `mobile`, `email`, `lastName`, `members[]` fields in any gate-device response
  (T-V06, T-V27).
- **Partner webhook:** signature, timestamp window, nonce reuse, unknown connection → fixed error codes.

---

## 7. Simulated-clock tests

All use the injected `Clock` and run in the property timezone (Asia/Kolkata in the seed, plus one property in a
non-IST zone to catch UTC assumptions), including windows that cross midnight.

| ID | Case | Expectation |
|---|---|---|
| CLK-SV01 | Daily-help pass schedule 06:00–10:00 | Check-in at 05:59 refused, 06:00 accepted, 10:01 refused |
| CLK-SV02 | Night-shift pass 22:00–06:00 | Valid across midnight; date in the property TZ |
| CLK-SV03 | Delivery pre-approval expiry | Expires at window end; no check-in after |
| CLK-SV04 | Handover-code expiry and parcel ageing | Escalation at the configured offsets; code invalid after collection or return |
| CLK-SV05 | Document expiry reminders at −60/−30/−7 days (configurable) and lapse warning | One reminder per offset; idempotent across worker restarts |
| CLK-SV06 | External grant `expires_at` | Access ends at the instant; session refresh refused |
| CLK-SV07 | Suspension review date | Auto-lapse or reminder per rule; never silent extension |
| CLK-SV08 | Permit window across midnight in property TZ; reminder the day before | Window and reminder computed in property TZ |
| CLK-SV09 | Permit stuck in a waiting step past its SLA | Liveness sweeper alerts once |
| CLK-SV10 | Retention per class (security model §13) | Each class purged or shredded on its day; legal hold suspends; summary audit written |
| CLK-SV11 | Worker de-link + 90 days | Subject key shredded unless another active link exists |
| CLK-SV12 | Offline maximum age | Device refuses offline checks after the configured age |
| CLK-SV13 | Revocation propagation | Revoke at T; next online check-in after T refused |
| CLK-SV14 | Meter period close; late reading | Late reading after preview → `PREVIEW_STALE` |
| CLK-SV15 | Data-principal request SLA | Reminder before the due date; overdue alert |
| CLK-SV16 | Partner request replay window | Request outside the timestamp window refused |

---

## 8. E2E journeys E2E-SV01..SV15

Existing E2E-01..10 and the earlier E2E-V01..V15 stay. IDs are proposals, renumbered at BRD revision. All start from
the seed (§9), run in Chromium at **360 px and 1280 px** with axe and keyboard checks, and run on staging under the
I8 rule. Packs: P permit v0, DH developer handover, R register, G gate, C club, I property income, U utilities, E
institution.

| ID | Journey and steps | Key assertions | Pack |
|---|---|---|---|
| E2E-SV01 | **Move-in permit (v0).** Resident requests a move-in (dates, crew count, contractor org) → dues check passes → manager approves (requester ≠ approver) → lift slot booked with BKG-12 day deposit → fee event → Receivables drafts the ad-hoc invoice, staff posts it → resident pays (gateway fake) → receipt → front desk "today's permits" shows it → printed permit QR resolved by front desk → deposit released → notices sent | No `estate-ops` write to `receivables` (outbox only); permit QR carries a UUID, never a number; requester cannot approve; isolation of the consumer; notices queued once | P |
| E2E-SV02 | **Renovation permit with long-lived deposit.** 60-day permit → deposit held (VX-10a) → inspection with a photo (AV released, EXIF stripped) → damage deduction by a second approver → deposit balance released to advance credit → cheque bounce on the fee invoice → `invoice.reopened` → permit `suspended` | Ledger recomputation equals stored balance; stored photo has no EXIF; compensation runs once; versions ignore stale events | DH |
| E2E-SV03 | **Daily-help onboarding and gate entry.** Household adds a worker → notice attestation in the worker's language → verification status only (an Aadhaar-shaped value is refused) → linked to two units with schedules → property approves → QR printed → guard check-in at 07:00 on the low-end profile → household sees attendance → one link revoked, then the other → simulated clock + 90 days → record shredded, events keep ids | 422 on Aadhaar-shaped input; token not in any table in clear; guard screen shows unit code and first name only; after shred, name reads "erased"; audit rows unchanged | G |
| E2E-SV04 | **Offline gate (only if V9 = yes).** Network drops → check-ins queued and signed → a pass is revoked meanwhile → reconnect → batch posted → resent batch | Revoked entry stamped `offline_revoked_late` and alerted; resend adds nothing; device past maximum age refuses | G |
| E2E-SV05 | **Delivery pre-approval and aggregator request.** Signed partner request → pending → household confirms → time-boxed pass → check-in → expiry; replayed request; unconfirmed request; bad signature | Replay creates no pass; unconfirmed expires; bad signature → 401 and alert; no rider phone stored | G |
| E2E-SV06 | **Parcel handover.** Intake by front desk → code sent through `SecretMessageCommand` → 5 wrong codes lock → staff unlock (audited) → designated member collects with the right code → ageing escalation on the simulated clock for a second parcel | Code absent from every table, log and outbox; lock at exactly 5; audit actor = guard + device | G |
| E2E-SV07 | **Vendor register and document expiry.** Vendor created (related-party flag disclosed) → PSARA licence uploaded and released by the scan; EICAR file rejected → reminders at the configured offsets → lapse warning → suspension with reason code and review date → right of reply → appeal → reinstated | Rejected file never downloadable; suspension without review date → 422; related vendor gets no badge without association approval | R |
| E2E-SV08 | **Multi-tenant vendor user.** Security-agency supervisor with grants in two tenants → MFA required → requests a worker pass (cannot issue) → nothing of tenant A visible in B → grant expires on the simulated clock → platform suspend | Supervisor POST of an active pass → 403; cross-tenant 404s; sessions end on expiry and suspend | R |
| E2E-SV09 | **Kiosk licence invoice.** Vendor party with GSTIN → licence schedule published → monthly run includes the vendor account with correct place-of-supply tax → vendor pays online on the property's gateway → receipt → TDS receivable recorded | Vendor is a payer, never a collecting entity (G6); gapless numbers; NN 9 | I |
| E2E-SV10 | **Revenue-share concession.** Turnover declaration → maker-checker → invoice for the higher of share and minimum guarantee → declaration edit attempt | Edit of a used declaration → 409 `INVALID_STATE` | I |
| E2E-SV11 | **Metered electricity bill.** CSV readings import (duplicate import idempotent; a rolled-back reading held) → slab tariff as data → utility run → invoice lines with quantity and rate, pure-agent treatment → no-profit-no-loss statement reconciles to the bulk bill | One batch; held reading blocks only its line; statement totals reconcile | U |
| E2E-SV12 | **AMC bill register and export.** Contract → bill captured → three-way match → committee approval (SoD) → Tally/Zoho export | No `receivables` row and no `payment` row; export audited; second export with the same content is idempotent (stable GUIDs) | E |
| E2E-SV13 | **Trainer recurring batch.** Vendor books a weekly room series with a prime-time cap → room-rental invoice to the vendor → guardian enrols a child | Trainer sees a count only, never a roster or minor ids; cap enforced | C |
| E2E-SV14 | **Cross-tenant vendor isolation, worker side.** The same agency serves tenants A and B; reminders, retention sweeps, the aggregator inbox and exports run for both | Nothing crosses; jobs run as `ps_app` per tenant; copy-on-consent (if built) only after consent | R, G |
| E2E-SV15 | **Worker data-principal request.** Worker asks the property for access → staff open the request → export of the worker's own attendance (audited, purpose-coded) → erasure | Key shredded, gate events keep ids, audit unchanged; export contains no household data beyond unit codes | G |

---

## 9. Performance (k6 profiles, NFR-01 extended)

Proposed location `apps/api/perf/k6/`; run on staging (O-12) and on a sized local stack for regressions. Server-side
targets are p95 on the API; device targets use a throttled-3G, 4× CPU-slowdown profile.

| ID | Profile | Load | Target (proposal) |
|---|---|---|---|
| PERF-SV01 | **Morning gate peak, one large society** | 2,000 entries an hour 06:30–09:30, bursts of 5 a second at shift change, 4 gates, 8 devices | Check-in p95 < 300 ms server-side; scan-to-result < 1.5 s on the low-end profile; error rate < 0.1% |
| PERF-SV02 | **Platform peak** | 300 large societies at once: about 170 check-ins a second sustained, 500 a second burst for 60 s | Error rate < 0.1%; no outbox lag growth (gate events are domain rows, not outbox); DB CPU < 70% |
| PERF-SV03 | **Revocation under peak** | Revoke 100 passes during PERF-SV01 | Effective at the next online check-in; offline devices within the maximum cache age |
| PERF-SV04 | **Mailroom festive peak** | 500 intakes an hour per society, 50 societies | Notification queued < 5 s; delivered per COM targets |
| PERF-SV05 | **Offline resync storm** | 50 devices reconnect at once with 200 events each | All batches accepted idempotently within 2 min; no duplicate events |
| PERF-SV06 | **Meter import** | 5,000 units, one file | < 2 min; idempotent on rerun |
| PERF-SV07 | **Licence and metered invoice run** | 5,000 units including vendor accounts | Within NFR-02 (< 10 min); gapless numbers |
| PERF-SV08 | **Guard UI cold start** | Low-end device lab profile | < 3 s to a usable scan screen |
| PERF-SV09 | **Partner flood** | One partner at 10× quota | 429 for the partner; other properties' p95 unchanged |

---

## 10. Accessibility and low-end device testing

- **axe** on every new screen at 360 and 1280 px; zero serious or critical violations; keyboard-only path for every
  staff and resident flow (CLAUDE.md §16).
- **Guard UI:** icon-first, large targets (≥ 48 px), high contrast for outdoor glare, one action per screen, no
  free-text entry in the main path, audio or haptic result cue; strings externalised with at least two regional
  language packs in the pilot (Hindi plus the pilot state's language).
- **Device lab** (R3 §5.5): real low-end Android devices (2–3 GB RAM, Android Go class, older Chrome WebView),
  throttled 3G and intermittent network; a cloud device farm is an approved download decision for the owner. Run the
  E2E-SV03, SV05 and SV06 guard steps on the lab per release.
- **Field acceptance:** usability sessions with guards in the 3–5 discovery societies before design freeze; success
  = unaided check-in in < 10 s for a first-time guard.
- **Worker notice:** printable notice legible at A5 and readable aloud (plain language), checked with the pilot
  societies.

---

## 11. Test data and seed additions

All synthetic, added to `apps/api/scripts/seed-core.ts` behind module flags so the MVP seed is unchanged when the
modules are off.

| Addition | Contents |
|---|---|
| Vendors in "Green Meadows" | 6 vendor organisations: security agency (PSARA document, expiring in the test window), housekeeping agency, lift AMC, pest control, a sole-proprietor plumber (C3 contact), a related-party vendor (developer affiliate, P4) |
| Vendors in "Meadows Club" | A trainer, a coaching centre, a café concessionaire (revenue share and minimum guarantee), a stall vendor |
| Pass holders | 40 synthetic workers: maids, cooks, drivers, a home nurse (sensitive category), a tutor; 10 linked to two units; 2 with photos (flag on in one property only); 1 suspended with a review date |
| Gate | 2 gates, 3 enrolled devices (one revoked), 4 guard roster entries with PINs from a test generator |
| Mailroom | 20 parcels in various states, one locked |
| Partners | One synthetic aggregator connection per property with a test secret generated at seed time (never committed) |
| Meters | 50 meters with 13 months of synthetic interval reads, one rollback, one spike |
| Users | One vendor supervisor with grants in both tenants; one per proposed external role |
| Second tenant | "Isolation Holdings" with the same shapes and overlapping synthetic external references |
| Identifiers | GSTIN-, PAN- and UAN-shaped values from the reserved generator (earlier study §2.2); mobiles from the reserved test range; no Aadhaar-shaped values except in negative tests |
| Documents | Synthetic PDFs and JPEGs with embedded fake EXIF GPS (to prove stripping); the EICAR test string (never a real sample) |

---

## 12. Exit criteria per pack

A pack exits only with every listed item green in CI and on staging, plus CLAUDE.md §16 for each requirement.

| Pack | Exit criteria |
|---|---|
| **G guard work** | G1–G8 green and shown red against the violation fixtures; `public.ts` / `public-commands.ts` split merged; composition files per context with binding tests; fail-closed `invoice_guard` with its schema test |
| **Permit v0** | E2E-SV01; CC-SV06, 07, 08, 09; CLK-SV08, 09; isolation on every endpoint and the fee consumer; G3 binding test for `estate-ops`; flag `permits` off by default and tested off |
| **Developer handover** | E2E-SV02; CC-SV10; BR-MNY suite re-run; document pipeline (AV, EXIF, allowlist) green; process-manager out-of-order tests |
| **Register** | E2E-SV07, SV08, SV14; organisation-scoped grant 404 tests; external roles excluded from staff counts; CLK-SV05, 06, 07; redaction and allowlist tests for `vendors`; AV backlog alert wired |
| **Gate, daily help, mailroom** | E2E-SV03, SV05, SV06, SV15 (SV04 if V9 = yes); CC-SV01..05, 14..16; CLK-SV01..04, 10..13, 16; PERF-SV01..05, 08, 09 on staging; device-lab run; essential-access domain test; **99.9% measured for a quarter, runbooks O-01..O-04 written and drilled (risk register §2)** |
| **Club** | E2E-SV13; E2E-07 harness re-run with vendor bookers; roster-never-to-vendor test; CAP-03 done for child-facing classes |
| **Property income** | E2E-SV09, SV10; CC-SV11; BR-MNY concurrency suite in full; G4 and G6 green; PERF-SV07 |
| **Utilities** | E2E-SV11; CC-SV12, 13; CLK-SV14; PERF-SV06, 07; CA ruling on pure agent recorded |
| **Institution / procurement** | E2E-SV12; SoD test per transition; G7 green; export idempotency |
| **Cross-cutting** | Retention sweeper isolation and CLK-SV10; log-redaction test per new context; PII allowlist per new event schema; data-principal request flow (CLK-SV15) |

---

## 13. Definition-of-done additions (CLAUDE.md §16)

- Each vendor-layer requirement names its threat ids (T-V) and the tests that verify them.
- Each new table: RLS ENABLE and FORCE, appears in the isolation suite with rows in both tenants.
- Each new event: allowlist test, kebab-case name, consumer idempotency test.
- Each new secret-bearing field: redaction test and absence-from-storage test.
- Each new upload path: goes through the document pipeline (no direct signed upload to a released prefix).
- Each new guard-facing screen: device-lab pass and axe at 360 px.
