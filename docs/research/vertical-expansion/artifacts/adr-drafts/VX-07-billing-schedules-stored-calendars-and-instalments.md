# VX-07: Billing schedules, stored calendars and instalments

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 7, §4 design (a); R2 §1 claims H11, H12/H13 and "recurring-invoice overlap exclusion"; R2-F01, F05,
  F08; 03 C3, C4
- Themes: CAP-05 (billing calendar)
- Wave: **split.**
  - **W1**: the schedule *dimension* and its re-keys, with a single default schedule per property. This is part of the
    Receivables foundation programme.
  - **W3b**: stored calendars (terms, semesters), instalments and multiple concurrent schedules for education.
- Requires (03 C4, R2-F01; candidate **OQC-06**):
  - **BR-BIL-02 amendment** (BRD §7). Fee-plan resolution order becomes "per schedule".
  - **OQ-63 superseded** (owner ruling): the property cycle is no longer the only cycle.
  - **OQ-72 / ADR-0015 re-scoped** (owner ruling): no overlap per (account, **schedule**).
  - **BR-BIL-01 is kept unchanged.** It is keyed per account, **fee plan** and period (BRD line 1289), so concurrent
    plans already satisfy it.
- Depends on: VX-08 (numbering FY must not follow the schedule anchor), VX-06 (a plan belongs to one route).
  Depended on by: VX-12 (escalation calendars), the school and university wedges.

## Context

- One cycle per property: `property_billing.cycle` (`infra/db/migrations/0029_receivables_foundation.sql:56-57`),
  authoritative by OQ-63 (comment at `0033_receivables_plans.sql:34-35`). `fee_plan.cycle` exists (`0033:41`) but is
  only reported on a mismatch.
- One live plan per target: `fee_plan_assignment_one_live_target` on (tenant, property, target_type, target_id)
  (`0033:124-126`).
- Recurring uniqueness: `invoice_recurring_once` (account, plan, period) = BR-BIL-01 (`0031:87-88`). The **no-overlap**
  exclusion per **account** (`0031:90-92`) comes from owner ruling OQ-72 and is stricter than BR-BIL-01.
- Periods are anchored on `financial_year_start_month` (`0029:67`; `packages/domain/receivables/src/periods.ts:32-52`).
  The same setting decides the number-series year (see VX-08).
- A student carries tuition + hostel + mess + transport, often on terms of unequal length plus instalments (SCH-G01,
  G02; HED-G06, G07).

## Decision drivers

- BR-BIL-01 idempotency and the resumable run (NFR-02, ADR-0015 addendum D): unchanged per stream.
- BR-MNY-02: tax per line rounded half-up, with the total as the sum of rounded lines.
- Non-negotiable 12: calendars are stored data, not code per organisation type.
- §6 expand → migrate → contract. OQ-72's protection against a cycle change must survive **per stream**.

## Options considered

| Option | Pros | Cons |
|---|---|---|
| A. Relax the constraints (drop OQ-72, allow many plans per target) | Cheap | Loses cycle-change protection. BR-BIL-02 resolution becomes ambiguous |
| **B. A `billing_schedule` dimension; instalments as stored periods** | Each stream keeps today's guarantees. An instalment is an ordinary recurring invoice for a stored period, with no new source and no uniqueness exception | More invoices per account (mitigated by a consolidated statement). OQ-63 superseded |
| C. Ad-hoc invoices only for terms and instalments | No schema change | No idempotent resumable runs. Manual. Error-prone at 30k |

## Proposed decision

Option B.

1. **`billing_schedule`** per property: `code`, name, `calendar_kind ∈ {computed, stored}`, `cycle` (for `computed`),
   `anchor_month`, `route_id` (optional default). Each property gets a `default` schedule, backfilled from
   `property_billing.cycle` with anchor = `financial_year_start_month`. **That reproduces today's behaviour exactly.**
2. **`billing_period`** rows for `stored` schedules: name, start, end, issue date, due date, `share_bp`
   (0 to 10000). A pure domain function validates that shares sum to 10000 and that periods neither overlap nor leave
   gaps where the schedule says contiguous.
