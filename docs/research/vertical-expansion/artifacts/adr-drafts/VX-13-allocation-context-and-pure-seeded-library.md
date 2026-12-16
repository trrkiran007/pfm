# VX-13: Allocation context and a pure seeded allocation library

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 13, §3 "Allocation engine"; R3-F09; 03 §3 disagreement "Allocation engine" (R2 accepted)
- Themes: CAP-13 (allocation engine)
- Wave: **W4**, parallel to W3 (no Receivables). It is a prerequisite of university hostels and hospital staff
  quarters.
- Requires: new BRD requirements. **BR-PRK-01..09 stay untouched**: parking remains in property_registry. Adding the
  library to the domain allowlist needs its own ADR under ADR-0000 ("a new dependency in the domain allowlist"). Counsel
  checks eligibility attributes (R3-F09).
- Depends on: VX-02 (`unit_kind.draw_eligible`, `occupancy_kind.exclusive_per_unit`), VX-03 (coded eligibility flags,
  roommate members). Depended on by: E2E-V09.

## Context

- The parking draw is a seeded PRNG in the domain, auditable and immutable (BR-PRK-06), serving `flat` units only
  (`packages/application/property-registry/src/registry-service.ts:1610`). It allots space → flat, never → person.
- Hostel allotment needs rounds, applications, preferences, pools (gender, year, category), merit or seeded-random
  ordering, roommate groups, waitlists, and offer → accept → lapse (HED-G05; HOSL-G10).
- The final arbiter of "no bed let twice" is residency's occupancy exclusion
  (`infra/db/migrations/0011_residency.sql:56-59`), extended for `exclusive_per_unit` kinds (VX-02, delta S3).

## Decision drivers

- CLAUDE.md §4: the domain is deterministic. The seed is passed in and no `Math.random()` is used.
- §5: one-hop synchronous calls only. Published commands are idempotent and the caller tolerates failure.
- BR-PRK rules bind parking: do not disturb a built and tested aggregate (03 §3).
- R3-F09: eligibility attributes are coded flags that the institution asserts. No documents or reasons.

## Options considered

| Option | Pros | Cons |
|---|---|---|
| A. Generalise the parking draw into one generic schema for parking and beds | One engine | Reopens BR-PRK-01..09 and a tested aggregate. Parking semantics (serving tags, tandem) leak into beds |
| B. Allocation inside residency | Close to occupancy | Residency grows a workflow engine (rounds, offers, waitlists) |
| **C. A new `allocation` context + a pure library; parking unchanged** | Clean ownership. The library is reusable by parking later, by choice | One more context. A residency command per acceptance |

## Proposed decision

Option C.

1. **Pure library** `@propsquare/allocation-kernel` (name provisional), on the domain allowlist:
   - a seeded PRNG plus a matching algorithm over plain arrays (applicants, preferences, pools, groups, capacities);
   - no I/O and no context types;
   - deterministic for a given seed and input;
   - property-based tests.
2. **`allocation` context**: `round` (`draft → open → closed → drawn → confirmed`), `pool` (coded eligibility flags),
   `application`, `preference`, `group` (roommates), `offer` (`offered → accepted | declined | lapsed | conflicted`),
   `waitlist_entry`.
   - A confirmed round is immutable. Its seed, input snapshot and output are stored for audit, so a re-run reproduces it.
3. **Inventory**: the round snapshots candidate units through `PropertyRegistryQueries` (units with
   `draw_eligible`) and current occupancy through `ResidencyQueries.getOccupanciesOverlapping`.
4. **Acceptance**: residency's idempotent published command `CreateOccupancyFromOffer` (key: offer id) runs in
   residency's own transaction. Residency's exclusion is final. On a conflict, the offer moves to `conflicted` and the
   next waitlisted applicant is offered.
5. **Lapse**: a scheduled job (injected clock) lapses unaccepted offers at the deadline in property time and promotes
   the waitlist.
6. **Events**:
   - `allocation.round.drawn.v1`
   - `allocation.round.confirmed.v1`
   - `allocation.offer.made.v1`
   - `allocation.offer.accepted.v1`
   - `allocation.offer.lapsed.v1`
   - `allocation.offer.conflicted.v1`

   Communications notifies applicants. Ids and codes only.
7. **Eligibility**: pool attributes are coded flags (`pool.gender_code`, `year_code`, `category_code`,
   `priority_granted`). Reasons, documents and diagnoses are never stored. Reports show aggregates only.

## Consequences

- Positive: hostels and quarters get an auditable lottery or merit allotment. Parking may adopt the library later with
  no forced change.
- Negative: a new context, schema and module. Acceptance is eventually consistent with occupancy, with `conflicted` as
  the safety valve.
- Risk: a 10,000-applicant round must finish within the target (< 5 min, R3 §5). The library is in-memory.

## Migration and transition plan

New schema `allocation` (delta AL1) with common columns, RLS FORCE, outbox/inbox/idempotency. Module code
`allocation`. Residency adds the `CreateOccupancyFromOffer` command (code plus an idempotency row, no schema beyond S3).
Flag `alc.rounds`.

## Test obligations

Placeholder ids `CAP-13.n`.

- `CAP-13.1: the same seed and input reproduce the same allotment` (property-based).
- `CAP-13.2 (concurrency): two offers racing for the last bed; one occupancy, the other conflicted and the waitlist
  promoted`.
- `CAP-13.3 (concurrency): accept racing lapse at the deadline; exactly one outcome`.
- `CAP-13.4 (concurrency): two staff confirming one round; one confirmation`.
- `CAP-13.5 (simulated clock): offer lapse at the deadline in property time`.
- `CAP-13.6: a confirmed round is immutable (409 INVALID_STATE)`.
- `CAP-13.7: eligibility flags carry no free text; audit side-car seals them`.
- `BR-PRK-06: parking draw behaviour unchanged` (regression).
- Isolation: the `ps_system` round scheduler names an explicit tenant. Offer ids across tenants give 404.
- Performance: k6 allotment of 10,000 applicants within the target.

## Open questions and rulings needed

- BRD: requirement ids for rounds, pools and offers. Counsel: which eligibility codes are lawful to hold (category,
  disability priority).
- Package name and allowlist entry: an ADR under ADR-0000.

## Links

- R2 §3: [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- R3-F09, E2E-V09: [../../reviews/R3-security-delivery-qa.md](../../reviews/R3-security-delivery-qa.md)
- Binding: [ADR-0001](../../../../adr/0001-modular-monolith-with-clean-architecture.md), [ADR-0005](../../../../adr/0005-inter-context-communication.md)
