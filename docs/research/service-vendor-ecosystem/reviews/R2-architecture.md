# Review R2 — Architecture

2026-12-13, non-binding. Research review of the service-vendor ecosystem study (`docs/research/service-vendor-ecosystem/`) on branch `i7-communications`. BRD §7, the ADRs and `docs/OPEN_QUESTIONS.md` take precedence over anything here. Evidence paths are relative to the repo root `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system`.

> **Correction notice (2026-12-13).** Some recommendations here were checked against the code later and
> corrected. Where this file and the [corrections table](../artifacts/README.md#corrections-found-while-writing-the-artifacts) disagree, the corrections table wins:
>
> - **C1 (R2-F08):** the live `invoice_guard` is in `0095_receivables_booking_invoice.sql`, not `0031`, and it is already fail-closed for cancelled invoices. Extend that pattern to posted invoices, and keep `pdf_key` (and `cancelled_on`) on the allowlist, or invoice PDFs can no longer be attached.
> - **C2 (§4, §6):** do not add `receivables.invoice.settled.v1` / `receivables.invoice.reopened.v1`. `receivables.invoice.settlement-changed.v1` already exists; consume it (extended or as `.v2`, SV-04).
> - **C3 (G1):** scope G1 to the Receivables application and infrastructure packages; permits must still import the Receivables **event contracts** in `packages/contracts`.
> - **C4 (G2, G3):** `.dependency-cruiser.cjs` does not scan `apps/**`, and two worker files import the receivables package root. Widen the scan first, or G2 and G3 catch nothing.
> - **C5 (R2-F11):** the underscore names were in VX-12, VX-14, VX-15 and the earlier context map, not VX-16/17. They have now been fixed in place.
> - **C6 (§5.4 VX-10a):** use distinct `security_deposit_*` ledger names; `deposit_held` / `deposit_released` clash with booking deposits (`0109`, `0111`).
> - **C9 (R2-F20):** whether mailroom depends on `visitors`/`gate` is open for the owner.
> - **C10 (R2-F12, §7):** random hashed pass tokens by default; signed offline tokens only if V9 allows offline (SV-05).

## 1. Summary verdict

**The posture is sound, but the architecture needs rework before it can turn into ADR drafts.**

What is right:
- "Directory and facilitation, never merchant of record."
- Tenant-scoped vendors with an approval row per property.
- Workers who never sign in get a pass record only.
- No payables and no payouts.

These are correct and fit RLS, ADR-0012 and non-negotiables 3, 6, 7 and 9.

Five things need rework:

1. **The REG-G18 guard cannot be enforced as written.**
   - Ports from one context to another are bound in the composition roots, and dependency-cruiser does not restrict those files.
   - Receivables' `public.ts` exports read-only queries next to commands that create gateway orders.
   - A second money leak, a caterer registered as a collecting entity, passes the guard because it goes "through Receivables" (R2-F01, R2-F02).
2. **The proposal over-splits.** Seven new contexts on top of eight is too much for a small team. **Recommendation: four new contexts now (`vendors` including procurement, `estate-ops` including compliance and permits, `visitors`, `integrations`) and `leasing` later** (R2-F03).
3. **Two tracks claim the worker's person record.** Pick one owner, `visitors` (R2-F04).
4. **The Receivables extensions collide with constraints that already exist:**
   - the overlap exclusion on recurring invoices;
   - the one-live-run-per-period index;
   - the invoice guard, which lists frozen columns one by one;
   - the party CHECK on billable accounts.

   They are feasible, but only as staged expand/contract work behind flags, and the VX-05/06/07/11 foundation comes first (R2-F07 to R2-F09, R2-F14).
5. **"Permits first" is not cheap.** Permits need a long-lived deposit, which sits at the end of the serial Receivables chain, and they need a choreography across four contexts that does not exist yet. **Carve out a smaller deposit slice and run the permit as a process manager** (R2-F10, R2-F13).

The ladder (L0–L8), the rejected flows and the payables boundary need no change.

## 2. Findings

| ID | Sev | Area | Finding | Evidence | Recommendation |
|---|---|---|---|---|---|
| R2-F01 | **Critical** | Guard (REG-G18) | **dependency-cruiser cannot see the risky imports today.** <br>• Application packages never import `application-receivables`. They define their own ports, and `apps/*/src/composition/build.ts` binds them. dependency-cruiser does not restrict composition files. <br>• Receivables' `public.ts` exports read queries (`AccountStandingQuery`, `AdvanceCreditQuery`) next to money commands (`BookingCheckout` creates gateway orders; also `BookingStaffPayments`, `BookingSettlement`). <br>• A permit flow that needs only `AccountStanding` therefore gets checkout as well, and the rule `application-cross-context-only-via-public` allows it. | `.dependency-cruiser.cjs:111-123`; `packages/application/receivables/src/public.ts:15-39`; `apps/api/src/composition/build.ts:107-112, 579-588`; precedent `packages/application/bookings/src/receivables-boundary.test.ts:49-80` | **Split the published surface:**<br>• `public.ts`: read-only queries.<br>• `public-commands.ts`: money commands, with an allowlist of importers.<br>• One composition file per context.<br>• Concrete rules G1–G8 in §6. |
| R2-F02 | **Critical** | Money posture | **FEL-G13 / SVC-07 "caterer as a second collecting entity" breaks §3.** <br>• A concessionaire's meal money would flow through a Receivables gateway order on the vendor's credential. That is consumer→vendor money, which posture §3 rejects (L7/L8). <br>• REG-G18's exception ("the payer-model path for the property's own income") lets it through, because it never leaves Receivables. <br>• VX-06 routes were designed for the property's own legal entities (trust, pharmacy company), not for third-party vendors. | `0046_receivables_gateway_credential.sql:42-43`; `0029_receivables_foundation.sql:20-46`; matrix FEL-G13; VX-06 Context | **Add `collecting_entity.relationship_code`**, values `owner_association`, `developer_agency`, `institution`, `affiliate_counsel_approved`. A vendor is never a collecting entity. <br>• Move FEL-G13 to L7 (counsel-gated). <br>• Add a schema test that pins the allowed codes. |
| R2-F03 | Major | Context count | **Over-split.** The study proposes `vendors`, `procurement`, `visitors`, `maintenance`, `compliance`, `leasing` and `integrations`, which makes 15 contexts. <br>• Each one costs a schema, RLS FORCE, outbox/inbox/idempotency, a module code, a `public.ts`, composition wiring and an isolation surface. <br>• VX-15 already estimated three contexts at about 10–12 TI. <br>• Procurement has no transactional need separate from vendors. Its aggregates are all keyed by vendor. <br>• The compliance register's subjects are mostly assets (lift, DG, STP) that `maintenance` owns. | `docs/research/vertical-expansion/artifacts/adr-drafts/VX-15-estate-operations-context-map.md:39-44, 73-76`; 01 §11 | **Merge:**<br>• procurement becomes a module of `vendors`, with its own flag and its own aggregates;<br>• `compliance` and `maintenance` become **`estate-ops`** (permits, tickets, work orders, PPM, assets, statutory register).<br><br>**Defer:** `leasing`. A fee-plan assignment to a vendor account covers L5 v1.<br><br>**Result:** 12 contexts now, 13 when leasing arrives. |
| R2-F04 | Major | Ownership | **Two owners claim the worker person record.**<br>• Track A puts `vendors.vendor_worker`, with verification status, in `vendors`.<br>• Track B and SVC-03 put the pass-holder registry in `visitors`.<br>• The result would be two copies of worker PII, two crypto-shredding subjects and two retention clocks (DPDP).<br>• Household-hired help has no vendor organisation at all. | `tracks/A-platform-baseline.md:212-219`; matrix DLS-G01 | **`visitors` owns the person** (`pass_holder`: photo reference, trade code, verification status, date and issuer only). <br>• `vendors` owns the organisation. A pass holder carries an optional `vendor_id` UUID. <br>• Supervisors who sign in are `identity.user` records with vendor-scoped grants. |
| R2-F05 | Major | Authorisation | **No organisation scope on grants.**<br>• VX-17 adds `structure_node_id` and `expires_at` but no vendor scope.<br>• A `VENDOR_ADMIN` grant at property P would read every vendor's workers, passes and work orders in P. RLS stops at tenant and property and cannot help. | `0005_identity.sql:100-115`; VX-17 decision 2 | **Add `role_assignment.subject_org_id`** (a vendor UUID, no FK) and an `own_vendor` qualifier in the permission matrix. <br>• Test: vendor A reading vendor B in the same property gets 404, with an audited denial. |
| R2-F06 | Major | Identity | **Vendor roles must not count as staff.**<br>• `StaffRoles` drives staff audiences and plan limits (`countActiveStaff`).<br>• A vendor role added to it would receive staff notices and use up staff seats. | `packages/domain/shared-kernel/src/access/roles.ts:17-26` | **Add a separate `ExternalRoles` class.** <br>• Staff audiences, plan-limit counts and `/me` consumer flows exclude it. <br>• Add a role × audience table test. |
| R2-F07 | Major | Receivables payer | **Two payer options in the earlier study are both wrong for vendors.**<br>• VX-05 W2 makes organisation payers residency members of kind `organisation`. Track A shows that pollutes audiences and limits.<br>• Billing the kiosk *unit* account with the vendor as `account_payer` leaves an outgoing licensee's dues with the next one. | `0030_receivables_ledger.sql:26, 30-33`; VX-05 decision 3 and 5 | **Add a party kind `vendor`.** <br>• New column `billable_account.vendor_id`. <br>• `CHECK (num_nonnulls(unit_id, member_id, vendor_id) = 1)` replaces `0030:26`. <br>• Partial unique on (tenant, property, vendor_id[, route]). <br>• `AccountStanding` accepts vendor parties. <br>• Staging is in §5.4. |
| R2-F08 | Major | Ledger integrity | **`invoice_guard` freezes a listed set of columns.** Any new substance column is **mutable after posting** unless the guard is edited in the same migration: recipient GSTIN or name snapshot, place of supply, `document_kind`, payer snapshot, origin reference. This weakens BR-MNY-03 without anyone noticing. | `0031_receivables_invoices.sql:96-137` | **Rewrite the guard to fail closed.** Compare `to_jsonb(NEW)` minus an allowlist of settlement columns (`status`, `amount_paid_minor`, `cancelled_at`, `cancel_reason`, `updated_*`, `version`). <br>• Add a schema test that every invoice column is either frozen or on the allowlist. <br>• Do this **before** VX-05 and VX-11 columns land. <br>**⚠ Superseded in part: C1** |
| R2-F09 | Major | Metering | **Metered lines cannot be a separate invoice per period today.**<br>• The `invoice_recurring_no_overlap` exclusion and `invoice_recurring_once` index (per account and period) block a second recurring invoice.<br>• `invoice_run_one_live_recurring` allows one run per property and period.<br>• Track C's "one invoice per account per period" means one missing meter reading holds back the maintenance invoice. | `0031_receivables_invoices.sql:87-92`; `0034_receivables_runs.sql:56-57`; Track C §4.3 | **Land the VX-07 schedule dimension first**, giving utility runs their own schedule. <br>• Readings go into the run snapshot, so `snapshot_hash` covers reading ids and values. A late reading means `PREVIEW_STALE`. <br>• The import cut-off is "batch ≤ run preview". <br>• If the owner wants one combined invoice, the missing-reading policy (hold line / estimate / minimum) must be per line, never per invoice. |
| R2-F10 | Major | Permit saga | **The permit flow across `estate-ops` → bookings, receivables and visitors is under-specified:**<br>• the lift slot can be lost between request and approval;<br>• no `invoice.settled` event exists, so the permit cannot tell when the deposit is paid;<br>• a cheque bounce sends a paid invoice back to `posted` after the permit is active;<br>• out-of-order `activated`/`suspended` events reach `visitors`;<br>• the v1/v2 dual-publish window makes the inbox (keyed on event id) apply twice.<br><br>ADR-0006 rejected an orchestrator because there was "one cross-context flow"; that premise no longer holds. | ADR-0006:43-61, 79; ADR-0011 (`paid → posted` on bounce); `0031` (no origin reference) | **Make the permit aggregate a process manager**, orchestrated inside `estate-ops`. §4 has the full design. |
| R2-F11 | Major | Contracts | **Event names in the study and VX drafts use underscores**, which `EVENT_TYPE_RE` rejects: `maintenance.ticket.recharge_requested.v1`, `identity.role_assignment.granted.v1`, `receivables.credit_note.posted.v1`, `property_registry.unit…`, `work_order`. The codebase uses kebab-case: `bookings.booking.payment-unplaced.v1`, `receivables.booking-refund.credited.v1`. | `packages/contracts/src/events/envelope.ts:8` | **Use kebab-case segments throughout** (catalogue in §6). <br>• Correct VX-15, VX-16 and VX-17 and the context map. <br>**⚠ Superseded in part: C5** |
| R2-F12 | Major | Gate device | **Guard-device offline needs conflict with the MVP connectivity assumption.**<br>• Validating a pass offline needs either a cached pass list, which puts PII on a shared device, or a token that can be checked offline.<br>• Interoperating with MyGate or ADDA (V12) needs names and photos outbound, which contradicts VX-16's ids-only `ext.*` contract. | 01 §13, V9, V12; VX-16 decision 2 | **Needs an owner ruling and an ADR.**<br>• Use signed, short-lived pass tokens that work offline.<br>• Add an idempotent batch endpoint for gate events, where the server stays the truth.<br>• Interop runs as a consented, pull-by-id partner API with a DPA, never as push webhooks with PII.<br>• Details in §7. |
| R2-F13 | Major | Sequencing | **Offer #1 (permits) depends on things that are not built.**<br>• It needs a long-lived deposit (HRS-G02), which is VX-10, last on the serial Receivables chain (VX-06 → VX-05 → VX-11 → VX-10) and tied to the D13 payout-truth ruling.<br>• It also needs passes, which belong to `visitors` (R2).<br>• "Highest fit with built code" overstates readiness. | VX-10 Wave; adr-drafts README:73-83; `0109_receivables_deposit_release.sql` | **Carve out VX-10a, a deposit liability only:**<br>• `charge_head.nature`, `deposit_balance_minor`, `deposit_held` and `deposit_released` → advance lot;<br>• no refund, no payee bank data, no D13.<br><br>**Permit v0 ships a printable permit QR** that gate staff check through `estate-ops`, without `visitors`. |
| R2-F14 | Minor | Migrations | **CHECK widenings on the hottest tables use DROP then ADD**, which validates the whole table under ACCESS EXCLUSIVE. The study adds about 8 ledger entry types and 2 series kinds. | `0111_receivables_deposit_released_admitted.sql:7-10`; `0051_receivables_receipts.sql:100-110` | **Use `ADD CONSTRAINT … NOT VALID`, then `VALIDATE`**, then drop the old one. Add a migration lint for `receivables.ledger_entry`, `invoice` and `invoice_line`. |
| R2-F15 | Minor | Idempotency | **Event-drafted invoices have no business key.** The inbox dedups only by event id, so a re-emission or a v1/v2 pair drafts twice. | `0031_receivables_invoices.sql:9-83` (no origin columns) | **Add `invoice.origin_context`, `origin_ref` (UUID) and `origin_purpose`**, with a partial unique among non-cancelled invoices. <br>• Do the same on bookings and visitors for permit-created rows. |
| R2-F16 | Minor | Platform scope | **A platform-wide vendor profile (model a) needs a new write surface outside any tenant.**<br>• ADR-0012 allows platform SELECT on a fixed list only.<br>• Its only platform write is feature-flag defaults (addendum A).<br>• It also makes PropSquare a data fiduciary and lets anyone enumerate vendors across tenants. | ADR-0012 RLS scopes and addendum A; ADR-0004 addendum (NULL-tenant rows) | **Keep categories and document types as NULL-tenant platform rows** (the ADR-0004 addendum pattern fits). <br>• Build no vendor profile until V2/V13 and counsel. <br>• If it is ever built: public facts only, linked by UUID, no counts or ratings shared across tenants. |
| R2-F17 | Major | Integrations | **Inbound partner webhooks need tenant-scoped connections**, which is the ADR-0016 shape. The ADR-0018 tenantless SECURITY DEFINER lookup exists only because messaging providers are platform-level.<br>• Aggregator pass requests carry worker names and phones.<br>• AMR readings are quantities, and the allowlist has no quantity suffix. | ADR-0016 "Route and body", "Verification and storage"; ADR-0018 addendum C; OQ-341 allowlist | **Route:** `/webhooks/partners/{provider}/{tenantId}/{connectionId}`, with a write-only secret per connection.<br><br>**Processing:**<br>• raw body and HMAC;<br>• store a projection plus an outbox event, then answer 200;<br>• apply inline, with the worker as backstop.<br><br>**Platform-level partners:** they must echo an opaque reference that we issued.<br><br>**PII:** goes to `visitors` with retention, never to the integrations raw store.<br><br>**Allowlist:** add `*Qty` and `*Units` (integers). |
| R2-F18 | Minor | Coupling | **The shared approval engine (VRT-G20) as a context would become a hub that every context calls synchronously**, the start of a distributed monolith. | matrix VRT-G20 | **Keep it as a pure policy module** in `domain/shared-kernel/approval` (quorum, maker-checker, thresholds as data). <br>• Each context persists its own approval rows. |
| R2-F19 | Minor | ps_system | **New paths that cross tenants multiply:** document expiry, grant expiry, pass expiry, worker-PII retention purge, unmatched partner callbacks. | ADR-0004 roles; CLAUDE.md §6 | **Each path only enumerates and fans out.** <br>• Per-tenant work, purges included, runs as `ps_app` under RLS. <br>• Personal data is crypto-shredded (ADR-0014). <br>• One isolation test per path. |
| R2-F20 | Minor | Modules | **New module codes need dependency entries.** <br>• permits require booking and billing; <br>• procurement requires vendors; <br>• mailroom requires visitors. <br>Without them, disabling `billing` leaves permits holding deposits nobody can pay. | `packages/domain/tenancy/src/modules.ts:6-25` | **Extend `ModuleDependencies`.** <br>• Disabling a module with live permits or deposits answers 409. <br>**⚠ Open: C9** |
| R2-F21 | Minor | Procurement | **Vendor bill amounts live outside Receivables.** That is acceptable, but REG-G18 has to tell "recorded" money apart from "collected" money. | Track F §3.3 | **Name the columns `recorded_*_minor`.** <br>• No ledger, no `number_series`, no gateway. <br>• `recorded_paid` carries an external reference. <br>• Tally/Zoho exports are idempotent with stable UUID GUIDs. |
| R2-F22 | Minor | Documentation | **The study's references drift from the repo:**<br>• §11 links `artifacts/context-map.md`, which does not exist yet;<br>• the dependency-cruiser rules live at the repo root (`.dependency-cruiser.cjs`), not in `packages/config`;<br>• "one credential per entity" cites `0046:40` (the shape CHECK) where the unique index is `0046:42-43`. | as listed | **Correct the references** in the artifacts pass. |

## 3. Recommended context map (final)

New contexts: 4 now, 1 later. Total: 12 now, 13 with `leasing`.

| Context (schema) | Status | Owns | Calls synchronously (one hop, read-only) | Never |
|---|---|---|---|---|
| **`vendors`** (`vendors`) | new | <ul><li>Vendor organisation (tenant)</li><li>Property approval (state, validity, allowed services)</li><li>Categories and required documents (platform rows plus tenant overrides)</li><li>Organisation documents with validity and evidence</li><li>Suspension with due process</li><li>Display-only payment handle</li><li>Ratings (later, visit-linked)</li><li>**Procurement module** (flag `procurement`): contracts/AMC, request → quote → award, PO, vendor-bill register, three-way match, TDS/RCM flags, principal-employer checklist, export</li></ul> | `estate-ops.workOrdersCompleted(ids)` (bill match); `visitors.attendanceCounts(vendorId, period)` | Person records of workers (those are in `visitors`); gateway orders; Receivables writes; `number_series` |
| **`estate-ops`** (`estate_ops`); merges VX-15 `maintenance` and `compliance` | new | <ul><li>**Permit** (move, renovation, interior, facade, EV, CCTV, technician) as a process manager</li><li>Inspections and evidence</li><li>Tickets, work orders, assets, PPM, SLA</li><li>Statutory register (fire NOC, lift licence, CTO, BMW and waste logs)</li></ul> | `ResidencyQueries` (owner of unit); `AccountStandingQuery` from Receivables' query-only `public.ts`; `vendors.approvalOf(ids)` | Posts money; issues passes; edits bookings directly |
| **`visitors`** (`visitors`) | new (R2) | <ul><li>`pass_holder` (worker person record, verification status, short retention)</li><li>Household links</li><li>Passes (visitor, worker, crew, goods, delivery pre-approval)</li><li>Gate events</li><li>Attendance</li><li>Mailroom and parcels</li><li>Restrictions</li></ul> | `residency.occupantsOfUnit`; `vendors.approvalOf` | Reasons for health-adjacent visits; links below building level for those; balances |
| **`integrations`** (`integrations`) | new (VX-16) | Partner connections (tenant-scoped, secret per connection), inbound projections, the `ext.*` contract, outbound subscriptions, deliveries, DLQ, deep-link directory | — | Free text or PII outside the allowlist; internal event types exposed |
| `leasing` (`leasing`) | later (VX-12) | Licence and concession agreements, escalation calendars; schedules published to Receivables | — | Posting |
| receivables | extend | <ul><li>Vendor party accounts</li><li>Billing profile and recipient snapshot</li><li>Tax treatment and document kind</li><li>Routes and entities (own entities only)</li><li>Deposit liability</li><li>Credit notes</li><li>TDS settlements</li><li>Meters, readings and tariffs (as billing inputs)</li><li>Origin references</li></ul> | registry, residency, tenancy (existing) | Consumer→vendor money; vendor as collecting entity |
| bookings | extend | Booker kinds (non-member, vendor), permit-linked bookings, vendor caps, series, stalls/bays | `AccountStanding` (existing) | — |
| identity | extend | `ExternalRoles` (vendor admin, vendor worker), `subject_org_id`, `expires_at`, MFA for users in 2+ tenants, platform suspend | — | Counting external roles as staff |
| communications | extend | `promotional` category and consent purpose, organisation recipients, interest lists | residency consent (VX-04) | Broadcasts authored by vendors |

**Why meters stay in Receivables.** Readings need no transaction with posting beyond the run snapshot. But they share the run's snapshot, preview and exception machinery, and a separate `metering` context would only add a chatty query loop. Revisit if AMR volume grows large (VX-18).

## 4. Permit saga, revised

**The `estate-ops` permit is a process manager.** It holds the state of each step and reacts to reply events.

**Steps:**

1. **Request.**
   - In one transaction, the permit enters `requested` and its outbox emits `estate-ops.permit.requested.v1`.
   - Bookings consumes the event and creates the lift booking as **`pending_approval`** (`approval_source = permit`, `origin_ref = permitId`).
   - The slot is protected immediately, because the exclusion constraint covers `pending_approval`.
   - Bookings replies `bookings.booking.created.v1` with the additive field `originRef`. If the slot is taken, it replies `bookings.booking.rejected.v1`, and the permit moves to `needs_reschedule`.
2. **Approve** (multi-step, with an `AccountStanding` snapshot on move-out stored on the permit).
   - The permit emits `estate-ops.permit.approved.v1`.
   - Bookings approves the linked booking. Only the permit may approve it.
   - Receivables drafts the fee and the deposit demand under origin keys `(estate-ops, permitId, fee|deposit)`. Whether to auto-post is Receivables' own stored setting.
3. **Activate.**
   - The permit waits for `receivables.invoice.settled.v1` on the deposit invoice. That event is new. **⚠ Superseded: C2**
   - Cheques: activation only when `realisation = final`, or the owner may allow activation "subject to realisation".
   - The permit emits `estate-ops.permit.activated.v1`, and `visitors` issues crew and goods passes keyed by `(permitId, kind)`.
4. **Compensations** (forward-only, never deleting money):

   | Trigger | Permit reacts | Downstream effect |
   |---|---|---|
   | `receivables.invoice.reopened.v1` (bounce) | `suspended` | Passes revoked |
   | `bookings.booking.cancelled.v1` (amenity closed) | `needs_reschedule` | — |
   | Permit cancelled before activation | — | Fee is cancelled or credit-noted; deposit released to advance credit |

   Violations are only ever recorded against the permit. A deduction is an ad-hoc invoice settled by credit.
5. **Ordering and versioning.**
   - Every permit event carries a `permitVersion`.
   - Consumers keep the last version they applied and ignore anything older.
   - Handlers re-read state rather than trust the event (ADR-0006).
6. **Liveness.**
   - A sweeper alerts on any permit stuck in a waiting step past a stored SLA.
   - The worker records dead letters as usual.

## 5. Schema-delta sketch

Every table below has:
- the common columns, RLS ENABLE and FORCE, the tenant policy, plus the restrictive property policy where a `property_id` exists;
- its own `outbox_event`, `inbox_event` and `idempotency_key`;
- cross-context ids as UUIDs with no FK;
- one schema per migration file.

### 5.1 `vendors`

| Table | Key columns and constraints | RLS notes |
|---|---|---|
| `category` | `code`, `required_document_types[]`, `tenant_id NULL` for platform rows | ADR-0004 addendum shape: platform rows readable with a tenant in context; tenants never write platform rows |
| `document_type` | `code`, `validity_required`, `retention_class` | as above |
| `vendor` | `legal_name`, `constitution_code` (body corporate or not), `gstin` (15), `pan_sealed`, `status` (`draft → active ⇄ suspended → archived`), `payment_handle_display` (UPI/link text, display only) | tenant only (no `property_id`) |
| `property_approval` | `vendor_id`, `property_id`, `state` (`pending → approved ⇄ suspended`, `revoked`), `valid daterange`, `allowed_services[]`; exclusion: one live approval per (vendor, property, valid &&) | tenant + property |
| `vendor_document` | `vendor_id`, `type_code`, `valid daterange`, `storage_key uuid`, `verification_code`, `verified_by`, `method_code` | tenant |
| `bank_detail_sealed` (procurement, export only) | envelope-encrypted, write-only, like `0029` bank fields | tenant; never returned |
| `contract` / `contract_rate_line` | `vendor_id`, `property_id`, `period daterange`, `rate_model_code`, `sla_rules jsonb` (data) | tenant + property |
| `purchase_request` / `quote` / `award` / `approval_vote` | thresholds and quorum as settings; conflict-of-interest declaration | tenant + property |
| `vendor_bill` | vendor bill number (display, never a key), `recorded_total_minor`, `tds_section_code`, `rcm_flag`, `match_state`, `recorded_paid_at`, `external_ref`; **no `number_series`** | tenant + property |
| `export_batch` | `kind` (tally/zoho), content hash, idempotent | tenant |

### 5.2 `estate_ops`

| Table | Key columns and constraints |
|---|---|
| `permit` | `kind_code`, `unit_id`, `requested_by_member_id`, `state` (`requested → approved → active → completed → inspected → closed`; also `rejected`, `suspended`, `cancelled`, `needs_reschedule`), `version`, `standing_snapshot jsonb` (ids, dates, flags) |
| `permit_step` | `permit_id`, `step_code` (booking, fee, deposit, passes), `external_ref uuid`, `state`, `last_event_version`; unique on (`permit_id`, `step_code`) |
| `permit_rule` | rules as data (hours, blackouts, deposit tier by scope, approval chain) |
| `approval` | the shared-kernel policy, persisted per context |
| `inspection` / `evidence` | UUID storage keys, signed URLs |
| `ticket`, `work_order`, `asset`, `ppm_schedule` | as VX-15 MT1; `work_order.vendor_id` |
| `register_item` | `subject_kind` (asset, property, node, vendor), `valid daterange`, lead times (VX-15 CP1) |
| `bmw_log_entry`, `waste_log_entry` | quantities by category code, no personal data |

### 5.3 `visitors`

| Table | Key columns and constraints | Notes |
|---|---|---|
| `pass_holder` | `display_name_sealed` (ADR-0014 subject), `photo_key`, `trade_code`, `vendor_id NULL`, `verification_code`/`date`/`issuer_code`, **no Aadhaar number** | retention by class; crypto-shred per holder |
| `household_link` | `pass_holder_id`, `unit_id`, `schedule jsonb`, `owner_member_id`, `state`; exclusion on active links | property |
| `pass` | `kind_code`, `holder_id NULL`, `origin_context`/`origin_ref` (permit), `valid tstzrange`, `state` (`issued → checked_in → checked_out`; also `expired`, `revoked`), `token_kid` | partial unique on (`origin_ref`, `kind`) |
| `gate_event` | `pass_id`, `direction`, `observed_at` (device time), `received_at`, `client_event_id uuid UNIQUE`, `device_id`, `verification_code` (`online`, `offline_verified`, `offline_revoked_late`) | append-only; short retention |
| `parcel` | `carrier_code`, `unit_id`, `shelf`, `handover_code_hash`, `state` | property |
| `restriction` | `holder_id`, `reason_code`, `review_on`, audit | never shared across properties |

### 5.4 `receivables`: which changes need expand/contract

| Delta | Change | Staging |
|---|---|---|
| Vendor party | Add `billable_account.vendor_id`. Replace the `0030:26` CHECK with `num_nonnulls(...)=1`. Partial unique `CONCURRENTLY`. | **Multi-release.**<br>N: column, new CHECK `NOT VALID`, `VALIDATE`, then drop the old CHECK, in one file.<br>Writes stay behind flag `bil.vendor_party` until **every pod runs N**, because N-1 code assumes unit XOR member. |
| Recipient snapshot and document kind (VX-11) | `invoice.recipient_*`, `place_of_supply_state`, `document_kind`, `origin_*` | Expand only, **plus the fail-closed guard rewrite (R2-F08) in the same file** |
| Line shape | `invoice_line.quantity_milli`, `uom_code`, `unit_rate_milli_paise`, `reading_open_id`, `reading_close_id`, `tax_treatment`, `igst_minor DEFAULT 0` | **Multi-release.** N: new tax-split and shape CHECKs `NOT VALID` → `VALIDATE`. N+1: drop `0031:172-176`. |
| Metered plan line | `fee_plan_line.kind += metered`, `tariff_id` | Widen `0033:65` and replace the shape `0033:76-80` (NOT VALID → VALIDATE); drop the old one in N+1 |
| Meters | `meter`, `meter_reading` (append-only, integer register units, superseding corrections), `tariff`, `tariff_slab` (milli-paise rates; rounding point stated) | Create |
| Routes (VX-06) and entity relationship | `collection_route`; `collecting_entity.route_id`, `relationship_code` | **Multi-release** (exclusion re-key is the contract step) |
| Schedules (VX-07) | Re-key `invoice_recurring_once`, `invoice_recurring_no_overlap` and `invoice_run_one_live_recurring` per schedule | **Multi-release; a prerequisite of metering** |
| Deposit (VX-10a) | `charge_head.nature DEFAULT 'income'`, `deposit_balance_minor DEFAULT 0`; ledger types `deposit_held` and `security_deposit_released`; advance origin `security_deposit_release` | Expand only (CHECK widen NOT VALID → VALIDATE) <br>**⚠ Superseded: C6** |
| Credit notes, TDS | `credit_note`(+line), `tds_settlement`; series kind `credit_note`; ledger types `credit_note_posted`, `tds_settled` | Expand only; BR-MNY-04 wording amendment needed |
| Payment purpose | `payment.purpose` stays `('invoices','booking')` (`0066:11`) | **No change.** Pinned by guard G6 |

**Lock order stays as ADR-0015:** `property_billing` gate (`FOR SHARE`) → `billable_account` rows (ascending id, whatever the party kind) → invoices (ascending) → `number_series` last.

| Operation | Lock sequence |
|---|---|
| Credit note | gate → account → invoice → `credit_note` series |
| TDS settlement | gate → account → invoice (no series, no receipt) |
| Deposit release | gate → account → lot insert (no series) |

**New rule:** a transaction takes **at most one** `number_series` row, except the existing bounce-charge savepoint case. Bulk vendor licence runs are batched per route or entity.

**BR-MNY-04 grows to three caches** (balance, advance, deposit) plus reservations, and the nightly reconciliation must cover all of them.

**Readings and the invoice run.** Reading imports never take posting locks. The run snapshots the accepted readings at preview.

### 5.5 Other contexts

| Context | Change |
|---|---|
| bookings | `booker_kind` (VX-14); `approval_source` (`staff`, `permit`); `origin_context`/`origin_ref` with a partial unique |
| identity | `role` rows (VX-17), `subject_org_id`, `expires_at` (required for external roles), `user.suspended_at` (platform) |
| integrations | `connection` (provider, tenant, property, secret sealed, status), `inbound_event` (projection, hash, key), `subscription`, `delivery`, `dead_letter` |
| communications | Category `promotional`; recipient kind `organisation` (vendor id) |

## 6. Event catalogue and guard rules

### Events

All names are kebab-case, ids only, and carry an aggregate `version` where order matters.

| Producer | Events |
|---|---|
| vendors | `vendors.vendor.registered.v1`, `vendors.vendor.suspended.v1`, `vendors.vendor.reinstated.v1`, `vendors.property-approval.granted.v1`, `vendors.property-approval.revoked.v1`, `vendors.document.expiring.v1`, `vendors.document.expired.v1`, `vendors.contract.renewal-due.v1`, `vendors.bill.approved.v1`, `vendors.bill.recharge-requested.v1`, `vendors.notification.requested.v1` |
| estate-ops | `estate-ops.permit.{requested,approved,activated,suspended,completed,closed,cancelled,rejected}.v1`, `estate-ops.permit.deposit-decided.v1`, `estate-ops.ticket.recharge-requested.v1`, `estate-ops.work-order.{assigned,completed}.v1`, `estate-ops.register-item.{expiring,expired,renewed}.v1`, `estate-ops.notification.requested.v1` |
| visitors | `visitors.pass.{issued,revoked,expired}.v1`, `visitors.visit.completed.v1`, `visitors.parcel.{received,collected}.v1`, `visitors.pass-holder.restricted.v1`, `visitors.notification.requested.v1` |
| receivables (new) | `receivables.invoice.settled.v1`, `receivables.invoice.reopened.v1`, `receivables.deposit.held.v1`, `receivables.deposit.released.v1`, `receivables.credit-note.posted.v1`, `receivables.tds-settlement.recorded.v1`, `receivables.reading-import.completed.v1`; existing `receivables.invoice.posted.v1` gains additive `originContext`/`originRef` <br>**⚠ Superseded: C2** |
| bookings | Existing events gain additive `originRef`; `bookings.booking.created.v1` for permit-linked bookings |
| identity | `identity.role-assignment.{granted,revoked,expired}.v1`, `identity.user.suspended.v1` |
| integrations | `integrations.partner-event.received.v1`, `integrations.pass-request.received.v1`, `integrations.subscription.disabled.v1`, `integrations.delivery.dead-lettered.v1`; partner side `ext.*.v1` |

### Guard rules (REG-G18, concrete)

| # | Rule | Mechanism |
|---|---|---|
| G1 | No source in `packages/{domain,application,infrastructure}/{vendors,visitors,integrations,estate-ops}` or in their API/worker presentation imports any spec matching `/receivables/` | dependency-cruiser `forbidden` rule plus a source-scan test cloned from `receivables-boundary.test.ts` <br>**⚠ Superseded: C3** |
| G2 | Receivables publishes `public.ts` (queries only) and `public-commands.ts`. Widen the `application-cross-context-only-via-public` regex to both. Only `apps/*/src/composition/bookings.ts` (and the worker equivalent) may import `public-commands` | dependency-cruiser path rule with an importer allowlist <br>**⚠ See C4** |
| G3 | One composition file per context. `composition/{vendors,visitors,integrations}.ts` import nothing from `application-receivables`. `composition/estate-ops.ts` imports only `public.ts` and binds only `AccountStandingQuery` | dependency-cruiser plus a binding test, the OQ-208 pattern <br>**⚠ See C4** |
| G4 | Receivables' consumer table is a declared map `{eventType → effectClass}`. Classes: `draft_or_autopost_by_receivables_rule`, `assignment_only`, `saga_settlement`. A test fails on any `vendors.*`, `visitors.*` or `integrations.*` type and on any new type with an effect outside its class | contract test over the worker registration |
| G5 | `PaymentGateway.createOrder` and the gateway vault are referenced only from Receivables application `online-payments` and `booking-checkout` files and their composition | source scan plus dependency-cruiser on `razorpay-gateway`/`gateway-vault` |
| G6 | A schema test pins `payment.purpose ∈ {invoices, booking}`, `collecting_entity.relationship_code` (no vendor) and `number_series.series` kinds. Any widening needs an ADR reference in the migration header | SQL catalogue test |
| G7 | No table outside `receivables` has columns matching `gateway_|order_id|payout|commission|settlement|wallet`; amounts outside receivables must be `recorded_*_minor` | `information_schema` test |
| G8 | OpenAPI lint: no operation tagged vendors, visitors or integrations has `checkout`, `order` or `pay` semantics, and no response includes a credential | oasdiff companion lint |

## 7. Actor model, RLS and ps_system interplay

**Vendor records**
- `vendor` (tenant-only RLS) plus `property_approval` (tenant and property). This fits ADR-0004 and ADR-0012 with no new platform scope.

**Vendor supervisors (global users)**
- They hold `ExternalRoles` grants with `expires_at`, `subject_org_id` and MFA once they have grants in two or more tenants.
- The token stays single-tenant (ADR-0013), so there is no inbox, search or notification shared across tenants.

**Pass-only workers**
- They are not users. Front desk records gate events.
- The household link is the authority over the household's own help.

**ps_system**
- It is used only for the expiry and retention sweepers and the partner-callback re-match, each naming an explicit tenant.
- The webhook path holds no ps_system pool. This is the ADR-0016 shape.

**Gate offline**
- The server issues signed pass tokens (Ed25519 per property, a `kid`, short validity, no PII). The guard device verifies them offline and syncs revocation deltas (ids only).
- Events queue on the device with a client UUID v7 and are posted to `POST /properties/{propertyId}/gate-events:batch` with `Idempotency-Key`.
- The server re-evaluates every event and stamps `offline_revoked_late` where the pass had already been revoked. Logic stays on the server (API-04). The device only checks a signature.
- **Needs V9 ruling and an ADR.**

## 8. Sequencing risks and effort realism

1. **The Receivables serial chain is the critical path for offers 1, 4 and 5.**
   - Offer 1 (permits) needs only VX-10a and the guard rewrite.
   - Offer 4 (vendor income) needs VX-06, VX-05 (key, profile), the vendor party and a VX-11 subset.
   - Offer 5 (metering) also needs VX-07 schedules.
   - Do not start metering before the schedule re-key reaches its contract release.
2. **Guard work comes before any vendor code:** G1–G8, the public-surface split and the composition split. About 0.5–1 TI. Doing it later means re-plumbing `build.ts`.
3. **Identity changes (VX-17 plus organisation scope) are not needed for offers 1–2.** Vendors do not sign in until the vendor portal or work orders. Keep them off the early path.
4. **`visitors` carries the most operational risk:** offline handling, PII retention and 24x7 gate expectations against NFR-04. Do not sell gate features before the SLO is measured, as VX-15 already says.
5. **The effort numbers are optimistic.** R2's rough figures, in TI:

   | Item | TI |
   |---|---|
   | Guard and surface split | 0.5–1 |
   | VX-10a | 1–1.5 |
   | Permit v0 (estate-ops skeleton, process manager, booking link, QR) | 3–4 |
   | Vendor register | 2–3 |
   | `visitors` including offline and mailroom | 5–7 |
   | Vendor party and B2B invoice subset | 2–3, after the foundation |
   | Metering | 4–6, after VX-07 |
   | Procurement module | 4–6 |
   | Integrations (VX-16) | 3–4, plus about 1 per adapter |
   | Identity external roles | 2–3 |
   | **Total** | **about 27–40 TI** |

   That is **in addition to** the 11–16 TI Receivables foundation. The context consolidation in R2-F03 is the main lever. A context-scaffolding generator (schema, RLS, outbox/inbox, `public.ts`, isolation auto-discovery) would cut about 0.5 TI per new context.

## Key files checked

- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/.dependency-cruiser.cjs`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/packages/application/receivables/src/public.ts`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/packages/application/bookings/src/receivables-boundary.test.ts`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/apps/api/src/composition/build.ts`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/packages/contracts/src/events/envelope.ts`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/packages/domain/shared-kernel/src/access/roles.ts`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/packages/domain/tenancy/src/modules.ts`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/infra/db/migrations/0005_identity.sql`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/infra/db/migrations/0029_receivables_foundation.sql`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/infra/db/migrations/0030_receivables_ledger.sql`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/infra/db/migrations/0031_receivables_invoices.sql`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/infra/db/migrations/0033_receivables_plans.sql`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/infra/db/migrations/0034_receivables_runs.sql`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/infra/db/migrations/0046_receivables_gateway_credential.sql`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/infra/db/migrations/0066_receivables_payment_online_fix.sql`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/infra/db/migrations/0111_receivables_deposit_released_admitted.sql`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/infra/db/migrations/0022_bookings.sql`
- `/Users/kirantirupati/Documents/BLUEMOUNT SOFTWARE/BMS_Apps/Apps/Prop_n_Facility_mgmt_system/docs/adr/0004-postgresql-rls-and-drizzle.md`, `0006-transactional-outbox-and-bullmq.md`, `0012-platform-scope-and-access-policy.md`, `0015-receivables-ledger-credit-and-posting-gate.md`, `0016-payment-webhook-ingestion-and-tenant-resolution.md`, `0018-communications-pipeline.md` (all in the same `docs/adr/` folder)
