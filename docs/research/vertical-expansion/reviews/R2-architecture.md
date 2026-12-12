# Review R2 — Architecture

> Saved verbatim by the coordinator from the read-only architect agent's final report, 2026-12-13. Descriptive, non-binding.


Scope: `docs/research/vertical-expansion/01-consolidated-report.md` (§§3, 6, 7, 10, 11), `02-capability-gap-matrix.md`, `tracks/A-platform-baseline.md`. I checked them against CLAUDE.md, ADR-0002/0005/0007/0015, BRD §7 and the code and migrations on `i7-communications`. This review is read-only. Nothing here is a ruling.

## Verdict

**Sound direction, with corrections needed before it goes to the owner.**

What holds up:
- the boundary principle (§3);
- treating the work as platform capability themes instead of vertical features;
- keeping Receivables whole (§11).

What needs fixing:
1. **Some evidence is overstated.** H1 is cheaper than claimed, "nightly stays capped at one day" is only partly true, and "no bed let twice" is overstated.
2. **Some BRD §7 conflicts are misattributed or missing.**
   - Multi-schedule conflicts with **BR-BIL-02**, OQ-63 and OQ-72, not BR-BIL-01.
   - Multi-entity conflicts with **BR-RWA-01/03**.
   - The guardian payer conflicts with **BR-ACC-02**.
   - Family payment conflicts with owner ruling **OQ-102**.
3. **The wave plan has dependency errors.**
   - CAP-10 cannot ship before the CAP-05 re-key and the billable-account key change.
   - CAP-09 recipient GSTIN needs a billing profile.
   - The school wedge needs CAP-15.
   - Hospital estate is queued behind school prerequisites.
4. **W0 is not no-regret as written.** It changes DB CHECKs, domain unions and contract enums for scope outside the BRD (non-negotiable 1). The only item that can proceed during I7/I8 is H2, and only through an OQ and an owner ruling.

The H2 candidate defect is confirmed, and it is broader than the report says.

## 1. Claim verification

