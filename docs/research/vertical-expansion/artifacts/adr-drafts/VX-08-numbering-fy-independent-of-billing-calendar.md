# VX-08: Numbering financial year independent of the billing calendar

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 8, §4 design (d); R2 §1 claim H12/H13; 01 §11 row "Academic-year billing vs FY numbering"
- Themes: CAP-05 (academic year ≠ financial year)
- Wave: **W1** for the rule, decided together with the VX-07 schedule dimension, so that `anchor_month` never touches
  numbering. **W3b** is where it is exercised (academic calendars).
- Requires: a **CA confirmation** (LG-05 extended) that invoice and receipt numbering stays per Indian FY
  (April–March) when the billing calendar is academic, and that the FY on a document is decided by its issue or posting
  day. No BRD §7 amendment: BR-MNY-05 ("per financial year, default April to March") and BR-MNY-06 (dates in the property
  timezone) are kept literally. This ADR extends ADR-0015 addendum E (OQ-123) from receipts to every document.
- Depends on: none. Depended on by: VX-07, VX-10 (refund and credit-note series), VX-11.

## Context

- One setting does two jobs. `property_billing.financial_year_start_month` (default 4,
  `infra/db/migrations/0029_receivables_foundation.sql:67`) anchors billing periods
  (`packages/domain/receivables/src/periods.ts:32-52`) **and** decides the series year (`number_series.financial_year`,
  `0030_receivables_ledger.sql:79`, keyed at `:96`). Re-anchoring periods to a June academic year would also move the
  GST financial year (Track A H13).
- The code already takes the series year from the **posting day**:
  - invoices: `seriesStartYear(financialYearOf(today, settings.financialYearStartMonth))`
    (`packages/application/receivables/src/posting.ts:272`);
  - receipts: `payments.ts:862`;
  - ADR-0015 addendum E (OQ-123): receipt FY = posting day.
- What remains coupled is the **anchor**. `BillingPeriod` also carries a `financialYear` label taken from the period's
  first month (`periods.ts:23-24,52`). Numbering does not use it today, but it invites misuse.

## Decision drivers

- Non-negotiable 7 and BR-MNY-05: gapless per property, series and FY, assigned in the posting transaction.
- BR-MNY-06: document dates in the property timezone.
- GST law: invoice serials are consecutive and unique per financial year. The CA confirms.

## Options considered

| Option | Pros | Cons |
|---|---|---|
| A. Series year from the period start | Aligns the number with the billed period | An academic period starting in June of FY N but issued in March of FY N-1 numbers into the wrong year. Breaks strict increase per year |
| **B. Series year from the issue or posting day; the schedule anchor never decides an FY** | Matches today's posting code and ADR-0015 addendum E. Numbers stay strictly increasing within an FY | A period may straddle two FYs. That is display-only |

## Proposed decision

Option B.

1. **`financial_year_start_month` is used only** for the series year, the GST FY and reporting. It is no longer the
   period anchor of any new schedule.
2. **Schedules carry their own `anchor_month`** (VX-07). The default schedule is backfilled with anchor = FY start, so
   today's behaviour is unchanged.
3. **Every numbered document** (invoice, receipt, credit note, refund advice, bill of supply if it has its own series)
   takes its FY from its issue or posting day in the property timezone, inside the posting transaction.
4. **`BillingPeriod.financialYear` is removed** from the domain type. A period may show "AY 2027-28, Term 1" as a
   display label from the schedule; it carries no FY.
5. **Changing the FY start month** stays governed by the existing billing-settings flow
   (`billing-settings-service.ts:126-127`). It is unaffected by schedule anchors.

## Consequences

- Positive: an academic calendar can never move GST numbering. The rule is already half-built.
- Negative: an invoice for a June–November term issued in March carries the earlier FY's number. Users must see the
  period label clearly on the document.
- Neutral: no schema change beyond VX-07's `anchor_month`.

## Migration and transition plan

Code-only in W1: remove the period FY label and keep posting-day derivation. The `anchor_month` column arrives with
VX-07 delta V3. No flag.

## Test obligations

Placeholder ids `CAP-05.n`.

- `BR-MNY-05: an invoice for an academic period starting in June, posted in March, numbers in the March FY`.
- `BR-MNY-05: a schedule anchor change never changes a series year`.
- `CAP-05.7 (simulated clock): FY rollover on 1 April at 00:00 property time opens the new series while an AY term is
  mid-way`.
- `BR-MNY-05 (concurrency): 20 concurrent postings on 31 March 23:59:59 and 1 April 00:00:00 property time stay gapless
  per year`.

## Open questions and rulings needed

- CA (LG-05 extended): confirm numbering per Indian FY for academic billing, and the treatment of an advance invoice for a
  future AY.
- Should a property ever run a non-April FY for numbering? BR-MNY-05 says the default is April–March, so it is
  configurable today. Nothing changes.

## Links

- R2 §4 (d): [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- Binding: [ADR-0015 addendum E](../../../../adr/0015-receivables-ledger-credit-and-posting-gate.md), [ADR-0007](../../../../adr/0007-data-consistency-and-financial-integrity.md)
