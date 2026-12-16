# VX-10: Money out: deposits, refunds and credit notes (payout truth)

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 10, §4 design (e); R1-F15; R3-F02, F06; 03 C5, **C6** (money-out posture), decision **D13**
- Themes: CAP-08 (deposits, refunds and money-out), and the credit-note part of CAP-07
- Wave: **W1** (CAP-08 on the Receivables critical path, after CAP-10, CAP-09 and CAP-07). It waits for MVP launch and
  for I5–I6 payments to be in production use, so refunds extend proven code (R3 §4.3).
- Requires:
  - **D13, payout truth** (candidate **OQC-10**): an owner ruling under **non-negotiable 9**. Non-negotiable 9 today covers gateway-confirmed
    *collections* only. It must say what confirms an *outflow*.
  - BR-MNY-04 already names credit notes. No amendment for them.
  - PAY-13 (refund to source, R1) and BIL-16 (credit notes, R1) are pulled into W1 at the BRD revision.
  - The CA (LG-05 extended) confirms the GST treatment of security deposits and of credit notes.
- Depends on: VX-05 (account per route), VX-08 (series FY), VX-11 (document kinds). Depended on by: VX-12 (lease
  deposits), the hostel wedge (stay deposit), E2E-V02.

> **Correction notice (2026-12-13).** Some recommendations here were checked against the code later and
> corrected. Where this file and the [corrections table](../../../service-vendor-ecosystem/artifacts/README.md#corrections-found-while-writing-the-artifacts) disagree, the corrections table wins:
>
> - **C6:** the new `deposit_held` / release names would clash with booking-deposit names in `0109` and `0111`; use distinct `security_deposit_*` names. The service-vendor study also carves out **VX-10a** (deposit liability only, no refund, no D13) for permits.

## Context

- Accounts hold two caches today: `balance` (dues) and `advance_balance` (unapplied credit), never netted
  (ADR-0015 OQ-71).
- Booking deposits exist. Release creates an advance lot of origin `deposit_release` that must name a booking invoice
  (`infra/db/migrations/0109_receivables_deposit_release.sql:11-15`). The ledger entry type `deposit_released` is in the
  latest CHECK (`0111_receivables_deposit_released_admitted.sql:8-10`).
- There is no refund, no payout, no credit note and no refund series. Series kinds are `invoice`, `opening`, `receipt`
  (`0051_receivables_receipts.sql:100-102`).
- PropSquare stores bank details only for collecting entities. Paying individuals out would add payee bank data, the
  first outflow, and classic fraud paths (R3-F02, T08 to T10).

## Decision drivers

- **03 C6: PropSquare never moves money.** It records refunds executed by the customer through their bank, or requests a
  gateway refund on the customer's own merchant account inside the gateway's refund window. Money never passes through a
  PropSquare-held account.
- Non-negotiable 6: append-only. A refund is never a negative payment or an edit.
- Non-negotiable 9: truth only from verified confirmation.
- Non-negotiable 7: new numbered documents are gapless under row lock.
- Separation of duties (PAY-07 pattern, extended to three ways).

## Options considered

| Option | Pros | Cons |
|---|---|---|
| A. Negative payments | Reuses the payment table | Breaks `amount_minor > 0` (`0050:25`), BR-PAY-08 receipts and the state machines. Ambiguous ledger |
| **B. A refund aggregate with a reservation; a deposit liability cache; credit notes as numbered documents** | Funds are locked at approval and cannot be re-applied. Truth only on confirmation. Clean audit | New aggregate, series kinds and ledger types |
| C. PropSquare executes payouts (bank API or nodal account) | Automation | Moves money and holds funds: payment-aggregator exposure (Q-13). Rejected by 03 C6 |

## Proposed decision

Option B.

**Deposits**

1. `billable_account.deposit_balance_minor`: a third cache, a liability, **never auto-applied**.
   `charge_head.nature ∈ {income, deposit}`. When a deposit-nature invoice line is settled, the allocation posts a
   `deposit_held` ledger entry that moves the amount into the deposit cache.
2. **Release** at exit or inspection is a staff action with approval. It posts a release entry (deposit → advance) and
   creates an advance lot of a new origin `security_deposit_release` (ref = the deposit). Deductions are ordinary ad-hoc
   invoices (damage, dues) settled by normal credit application. The remainder is refundable. This needs the 0109
   `advance_credit_deposit_release_ref` CHECK and trigger widened for the new origin, or a sibling entry type; the choice
   is made at design time.

**Refunds**

3. **`refund` aggregate**, with states `requested → approved → initiated → paid | failed`, plus `cancelled` from
   `requested` or `approved`.
   - **Approval**: maker ≠ checker. The bank-detail editor ≠ requester ≠ approver, and self-approval is refused
     (counted for the SoD alert). Per-day and per-payee limits are stored settings.
   - **At approval**: a `refund_reserved` ledger entry moves the amount from advance into a reservation (the same pattern
     as booking credit reservations), so it cannot be re-applied.
   - **`paid` only on verified confirmation** (D13):
     - (a) a signature-verified gateway refund webhook for a refund requested on the customer's credential (BR-PAY-02
       idempotency on the gateway refund id); or
     - (b) a confirmed bank line: PAY-15 statement import (R2), or a staff confirmation with evidence and a second
       approver if the owner allows it under D13.
   - `paid` posts `refund_paid`. `failed` posts `refund_released` back to advance.
