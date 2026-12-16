# SV-07: Vendor as a Receivables party and vendor-income billing

- Status: **Proposed — research draft, not accepted.** Not in `docs/adr/`. Needs a BR-ACC-02 / BR-MNY-04 wording
  amendment ("account" may belong to a vendor party), the CA brief (L5 tax on associations, TDS receivable, GST
  threshold), and owner approval. Extends ADR-0015.
- Date: 2026-12-13
- Origin: R2-F02, R2-F07, R2-F08, R2-F14, R2-F15, R2 §5.4; R1-F11, R1-F13; 01 §3 P2, §9 "Association tax", §12.3
  "Commercial / premises income"; Track A VBL-G09/G11
- Themes: SVC-06, SVC-07, SVC-09 (TDS receivable)
- Wave / lane: Lane A, **after** the earlier W1 foundation (VX-06 routes, VX-05 key and billing profile, VX-11 subset)
  and W2 payer. Offer "property income" 1.5–2.5 → 2–3 TI. The fail-closed `invoice_guard` (decision 6) is **earlier**:
  step G of the minimal slice (SV-02), before VX-05/VX-11 columns land.
- Depends on: SV-01, SV-02, VX-05, VX-06, VX-11. Depended on by: SV-08 (vendor-paid meters, e.g. EV CPO, kiosk),
  `leasing` (later).
- **Amends earlier drafts:** VX-05 decision 3/5 (a vendor is **not** an organisation residency member; it is its own
  party kind); VX-06 (add `collecting_entity.relationship_code`); VX-11 (recipient snapshot for vendor parties; TDS
  settlement reused for vendor-deducted TDS).

## Context

- `receivables.billable_account` has `CHECK ((unit_id IS NULL) <> (member_id IS NULL))`
  (`infra/db/migrations/0030_receivables_ledger.sql:26`) and partial uniques per unit and per member (`:30-33`). A
  vendor cannot be a party today; faking it as a member pollutes audiences and limits (Track A), and billing the kiosk
  *unit* leaves an outgoing licensee's dues with the next one (R2-F07).
- The posted-invoice guard is a **column list**. It was redefined three times; the live definition is
  `infra/db/migrations/0095_receivables_booking_invoice.sql:26` onward (earlier versions `0031:96-137`, `0037`,
  `0041`). Any new substance column (recipient GSTIN, place of supply, document kind, origin keys) is mutable after
  posting unless the guard is edited in the same migration (R2-F08).
- "Caterer as a second collecting entity" (FEL-G13) would route consumer→vendor money through a Receivables gateway
  order (R2-F02). `collecting_entity` (`0029_receivables_foundation.sql:20-46`) has no relationship attribute.
- Vendor and licence income is outside mutuality and may count toward the association's GST registration threshold
  (R1-F11, CA to confirm). Banks and telcos deduct TDS on rent/licence fees.

## Decision

1. **Party kind `vendor`.** `receivables.billable_account.vendor_id uuid NULL` (UUID of `vendors.vendor`, no FK). The
   party CHECK becomes `CHECK (num_nonnulls(unit_id, member_id, vendor_id) = 1)`. Partial unique
   (`tenant_id`, `property_id`, `vendor_id`[, `route_id` once VX-06 lands]) `WHERE vendor_id IS NOT NULL`, created
   `CONCURRENTLY` in its own migration file.
2. **Staged expand/contract** (one context schema per file; forward-only):
   - **Release N (expand):** add the column; add the new CHECK `NOT VALID`; `VALIDATE CONSTRAINT`; drop the old CHECK —
     in one file. Writes of `vendor_id` stay behind flag **`bil.vendor_party`** (off) until **every pod runs N**,
     because N-1 code assumes unit XOR member.
   - **Release N+1:** flag on per property (module `vendor_income`). Code paths that switch on party kind (statement
     headers, `AccountStanding`, consumer `/me` visibility, allocation, reminders) are exhaustive over three kinds.
   - Lock order unchanged (ADR-0015): `property_billing` gate → `billable_account` rows ascending **whatever the party
     kind** → invoices → `number_series` last.
