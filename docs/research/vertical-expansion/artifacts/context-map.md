# Context map: current and proposed

2026-12-13 · research artifact · **Proposed, not binding.** Current contexts follow CLAUDE.md §3 and ADR-0002. The
proposed additions follow [R2 §3](../reviews/R2-architecture.md) as accepted in [03](../03-cross-functional-review.md),
and the ADR drafts in [adr-drafts/](adr-drafts/README.md).

Coupling rules that bind every row (CLAUDE.md §5, ADR-0005):

- Each context touches only its own schema. There are no cross-schema FKs, joins or views.
- Synchronous calls go **only** through the target's `packages/application/<ctx>/src/public.ts`.
- Published queries are read-only, batched (id lists) and may be stale. Published commands are idempotent, run in the
  callee's transaction, and their failure is tolerated by the caller.
- Every "because X happened" side effect is an outbox event, named `<context>.<aggregate>.<event>.v<n>`. Changes are
  additive. A breaking change is a `.v<n+1>` published alongside for one release.
- No synchronous chain is longer than one hop.
- **Partner-facing events** are a separate contract, `ext.<aggregate>.<event>.v<n>`, owned by `integrations` (VX-16).
  Internal events are never exposed.

## 1. Current contexts (built or in build, branch `i7-communications`)

Published queries and commands are taken from each `public.ts`. Events are the types in `packages/contracts/src/events`.

| # | Context (schema) | Owns | Published queries / commands today | Outbox events today |
|---|---|---|---|---|
| 1 | tenancy (`tenancy`) | tenant, plan, template, property, modules, terminology, settings, flags | `TenancyQueries`: `getPlanLimits`, `getTenantSettings`, `getTenantBrief`, `getProperties`, `isModuleEnabled`, `getFlags`, `getBillingProfile`, `getEnabledChannels`, `getPropertyMessagingFacts` | — |
| 2 | identity (`identity`, global user) | user, role assignment, invitation, OTP, session, device | `IdentityQueries`: `resolveActor`, `countActiveStaff`, `personSubjectId`. `IdentityCommands`: `inviteFirstTenantAdmin` | `identity.notification.requested.v1` |
| 3 | property-registry (`property_registry`) | structure, unit types, units, parking, allotment runs | `PropertyRegistryQueries`: `getUnitTypes`, `getUnitFacts`, `getStructureAncestry`, `getParkingAllotments`, `countUnits`, `unitsExist`, `unitIdsByCodes` | — |
| 4 | residency (`residency`) | member, occupancy, join requests, family invitations | `ResidencyQueries`: `getOccupanciesOverlapping`, `getPrimaryOccupants`, `getMembers`, `getBillableMembers`, `activeUnitIdsForUser`, `occupantsOfUnit`, `countMembers`, `bookingEligibility`, `memberIdForUser`, `memberIdsForUsers`, `consumerFactsForUser`, … `ResidencyCommands`: `linkInvitedMember` | `residency.member.created.v1`, `residency.notification.requested.v1` |
| 5 | bookings (`bookings`) | amenity, schedule, price rules, holds, bookings, deposits | `BookingNoticeDisplayQueries` (communications display facts) | `bookings.booking.{created,approved,confirmed,rejected,cancelled,expired,completed}.v1`, `bookings.amenity.closed.v1`, `bookings.deposit.released.v1`, `bookings.notification.requested.v1` / `.v2` |
| 6 | receivables (`receivables`), **one context by design** | entities, credentials, charge heads, plans, runs, invoices, payments, allocations, accounts, ledger, credit, series, receipts | `AccountStandingQuery` (BR-BKG-06), `AdvanceCreditQuery`, `UnitInvoiceQuery`, `BookingChargeQuery`, `BookingSettlement` (paid-booking saga consumer) | `receivables.invoice.{posted,cancelled}.v1`, `receivables.payment.{succeeded,failed,reversed}.v1`, `receivables.cheque.bounced.v1`, `receivables.receipt.{issued,cancelled,rendered}.v1`, `receivables.settlement.unmatched.v1`, `receivables.statement.requested.v1`, `receivables.collecting-entity.changed.v1`, `receivables.notification.requested.v1` |
| 7 | communications (`communications`) | templates, rules, messages, preferences, delivery log, metering | `NotificationQuotaQuery`, `SecretMessageCommand` | `communications.message.queued.v1`, `communications.notification.requested.v1` |
| 8 | reporting (`reporting`) | read models only (`<schema>.rpt_*` views, I8) | — | — |
| — | audit (shared module, `audit`) | append-only audit log, crypto-shredding | `AuditRecorder` (same-transaction writer) | — |

