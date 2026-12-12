# SV-04: Permit process manager in `estate-ops` (v0 and full) and the VX-10a deposit-liability carve-out

- Status: **Proposed — research draft, not accepted.** Not in `docs/adr/`. Becomes an ADR amending ADR-0006 (a second
  cross-context flow, orchestrated) only after the BRD tags `PMT-xx` and the owner approves.
- Date: 2026-12-13
- Origin: R2-F10, R2-F13, R2-F15, R2 §4 and §5.2; R3 §5.3 (permit v0), R3-F04; R1-F07; 01 §12.2; Track D HRS-G01,
  HRS-G02, HRS-G04, HRS-G11
- Themes: SVC-05, SVC-09 (deposit), SVC-10 (permit-linked bookings)
- Wave / lane: Lane B. **Permit v0 ≈ 2–3 TI** on built code only (after SV-02). **Full permit ≈ 4–6 TI** after VX-10a
  (Lane A, ≈ 1–1.5 TI) and the minimal `visitors` pass (SV-05).
- Depends on: SV-01, SV-02, SV-03; VX-10a (full only); SV-05 (full only). Depended on by: E2E-SV01 (v0), the developer
  handover pack.
- **Amends earlier drafts:** VX-10 (carve-out VX-10a: deposit liability only, no refund, no payee bank data, no D13);
  ADR-0006 premise ("one cross-context flow") no longer holds.

## Context

- Built pieces (Track D §4, R3 §5.3): an amenity with approval and a BKG-12 day deposit; ad-hoc invoices; the published
  `AccountStandingQuery` (`packages/application/receivables/src/public.ts:39`); communications requests (ADR-0018).
- Missing for the full flow (R2-F10): no reply that a deposit invoice is settled; a cheque bounce reopens a paid invoice
  (ADR-0011, `paid → posted`) after the permit is active; out-of-order events; a v1/v2 dual-publish window makes an
  inbox keyed on event id apply twice; event-drafted invoices have no business key (`0031` has no origin columns,
  R2-F15).
- Receivables already publishes `receivables.invoice.settlement-changed.v1`
  (`packages/contracts/src/events/receivables.ts:64-78`) with `state ∈ {posted, partially_paid, paid}`, but its `cause`
  is the literal `credit_reversal` only. R2 proposed new `receivables.invoice.settled.v1` / `reopened.v1`.
- Existing booking-deposit ledger names are taken: ledger `deposit_released` and advance origin `deposit_release`
  (`0109_receivables_deposit_release.sql:9-15`, `0111_receivables_deposit_released_admitted.sql:7-10`). A long-lived
  security deposit needs distinct names.
- ADR-0006 rejected an orchestrator because there was one cross-context flow. Permits make a second, with four
  participants.

## Decision

### A. The permit aggregate is a process manager inside `estate-ops`

1. **States** (pure domain state machine, one test per legal and illegal transition; illegal → 409 `INVALID_STATE`):

   | From | To |
   |---|---|
   | `requested` | `approved`, `rejected`, `cancelled`, `needs_reschedule` |
   | `needs_reschedule` | `requested` (new slot), `cancelled` |
   | `approved` | `active`, `cancelled`, `needs_reschedule` |
   | `active` | `completed`, `suspended` |
   | `suspended` | `active` (cause cleared), `cancelled` |
   | `completed` | `inspected` |
   | `inspected` | `closed` |

2. **`estate_ops.permit`**: `kind_code` (platform vocabulary: `move_in`, `move_out`, `renovation`, `interior`,
   `tenant_move_in`, `facade`, `ev_charger`, `cctv`, `technician`, `shoot`, `camp`), `unit_id`,
   `requested_by_member_id`, `contractor_vendor_id NULL`, `crew_count`, `window tstzrange`, `state`, `version`,
   `rule_version`, `standing_snapshot jsonb` (account ids, oldest overdue due date, flag; no amounts beyond what
   `AccountStanding` returns). No worker PII (crew are passes in `visitors`).
3. **`estate_ops.permit_step`**: (`permit_id`, `step_code` ∈ {`booking`, `fee`, `deposit`, `passes`}) unique;
   `external_ref uuid` (booking id, invoice id, pass batch id), `state` ∈ {`pending`, `done`, `failed`, `compensated`},
   `last_event_version integer`. The permit decides on step rows, never on a cross-schema read.
4. **`estate_ops.permit_rule`**: rules as data per property and kind (NN 12): allowed hours, notice days, blackout
   dates, fee charge head, deposit charge head and tier by scope, approval chain (shared-kernel approval policy),
   whether move-out needs a clear `AccountStanding`, whether cheque deposits may activate "subject to realisation".

### B. Steps and events (all outbox; origin keys everywhere)

