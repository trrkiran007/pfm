# Schema deltas: service-vendor ecosystem

2026-12-13 · research artifact · **Proposed, not binding.** Sources: [R2 §5](../reviews/R2-architecture.md) (sketch and
expand/contract staging), [R3 §3–§4](../reviews/R3-security-delivery-qa.md) (threats, retention classes), tracks B–F,
the [01 report](../01-consolidated-report.md) revision 2 (§3 P1–P4 and G1–G8, §12). Context ownership:
[context-map.md](context-map.md). Events and endpoints: [event-and-api-catalogue.md](event-and-api-catalogue.md).

Nothing here is built before MVP launch, the BRD revision and owner approval. **No vendor tables, roles, enums or
flags in I8** (NN 1). Migration numbers are placeholders (`NNNN`); the head on 2026-12-13 is
`0125_communications_callback_fixes.sql`.

ID prefixes used here: `VN` vendors, `EO` estate_ops, `VI` visitors, `IG` integrations, `RV` receivables, `BK`
bookings, `ID` identity, `CM` communications, `TN` tenancy. Earlier-study IDs (T1, R1, S4, V1–V11, B1–B5, I1–I2, CM1,
IN1, …) refer to [../../vertical-expansion/artifacts/schema-deltas.md](../../vertical-expansion/artifacts/schema-deltas.md)
("VX deltas") and are **not repeated**.

---

## 0. Prerequisites from the earlier study

| VX delta | Needed by (this study) | Why |
|---|---|---|
| V1 routes + V2 account route key (VX-06, VX-05) | RV-01 vendor party, `vendor_income` | Partial unique for vendor accounts includes `route_id` once V2 lands |
| V4 tax document model (VX-11): `igst_minor`, `tax_treatment`, `document_kind`, recipient snapshot | RV-04, RV-05, metering, vendor licence invoices (inter-state tower companies → IGST) | Today `invoice_line_tax_split` is CGST+SGST only (`0031:176`) |
| V3 billing schedules (VX-07) | RV-08 metering | `invoice_recurring_once` / `_no_overlap` (`0031:87-92`) and `invoice_run_one_live_recurring` (`0034:56-57`) allow one recurring invoice/run per period (R2-F09) |
| V6 subset → **VX-10a** (this file RV-06) | Permits with long-lived deposits | R2-F13 carve-out; refunds (rest of V6) stay in VX-10 |
| V7 TDS settlement | Vendor licence / tower income | TDS receivable |
| V9 rating bases + turnover declaration | Concession revenue share (RV-09 adds only the immutability rules) | — |
| B3 booker kinds, B4 series | BK-01 vendor bookers, recurring trainer batches | — |
| I1 roles as data, I2 MFA policy (VX-17) | ID-01 external roles (if I1 lands first, ID-01 becomes rows, not a CHECK widening) | — |
| S4 consent ledger (VX-04) | CM-01 promotional consent purpose; children's controls | — |
| R1 unit-kind lookups (VX-02) | Space inventory (kiosk, rack room, bay) as flags on unit kinds | Today `kind IN ('flat','parking','other')` (`0009:58`) |
| IN1 integrations | IG-01..IG-07 extend it (tenant-scoped connections, inbound projections) | — |

**Must land before any vendor code (step G, 0.5–1 TI):** RV-03 fail-closed `invoice_guard` and the G6 schema test
(RV-12). Both protect the earlier study too.

---

## 1. Rules applied to every delta

All VX rules (VX deltas "Rules applied to every delta") apply: hand-written forward-only SQL, one change per file, one
schema per file, expand (N) → contract (N+1) never in one release, `NOT VALID` → `VALIDATE` → drop old,
`CONCURRENTLY` indexes, batched resumable backfills under per-tenant RLS. Additions for this study:

| Rule | Detail |
|---|---|
| **Common columns (CC)** | `id uuid PRIMARY KEY` (UUID v7, app-generated), `tenant_id uuid NOT NULL`, `property_id uuid NOT NULL` where property-scoped, `created_at`, `updated_at timestamptz NOT NULL DEFAULT now()`, `created_by`, `updated_by uuid`, `deleted_at timestamptz`, `version integer NOT NULL DEFAULT 1`. Composite `UNIQUE (tenant_id, property_id, id)` (or `(tenant_id, id)`) so intra-schema FKs carry the tenant (pattern `0030:27`) |
| **RLS** | `ENABLE` + `FORCE ROW LEVEL SECURITY`; policy `tenant_isolation USING (tenant_id = platform.current_tenant_id())`; restrictive `property_scope` where `property_id` exists (pattern `0031:224-226`). Abbreviated **T** (tenant) and **T+P** (tenant + property) below |
| **Platform vocabulary rows** | `tenant_id NULL` rows seeded by migration, readable with a tenant in context, never writable by tenants (ADR-0004 addendum). Abbreviated **PLAT+T**: `USING (tenant_id IS NULL OR tenant_id = platform.current_tenant_id())`, `WITH CHECK (tenant_id = platform.current_tenant_id())` |
| **Money** | `bigint` paise, column suffix `_minor`. **Outside receivables every amount is `recorded_*_minor`** (G7). Currency `char(3) DEFAULT 'INR' CHECK (currency = 'INR')` |
| **Rates and quantities** | Rates that need sub-paise precision: `bigint` **milli-paise** (`*_milli_paise`, 1 paise = 1,000). Quantities: integer register units or `*_milli` (thousandths). Never `numeric` in app code, never floats (BR-MNY-01). Rounding: half-up, **per line**, stated in the tariff row |
| **Retention class** | Every table names a class from R3 §4 (column-free; registered as a platform seed in the retention sweeper). Financial rows: never deleted (NN 6) |
| **PII sealing** | Personal fields are `*_sealed bytea`, encrypted under a per-subject data key (ADR-0014 / OQ-16 crypto-shredding). Subjects: **`pass_holder`** (per-tenant worker id), **`vendor_contact`**, proprietor (sole-proprietor `vendor`), **member** (existing), reviewer/reporter (member or user). Erasure destroys the subject key; ids stay |
| **Secrets** | Tokens, handover codes, device secrets: CSPRNG ≥ 128 bits (codes ≥ 6 digits), stored only as hash/HMAC (`*_hash bytea`), never logged (T-V24) |
| **Storage keys** | `*_key uuid` only (NN 8); objects pass AV scan (`scan_state`) before release; EXIF stripped for images |
| **No sequential identifiers** | Vendor bill numbers, PO display refs, permit display refs are display text, never keys, never unique lookup paths |
| **Outbox** | Each new schema: `outbox_event`, `inbox_event`, `idempotency_key` (pattern `0029:79-110`) |
| **Cross-context refs** | UUID, no FK (CLAUDE.md §5) |

---

## 2. `vendors` (new schema)

File: `NNNN_vendors_schema.sql` (core), `NNNN_vendors_procurement.sql` (module), `NNNN_vendors_feedback.sql` (later).

### 2.1 Core register

