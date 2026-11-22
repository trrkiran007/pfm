# ADR-0007: Data consistency and financial integrity

- Status: Accepted
- Date: 2026-11-21

## Context

Risk R-01: wrong totals, duplicate invoices or receipts destroy trust quickly. The BRD's mitigation
is ledger-first design, database constraints, idempotency, a reconciliation job and rule-level
tests. This ADR fixes how each is implemented.

## Decision

Money

- Integer paise in `bigint`; a `Money` value object in the domain; no floating point anywhere
  (BR-MNY-01). Tax per line, rounded half-up; totals are sums of rounded lines; rupee round-off is
  its own line (BR-MNY-02).

Ledger-first

- Every financial change inserts a `ledger_entry` (append-only) in the same transaction, with
  `balance_after`. `billable_account.balance` and `advance_balance` are caches that must equal the
  ledger recomputation (BR-MNY-04).
- Posted invoices, payments and receipts are never updated in substance or deleted (BR-MNY-03).
  Corrections are reversals and cancellations.
- All of this lives in the single receivables context so posting, allocation, numbering, ledger and
  receipt creation are one ACID transaction.

Locking

- Allocation and posting lock the `billable_account` row(s) with `SELECT ... FOR UPDATE`.
- Lock order is fixed to prevent deadlocks: accounts in ascending id, then invoices, then the
  `number_series` row last so it is held for the shortest time.

Gapless numbering

- Numbers come from a `number_series` row locked with `SELECT ... FOR UPDATE`, incremented and
  assigned inside the posting transaction (BR-MNY-05). Database sequences are never used because
  they leave gaps on rollback.
- Cancelled documents keep their number (BIL-10, RCT-06). Drafts have none. "Next number" is
  editable only before first use (ADM-04).
- PDFs are rendered asynchronously after commit; the number is never assigned by the renderer.
- Invoice runs post in bounded batches so the series lock is not held for the whole run.

Idempotency

- HTTP: `Idempotency-Key` required on writes that create money or bookings; stored with a request
  hash and the first response in the context's `idempotency_key` table, in the same transaction.
- Webhooks: unique constraint on gateway payment id per credential (BR-PAY-02).
- Invoice runs: unique constraint for recurring invoices per account, fee plan and period
  (BR-BIL-01); the run stores its input snapshot and progress and resumes without duplicates
  (NFR-02).
- Receipts: unique constraint of one receipt per payment (BR-PAY-08).
- Events: inbox dedupe (ADR-0006). Notifications: key of event id, recipient, channel (BR-COM-02).

Bookings

- Exclusive amenities: `btree_gist` exclusion constraint on amenity and `tstzrange` (buffers
  included) for statuses `held`, `pending_approval`, `confirmed`, `checked_in` (BR-BKG-01, addendum OQ-52). A violation maps to
  409 `BOOKING_SLOT_TAKEN`.
- Shared amenities: per-amenity advisory or row lock, then a sum of overlapping head counts against
  capacity (BR-BKG-02).
- The booking insert transaction first expires stale holds for that amenity; a sweep job handles
  the rest. Availability reads ignore expired holds.

Parking: one active allotment per space by database constraint (BR-PRK-01). Draws store seed, rule
set and input snapshot and are reproducible (BR-PRK-06).

Reconciliation

- A scheduled job per property recomputes balances from the ledger, checks number series for gaps
  and duplicates, and checks one-receipt-per-successful-payment. A mismatch raises an alert and a
  finding record; it is never auto-corrected.

Optimistic concurrency: `version` on every row; stale updates return 409 `VERSION_CONFLICT`.

## Consequences

- Positive: the BRD's financial invariants hold by construction and by constraint, not by
  convention; concurrency tests (RCT-02, E2E-07) have a deterministic basis.
- Negative: the `number_series` row serialises postings per property and series. Throughput is
  bounded by transaction duration; posting transactions must stay short and do no I/O beyond the
  database.
- Negative: more rows and more locking than a mutable-balance design.

## Alternatives considered

- Database sequences with gap repair: rejected; gaps are not repairable under audit.
- Mutable balances without a ledger: rejected; violates BR-MNY-03/04.
- Application-level booking overlap checks only: rejected; BR-BKG-01 requires a database
  constraint.
- Serializable isolation everywhere: rejected; retry storms; targeted locks are clearer.

## Addendum OQ-52 (2026-11-22): checked-in bookings keep blocking

The I3 architect review (B1) found that `confirmed` → `checked_in` removed a booking from the exclusion
constraint, availability and shared-capacity sums, so the rest of a checked-in booking could be
booked again. Owner ruling: `checked_in` blocks its slot like `held`, `pending_approval` and
`confirmed` in the database constraint, availability, shared capacity and the mode-change guard. The
constraint change ships as a forward migration; 0022 is not edited.

Two sets deliberately do not gain `checked_in`:

- Booking limits: BR-BKG-04 lists held, pending and confirmed, and BRD section 7 takes precedence
  (OQ-57, accepted 2026-11-22).
- Bookings cancelled by a maintenance closure: `checked_in` → `cancelled` is not a legal transition.

## Addendum OQ-67 (2026-11-22): posting gate precedes account locks

The lock order gains a first step: the property's `property_billing` row (`FOR SHARE` for posting and
cancellation, `FOR UPDATE` for a collecting-entity change), then accounts ascending id, then
invoices, then `number_series` last. See ADR-0015.

## Related requirements

BR-MNY-01 to 06, BR-BIL-01, BR-BIL-03, BR-BIL-05, BR-PAY-02, BR-PAY-04, BR-PAY-08, BR-BKG-01,
BR-BKG-02, BR-PRK-01, BR-PRK-06, BIL-05, BIL-10, ADM-04, RCT-01, RCT-02, NFR-02, E2E-07; risk R-01.
