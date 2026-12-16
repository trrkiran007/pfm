# SV-03: Context map for the vendor layer: `vendors`, `estate-ops`, `visitors`, `integrations`, `leasing` later

- Status: **Proposed — research draft, not accepted.** Not in `docs/adr/`. Becomes an ADR amending ADR-0002 only after
  the BRD revision tags vendor requirements (V1, V19) and the owner approves.
- Date: 2026-12-13
- Origin: R2-F03, R2-F04, R2-F11, R2-F16, R2-F18, R2-F19, R2-F20, R2 §3 and §6; 01 §11; 03 "Where boards disagreed:
  context naming"
- Themes: SVC-01, SVC-03, SVC-04, SVC-05, SVC-11, SVC-12, SVC-13, SVC-15
- Wave / lane: Lane B (operations) for `estate-ops`, `vendors`, `visitors`; Lane A for the Receivables extensions;
  `integrations` with its first adapter. Each new context costs about 0.5–1 TI to scaffold.
- Depends on: SV-01, SV-02. Depended on by: SV-04 to SV-12.
- **Amends earlier drafts:** VX-15 (replaced), VX-16 (context kept, inbound partner connections added), VX-17 (vendor
  grants gain organisation scope), VX-12 (`leasing` stays later; never posts).

## Context

- Today there are 8 contexts (CLAUDE.md §3). The first draft of the study proposed seven more (15). Each new context
  costs a schema, RLS ENABLE+FORCE, `outbox_event`/`inbox_event`/`idempotency_key`, a module code, a `public.ts`,
  composition wiring and an isolation surface (R2-F03).
- VX-15 proposed three contexts (`compliance`, `maintenance` with a vendor directory, `visitors`). Compliance subjects
  are mostly assets that maintenance owns; procurement aggregates are all keyed by vendor.
- Two tracks claimed the worker person record (Track A `vendors.vendor_worker`, Track B `visitors` pass holder):
  two PII copies, two shredding subjects, two retention clocks (R2-F04).
- `ModuleCodes` is a code list (`packages/domain/tenancy/src/modules.ts:6-15`) with `ModuleDependencies` at
  `:21-24`; `property_module.module_code` has no CHECK, so new module codes are cheap.
- Event names must match `EVENT_TYPE_RE` (`packages/contracts/src/events/envelope.ts:8`):
  `^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*\.v[1-9]\d*$` — kebab-case per segment, no underscores.

## Decision

