# SV-08: Metered utilities and pass-through billing on Receivables

- Status: **Proposed — research draft, not accepted.** Not in `docs/adr/`. Needs the CA ruling on pure agent
  (Circular 206/18/2023) and the no-profit-no-loss duty (Electricity (Rights of Consumers) Rules 2020, 2024 amendment;
  re-check the draft 2026 amendment), a BRD tag for BIL-18 (already R2), and owner approval. Extends ADR-0015.
- Date: 2026-12-13
- Origin: R2-F09, R2-F14, R2 §3 "Why meters stay in Receivables", §5.4; R3-F14, T-V22, T-V29; R1-F17, R1-F23; Track C
  UTL-G01..G09, UTL-G16
- Themes: SVC-08
- Wave / lane: Lane A, utilities-heavy pack: 2.5–3.5 → 3–4.5 TI (+1.5–2.5 adapters, flag `metering.adapters`).
  **Not before the VX-07 schedule re-key reaches its contract release.**
- Depends on: VX-07 (schedule dimension), VX-11 (per-line tax treatment), VX-06 (entity per route), SV-02, SV-07
  (guard rewrite; vendor parties for EV CPO or kiosk meters). Depended on by: SV-11 (AMR events).
- **Amends earlier drafts:** VX-11 (`tax_treatment` gains `pure_agent`); VX-07 (a `utility` schedule kind is the first
  non-default schedule).

## Context

- No `metered` line kind: `fee_plan_line.kind IN ('fixed','per_area','per_unit_type')`
  (`infra/db/migrations/0033_receivables_plans.sql:65`). No quantity, rate or reading on invoice lines; no per-line tax
  treatment.
- Per-period uniqueness blocks a second recurring invoice per account and period (`invoice_recurring_once`,
  `invoice_recurring_no_overlap`, `0031_receivables_invoices.sql:87-92`) and a second live run per property and period
  (`invoice_run_one_live_recurring`, `0034_receivables_runs.sql:56-57`). One missing meter reading would hold back the
  maintenance invoice (R2-F09).
- Single-point supply must run no-profit-no-loss; electricity recovered at actual cost may be a pure-agent supply (CA).
- Interval readings reveal occupancy and routine (R3-F14).

## Decision

1. **Meters and readings live in Receivables** (billing inputs; no `metering` context). New tables in `receivables`
   (own migration file each; RLS ENABLE+FORCE; tenant + restrictive property policies; common columns):
   - `meter`: `utility_code` (data: `electricity`, `water`, `gas`, `dg`, `ev_charging`, `solar_export`), `unit_id NULL`
     or `vendor_id NULL` or common-area `structure_node_id NULL` (exactly one, `num_nonnulls = 1`), `serial` (display,
     never a key), `register_uom_code` (`kwh`, `kl`, `scm`), `multiplier_milli integer`, `accuracy_class_code`,
     `calibration_due_on date`, `state` (`active`, `replaced`, `retired`), `replaced_by uuid NULL`.
   - `meter_reading` — **append-only** (`ps_app` INSERT/SELECT only): `meter_id`, `read_on date`, `register_value bigint`
     (integer register units × multiplier, no floats), `source_code` (`manual`, `csv_import`, `amr`, `estimate`),
     `import_batch_id NULL`, `supersedes_id NULL` (a correction is a new row superseding the old, never an UPDATE),
     `anomaly_code NULL`, `accepted_at NULL`, `accepted_by NULL`. Monotonic check per meter unless a rollover or
     replacement is recorded; negative consumption is held as an anomaly.
   - `reading_import_batch`: `content_hash` unique per (tenant, property), row counts, state (`staged → validated →
     accepted | rejected`), maker-checker before acceptance (T-V29). Idempotent on (`meter_id`, `read_on`) and on
     `content_hash`.
   - `tariff` (effective `daterange`, `utility_code`, `route_id`, fixed charge `fixed_minor`, `rounding_point_code`) and
     `tariff_slab` (`from_units`, `to_units NULL`, **`rate_milli_paise bigint`** — integer thousandths of a paisa).
     Tariffs are data; no per-DISCOM code branch (NN 12).
2. **Arithmetic.** Consumption = closing − opening register (integer units, after multiplier). Per slab:
   `units × rate_milli_paise`, summed in milli-paise, **rounded once per line half-up to paise** (BR-MNY-02); tax per
   line on the rounded amount; rupee round-off stays a separate line. The rounding point is stated on the tariff.
   Pure-domain functions in `packages/domain/receivables` with property-based tests.
3. **Plan line `metered`.** `fee_plan_line.kind += 'metered'` with `tariff_id` and `meter_selector_code` (unit meters
   of utility X). Widen the kind CHECK and replace the shape CHECK (`0033:76-80`) with `NOT VALID` → `VALIDATE`; drop
   the old ones in N+1 (R2-F14).
4. **Line shape.** `invoice_line` gains `quantity_milli bigint NULL`, `uom_code`, `unit_rate_milli_paise bigint NULL`
   (blended, display), `reading_open_id uuid NULL`, `reading_close_id uuid NULL`, `tax_treatment` (VX-11) and
   `igst_minor DEFAULT 0`. Multi-release: new shape and tax-split CHECKs `NOT VALID` → `VALIDATE` in N; old CHECKs
   dropped in N+1. All frozen after posting by the fail-closed guard (SV-07).
