# Test strategy — vertical expansion

2026-12-13 · research artifact · **descriptive, non-binding**

> Starting strategy for capability themes CAP-01..CAP-18 if the business says Go and the BRD revision assigns
> requirement IDs. It applies CLAUDE.md §13 unchanged and extends it for the new risks. Source: R3 §5–7, adopted
> by [03-cross-functional-review.md](../03-cross-functional-review.md) (R3-F16, R3-F17). Threat ids (T01–T23),
> controls (CH-, VB-) and ADR drafts (VX-01..18) refer to [security-privacy-model.md](security-privacy-model.md).

---

## 1. Principles

1. **CLAUDE.md §13 unchanged:** Vitest unit at ≥ 80% line coverage of domain; Testcontainers with real
   PostgreSQL 16 and Redis plus Supertest; Playwright; k6; oasdiff; axe. No database mocks in integration tests;
   provider fakes only at the adapter boundary.
2. **Naming.** Until IDs exist, names start with the theme placeholder (`VX-CAP-08: one payout under double
   approval and retry`). The BRD revision renames them to the new IDs; a CI check refuses `VX-` prefixes after
   the rename date.
3. **Each theme's BRD requirement names its concurrency, isolation and simulated-clock tests** (R3-F16). A
   requirement without them is not ready for an iteration plan.
4. **Isolation suite derives schemas from `pg_namespace`** (OQ-344), so every new schema (`leasing`,
   `allocation`, `compliance`, `maintenance`, `visitors`, `integrations`) is covered automatically.
5. **Every `ps_system` path names an explicit tenant** and has its own isolation test (NN3).
6. **Synthetic data only** (NN14). Identifiers follow reserved patterns (§2.2).
7. **Receivables concurrency suite (BR-MNY) re-runs in full** on every Receivables theme; each theme on the
   critical path (CAP-10 → 09 → 07 → 08 → 04 → 05 → 06) reopens it.

---

## 2. Synthetic seed

### 2.1 New properties under "Demo Estates"

Existing seed (tenant "Demo Estates", properties "Green Meadows" and "Meadows Club", 6 amenities, 2 fee plans,
one user per role) stays as is. Each new property is added only with its template's BRD requirement.

| Property | Template / wedge | Contents (all synthetic) |
|---|---|---|
| Meadows Co-Living | Adult housing (1a) | 2 floors, 40 rooms × 3 beds (bed = billable unit, room = container); 100 adult residents; monthly rent + mess + utilities heads; 12A-eligible and non-eligible residents; 3 early exits before 90 days; stay deposits; 2 refund payees (one with a bank-detail change in cooling-off) |
| Meadows Worker Dormitory | Adult housing (1a), employer-paid | 300 beds; one organisation payer (employer) with a billing profile and recipient GSTIN; dormitory occupancy kind `exclusive_per_unit` |
| Meadows Student Residency | Minors' hostel (1b) | 20 rooms × 3 beds; 6 minors with guardians, 1 custody-restricted guardian, 1 minor turning 18 within the test clock window, 1 split-payer pair |
| Meadows Nursing Hostel & Quarters | Institutional housing (2) | 2 collecting entities (trust and a services company), 2 collection routes; staff quarters with payroll-deduction export; guest house with 8 night-model rooms |
| Meadows Medical Plaza | MOB pack on R1 Commercial | 12 chambers, 2 equipment amenities, 1 lessee organisation with a TDS-deducting flag, 1 recurring weekly series |
| Meadows Hospital Campus | Hospital estate (3) | 2 collecting entities; 4 outlets with revenue share and minimum guarantee; quarters; hall; compliance register with 5 permits; 2 vendor technicians shared with the second tenant |
| Meadows Public School | School fees (4), **shadow only** | 300 students, sibling families, an RTE sponsor, a bank-loan sponsor, a split-payer pair, 3 instalment schedules, concessions; used for discovery and shadow runs, never live money (R1 §5) |
| Meadows University | University (5), k6 scale | 30,000 members, 12,000 beds, 4 collecting entities, 10,000-applicant allotment round |

**Second tenant for isolation:** a synthetic tenant (for example "Isolation Holdings") with one property per
new template, the same shapes and overlapping external references, so every cross-tenant test has a twin
record to attempt.

### 2.2 Identifier patterns