4. **Routes**: refund to source through the gateway is preferred, because no payee bank data is stored. A bank
   payout to an individual requires:
   - payee bank details envelope-encrypted like `RECEIVABLES_KEK` data and write-only (never returned);
   - a cooling-off period after any change, with notice to the **previous** contact and fresh approval;
   - name-match or penny-drop through the **customer's** provider;
   - an idempotency key per payout;
   - for a batch file, a hash recorded at generation and checked on the bank return.
5. **Slab calculators** (UGC withdrawal slabs, the coaching 10-day rule, cancellation tiers) are pure domain functions.
   Rules are per-institution configuration (R1-F22).

**Credit notes**

6. A `credit_note` (+ lines) is a numbered document that reduces dues against a posted invoice. It is never an edit of
   that invoice (BR-MNY-03).
   - Posting is gapless in series kind `credit_note`, and posts `credit_note_posted`.
   - The invoice's open amount falls. ADR-0011 transitions (`posted → partially_paid → paid`) are reused, with the credit
     note treated as a settlement like an allocation, so the invoice state machine is unchanged.
7. **New series kinds**: `refund` (refund advice) and `credit_note`, both gapless under row lock (non-negotiable 7).
   Their FY comes from the posting day (VX-08).

## Consequences

- Positive: PropSquare never holds or moves funds. Every outflow is reserved, approved, confirmed and auditable.
  Deposits are visible as a liability.
- Negative: a third balance cache and recomputation (`BR-MNY-04` check extended). The nightly reconciliation must
  cover deposits and reservations. Manual bank confirmation stays slow until PAY-15.
- Risk: D13 may allow staff-attested bank confirmation. That weakens non-negotiable 9 for outflows, so it needs
  evidence, a second approver and an alert.

## Migration and transition plan

Receivables (delta V6). All widenings: existing rows satisfy every new CHECK.

| Release | Step |
|---|---|
| N (expand) | Add `deposit_balance_minor DEFAULT 0` and `charge_head.nature DEFAULT 'income'`. Create `refund`, `refund_approval`, `payee_bank_detail` (encrypted), `credit_note` (+line). Widen `number_series_series_check`, `ledger_entry_entry_type_check` and `advance_credit_origin_check` |
| N (migrate) | None (no backfill: zero deposits) |
| N+1 | None. Flags `pay.refunds`, `bil.credit_notes`, `pay.bank_payout` (off by default; bank payout only after D13) |

## Test obligations

Placeholder ids `CAP-08.n` and `CAP-07.n`.

- `CAP-08.1 (concurrency): double-approve and retry produce one payout and one refund_reserved`.
- `CAP-08.2 (concurrency): a refund racing a deposit deduction never makes advance negative`.
- `CAP-08.3: refund is paid only on a verified gateway refund webhook; a duplicate webhook changes nothing`.
- `CAP-08.4 (simulated clock): bank-detail change starts cooling-off; a payout during cooling-off is refused; previous
  contact notified`.
- `CAP-08.5: requester = approver is refused; the editor of bank details cannot approve`.
- `CAP-08.6: payee details never appear in logs, Sentry or API responses (scrub test)`.
- `CAP-08.7: a batch generated twice yields one file; the hash mismatch on return freezes the batch`.
- `CAP-07.1: a credit note never edits a posted invoice; posted substance trigger holds (BR-MNY-03)`.
- `BR-MNY-05: credit_note and refund series gapless under 20 concurrent postings`.
- `BR-MNY-04: balance, advance and deposit caches equal ledger recomputation`.
- Isolation: the `ps_system` payout-confirmation poller names an explicit tenant. Refund ids across tenants give 404.

## Open questions and rulings needed

- **D13 payout truth** (owner, non-negotiable 9): which confirmations may mark a refund `paid`?
- CA: GST on deposits retained or adjusted. Credit-note format and time limits.
- The refund SLA per rule (coaching 10 days) is tracked and alerted at 70% of the window (R3 §7.3).

## Links

- R2 §4 (e): [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- R3-F02, T08 to T10, runbooks §7.1: [../../reviews/R3-security-delivery-qa.md](../../reviews/R3-security-delivery-qa.md)
- 03 C6: [../../03-cross-functional-review.md](../../03-cross-functional-review.md)
- Binding: [ADR-0015](../../../../adr/0015-receivables-ledger-credit-and-posting-gate.md), [ADR-0011](../../../../adr/0011-payment-and-invoice-state-machine-rulings.md), [ADR-0016](../../../../adr/0016-payment-webhook-ingestion-and-tenant-resolution.md)