5. **Request.** One transaction: permit `requested`, steps `booking` (if the rule names an amenity), `fee`, `deposit`
   rows `pending`; event `estate-ops.permit.requested.v1 {permitId, permitVersion, unitId, amenityId, window}`.
   - Bookings consumes it and creates the lift/loading-bay booking as **`pending_approval`** with
     `approval_source = 'permit'` and `origin_context = 'estate-ops'`, `origin_ref = permitId` (partial unique among
     non-terminal bookings). The exclusion constraint covers `pending_approval`, so the slot is protected immediately
     (BR-BKG-01).
   - Bookings replies with the existing `bookings.booking.created.v1` (additive field `originRef`) or
     `bookings.booking.rejected.v1` (slot taken) → permit `needs_reschedule`.
6. **Approve.** Maker-checker (requester ≠ approver). For move-out, the use case calls `AccountStandingQuery` (the only
   Receivables binding, SV-02 G3) and stores the snapshot; a committee override needs a reason code and a second
   approver. Event `estate-ops.permit.approved.v1`.
   - Bookings approves the linked booking. **Only the permit can approve or cancel a booking with
     `approval_source = permit`** (staff approval endpoint answers 409 `INVALID_STATE`).
   - Receivables (consumer class `draft_or_autopost_by_receivables_rule`, SV-02 G4) drafts the fee invoice and the
     deposit demand with origin keys (`estate-ops`, permitId, `fee` | `deposit`); auto-post is Receivables' own stored
     setting.
7. **Settlement reply.** Receivables publishes **`receivables.invoice.settlement-changed.v2`** alongside v1 for one
   release (CLAUDE.md §9): adds `cause ∈ {credit_reversal, payment, payment_reversal, cheque_bounce,
   credit_application, cheque_cleared}`, `originContext`, `originRef`, `originPurpose`, and `realisation ∈ {final,
   provisional}`. The permit maps `state = paid` to "settled" and a move away from `paid` to "reopened". This reuses the
   existing event family rather than adding two event types (R2's `invoice.settled.v1`/`reopened.v1` is the
   alternative; see Open questions).
8. **Activate.** When `fee` and `deposit` steps are `done` (cheques: `realisation = final`, unless the rule allows
   "subject to realisation"), the permit goes `active` and emits `estate-ops.permit.activated.v1`. Full version only:
   `visitors` issues crew and goods passes keyed by (`permitId`, pass kind) (SV-05).
9. **Compensations** (forward-only; never deleting money):

   | Trigger | Permit | Downstream |
   |---|---|---|
   | Deposit invoice reopened (bounce, reversal) | `suspended` | `estate-ops.permit.suspended.v1` → `visitors` revokes passes |
   | `bookings.booking.cancelled.v1` (amenity closed, blackout) | `needs_reschedule` | Notice to requester |
   | Cancelled before activation | `cancelled` | Fee: Receivables cancels the draft or (if posted) credit-notes it (VX-10); deposit, if held: `estate-ops.permit.deposit-decided.v1 {decision: release}` |
   | Completed + inspected | `inspected` → `closed` | `estate-ops.permit.deposit-decided.v1 {decision: release | deduct, deductions[]}`; deductions are ad-hoc invoices settled by credit application |

10. **Ordering and versioning.** Every permit event carries `permitVersion`. Consumers store the last version applied
    per (`consumer`, `permitId`) and ignore older ones; handlers re-read their own state (ADR-0006). The dual-publish
    window of a `.v2` is handled by an inbox **business key** (`consumer`, `aggregateId`, `aggregateVersion`) in
    addition to the event id.
11. **Liveness.** A sweeper (injected clock, `ps_system` fan-out → per-tenant `ps_app` job) alerts on any permit in
    `requested`, `approved` or `needs_reschedule` past the stored SLA, and on any `permit_step` `pending` past its SLA.
    Dead letters follow §9.

### C. Permit v0 (≈ 2–3 TI, built code only)

12. v0 ships decisions 1–6 for kinds `move_in`, `move_out`, `renovation`, single-step maker-checker, the BKG-12 **day**
    deposit on the booking (not VX-10a), the fee as an ad-hoc invoice drafted from the event, notices (approved,
    rejected, reminder the day before), a front-desk "today's permits" list, and a **printable permit document with a
    QR encoding the permit UUID**. The QR is a lookup key, not a bearer credential: the guard opens it in the staff
    console and the server decides validity (API-04). No passes, no inspections, no long-lived deposit. Activation in
    v0 = approval + fee posted (not necessarily paid), per stored rule.
13. v0 needs no `visitors` context and no Receivables schema change other than the invoice origin columns
    (decision 15), which v0 may defer by keying idempotency on the inbox business key only.

### D. VX-10a — deposit liability only (Lane A, ≈ 1–1.5 TI)