| Claim | Status | Evidence | Notes |
|---|---|---|---|
| H1: template codes are closed | **Partially** | `packages/domain/tenancy/src/template.ts:10-20`; `property.ts:67` (MVP gate); `infra/db/migrations/0004_tenancy.sql:22` (`release IN ('MVP','R1')`); request `packages/contracts/src/v1/resources.ts:290` | Closed in the domain and the request only. `tenancy.property.type` has **no CHECK** (`0004_tenancy.sql:73`). Responses are already open strings (`resources.ts:101` template code, `:273` property type). Widening a request enum is non-breaking under oasdiff. So a new template costs one migration row, one union entry and one request widening, not the "3–5 layers + contract-version decision" that §7 implies. |
| H2: `hasUnits` is read from the live template | **Confirmed, broader** | `packages/application/tenancy/src/queries.ts:47,55`; `packages/infrastructure/tenancy/src/repositories.ts:309-315` (latest version per code); `property.ts:73` (settings copied); `property.ts:151-162` (`updateSettings` accepts any copied key with **no type validation**) | It is a defect regardless of verticals, for three reasons. (a) `PATCH /properties/{id}/settings {hasUnits:false}` (contract `resources.ts:314` is `z.record(z.unknown())`) is stored and then silently ignored, against the BRD rule "every setting stays editable afterwards" (BRD lines 392-393). (b) A template v2, or an in-place template update (the precedent is `0120_tenancy_notification_types.sql:12-21`), would flip live behaviour of existing properties. That contradicts the copy-not-link docstring in `template.ts:5-8` and ORG-03. Affected consumers: the residency member number (`residency-service.ts:148`), the booking unit requirement (`booking-service.ts:197`) and the slot service (`slot-service.ts:316,351`). (c) `getBillingProfile.defaultChargeHeads` has the same flaw (`queries.ts:70-73`). Changing `hasUnits` on a live property would also break the unit-xor-member account semantics, so the fix is to read from the property copy **and** guard edits. That guard needs an owner ruling. |
| H4: member needs own contact; uniqueness per property | **Confirmed** | `0011_residency.sql:28` (CHECK), `:31-34` (member_no, mobile, lower(email), user_id unique per property) | `:34` also means one user is at most one member per property. A guardian must be one member with relationships, never a shared login. |
| Bed-as-unit: one-primary exclusion "proves no bed is let twice" | **Partially wrong** | `0011_residency.sql:53,56-59` | The exclusion covers **primary** occupancies only. Overlapping non-primary `tenant_occupant` or `lessee` rows on the same unit are allowed. `is_primary` also means "primary billing contact" (MEM-03), so a bed's occupant and its bill-to are the same flag. That collides with guardian-as-payer (CAP-04). |
| Parent unit support | **Confirmed, weak** | `0009_property_registry.sql:81,89`; composite FK `0017_property_registry_composite_keys.sql:19`; `packages/domain/property-registry/src/units.ts:224-232` | Only `parent ≠ self` and same-property are checked: no cycle or depth guard, no rollup. A room container unit is billable, or shows up as a "no plan" exception in every run (`packages/domain/receivables/src/invoice-run.ts:271-279`, BR-BIL-02), and counts toward the plan `units` limit. A non-billable container flag is missing. |
| H5: billable account is unit xor member | **Confirmed, stronger** | `0030_receivables_ledger.sql:26`; one account per party `:30-33` | The ledger, credit, payment, allocation and receipt composite FKs all carry `account_id` (`0030:65-66`, `0050_receivables_payments.sql:53-55,148-152`, `0051_receivables_receipts.sql:44`). Changing the account key ripples through every financial table. |
| H11: one live plan per target | **Confirmed (line off)** | `0033_receivables_plans.sql:110` is the target CHECK; the uniqueness is `:124-126` | Plan `cycle` exists (`:41`), but OQ-63 makes the property cycle authoritative (`:34-35`). |
| Recurring-invoice overlap exclusion | **Confirmed** | `0031_receivables_invoices.sql:87-88` (unique per account, plan, period = BR-BIL-01); `:90-92` (gist no-overlap per **account**, OQ-72) | The no-overlap rule comes from owner ruling OQ-72. It is stricter than BR-BIL-01. |
| H12/H13: FY-anchored periods and numbering | **Confirmed** | `0029_receivables_foundation.sql:56-57,67`; `packages/domain/receivables/src/periods.ts:32-42`; `number-series.ts:66-69`; `0030:79,96` | One setting drives both the period anchor and the series year. |
| H15: one collecting entity per property | **Confirmed, plus a BRD conflict** | `0029:43-45` | Also: invoice (`0031:21`), payment (`0050:17`) and receipt (`0051:15`) each carry exactly one entity. BR-RWA-01/03 (BRD lines 1466-1472) are written in the singular ("the collecting entity effective on its issue date"), so this is a **BRD §7 amendment**, not only an ADR. |
| H14: CGST + SGST only | **Confirmed** | `0031:163-164,176` | There is also no document kind, place of supply or recipient GSTIN on `invoice` (`0031:14-83`). `invoice_line_shape` requires `amount > 0` for charges (`:172-174`), so discount or concession lines are impossible. |
| One payment → one account | **Confirmed (structural, and an owner ruling)** | `0050:4,15`; the allocation FK forces invoice account = payment account (`0050:148-152`); `receipt_one_per_payment` `0051:39` | **OQ-102** (`docs/OPEN_QUESTIONS.md:200`) rules "one payment per billable account; one order per account". The report does not cite it. |
| Booking ≤ 1 day | **Partially** | `0022_bookings.sql:25` (slot ≤ 1440); `packages/domain/bookings/src/slots.ts:37-46` (grid per weekday window); `quote.ts:30-33` (consecutive) | No DB duration cap exists, and the `tstzrange` exclusion (`0022:176-178`) is length-agnostic. Consecutive slots can cross midnight if windows are 00:00–24:00 with no buffer. What is really missing is a check-in/check-out time model and per-night pricing. |
| `member_id NOT NULL` | **Confirmed** | `0022:134` | The unit requirement is application-level (`booking-service.ts:197`) and depends on `hasUnits`, so H2 applies. |
| Capacity 1–500; slot 15–1440 step 5 | **Confirmed** | `0022:20,25,39`; `packages/domain/bookings/src/amenity.ts:97,142` | |
| CLN-G02 bill-to-account is a gap | **Partially wrong** | `0104_bookings_booking_payment_staff.sql:6,14,24` (`add_to_invoice`) | Staff-side add-to-next-invoice already exists. The gap is a consumer-side credit-terms option. |
| Document map / §4 / §7 links | **Wrong** | the folder holds only `01`, `02`, `tracks/` | `README.md`, `03-cross-functional-review.md` and `artifacts/*` (including `open-question-candidates.md`, cited in §7) do not exist. |

