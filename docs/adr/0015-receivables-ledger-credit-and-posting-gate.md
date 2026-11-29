# ADR-0015: Receivables ledger, advance credit and posting gate

- Status: Accepted (addenda A to E)
- Date: 2026-11-22
- Origin: owner rulings on OQ-62, OQ-66, OQ-67, OQ-69, OQ-71, OQ-72 and OQ-78 (I4 plan); addendum A
  from the rulings on OQ-81 to OQ-86

## Context

ADR-0007 fixes ledger-first posting, lock order and gapless numbering. Planning I4 found gaps it does
not answer: BR-MNY-04 has no term for advance credit, credit can exist without a payment (opening
advances), auto-applied credit would make an invoice uncancellable (BR-BIL-08), a collecting-entity
change can race postings (OQ-04), two properties with one GSTIN would issue the same number (OQ-01),
and an immutable bill-to name conflicts with erasure (OQ-16).

## Decision

Balances (OQ-71)

- `billable_account.balance` is unpaid dues: opening-due invoices (the opening-balance term, counted
  once), plus other posted invoices, less allocations. Applied credit is an allocation.
- `billable_account.advance_balance` is unapplied credit. The two are never netted.
- Every `ledger_entry` carries `balance_delta`, `advance_delta`, `balance_after`, `advance_after` and
  a per-account sequence. Both caches equal the recomputation from the ledger.

Credit (OQ-62, OQ-71)

- `advance_credit` is an immutable lot: account, credit date, original amount, origin. An opening
  advance is one origin; payments add theirs in I5.
- `credit_application` is append-only. A reversal is a new row referring to the application it
  reverses. A lot's remainder is original amount minus net applications and is never negative.
- Posting applies lots oldest first (credit date, then id) and never beyond the invoice total.
- An application counts as an allocation for BR-BIL-08. An explicit reversal (reason,
  `invoice:delete`, audited, new ledger entry) returns the amount to its original lot; the invoice can
  then be cancelled (ADR-0011 addendum B).

Posting gate and lock order (OQ-67)

- `property_billing` has one row per property, the posting gate. Posting and cancellation take it
  `FOR SHARE`; an entity change takes it `FOR UPDATE`.
- Order: gate, then `billable_account` rows ascending id, then invoices ascending id, then
  `number_series` last. Credit lots are protected by their account's lock.
- An entity change takes effect the next property-local day. While one is pending, posting returns
  409 `ENTITY_CHANGE_PENDING`. The guard (no open invoice, advance or unfinished run) is checked under
  the gate lock.

Numbering (OQ-01, OQ-69)

- A series is keyed by property, collecting entity, series and financial year.
- The prefix is also unique per tax registration, series and financial year within the tenant. A
  formatted number has at most 16 characters from letters, digits, hyphen and slash.
- The tenant-wide check is enforced by a database unique index, so property-scoped RLS cannot hide a
  clash from it.

Recurring invoices (OQ-03, OQ-66, OQ-72)

- Unique per account, plan and period, and no overlapping period per account, among non-cancelled
  recurring invoices.
- A run fixes its issue date and input snapshot when posting starts; a resume uses both unchanged.

Documents and personal data (OQ-78)

- The bill-to name is stored on the invoice encrypted with the ADR-0014 subject key, outside the
  fields covered by substance comparison. Erasure destroys the key and the rendered PDFs, never the
  row. Ledger rows and events hold ids only.

## Consequences

- Positive: both balances are provable from one append-only table; a wrong invoice that absorbed
  credit can be corrected without editing anything; an entity change cannot race a posting.
- Negative: two tables beyond the BRD data model; one more lock on every posting; billing pauses for
  up to a day during an entity change.
- The GST defaults await accountant confirmation (launch gate LG-05).

## Alternatives considered

- One signed balance netting advances: rejected; hides dues and breaks oldest-first application.
- A synthetic payment for an opening advance: rejected; it would require a receipt (BR-PAY-08).
- Automatic credit reversal on cancel: rejected; BR-BIL-08 requires the reversal to be explicit.
- Re-checking the entity guard only on the effective date: rejected; the change would silently not
  happen.

## Addendum A: setup defaults, number format and entity replacement (2026-11-22, R-Z)

Defaults (OQ-81)

- Invoice day 1 (1 to 28), due offset 15 days (0 to 90), batch 100 (1 to 1,000), parking included.
  They are stored settings, never constants in a rule.

Number format (OQ-82, under LG-05)

- `PREFIX/YYYY/NNNNNN`, for example `INV/2627/000001`. Prefix of up to 4 characters; the year part is
  the two-digit start and end year (`2626` for a January start); 6 digits.
- After 999,999 in one series and year, allocation fails with 422 `NUMBER_SERIES_EXHAUSTED`. The
  number is never lengthened or wrapped.

Prefix defaults (OQ-83)

