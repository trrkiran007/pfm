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

## Addendum D (2026-11-27, OQ-152 to OQ-158; I5 slice 5 and its fix pass)

Records what I5 slice 5 built for PAY-07 and the owner rulings of its review; it adds no state or transition.

Reversal requests

- A reversal request is a `payment_approval` row of kind `reversal` (migrations 0070 and 0071): the requester (`created_by`),
  the requester's reason (1 to 500 characters, staff only, never in the audit log or an event), and the decision, its reason,
  decider and time as for the recording approvals. One request waits per payment (partial unique index); a rejected request
  may be followed by a new one; the reason and the requester never change; a decision is given once. The generic recording
  approval decision never touches a reversal row.
- The requester never decides their own request, whatever roles they hold (domain rule and database check).
- Legal sources only: an online or offline `success` and a `cleared` cheque (OQ-07); anything else is 409 `INVALID_STATE`
  (`not_reversible`), a second waiting request `reversal_pending`, a decided one `reversal_decided`. The database refuses a
  request for any other source, and a move to `reversed` without a reversal request approved since the payment last changed.
- Permissions follow the BRD matrix row "Payment reversal": an accountant `request`s and a tenant administrator `create`s a
  request; a property manager `approve`s and a tenant administrator `update`s (decides) one. Front desk, auditor and consumer
  do neither.

The approval

- An approval is a money write like any other (OQ-155): it runs the full posting-gate check of ADR-0015 (gate `FOR SHARE`, the
  issuer on the property-local day; 409 `ENTITY_CHANGE_PENDING` while a change is pending) and posts only under the entity the
  payment was recorded with (409 `INVALID_STATE` `entity_changed` once another is in force, as a cheque status change). A
  rejection moves no money and is always allowed. A waiting request blocks a collecting-entity change
  (`ENTITY_CHANGE_BLOCKED`, blocker `reversal_pending`), as an unsettled payment does.
- One posting transaction in the ADR-0015 lock order reverses exactly what the payment did (the credit its lot gave later
  invoices newest first, its allocations, its lot; one `payment_reversed` ledger row on the posting day), cancels the receipt
  keeping its number (cause `payment_reversed`) and, for a cheque, appends the history step `cleared` → `reversed`. The receipt
  is read and checked before any money moves and written last.
- The rule that a waiting reversal request blocks a bounce of the same cheque is a defence-in-depth guard that cannot fire:
  only a cleared cheque can carry a request and a cleared cheque cannot bounce (OQ-153).
- An online reversal moves only our books: no gateway refund is made (PAY-13 is R1); staff refund the payer outside the system.
  `receivables.payment.reversed.v1` carries the payment's optional `purpose` and `bookingId` (OQ-157).

Consequence (OQ-158)

- The four-eyes rule stays: a property whose only staff is one tenant administrator, with no property manager, cannot reverse a
  payment until a second person who may decide is invited.