1. **Four new contexts now, one later** (12 contexts now, 13 with `leasing`):

   | Context (PG schema; event prefix) | Owns | Never |
   |---|---|---|
   | **`vendors`** (`vendors`; `vendors.`) | Vendor **organisation** (tenant-scoped); `property_approval` (per property, validity, allowed services); categories and document types (NULL-tenant platform rows + tenant overrides, ADR-0004 addendum shape); organisation documents with validity; related-party flag (SV-01 P4); suspension with due process; display-only payment handle; feedback/ratings later (flag `vendors.ratings`); **procurement module** (flag `procurement`, SV-09) | Worker person records; gateway orders; Receivables writes; `number_series`; amounts other than `recorded_*_minor` |
   | **`estate-ops`** (`estate_ops`; `estate-ops.`) — merges VX-15 `maintenance` + `compliance` | Permit process manager (SV-04); inspections and evidence; tickets, work orders, assets, PPM, SLA; statutory register; waste/BMW logs; transport compliance; connectivity-rating evidence | Posting money; issuing passes; editing bookings directly |
   | **`visitors`** (`visitors`; `visitors.`) | **`pass_holder`** (the worker person record, SV-06); household links; passes; gate events; attendance (incl. the property's own staff shifts); delivery pre-approval; mailroom; restrictions; owner-delegate viewing passes; guard devices (SV-05) | Health reasons or sensitive trades shown; gate rules on account standing (SV-01); balances |
   | **`integrations`** (`integrations`; `integrations.`, partner side `ext.`) | Tenant-scoped partner connections; inbound projections; `ext.*` contract; outbound subscriptions, deliveries, DLQ; deep-link directory (SV-11) | PII outside the allowlist; exposing internal event types |
   | `leasing` (later, VX-12) | Licence/concession agreements, escalation calendars, turnover declarations; publishes schedules to Receivables | Posting |

2. **Ownership rules.**
   - **`visitors` owns the person** (worker, delivery rider, visitor). `pass_holder.vendor_id` is an optional UUID with
     no FK. `vendors` never stores a worker's name, photo or verification.
   - **`vendors` owns the organisation.** Contact persons of a vendor firm are either `identity.user` (if they sign in,
     SV-10) or a sealed contact on the vendor row (ADR-0014 subject = per-tenant vendor-contact id).
   - **`estate-ops` owns the permit and asks others**: bookings for slots, Receivables for fees and deposits,
     `visitors` for passes — all by outbox events with origin keys (SV-04).
   - **Receivables owns every paisa** that the property collects, including vendor-party invoices (SV-07) and meters
     (SV-08). No `metering` context: readings share the run snapshot and preview machinery (R2 §3).
   - **identity** owns external roles and organisation scope (SV-10); **communications** owns the promotional category
     (SV-12).
3. **Synchronous calls** (one hop, read-only, through `public.ts`, batched by id lists):
   - `estate-ops` → `ResidencyQueries` (owner/occupant of unit), Receivables `AccountStandingQuery` (only; SV-02 G3),
     `vendors.approvalOf(vendorIds, propertyId)`.
   - `visitors` → `residency.occupantsOfUnit(unitIds)`, `vendors.approvalOf(...)`.
   - `vendors` (procurement) → `estate-ops.workOrdersCompleted(ids)`, `visitors.attendanceCounts(vendorId, period)`.
   - No call chains longer than one hop; no call into Receivables from `vendors`, `visitors`, `integrations` (G1).
4. **Module codes and dependencies** (extend `modules.ts`; all off by default per property):
   `permits` → [`booking`, `billing`]; `vendors` → []; `procurement` → [`vendors`]; `gate` → [`members`];
   `mailroom` → [`gate`]; `vendor_income` → [`billing`, `vendors`]; `metering` → [`billing`, `structure`].
   Disabling a module that has live permits, deposits or active passes answers **409 `MODULE_IN_USE`** (R2-F20).
5. **Shared approval policy** is a pure module in `packages/domain/shared-kernel/src/approval/` (quorum, maker-checker,
   thresholds and SoD matrices as data). Each context persists its own `approval` rows. No approval context (R2-F18).
6. **Platform rows.** Categories, document types, permit kinds, access-rule kinds and deep-link directory entries are
   NULL-tenant platform rows readable with a tenant in context (ADR-0004 addendum). No platform-wide vendor profile
   until V2/V13, counsel and an ADR-0012 amendment (R2-F16, R3-F27).
7. **`ps_system` paths** (document expiry, grant expiry, pass expiry, retention purge, partner-callback re-match) only
   enumerate tenants and fan out; per-tenant work runs as `ps_app` under RLS; one isolation test per path (R2-F19).
8. **Event catalogue (kebab-case, ids only, aggregate `version` where order matters):**
   - `vendors.vendor.{registered,suspended,reinstated}.v1`, `vendors.property-approval.{granted,revoked}.v1`,
     `vendors.document.{expiring,expired}.v1`, `vendors.contract.renewal-due.v1`, `vendors.bill.approved.v1`,
     `vendors.bill.recharge-requested.v1`, `vendors.notification.requested.v1`.
   - `estate-ops.permit.{requested,approved,activated,suspended,completed,closed,cancelled,rejected}.v1`,
     `estate-ops.permit.deposit-decided.v1`, `estate-ops.ticket.recharge-requested.v1`,
     `estate-ops.work-order.{assigned,completed}.v1`, `estate-ops.register-item.{expiring,expired,renewed}.v1`,
     `estate-ops.notification.requested.v1`.
   - `visitors.pass.{issued,revoked,expired}.v1`, `visitors.visit.completed.v1`,
     `visitors.parcel.{received,collected}.v1`, `visitors.pass-holder.restricted.v1`,
     `visitors.notification.requested.v1`.
   - `integrations.partner-event.received.v1`, `integrations.pass-request.received.v1`,
     `integrations.subscription.disabled.v1`, `integrations.delivery.dead-lettered.v1`.
   - Receivables and bookings additions are specified in SV-04, SV-07 and SV-08.
9. **Amendments to the earlier drafts** (stated here, applied when they are promoted):
   - **VX-15** is superseded: `compliance` + `maintenance` → `estate-ops`; `visitors` kept with the SV-05/SV-06 rules;
     the vendor directory moves to `vendors`. VX-15's events become `estate-ops.register-item.*.v1` (was
     `compliance.item.*.v1`) and `estate-ops.ticket.recharge-requested.v1` (was
     `maintenance.ticket.recharge_requested.v1`). VX-15 decision 3's "never linked below building level" applies to
     hospital and institutional campuses only; residential passes may reference the unit but never a health category
     (R3-F13).
   - **VX-16**: add tenant-scoped inbound partner connections (SV-11) and the allowlist suffixes `*Qty`, `*Units`.
   - **VX-17**: add `subject_org_id`, `ExternalRoles` and the supervisor request-only rule (SV-10).
   - **VX-12**: `leasing` stays later; L5 v1 uses a fee-plan assignment to a vendor account (SV-07).

