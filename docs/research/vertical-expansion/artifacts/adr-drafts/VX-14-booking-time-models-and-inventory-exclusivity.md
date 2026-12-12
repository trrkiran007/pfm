# VX-14: Booking time models and inventory exclusivity

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 14, §4 design (f); R2 §1 claim "Booking ≤ 1 day" (partially); R2-F12; 03 §3 "Is MOB a wedge?"
  (MOB is served as a **configuration pack** on the R1 Commercial Building template once CAP-12 ships)
- Themes: CAP-12 (booking extensions: nightly stays, recurring series, non-member bookers, limits)
- Wave: **W1**, in parallel with the Receivables stream (bookings context)
- Requires: BRD requirements for nightly stays and non-member bookers. R1 items pulled into W1 at the BRD revision:
  BKG-15 (recurring), MEM-11 (guest passes), AMN-12 (multi-resource). **BR-BKG-01/02 are unchanged.** The exclusion and
  the lock-plus-sum stay the proof. No BRD §7 amendment.
- Depends on: VX-02 (unit kind), VX-01 (`hasUnits` from the copy, used by the booking unit rule). Depended on by:
  E2E-V05 (guest house), E2E-V03 (MOB chamber series).

> **Correction notice (2026-12-13).** Some recommendations here were checked against the code later and
> corrected. Where this file and the [corrections table](../../../service-vendor-ecosystem/artifacts/README.md#corrections-found-while-writing-the-artifacts) disagree, the corrections table wins:
>
> - **C5:** event names fixed to kebab-case in place (the event-name regex rejects underscores).

## Context

- `booking_exclusive_no_overlap` excludes on `blocked_during` (`infra/db/migrations/0022_bookings.sql:176-178`,
  re-created with `checked_in` in `0026_bookings_checked_in_blocks.sql:8`). It is **length-agnostic**. No DB duration cap
  exists.
- The slot model is a weekday window grid, `slot_minutes` 15–1440 in steps of 5 (`0022:25`), with consecutive slots
  (`packages/domain/bookings/src/quote.ts:30-33`). Consecutive slots can cross midnight only with 00:00–24:00 windows and
  no buffer. What is really missing is a check-in/check-out model and per-night pricing.
- `capacity` is 1–500 (`0022:20`). `member_id NOT NULL` (`0022:134`). The unit rule is application-level and depends on
  `hasUnits` (`packages/application/bookings/src/booking-service.ts:197`; VX-01).
- **Cross-context exclusivity** (R2-F12): a guest-house room that is both a bookings amenity (nights) and a residency
  unit (long stays) could be let twice. No DB constraint can span two schemas.

## Decision drivers

- Non-negotiable 10: no double bookings, proven in the database.
- §5: no cross-schema constraints, and published queries may be stale.
- §6 bookings rule: the insert transaction first expires stale holds; availability treats an expired hold as free
  (BKG-04).

## Options considered

| Topic | Options | Choice |
|---|---|---|
| Nightly stays | (a) multi-slot of 1440 min; (b) a `night` time model | **(b)**: real check-in/check-out times, per-night pricing, nights as the unit of limits |
| Dual-listed space | (a) allow both, reconcile; (b) one inventory mode per space at a time | **(b)**: a space is either bookable or occupiable at any time |
| Non-member bookers | (a) synthetic members; (b) `booker_kind` | **(b)**: no fake people in residency |
| Limits | (a) widen CHECKs to new constants; (b) safe ceiling in DB, stored limit in settings | **(b)**: configuration is data |

## Proposed decision

1. **`amenity.time_model ∈ {slot, night}`** (default `slot`), with `checkin_minute` and `checkout_minute`. A night
   booking's range is `[d1 @ checkin, dN @ checkout + buffer)` in the property timezone, stored as `tstzrange` in the
   existing `blocked_during`. The exclusion is unchanged.
2. **Price basis `per_night`**. Weekend and peak rules apply by **night date**. The advance window, notice and per-member
   limits count nights. Shared dorms use the existing lock-plus-sum (BR-BKG-02).
3. **Long stays** (≥ 90 days, recurring billing) belong to residency occupancy, not bookings.
4. **Inventory mode**: `property_registry.unit.inventory_mode ∈ {occupiable, bookable}` (default `occupiable`).
   - A night-model amenity may link a `unit_id` (registry reference, no FK). That unit must be `bookable`.
   - **Mode switch** is two-phase, owned by registry:
     1. `occupiable → switching`. An event `property-registry.unit.inventory-mode-changed.v1` is published.
     2. Bookings and residency keep **local projections** of the mode, updated by that event. Each refuses new
        commitments on a unit not in its own mode, checked inside its own insert transaction.
     3. Registry calls `BookingsQueries.hasFutureCommitments(unitIds)` and
        `ResidencyQueries.hasFutureOccupancy(unitIds)`.
     4. If both are false, `switching → bookable` (or the reverse) and a second event is published. Otherwise the switch
        is refused (409 `INVENTORY_COMMITTED`).
   - The residual race (an event not yet consumed) is bounded by the projection lag. It is covered by a nightly
     cross-check that alerts and never auto-corrects.
5. **Bookers**: `booking.booker_kind ∈ {member, guest, department}` (default `member`). `member_id` is nullable with
   CHECK `(booker_kind = 'member') = (member_id IS NOT NULL)`. A guest carries a guest-pass reference (MEM-11). A
   department carries a structure-node id. Eligibility and limits apply per booker kind.
6. **Limits**: CHECKs become safe ceilings (for example `capacity BETWEEN 1 AND 100000`, `slot_minutes BETWEEN 5 AND 1440`).
   The effective limits are platform settings with the BRD defaults (500, 15).
7. **Recurring series** (`booking_series`, BKG-15 shape): expansion is a pure function. Each occurrence is an ordinary
   booking under the exclusion. A conflicting occurrence is reported, never silently skipped. Composite all-or-nothing
   bookings (chamber + equipment) are one transaction over several amenity rows, locked in ascending amenity id.

## Consequences

- Positive: guest houses, attendant rooms and MOB chambers on weekly series, all still proven by the DB constraint.
- Negative: two local projections of the inventory mode, plus a reconciliation job.
- Risk: the mode-switch race window. Mitigated by `switching` and the alerting cross-check. It cannot be proven in one
  database by design (§5).

## Migration and transition plan

Bookings (deltas B1 to B5), registry (R4), residency (S6, the projection). Each schema has its own file.

| Release | Step |
|---|---|
| N (expand) | `amenity.time_model DEFAULT 'slot'`, check-in/out columns, `per_night` basis (widen CHECK), `booker_kind DEFAULT 'member'`, the new booker CHECK `NOT VALID`, `booking_series`, `amenity.unit_id`, local mode projections. Registry `unit.inventory_mode DEFAULT 'occupiable'` |
| N (migrate) | `VALIDATE` the booker CHECK (all rows are members) |
| N+1 (contract) | `ALTER COLUMN member_id DROP NOT NULL` (`0022:134`). Replace the capacity and slot CHECKs (`0022:20,25`) with the ceilings |

Flags: `bkg.night_stays`, `bkg.recurring`, `bkg.non_member_bookers`, `prp.inventory_mode`.

## Test obligations

Placeholder ids `CAP-12.n`.

- `BR-BKG-01 (concurrency): nightly stays across midnight with hold expiry; 50 parallel clients, exactly one winner`
  (E2E-07 pattern, E2E-V05).
- `CAP-12.1 (concurrency): a recurring series and a single booking for the same slot; the conflict is reported, one
  wins`.
- `CAP-12.2 (concurrency): composite chamber + equipment against two bookers; all or nothing`.
- `CAP-12.3: per-night pricing by night date with weekend rules` (unit).
- `CAP-12.4: an inventory-mode switch is refused while either context has future commitments`.
- `CAP-12.5: a booking on a unit in switching or occupiable mode is refused`.
- `CAP-12.6 (simulated clock): series end dates; hold expiry`.
- Isolation: guest and department bookings per tenant. The projection consumers are idempotent (inbox).

## Open questions and rulings needed

- BRD: nightly stays and non-member bookers as requirements. Guest data retention (short; VX-15 visitor rules apply).
- Should the night model also need "attendant pass" linkage? **No.** Passes are never linked below building level
  (R3-F08).

## Links

- R2 §4 (f), R2-F12: [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- E2E-V03, E2E-V05: [../../reviews/R3-security-delivery-qa.md](../../reviews/R3-security-delivery-qa.md)
- Binding: [ADR-0006](../../../../adr/0006-transactional-outbox-and-bullmq.md), [ADR-0011](../../../../adr/0011-payment-and-invoice-state-machine-rulings.md)
