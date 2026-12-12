# SV-09: Procurement module in `vendors` and the payables boundary (record, approve, export; never pay)

- Status: **Proposed — research draft, not accepted.** Not in `docs/adr/`. Needs decision V6 (payables boundary), V19
  (merged roadmap, D5), the CA brief (TDS sections, RCM on security services) and owner approval.
- Date: 2026-12-13
- Origin: R2-F03 (procurement as a module), R2-F21, R2 §5.1; R3-F04, T-V30; R1-F05, R1-F16; 01 §5 "procurement
  register", §12.3 "Institution / estate ops"; Track F §3.3, VRT-G04..G11, REG-G14/G15
- Themes: SVC-12 (and SVC-13 principal-employer evidence)
- Wave / lane: Lane B, after the vendor register and permit v0 (which builds the shared approval policy). Minimal
  3–4 TI (contracts and AMCs, bill register, approvals, export); full 4–6 TI (+ quotes, three-way match, TDS/RCM flags,
  principal-employer checklist, capex); work orders +3–4 TI in `estate-ops`.
- Depends on: SV-01, SV-02 (G7), SV-03, the shared-kernel approval policy (SV-04), the earlier CAP-15 export.
  Depended on by: the institution / estate-ops pack.
- **Amends earlier drafts:** VX-15 (vendor contracts and procurement leave `maintenance`); VX-10 (payout truth D13 is
  **not** needed here because nothing is paid).

## Context

- Associations and institutions buy AMCs, security, housekeeping, professional services and capex works. BRD lists
  vendor contracts as R3; accounting (books of account) is out of scope.
- Procurement aggregates are all keyed by vendor and have no transactional need to share with Receivables (R2-F03).
- Kickback risk: one person raising, approving and passing a bill (T-V30); the customer may itself be the vendor
  (R1-F05, SV-01 P4).
- Principal employers carry contract-labour, EPF and ESI liability (Contract Labour Act / OSH Code); TDS on contractors
  and RCM on security services from non-body-corporate suppliers (CA to confirm).

## Decision

1. **Module, not context.** Procurement is a module of `vendors` (flag `procurement`, depends on `vendors`), with its
   own aggregates, folders and permission set. Schema `vendors`.
2. **Record, approve, export — never pay.** PropSquare never initiates, holds or confirms a payment to a vendor. No
   ledger entry, no `number_series`, no gateway, no bank file. Payment happens in the customer's bank or accounting
   system; PropSquare records the fact.
3. **Recorded money naming (G7).** Every amount column in procurement is `recorded_*_minor bigint` (integer paise),
   e.g. `recorded_subtotal_minor`, `recorded_tax_minor`, `recorded_tds_minor`, `recorded_total_minor`,
   `recorded_paid_minor`. `recorded_paid_at` and `recorded_paid_external_ref` (bank UTR or voucher id, display text)
   come from the customer; nothing derives a balance that could be confused with Receivables.
4. **Aggregates** (all tenant + property RLS; common columns; UUID v7 ids):
   - `contract` / `contract_rate_line`: `vendor_id`, `property_id`, `period daterange`, `rate_model_code` (data:
     `fixed_monthly`, `per_visit`, `per_head_shift`, `per_unit`), `sla_rules jsonb` (data), renewal lead days;
     event `vendors.contract.renewal-due.v1`.
   - `purchase_request` → `quote` (≥ N quotes as a stored setting; three by default above a threshold) → `award` with
     `approval_vote` rows (quorum and thresholds from the shared-kernel approval policy); each participant records a
     conflict-of-interest declaration.
   - `purchase_order` (display number from the customer, never a key).
   - `vendor_bill`: vendor's bill number (display, never a key), bill date, `recorded_*_minor`, `tds_section_code`,
     `rcm_flag`, `match_state ∈ {unmatched, matched, exception}`, `state ∈ {draft → submitted → approved → exported →
     recorded_paid}` and `rejected`, `cancelled`.
   - `bank_detail_sealed` (export only): envelope-encrypted, write-only, never returned by any API (like the collecting
     entity bank fields in `0029`).
   - `export_batch`: `kind ∈ {tally_xml, zoho_books_csv}`, content hash, state.
5. **Three-way match.** A bill matches when PO (or contract rate) × delivered quantity (completed work orders from
   `estate-ops.workOrdersCompleted(ids)`, attendance counts from `visitors.attendanceCounts(vendorId, period)`) equals
   the billed amount within a stored tolerance. Mismatch → `exception` with reason codes; approval of an exception needs
   a second approver.
