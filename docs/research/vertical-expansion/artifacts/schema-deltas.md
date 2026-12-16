# Schema deltas for the vertical expansion

2026-12-13 · research artifact · **Proposed, not binding.** Source: [R2 §7](../reviews/R2-architecture.md), extended
with the deltas the ADR drafts need. Every delta is tied to an ADR draft in [adr-drafts/](adr-drafts/README.md) and a
wave as accepted in [03](../03-cross-functional-review.md).

Nothing here is built before MVP launch, the BRD revision and owner approval. **W0 has no code.** The only W0 items
listed (T2, R3) go through `docs/OPEN_QUESTIONS.md` and, if ruled, are MVP defects fixed in I8, not expansion work.

## Rules applied to every delta

- **CLAUDE.md §6**: hand-written, forward-only SQL in `infra/db/migrations/`. One change per file, and **each file
  touches exactly one context schema**. A merged migration is never edited. Changes are backward compatible with the
  previous release.
- **Expand → migrate → contract**:
  - **N** = the release carrying the expand step and its data migration.
  - **N+1** = the release carrying the contract step. A contract step never ships in the same release as its expand.
- **Constraint replacement pattern**: add the new constraint `NOT VALID` → `VALIDATE CONSTRAINT` (existing rows must
  satisfy it) → drop the old one in N+1. `SET NOT NULL` goes through `CHECK (col IS NOT NULL) NOT VALID` → `VALIDATE` →
  `SET NOT NULL` → drop the helper CHECK. Indexes are built `CONCURRENTLY`.
- **Large backfills** (accounts, invoices) run as resumable, idempotent batched jobs under the RLS context per tenant
  (`ps_system` enumerates tenants only). They are not single SQL statements. Small backfills (one default row per
  property) may be SQL in the migration.
- **Common columns** on every new tenant table: `id` (UUID v7, app-generated), `tenant_id`, `property_id` where
  property-scoped, `created_at`, `updated_at`, `created_by`, `updated_by`, `deleted_at`, `version`. Plus
  `ENABLE` + `FORCE ROW LEVEL SECURITY`, the `tenant_isolation` policy and the restrictive `property_scope` policy (pattern
  `infra/db/migrations/0004_tenancy.sql:106-120`).
- **Lookup (vocabulary) tables** are platform rows with no `tenant_id`, seeded by migration. `ps_app` has SELECT only.
- **Financial tables** follow the receivables pattern:
  - no DELETE grant;
  - `deleted_at … CHECK (deleted_at IS NULL)` where records are never soft-deleted (for example
    `0031_receivables_invoices.sql:169`);
  - posted substance frozen by trigger;
  - intra-context composite FKs that include `(tenant_id, property_id, …)`.
- **Every new schema** gets `outbox_event`, `inbox_event` and `idempotency_key` (CLAUDE.md §9). The OQ-344 isolation
  suite picks it up from `pg_namespace` automatically.
- **Cross-context references** are UUIDs with no FK (CLAUDE.md §5).

## 1. tenancy

| ID | Delta | Replaces (file:line) | Expand (N) | Migrate (N) | Contract (N+1) | ADR | Wave | Risk |
|---|---|---|---|---|---|---|---|---|
| T1 | `template_release` lookup (or a widened CHECK). `property_template.available boolean DEFAULT false` (seed `true` for `RESIDENTIAL_COMMUNITY`, `CLUBHOUSE_GYM`) to retire the `MvpTemplateCodes` code gate (`packages/domain/tenancy/src/template.ts:20`, `property.ts:67`). `tenancy.property.type` has **no** CHECK (`0004:73`), so nothing to do there | `0004_tenancy.sql:22` `release IN ('MVP','R1')` | Create the lookup seeded `MVP`, `R1`. FK `NOT VALID`. Add `available` | `VALIDATE`. Code reads `available` | Drop the `release` CHECK | VX-02 | W1 | Low. The request enum at `packages/contracts/src/v1/resources.ts:290` widens (non-breaking) |
| T2 | **Data only, optional**: a validation query reporting properties whose `settings.hasUnits` / `defaultChargeHeads` copy differs from the template they were created from. It reports and never corrects | — | — | Run once per environment | — | VX-01 | **W0** (OQC-01; I8 defect fix if ruled) | None (read-only) |
| T3 | No schema change: plan-limit kinds `beds`, `students`/`billableAccounts` are keys in `plan.limits` JSON (`0006_tenancy_reference_data.sql:10-19`). Code list `plan.ts:4-10` | — | Code | — | — | VX-02, VX-18 | W1 / with Q-02 | Commercial (Q-02 open) |
| T4 | `property_group` (portfolio or region layer) and `property.group_id` (nullable) | — | Create table and column | — | — | **No ADR** (CAP-17 gap) | W6 | Medium: role scope interplay with VX-17 |