## 2. Proposed changes to current contexts

| Context | New or changed ownership | New published queries / commands | New outbox events | ADR |
|---|---|---|---|---|
| tenancy | Template `available` flag; settings read from the copy; typed settings; module codes for the new contexts; property group (W6) | `getProperties.hasUnits` from the copy (behaviour fix) | `tenancy.property.settings-changed.v1` (so contexts holding projections can refresh) | VX-01, VX-02 |
| identity | Roles as data; node scope; grant expiry; SSO connections; SCIM; service accounts | `IdentityQueries.permissionsFor(userId, tenantId, propertyId)` (version-keyed). `IdentityCommands.revokeSessionsFor(userId, reason)` | `identity.role_assignment.{granted,revoked,expired}.v1`, `identity.user.deprovisioned.v1` | VX-17 |
| property-registry | Kind lookups with flags; parent-cycle guard; `unit.inventory_mode` (two-phase switch) | `PropertyRegistryQueries.unitKinds()`, `unitsByFlags(flags)`, `inventoryModeOf(unitIds)` | `property-registry.unit.inventory-mode-changed.v1` | VX-02, VX-14 |
| residency | Dependents; `person_relationship`; occupancy and relationship kind lookups; **consent ledger** (owner); member attributes; majority transition; inventory-mode projection | `relationshipsOf(memberIds)`, `consentFor(memberIds, purpose)`, `occupancyKinds()`, `hasFutureOccupancy(unitIds)`. Commands: `createOccupancyFromOffer(offerId, …)` (idempotent on offer id) | `residency.relationship.{created,restricted,ended}.v1`, `residency.consent.{given,withdrawn}.v1`, `residency.member.majority-reached.v1`, `residency.occupancy.{started,ended}.v1` | VX-02, VX-03, VX-04, VX-13 |
| bookings | Night time model; booker kinds; series; composite; inventory-mode projection; occupancy kinds as **opaque codes** | `BookingsQueries.hasFutureCommitments(unitIds)` | `bookings.series.{created,conflict_reported}.v1` | VX-14 |
| receivables | Collection routes; account (party, route); billing profile; schedules and stored periods; tax treatment and document kind; payment groups; deposits, refunds, credit notes; TDS settlements; payer; rating bases; effective-dated assignments | `AccountStandingQuery` across routes; `accountsExist(propertyId)`; `activeAssignmentsFor(agreementIds)` (lease reconciliation) | `receivables.refund.{approved,paid,failed}.v1`, `receivables.credit-note.posted.v1`, `receivables.deposit.{held,released}.v1`, `receivables.payment_group.{captured,reversed}.v1`, `receivables.tds.settled.v1`, the existing `receivables.collecting-entity.changed.v1` gains an additive `routeId` field (`packages/application/receivables/src/events.ts:5`) | VX-05 to VX-11 |
| communications | Enforces consent at fan-out **and** dispatch; tracking off for minors; recipients via relationships | — (consumes `residency.consent.withdrawn.v1` → `queued → cancelled`) | — | VX-04 |
| reporting | New `rpt_*` views per context (route and schedule dimensions; aggregate-only for eligibility flags) | — | — | VX-18 |

## 3. Proposed new contexts

