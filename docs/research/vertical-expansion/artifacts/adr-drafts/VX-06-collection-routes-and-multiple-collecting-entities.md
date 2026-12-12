# VX-06: Collection routes and multiple collecting entities per property

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 6, §4 design (c); R2 §1 claim H15; R2-F02, F05; 03 C3, C4
- Themes: CAP-10 (multiple collecting entities)
- Wave: **W1.** It opens the Receivables foundation programme, together with VX-05 (account key) and VX-07 (schedule
  dimension). CAP-10 ships on top of them. It is the first step of the Receivables critical path
  (CAP-10 → CAP-09 → CAP-07 → CAP-08 → CAP-04 → CAP-05 → CAP-06; R3 §4.3).
- Requires: a **BRD §7 amendment of BR-RWA-01 and BR-RWA-03** (OQC-07). They are written in the singular: "Every
  invoice and receipt carries the collecting entity effective on its issue date"; "Online payments use the gateway account
  of the collecting entity effective at the time of payment" (BRD lines ~1466-1472). Proposed wording: "the entity
  effective on the issue date **for the document's collection route**". BR-RWA-02 (new series on change) holds per
  route. ADR-0015's OQ-67 and OQ-86 rules are re-scoped per route.
- Depends on: none, but it is co-designed with VX-05 and VX-07. Depended on by: VX-05, VX-09, VX-11, VX-12, VX-18.