3. **Instalment amount**: for each plan line, the amount for a period is the annual amount × share, rounded half-up.
   The **last** instalment takes the remainder, so the sum equals the annual amount exactly. Tax is then computed per line
   on that amount (BR-MNY-02). This is a pure domain function with property-based tests.
4. **Re-keys**:
   - `fee_plan.schedule_id`.
   - Assignment uniqueness becomes (target_type, target_id, **schedule_id**), and BR-BIL-02 resolution runs per schedule.
   - `invoice.schedule_id`.
   - The no-overlap exclusion becomes (account_id, **schedule_id**, daterange).
   - `invoice_recurring_once` is **kept** (it is BR-BIL-01).
5. **Runs** are per schedule (`invoice_run.schedule_id`). A run snapshots the stored periods it uses, so a later edit
   of a period never changes a resumed run.
6. **Cohort targets** (programme × batch × term) are expressed through structure nodes or unit types in W3b. A new
   target type waits for a BRD requirement.

## Consequences

- Positive: concurrent fee streams and instalments with every existing guarantee intact, per stream.
- Negative: more invoices, which needs a consolidated statement view and reminder grouping. Reports need a schedule
  dimension.
- Risk: the second schedule can be enabled only after the contract release. Until then the old, stricter constraints
  win (transition rule).

## Migration and transition plan

Receivables (delta V3). W1 carries expand, migrate and contract with only the default schedule. W3b turns on stored
calendars.

| Release | Step |
|---|---|
| N (expand) | Create `billing_schedule` and `billing_period`. Add nullable `schedule_id` on `fee_plan`, `fee_plan_assignment`, `invoice` and `invoice_run`. Add the new unique (tenant, property, target_type, target_id, schedule_id) and the new exclusion (account_id, schedule_id, daterange) **alongside** the old ones |
| N (migrate) | Backfill the default schedule and every `schedule_id`. `NOT NULL` through `NOT VALID` → `VALIDATE` |
| N+1 (contract) | Drop `fee_plan_assignment_one_live_target` (`0033:124-126`) and `invoice_recurring_no_overlap` (`0031:90-92`) |
| W3b | Flag `bil.multi_schedule` (enable-after-contract test) and `bil.stored_calendar` |

## Test obligations

Placeholder ids `CAP-05.n`.

- `CAP-05.1: the default schedule reproduces today's periods for every cycle and anchor` (unit, property-based).
- `CAP-05.2: instalment shares sum to 10000 bp and amounts sum exactly to the annual amount` (property-based).
- `CAP-05.3 (concurrency): two instalment runs on overlapping schedules create no duplicate demand (BR-BIL-01)`.
- `CAP-05.4: a crash mid-run resumes with the same snapshot and issue date`.
- `CAP-05.5: a cycle change still cannot create an overlapping period within one schedule (OQ-72 per stream)`.
- `CAP-05.6 (simulated clock): AY ≠ FY rollover; instalment due dates and overdue (BR-BIL-06) in property timezone`.
- `BR-BIL-01: re-running a schedule period creates nothing new`.
- Isolation: the `ps_system` instalment scheduler enumerates tenants and runs per tenant as `ps_app`.

## Open questions and rulings needed

- BR-BIL-02 amendment wording; OQ-63 supersession; OQ-72 re-scope. Owner, at the BRD revision.
- Does a schedule belong to a route, or may plans of two routes share a schedule? Proposed: schedules are route-agnostic
  and plans carry the route.
- Pro-rata (BR-BIL-07) on stored periods: by days of the stored period? Proposed: yes. The CA confirms.

## Links

- R2 §4 (a), R2-F01, F05, F08: [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- Binding: [ADR-0015](../../../../adr/0015-receivables-ledger-credit-and-posting-gate.md) (OQ-72, addendum D)
- VX-08: [VX-08-numbering-fy-independent-of-billing-calendar.md](VX-08-numbering-fy-independent-of-billing-calendar.md)
