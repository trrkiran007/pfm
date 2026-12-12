# VX-11: Tax document model (tax treatment, document kind, IGST, place of supply, bill of supply, TDS)

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 11; R2 §1 claim H14; R2-F06, F17; R1-F06, F12, F26; 03 C7
- Themes: CAP-09 (tax and document completeness), and CAP-07 discount lines
- Wave: **W1** (CAP-09, second on the Receivables critical path). A hostel subset (exempt accommodation line, bill of
  supply) sits on the wedge 1a path.
- Requires:
  - **CA rulings** (LG-05 extended, 03 C7; candidates **OQC-04** for the MVP's 0% heads and **OQC-11**): exempt/nil/non-GST classification; bill of supply and
    invoice-cum-bill-of-supply; 12A (both conditions: ≤ ₹20,000 per person per month **and** ≥ 90 days; early exit makes
    the stay retrospectively taxable; bundled meals; the 5% fallback since 22 Sep 2025); IGST and place of supply; TDS on
    rent at ₹50,000/month under s.393 of the Income-tax Act 2025.
  - **BR-MNY-04 amendment**: the balance formula names "allocated payments" and "credit notes". A TDS settlement is
    neither, so either the formula gains "− other settlement instruments" or TDS is modelled as a credit-note-like
    document. Owner and CA rule.
  - BR-MNY-02 is kept (per-line half-up rounding). 80G donation receipts are **F4** (R2-F17), not built.
- Depends on: VX-05 (billing profile: recipient GSTIN and state), VX-06 (entity per route), VX-08. Depended on by:
  VX-10 (credit-note document kind), VX-12 (TDS-deducting lessees), E2E-V03.

## Context

- Tax per line, split into CGST + SGST only: `CONSTRAINT invoice_line_tax_split CHECK (tax_minor = cgst_minor +
  sgst_minor)` (`infra/db/migrations/0031_receivables_invoices.sql:176`). OQ-70 does the split as
  CGST = floor(tax/2), SGST = remainder.
- 0 bp stands for every non-taxable case (exempt, nil-rated, non-GST, zero-rated). There is no document kind, place of
  supply or recipient GSTIN on `invoice` (`0031:14-83`).
- `invoice_line_shape` allows only a positive `charge` or an untaxed `round_off` (`0031:171-174`), so discount and
  concession lines are impossible.
- TDS-deducting lessees (hospital outlets, MOB chambers) pay net of TDS. There is no TDS receivable and no Form 16A
  tracking.
- **18% GST on PropSquare's own subscription is a cost for exempt buyers** (03 C7). That is commercial, not design.

## Decision drivers

- Non-negotiable 12: tax treatment is data per charge head, and rates are never hard-coded (LG-05).
- Non-negotiable 5: integer paise; BR-MNY-02 rounding.
- Non-negotiable 6: posted documents are frozen. Treatment and kind are snapshotted at posting.
- BR-PAY-08: a TDS deduction is **not** a payment and has no receipt.

## Options considered

| Option | Pros | Cons |
|---|---|---|
| A. Rate only (status quo plus IGST) | Minimal | Cannot title a bill of supply or report exempt vs nil vs non-GST. GST returns are wrong |
| **B. `tax_treatment` per head and line + `document_kind` + IGST column + place of supply; TDS as a settlement instrument** | Correct documents and reports. Data-driven | Wider line shape. A CHECK rewrite through NOT VALID |
| C. Separate invoice tables per document kind | Strong typing | Duplicates the posting path and the series lock order |

## Proposed decision

Option B.

1. **`charge_head.tax_treatment`** ∈ {`taxable`, `exempt`, `nil_rated`, `non_gst`, `zero_rated`}, plus the existing
   rate in bp. It is copied to `invoice_line.tax_treatment` at draft time and frozen at posting.
2. **Place of supply**: `invoice.place_of_supply_state` is derived at posting from the billing profile (VX-05) or the
   property state, per the CA's rule. **Intra-state** gives CGST + SGST. **Inter-state** gives IGST.
3. **`invoice_line.igst_minor DEFAULT 0`**. The new CHECK is `tax_minor = cgst_minor + sgst_minor + igst_minor AND
   (igst_minor = 0 OR cgst_minor + sgst_minor = 0)`.
4. **`invoice.document_kind`** ∈ {`tax_invoice`, `bill_of_supply`, `invoice_cum_bill_of_supply`}, derived at posting
   from the line treatments and the entity's registration. A recipient snapshot is sealed under the payer subject key:
   legal name, GSTIN and state.
5. **Discount line kind** (CAP-07): `kind = 'discount'` with a negative amount, rate equal to the charge line it
   discounts, and tax recomputed per line. The shape CHECK is replaced the same way (NOT VALID → VALIDATE → drop the old
   one).
6. **TDS as a settlement instrument**:
   - `tds_settlement` (account, invoice, amount, section code, FY, certificate status `claimed → certificate_received |
     written_off`) allocates against the invoice like a payment allocation and posts ledger `tds_settled`.
   - **No receipt. No number from the receipt series.**
   - A Form 16A reconciliation report (R1 RPT-09 adjacent).
   - PAN, where captured, is classified PII and sealed (R3-F06).
7. **Number series**: whether `bill_of_supply` needs its own series is a CA question. Default: the invoice series is
   shared and the kind is printed.

## Consequences

- Positive: exempt healthcare and education, inter-state chains, recipient GSTIN and TDS lessees are all expressible.
  GST reporting (RPT-09) becomes possible.
- Negative: the line shape and tax CHECK rewrites touch the hottest table. The PDF template gains a kind-dependent title
  (ADR-0017 template).
- Risk: classification errors are tax errors. Defaults stay conservative (`taxable`), and the CA signs off the seed
  heads per template.

## Migration and transition plan

Receivables (deltas V4, V7).

| Release | Step |
|---|---|
| N (expand) | Add `charge_head.tax_treatment DEFAULT 'taxable'`. Every existing head, including 0 bp heads, stays `taxable`, which reproduces today's documents exactly. A tenant reclassifies heads only after the CA guidance, and nothing is auto-classified. Add `invoice_line.igst_minor DEFAULT 0`, `tax_treatment`, `invoice.document_kind DEFAULT 'tax_invoice'`, `place_of_supply_state`, the recipient snapshot. Add the new tax-split CHECK and line-shape CHECK `NOT VALID`. Create `tds_settlement`. Widen ledger types |
| N (migrate) | `VALIDATE` both CHECKs (existing rows have igst = 0, kinds charge/round_off) |
| N+1 (contract) | Drop `invoice_line_tax_split` (`0031:176`) and the old `invoice_line_shape` (`0031:171-174`) |

Flags: `bil.igst`, `bil.bill_of_supply`, `bil.discount_lines`, `pay.tds`.

## Test obligations

Placeholder ids `CAP-09.n` and `CAP-07.n`.

- `CAP-09.1: an inter-state supply posts IGST only; intra-state posts CGST + SGST (OQ-70 split)`.
- `CAP-09.2: an all-exempt invoice is a bill_of_supply; a mixed invoice follows the CA rule`.
- `CAP-09.3: the recipient GSTIN snapshot is frozen at posting; a later profile edit does not change it`.
- `CAP-09.4: a TDS settlement allocates, posts tds_settled, issues no receipt and consumes no receipt number`.
- `CAP-09.5 (simulated clock): TDS certificates tracked across the FY boundary`.
- `CAP-07.2: a discount line reduces the taxable value and its tax per line (BR-MNY-02)`.
- `BR-MNY-04: recomputation includes TDS settlements (as amended)`.
- Privacy: `CAP-09.6: PAN is classified PII (scrubbed in logs, Sentry and the audit side-car)`.

## Open questions and rulings needed

- CA (LG-05 extended): the whole of decisions 1, 2, 4 and 7, plus 12A edge cases, and whether RWA maintenance already
  needs exempt lines in the MVP (R3 §4.4 item 3).
- Owner: BR-MNY-04 formula amendment for TDS.
- 80G donations stay F4 (Tally or donation software) unless the owner insists.

## Links

- R2 §1 H14, R2-F06, F17: [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- R1-F06, F12, F26: [../../reviews/R1-business-product-compliance.md](../../reviews/R1-business-product-compliance.md)
- Binding: [ADR-0015](../../../../adr/0015-receivables-ledger-credit-and-posting-gate.md), [ADR-0017](../../../../adr/0017-receipt-documents-template-and-verification.md)