New module codes (`leasing`, `allocation`, `compliance`, `maintenance`, `visitors`, `integrations`) need **no
migration**: `property_module.module_code` has no CHECK (`0004_tenancy.sql:98`). They are an append to `ModuleCodes`
(`packages/domain/tenancy/src/modules.ts:6-15`).

## 2. property_registry

| ID | Delta | Replaces (file:line) | Expand (N) | Migrate (N) | Contract (N+1) | ADR | Wave | Risk |
|---|---|---|---|---|---|---|---|---|
| R1 | `unit_kind` lookup (`code`, `draw_eligible`, `is_parking`, `billable`, `container`). Seed `flat` (draw-eligible, billable), `parking` (is_parking), `other` (billable), `bed` (billable; inserted only after contract). `unit_type.kind` FK | `0009_property_registry.sql:58` `kind IN ('flat','parking','other')` | Create and seed. FK `NOT VALID` | `VALIDATE`. Code on flags (draw at `registry-service.ts:1610`) | Drop CHECK `0009:58`. Insert `bed` and later kinds | VX-02 | W1 | Medium: the draw, BR-PRK-08 and billing rules switch to flags. Equivalence test on the seed |
| R2 | `node_kind` lookup (`code`, `parking_only`). `structure_node.kind` FK | `0009:38` | Same as R1 | `VALIDATE`. `canHoldUnitKind` on the flag (`structure.ts:204-206`) | Drop CHECK `0009:38` | VX-02 | W1 | Low |
| R3 | Trigger on `unit.parent_unit_id` blocking cycles, depth limited to 2 | Adds to `0009:89` (`parent_unit_id <> id` only); composite FK `0017_property_registry_composite_keys.sql:19` | Trigger (fails on an existing cycle: pre-check query first) | — | — | (OQC-02, independent of the study) | **W0** (OQ; fix when ruled) | Low. A pre-existing cycle blocks the migration and is fixed by hand |
| R4 | `unit.inventory_mode text NOT NULL DEFAULT 'occupiable' CHECK (inventory_mode IN ('occupiable','switching','bookable'))` | — | Add column (default; no rewrite on PG16) | — | — | VX-14 | W1 | Medium: the two-phase switch spans contexts. Nightly cross-check |

## 3. residency