## 2. Findings

| ID | Sev | Finding | Recommendation |
|---|---|---|---|
| R2-F01 | High | §11 attributes the multi-schedule conflict to BR-BIL-01. BR-BIL-01 is keyed per account, **fee plan** and period (BRD line 1289), so concurrent plans satisfy it. The real conflicts are BR-BIL-02 (single-winner resolution), OQ-63 (property cycle authoritative) and OQ-72 / ADR-0015 (no overlap per account). | Restate the conflict. The OQ should name BR-BIL-02, OQ-63 and OQ-72. A BRD §7 amendment is needed for BR-BIL-02 only. |
| R2-F02 | High | CAP-10 conflicts with BR-RWA-01/03 (BRD §7), and the report lists no BRD §7 conflict for it. | Add it to §11 and to the OQ candidates. Proposed wording: "the entity effective on the issue date **for the document's collection route**". |
| R2-F03 | High | CAP-04 guardian or sponsor visibility conflicts with BR-ACC-02, which allows unit financials only while holding an active occupancy. This is not mentioned. | Add to §11. A BRD amendment adds "or a payer or guardian relationship with financial visibility". |
| R2-F04 | High | Family payment ignores the OQ-102 owner ruling. | Present the option as an amendment to OQ-102 (see design (b)). |
| R2-F05 | High | Wave order error: CAP-10 (W1) needs (i) invoices split by entity, which collides with `invoice_recurring_once` (`0031:87`) and the per-account no-overlap (`0031:90-92`) unless the entity is fixed per plan or schedule, and (ii) entity-safe allocation and credit (an advance from the trust must never settle the transport company's invoice). Both need the CAP-05 schedule re-key and a billable-account key change (CAP-04). | Co-design CAP-10, the CAP-05 re-key and the account key as one Receivables programme ("collection routes + schedules"). Schedule it before or with CAP-10. |
| R2-F06 | Medium | CAP-09 recipient GSTIN and place of supply (W1) presume a payer or party model (W2). | Put a receivables-owned **billing profile** on `billable_account` (recipient legal name sealed, GSTIN, state). This removes the W2 dependency. |
| R2-F07 | Medium | The school wedge (§9.3: W2 + W3) omits CAP-15. SIS roster sync (SCH-G19) is rated High. | School depends on W2 + W3b + W4 (integration). |
| R2-F08 | Medium | Hospital estate needs CAP-06 and CAP-11 (W3) but not CAP-05 or W2. The current waves queue it behind school-only work. | Split W3 into **W3a** (CAP-06 rating, CAP-11 leasing; also R1 Commercial and Mall) and **W3b** (CAP-05 calendar). |
| R2-F09 | Medium | The bed-as-unit pilot is presented as "works". Gaps: container rooms are billed or excepted each run; plan limits double-count rooms and beds; the one-primary exclusion does not stop non-primary overlap; primary = bill-to collides with guardian payer. | Add to the hostel prerequisites: a unit-kind `billable`/`container` capability, plan-limit counting by billable units, and an occupancy kind flag `exclusive_per_unit` enforced by a second exclusion. |
| R2-F10 | Medium | Bookings' domain hard-codes residency's vocabulary (`packages/domain/bookings/src/amenity.ts:7,12`, `packages/contracts/src/v1/bookings-docs.ts:35`). CAP-01 would need two context releases in lockstep, which is distributed-monolith coupling. | Bookings treats occupancy kinds as opaque codes, validated through a residency published query. Behaviour hangs on capability flags, never on codes. |
| R2-F11 | Medium | §3 says outbound webhooks come "from the outbox (ADR-0006)". If internal event schemas become partner contracts, they are frozen. Delivery to partners also needs per-subscriber signing, retry, DLQ and replay. | A separate **integration event contract** (anti-corruption layer) and an `integrations` context that consumes internal events. Internal `v<n>` events stay private. |
| R2-F12 | Medium | Physical exclusivity across contexts. A guest-house room that is both a bookings amenity (night stays) and a residency unit (long stays) can be let twice. No DB constraint can span two schemas. | Rule: a physical space is either bookable inventory or occupiable inventory at a time, chosen by an inventory mode on the registry unit. Switching mode is guarded by both contexts' published "has future commitments" queries. |
| R2-F13 | Medium | CAP-03 spreads consent across four contexts. | One owner: residency (consent ledger per member subject). Identity keeps only platform-account consents. Communications enforces at send time through a query. Audit records. |
| R2-F14 | Low | H1 cost and contract risk are overstated (responses are already strings). | Correct §7. The real gate is `MvpTemplateCodes` and the `release` CHECK. |
| R2-F15 | Low | Line citation for H11 (`:110` should be `:124-126`). Matrix CLN-G02 ignores 0104. | Fix the citations. |
| R2-F16 | Low | Dangling links (README, 03, artifacts). | Create them or remove the links before circulation. |
| R2-F17 | Low | CAP-09 80G donations ("separate payment kind and series") would create payments without invoices or accounts. That is a fundraising domain. | Mark F4 (Tally or donation software) unless the owner insists. |
| R2-F18 | Info | `parent_unit_id` has no cycle guard. A→B→A is possible today. | A one-schema trigger in property_registry. It can be raised now as an OQ, independent of the study. |

## 3. Context map recommendation

| Capability | Owner | Rationale and coupling rule |
|---|---|---|
| Dependents and person relationships | **Residency** | Relationships are property-scoped and dependents have no login. Identity is unchanged: a guardian logs in as their own member. New `person_relationship` (typed, dated, flags: `is_payer`, `views_financials`, `receives_notices`, `consent_giver`, `custody_restricted`). Published query `RelationshipsOf(memberIds)`. |
| Consent ledger | **Residency** (append-only) | Subject = member; giver = guardian member. Communications checks at send time, in the same order as BR-COM-01. Identity holds only platform ToS. |
| Payer model | **Receivables** | Beneficiary (unit or member) stays on the account. Payer = member or organisation billing profile, owned in receivables as a billing fact. Visibility uses residency relationships through a query at request time. |
| Leasing | **New `leasing` context** for the agreement lifecycle (term, lock-in, notice, renewal, escalation calendar, alerts) | It never posts. It emits `leasing.agreement.*` events through the outbox. Receivables consumes them and owns the effective-dated plan assignment, the deposit liability and all postings. Escalation and revenue-share **pricing** live in Receivables as effective-dated plan lines (CAP-06). Leasing CRM stays out (D4). |
| Allocation engine | **New `allocation` context** for rounds, applications, preferences, pools, offers and waitlists for person → unit (hostel, quarters) | Outcome: on acceptance, residency's idempotent published command `CreateOccupancyFromOffer` (key: offer id) runs. Residency's exclusion is the final arbiter; a conflict moves the offer to `conflicted` and the next waitlisted applicant. The seeded matching algorithm goes in an allowlisted pure library (no I/O, no context types). **Parking stays in registry** (BR-PRK-01..09 bind it); it may adopt the library later. Do not build one "generic" schema for parking and beds. |
| Compliance register (permits, certificates, inspections, BMW log) | **New `compliance`** | Smallest first slice. References nodes and assets by UUID. Reminders go through outbox events to communications. |
| Helpdesk + assets/PPM (+ vendor directory initially) | **New `maintenance`** (one context) | Tickets and PPM work orders share technician assignment, SLA and state machine. Splitting them makes a chatty event loop. Extract `vendors` only when contracts or AMC arrive. Rechargeable damage goes out as an outbox event and Receivables drafts an ad-hoc invoice (never posts from maintenance). |
| Visitors and passes | **New `visitors`** | Different actors, high write volume, short PII retention. Host references member or unit by UUID. |
| Integration (webhooks, service accounts) | **New `integrations`** plus identity (service accounts) | Anti-corruption layer over internal events (R2-F11). |

Each new context gets a module code (`packages/domain/tenancy/src/modules.ts`) and its own schema, outbox and inbox. No FKs and no synchronous chains longer than one hop.

## 4. Design approaches

**(a) Concurrent fee schedules and instalments**
- Introduce `billing_schedule` per property (code, calendar kind `computed|stored`, cycle, anchor month). Each property gets a default schedule, backfilled from `property_billing.cycle`, which reproduces today's behaviour exactly.
- `fee_plan.schedule_id`; assignment uniqueness becomes (target_type, target_id, **schedule_id**); BR-BIL-02 resolution runs per schedule.
- Keep `invoice_recurring_once` (it is BR-BIL-01). Re-key the OQ-72 no-overlap to (account_id, **schedule_id**, daterange). That keeps OQ-72's cycle-change protection per stream.
- Instalments are a schedule with **stored** `billing_period` rows (name, start, end, issue date, due date, share in basis points of an annual amount, with a pure domain function so the shares sum to 100% and per-line rounding follows BR-MNY-02). Each instalment is then an ordinary recurring invoice for a stored period: no new source and no uniqueness exception.
- Trade-offs: more invoices per account (mitigated by a consolidated statement view); OQ-63 is superseded; a second schedule stays feature-locked until the contract step drops the old constraint.

**(b) Family payment across sibling accounts**
- Options:
  1. One payment allocated across several accounts, with one receipt. This rewires the payment, allocation and receipt FKs and makes PAY-05 bounce reversal span N accounts.
  2. **A grouped gateway order fanned out into N payments and N receipts.**
  3. A parent "family account". This breaks the per-account meaning of BR-MNY-04.
- Recommendation: **option 2**. A `payment_group` owns the gateway order, the cheque instrument state and gateway idempotency (unique gateway payment id moves to the group).
- One verified capture (or clearance) posts N payments in **one** transaction, with the lock order: gate FOR SHARE → accounts ascending → payment rows → invoices ascending → receipt series last. That gives N consecutive receipt numbers.
- BR-PAY-08 holds literally. A bounce reverses all N in one transaction, driven by the group.
- Constraints: same property and same collecting entity or route (one credential). Siblings under different entities need separate orders.
- Requires amending OQ-102. User experience: one unnumbered "payment advice" that lists N receipts.

**(c) Several collecting entities per property**
- Add a stable **collection route** (for example "School", "Transport"). `collecting_entity.route_id`; re-key the exclusion to (tenant, property, route, daterange). OQ-67 and OQ-86 replacement then work per route.
- `billable_account` is keyed by (party, **route**), so balances, advance lots, allocation and credit are entity-safe with no new invariant. `number_series` is already entity-keyed (`0030:96`) and needs no change.
- Invoice routing: a fee plan (or schedule) belongs to one route; validation refuses plan lines whose charge heads default to another route.
- Keep the single `property_billing` gate. Entity changes are rare, and a per-route gate can come later if `ENTITY_CHANGE_PENDING` property-wide blocking hurts.
- Gateway: one credential per entity, so an order is always per route.
- Needs the BR-RWA-01/03 amendment.

**(d) Academic year decoupled from FY numbering**
- The schedule anchor (a) drives periods. `financial_year_start_month` drives only the series year, the GST FY and reporting.
- The invoice's FY and series are derived from the **issue or posting day**, as ADR-0015 addendum E already does for receipts, never from the period's first month. `periods.ts:23-24,52` currently derives the label from the period, so change that so periods carry no FY.
- The period-to-FY difference is display-only. A CA must confirm that numbering stays April–March.

**(e) Refunds and money-out**
- Add a third account cache, `deposit_balance_minor` (liability, never auto-applied). Release moves money into advance (origin `deposit_release` exists, `0109`).
- A refund is an aggregate with states `requested → approved (maker ≠ checker, PAY-07 style) → initiated → paid | failed`.
- At approval, a `refund_reserved` ledger entry takes money out of advance into a reservation (the same pattern as booking credit reservations), so it cannot be re-applied.
- `paid` is set **only** by a signature-verified gateway refund webhook or a confirmed bank-batch line. A failure releases the reservation.
- New series kinds `refund` and `credit_note`, both gapless under row lock. A credit note is a numbered document that reduces dues (BR-MNY-04 already names credit notes).
- Slab calculators (UGC, coaching) are pure domain functions.
- PropSquare never initiates payouts from its own funds.

**(f) Nightly stays**
- Keep `booking_exclusive_no_overlap`. Add `amenity.time_model ∈ {slot, night}` with check-in and check-out minute of day. A night booking's range is `[d1@checkin, dN@checkout + buffer)`.
- Price basis `per_night`, with weekend or peak rules by night date. Advance window and limits are counted in nights.
- Shared dorms use the existing lock-plus-sum.
- Long stays (≥ 90 days, recurring billing) belong to residency occupancy, not bookings (R2-F12).

**(g) Vocabularies as data with DB integrity**
- Behaviour-bearing vocabularies (unit kind, node kind, occupancy kind, relationship kind) become **platform-curated lookup tables in the owning schema**, with **capability flags**: `draw_eligible`, `parking_only_node`, `billable`, `container`, `can_be_primary`, `exclusive_per_unit`. Code branches on flags, never on codes; a lint rule bans literal vocabulary comparisons.
- Tenant-facing names stay in terminology and unit-type names.
- DB steps: (1) create the lookup table seeded with the current values; (2) add FK `NOT VALID`, then `VALIDATE`; (3) drop the CHECK in the next release.
- Contracts: never add values to an existing **response** enum. Add a companion `…Code: string` field while the legacy enum field maps unknown values to `other` and is deprecated; requests widen freely. Events change through a `.v2` published alongside, per ADR-0005.

**(h) 30,000-person property**
- Invoice runs serialise on the `number_series` row per entity and series (ADR-0007 consequence): 300 batches of 100, each holding the series lock to commit. Measure before optimising. Per-route series (c) naturally parallelise.
- Run snapshots must page beyond the 500-id pattern (`queries.ts:18,46`).
- RLS: policies use STABLE functions (`0001_platform.sql:13-19`). The restrictive `current_property_id() IS NULL OR property_id = …` can defeat index use, so verify plans at 30k × N properties and keep explicit `property_id` predicates in every repository.
- The draw is in-memory and seeded, so that is fine. Cap the snapshot JSON size or store it as rows.
- Notifications at about 0.5 M per cycle: load-test outbox relay and BullMQ throughput.
- Add a k6 profile seeded at 30k before any university sale (non-gating until a BRD NFR exists).

## 5. Wave plan corrections

1. **W0 restated**, as the only no-regret items during I7/I8 under the gated workflow:
   - H2 as an OQ. Fix within ORG-03 scope only after a ruling: read `hasUnits` and `defaultChargeHeads` from the property copy, and validate or guard settings patches.
   - The `parent_unit_id` cycle guard as an OQ.
   - Design hygiene in the remaining I7/I8 slices, with no new scope: announcement audiences (I7 slice 7) and I8 `rpt_*` views expose vocabulary as text codes plus ids, not new closed enums; no new response enums for vocabularies.
   - ADR drafts kept in the research folder as Proposed, not in `docs/adr/`.
   - CAP-01 registries move to W1 after a BRD revision.
2. **W1**:
   - Add the Receivables foundation programme: collection routes, the billing-schedule dimension with the re-key, the account key (party, route) and the billing profile.
   - Add the unit-kind capability flags (container or billable) and plan-limit counting by billable units.
   - CAP-10 ships on top of these. CAP-09 then needs no W2.
3. **W2**: CAP-02, CAP-03 and CAP-04 (payer, relationships, grouped orders). The hostel wedge must not onboard minors before CAP-03 (DPDP).
4. **W3a**: CAP-06 and CAP-11 (hospital estate, Commercial and Mall). **W3b**: CAP-05 stored calendars and instalments (school, university).
5. **W4**: CAP-15 before the school wedge; CAP-13 before university hostels and quarters.
6. **§9.3 corrections**:
   - Hostel = W1 + W2.
   - MOB = W1.
   - Hospital estate = W1 + W3a.
   - School = W2 + W3b + W4 (CAP-15).
   - University = W3b + W4 + W6.

## 6. ADRs to write

| # | Title | Decision question | Options | Recommended |
|---|---|---|---|---|
| 1 | Property settings are the authoritative copy | Where does live behaviour read template-derived settings? | Live template / property copy / copy with edit guards | Property copy; `hasUnits` editable only while the property has no units, members or accounts |
| 2 | Vocabulary registries and extensible contracts | How do kinds become data while keeping integrity and oasdiff green? | Open text / tenant-defined rows / platform lookup with capability flags | Platform lookup with capability flags, FK replaces CHECK, companion `…Code` fields, events `.v2` |
| 3 | Person relationships and dependents | Where do guardians and dependents live? | Identity / residency / new party context | Residency `person_relationship`; dependent members without contact |
| 4 | Consent ledger | Owner and enforcement point | Identity / residency / shared module | Residency append-only; send-time enforcement in communications |
| 5 | Payer model and billable-account key | Payer ≠ beneficiary; org payer; account key | Account per party / account per (party, route) + billing profile | (party, route) + receivables billing profile |
| 6 | Multiple collecting entities (collection routes) | Entity per property, plan or charge head? | Per charge head / per plan or route / per property | Per route, fixed per plan; amends ADR-0015 OQ-67 scope; needs the BR-RWA-01/03 amendment |
| 7 | Billing schedules, stored calendars, instalments | Concurrency of recurring streams | Relax constraints / schedule dimension / ad-hoc only | Schedule dimension; supersedes OQ-63; re-scopes OQ-72; BR-BIL-02 amendment |
| 8 | Numbering FY independent of the billing calendar | Which date decides the series year? | Period start / issue or posting day | Issue or posting day (extends ADR-0015 addendum E) |
| 9 | Grouped gateway orders | Family payment shape | Multi-account payment / group fan-out / family account | Group fan-out; amends OQ-102 |
| 10 | Money-out: deposits, refunds, credit notes | Ledger and gateway-truth model for outflows | Negative payments / refund aggregate with reservation | Refund aggregate with reservation, verified confirmation, new series kinds |
| 11 | Tax document model | Exempt, IGST, place of supply, TDS | Rate-only / treatment + document kind | `tax_treatment` per head and line, `document_kind`, IGST column, TDS as a settlement instrument (no receipt) |
| 12 | Leasing boundary | Inside receivables or a new context? | Inside / new context publishing schedules | New context; never posts |
| 13 | Allocation context | Registry, residency or new? | Extend parking draw / residency / new context + pure library | New context + pure library; parking unchanged |
| 14 | Booking time models and inventory exclusivity | Nightly stays; bookable vs occupiable | Multi-slot / night model; dual-listed inventory | Night model; single inventory mode per space |
| 15 | Estate-operations context map | How many contexts? | One FM context / four | compliance, maintenance (helpdesk + PPM + vendor directory), visitors |
| 16 | Integration events and outbound webhooks | Expose internal events? | Internal events / separate integration contract | Separate contract + `integrations` context |
| 17 | Custom roles and scopes | Permission catalogue as data; node or department scope | Token claims / query-cached | Roles as data in identity; scope = node subtree checked in application; RLS unchanged |
| 18 | Scale envelope | Targets and mechanisms for 30k | — | Measured k6 profile; per-route series; snapshot paging; RLS plan checks |

## 7. Schema deltas

One file per schema. Expand → migrate → contract across releases. Contract steps ship in release N+1.

**tenancy**
- T1: replace the `release` CHECK (`0004:22`) with a lookup table, or widen it. Add `available boolean` on `property_template` to retire the `MvpTemplateCodes` code gate. There is no `property.type` CHECK to touch.
- T2 (data only, optional): a validation query that the `property.settings.hasUnits` copy matches the template; report mismatches, never auto-correct.

**property_registry**
- R1: `unit_kind` lookup (code, `draw_eligible`, `is_parking`, `billable`, `container`). Seed `flat`, `parking`, `other`, `bed`. `unit_type.kind` FK NOT VALID → VALIDATE. Contract step: drop CHECK `0009:58`.
- R2: `node_kind` lookup (`parking_only`), the same steps for `0009:38`.
- R3: trigger that blocks parent cycles and limits depth to 2 on `unit.parent_unit_id`.
- R4: `unit.inventory_mode ∈ {occupiable, bookable}`, default `occupiable` (R2-F12).

**residency**
- S1: `member.kind ∈ {person, organisation}` default person; `member.contact_mode ∈ {own, via_guardian}` default own. New CHECK `(mobile IS NOT NULL OR email IS NOT NULL OR contact_mode='via_guardian')` NOT VALID → VALIDATE. Contract step: drop the `0011:28` CHECK. Existence of a guardian is enforced in the application and by a deferred constraint trigger.
- S2: `person_relationship` (from, to, `kind_code` FK to `relationship_kind`, flags, `valid` daterange; exclusion on duplicate overlapping (from, to, kind)).
- S3: `occupancy_kind` lookup (`can_be_primary`, `exclusive_per_unit`). FK on `occupancy.type`. A second exclusion for `exclusive_per_unit` kinds. Contract step: drop the `0011:43,53` CHECKs.
- S4: `consent_record` append-only (subject, giver, purpose code, method, evidence key UUID, `given_at`, `withdraws_id`).
- S5: `member.external_ref` (opaque), `birth_date_sealed` (ADR-0014 key), `is_minor` derived on write.

**receivables** (each item its own file)
- V1: `collection_route`; `collecting_entity.route_id` (backfill one default route per property). New exclusion (tenant, property, route_id, daterange) alongside `0029:43-45`. Contract step: drop the old exclusion.
- V2: `billable_account.route_id` NOT NULL after backfill. New unique indexes (property, unit|member, route). Contract step: drop `0030:30-33`. Billing-profile columns: `recipient_gstin`, `recipient_name_sealed`, `place_of_supply_state`.
- V3: `billing_schedule`, `billing_period` (stored); `schedule_id` on `fee_plan`, `fee_plan_assignment`, `invoice` (backfill default). New unique (target, schedule) and new exclusion (account_id, schedule_id, daterange). Contract step: drop `0033:124-126` and `0031:90-92`.
- V4: `invoice.document_kind`, `place_of_supply_state`, recipient snapshot. `invoice_line.igst_minor DEFAULT 0`, `tax_treatment`. New split CHECK `tax = cgst+sgst+igst AND (igst=0 OR cgst+sgst=0)` NOT VALID → VALIDATE. Contract step: drop `0031:176`. Line kind `discount` (negative) with the shape CHECK replaced the same way. `charge_head.tax_treatment`.
- V5: `payment_group` (gateway order, instrument state); `payment.group_id`. Gateway idempotency unique moves to the group.
- V6: `deposit_balance_minor` on `billable_account`; `refund` (+ approval); series kinds `refund` and `credit_note`; `credit_note`(+line); ledger `entry_type` additions (`deposit_held`, `refund_reserved`, `refund_paid`, `refund_released`, `credit_note_posted`, `tds_settled`). Widen the CHECKs only; existing rows satisfy them.

**bookings**
- B1: `amenity.time_model` default `slot`, `checkin_minute`, `checkout_minute`; price basis `per_night`.
- B2: widen `capacity` (`0022:20`) and `slot_minutes` (`0022:25`) to limits held in settings.
- B3: `booking.booker_kind` default `member`; make `member_id` nullable with CHECK `(booker_kind='member') = (member_id IS NOT NULL)`.
- B4: `booking_series` (recurring), R1 BKG-15 shape.

**identity**
- I1: `role` table (custom roles, permission set as data); `role_assignment.role_id` FK alongside the `0005:104` CHECK. Contract step: drop the CHECK. Scope column `structure_node_id`.

**New schemas**: `leasing`, `allocation`, `compliance`, `maintenance`, `visitors`, `integrations`. Each has `outbox_event`, `inbox_event`, `idempotency_key`, FORCE RLS and the common columns.

**Transition rule for V1–V3**: while both the old and new constraints exist, the old stricter one wins. Gate the second route or schedule behind a flag until the contract release, and add a test that the flag cannot be enabled before the contract migration has applied.

## Files referenced

- /Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/docs/research/vertical-expansion/01-consolidated-report.md
- /Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/docs/research/vertical-expansion/02-capability-gap-matrix.md
- /Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/docs/research/vertical-expansion/tracks/A-platform-baseline.md
- /Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/packages/application/tenancy/src/queries.ts
- /Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/packages/domain/tenancy/src/property.ts
- /Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/packages/domain/tenancy/src/template.ts
- /Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/packages/infrastructure/tenancy/src/repositories.ts
- /Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/packages/contracts/src/v1/resources.ts
- /Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/packages/domain/receivables/src/periods.ts
- /Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/packages/domain/receivables/src/invoice-run.ts
- /Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/packages/domain/bookings/src/slots.ts
- /Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/packages/domain/bookings/src/amenity.ts
- /Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/packages/domain/property-registry/src/units.ts
- /Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/infra/db/migrations/ (0004, 0009, 0011, 0017, 0022, 0029, 0030, 0031, 0033, 0050, 0051, 0104, 0120)
- /Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/docs/adr/0002-bounded-contexts-and-schema-per-context.md, 0005-inter-context-communication.md, 0007-data-consistency-and-financial-integrity.md, 0015-receivables-ledger-credit-and-posting-gate.md
- /Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/docs/OPEN_QUESTIONS.md (OQ-63, OQ-64, OQ-72, OQ-102)