| Context (schema) | Owns | Published queries / commands | Outbox events | Consumes | ADR | Wave |
|---|---|---|---|---|---|---|
| leasing (`leasing`) | Agreement lifecycle: term, lock-in, notice, renewal, escalation calendar, deposit terms. **Never posts** | `LeasingQueries.agreementsFor(unitIds)`, `activeAgreements(propertyId)` | `leasing.agreement.{activated,escalation_due,renewed,notice_given,ended,terminated}.v1` | `receivables.invoice.posted.v1` (display only) | VX-12 | W3a |
| allocation (`allocation`) | Rounds, pools (coded flags), applications, preferences, roommate groups, offers, waitlists. Pure seeded library | `AllocationQueries.offersFor(memberIds)` | `allocation.round.{drawn,confirmed}.v1`, `allocation.offer.{made,accepted,lapsed,conflicted}.v1` | `residency.occupancy.ended.v1` (free beds) | VX-13 | W4 |
| compliance (`compliance`) | Permit, certificate, licence and inspection register; evidence; bio-medical waste log | `ComplianceQueries.expiringItems(propertyId, window)` | `compliance.item.{expiring,expired,renewed}.v1` | — | VX-15 | W5 |
| maintenance (`maintenance`) | Helpdesk tickets, assets, PPM, work orders, technician assignment, SLA, vendor directory | `MaintenanceQueries.openTicketsFor(unitIds)` | `maintenance.ticket.{opened,assigned,resolved,recharge_requested}.v1`, `maintenance.work_order.{due,completed}.v1` | `ext` inbound HIS codes (through the API) | VX-15 | W5 |
| visitors (`visitors`) | Visitor and attendant passes (never below building), authorised pickups, gate events. Short retention | `VisitorQueries.activePasses(propertyId)` | `visitors.pass.{issued,checked_in,checked_out,expired,revoked}.v1` | `residency.relationship.restricted.v1` (revoke pickups) | VX-15 | W5 |
| integrations (`integrations`) | Partner subscriptions, signing secrets, deliveries, DLQ, replay. The `ext.*` contract | `IntegrationQueries.subscriptionHealth(tenantId)` | `integrations.subscription.disabled.v1`, `integrations.delivery.dead-lettered.v1`; partner side `ext.*.v1` | Selected internal events (mapped, ids only) | VX-16 | W4 |

Every new context has its own module code, schema, `outbox_event` / `inbox_event` / `idempotency_key`, RLS FORCE and
common columns. It references other contexts by UUID only.

## 4. Named flows added

