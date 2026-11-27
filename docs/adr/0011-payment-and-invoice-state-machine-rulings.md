# ADR-0011: Payment and invoice state machine rulings

- Status: Accepted
- Date: 2026-11-21
- Origin: owner rulings on BRD gaps

## Context

BRD section 8 defines the state machines but leaves three gaps:

1. BR-PAY-07 (front-desk cash above the per-property limit needs accountant confirmation before a
   receipt) and BR-PAY-06 (offline payment back-dated beyond 30 days needs approval) have no state
   in which a payment waits.
2. `overdue` is listed as an invoice state alongside `partially_paid`, so a partially paid
   past-due invoice cannot be represented, yet it must receive reminders (COM-03) and appear in
   ageing (RPT-03).
3. BR-PAY-05 says a cheque produces a receipt "subject to realisation" when received, but the
   receipt machine has only `issued` and `cancelled`, and BR-PAY-08 allows one receipt per payment.

## Decision

Ruling 1: `pending_confirmation`

- The payment state machine gains `pending_confirmation`.
- An offline payment enters it when it is front-desk cash above the per-property limit
  (BR-PAY-07, default INR 20,000, configurable) or its date is further back than the configured
  limit (BR-PAY-06, default 30 days).
- While pending: no receipt, no receipt number, no allocation, no ledger effect.
- On confirmation it proceeds to `success` (or `received` for a cheque) and posting happens in
  that transaction.

Ruling 2: overdue is computed

- Invoice settlement states are `draft`, `posted`, `partially_paid`, `paid`, `cancelled`.
- `is_overdue` is a computed flag: true from the start of the day after the due date in the
  property timezone (BR-BIL-06) while the state is `posted` or `partially_paid`. It is not stored
  as a state and no job flips it.
- Reminders, ageing, the defaulter block and API responses (`isOverdue`) use the flag, so
  partially paid past-due invoices are included.
- Reversal and bounce transitions return an invoice to `posted` or `partially_paid` according to
  its remaining allocations.

Ruling 3: cheque lifecycle

- `received`: a provisional receipt is issued, numbered, watermarked "Subject to Realisation"
  (BR-PAY-05).
- `deposited`: no financial effect.
- `cleared`: the receipt reaches its final state; invoices are marked paid, unless the property
  setting "credit on receipt" already did so at `received`.
- `bounced`: allocations are reversed, the receipt is cancelled and keeps its number, invoices
  reopen, and an optional bounce charge is invoiced (PAY-05).

Resulting machines

- Payment, online: `initiated` → `success` | `failed`; `success` → `reversed`.
- Payment, offline non-cheque: → `success`, or → `pending_confirmation` → `success`.
- Payment, cheque: [`pending_confirmation` →] `received` → `deposited` → `cleared` | `bounced`.
- Invoice: `draft` → `posted`; `posted` → `partially_paid` | `paid` | `cancelled`;
  `partially_paid` → `paid` | `posted`; `paid` → `partially_paid` | `posted` (reversal or bounce
  only).
- Receipt (derived from ruling 3, one row and one number per payment): `provisional` → `issued` |
  `cancelled`; `issued` → `cancelled`.

Any other transition returns 409 `INVALID_STATE`. Machines are pure domain functions.

## Consequences

- Positive: BR-PAY-06/07 are enforceable; no receipt number is consumed by an unconfirmed payment;
  past-due partial payments are handled uniformly; BR-PAY-08 still holds for cheques.
- Negative: this supersedes the BRD state table and BIL-09's list of states. API consumers must
  read `isOverdue` instead of a status value; the OpenAPI enum omits `overdue`.
- Negative: any query needing overdue invoices computes it from due date and property timezone;
  reporting read models must do the same.
- Follow-ups not ruled and tracked as open questions: allocation timing for cheques when "credit
  on receipt" is off (OQ-05), confirmation of the `provisional` receipt state (OQ-06), the
  rejection path out of `pending_confirmation` and reversal of a cleared cheque (OQ-07).

## Alternatives considered

- Keep `overdue` as a state and add `partially_paid_overdue`: rejected; state explosion and a
  clock-driven job mutating financial records.
- Issue the cash receipt immediately and cancel if rejected: rejected; violates BR-PAY-07 and
  burns numbers.
- Two receipts for a cheque (provisional and final): rejected; violates BR-PAY-08 and doubles
  numbers.

## Related requirements

BR-PAY-05, BR-PAY-06, BR-PAY-07, BR-PAY-08, BR-BIL-06, BR-BIL-08, BIL-09, PAY-04, PAY-05, PAY-07,
RCT-01, RCT-06, COM-03, RPT-03, E2E-04; section 8 "State machines".

## Addendum A (2026-11-21, owner ruling R-I)

The follow-ups listed above were accepted with their proposed defaults:

- OQ-05: cheque allocations are recorded at `received` as provisional and change invoice state and
  balance only at `cleared`; with "credit on receipt" on they take effect at `received`.
- OQ-06: the receipt machine is `provisional` → `issued` | `cancelled`; `issued` → `cancelled`.
- OQ-07: `pending_confirmation` → `rejected` (terminal, reason required, no number consumed); a
  payment needing both a cash-limit and a back-dating approval needs each; `cleared` → `reversed`
  is allowed under PAY-07 approval.

## Addendum B (2026-11-22, owner ruling R-V, OQ-62)

- An advance-credit application counts as an allocation (BR-BIL-08).
- An explicit, audited reversal of a credit application is a cause of `paid` → `partially_paid` |
  `posted` and `partially_paid` → `posted`, alongside payment reversal and cheque bounce. No new state
  or transition is added.

## Addendum C (2026-11-27, owner ruling OQ-141; I5 slice 4 fix pass)

- Razorpay reports `payment.failed` per attempt and the payer may retry on the same order, so an attempt failure is recorded and
  counted and never moves the order. An online payment moves `initiated` → `failed` only when a sweep confirms through the
  gateway that the order is unpaid after its validity window (stored setting `online_order_validity_minutes`, default 24 hours);
  only then is `payment.failed.v1` emitted.
- A verified gateway capture (signed webhook, server verification or the sweep) moves an online payment `failed` → `success`,
  posted normally (OQ-142: under the entity and receipt series the order was opened with). This transition is reached only from
  gateway truth: the domain exposes it as `gatewayCaptureTransition` beside the unchanged generic machine, and the database
  guard of migration 0066 admits it for online payments.
- Online machine: `initiated` → `success` | `failed`; `failed` → `success` (capture only); `success` → `reversed`.
