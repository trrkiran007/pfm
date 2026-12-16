# VX-09: Grouped gateway orders (family and sponsor payments)

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 9, §4 design (b); R2 §1 claim "one payment → one account"; R2-F04; R3-F10; 03 C4 and §3
  disagreement "Family payment shape" (R2 accepted)
- Themes: CAP-04 (one family payment across sibling accounts; sponsor cohort payments)
- Wave: **W2**
- Requires: an **amendment of owner ruling OQ-102** (candidate **OQC-09**) ("One payment per billable account; the pay screen creates one order
  per account", `docs/OPEN_QUESTIONS.md:200`). **BR-PAY-08** ("exactly one receipt per successful payment") is kept
  literally, as are BR-PAY-01 (server-side order for the exact open amount) and BR-PAY-02 (idempotent on gateway payment
  id).
- Depends on: VX-05 (accounts per (party, route); payer), VX-06 (single-route orders). Depended on by: the school and
  university wedges, and E2E-V06 / E2E-V15.

## Context

- A payment belongs to one account (`infra/db/migrations/0050_receivables_payments.sql:4,15`). Allocation forces
  invoice account = payment account (`0050:147-152`). There is exactly one receipt per payment:
  `receipt_one_per_payment UNIQUE (payment_id)` (`0051_receivables_receipts.sql:39`).
- Gateway idempotency: `payment_gateway_payment_once` on (gateway_credential_id, gateway_payment_id)
  (`0064_receivables_payment_online.sql:48-49`). Webhook ingestion and tenant resolution follow ADR-0016.
- A parent paying three children's fees in one checkout, or an RTE sponsor paying a cohort claim, needs one gateway order
  across N accounts.

## Decision drivers

- Non-negotiable 9: success only from a verified webhook or server-to-server verification, idempotent on the gateway
  payment id.
- Non-negotiable 6 and BR-MNY-04: per-account balances, append-only.
- Non-negotiable 7: receipt numbers gapless under the series row lock, last in the lock order (ADR-0015 addendum E).
- PAY-05: a cheque bounce reverses allocations and cancels receipts keeping numbers.

## Options considered

| Option | Pros | Cons |
|---|---|---|
| 1. One payment allocated across N accounts, one receipt | One document | Rewires the payment, allocation and receipt FKs. PAY-05 bounce spans N accounts in one payment. BR-MNY-04 attribution becomes ambiguous |
| **2. A grouped gateway order fanned out into N payments and N receipts** | BR-PAY-08 literal. Every existing per-account invariant holds. One capture posts atomically | N receipts per checkout. An unnumbered "payment advice" is needed for the payer |
| 3. A parent "family account" | One balance | Breaks the per-account meaning of BR-MNY-04 and BR-ACC-02 |

## Proposed decision

Option 2.

1. **`payment_group`**: property, collecting entity (single route), gateway credential, gateway order id, gateway
   payment id, total amount, instrument state (for an offline cheque group), and payer member (VX-05). It owns gateway
   idempotency: a unique index on (gateway_credential_id, gateway_payment_id).
2. **`payment.group_id`** (nullable). A grouped payment carries **no** gateway ids of its own. A CHECK enforces
   `group_id IS NULL OR (gateway_order_id IS NULL AND gateway_payment_id IS NULL)`, so the legacy index and the group
   index never both hold one gateway payment.
3. **Order creation** (BR-PAY-01): the server computes each account's exact open amount and creates one order for the
   sum, with the group and N `initiated` payments in one transaction. Constraints:
   - all accounts are in the same property and the same route/entity;
   - siblings under different entities need separate orders;
   - the payer must be payer of, or hold `is_payer` towards, every account (VX-03, VX-05).
4. **Capture**: one verified capture (or a cheque clearance for an offline group) posts all N payments in **one**
   transaction, with lock order: idempotency claim → `property_billing` gate `FOR SHARE` → the N accounts `FOR UPDATE`
   ascending id → payment rows → invoices ascending id → receipt `number_series` last. That yields **N consecutive**
   receipt numbers. If an account was paid in the meantime, its share becomes advance credit for that account
   (BR-PAY-03).
5. **Bounce or reversal**: driven by the group, all N in one transaction (PAY-05, PAY-07 approval once per group).
6. **Payer view**: one **unnumbered** payment advice listing the N receipts by display number. It is reached by id and
   never by a number (ADR-0008). Each receipt shows the verified or declared payer label (VX-05, R3-F10).
7. **Payment links** (PAY-12, R1) for a group are short-lived, single-group, show the first name and amount only, and
   never carry a number.

## Consequences

- Positive: no FK rewiring. Every per-account invariant and test still holds. Webhook idempotency moves to one place.
- Negative: N receipts per checkout. N must be bounded (proposed ≤ 20, a stored setting) to keep the capture
  transaction short.
- Risk: lock contention when two guardians pay overlapping sibling sets. Ascending-id lock order prevents deadlock; one
  waits.

## Migration and transition plan

Receivables (delta V5). Additive: `payment_group`, `payment.group_id`, the CHECK added `NOT VALID` → `VALIDATE` (all
existing rows have a NULL group). No contract step: legacy single-account online payments keep their own gateway columns
and index. Flag `pay.grouped_orders` (tenant). Webhook resolution (ADR-0016) looks up the order id in the group table
first, then the legacy payment table.

## Test obligations

Placeholder ids `CAP-04.n`.

- `CAP-04.5 (concurrency): two guardians paying overlapping sibling sets at once means no deadlock, no double allocation`.
- `BR-PAY-02: a duplicate webhook for a family order changes nothing` (concurrency harness).
- `BR-PAY-08: a captured group of N yields exactly N payments and N receipts with consecutive numbers`.
- `BR-MNY-05: group receipts interleaved with single payments stay gapless` (20 concurrent).
- `PAY-05: a bounced cheque group reverses all N allocations and cancels all N receipts keeping numbers`.
- `CAP-04.6: a group across two routes is refused (422)`.
- `ADR-0008: the payment advice has no number in any URL, link or storage key`.
- Isolation: a group id of tenant A returns 404 in tenant B. The webhook for a group resolves only via its credential.

## Open questions and rulings needed

- Owner: amend OQ-102.
- The maximum N per group: a stored setting with a default to be proposed.
- Does a sponsor's offline bulk cheque also use a group (instrument on the group)? Proposed: yes, same shape.

## Links

- R2 §4 (b), R2-F04: [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- R3-F10, T11, E2E-V06, E2E-V15: [../../reviews/R3-security-delivery-qa.md](../../reviews/R3-security-delivery-qa.md)
- Binding: [ADR-0016](../../../../adr/0016-payment-webhook-ingestion-and-tenant-resolution.md), [ADR-0011](../../../../adr/0011-payment-and-invoice-state-machine-rulings.md), [ADR-0015](../../../../adr/0015-receivables-ledger-credit-and-posting-gate.md)