3. **Who sees a vendor account.** Staff with `account:read`; vendor users with `own_vendor` scope (SV-10) see their own
   invoices and receipts through `/vendor/...` reads (never `/me/...`, which stays consumer). `AccountStandingQuery`
   accepts vendor parties (for SV-09 or booking caps), still returning no amounts.
4. **Recipient snapshot.** The billing profile (VX-05) applies to vendor accounts: `recipient_name_sealed`,
   `recipient_gstin` (15 chars, checksum-validated), `place_of_supply_state`, `recipient_address_sealed`. At posting the
   invoice snapshots `recipient_legal_name`, `recipient_gstin`, `place_of_supply_state` and `document_kind` (VX-11).
   For a sole-proprietor vendor the name is sealed under the per-tenant vendor-contact subject (ADR-0014).
5. **Origin keys** (shared with SV-04): `invoice.origin_context`, `origin_ref uuid`, `origin_purpose`, partial unique
   among non-cancelled invoices. Licence and concession invoices drafted from a future `leasing` schedule carry
   (`leasing`, agreementId, `licence_fee|revenue_share|minimum_guarantee`). The existing `booking_reference` (0095) is
   the precedent and stays.
6. **Fail-closed `invoice_guard` rewrite** (lands in step G, before any VX-05/VX-11 column):
   ```sql
   -- Settlement allowlist: the only columns that may change after numbering.
   IF OLD.number IS NOT NULL AND
      (to_jsonb(NEW) - ARRAY['status','amount_paid_minor','cancelled_at','cancelled_on','cancel_reason',
                             'updated_at','updated_by','version'])
      IS DISTINCT FROM
      (to_jsonb(OLD) - ARRAY['status','amount_paid_minor','cancelled_at','cancelled_on','cancel_reason',
                             'updated_at','updated_by','version'])
   THEN RAISE EXCEPTION 'receivables.invoice: a posted invoice is immutable (BR-MNY-03)' USING ERRCODE = 'check_violation';
   END IF;
   ```
   The cancelled-terminal and no-return-to-draft branches are kept verbatim. The allowlist names are confirmed against
   the live table at design time: the asynchronous render columns added later (`pdf_key`, and
   `document_template_version` if it is stamped at render rather than at posting) are written **after** numbering by the
   worker and must be on the allowlist, or the rewrite breaks RCT-01 / invoice PDFs. R2-F08's list omits them. A schema test enumerates `information_schema.columns` for `receivables.invoice` and
   fails if a column is neither covered by the guard (frozen) nor on the allowlist — so a future column is frozen by
   default.
7. **`collecting_entity.relationship_code`** ∈ {`owner_association`, `developer_agency`, `institution`,
   `affiliate_counsel_approved`}, NOT NULL after backfill, pinned by SV-02 G6. **A vendor is never a collecting entity.**
   `affiliate_counsel_approved` requires a stored counsel-reference code and an ADR reference. A concessionaire's meal
   money is therefore never collected (FEL-G13 moves to L7, counsel-gated).
8. **Vendor income lines** use the existing fee-plan machinery: a fee plan assigned to a vendor account (L5 v1, no
   `leasing` yet): licence fee, stall fee, rooftop/tower/ISP access fee, room rental to trainers, outside-caterer levy,
   association vendor fee (V17: off by default for individual domestic workers; capped; published). Revenue share and
   minimum guarantee wait for `leasing` and rating bases (earlier CAP-06); turnover declarations are immutable and
   versioned (T-V28).
9. **Telecom and ISP licences** default to **non-exclusive**; an exclusivity flag requires a recorded committee reason
   code (V21).
10. **GST-threshold monitor** per collecting entity: a reporting read model sums taxable + exempt turnover per FY from
    posted invoices by `tax_treatment` and alerts at stored thresholds (data, LG-05). It never changes tax behaviour by
    itself; a mutuality warning shows wherever `vendor_income` is enabled.