- A default prefix is the first free of `INV`, `INV2` to `INV9`, `IN10` to `IN99`; the same pattern
  applies to `OPN`. A clashing prefix entered by the user is 409.
- Entities without a tax registration share one uniqueness key per tenant.

Opening a financial year (OQ-84)

- `POST /properties/{propertyId}/number-series` opens the next year's series so that it can be set
  before first use. Otherwise the first posting creates it with the same prefix, starting at 1, and
  then takes the same row lock.

Bank details (OQ-85)

- Only the account number is masked (last four digits) for readers of billing setup. All bank fields
  are envelope-encrypted under `RECEIVABLES_KEK` wherever they are persisted, stored idempotent
  responses included, and never appear in events, logs or errors.

Replacing an entity (OQ-86)

- A change names `replacesEntityId` and that entity's version. A create without them is 409 once an
  entity exists. The posting gate and the OQ-67 timing are unchanged.

## Addendum B: lock order with prefix locks, lazy series creation and year opening (2026-11-23)

Records what Slice 1 built and the reviews checked. It narrows Addendum A; it changes no owner ruling.

Lock order (extends OQ-67)

- Inside one transaction: the idempotency claim, then the `property_billing` gate (`FOR SHARE` for
  posting and cancellation, `FOR UPDATE` for setup writes), then the entity rows being changed, then
  one transaction-scoped advisory lock per tax registration touched, taken in ascending key order
  (`receivables.prefix:<tenant>:<registration>`; entities without a registration share one key per
  tenant), then `number_series` rows last.
- Posting keeps the order of the decision: gate, accounts ascending, invoices ascending, series last.
  It takes a registration lock only when it must create a series.
- Every receivables transaction runs with `lock_timeout` 2 s; a lock wait that times out (55P03) is a retryable 409
  `CONFLICT`, never a 500.

Prefix uniqueness across properties (OQ-83)

- Checking that a prefix is free reads the tenant's live series of the same registration across all
  properties. The read widens `app.property_id` for that statement only, restores it on success and
  on error, and never crosses the tenant.
- A prefix also counts as taken for a year when an entity that is live in that year will carry it
  forward (its latest series). To other properties, a scheduled end that can still be cancelled
  counts as open-ended.

Lazy series creation (OQ-84)

- The first posting in a year with no series creates it only for the current property-local
  financial year, with the prefix of the entity's latest series, starting at 1, using
  `INSERT ... ON CONFLICT ON CONSTRAINT number_series_one_per_year DO NOTHING` and then the row lock.
  Never a bare `DO NOTHING`.

Opening a year (OQ-84)

- `POST /properties/{propertyId}/number-series` opens only the current or the next property-local
  financial year, only when that year has no series and the entity is live in it. An existing year
  is 409.

Changing the start month (OQ-68)

- Every unused series of each entity moves by the same offset, nearest-collision last, under row
  locks and audited. A clash is 409 and rolls back the whole settings change.

Archived properties (ORG-07)

- Receivables writes on an archived property are 422 `PROPERTY_ARCHIVED`; reads continue. Invoice runs exclude
  archived properties (Slice 5).

## Addendum C: opening balances and credit reversals (2026-11-23)

Records what Slice 3 built; it changes no owner ruling.

- Every write that changes money or advance runs the one posting-gate check first (gate `FOR SHARE`, issuer,
  `NO_COLLECTING_ENTITY`, `ENTITY_CHANGE_PENDING`): posting, credit-application reversal (OQ-62), opening-lot
  reversal and the opening import, dry run included, so a dry run gives the commit's verdict (OQ-74).
- An unused opening advance lot is reversed by an append-only `advance_credit_reversal` row and one ledger entry of
  type `credit_reversed` with negative advance; a lot with any application must have them reversed first. The ledger entry's reference is the reversal row. While an
  unused lot exists the account blocks an entity change (`ENTITY_CHANGE_BLOCKED`), so a lot reversal never meets a
  pending change. A reversed
  lot no longer makes the account's opening set active (OQ-74).
- The invoice source decides the series: opening dues take the `opening` series, everything else `invoice`.
- An import commit is one transaction of at most 1,000 data rows (the OQ-81 batch ceiling); no stored or returned
  amount exceeds 2^53 − 1 paise.

## Addendum D: invoice runs (2026-11-24)

Records what Slice 5 built; it changes no owner ruling.

- Lock order of a run batch: idempotency claim → property posting gate `FOR SHARE` → `invoice_run` row
  `FOR UPDATE` → `billable_account` rows (ascending id) → invoices → `number_series` last. The run-row lock
  serialises parallel posters and redelivered jobs; it is proved by a lock-wait test and its mutation.
- Lock waits (55P03), serialisation failures (40001) and deadlocks (40P01) in a batch roll it back and return the
  job to the queue; only a deterministic refusal fails the run.
- `invoice_run` and `invoice_run_item` have no `deleted_at`: a run is never deleted, only discarded. A decided item
  (posted, skipped, exception) is fixed by a database guard.