- PAN, GSTIN, admission, enrolment, APAAR-like references, bank account and IFSC values come from a reserved,
  documented generator. They are structurally plausible only where a validator requires it and are never copied
  from real entities. The pattern and its rationale live with the seed code.
- No Aadhaar-shaped values anywhere, except negative tests that must be rejected (VB-09).
- Names come from a fixed synthetic list; mobiles from a reserved test range used by the existing seed.

---

## 3. Per-theme test plan

Columns: **U** unit (domain, pure) · **I** integration (Testcontainers) · **Iso** isolation (API, worker,
`ps_system`) · **C** concurrency (`pnpm test:concurrency`) · **Clk** simulated clock · **K** contract
(oasdiff, PII allowlist, event schema) · **E2E** journey (§4) · **P** performance (k6).

### CAP-01 Templates and vocabularies as data (VX-01, VX-02)

- **U:** registry validation; capability flags drive behaviour (`billable`, `container`, `exclusive_per_unit`,
  `can_be_primary`); a lint rule refuses literal vocabulary comparisons outside tenancy provisioning.
- **I:** a template version change does not alter an existing property (`hasUnits` and `defaultChargeHeads`
  from the copy, OQC-01); `hasUnits` patch refused once the property has units, members or accounts; settings
  patch validated per key type; parent-unit cycle refused (OQC-02); container units never billed and never
  "no plan" exceptions; plan limits count billable units only.
- **Iso:** registry rows platform-read-only or tenant-scoped as designed.
- **K:** oasdiff green for request widening; response enums unchanged; companion `…Code` fields round-trip
  unknown values; legacy enum maps unknown to `other`.
- **E2E:** V01.

### CAP-02 Person model: dependents and relationships (VX-03)

- **U:** relationship rules; custody visibility function (every flag combination); dependent without contact;
  `is_minor` derivation from the sealed birth date in the property timezone.
- **I:** restricted guardian → 404 on child, invoices, receipts, bookings, notices; join request naming a
  dependent refused; cross-guardian receipt read → 404; sessions revoked on restriction.
- **Iso:** relationship reads batched by member ids; the majority-transition job (`ps_system` fan-out) touches
  one tenant per job.
- **C:** two staff linking the same guardian concurrently → one link (exclusion on duplicate overlapping
  relationship).
- **Clk:** majority transition at 00:00 property time on the 18th birthday; leap-day birthday (29 Feb) rule.
- **K:** dependents have no mobile or email fields in `/me` payloads.
- **E2E:** V07, V08.

### CAP-03 Consent and children's data (VX-04)

- **U:** consent state machine per purpose and version; withdrawal semantics.
- **I:** no announcement or WhatsApp without consent (extends OQ-330); withdrawal moves queued
  non-transactional messages to `cancelled`; a child is never a non-transactional recipient; 1b property
  activation refused without consent text (CH-13).
- **Iso:** consent-expiry sweeper; consent ledger reads per tenant.
- **C:** withdrawal racing a 5,000-recipient fan-out → no send after the withdrawal commit.
- **Clk:** consent expiry and re-consent reminders.
- **K:** open/click tracking absent from provider requests for child recipients (OQ-376 override, CH-08);
  consent ledger has no UPDATE or DELETE grant for `ps_app` (grant test).
- **E2E:** V08.

### CAP-04 Payer model (VX-05, VX-09)

- **U:** allocation order across accounts; split-payer shares in basis points summing to 100%; verified vs
  declared payer label.
- **I:** sponsor scoped to earmarked accounts; billing profile (recipient GSTIN, sealed legal name, state);
  grouped order fans out N payments and N receipts in one transaction; bounce reverses all N.