> **Correction notice (2026-12-13).** Some recommendations here were checked against the code later and
> corrected. Where this file and the [corrections table](../../../service-vendor-ecosystem/artifacts/README.md#corrections-found-while-writing-the-artifacts) disagree, the corrections table wins:
>
> - **R2-F02:** add `collecting_entity.relationship_code`; a vendor is **never** a collecting entity (SV-02 guard G6, SV-07).

## Context

- One live entity per property at any date: `EXCLUDE USING gist (tenant_id WITH =, property_id WITH =,
  daterange(effective_from, effective_to, '[)') WITH &&)` (`infra/db/migrations/0029_receivables_foundation.sql:43-45`).
- Invoice (`0031:21`), payment (`0050:17`) and receipt (`0051:15`) each carry exactly one entity.
- `number_series` is already keyed by entity: `UNIQUE (property_id, collecting_entity_id, series, financial_year)`
  (`0030:96`). The gateway credential is per entity (`0046_receivables_gateway_credential.sql:13,31-32`).
- A trust plus a pharmacy company plus a canteen or transport operator on one campus is common (HOSL-G06; school trusts
  with transport companies). Today each needs its own property, with members and structure duplicated.
- Invoices split by entity collide with `invoice_recurring_once` (`0031:87-88`) and the per-account no-overlap
  (`0031:90-92`) **unless** the entity is fixed per plan or schedule. Allocation must be entity-safe (R2-F05).

## Decision drivers

- Non-negotiable 7: gapless numbering per (property, entity, series, FY) under row lock, unchanged.
- Non-negotiable 9: gateway credentials stay per entity, encrypted, and never returned. Q-13: never collect for an
  entity that has no credential of its own.
- ADR-0015 posting gate and lock order: `property_billing` gate → accounts ascending → invoices → `number_series` last.
- T22: third-party funds.

## Options considered

| Option | Pros | Cons |
|---|---|---|
| A. Entity per charge head | Fine-grained | One invoice could need two entities, so invoices split at posting. Allocation across entities. Breaks `invoice_recurring_once` |
| **B. Entity per collection route; a plan or schedule belongs to one route** | Stable routing key. Series, gateway and account all follow the route. No cross-entity document | Plans must be split by route. Validation is needed on plan lines |
| C. Keep one entity per property; one property per entity | No change | Duplicated structure and members. Breaks reporting and the campus model |

## Proposed decision

Option B.

1. **`receivables.collection_route`**: property, `code` (stable, for example `school`, `transport`, `canteen`), name
   and common columns. Each property gets a `default` route, backfilled.
2. **`collecting_entity.route_id`**. The exclusion is re-keyed to (tenant, property, route_id, daterange). OQ-67
   (effective next property-local day, `ENTITY_CHANGE_PENDING`) and OQ-86 (`replacesEntityId`) apply **per route**.
3. **Routing**:
   - `fee_plan.route_id` and `charge_head.default_route_id` (nullable).
   - Plan validation refuses lines whose charge head defaults to another route.
   - Ad-hoc invoices name a route, defaulting to `default`.
   - A booking invoice uses the amenity's charge head route.
4. **Accounts**: keyed by (party, route) (VX-05). Balances, advance lots, allocation and credit are therefore
   entity-safe with no new invariant.
5. **Gateway**: one credential per entity, so a gateway order is always single-route. Webhook tenant resolution
   (ADR-0016) is unchanged: it resolves by credential.
6. **Posting gate**: keep the **single** `property_billing` gate. An entity change on one route blocks posting
   property-wide for up to a day. A per-route gate is deferred until that hurts (R2 §4 (c)).
7. **Number series**: unchanged schema. Per-route series run in parallel, which helps VX-18.
8. **Event**: the existing `receivables.collecting-entity.changed.v1`
   (`packages/application/receivables/src/events.ts:5`) gains an additive `routeId` field. No `.v2` is needed.

## Consequences

- Positive: a hospital campus or school trust runs as one property. Series and gateways separate by law.
- Negative: plans must be split by route. Reports need a route dimension. Property-wide posting pauses during any
  entity change.
- Risk: during the transition the old property-wide exclusion still binds (see below), so a second route cannot get an
  entity until the contract release.

## Migration and transition plan

Receivables, one file per change (delta V1, before V2).

| Release | Step |
|---|---|
| N (expand) | Create `collection_route`. Backfill one `default` route per property. Add `collecting_entity.route_id`, `fee_plan.route_id`, `charge_head.default_route_id` (nullable). Add the new exclusion (tenant, property, route_id, daterange) **alongside** `0029:43-45` |
| N (migrate) | Backfill `route_id` = default on every entity and plan. `NOT NULL` through `NOT VALID` → `VALIDATE` |
| N+1 (contract) | Drop `collecting_entity_no_overlap` (`0029:43-45`). Only now may a second route hold a live entity |

**Transition rule for V1 to V3** (shared with VX-05 and VX-07): while both the old and the new constraint exist, the
old, stricter one wins. Creating a second route's entity (or a second schedule, or a second account per party) is behind
flag `bil.multi_route`. That flag can be enabled **only** after the contract migration has applied. A test asserts that
enabling it earlier fails.

## Test obligations

Placeholder ids `CAP-10.n`.

- `CAP-10.3 (concurrency): concurrent postings to two entities' series are gapless each` (BR-MNY-05 harness, 20 + 20).
- `CAP-10.4: a plan line whose charge head defaults to another route is refused (422)`.
- `CAP-10.5: an entity change on route A returns ENTITY_CHANGE_PENDING for postings on route B until effective`.
- `CAP-10.6: the webhook for entity B's credential resolves to entity B's payment` (ADR-0016).
- `CAP-10.7: bil.multi_route cannot be enabled before the contract migration`.
- `BR-RWA-01 (amended): an invoice carries the entity effective on its issue date for its route`.
- Isolation: route and entity rows of tenant A are invisible to B (404).

## Open questions and rulings needed

- OQC-07: BR-RWA-01/03 amendment wording. Owner and BRD revision.
- Is a per-route posting gate needed at launch of CAP-10? Proposed: no; measure first.
- The CA confirms that series per entity per FY meet invoice-numbering rules when two entities share one GSTIN.
  ADR-0015 OQ-69's prefix rule already handles a shared registration.

## Links

- R2 §4 (c), R2-F02, F05: [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- Binding: [ADR-0015](../../../../adr/0015-receivables-ledger-credit-and-posting-gate.md), [ADR-0016](../../../../adr/0016-payment-webhook-ingestion-and-tenant-resolution.md), [ADR-0008](../../../../adr/0008-sequential-numbers-vs-public-identifiers.md)
- Schema deltas V1, V2: [../schema-deltas.md](../schema-deltas.md)