14. Expand-only migration in `receivables` (CHECK widenings `NOT VALID` → `VALIDATE`, R2-F14):
    - `charge_head.nature text NOT NULL DEFAULT 'income' CHECK (nature IN ('income','deposit'))`;
    - `billable_account.deposit_balance_minor bigint NOT NULL DEFAULT 0 CHECK (deposit_balance_minor >= 0)` — a third
      cache, a liability, **never auto-applied**;
    - ledger types `security_deposit_held`, `security_deposit_released` (distinct from the booking `deposit_released`);
    - advance origin `security_deposit_release` (`ref_type = 'invoice'`, the deposit invoice), with a trigger like 0109
      requiring the lot amount to equal the release entry.
    - Allocation of a `deposit`-nature line posts `security_deposit_held` and moves the amount into the deposit cache.
      Release (staff, approval, SoD) posts `security_deposit_released` and creates an advance lot. **No refund
      aggregate, no payee bank data, no D13.** Deductions are ordinary ad-hoc invoices settled by credit.
    - Nightly reconciliation (R-01) recomputes the deposit cache from the ledger; BR-MNY-04 wording grows to three
      caches.
15. **Invoice origin keys** (R2-F15): `invoice.origin_context text`, `origin_ref uuid`, `origin_purpose text`, partial
    unique (`tenant_id`, `origin_context`, `origin_ref`, `origin_purpose`) WHERE `status <> 'cancelled'`; frozen after
    posting by the fail-closed guard (SV-07 decision 6). Same pattern on bookings (`origin_context`, `origin_ref`).

## Consequences

- Positive: v0 sells on built code; the full flow is resumable, idempotent and observable; compensations never edit
  money.
- Positive: the deposit is a true liability (not advance credit that could settle dues by accident).
- Negative: a second orchestrated flow; `estate-ops` must own step state, versions and a sweeper.
- Negative: `settlement-changed.v2` widens a published event; all existing consumers must tolerate the new causes.
- Risk: refunds of deposits to a bank (money out) remain undecided until D13 (VX-10). Until then "release" means
  advance credit only, which suits residents who stay but not owners who leave.

## Alternatives considered

| Option | Why not |
|---|---|
| Choreography only (no step table) | Slot lost between request and approval; no single place to see a stuck permit (R2-F10) |
| Permit inside bookings | Bookings would own fees, deposits and passes; violates context ownership |
| Synchronous calls to bookings/receivables | Dual writes; NN 11 |
| New `receivables.invoice.settled.v1` and `reopened.v1` (R2) | Two new types next to an existing `settlement-changed` family; kept as fallback if widening v1's cause is judged breaking |
| Use the BKG-12 booking deposit for renovations | Booking deposits are day-scoped and released by the booking flow; renovations hold for weeks |
| Full VX-10 before permits | Ties permits to D13 and the end of the serial chain (R2-F13) |

## Requirement and finding references

- Candidate `PMT-01..PMT-10` (request, rules, dues check, approval, booking link, fee, deposit, activation,
  compensation, closure); `BR-PMT-01` (only the permit approves a permit-linked booking); `BR-MNY-04` amendment (deposit
  cache).
- Themes SVC-05, SVC-09, SVC-10. Gaps HRS-G01, HRS-G02, HRS-G04, HRS-G05, HRS-G11, UTL-G15, VRT-G20. Findings R2-F10,
  R2-F13, R2-F15, R3-F04, R1-F07. Journey E2E-SV01.

## Tests that prove it

- `PMT-xx: one test per legal and per illegal permit transition` (domain).
- `BR-BKG-01 / PMT-xx: 50 concurrent permit requests for one lift slot yield one pending_approval booking` (E2E-07
  harness).
- `PMT-xx: two approvers at once leave one transition; the other gets 409 VERSION_CONFLICT`.
- `BR-PMT-01: staff approval of a permit-linked booking → 409 INVALID_STATE`.
- `PMT-xx: replaying estate-ops.permit.approved.v1 (same and v2 twin) drafts one fee and one deposit invoice`
  (origin-key partial unique + inbox business key).
- `PMT-xx: a bounced deposit cheque suspends an active permit and revokes its passes`.
- `PMT-xx: an older permitVersion arriving after a newer one changes nothing`.
- `PMT-xx: a permit stuck in approved past the SLA raises one alert` (simulated clock, property timezone, window across
  midnight).
- `BR-MNY-04: deposit_balance_minor equals the ledger recomputation after hold, release and deduction`.
- `BR-MNY-03: invoice origin columns are frozen after posting`.
- `NFR-08: every permit endpoint and the fee/deposit consumers are tenant- and property-isolated`.
- `BR-VIS-01: a move-out dues block never revokes daily-help or delivery passes`.

## Open questions

- Owner: is widening `settlement-changed` to v2 preferred over two new event types?
- Owner: may a permit activate on a cheque "subject to realisation" (per-property setting, default off)?
- Counsel: may an association refuse a move-out NOC for dues (state co-operative law), or only record it?
- CA: GST on security deposits and on forfeited deductions (VX-10 CA question extended).
- Owner (D13): when may a released deposit be refunded to a bank account rather than advance credit?