| Flow | Steps | Truth and arbiter |
|---|---|---|
| **Lease to billing** (choreographed) | `leasing.agreement.activated.v1` → Receivables creates the effective-dated assignment and deposit demand; residency opens the `lessee` occupancy → `escalation_due` → Receivables changes the plan line → `ended` / `terminated` → Receivables ends the assignment and starts deposit release; residency ends the occupancy | Receivables for money; nightly reconciliation alerts, never auto-corrects |
| **Allotment** | Round drawn (pure library, stored seed) → offer made → accept → residency `createOccupancyFromOffer` (idempotent) → on conflict `allocation.offer.conflicted.v1` → next waitlisted | Residency occupancy exclusion (`0011:56-59` + S3) |
| **Grouped payment** | Group order (N accounts, one route) → verified capture → one transaction posts N payments, N receipts → `receivables.payment-group.captured.v1` + N × `receivables.payment.succeeded.v1` | Gateway webhook (non-negotiable 9) |
| **Refund (money out)** | Requested → approved (three-way SoD; `refund_reserved`) → initiated (gateway refund on the customer's credential, or a customer bank transfer) → `paid` only on a verified gateway webhook or a confirmed bank line (D13) | Gateway or bank confirmation; **PropSquare never moves money** |
| **Consent withdrawal** | `residency.consent.withdrawn.v1` → communications cancels the subject's queued non-transactional messages; dispatch re-checks `consentFor` | Residency ledger |
| **Inventory-mode switch** | Registry `occupiable → switching` (event) → bookings and residency projections freeze → registry checks `hasFutureCommitments` and `hasFutureOccupancy` → `bookable` (event) or 409 `INVENTORY_COMMITTED` | Each context's own constraint; nightly cross-check |
| **Rechargeable damage** | `maintenance.ticket.recharge-requested.v1` → Receivables **drafts** an ad-hoc invoice → staff post | Receivables |
| **Partner webhook** | Internal event → `integrations` inbox → map to `ext.*` (allowlist-checked) → signed delivery, SSRF-guarded → retry, DLQ, replay | Outbox (Postgres) |

## 5. Diagram

Solid arrows are outbox events (asynchronous). Dashed arrows are published queries or commands (synchronous, one hop).
New contexts are shaded.

```mermaid
flowchart LR
  classDef new fill:#eef6ee,stroke:#3a7d44,stroke-width:1px;
  classDef core fill:#eef1f8,stroke:#3b5b92,stroke-width:1px;

  TEN[tenancy]:::core
  IDN[identity]:::core
  REG[property-registry]:::core
  RES[residency<br/>+ relationships<br/>+ consent ledger]:::core
  BKG[bookings]:::core
  RCV[receivables<br/>one context]:::core
  COM[communications]:::core
  RPT[reporting<br/>read models]:::core
  AUD[(audit<br/>shared module)]:::core

  LEA[leasing]:::new
  ALC[allocation<br/>+ pure seeded lib]:::new
  CMP[compliance]:::new
  MNT[maintenance<br/>helpdesk + PPM + vendors]:::new
  VIS[visitors]:::new
  INT[integrations<br/>ext.* contract]:::new
  PARTNER([ERP / HIS / SIS partners])

  %% synchronous published queries and commands (one hop)
  BKG -.->|AccountStanding| RCV
  BKG -.->|bookingEligibility, occupancyKinds| RES
  RCV -.->|unit facts, ancestry, parking| REG
  RCV -.->|primary occupants, relationshipsOf| RES
  RCV -.->|getProperties, billing profile| TEN
  COM -.->|consentFor, relationshipsOf| RES
  ALC -.->|createOccupancyFromOffer| RES
  ALC -.->|unitsByFlags| REG
  REG -.->|hasFutureCommitments| BKG
  REG -.->|hasFutureOccupancy| RES
  RES -.->|revokeSessionsFor| IDN

  %% asynchronous outbox events
  RCV -->|receivables.payment.succeeded.v1| BKG
  BKG -->|bookings.booking.*.v1| RCV
  LEA -->|leasing.agreement.*.v1| RCV
  LEA -->|leasing.agreement.activated/ended.v1| RES
  ALC -->|allocation.offer.*.v1| COM
  RES -->|residency.consent.withdrawn.v1| COM
  REG -->|unit.inventory_mode_changed.v1| BKG
  REG -->|unit.inventory_mode_changed.v1| RES
  MNT -->|ticket.recharge_requested.v1| RCV
  CMP -->|compliance.item.expiring.v1| COM
  RCV -->|*.notification.requested.v1| COM
  RCV --> INT
  BKG --> INT
  RES --> INT
  INT ==>|ext.*.v1 signed, ids only| PARTNER
  PARTNER ==>|public API, service accounts| RES

  RPT -.->|rpt_* views only| RCV
  AUD ~~~ RCV
```

## 6. Ownership summary (who decides what)

| Question | Owner | Never |
|---|---|---|
| Who may see a person's financials | Receivables use case, using residency relationships (query) | Identity, or client-side hiding |
| Who is a guardian, sponsor or employer | Residency (institution-created links only) | Self-service join requests |
| Whether a message may be sent | Communications, at dispatch, using residency consent | The sending context |
| What a lease costs | Receivables (effective-dated plan lines) | Leasing |
| Whether a bed is let | Residency occupancy exclusion | Allocation, or bookings for occupiable units |
| Whether a space is bookable or occupiable | Property-registry inventory mode | Either consumer alone |
| Whether a refund is paid | Verified gateway or bank confirmation (D13) | Staff click alone, unless D13 allows it with evidence and a second approver |
| What partners receive | Integrations (`ext.*`, allowlist) | Internal `<context>.*` events |