- **Iso:** sponsor service account across tenants; payment-link endpoint shows first name and amount only.
- **C:** two guardians paying overlapping sibling sets at once; duplicate webhook for a grouped order
  (BR-PAY-02, idempotent on the group's gateway payment id); lock order gate → accounts ascending → payments →
  invoices → receipt series last.
- **K:** numbers never in payment links (NN8); payer label on the receipt snapshot.
- **E2E:** V06, V07, V15.

### CAP-05 Billing calendar and instalments (VX-07, VX-08)

- **U:** stored periods; instalment shares summing to 100% with BR-MNY-02 rounding; pro-rata per period; FY of
  a document from the issue or posting day.
- **I:** several schedules per account; BR-BIL-02 resolution per schedule; OQ-72 no-overlap per (account,
  schedule); default schedule reproduces today's behaviour exactly (golden-file test against the I4 suite).
- **Iso:** instalment and term schedulers.
- **C:** two instalment runs on overlapping schedules → no duplicate demand; crash mid-run resumes
  (BR-BIL-01, NFR-02).
- **Clk:** academic year ≠ FY rollover (June start, April numbering); instalment due dates; `is_overdue` per
  schedule.
- **K:** the feature flag for a second schedule cannot be enabled before the contract migration applied.
- **E2E:** V06. **P:** 30,000-account run (§6).

### CAP-06 Rating bases

- **U:** revenue share with minimum guarantee; slabs; metered utilities; per-seat and per-bed.
- **I:** turnover declaration audited; late or missing declaration → minimum guarantee invoiced.
- **C:** late declaration racing an invoice run.
- **Clk:** declaration deadline.
- **E2E:** V04.

### CAP-07 Adjustments

- **U:** late-fee variants (per day, slab, cap); concession rules; credit-note arithmetic; discount line kind.
- **I:** approval with separation of duties; a credit note never edits a posted invoice (NN6); credit-note
  series gapless.
- **C:** concession approval racing an invoice run.
- **Clk:** late-fee day boundary in the property timezone; waiver window.
- **E2E:** V06.

### CAP-08 Deposits, refunds and money-out (VX-10)

- **U:** deposit liability; inspection deductions; refund slab calculators (UGC 2018 and 2024-25 variants,
  state coaching rules) as pure functions with per-institution configuration; refund state machine (one test per
  legal and illegal transition).
- **I:** SoD matrix, one permission test per forbidden combination; payee details write-only and masked; payout
  `paid` only on verified gateway webhook or matched bank-return line; failure releases the reservation; deposit
  balance equals ledger recomputation (BR-MNY-04).
- **Iso:** payout-confirmation poller (`ps_system`); refund endpoints.
- **C:** double approve and retry → one payout; refund racing a deposit deduction; batch generation twice → one
  file; duplicate gateway refund webhook.
- **Clk:** cooling-off after a bank-detail change; refund SLA timer alert at 70% of the window; gateway refund
  window expiry switches to bank refund.
- **K:** payee details never in logs or Sentry (scrub test with a canary value); batch hash checked on return.
- **E2E:** V02.

### CAP-09 Tax and document completeness (VX-11)

- **U:** IGST vs CGST/SGST by place of supply; bill of supply for exempt lines; 12A test (≤ ₹20,000 per person
  per month **and** ≥ 90 days) with early exit producing a supplementary taxable document via credit and debit
  notes; 5% fallback rate held as configuration, never a constant; TDS settlement instrument (no receipt for TDS).
- **I:** exempt and taxable lines split into the right document kinds and series; split CHECK
  `tax = cgst + sgst + igst AND (igst = 0 OR cgst + sgst = 0)`.
- **Clk:** FY boundary for TDS certificates; 90-day threshold crossing.
- **K:** PAN classified as PII (redaction test).
- **E2E:** V02, V03.

### CAP-10 Multiple collecting entities (VX-06)

- **U:** route selection by plan; plan line whose head defaults to another route refused.
- **I:** series per entity; gateway credential per entity; webhook resolves the credential that owned the order;
  advance from one route never settles another route's invoice.
- **C:** concurrent postings to two entities' series → each gapless (BR-MNY-05); entity change pending
  (`ENTITY_CHANGE_PENDING`, OQ-67) per route.
- **E2E:** V04.

### CAP-11 Lease and licence schedules (VX-12)

- **U:** escalation, lock-in, notice and renewal calendar.
- **I:** leasing publishes schedule events; only Receivables posts; consumer idempotent on event id.
- **Clk:** escalation effective dates; expiry alerts.
- **K:** `leasing.agreement.*` event schemas additive only.
- **E2E:** V04.

### CAP-12 Booking extensions (VX-14)

- **U:** recurrence expansion with conflict report; composite all-or-nothing; night range
  `[d1@checkin, dN@checkout + buffer)`; per-night pricing by night date.
- **I:** bill-to-account rolls into the next run (extends `0104` `add_to_invoice`); inventory-mode switch
  guarded by both contexts' "has future commitments" queries.
- **C:** recurring series vs single booking for the same slot; composite chamber + equipment against two
  bookers; nightly stays across midnight with hold expiry, 50 clients (E2E-07 pattern).
- **Clk:** series end dates; hold expiry.
- **E2E:** V03, V05.

### CAP-13 Allocation engine (VX-13)

- **U:** seeded ordering reproducible from the seed; pools; groups; offer → accept | lapse | conflicted.
- **I:** confirmed round immutable; `CreateOccupancyFromOffer` idempotent on offer id; residency exclusion is the
  final arbiter (conflict → next waitlisted).
- **Iso:** allotment-round scheduler.
- **C:** two offers racing for the last bed; accept racing lapse at the deadline; two staff confirming one round.
- **Clk:** offer lapse at the deadline.
- **K:** eligibility flags coded, no reason fields (VB-04).
- **E2E:** V09. **P:** 10,000 applicants under 5 minutes.

### CAP-14 Roles and access (VX-17)

- **U:** permission catalogue composition; node-subtree scope.
- **I:** a custom role cannot exceed the creator's level; SSO session tenant-scoped; vendor user with grants in
  A and B sees nothing of A in B context (API, worker notifications, in-app centre).
- **C:** SCIM deprovision racing a token refresh → session dead.
- **Clk:** grant expiry.
- **K:** SCIM and API tokens hashed, never returned after creation.
- **E2E:** V11, V12.

### CAP-15 Integration platform (VX-16)

- **U:** webhook signing and replay window; retry policy.
- **I:** service-account tenant resolution; inbound roster sync idempotent; roster drift report never deletes
  members.
- **Iso:** inbound integration webhook tenant lookup; outbound webhook relay; SCIM endpoint tenant resolution.
- **C:** duplicate and reordered roster events.
- **Clk:** subscriber auto-disable after repeated failures.
- **K:** **allowlist PII guard** on every integration and event schema (security model §5); SSRF suite:
  private, loopback, link-local, metadata, IPv6 ULA, DNS rebinding (resolve-then-connect to checked IP),
  redirect refused.
- **E2E:** V10.

### CAP-16 Estate operations (VX-15)

- **U:** register expiry; PPM schedules; ticket state machine.
- **I:** new contexts in the isolation suite automatically (OQ-344); rechargeable damage goes out as an event
  and Receivables drafts the invoice; passes never below building (VB-02); no free text from the HIS (VB-03).
- **Iso:** compliance-reminder scheduler.
- **C:** ticket assignment race.
- **Clk:** compliance-register reminders at −60 / −30 / −7 days.
- **E2E:** V12, V13.

### CAP-17 Portfolio and communications scale-out

- **I:** region admin sees only its properties; cohort audiences resolve ids only.
- **K:** regional templates render all merge fields; SMS DLT template ids validated.

### CAP-18 Non-functional envelope (VX-18)

- **P:** k6 30k profile (§6); RLS query plans captured at this size; snapshot paging beyond 500 ids.
- **I:** plan-limit meters (beds, students) count billable units only.

### 3.1 `ps_system` and worker isolation additions

Each named, each with an explicit tenant, each covered by `pnpm test:isolation`:

instalment and term schedulers; allotment-round scheduler; consent-expiry and majority-transition sweepers;
retention sweeper; compliance-reminder scheduler; payout-confirmation poller; SCIM endpoint tenant resolution;
inbound integration webhook tenant lookup; outbound webhook relay; leasing schedule publisher.

---

## 4. E2E journeys E2E-V01..V15

Existing E2E-01..10 and OPS-01..05 stay. IDs are proposals, renumbered at BRD revision. Refined from R3 §6 for
the C1 wedge order.

| ID | Journey | Proves | Wedge / wave |
|---|---|---|---|
| E2E-V01 | **Adult co-living onboarding**: template → rooms (container) → beds (bulk) → adult resident check-in; a non-primary overlapping occupancy on the same bed refused (`exclusive_per_unit`); an Aadhaar-shaped value refused | CAP-01, VB-09; no bed let twice | 1a |
| E2E-V02 | **Adult month and exit**: rent + mess run with bill of supply for 12A-eligible residents → payment → early exit before 90 days → supplementary taxable document → inspection → deposit deduction → refund requested, approved by a second user, gateway window passed → bank batch → bank return confirms `paid` | CAP-08, CAP-09, SoD, NN6, D13 | 1a |
| E2E-V03 | **MOB pack chamber**: weekly recurring series (one conflict reported) → bill-to-account → monthly invoice with IGST and recipient GSTIN → payment net of TDS → TDS receivable | CAP-09, CAP-12 | MOB pack |
| E2E-V04 | **Hospital campus multi-entity**: outlet turnover declaration → revenue-share invoice (entity A) and quarters licence fee (entity B), separate gapless series and gateways; lease escalation published by leasing, posted by Receivables | CAP-06, 10, 11 | 3 |
| E2E-V05 | **Guest-house nightly stay**: 50 parallel clients, multi-night ranges across midnight, one winner, holds expire; space in `bookable` inventory mode cannot take an occupancy | CAP-12, VX-14 | 2 |
| E2E-V06 | **School term (shadow data only)**: instalment demand for siblings → one grouped order → N receipts → late fee on the simulated clock → concession credit note with approval | CAP-04, 05, 07 | 4 |
| E2E-V07 | **Separated parents**: split payer by head; each sees only their share and receipts; custody restriction → restricted parent gets 404 and their sessions end | CAP-02, T02, T03 | 1b, 4 |
| E2E-V08 | **Child lifecycle**: guardian linked by staff → consent recorded → consent withdrawal stops non-transactional messages → 18th birthday on the simulated clock → guardian visibility ends → erasure shreds the child's key only | CAP-02, 03, T04, T19 | 1b |
| E2E-V09 | **Hostel allotment round**: applications, pools, seeded order, offer → accept / lapse → waitlist promotion; the seed reproduces the result | CAP-13 | 2, 5 |
| E2E-V10 | **ERP integration**: service account syncs the roster (opaque ids) → outbound webhook (signed, ids only) → PII allowlist green; SSRF target refused | CAP-15 | 4, 5 |
| E2E-V11 | **SSO and SCIM**: IdP sign-in scoped to tenant A; context switch to B needs B authentication; SCIM deprovision ends sessions within the SLO | CAP-14 | 3 |
| E2E-V12 | **Vendor technician in two hospital tenants**: tickets, inbox and search never cross; MFA required; grant expiry ends access | CAP-14, 16, NN3 | W5 |
| E2E-V13 | **Compliance register**: fire NOC expiry → reminders at −60/−30/−7 days (simulated clock) → renewal evidence uploaded through a signed URL | CAP-16 | W5 |
| E2E-V14 | **University scale** (k6): 30,000-account run, 30,000-recipient fan-out, 10,000-applicant allotment | CAP-18 | 5 |
| E2E-V15 | **Sponsor payer**: RTE or bank sponsor pays a cohort claim through its service account → receipts "received from sponsor on behalf of" → sponsor statement scoped to its earmarks | CAP-04, T11, T12 | 4, 5 |

All journeys run on staging under the same rule as I8 ("all E2E on staging"), at 360 px and 1280 px, with axe.

---

## 5. Contract testing

- **oasdiff** gate unchanged: no breaking change without a version bump. Requests widen freely; **response
  enums never gain values**; vocabulary moves to companion `…Code` strings (VX-02). The owner may choose to open
  response enums before external consumers exist (OQC-03); the gate then has one planned breaking change.
- **PII allowlist** on integration and event schemas (security model §5), same CI job as oasdiff.
- **Event schemas** additive only; breaking change = new `v<n>` published alongside for one release (CLAUDE.md
  §9). Integration events are a separate contract from internal events (VX-16).
- **Public verification payload** pinned by snapshot (VB-05).

---

## 6. Performance (k6 30k profile)

Seed "Meadows University". Targets are proposals for the BRD revision (non-gating until a NFR exists).

| Workload | Target |
|---|---|
| Invoice or instalment run, 30,000 accounts | Under 45 min, resumable, no duplicates |
| Announcement fan-out, 30,000 recipients | Resumes after a crash with no duplicates |
| Allotment round, 10,000 applicants | Under 5 min |
| Term-start fee rush | 2,000 concurrent payers for 30 min at NFR-01 p95 |
| Receipt PDF at peak | 60 s (RCT-01) |
| RLS query plans | Captured and reviewed at 30k × N properties; explicit `property_id` predicates present |
| Noisy neighbour | A 30k run on one tenant keeps NFR-01 p95 for a second tenant's API traffic |

Also measure infra cost per property and per 1,000 beds on staging (PI-13) for the economics model.

---

## 7. Runbooks (to write in `docs/runbooks/` when the themes are built)

Precondition: the MVP runbooks, alert routing (doc 04 G7) and the breach runbook exist first.

| Runbook | Trigger | Key steps |
|---|---|---|
| Refund payout failure or bank return | Not confirmed by T+N days; bank return file | Never re-issue without a new approval; release the reservation; contact payee through a verified channel only |
| Payee bank-detail change review | Change during cooling-off; more than N changes per tenant per day | Notify previous contact; hold payouts; tenant-admin review |
| Batch file hash mismatch | Bank return does not match | Freeze batch; security incident triage |
| Consent backlog and expiry | Dependents pending consent beyond X days | Tenant notification; no processing beyond permitted purpose |
| Majority-transition failures | Job errors | Re-run idempotently; access review |
| Custody restriction (support procedure) | Court order received by the tenant | Tenant applies it (platform staff only via ADM-06 with purpose); verify session revocation |
| Data-principal requests | Access, correction, erasure for a dependent | Route to the fiduciary; SLA tracking |
| Breach notification | Any personal-data incident | Security model §11 |
| Retention sweeper failure | Job failed or skipped | Re-run; legal holds respected |
| Compliance-register reminder job failure | Missed run | Ops alert; re-run; customer-facing reminders are business data |
| Integration subscriber failure | Subscriber failing | Auto-disable, notify tenant, replay by event id |
| Roster sync drift | ERP and PropSquare disagree | Diff report; no auto-delete |
| SSO and SCIM | IdP certificate expiry; SCIM error storm | Break-glass admin; deprovision backlog |
| Term-start capacity | Known fee-rush dates | Pre-scale; pause non-urgent jobs; watch payment failure rate |
| FM 24x7 on-call | Only when FM is sold | Rotation, paging, severity matrix, IFM partner escalation |

## 8. Alerts (additions to NFR-13 and ADR-0010)

Payout failure rate; payout confirmation lag; bank-detail change anomalies; SoD bypass attempts (self-approval
refusals); consent-pending backlog age; majority-transition job failures; retention sweeper failures or skips;
PII-guard rejections (target 0); outbound webhook disablements; SSRF blocks; SCIM deprovision lag; allotment
round stuck; compliance-reminder job misses; cross-tenant access attempts by multi-tenant users (per-user
breakdown); grouped-order partial posting (must be 0).

## 9. SLO proposals

| SLO | MVP today | Proposal |
|---|---|---|
| Availability | 99.5% monthly, maintenance 23:00–06:00 | 99.5% for estate and money offers; 99.9% with no fixed window **before any FM sale**, measured for one quarter |
| RPO / RTO | 15 min / 4 h | Unchanged; RTO 1 h considered for FM |
| Invoice or instalment run | 5,000 units < 10 min | 30,000 accounts < 45 min |
| Fan-out | 5,000 | 30,000 recipients, resumable, no duplicates |
| Deprovisioning (SCIM or guardian restriction) | Next request | ≤ 5 min from IdP event to session revocation (*suggestion*) |
| Consent withdrawal | — | No non-transactional send after the commit |
| Refund payout | — | Business SLA per rule (configurable), alert at 70% of the window |
| Receipt | 60 s | Unchanged at term-start peak |
| Support hours (D19) | — | Evening and weekend coverage for hostels, costed before 1a pilot |

---

## 10. Definition-of-done additions (CLAUDE.md §16)

For every expansion requirement, in addition to §16:

1. Test names carry the requirement ID; no `VX-` placeholder remains.
2. Concurrency, isolation (incl. worker and `ps_system`) and simulated-clock tests named in the requirement exist
   and pass.
3. Integration and event schemas pass the PII allowlist; new PII fields added to the classification (logs,
   Sentry, audit side-car).
4. Any new personal-data field has a retention class and a crypto-shredding subject (security model §7, §8).
5. Any endpoint that serves child-linked records has a custody-restriction 404 test.
6. Any money-out path has SoD permission tests and an idempotency test.
7. Any new vocabulary is a registry row with capability flags; no literal code comparison (lint).
8. Public verification payload snapshot unchanged.
9. Seed updated for the template with synthetic data only.
10. Runbook and alert exist for every new job or failure mode before the iteration is signed off.