11. **TDS receivable.** When a vendor (bank, telco, company) deducts TDS from a licence fee, staff record a
    `tds_settlement` (VX-11 decision 6): section code, FY, certificate status `claimed → certificate_received |
    written_off`; allocates like a payment, posts ledger `tds_settled`, **no receipt, no receipt number**. Form 16A
    reconciliation report.
12. **Never for vendors:** no gateway credential, no collecting entity, no payout, no "vendor wallet". Vendors pay the
    property through the property's own hosted checkout (the existing `invoices` purpose) or offline.

## Consequences

- Positive: L5 property income works with gapless numbering, GST-correct documents and per-party balances; outgoing
  licensees keep their own dues.
- Positive: the guard rewrite protects every later Receivables extension (both studies).
- Negative: a third party kind touches statements, allocation, standing, reminders and isolation tests.
- Negative: multi-release staging delays the feature by one release after the column exists.
- Risk: CA may rule that L5 income forces GST registration for small associations; the monitor makes that visible but
  the business consequence is the customer's.

## Alternatives considered

| Option | Why not |
|---|---|
| Vendor as organisation residency member (VX-05 W2) | Pollutes audiences, limits, BR-ACC flows (R2-F07) |
| Bill the kiosk unit's account with the vendor as payer | Dues stay with the unit when the licensee changes |
| Keep the column-list guard and add columns to it | Fails open on the next forgotten column (R2-F08) |
| Vendor as a second collecting entity | Consumer→vendor money through Receivables; P2 (R2-F02) |
| `leasing` first | Delays L5 v1; fee-plan assignment suffices for fixed fees |

## Requirement and finding references

- Candidate `VND-2x` (vendor account, invoices, statements), `BR-VND-02` (never a collecting entity), `BR-MNY-03`
  (guard), `BR-MNY-04` amendment, `BIL-xx` (vendor fee plans), `RCT`-adjacent TDS settlement.
- Themes SVC-06, SVC-07, SVC-09. Gaps VBL-G09, VBL-G11, DLS-G09, FEL-G02, FEL-G03, FEL-G13, REG-G11, UTL-G11, UTL-G12,
  UTL-G13. Findings R2-F02, F07, F08, F14, F15; R1-F11, F13. Threat T-V28. Decisions V4(c), V17, V21.

## Tests that prove it

- `BR-MNY-03: every receivables.invoice column is frozen after numbering unless on the settlement allowlist` (schema
  test over information_schema + update attempts per column).
- `BR-MNY-03: adding a column without touching the guard leaves it frozen` (fixture migration in the test container).
- `VND-xx: an account with zero or two of unit_id, member_id, vendor_id is refused by the CHECK`.
- `VND-xx: with bil.vendor_party off, creating a vendor account → 403 MODULE_DISABLED`.
- `BR-BIL-01: an invoice run including vendor accounts, run twice and resumed after a crash, has no duplicates and
  gapless numbers`.
- `BR-MNY-05: vendor and unit invoices share the series gaplessly under 20 concurrent postings`.
- `BR-VND-02 (G6): relationship_code admits no vendor value`.
- `VND-xx: a posted vendor invoice snapshots recipient GSTIN and place of supply; editing the profile later does not
  change it`.
- `VND-xx: a TDS settlement reduces the due, issues no receipt and takes no number`.
- `NFR-08: a vendor user of vendor A cannot read vendor B's account in the same property (404, audited)`.
- `VND-xx: the GST-threshold monitor alerts once per entity per threshold crossing` (simulated clock, FY boundary).

## Open questions

- CA: L5 income and the GST threshold for associations; exempt supplies' counting; TDS on licence fees (s.393 rent);
  RCM where the vendor is unregistered.
- Owner: is `vendor_income` sold to self-managed RWAs (V14, Q-11)?
- Architect: exact settlement allowlist (live columns include `amount_paid_minor`, `cancelled_at`, `cancelled_on`
  (0041), `cancel_reason`, `pdf_key`, `document_template_version` (0072), `run_id`, `unit_label` (0037),
  `booking_reference` (0095)); which of the render columns are written after numbering.
- Counsel: association vendor fees (V17) and telecom exclusivity (V21).