| ID | Delta | Replaces (file:line) | Expand (N) | Migrate (N) | Contract (N+1) | ADR | Wave | Risk |
|---|---|---|---|---|---|---|---|---|
| S1 | `member.kind` (`person`/`organisation`, default `person`). `member.contact_mode` (`own`/`via_guardian`, default `own`). New CHECK `mobile IS NOT NULL OR email IS NOT NULL OR contact_mode = 'via_guardian'`. A deferred constraint trigger requires an active guardian relationship for `via_guardian` | `0011_residency.sql:28` | Columns. New CHECK `NOT VALID` | `VALIDATE` (all rows `own`) | Drop `0011:28`. Flag `mem.dependents` enabled only after this | VX-03 | W2 | Medium: uniqueness indexes `0011:31-34` stay. Dependents have no mobile or email, so no collision |
| S2 | `relationship_kind` lookup. `person_relationship` (from_member_id, to_member_id, kind_code FK, `valid` daterange, `is_payer`, `views_financials`, `receives_notices`, `consent_giver`, `custody_restricted`, `verification_code`). Exclusion: no duplicate overlapping (from, to, kind) | — | Create | — | — | VX-03 | W2 | Medium: visibility logic in every consumer financial read |
| S3 | `occupancy_kind` lookup (`can_be_primary`, `exclusive_per_unit`). FK on `occupancy.type`. Second exclusion `EXCLUDE USING gist (unit_id WITH =, daterange(start_date,end_date,'[)') WITH &&) WHERE (exclusive_per_unit)` via a stored flag copied on write | `0011:43` (type CHECK), `0011:53` (`NOT (is_primary AND type='family')`); complements `0011:56-59` | Create and seed. FK `NOT VALID`. Add `occupancy.exclusive_per_unit boolean DEFAULT false` plus the new exclusion | `VALIDATE`. Code on flags. Bookings stops using `OccupancyType` (`packages/domain/bookings/src/amenity.ts:7,12`) | Drop CHECKs `0011:43`, `0011:53`. Insert new kinds | VX-02, VX-03 | W1 (lookup) / W2 (kinds used) | Medium: closes the non-primary overlap gap (R2-F09) |
| S4 | `consent_purpose` lookup (`transactional_exempt`). `consent_record` append-only (subject_member_id, giver_member_id, purpose_code, notice_version, method_code, evidence_key uuid, given_at, withdraws_id). `ps_app` INSERT and SELECT only | — | Create, plus grants | — | — | VX-04 | W2 | Low. Grant test proves no UPDATE or DELETE |
| S5 | `member.external_ref` (opaque), `birth_date_sealed bytea` (ADR-0014 key), `is_minor boolean` (derived on write), coded eligibility attributes (`gender_code`, `year_code`, `category_code`, `priority_granted`) | — | Columns | — | — | VX-03, VX-13 | W2 | Medium (privacy): flags only, audit side-car PII, aggregate-only reporting (R3-F09) |
| S6 | Local projection `unit_inventory_mode` (unit_id, mode, event id), fed by `property-registry.unit.inventory-mode-changed.v1` | — | Create | — | — | VX-14 | W1 | Low |

## 4. receivables (each item its own file; the critical path)