## Addendum E: payments, receipts and their dates (2026-11-26, OQ-123)

Records the owner ruling on OQ-123 and what the I5 slice 2 fix pass built (architect m3, m5). The fix brief called it
addendum D; D already records the invoice runs, so this is E.

Dates (OQ-123, BR-MNY-06)

- A payment's ledger business date, its receipt's issue date and the receipt's financial year (hence its series) are the
  posting day in the property timezone: the day the payment posts, at record or at the confirmation that releases it. So
  receipt numbers stay strictly increasing within a year even for back-dated or late-confirmed payments.
- `payment_date` stays on the payment and is shown on the receipt as a display field (`paymentDate`); it never decides a
  number, a series or a ledger date.

Lock order of a payment posting (extends the decision and addendum B)

- Idempotency claim → `property_billing` gate `FOR SHARE` → the payer's `billable_account` `FOR UPDATE` → the `payment` row
  (inserted, or `FOR UPDATE` on confirmation) → the payer's open invoices `FOR UPDATE`, ascending id → the registration
  advisory lock only when the year's receipt series must be created → the receipt `number_series` row last → the `receipt`
  row after the payment and the series.
- A confirmation first reads the payment without a lock, so an unknown payment is an audited 404 before the gate (and on a
  property without a collecting entity); the locks then follow the order above.
- A pending payment's recorded manual allocation is checked under the same account and invoice locks when it is recorded;
  at confirmation a recorded allocation that no longer fits is 409 `ALLOCATION_STALE`, and the approver may give an explicit,
  audited allocation for the posting while the recorded intent stays frozen on the payment.

Collecting entity (architect M3)

- A payment posts only under the entity it was recorded with, and its receipt carries that entity, its amount and a receipt
  series of that entity (database trigger). While any payment of the property is unsettled (`pending_confirmation`, and
  from later slices `received`, `deposited`, `initiated`), an entity change is `ENTITY_CHANGE_BLOCKED`.

## Addendum F: cheque bounces, clearance and their dates (2026-11-26, OQ-126 to OQ-128)

Records what the I5 slice 3 fix pass built (architect M1, m1, m8); it changes no owner ruling.

Lock order of a cheque status change (extends addendum E)

- Idempotency claim → `property_billing` gate `FOR SHARE` → the payer's `billable_account` `FOR UPDATE` → the `payment` row
  `FOR UPDATE` → the invoices the step touches `FOR UPDATE`, once, in ascending id: for a bounce, the union of the invoices
  the cheque settled and those its overpayment lot paid through credit applications (OQ-126) → for a bounce charge, its own
  posting (the gate and the account again, already held, then the invoice `number_series` row) inside a savepoint → the
  `receipt` row last.
- The receipt row is written after the payment row and after any series row, as addendum E requires: the bounce charge (the
  only series row a status change can take) is posted before the receipt is cancelled. A clearance takes no series row.
- A bounce charge's posting runs in a savepoint. A refusal (a taxed head without a tax registration, an exhausted series)
  rolls back to it and is recorded as `charge_not_postable` with its error code and an alert event; the bounce commits
  (OQ-127). A lock timeout (55P03), a serialisation failure, a deadlock or a version race is rethrown: a retryable 409.

A bounce that reverses applied credit (OQ-126)

- The live credit applications of the cheque's lots are reversed newest first (append-only `credit_application` rows, as
  OQ-62), then the cheque's allocations (reversal rows) and its lots (`advance_credit_reversal`, whole). Every invoice touched
  goes through the invoice machine once, to its final state.
- One `cheque_bounced` ledger row carries the combined delta: the dues come back for the allocations and the reversed credit
  (`balance_delta` = allocations + credit), and the advance loses what the lots still held (`advance_delta` = credit − lots).
  A separate `credit_reversed` row per application is not written: the reversal rows name each application, the ledger row
  names the payment, and the statement shows one bounce. BR-MNY-04 holds after the row.

The year boundary (OQ-123)

- A cheque received on 31 March takes its receipt number in that financial year's receipt series; the number is never
  re-taken. Cleared on 1 April, the receipt moves to `issued` keeping that number, and with credit on receipt off the money
  (one `allocation_cleared` row, the invoices, the lot) is dated 1 April, the posting day. A bounce is dated likewise.
- `payment.succeeded.v1` carries `postedOn` (the posting day, the ledger business date) beside `paymentDate` (display), and
  `realisation`: `subject_to_realisation` when the money of a cheque takes effect at received (credit on receipt), else
  `final` (OQ-128).

## Related requirements

BR-MNY-03, BR-MNY-04, BR-MNY-05, BR-BIL-01, BR-BIL-03, BR-BIL-05, BR-BIL-08, BR-RWA-01, BR-RWA-02,
BIL-10, BIL-11, BIL-12, ADM-04, RWA-01, ORG-07, NFR-02, NFR-10; ADR-0002, 0007, 0008, 0011, 0014.