## Consequences

- Positive: 4 contexts instead of 7; one person record per worker; one owner per aggregate; the money core is touched
  only through Receivables' own extensions.
- Negative: `estate-ops` is large (permits, work orders, PPM, register); its internal modules need their own flags and
  folders. `vendors` carries procurement.
- Risk: `visitors` carries the most operational risk (24x7, offline, PII). It must not be sold before the 99.9% target is
  measured for a quarter (R3-F22).

## Alternatives considered

| Option | Why not |
|---|---|
| Seven new contexts (first draft) | 15 contexts for a small team; procurement and compliance have no separate transactional need (R2-F03) |
| VX-15 three contexts with the directory in `maintenance` | Vendors are needed by gate, bookings and procurement, not only maintenance (Track A) |
| Worker record in `vendors` | Household-hired help has no vendor; two PII copies (R2-F04) |
| A `metering` context | Chatty query loop with the run snapshot; revisit at VX-18 scale |
| Approval engine as a context | Synchronous hub; start of a distributed monolith (R2-F18) |

## Requirement and finding references

- Candidate prefixes `VND` (vendors), `VIS` (visitors), `MLR` (mailroom), `PMT` (permits), `PRC` (procurement), `MTR`
  (metering).
- Themes SVC-01, 03, 04, 05, 11, 12, 13, 15. Findings R2-F03, F04, F11, F16, F18, F19, F20; R3-F08, F13. Decisions V7,
  V13, V19, D5 (earlier study).

## Tests that prove it

- `NFR-08: every table in vendors, estate_ops, visitors and integrations has RLS ENABLE and FORCE and a tenant policy`
  (joins the `pg_namespace`-derived isolation suite, OQ-344).
- `NFR-08: cross-tenant and cross-property reads on every new endpoint return 404`.
- `VND-xx: vendors has no column holding a worker name, photo or verification` (information_schema test).
- `ORG-04: disabling procurement while vendors is required → 409; disabling permits with a live permit → 409
  MODULE_IN_USE`.
- `API-xx: every new event type matches EVENT_TYPE_RE and is registered in packages/contracts/src/events` (extends the
  existing receivables event registry test).
- `NFR-08: each new ps_system path names an explicit tenant and touches no other tenant's rows` (one per path).

## Open questions

- Owner (V19, D5): confirm the merged roadmap and that `estate-ops` replaces the earlier W5 product line.
- Architect: the event prefix `estate-ops` differs from the schema `estate_ops`; confirm the package names
  `@propsquare/{domain,application,infrastructure}-estate-ops`.
- Is the property's own staff register (attendance, shifts) `visitors` or a later `staff` module of identity? This draft
  puts attendance in `visitors` and staff identity in identity.