| ID | Table | Columns (beyond CC) | Constraints | RLS | Retention | PII / sealing | Indexes |
|---|---|---|---|---|---|---|---|
| VN-01 | `category` | `code text`, `parent_code text NULL`, `label_key text`, `sensitive boolean NOT NULL DEFAULT false` (health-adjacent → guard sees "personal visitor"), `children_activity boolean DEFAULT false`, `default_pass_kind text`, `required_document_types text[] NOT NULL DEFAULT '{}'`, `tenant_id NULL` | `UNIQUE NULLS NOT DISTINCT (tenant_id, code)`; `code ~ '^[a-z][a-z0-9_]{1,39}$'`; no `property_id` | PLAT+T | C2, life of category | none | `(tenant_id, parent_code)` |
| VN-02 | `document_type` | `code`, `validity_required boolean`, `identity_document boolean DEFAULT false` (refused unless `vendors.individual_documents`), `allowed_mime text[]`, `retention_class text`, `tenant_id NULL` | `UNIQUE NULLS NOT DISTINCT (tenant_id, code)` | PLAT+T | C2 | none | — |
| VN-03 | `vendor` | `legal_name text` (1–200), `trade_name text NULL`, `constitution_code text` ∈ (`body_corporate`,`llp`,`partnership`,`proprietorship`,`individual`,`trust_society`,`government`), `gstin char(15) NULL`, `pan_sealed bytea NULL`, `subject_key_id uuid NULL` (proprietor/individual), `related_party_code text NOT NULL DEFAULT 'none'` ∈ (`none`,`tenant`,`affiliate`,`developer`,`committee_member_interest`,`platform_affiliate`), `related_party_disclosed_at timestamptz`, `status text` ∈ (`draft`,`active`,`suspended`,`archived`), `payment_handle_display text NULL` (≤ 200 chars; UPI id or link text, **display only**), **no `property_id`** | `gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'`; `CHECK ((constitution_code IN ('proprietorship','individual')) = (subject_key_id IS NOT NULL))`; `CHECK (related_party_code = 'none' OR related_party_disclosed_at IS NOT NULL)`; `CHECK (payment_handle_display IS NULL OR payment_handle_display !~ '[0-9]+(\.[0-9]{1,2})?\s*(INR|₹|Rs)')` (no amount in the handle, T-V23); `UNIQUE (tenant_id, id)` | T | Vendor business master: relationship end + 3 y; 8 y if on a financial document (snapshot kept there) | `pan_sealed` (proprietor PAN is personal); legal name of a proprietor is C3 but stays clear (it appears on documents) | `UNIQUE (tenant_id, gstin) WHERE gstin IS NOT NULL AND deleted_at IS NULL`; `(tenant_id, status)` |
| VN-04 | `vendor_category` | `vendor_id`, `category_code` | `UNIQUE (tenant_id, vendor_id, category_code)`; FK `(tenant_id, vendor_id)` | T | with vendor | none | `(tenant_id, category_code)` |
| VN-05 | `vendor_contact` | `vendor_id`, `subject_key_id uuid NOT NULL`, `name_sealed`, `mobile_sealed`, `email_sealed bytea`, `role_code` ∈ (`owner`,`supervisor`,`accounts`,`compliance`), `user_id uuid NULL` (identity ref) | `UNIQUE (tenant_id, vendor_id, user_id) WHERE user_id IS NOT NULL` | T | Contact: relationship end + 1 y | sealed per contact subject | `(tenant_id, vendor_id)` |
| VN-06 | `property_approval` | `vendor_id`, `property_id`, `state` ∈ (`pending`,`approved`,`suspended`,`revoked`,`expired`), `valid daterange NOT NULL`, `allowed_categories text[] NOT NULL`, `approval_id uuid NULL` (VN-14), `related_party_ack_approval_id uuid NULL` (association approval for P4 badge), `suspension_reason_code text NULL`, `review_on date NULL` | `EXCLUDE USING gist (tenant_id WITH =, property_id WITH =, vendor_id WITH =, valid WITH &&) WHERE (state IN ('pending','approved','suspended') AND deleted_at IS NULL)`; `CHECK (state <> 'suspended' OR (suspension_reason_code IS NOT NULL AND review_on IS NOT NULL))` (T-V18); `CHECK (NOT isempty(valid))` | T+P | with vendor | none | `(tenant_id, property_id, state)`; gist on `valid` |
| VN-07 | `vendor_document` | `vendor_id`, `type_code`, `valid daterange NULL`, `doc_number_display text NULL` (≤ 60), `issuer_code text`, `storage_key uuid NULL`, `scan_state` ∈ (`quarantined`,`clean`,`rejected`), `verification_state` ∈ (`unverified`,`verified`,`rejected`,`expired`,`superseded`), `verified_by uuid`, `verified_at timestamptz`, `method_code` ∈ (`manual_register_check`,`portal_lookup`,`physical_copy`), `supersedes_id uuid NULL` | `CHECK (verification_state <> 'verified' OR (verified_by IS NOT NULL AND scan_state = 'clean'))`; `CHECK (doc_number_display IS NULL OR doc_number_display !~ '[0-9]{12}')` (no Aadhaar-shaped values, T-V15); `UNIQUE (tenant_id, supersedes_id) WHERE supersedes_id IS NOT NULL` | T | Business documents: superseded/expired + 3 y (object deleted, row kept) | none (business) | `(tenant_id, upper(valid)) WHERE verification_state = 'verified'` (expiry sweep S1) |
| VN-08 | `suspension` | `vendor_id`, `scope` ∈ (`property`,`tenant`), `property_id NULL`, `reason_code`, `narrative_sealed bytea NULL`, `review_on date NOT NULL`, `state` ∈ (`proposed`,`active`,`appealed`,`lifted`,`upheld`), `proposed_by`, `second_approver_id uuid NULL`, `appeal_note_sealed` | `CHECK ((scope = 'property') = (property_id IS NOT NULL))`; `CHECK (scope <> 'tenant' OR state = 'proposed' OR second_approver_id IS NOT NULL)`; `CHECK (second_approver_id IS NULL OR second_approver_id <> proposed_by)` | T (+ P when set) | Incident: closed + 3 y; narrative shredded, codes kept | narrative under the reporter's subject | `(tenant_id, vendor_id, state)` |
| VN-09 | `display_payment_handle_audit` | — | **Not a table.** Handle changes are ordinary audited writes on VN-03 | — | — | — | — |
| VN-10 | `feedback` (flag `vendors.ratings`, later) | `vendor_id`, `property_id`, `visit_ref uuid` (visitors visit / work order), `reviewer_subject_id uuid`, `codes text[]`, `text_sealed bytea NULL`, `moderation_state` ∈ (`pending`,`published`,`hidden`,`removed`), `vendor_reply text NULL` | `UNIQUE (tenant_id, visit_ref, reviewer_subject_id)` (one per visit, T-V17); `visit_ref NOT NULL` | T+P | 2 y, or delisted + 1 y | text under reviewer subject; vendor reads never return reviewer | `(tenant_id, vendor_id, moderation_state)` |

### 2.2 Procurement module (flag `procurement`)

