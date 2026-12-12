# VX-15: Estate-operations context map (compliance, maintenance, visitors)

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 15, §3 rows "Compliance register", "Helpdesk + assets/PPM", "Visitors"; R3-F08, F12, F17; decision
  D5
- Themes: CAP-16 (estate operations, a new product line)
- Wave: **W5**, a separate product decision of about 10–12 TI (R3 §4.2). The compliance register comes first as the
  smallest slice. FM is sold only after the R2 99.9% target is **measured** for at least one quarter and an on-call
  rotation exists (R3-F17).
- Requires: **D5** (fund, partner or skip; the recommendation is the compliance register first, then helpdesk and PPM
  with an IFM partner). BRD R2/R3 roadmap items (helpdesk, visitors R2; assets, vendors R3) are re-expressed as
  amendments (03 C3). Retention per data class (R3-F07) needs counsel.
- Depends on: VX-17 (vendor technicians, grant expiry, MFA), VX-16 (HIS/ERP inbound events, codes only), VX-02
  (node and unit kinds). Depended on by: E2E-V12, E2E-V13.

> **Correction notice (2026-12-13).** Some recommendations here were checked against the code later and
> corrected. Where this file and the [corrections table](../../../service-vendor-ecosystem/artifacts/README.md#corrections-found-while-writing-the-artifacts) disagree, the corrections table wins:
>
> - **Split by the service-vendor study (R2-F03, SV-03):** `maintenance` + `compliance` become **`estate-ops`**; the vendor directory moves to a new **`vendors`** context; `visitors` stays and owns worker person records.
> - **C5:** event names fixed to kebab-case in place.

## Context

- None of these contexts exists. Helpdesk and visitor management are R2, assets/PPM and vendor contracts are R3, and no
  compliance register is on the roadmap (Track A §5).
- The module mechanism is generic: `ModuleCodes` is a code list
  (`packages/domain/tenancy/src/modules.ts:6-15`), and `property_module.module_code` has no CHECK
  (`infra/db/migrations/0004_tenancy.sql:98`). Disabled → 403 `MODULE_DISABLED`.
- Hospital FM evidence (NABH FMS), fire NOCs, lift licences, the bio-medical waste log, PPM and biomedical equipment,
  school safety and visitor or attendant passes all sit here (01 §8).
- Health inference risk (R3-F08): ward labels combined with attendant passes, free-text tickets from HIS events, and
  doctor specialities on boards.

## Decision drivers

- §3 / ADR-0002: one schema per context, and a new context needs an ADR.
- §5: no FKs across schemas, no synchronous chains longer than one hop.
- The boundary principle (01 §3): never clinical records, patient identity or diagnosis.
- §10: no PII in logs. Short retention for visitor PII.

## Options considered

| Option | Pros | Cons |
|---|---|---|
| A. One "FM" context | One module | Mixes high-volume, short-retention visitor PII with long-lived compliance evidence and ticket SLAs. Different actors and retention clocks |
| B. Five contexts (compliance, helpdesk, assets/PPM, vendors, visitors) | Fine-grained | Helpdesk and PPM share technician assignment, SLA and a work-order state machine, so the split creates a chatty event loop |
| **C. Three: `compliance`, `maintenance` (helpdesk + PPM + vendor directory), `visitors`** | Cohesive aggregates. Retention and actors separate. `vendors` is extracted only when contracts or AMC arrive | Maintenance is the largest context. Vendor extraction later |

## Proposed decision

Option C.

1. **`compliance`**: register items (permit, certificate, inspection, licence) with issuer code, structure-node or unit
   ids, `valid` daterange, renewal lead times, evidence files (UUID keys, signed URLs), and the bio-medical waste log
   (quantities by category code, no patient data).
   - Reminders go through outbox events (`compliance.item.expiring.v1`, `compliance.item.expired.v1`,
     `compliance.item.renewed.v1`) to communications.
   - A failed reminder job is an ops alert (R3 §7.1).
2. **`maintenance`**: ticket (`open → assigned → in_progress → resolved → closed`, plus `reopened` and `cancelled`),
   asset, PPM schedule and work order, technician assignment, SLA timers (injected clock), and a vendor directory.
   - **HIS- or ERP-sourced tickets carry codes only, never free text.**
   - Rechargeable damage emits `maintenance.ticket.recharge-requested.v1`. Receivables **drafts** an ad-hoc invoice. It
     never posts from maintenance, and staff post it.
3. **`visitors`**: pass (`issued → checked_in → checked_out | expired | revoked`) with host member or unit by UUID and
   authorised-pickup lists for schools.
   - **Attendant and visitor passes are never linked below building level** to a bed, ward or admission. The HIS sends a
     count-limited pass token only.
   - Visitor PII has short retention (days), enforced by the retention sweeper.
4. **Each new context** gets a module code, its own schema, `outbox_event` / `inbox_event` / `idempotency_key`, RLS
   ENABLE + FORCE, common columns, and published queries in `public.ts`. No FKs.
5. **Vendor technicians** are global users with per-tenant grants that expire. MFA is mandatory for users with grants
   in two or more tenants. There is no cross-tenant inbox, search or notification aggregation (VX-17, R3-F12).
6. **Doctor speciality** on any board or listing is a per-doctor opt-in.

## Consequences

- Positive: FM can be sold as an add-on without touching the money core. Each context scales and retains data
  independently.
- Negative: three new contexts mean three isolation surfaces, three module codes and about 10–12 TI.
- Risk: 24x7 expectations against NFR-04 99.5%. Do not sell before the SLO is measured.

## Migration and transition plan

New schemas `compliance` (CP1), `maintenance` (MT1), `visitors` (VI1), each in its own migration file. Module codes are
appended. The OQ-344 isolation suite picks them up automatically from `pg_namespace`. Flags per module. No contract
steps.

## Test obligations

Placeholder ids `CAP-16.n`.

- `CAP-16.1 (simulated clock): fire NOC expiry reminders at −60/−30/−7 days; renewal evidence via signed URL`
  (E2E-V13).
- `CAP-16.2 (concurrency): ticket assignment race; one assignee`.
- `CAP-16.3: a vendor technician with grants in A and B sees nothing of A while in B (API, worker notifications,
  in-app)` (E2E-V12).
- `CAP-16.4: HIS-sourced ticket payload with a free-text field is rejected (allowlist guard)`.
- `CAP-16.5: a visitor pass cannot reference a unit or node below building level`.
- `CAP-16.6: rechargeable damage drafts, never posts, an invoice`.
- Isolation: the new schemas are in the global isolation suite. The `ps_system` compliance-reminder scheduler and the
  retention sweeper name explicit tenants.

## Open questions and rulings needed

- D5 (owner): build, partner or skip. IFM partner choice.
- Counsel: retention periods per class (visitor passes, BMW logs of 5 years per Track B, anti-ragging undertakings).
- NFR: 99.9% and RTO 1 h for FM (R3 §7.3) are new BRD NFRs.

## Links

- R2 §3: [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- R3-F08, F12, F17, §7: [../../reviews/R3-security-delivery-qa.md](../../reviews/R3-security-delivery-qa.md)
- Context map: [../context-map.md](../context-map.md)
- Binding: [ADR-0002](../../../../adr/0002-bounded-contexts-and-schema-per-context.md)