6. **Tax flags.** `tds_section_code` (data; Income-tax Act 2025 sections per CA), `tds_rate_bp`, `rcm_flag`
   (pre-filled from the vendor's `constitution_code` and category; editable with reason). These are flags for the
   accountant's books, **not** Receivables TDS settlements.
7. **Principal-employer checklist.** Monthly checklist per contract with contract labour: aggregate EPF/ESI challan
   evidence (never a per-worker UAN list), minimum-wage attestation, licence validity (PSARA etc. from the vendor
   register). An unchecked month raises a reminder; it never blocks a bill by itself unless the property's rule says so.
8. **Capex project.** `capex_project` (scope, estimate as `recorded_estimate_minor`, general-body approval reference)
   groups requests, quotes and bills. A **special levy** to residents is a separate Receivables ad-hoc run, triggered by
   `vendors.capex-project.levy-requested.v1 {projectId, chargeHeadId, basisCode}` (consumer class
   `draft_or_autopost_by_receivables_rule`, SV-02 G4) with origin keys (`vendors`, projectId, `levy`). Receivables drafts;
   staff post. The project shows the levy's posted total via a published Receivables **query** in reporting only — never
   a sync call from `vendors` (G1).
9. **Recharge.** A vendor bill line that is rechargeable to a unit emits `vendors.bill.recharge-requested.v1 {billId,
   unitId, chargeHeadId}`; Receivables drafts an ad-hoc invoice for staff to post. Amounts travel as `recordedMinor`
   digit strings (allowlist `*Minor`).
10. **Idempotent export.** Each exported voucher has a stable GUID = the bill's UUID; re-exporting the same bill produces
    the same voucher (Tally upserts by GUID); an `export_batch` is idempotent on (tenant, property, kind, content hash).
    Export files are retained 7 days (signed URL). Exports never include bank details unless the role has
    `procurement:export_bank` and the export is audited with a purpose code.
11. **Related party and separation of duties.** Vendors with a `related_party_code` (SV-01 P4) are badged on every
    quote, award and bill; awards to them need association approval. SoD matrix (data, enforced in use cases):
    requester ≠ approver ≠ bill passer ≠ bank-detail editor; self-approval refused and counted for an SoD alert.

## Consequences

- Positive: estate offices get the request→quote→award→bill trail and principal-employer evidence without PropSquare
  becoming a book of account or a payer.
- Positive: no D13 dependency; no money-out risk.
- Negative: customers still pay in another system; "recorded paid" can drift from reality (shown as recorded, with the
  external reference).
- Risk: G7 name scans must treat `recorded_*_minor` as the only legal money shape outside Receivables.

## Alternatives considered

| Option | Why not |
|---|---|
| Separate `procurement` context | No separate transactional need; every aggregate keyed by vendor (R2-F03) |
| Payables inside Receivables | Mixes collected and recorded money; numbering and ledger confusion; BRD out of scope |
| Pay vendors via bank API or payout | Money movement; payment-aggregator exposure; D13 |
| Free-form approvals | No SoD; T-V30 |

## Requirement and finding references

- Candidate `PRC-01..PRC-12` (contracts, requests, quotes, awards, POs, bills, match, tax flags, principal-employer,
  capex, export, SoD); `BR-PRC-01` (never pay), `BR-PRC-02` (SoD).
- Theme SVC-12, SVC-13. Gaps VRT-G04..G11, REG-G14, REG-G15. Findings R2-F03, F21; R3-F04; R1-F05, F16. Threat T-V30.
  Decisions V6, V15, V19.

## Tests that prove it

- `BR-PRC-01 (G7): no procurement column holds money except recorded_*_minor; no FK, column or event links a bill to a
  payment, ledger entry or number series`.
- `BR-PRC-01: no procurement endpoint initiates a payment` (G8 OpenAPI lint).
- `BR-PRC-02 (T-V30): the requester cannot approve; the approver cannot pass the bill; self-approval is refused and
  alerted` (one test per transition).
- `PRC-xx: an award to a related-party vendor needs association approval`.
- `PRC-xx: a bill outside tolerance goes to exception; approving it needs a second approver`.
- `PRC-xx: exporting the same bill twice yields the same voucher GUID; the same batch content is idempotent`.
- `PRC-xx: bank details are never returned by any API; export with bank details writes an audit row with purpose`.
- `PRC-xx: a capex levy request drafts one ad-hoc run under origin keys even when the event is redelivered`.
- `NFR-08: every procurement endpoint, the renewal reminder job and the export job are tenant- and property-isolated`.
- Simulated clock: contract renewal reminders at configured offsets; monthly principal-employer checklist.

## Open questions

- CA: TDS sections and thresholds per vendor type under the Income-tax Act 2025; RCM on security services; whether
  "recorded paid" needs any statutory format.
- Owner (V19, D5): procurement in the institution pack only, or also managed residential?
- Owner: are three quotes a default threshold or per category (data)?