| ID | Table | Columns | Constraints | RLS | Retention |
|---|---|---|---|---|---|
| VN-11 | `bank_detail` | `vendor_id`, `account_last4 text`, `kek_version int`, `wrapped_dek bytea`, `bank_sealed bytea` (pattern `0029:29-33`) | `UNIQUE (tenant_id, vendor_id) WHERE deleted_at IS NULL`; `account_last4 ~ '^[0-9]{4}$'` | T; **never returned by any API**; read only by the export job | relationship end + 1 y |
| VN-12 | `contract` | `vendor_id`, `property_id`, `kind` ∈ (`amc`,`service`,`supply`,`capex`,`professional`), `period daterange`, `rate_model_code` ∈ (`lump_sum`,`per_man_month`,`per_visit`,`per_unit`,`per_call_out`), `recorded_value_minor bigint NULL`, `sla_rules jsonb NOT NULL DEFAULT '{}'` (data), `renewal_notice_days smallint`, `state` ∈ (`draft`,`active`,`expired`,`terminated`), `document_key uuid NULL`, `award_id uuid NULL` | `CHECK (recorded_value_minor IS NULL OR recorded_value_minor >= 0)`; `UNIQUE (tenant_id, property_id, id)` | T+P | 8 y from FY end |
| VN-13 | `contract_rate_line` | `contract_id`, `role_code`, `shift_code NULL`, `uom_code`, `recorded_rate_milli_paise bigint` | `> 0`; `UNIQUE (contract_id, role_code, shift_code, uom_code) NULLS NOT DISTINCT` | T+P | with contract |
| VN-14 | `approval` | `subject_kind` ∈ (`property_approval`,`purchase_request`,`award`,`vendor_bill`,`suspension`,`capex_project`), `subject_id uuid`, `policy_code`, `policy_version int`, `requester_user_id uuid`, `state` ∈ (`open`,`approved`,`rejected`,`withdrawn`) | `UNIQUE (tenant_id, subject_kind, subject_id) WHERE state = 'open'` | T (+P) | with subject |
| VN-15 | `approval_vote` | `approval_id`, `approver_user_id`, `requester_user_id` (copied), `decision` ∈ (`approve`,`reject`,`abstain`), `conflict_declared boolean NOT NULL`, `decided_at` | `UNIQUE (approval_id, approver_user_id)`; **`CHECK (approver_user_id <> requester_user_id)`** (SoD, T-V30); append-only trigger | T (+P) | with subject |
| VN-16 | `purchase_request` | `property_id`, `title`, `category_code`, `recorded_estimate_minor bigint NULL`, `min_quotes smallint NOT NULL DEFAULT 3`, `capex_project_id uuid NULL`, `state` ∈ (`draft`,`quoting`,`awaiting_approval`,`awarded`,`cancelled`) | `min_quotes BETWEEN 1 AND 10` | T+P | not chosen: 3 y |
| VN-17 | `quote` | `request_id`, `vendor_id`, `recorded_amount_minor bigint`, `document_key uuid`, `received_at`, `interest_declared boolean` | `UNIQUE (request_id, vendor_id)`; amount ≥ 0 | T+P | 3 y (8 y if awarded) |
| VN-18 | `award` | `request_id`, `quote_id`, `vendor_id`, `po_display_ref text` (not gapless, not a key), `state` ∈ (`issued`,`closed`,`cancelled`) | `UNIQUE (request_id) WHERE state <> 'cancelled'` | T+P | 8 y |
| VN-19 | `vendor_bill` | `vendor_id`, `property_id`, `contract_id NULL`, `award_id NULL`, `vendor_bill_no_display text` (vendor's number; display only), `bill_date date`, `recorded_subtotal_minor`, `recorded_tax_minor`, `recorded_total_minor`, `recorded_tds_minor bigint DEFAULT 0`, `tds_section_code NULL`, `rcm_flag boolean`, `match_state` ∈ (`pending`,`matched`,`exception`,`overridden`), `state` ∈ (`captured`,`matched`,`approved`,`recorded_paid`,`disputed`,`void`), `recorded_paid_at timestamptz NULL`, `external_ref text NULL` (UTR or cheque ref), `document_key uuid NULL`, `deleted_at CHECK (deleted_at IS NULL)` | `CHECK (recorded_total_minor = recorded_subtotal_minor + recorded_tax_minor)`; all ≥ 0; `CHECK ((state = 'recorded_paid') = (recorded_paid_at IS NOT NULL AND external_ref IS NOT NULL))`; duplicate guard `UNIQUE (tenant_id, vendor_id, lower(vendor_bill_no_display), bill_date) WHERE state <> 'void'`; trigger freezes amounts once `approved` | T+P; no DELETE grant | 8 y from FY end |
| VN-20 | `bill_match_line` | `bill_id`, `source_kind` ∈ (`contract`,`award`,`attendance`,`work_order`), `source_ref uuid`, `expected_recorded_minor`, `variance_minor bigint` | append-only | T+P | with bill |
| VN-21 | `principal_employer_check` | `contract_id`, `period date` (first of month), `item_code` ∈ (`wage_register`,`wage_proof`,`epf_challan`,`esi_challan`,`clra_licence`,`min_wage_rate`,`attendance`), `state` ∈ (`pending`,`evidenced`,`missing`,`waived`), `evidence_key uuid NULL` | `UNIQUE (contract_id, period, item_code)`; aggregate evidence only (refuse per-worker UAN lists) | T+P | 8 y |
| VN-22 | `capex_project` | `property_id`, `title`, `state` ∈ (`proposed`,`approved`,`in_progress`,`closed`,`dropped`), `general_body_resolution_ref text NULL`, `levy_requested_at timestamptz NULL` | — | T+P | 8 y |
| VN-23 | `export_batch` | `kind` ∈ (`tally`,`zoho`), `property_id`, `period daterange`, `content_hash bytea`, `object_key uuid`, `state` ∈ (`building`,`ready`,`expired`,`failed`), `expires_at` | `UNIQUE (tenant_id, property_id, kind, content_hash)` (idempotent); exported vouchers use the bill's UUID as stable GUID | T+P | export file 7 d; row 8 y |

**Deliberately absent:** any `vendor_ledger`, `payout`, `settlement`, `payment` or `number_series` table; any
amount not prefixed `recorded_` (G7).

---

## 3. `estate_ops` (new schema)

Files: `NNNN_estate_ops_schema.sql` (permits v0), `NNNN_estate_ops_inspections.sql`, `NNNN_estate_ops_work_orders.sql`,
`NNNN_estate_ops_register.sql`.

| ID | Table | Columns (beyond CC) | Constraints | RLS | Retention | PII |
|---|---|---|---|---|---|---|
| EO-01 | `permit_kind` | `code` ∈ seed (`move_in`,`move_out`,`tenant_move_in`,`renovation`,`interior`,`facade`,`ev_charger`,`cctv`,`technician`,`shoot`,`camp`,`requisition`), `requires_booking`, `requires_deposit`, `requires_standing_check`, `exclusive_per_unit boolean`, `tenant_id NULL` | `UNIQUE NULLS NOT DISTINCT (tenant_id, code)` | PLAT+T | — | none |
| EO-02 | `permit_rule` | `property_id`, `kind_code`, `rule_version int`, `effective daterange`, `rules jsonb` (hours, notice days, blackouts, per-tower slot cap, deposit tier by scope, approval policy code), `fee_charge_head_id uuid NULL`, `deposit_charge_head_id uuid NULL`, `amenity_id uuid NULL` (receivables / bookings refs, no FK) | `EXCLUDE USING gist (tenant_id WITH =, property_id WITH =, kind_code WITH =, effective WITH &&) WHERE (deleted_at IS NULL)`; `UNIQUE (tenant_id, property_id, kind_code, rule_version)` | T+P | life + 3 y | none |
| EO-03 | `permit` | `property_id`, `unit_id`, `kind_code`, `rule_version`, `requested_by_member_id`, `requester_user_id`, `window tstzrange NOT NULL`, `scope_codes text[]`, `structural boolean DEFAULT false`, `crew_count smallint`, `contractor_vendor_id uuid NULL`, `contractor_name_display text NULL` (business name only), `state` (see catalogue §4.1), `event_version bigint NOT NULL DEFAULT 0` (`permitVersion` on events), `exclusive_per_unit boolean` (copied from kind), `standing_snapshot jsonb NULL` (`{asOf, standingCode, overdue: bool}` — flags and dates only, no amounts), `override_reason_code text NULL`, `decision_reason text NULL` (≤ 300), `display_ref text` (non-gapless, never a key) | `crew_count BETWEEN 0 AND 200`; `CHECK (state NOT IN ('rejected','cancelled') OR decision_reason IS NOT NULL)`; `CHECK (jsonb_typeof(standing_snapshot) IS DISTINCT FROM 'object' OR NOT standing_snapshot ? 'amountMinor')`; `EXCLUDE USING gist (tenant_id WITH =, unit_id WITH =, window WITH &&) WHERE (exclusive_per_unit AND state IN ('requested','needs_reschedule','approved','active','suspended'))` | T+P | Closed + 3 y; fee/deposit follow the ledger | requester is a member id (sealed member data lives in residency) |
| EO-04 | `permit_step` | `permit_id`, `step_code` ∈ (`booking`,`fee`,`deposit`,`passes`,`inspection`,`deposit_decision`), `external_context text`, `external_ref uuid NULL`, `state` ∈ (`pending`,`requested`,`done`,`failed`,`compensated`), `last_event_version bigint`, `sla_due_at timestamptz` | `UNIQUE (permit_id, step_code)` | T+P | with permit | none |
| EO-05 | `approval`, `approval_vote` | as VN-14/VN-15 (own tables, shared-kernel policy) | SoD CHECK; `UNIQUE (approval_id, approver_user_id)` | T+P | with permit | none |
| EO-06 | `inspection` | `subject_kind` ∈ (`permit`,`asset`,`snag`), `subject_id`, `checklist_code`, `result_code` ∈ (`pass`,`pass_with_notes`,`fail`), `inspected_by`, `inspected_at` | — | T+P | Permit closed + 3 y; defects: RERA DLP end + 1 y | none |
| EO-07 | `evidence` | `inspection_id NULL`, `violation_id NULL`, `register_item_id NULL`, `object_key uuid`, `scan_state`, `exif_stripped boolean NOT NULL` | `CHECK (num_nonnulls(inspection_id, violation_id, register_item_id) = 1)`; `CHECK (scan_state <> 'clean' OR exif_stripped)` | T+P | as parent | images may show people: object deleted at end of life |
| EO-08 | `violation` | `permit_id`, `code`, `observed_at`, `recorded_by` | append-only (UPDATE/DELETE revoked) | T+P | with permit | none |
| EO-09 | `ticket`, `work_order`, `asset`, `ppm_schedule` | as VX MT1; `work_order.vendor_id uuid NULL`, `work_order.state` ∈ (`assigned`,`accepted`,`in_progress`,`completed`,`verified`,`cancelled`), `sla_due_at`; `ticket.recharge_state` | `work_order` partial unique `(tenant_id, ppm_schedule_id, due_on) WHERE ppm_schedule_id IS NOT NULL` (one PPM work order per due date) | T+P | 8 y if recharged; else closed + 3 y | ticket text may hold personal data → `description_sealed` |
| EO-10 | `register_item` | `subject_kind` ∈ (`asset`,`property`,`structure_node`,`vendor`), `subject_id`, `item_code` (fire NOC, lift licence, CTO/CTE, PSARA, FSSAI, transport fitness, connectivity rating…), `valid daterange`, `lead_days smallint`, `state` ∈ (`valid`,`expiring`,`expired`,`renewed`,`waived`) | `EXCLUDE USING gist (tenant_id WITH =, subject_id WITH =, item_code WITH =, valid WITH &&) WHERE (state <> 'waived' AND deleted_at IS NULL)` | T+P | superseded + 3 y | none |
| EO-11 | `waste_log_entry`, `bmw_log_entry` | `log_date date`, `category_code`, `quantity_milli bigint`, `uom_code`, `transporter_vendor_id uuid NULL`, `manifest_ref_display text NULL` | `quantity_milli >= 0`; append-only | T+P | 5 y (BMW Rules; counsel) | none |

---

## 4. `visitors` (new schema)

Files: `NNNN_visitors_schema.sql`, `NNNN_visitors_gate_events.sql` (partitioned), `NNNN_visitors_mailroom.sql`.

| ID | Table | Columns (beyond CC) | Constraints | RLS | Retention | PII |
|---|---|---|---|---|---|---|
| VI-01 | `pass_kind` | `code` ∈ seed (`visitor`,`daily_help`,`delivery`,`crew`,`goods_in`,`goods_out`,`technician`,`tutor`,`delegate_viewing`,`staff_shift`,`camp`), `requires_holder boolean`, `sensitive_allowed boolean`, `tenant_id NULL` | `UNIQUE NULLS NOT DISTINCT (tenant_id, code)` | PLAT+T | — | none |
| VI-02 | `pass_holder` | **tenant-scoped, no `property_id`** (one worker per tenant may serve several properties; reads go through property-scoped links/passes, application check). `subject_key_id uuid NOT NULL`, `display_name_sealed bytea NOT NULL`, `mobile_sealed bytea NULL`, `trade_code text` (category), `sensitive boolean NOT NULL DEFAULT false`, `vendor_id uuid NULL`, `verification_code` ∈ (`none`,`self_declared`,`police_verified`,`bgv_verified`,`expired`), `verification_on date NULL`, `verification_issuer_code text NULL`, `photo_key uuid NULL`, `id_ref_masked text NULL`, `status` ∈ (`active`,`restricted`,`archived`), `last_link_ended_at timestamptz NULL` | `CHECK (id_ref_masked IS NULL OR id_ref_masked !~ '[0-9]{12}')` (no Aadhaar number, T-V15); `CHECK (verification_code IN ('none','self_declared') OR (verification_on IS NOT NULL AND verification_issuer_code IS NOT NULL))`; **no** Aadhaar, face template or biometric column | T | Last link ended + 90 d → shred key; ids kept | **crypto-shred subject = pass holder** (per tenant; never linked across tenants, T-V13); photo C4 (flag `gate.worker_photo`) |
| VI-03 | `household_link` | `property_id`, `unit_id`, `pass_holder_id`, `owner_member_id`, `schedule jsonb` (weekdays, minutes), `valid daterange`, `state` ∈ (`pending`,`active`,`paused`,`ended`) | `EXCLUDE USING gist (tenant_id WITH =, pass_holder_id WITH =, unit_id WITH =, valid WITH &&) WHERE (state IN ('pending','active','paused'))` | T+P | Link end + 90 d | schedule is behavioural (C3) |
| VI-04 | `pass` | `property_id`, `kind_code`, `holder_id uuid NULL`, `unit_id uuid NULL`, `origin_context text NULL`, `origin_ref uuid NULL`, `origin_purpose text NULL`, `valid tstzrange NOT NULL`, `state` (catalogue §4.2), `issued_by_kind` ∈ (`household`,`staff`,`permit`,`partner_request`,`supervisor_request`), `token_kid text NULL`, `token_hash bytea NULL`, `code_hash bytea NULL`, `code_attempts smallint DEFAULT 0`, `code_locked_at timestamptz NULL`, `sensitive boolean NOT NULL DEFAULT false`, `revoked_reason_code text NULL`, `source_version bigint NULL` (permit version applied) | `UNIQUE (tenant_id, origin_context, origin_ref, kind_code) WHERE origin_ref IS NOT NULL` (idempotent permit passes, R2-F15); `CHECK ((origin_ref IS NULL) = (origin_context IS NULL))`; `code_attempts BETWEEN 0 AND 5`; `CHECK (state <> 'revoked' OR revoked_reason_code IS NOT NULL)`; sensitive passes keep the unit but the guard view hides the trade (application rule, T-V20) | T+P | Until expiry + 1 d for tokens; sensitive passes expiry + 30 d; others 90 d | token and code are hashes only (C4 secret) |
| VI-05 | `pass_request` | `property_id`, `requester_kind` ∈ (`vendor_supervisor`,`partner`), `vendor_id NULL`, `connection_id NULL`, `partner_request_id text NULL`, `holder_id NULL`, `holder_name_sealed bytea NULL`, `unit_id`, `window tstzrange`, `state` ∈ (`requested`,`approved`,`declined`,`expired`), `decided_by NULL` | `UNIQUE (tenant_id, connection_id, partner_request_id) WHERE connection_id IS NOT NULL` (replay → no new pass, T-V09); `CHECK ((requester_kind = 'partner') = (connection_id IS NOT NULL))` | T+P | 30 d after decision | name sealed under a request subject, shredded at 30 d |
| VI-06 | `gate_device` | `property_id`, `label`, `public_key bytea` (Ed25519, event signatures), `last_counter bigint DEFAULT 0`, `state` ∈ (`active`,`revoked`), `revoked_at` | `UNIQUE (tenant_id, property_id, label) WHERE state = 'active'` | T+P | revoked + 1 y | none (credential hash lives in identity ID-03) |
| VI-07 | `signing_key` | `property_id`, `kid text`, `public_key bytea`, `private_key_sealed bytea` (envelope), `valid tstzrange`, `state` | `UNIQUE (tenant_id, kid)`; one active key per property via exclusion on `valid` | T+P; private part never returned | rotated + 30 d | secret |
| VI-08 | `gate_event` | `PARTITION BY RANGE (received_at)` monthly. `property_id`, `pass_id NULL`, `holder_id NULL`, `direction` ∈ (`in`,`out`), `gate_code`, `device_id`, `guard_user_id`, `observed_at`, `received_at`, `client_event_id uuid`, `device_counter bigint`, `verification_code` ∈ (`online`,`offline_verified`,`offline_revoked_late`,`manual_override`), `signature bytea NULL`, `override_reason_code NULL` | Partitioned tables cannot hold a global unique on `client_event_id`, so dedup goes through **VI-09**; `CHECK (verification_code <> 'manual_override' OR override_reason_code IS NOT NULL)`; ps_app: INSERT, SELECT only | T+P | 90 d default (property setting up to 1 y); hard delete (not financial) | ids only |
| VI-09 | `gate_event_key` | `client_event_id uuid PRIMARY KEY`, `tenant_id`, `property_id`, `device_id`, `device_counter`, `received_at` | `UNIQUE (device_id, device_counter)` (counter gap/replay detection, T-V03); inserted first in the batch transaction, `ON CONFLICT DO NOTHING` ⇒ duplicate | T+P | max offline age + 30 d | none |
| VI-10 | `attendance_day` | `property_id`, `holder_id`, `vendor_id NULL`, `day date`, `first_in`, `last_out`, `minutes int` | `UNIQUE (tenant_id, property_id, holder_id, day)`; derived, rebuildable | T+P | as gate events | ids only |
| VI-11 | `delivery_preapproval` | `property_id`, `unit_id`, `platform_code`, `window tstzrange`, `uses_allowed smallint`, `uses smallint DEFAULT 0`, `created_by_member_id` | `uses <= uses_allowed` | T+P | 30 d | none |
| VI-12 | `parcel` | `property_id`, `unit_id`, `carrier_code`, `size_code`, `shelf_code`, `state` (catalogue §4.3), `handover_code_hash bytea NULL`, `code_attempts smallint DEFAULT 0`, `code_expires_at`, `locked_at NULL`, `received_at`, `collected_at NULL`, `collected_by_kind` ∈ (`member`,`proxy`) NULL, `proxy_holder_id NULL` | `code_attempts BETWEEN 0 AND 5`; `CHECK ((state = 'collected') = (collected_at IS NOT NULL))`; concurrent handover: `UPDATE … WHERE state = 'notified'` single winner (T-V07) | T+P | Collected/returned + 90 d | handover code hash only; sent via `SecretMessageCommand` |
| VI-13 | `parcel_event` | `parcel_id`, `kind` ∈ (`intake`,`notified`,`handover`,`return`,`dispose`,`lock`), `actor_user_id`, `device_id`, `occurred_at` | append-only, no UPDATE/DELETE grant (T-V08) | T+P | with parcel | ids |
| VI-14 | `restriction` | `holder_id`, `property_id NOT NULL` (never tenant-wide, never cross-property), `reason_code`, `narrative_sealed NULL`, `review_on date NOT NULL`, `state` ∈ (`active`,`appealed`,`lifted`), `second_approver_id NULL` | `CHECK (second_approver_id IS NULL OR second_approver_id <> created_by)` | T+P | Closed + 3 y; narrative shredded | narrative under reporter subject |

Partition management (S8): `visitors.ensure_partitions(int)` and `visitors.purge_gate_events(tenant uuid, before
timestamptz)` as `SECURITY DEFINER`, owned by `ps_migrator`, `GRANT EXECUTE … TO ps_system` (pattern
`0003_audit.sql:123-146`). The purge function deletes one tenant's rows older than that tenant's setting (ps_app holds no
DELETE grant); partitions older than the platform maximum (13 months) are dropped.

---

## 5. `integrations` (new schema; extends VX IN1)

| ID | Table | Columns | Constraints | RLS | Retention |
|---|---|---|---|---|---|
| IG-01 | `connection` | `property_id NULL`, `provider_code`, `kind` ∈ (`aggregator_pass`,`amr`,`ev_cpo`,`locker`,`accounting_export`,`outbound`), `secret_sealed bytea` (write-only), `previous_secret_sealed NULL` (rotation window), `status` ∈ (`pending`,`active`,`suspended`,`revoked`), `quota_per_min int` | `UNIQUE (tenant_id, provider_code, property_id) NULLS NOT DISTINCT WHERE status <> 'revoked'` | T (+P) | revoked + 1 y |
| IG-02 | `inbound_event` | `connection_id`, `partner_event_id text`, `received_at`, `signature_ok boolean`, `raw_sealed bytea` (30 d), `projection jsonb` (allowlist-checked: ids, codes, `*Qty`, `*Units`, timestamps), `body_hash bytea`, `state` ∈ (`accepted`,`rejected`,`applied`,`dead`) | `UNIQUE (tenant_id, connection_id, partner_event_id)`; `CHECK (state <> 'applied' OR signature_ok)` | T (+P) | raw 30 d; projection 1 y |
| IG-03 | `subscription` | `event_types text[]` (`ext.*` only), `target_url text`, `secret_sealed`, `state` | `CHECK (event_types <@ …)` is not expressible; the use case accepts only `ext.*` types and `https://` targets (SSRF guard) | T | — |
| IG-04 | `delivery`, `delivery_attempt`, `dead_letter` | as VX IN1 | `UNIQUE (subscription_id, event_id)` | T | 30 d / 90 d |
| IG-05 | `deep_link` | `category_code`, `label_key`, `url text` (https only), `tenant_id NULL` (platform rows for aggregators/ISPs), `property_id NULL`, `sponsored boolean DEFAULT false` (labelled), `emergency boolean` (free in every tier, V20) | `url ~ '^https://'`; `UNIQUE NULLS NOT DISTINCT (tenant_id, property_id, category_code, url)` | PLAT+T | — |

---

## 6. `receivables` (extensions; serial stream, one release at a time)

| ID | Delta | Replaces / touches (file:line) | Expand (N) | Migrate (N) | Contract (N+1) | Flag | Risk |
|---|---|---|---|---|---|---|---|
| **RV-03** | **Fail-closed `invoice_guard`**: after posting, compare `to_jsonb(NEW) - <settlement allowlist>` with `to_jsonb(OLD) - <same>`; allowlist = `status`, `amount_paid_minor`, `cancelled_at`, `cancelled_on`, `cancel_reason`, `pdf_key`, `updated_at`, `updated_by`, `version` (+ the columns the current guard deliberately leaves mutable — enumerate from `0095`) | Live definition `0095_receivables_booking_invoice.sql:26-…` (R2 cites `0031:96-137`, superseded) | `CREATE OR REPLACE FUNCTION` + schema test "every invoice column is frozen or allowlisted" | — | — | none (step G) | Medium: must not freeze a column current code updates after posting; the test enumerates them first |
| **RV-12** | **G6 schema test** (no DDL): pins `payment.purpose ∈ {invoices, booking}` (`0066:11`), `collecting_entity.relationship_code` set (RV-02, no vendor value), `number_series.series` set (`0051:101-102` + VX additions); any widening needs an ADR reference in the migration header | — | test | — | — | none (step G) | Low |
| RV-01 | **Vendor party**: `billable_account.vendor_id uuid NULL`; CHECK `num_nonnulls(unit_id, member_id, vendor_id) = 1`; partial unique `(tenant_id, property_id, vendor_id[, route_id]) WHERE vendor_id IS NOT NULL` | `0030:26` (`(unit_id IS NULL) <> (member_id IS NULL)`); indexes `0030:30-33` stay | Column; new CHECK `NOT VALID` → `VALIDATE`; index `CONCURRENTLY` (separate file: `CREATE INDEX CONCURRENTLY` cannot run in a transaction) | — (no backfill; all rows satisfy) | Drop `0030:26` CHECK in N+1 (the new CHECK is strictly wider only for vendor rows; keeping both in N means vendor rows are impossible in N — that is the point) | `bil.vendor_party` enabled only after N+1 applied and every pod runs N+1 (N-1 code assumes unit XOR member, `AccountStanding` party kinds) | Medium: every account read handles a third party kind; `AccountStandingQuery` gains `{kind:'vendor'}` |
| RV-02 | `collecting_entity.relationship_code text NULL CHECK (relationship_code IN ('owner_association','developer_agency','institution','affiliate_counsel_approved'))` — **no vendor value, ever** | `0029:20-46` | Column + CHECK | Admin task per tenant classifies existing entities (no silent default) | `SET NOT NULL` via `CHECK (relationship_code IS NOT NULL) NOT VALID` → `VALIDATE` → `SET NOT NULL` (N+1 or later) | — | Low; G6 pins the set |
| RV-04 | Invoice origin keys: `origin_context text NULL`, `origin_ref uuid NULL`, `origin_purpose text NULL` (`fee`,`deposit`,`recharge`,`violation`,`levy`); `CHECK (num_nulls(origin_context, origin_ref, origin_purpose) IN (0,3))`; `UNIQUE (tenant_id, property_id, origin_context, origin_ref, origin_purpose) WHERE origin_ref IS NOT NULL AND status <> 'cancelled'` (R2-F15). Recipient snapshot for vendor recipients = VX V4 (`recipient_*_sealed`, `recipient_gstin`, `place_of_supply_state`, `document_kind`) | `0031:9-83`; RV-03 guard must list them as frozen | Columns + CHECK `NOT VALID` → `VALIDATE`; index `CONCURRENTLY`; **same release as RV-03, after it** | — | — | none | Low |
| RV-05 | Line shape: `invoice_line.quantity_milli bigint NULL`, `uom_code text NULL`, `unit_rate_milli_paise bigint NULL`, `reading_open_id uuid NULL`, `reading_close_id uuid NULL`; CHECK `num_nulls(quantity_milli, uom_code, unit_rate_milli_paise) IN (0,3)`; CHECK `quantity_milli IS NULL OR amount_minor = div(quantity_milli::numeric * unit_rate_milli_paise + 500000, 1000000)` (half-up per line, no overflow) | `0031:151-178` (`invoice_line_shape` `:172`, `invoice_line_tax_split` `:176`, replaced by VX V4) | Columns; new shape CHECK `NOT VALID` → `VALIDATE` | — | Drop old `invoice_line_shape` (`0031:172`) in N+1 | `metering` | Medium: append-only table, CHECK validation scans it (lock: SHARE UPDATE EXCLUSIVE for VALIDATE) |
| RV-06 | **VX-10a deposit liability**: `charge_head.nature text NOT NULL DEFAULT 'income' CHECK (nature IN ('income','deposit'))`; `billable_account.deposit_balance_minor bigint NOT NULL DEFAULT 0 CHECK (>= 0)`; `ledger_entry.deposit_delta bigint NOT NULL DEFAULT 0`, `deposit_after bigint NULL`; ledger types `security_deposit_held`, `security_deposit_released`; advance origin `security_deposit_release` (names chosen not to collide with BKG-12 `deposit_released` / `deposit_release`, `0109:9-11`, `0111:7-10`) | `0033:11` (charge_head), `0030:10-28`, `0030:60` (CHECK `balance_delta <> 0 OR advance_delta <> 0` → add `OR deposit_delta <> 0`), `ledger_entry_entry_type_check` (`0111:7-10`), `advance_credit_origin_check` (`0109:9-11`) | Columns (defaults; no rewrite on PG16); **CHECK widenings as `ADD CONSTRAINT <new_name> … NOT VALID` → `VALIDATE` → `DROP` old** (R2-F14, not the DROP-then-ADD used in `0111`) | — | — | `permits` (deposit step) | High: BR-MNY-04 grows a third cache; reconciliation extended (§9) |
| RV-07 | Credit notes + TDS settlement = VX V6 (credit-note part) + V7. Vendor-specific additions only: TDS receivable allowed on vendor-party accounts; `tds_settlement.certificate_state` (`awaited`,`received`,`mismatch`) | VX V6/V7 rows | as VX | — | — | `vendor_income` | Medium (BR-MNY-04 wording amendment) |
| RV-08 | **Meters**: `meter`, `meter_reading`, `reading_import_batch`, `tariff`, `tariff_slab` (§6.1); `fee_plan_line.kind += 'metered'`, `fee_plan_line.tariff_id uuid NULL` | `0033:65` (kind CHECK), `0033:76-80` (shape) | Create tables; widen kind CHECK and add new shape CHECK `NOT VALID` → `VALIDATE` | — | Drop old shape CHECK in N+1 | `metering` (enable only after VX V3 contract) | High: needs VX-07 schedule re-key first |
| RV-09 | Turnover declaration immutability (on VX V9 `turnover_declaration`): `declaration_version int`, `supersedes_id`, `approved_by`, `evidence_key uuid`; trigger: a declaration referenced by a run snapshot is frozen (T-V28 → 409 `INVALID_STATE`) | VX V9 | Columns + trigger | — | — | `vendor_income` | Medium |
| RV-10 | No DDL: events `receivables.invoice.settled.v1`, `.reopened.v1`, `receivables.deposit.held.v1`, `.released.v1`, `receivables.reading-import.completed.v1`; `receivables.invoice.posted.v1` gains additive `originContext`, `originRef`, `originPurpose` | `packages/application/receivables/src/events.ts:18,41-56` | code | — | — | — | Low; see context-map X2 on `settlement-changed` |
| RV-11 | `public.ts` split into `public.ts` (queries) and `public-commands.ts` (G2) | `packages/application/receivables/src/public.ts:3-41` | code + dependency-cruiser | — | — | step G | Low |

### 6.1 Meter tables (RV-08)

| Table | Columns (beyond CC, all T+P) | Constraints | Retention / PII |
|---|---|---|---|
| `meter` | `target_kind` ∈ (`unit`,`account`), `unit_id NULL`, `account_id NULL`, `utility_code` ∈ (`electricity_grid`,`electricity_dg`,`water`,`gas`,`ev`), `register_uom_code` (`wh`, `litre`, `scm_milli`…), `multiplier_milli bigint DEFAULT 1000`, `digits smallint`, `serial_display text`, `accuracy_class text NULL`, `calibration_due date NULL`, `installed_on date`, `removed_on date NULL`, `state` | `CHECK ((target_kind = 'unit') = (unit_id IS NOT NULL) AND (target_kind = 'account') = (account_id IS NOT NULL))`; `EXCLUDE USING gist (tenant_id WITH =, unit_id WITH =, utility_code WITH =, daterange(installed_on, removed_on, '[)') WITH &&) WHERE (unit_id IS NOT NULL AND deleted_at IS NULL)` | serial + history are consumption data about a household (C3) |
| `reading_import_batch` | `source_code` ∈ (`manual`,`csv`,`amr`,`vendor_api`), `content_hash bytea`, `row_count int`, `state` ∈ (`received`,`validated`,`accepted`,`rejected`), `maker_user_id`, `checker_user_id NULL` | `UNIQUE (tenant_id, property_id, content_hash)` (T-V29); `CHECK (checker_user_id IS NULL OR checker_user_id <> maker_user_id)` | 8 y (feeds invoices) |
| `meter_reading` | `meter_id`, `read_on date` (property tz), `value_units bigint` (integer register units), `batch_id NULL`, `status` ∈ (`accepted`,`flagged`,`rejected`), `supersedes_id uuid NULL`, `reason_code NULL`, `deleted_at CHECK (deleted_at IS NULL)` | **append-only** (UPDATE/DELETE trigger, `0031:182-185` pattern); `UNIQUE (meter_id, read_on) WHERE supersedes_id IS NULL`; `UNIQUE (supersedes_id) WHERE supersedes_id IS NOT NULL`; `CHECK (supersedes_id IS NULL OR reason_code IS NOT NULL)`; `value_units >= 0` | Period quantities: as invoice lines (8 y); interval reads (AMR): 13 months then aggregated |
| `tariff` | `utility_code`, `code`, `effective daterange`, `fixed_charge_minor bigint DEFAULT 0`, `minimum_charge_minor bigint DEFAULT 0`, `rounding_point text NOT NULL DEFAULT 'per_line' CHECK (= 'per_line')`, `tax_treatment text` (VX V4 values incl. `pure_agent_reimbursement`), `charge_head_id uuid`, `missing_reading_policy` ∈ (`hold_line`,`estimate_avg`,`minimum`) | `EXCLUDE USING gist (tenant_id WITH =, property_id WITH =, code WITH =, effective WITH &&) WHERE (deleted_at IS NULL)` | C2 |
| `tariff_slab` | `tariff_id`, `from_units bigint`, `to_units bigint NULL`, `rate_milli_paise bigint` | `rate_milli_paise > 0`; `EXCLUDE USING gist (tariff_id WITH =, int8range(from_units, to_units, '[)') WITH &&)` | C2 |

Readings never take posting locks. The run snapshots accepted readings (ids and values) at preview; `snapshot_hash`
covers them; a reading accepted after preview makes the preview `PREVIEW_STALE`; a reading after posting is an
adjustment line in the next run (BR-MNY-03).

### 6.2 Lock order (unchanged, ADR-0015)

`property_billing` posting gate (`FOR SHARE`) → `billable_account` rows (ascending id, **whatever the party kind**:
unit, member or vendor) → invoices (ascending id) → `number_series` **last**.

| Operation | Lock sequence | Series rows |
|---|---|---|
| Permit fee / deposit invoice post (event-drafted) | gate → account → invoice → `invoice` series | 1 |
| Deposit invoice settled → `security_deposit_held` | gate → account → invoice (allocation) → `receipt` series | 1 (receipt) |
| Deposit release | gate → account → advance lot insert | 0 |
| Credit note | gate → account → invoice → `credit_note` series | 1 |
| TDS settlement | gate → account → invoice | 0 |
| Vendor licence run (many vendor accounts) | gate → accounts ascending → invoices → series, **batched per entity** | 1 per transaction |

**New rule:** a transaction takes **at most one** `number_series` row, except the existing bounce-charge savepoint case.
Reading imports and turnover declarations take no Receivables posting locks.

---

## 7. `bookings` (extensions)

| ID | Delta | Replaces (file:line) | Expand (N) | Migrate | Contract (N+1) | Flag |
|---|---|---|---|---|---|---|
| BK-01 | Booker kinds incl. vendors: on top of VX B3 (`booker_kind`), add values `vendor`, `non_member`; `booker_vendor_id uuid NULL`; CHECK `(booker_kind = 'vendor') = (booker_vendor_id IS NOT NULL)` | `0022:134` (`member_id NOT NULL`) via VX B3 | Columns + CHECK `NOT VALID` → `VALIDATE` | — | `DROP NOT NULL` on `member_id` (VX B3 contract) | `bkg.vendor_bookers` after N+1 |
| BK-02 | `approval_source text NOT NULL DEFAULT 'staff' CHECK (approval_source IN ('staff','permit'))`; CHECK `approval_source <> 'permit' OR origin_ref IS NOT NULL` | `0022:128-181` | Column (default; no rewrite) + CHECK `NOT VALID` → `VALIDATE` | — | — | `permits` |
| BK-03 | Origin keys `origin_context`, `origin_ref`, `origin_purpose`; `UNIQUE (tenant_id, origin_context, origin_ref, origin_purpose) WHERE origin_ref IS NOT NULL AND status NOT IN ('cancelled','rejected','expired')` | — | Columns; index `CONCURRENTLY` | — | — | `permits` |
| BK-04 | `amenity_vendor_cap` (`amenity_id`, `weekday_mask smallint`, `window int4range` minutes, `max_concurrent smallint`, `max_per_week smallint`) — prime-time caps as data | — | Create | — | — | `bkg.vendor_bookers` |
| BK-05 | `amenity_vendor_panel` (`amenity_id`, `vendor_id`, `valid daterange`, `levy_charge_head_id uuid NULL`); exclusion one live panel row per (amenity, vendor, valid) | — | Create | — | — | `vendors` |

The booking exclusion constraint (`0026:7-9`) is **unchanged**; permit-linked bookings start `pending_approval`, which it
already covers.

---

## 8. `identity` and `communications` (extensions)

| ID | Delta | Replaces (file:line) | Expand (N) | Contract (N+1) | Flag |
|---|---|---|---|---|---|
| ID-01 | External roles `VENDOR_ADMIN`, `VENDOR_SUPERVISOR` (rows if VX I1 landed, else CHECK widening); `role_assignment.subject_org_id uuid NULL`, `expires_at timestamptz NULL`; CHECK `(role IN ('VENDOR_ADMIN','VENDOR_SUPERVISOR')) = (subject_org_id IS NOT NULL)`; CHECK `role NOT IN (…external…) OR (expires_at IS NOT NULL AND property_id IS NOT NULL)`; new active-unique index including `subject_org_id` | `0005:104` (role CHECK), `0005:111` (TENANT_ADMIN shape stays), `0005:113-114` (`role_assignment_active_uq`) | Columns; new role CHECK `NOT VALID` → `VALIDATE` → drop old in the same file (wider; N-1 never writes new values); new unique `CONCURRENTLY` | Drop old `role_assignment_active_uq` | `iam.external_roles` after every pod runs N; `ExternalRoles` excluded from `StaffRoles` (`roles.ts:17-23`) and `countActiveStaff` |
| ID-02 | `"user".suspended_at timestamptz NULL`, `suspended_reason_code text NULL` (global table, platform write via ADR-0012 scope) | `0005` user | Columns | — | — |
| ID-03 | `gate_device_credential` (tenant + property): `device_id uuid` (visitors ref), `secret_hash bytea`, `state`, `last_seen_at`; `shift_pin` (`user_id`, `property_id`, `pin_hash bytea`, `attempts smallint`, `locked_at`) for per-guard accountability (T-V05) | — | Create | — | `gate` |
| ID-04 | MFA for users with grants in 2+ tenants: = VX I2 (prerequisite) | VX I2 | — | — | — |
| CM-01 | Notification category `promotional` with consent purpose `promotional_marketing` (VX S4 consent ledger); messages of this category require a consent row at fan-out and dispatch | notification types as data (`0120_tenancy_notification_types.sql`) | Seed rows | — | — |
| CM-02 | Recipient kind `organisation` (vendor id) for property→vendor notices (document expiry, permit notes): `message.recipient_kind` and preference `recipient_kind` CHECK widen to `('member','user','organisation')` | `0122:43`, `0122:99`, `0118:31`, `0118:58` (and the scope CHECKs `0118:45,70`) | New CHECK `NOT VALID` → `VALIDATE` → drop old | — | `vendors` |
| CM-03 | `interest_list` (`property_id`, `code`, `label_key`) and `interest_subscription` (`member_id`, `list_id`, `consent_record_id`) for opt-in vendor-activity audiences | — | Create | — | `vendors` |

---

## 9. BR-MNY-04 reconciliation additions

The nightly job (S12) recomputes from `ledger_entry` and compares, per account:

| Cache | Ledger recomputation | Added by |
|---|---|---|
| `balance_minor` | Σ `balance_delta` | existing |
| `advance_balance_minor` | Σ `advance_delta` (lots incl. `security_deposit_release`) | existing (+ RV-06 origin) |
| **`deposit_balance_minor`** | Σ `deposit_delta` | RV-06 |
| Reservations (`refund_reserved`, booking credit reserved) | open reservations | VX V6 / existing |

Plus: (a) every `security_deposit_released` row names a `security_deposit_release` lot of equal amount on the same
account (trigger, `0109` pattern); (b) every posted invoice with `origin_purpose = 'deposit'` that is `paid` has exactly
one `security_deposit_held` entry; (c) every `tds_settlement` has a ledger row `tds_settled`; (d) series gap check covers
the `credit_note` series kind; (e) vendor-party accounts are included (no party-kind filter). Mismatch alerts, never
auto-corrects (R-01).

---

## 10. Migration sequencing

One schema per file. Release letters continue the VX sequence (VX A–G); **S**-releases are this study's and are
interleaved by the merged roadmap (V19). Receivables files are serial (one Receivables release at a time).

| Order | Release | File (placeholder) | Schema | Delta | Step | Depends on |
|---|---|---|---|---|---|---|
| 1 | S0 (step G) | `NNNN_receivables_invoice_guard_fail_closed.sql` | receivables | RV-03 | replace function | — |
| 2 | S0 | (test only) G6 catalogue test, `public-commands.ts` split | — | RV-12, RV-11 | — | — |
| 3 | S1 (permit v0) | `NNNN_estate_ops_schema.sql` | estate_ops | EO-01..05, EO-08, outbox/inbox/idempotency | create | S0 |
| 4 | S1 | `NNNN_bookings_permit_origin.sql` | bookings | BK-02, BK-03 (columns, CHECK NOT VALID) | expand | — |
| 5 | S1 | `NNNN_bookings_permit_origin_validate.sql` + `NNNN_bookings_origin_unique_concurrently.sql` | bookings | BK-02/03 | validate / index | 4 |
| 6 | S1 | `NNNN_receivables_invoice_origin.sql` (+ `…_concurrently.sql`) | receivables | RV-04 (origin part) | expand | 1 |
| 7 | S2 | `NNNN_receivables_deposit_liability.sql` | receivables | RV-06 (VX-10a) | expand (NOT VALID → VALIDATE) | 6 |
| 8 | S2 | `NNNN_estate_ops_inspections.sql` | estate_ops | EO-06, EO-07 | create | 3 |
| 9 | S3 (register) | `NNNN_vendors_schema.sql` | vendors | VN-01..VN-08 | create + platform seeds | S0 |
| 10 | S3 | `NNNN_communications_organisation_recipient.sql` | communications | CM-02 | expand | 9 |
| 11 | S3 | `NNNN_estate_ops_register.sql` | estate_ops | EO-10, EO-11 | create | 3 |
| 12 | S4 (gate) | `NNNN_visitors_schema.sql` | visitors | VI-01..VI-07, VI-10, VI-11, VI-14 | create | V9/V12 rulings |
| 13 | S4 | `NNNN_visitors_gate_events.sql` | visitors | VI-08, VI-09, partition functions | create | 12 |
| 14 | S4 | `NNNN_identity_gate_device.sql` | identity | ID-03 | create | 12 |
| 15 | S4 | `NNNN_visitors_mailroom.sql` | visitors | VI-12, VI-13 | create | 12 |
| 16 | S5 (vendor portal) | `NNNN_identity_external_roles.sql` (+ `…_concurrently.sql`) | identity | ID-01, ID-02 | expand | VX I1/I2 |
| 17 | S5+1 | `NNNN_identity_external_roles_contract.sql` | identity | ID-01 | contract | 16 |
| 18 | S6 (vendor income) | `NNNN_receivables_vendor_party.sql` (+ `…_concurrently.sql`) | receivables | RV-01 | expand | VX V1/V2, V4 subset |
| 19 | S6 | `NNNN_receivables_entity_relationship.sql` | receivables | RV-02 | expand | — (can ship with S0) |
| 20 | S6 | `NNNN_receivables_turnover_immutability.sql` | receivables | RV-09 | expand | VX V9 |
| 21 | S6+1 | `NNNN_receivables_vendor_party_contract.sql` | receivables | RV-01 | contract (drop `0030:26`) | 18 |
| 22 | S7 (club pack) | `NNNN_bookings_vendor_bookers.sql`, `NNNN_bookings_vendor_caps_panels.sql` | bookings | BK-01, BK-04, BK-05 | expand | VX B3 |
| 23 | S7+1 | `NNNN_bookings_vendor_bookers_contract.sql` | bookings | BK-01 | contract | 22 |
| 24 | S7 | `NNNN_communications_interest_lists.sql`, `NNNN_communications_promotional_category.sql` | communications | CM-03, CM-01 | create / seed | VX S4 |
| 25 | S8 (metering) | `NNNN_receivables_meters_tariffs.sql` | receivables | RV-08 tables | create | **VX V3 contract applied** |
| 26 | S8 | `NNNN_receivables_line_quantity_shape.sql`, `NNNN_receivables_metered_plan_line.sql` | receivables | RV-05, RV-08 plan line | expand | VX V4 |
| 27 | S8+1 | `NNNN_receivables_line_shape_contract.sql`, `NNNN_receivables_plan_line_shape_contract.sql` | receivables | RV-05, RV-08 | contract | 26 |
| 28 | S9 (procurement) | `NNNN_vendors_procurement.sql` | vendors | VN-11..VN-23 | create | 9; V19 / D5 |
| 29 | S9 | `NNNN_estate_ops_work_orders.sql` | estate_ops | EO-09 | create | 3 |
| 30 | S10 | `NNNN_integrations.sql` (VX IN1 + IG-01..IG-05) | integrations | IG-* | create | — |
| 31 | later | `NNNN_vendors_feedback.sql` | vendors | VN-10 | create | V8 |

Every file: `pnpm db:check` green; migration tests on data written at the previous head (I7 M22 `startDbAt` pattern);
new schema joins the OQ-344 isolation suite automatically.

---

## 11. What MUST NOT exist (enforced by G6/G7 tests and review)

1. **No `payment` row for a vendor's supply.** `payment.purpose` stays `{invoices, booking}` (`0066:11`); no
   `vendor_id` on `payment`, `payment_allocation`, `receipt` or `gateway_credential`.
2. **A vendor is never a collecting entity.** No `collecting_entity.vendor_id`; `relationship_code` has no vendor value
   (RV-02); FEL-G13 / Track E mess shape M2 is L7, not built.
3. **No gateway, payout, commission, settlement or wallet columns outside `receivables`** (G7 regex
   `gateway_|order_id|payout|commission|settlement|wallet` over `information_schema.columns` for every non-receivables
   schema). Amounts outside receivables are `recorded_*_minor` only.
4. **No `number_series` outside receivables**, and no new series kind for vendor bills, POs, permits or passes.
5. **No vendor ledger, accounts payable ledger or bank payout table** anywhere (P2, V6).
6. **No `vendor_worker` table** in `vendors`; the worker person record exists only as `visitors.pass_holder`.
7. **No Aadhaar number, Aadhaar copy by default, biometric template or face-match column** anywhere.
8. **No account-standing column or predicate** in `visitors` (no gate rule on dues, T-V19).
9. **No health reason, diagnosis or visit purpose text** on passes; no child name on any pass.
10. **No cross-tenant worker or vendor profile table** (no global vendor, no shared blacklist); the only cross-tenant
    copy is the flagged, ADR'd S10 path.
11. **No order, cart, checkout, price-list-for-residents or subscription table** for third-party supplies (P1).
12. **No sequential number as a key**: vendor bill numbers, PO refs, permit display refs, parcel shelf codes are
    display fields; storage keys are UUIDs.
13. **No FK across schemas**, no cross-schema view or join; reporting reads `rpt_*` views only.
14. **No DELETE grant** on `vendor_bill`, `meter_reading`, `parcel_event`, `violation`, `approval_vote`, `gate_event`
    (partition drop / SECURITY DEFINER purge only).