5. **Tax treatment** per line ∈ {`taxable`, `exempt`, `nil_rated`, `non_gst`, `zero_rated`, **`pure_agent`**}.
   `pure_agent` lines are excluded from the entity's taxable value, printed as reimbursement at actual cost, and require
   the tariff to be the supplier's (pass-through) tariff with a cost reference. The CA confirms conditions; until then
   the value is not selectable (setting off).
6. **Schedule dependency.** Metered plans run on a **`utility` billing schedule** (VX-07 dimension), so utility runs and
   maintenance runs are separate streams with their own `invoice_recurring_once` keys. Combining both on one invoice is
   a per-property option only if the owner wants it, and then:
7. **Missing-reading policy per line, never per invoice:** `hold_line` (line skipped, run exception listed),
   `estimate` (average of last N accepted periods, `source_code = estimate`, trued-up next period), or `minimum`
   (fixed charge only). Stored per plan line (data).
8. **Readings in the run snapshot.** At preview, the run snapshots accepted reading ids and values; `snapshot_hash`
   covers them. A reading accepted after preview makes the preview `PREVIEW_STALE` (re-preview required). Import cut-off:
   batch acceptance ≤ run preview. Reading imports never take posting locks; posting uses the snapshot only.
9. **No-profit-no-loss report.** Per utility, entity and period: supplier cost (recorded from the supplier's bill as
   `recorded_cost_minor` in a `utility_cost_statement` row with evidence), total billed to units and common areas,
   common-area share allocated by a stored rule (area, equal, metered), and the variance. A positive variance beyond a
   stored tolerance alerts and is shown to the association role. The report never auto-corrects (R-01 pattern).
10. **Privacy.** Period quantities live on invoice lines (financial retention). Raw interval reads (AMR) are aggregated
    after 13 months; reads are visible to that unit's occupants and billing roles only; reports aggregate with a
    minimum cohort (≥ 5 units).
11. **Prepaid meters** are view-only, or the association is payee through its own Receivables loop. Never a balance held
    by PropSquare. EV charging billed per kWh to a member account or to a CPO vendor account (SV-07).
12. **Events:** `receivables.reading-import.completed.v1 {batchId, meterCount, acceptedCount, anomalyCount}` (ids and
    counts only).

## Consequences

- Positive: single-point-supply societies can bill compliant pass-through with gapless documents and an auditable
  no-profit-no-loss statement.
- Negative: the largest Receivables shape change after the foundation (plan, line, tax, schedule); many NOT VALID →
  VALIDATE steps.
- Risk: the draft 2026 electricity rules may change prepaid or single-point duties before build; re-check at design.
- Risk: estimates create disputes; the true-up must be visible on the next invoice.

## Alternatives considered

| Option | Why not |
|---|---|
| A `metering` context | Shares snapshot, preview and exception machinery with runs; chatty loop (R2 §3) |
| Metered lines on the maintenance invoice without schedules | One missing reading holds the whole invoice (R2-F09) |
| Decimal rates (numeric) | Floating or decimal money breaks NN 5 discipline; milli-paise integers suffice for slab rates |
| Missing-reading policy per invoice | Blocks unrelated heads |
| Edit readings in place | Breaks audit and snapshot hashes; corrections supersede |

## Requirement and finding references

- Candidate `MTR-01..MTR-10` (meters, readings, import, tariffs, metered line, run snapshot, missing-reading policy,
  cost statement, no-profit report, privacy); `BIL-18` (R2 metered billing) re-tagged; `BR-MNY-02` (rounding of
  milli-paise to paise); `BR-MTR-01` (append-only readings).
- Theme SVC-08. Gaps UTL-G01..G09, UTL-G16. Findings R2-F09, F14; R3-F14; R1-F17, F23. Threats T-V22, T-V29.

## Tests that prove it

- `BR-MTR-01: meter_reading has no UPDATE or DELETE grant for ps_app; a correction supersedes`.
- `MTR-xx (T-V29): the same import file uploaded concurrently creates one batch; negative consumption is held`.
- `BR-MNY-02: slab charges computed in milli-paise round half-up once per line` (property-based, 10k cases).
- `MTR-xx: a reading accepted after preview makes the run PREVIEW_STALE`.
- `BR-BIL-01: a utility run and a maintenance run for the same period coexist; each is resumable and idempotent`.
- `MTR-xx: hold_line skips only the metered line; estimate marks source estimate and trues up next period`.
- `MTR-xx: the no-profit report alerts when billed exceeds cost beyond tolerance`.
- `MTR-xx (T-V22): a report below the 5-unit cohort is suppressed; another unit's reads → 404`.
- `BR-MNY-03: quantity, rate, reading ids and tax treatment are frozen after posting`.
- `NFR-08: meter, reading, batch and tariff endpoints and the import processor are tenant- and property-isolated`.
- Simulated clock: meter-period close in the property timezone; interval-read aggregation at 13 months.

## Open questions

- CA: pure-agent conditions for electricity and water; GST on DG and EV charging; whether common-area cost recovery is
  pure agent.
- Owner: one combined invoice or separate utility invoices by default?
- Legal metrology: sub-meter accuracy class and calibration duties (unconfirmed in Track C).
- Watch: the draft Electricity (Rights of Consumers) Amendment Rules 2026.