| ID | Delta | Replaces (file:line) | Expand (N) | Migrate (N) | Contract (N+1) | ADR | Wave | Risk |
|---|---|---|---|---|---|---|---|---|
| V1 | `collection_route` (code, name). `collecting_entity.route_id`. `fee_plan.route_id`. `charge_head.default_route_id` (nullable). New exclusion (tenant, property, route_id, daterange) | `0029_receivables_foundation.sql:43-45` `collecting_entity_no_overlap` | Create the route table. Backfill one `default` route per property (SQL). Add columns. Add the new exclusion **alongside** the old | Backfill `route_id`. `NOT NULL` via `NOT VALID` → `VALIDATE` | Drop `collecting_entity_no_overlap` | VX-06 | W1 foundation | High: the posting gate and the OQ-67/OQ-86 flows. See the transition rule |
| V2 | `billable_account.route_id` (NOT NULL after backfill). New unique indexes (tenant, property, unit_id, route_id) and (tenant, property, member_id, route_id). Billing profile: `recipient_name_sealed`, `recipient_gstin` (15), `place_of_supply_state` (2), `recipient_address_sealed` | `0030_receivables_ledger.sql:30-33` (`billable_account_per_unit` / `_per_member`). The XOR `0030:26` **stays** | Columns. New indexes `CONCURRENTLY` | Batched resumable backfill `route_id` = default. `NOT NULL` | Drop `0030:30-33` | VX-05 | W1 foundation | High: touches every account once. Account ids and every composite FK (`0030:65-66`, `0050:53-55,147-152`, `0051:43-45`) are **unchanged** |
| V3 | `billing_schedule` (code, calendar_kind `computed`/`stored`, cycle, anchor_month, route_id?). `billing_period` (schedule, name, start, end, issue_date, due_date, share_bp). `schedule_id` on `fee_plan`, `fee_plan_assignment`, `invoice`, `invoice_run`. New unique (tenant, property, target_type, target_id, schedule_id). New exclusion (account_id, schedule_id, daterange) | `0033_receivables_plans.sql:124-126` (`fee_plan_assignment_one_live_target`); `0031_receivables_invoices.sql:90-92` (`invoice_recurring_no_overlap`, OQ-72). **Keeps** `invoice_recurring_once` `0031:87-88` (BR-BIL-01) | Create. One `default` schedule per property from `property_billing.cycle` with anchor = `financial_year_start_month` (`0029:56-57,67`). Columns. New constraints alongside | Batched backfill of `schedule_id` (invoices). `NOT NULL` | Drop `0033:124-126`, `0031:90-92` | VX-07, VX-08 | W1 (dimension) / W3b (stored calendars) | High: the hottest table. The exclusion build needs a maintenance window estimate |
| V4 | `charge_head.tax_treatment` (default `taxable`). `invoice.document_kind` (default `tax_invoice`), `place_of_supply_state`, recipient snapshot (sealed). `invoice_line.igst_minor DEFAULT 0`, `tax_treatment`. New CHECK `tax_minor = cgst_minor + sgst_minor + igst_minor AND (igst_minor = 0 OR cgst_minor + sgst_minor = 0)`. Line kind `discount` (negative amount) with a replacement shape CHECK | `0031:176` (`invoice_line_tax_split`); `0031:171-174` (`invoice_line_shape`) | Columns. New CHECKs `NOT VALID` | `VALIDATE` (igst = 0, kinds charge/round_off) | Drop `0031:176` and the old `0031:171-174` | VX-11 | W1 | Medium: the CA must classify. Every existing head stays `taxable` (today's documents unchanged) |
| V5 | `payment_group` (entity, credential, gateway_order_id, gateway_payment_id, amount, instrument state, payer_member_id). Unique (gateway_credential_id, gateway_payment_id). `payment.group_id`. CHECK `group_id IS NULL OR (gateway_order_id IS NULL AND gateway_payment_id IS NULL)` | Complements `0064_receivables_payment_online.sql:48-49` (`payment_gateway_payment_once`, kept for legacy rows) | Create. Column. CHECK `NOT VALID` | `VALIDATE` (all NULL) | — (no contract) | VX-09 | W2 | Medium: the capture transaction locks N accounts. Bounded N |
| V6 | `billable_account.deposit_balance_minor DEFAULT 0`. `charge_head.nature` (`income`/`deposit`). `refund` (+ `refund_approval`). `payee_bank_detail` (envelope-encrypted, write-only). `credit_note` (+ `credit_note_line`). Series kinds `refund`, `credit_note`. Ledger types `deposit_held`, `refund_reserved`, `refund_paid`, `refund_released`, `credit_note_posted`. Advance origin `security_deposit_release` | Widens `number_series_series_check` (`0051_receivables_receipts.sql:100-102`), `ledger_entry_entry_type_check` (`0111_receivables_deposit_released_admitted.sql:7-10`), `advance_credit_origin_check` (`0109_receivables_deposit_release.sql:9-11`) and its ref CHECK `:14-15` | Create. Widen (existing rows satisfy) | — | — | VX-10 | W1 (after CAP-09, CAP-07) | High: the first money-out. SoD, D13. Reconciliation extended to the third cache |
| V7 | `tds_settlement` (account, invoice, amount_minor, section_code, financial_year, certificate status). Ledger type `tds_settled`. Allocation-like link to the invoice | Widens `ledger_entry_entry_type_check` | Create. Widen | — | — | VX-11 | W1 | Medium: BR-MNY-04 wording (amendment) |
| V8 | `account_payer` (account_id, payer_member_id, `valid` daterange, verification_code). Exclusion: one payer per account at a time | — | Create | — | — | VX-05 | W2 | Medium: visibility (BR-ACC-02 amendment) |
| V9 | Plan-line rating bases: line kinds `per_bed`/`per_seat`, `revenue_share` (bp of declared turnover), `minimum_guarantee`, `metered`. `turnover_declaration` (account, period, amount_minor, declared_at, audited) | Widens `0033:65` (line kind) and the shape `0033:76-80` | Widen (NOT VALID → VALIDATE for the shape replacement) | — | Drop the old shape | **No ADR** (CAP-06 gap; referenced from VX-12) | W3a | Medium: a late declaration racing a run |
| V10 | Effective-dated assignment: `fee_plan_assignment.effective daterange`. The V3 unique becomes an exclusion (target, schedule, effective &&) | The V3 unique (target, schedule) | Column (default `[created, ∞)`). New exclusion `NOT VALID`-equivalent: build and check | Backfill | Drop the V3 unique | VX-12 | W3a | Medium |
| V11 | **Probably none.** Run snapshots are already per-item rows (`invoice_run_item.snapshot jsonb`, `0034_receivables_runs.sql:96,110`). The remaining work is code: page the published-query fan-out beyond 500 ids (`packages/application/tenancy/src/queries.ts:18,46`) and cap per-item snapshot size with a CHECK on `octet_length(snapshot::text)` if measurement shows a need | — (an optional CHECK on `0034:110`) | Optional CHECK `NOT VALID` | `VALIDATE` | — | VX-18 | W6 | Low |

## 5. bookings

| ID | Delta | Replaces (file:line) | Expand (N) | Migrate (N) | Contract (N+1) | ADR | Wave | Risk |
|---|---|---|---|---|---|---|---|---|
| B1 | `amenity.time_model` (`slot`/`night`, default `slot`), `checkin_minute`, `checkout_minute`. Price basis `per_night` | Widens the price-rule basis CHECK (`0022_bookings.sql:89-90`) | Columns. Widen | — | — | VX-14 | W1 | Low. The exclusion (`0026_bookings_checked_in_blocks.sql:7-9`) is unchanged |
| B2 | `capacity` and `slot_minutes` limits held in settings. DB CHECKs become safe ceilings | `0022:20` (`capacity BETWEEN 1 AND 500`), `0022:25` (`slot_minutes BETWEEN 15 AND 1440 AND % 5 = 0`) | New ceiling CHECKs `NOT VALID` | `VALIDATE` | Drop the old CHECKs | VX-14 | W1 | Low |
| B3 | `booking.booker_kind` (`member`/`guest`/`department`, default `member`), `guest_pass_id`, `booker_node_id`. CHECK `(booker_kind = 'member') = (member_id IS NOT NULL)` | `0022:134` `member_id NOT NULL` | Columns. CHECK `NOT VALID` | `VALIDATE` | `DROP NOT NULL` on `member_id` | VX-14 | W1 | Medium: every member-keyed limit and eligibility path |
| B4 | `booking_series` (recurrence rule, amenity, booker, end date); `booking.series_id` | — | Create | — | — | VX-14 | W1 | Medium: the series vs single booking race |
| B5 | `amenity.unit_id` (registry reference, no FK). Local projection `unit_inventory_mode` | — | Column, table | — | — | VX-14 | W1 | Medium: the mode-switch race window |

## 6. identity

| ID | Delta | Replaces (file:line) | Expand (N) | Migrate (N) | Contract (N+1) | ADR | Wave | Risk |
|---|---|---|---|---|---|---|---|---|
| I1 | `role` (system rows seeded with the seven roles; tenant custom rows with a permission set, rank and scope kind). `role_assignment.role_id` FK, `structure_node_id`, `expires_at` | `0005_identity.sql:104` (`role IN (...)`). `:111` (`TENANT_ADMIN` ⇔ no property) is re-expressed on the role's scope kind | Create and seed. Columns | Backfill `role_id`. `NOT NULL` | Drop `0005:104`. Keep the `role` text one more release, then drop it | VX-17 | W1, **gated** (D8 amended) | High: authorisation on every request. Version-keyed cache |
| I2 | `service_account`, `sso_connection` (per tenant), `scim_token` / `api_token` (hash only), MFA policy for multi-tenant users | — | Create | — | — | VX-17, VX-16 | W1 gated / W4 | High: new long-lived credentials. Pen test before sale |

## 7. communications

| ID | Delta | Replaces (file:line) | Expand (N) | Migrate (N) | Contract (N+1) | ADR | Wave | Risk |
|---|---|---|---|---|---|---|---|---|
| CM1 | `message.tracking_allowed boolean NOT NULL DEFAULT true`, set false for any minor recipient (OQ-376 open/click per message), and the consent purpose code on non-transactional messages | — | Column | — | — | VX-04 | W2 | Low |

## 8. New schemas

Each new schema gets common columns, RLS ENABLE + FORCE, `outbox_event`, `inbox_event`, `idempotency_key`, a module
code, published queries in `packages/application/<ctx>/src/public.ts`, and no FK to other schemas.

| ID | Schema | Core tables | ADR | Wave | Risk |
|---|---|---|---|---|---|
| LS1 | `leasing` | `agreement`, `agreement_unit`, `escalation_step`, `renewal` | VX-12 | W3a | Medium: reconciliation with Receivables assignments |
| AL1 | `allocation` | `round`, `pool`, `application`, `preference`, `roommate_group`, `offer`, `waitlist_entry`, `round_result` (seed, input hash, output) | VX-13 | W4 | Medium: the offer vs lapse race |
| CP1 | `compliance` | `register_item`, `evidence` (UUID storage key), `bmw_log_entry` | VX-15 | W5 | Low |
| MT1 | `maintenance` | `ticket`, `asset`, `ppm_schedule`, `work_order`, `assignment`, `vendor` | VX-15 | W5 | Medium: SLA timers. Codes-only HIS input |
| VI1 | `visitors` | `pass`, `authorised_pickup`, `gate_event` | VX-15 | W5 | Medium (privacy): short retention. Never below building level |
| IN1 | `integrations` | `subscription` (secret encrypted), `delivery`, `delivery_attempt`, `dead_letter` | VX-16 | W4 | High: SSRF, secret handling |

## 9. Transition rule for V1 to V3

While both the old and the new constraint exist (release N), **the old, stricter constraint wins**:

- V1: one live entity per **property** still binds, so a second route cannot get a live entity.
- V2: one account per **party** still binds, so a second route cannot get a second account for the same unit or member.
- V3: one live assignment per **target** and no overlap per **account** still bind, so a second schedule cannot be
  assigned or invoiced.

Therefore:

1. Every feature needing a second route, account or schedule sits behind a flag: `bil.multi_route` (V1 + V2) and
   `bil.multi_schedule` (V3).
2. Each flag can be enabled **only after** its contract migration (N+1) has applied. The tenancy flag service refuses
   it otherwise, because the migration journal is checked.
3. A test asserts that enabling either flag before the contract migration fails, and that the old constraints reject a
   second route, account or schedule while they exist.
4. V1, V2 and V3 contract in the **same** release N+1. V2 depends on V1's routes, and V3's per-schedule exclusion is
   meaningful only once accounts are per route.
5. Rollback within N is safe: the new columns are nullable or defaulted and the old constraints still hold.

## 10. Migration sequencing (one file per schema per change)

Numbers are placeholders. The current head is `0125_communications_callback_fixes.sql`, and real numbers are assigned
at implementation. All of this follows MVP launch and the BRD revision.

| Order | Release | File (placeholder) | Schema | Delta | Step |
|---|---|---|---|---|---|
| — | I8 (if ruled) | none, or `NNNN_property_registry_parent_cycle_guard.sql` | property_registry / — | T2, R3 | W0 OQ outcomes only. MVP defect track |
| 1 | A | `NNNN_receivables_collection_routes.sql` | receivables | V1 | expand + small backfill |
| 2 | A | `NNNN_receivables_account_route_key.sql` | receivables | V2 | expand (batched backfill job follows) |
| 3 | A | `NNNN_receivables_billing_schedules.sql` | receivables | V3 | expand + default schedule |
| 4 | A | `NNNN_tenancy_template_release_lookup.sql` | tenancy | T1 | expand |
| 5 | A | `NNNN_property_registry_kind_lookups.sql` | property_registry | R1, R2 | expand |
| 6 | A | `NNNN_property_registry_inventory_mode.sql` | property_registry | R4 | expand |
| 7 | A | `NNNN_residency_occupancy_kind_lookup.sql` | residency | S3 | expand |
| 8 | A | `NNNN_residency_inventory_mode_projection.sql` | residency | S6 | expand |
| 9 | A | `NNNN_bookings_time_model_and_bookers.sql` | bookings | B1, B2, B3, B5 | expand |
| 10 | A | `NNNN_bookings_series.sql` | bookings | B4 | expand |
| 11 | A (gated) | `NNNN_identity_roles_as_data.sql` | identity | I1 | expand |
| 12 | A+1 | `NNNN_receivables_route_schedule_contract.sql` (three files, one per delta, same release) | receivables | V1, V2, V3 | contract |
| 13 | A+1 | `NNNN_tenancy_…_contract.sql`, `NNNN_property_registry_…_contract.sql`, `NNNN_residency_…_contract.sql`, `NNNN_bookings_…_contract.sql` | one each | T1, R1, R2, S3, B2, B3 | contract |
| 14 | B | `NNNN_receivables_tax_document_model.sql` | receivables | V4 | expand |
| 15 | B | `NNNN_receivables_tds_settlement.sql` | receivables | V7 | expand |
| 16 | B | `NNNN_receivables_money_out.sql` | receivables | V6 | expand (widen only) |
| 17 | B+1 | `NNNN_receivables_tax_split_contract.sql` | receivables | V4 | contract |
| 18 | C | `NNNN_residency_dependents_and_relationships.sql` | residency | S1, S2, S5 | expand |
| 19 | C | `NNNN_residency_consent_ledger.sql` | residency | S4 | expand |
| 20 | C | `NNNN_communications_message_tracking.sql` | communications | CM1 | expand |
| 21 | C | `NNNN_receivables_account_payer.sql` | receivables | V8 | expand |
| 22 | C | `NNNN_receivables_payment_group.sql` | receivables | V5 | expand |
| 23 | C+1 | `NNNN_residency_member_contact_contract.sql` | residency | S1 | contract |
| 24 | D | `NNNN_receivables_rating_bases.sql`, `NNNN_receivables_effective_assignment.sql` | receivables | V9, V10 | expand (contract in D+1) |
| 25 | D | `NNNN_leasing.sql` | leasing | LS1 | create |
| 26 | E | `NNNN_allocation.sql`, `NNNN_integrations.sql`, `NNNN_identity_service_accounts.sql` | one each | AL1, IN1, I2 | create |
| 27 | F | `NNNN_compliance.sql`, `NNNN_maintenance.sql`, `NNNN_visitors.sql` | one each | CP1, MT1, VI1 | create |
| 28 | G | `NNNN_tenancy_property_group.sql` (and `NNNN_receivables_run_snapshot_cap.sql` only if measured) | one each | T4, V11 | expand |

Release letters map to waves: A/A+1 = W1 foundation and streams; B = W1 money features (CAP-09, CAP-07, CAP-08);
C = W2; D = W3a (W3b needs no new schema beyond V3, only flags); E = W4; F = W5; G = W6. Within the Receivables stream,
releases are **serial** (one at a time, R3 §4.3). The other schemas may move in parallel.

## 11. Verification each delta must carry (CLAUDE.md §13, §16)

- `pnpm db:check` (drizzle-kit drift) green. Migration tests on data written at the previous head (the M22
  `startDbAt` harness pattern from I7).
- RLS: the new table is in the global isolation suite (OQ-344), and `ps_app` grants are minimal (no DELETE on financial
  tables).
- For every contract step: a test that the old constraint is gone **and** that the new one rejects what the old one
  rejected for single-route, single-schedule data.
- Concurrency harness entries for V1 (BR-MNY-05 per entity), V3 (BR-BIL-01 per schedule), V5 (BR-PAY-02 group), V6
  (single payout) and B1/B4 (E2E-07 pattern).
