# ADR-0002: Bounded contexts and one PostgreSQL schema per context

- Status: Accepted
- Date: 2026-11-21

## Context

BRD section 6 lists fifteen functional modules and section 8 lists about forty core tables in seven
groups. Module-per-section would split data that must change atomically (billing, payments,
receipts, numbering) and merge data with different owners. We need boundaries that follow
consistency and ownership, and that the database can help enforce.

## Decision

Eight bounded contexts, each owning exactly one PostgreSQL schema, plus a shared audit module.

| Context | Schema | BRD modules | Owns |
|---|---|---|---|
| tenancy | `tenancy` | ORG, part of ADM | tenant, plan, property_template, property, property_module, terminology, settings, support sessions |
| identity | `identity` | IAM | user, role_assignment, invitation, OTP, session, device |
| property-registry | `property_registry` | PRP, PRK | structure_node, unit_type, unit, parking_space, parking_serving_tag, parking_entitlement, parking_allotment_run, parking_allotment |
| residency | `residency` | MEM | member, occupancy, primary billing contact, join requests |
| bookings | `bookings` | AMN, BKG | amenity, schedules, blackouts, price rules, cancellation policy, holds, bookings, deposits |
| receivables | `receivables` | BIL, PAY, RCT, RWA-01 | collecting_entity, gateway_credential, charge heads, fee plans, assignments, invoice runs, invoices, payments, allocations, billable_account, ledger, number_series, receipts |
| communications | `communications` | COM | templates, rules, messages, announcements, preferences, delivery log |
| reporting | `reporting` | RPT | read models only |
| audit (shared) | `audit` | ADM-01, ADM-02 | audit_log, append-only, partitioned by month |

Rules:

- A context reads and writes only its own schema. No cross-schema joins, views or foreign keys;
  cross-context references are bare UUIDs.
- Receivables is deliberately one context. BR-MNY-04 (balance equals ledger), BR-MNY-05 (number
  assigned in the posting transaction), BR-PAY-08 (exactly one receipt per payment) and PAY-05
  (bounce reverses allocations and reopens invoices) each require one ACID transaction across
  invoice, payment, allocation, ledger, number series and receipt. `billable_account` lives here,
  not in residency, because it is a ledger.
- `collecting_entity` and `gateway_credential` live in receivables because they determine numbering
  series and gateway routing (BR-RWA-01 to 03).
- Reporting has no business rules. It reads versioned reporting views published by each owning
  context (`<schema>.rpt_*`) and its own materialised views, preferably on a read replica.
- The audit module exposes one `AuditRecorder` port; contexts write audit rows in the same
  transaction as the change. Nothing updates or deletes audit rows.
- Communications is the first extraction candidate; it must never be called synchronously for
  anything a business transaction depends on.
- Association governance (RWA-02 to 06) becomes a ninth context in R1; MVP leaves room but builds
  nothing.
- Each schema has its own `outbox_event`, `inbox_event` and `idempotency_key` tables.

## Consequences

- Positive: ownership is unambiguous; grants and review can be done per schema; extraction of a
  context is a data move of one schema.
- Negative: no cross-context referential integrity in the database. Orphan references are possible
  and are handled by soft delete (BR-ACC-04), archive-instead-of-delete, and consistency checks.
- Negative: data another context needs must be fetched through a published query or snapshotted
  (invoice run), not joined. Reports pay for this with read models.
- Receivables is large. Its internal structure (billing, payments, receipts sub-modules) is
  organised by folders and aggregates, not by further schema splits.

## Alternatives considered

- One schema, module prefixes: rejected; nothing prevents cross-module joins.
- Separate billing, payments and receipts contexts: rejected; forces sagas onto invariants the BRD
  requires to be transactional.
- Database per context: rejected for MVP; cost and no cross-database transaction for audit/outbox.

## Related requirements

Sections 5, 6, 8; BR-MNY-03/04/05, BR-PAY-08, PAY-05, BR-RWA-01/02/03, BR-ACC-04, NFR-02, NFR-12.
