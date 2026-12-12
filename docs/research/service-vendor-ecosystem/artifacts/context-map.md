# Context map: service-vendor ecosystem

2026-12-13 · research artifact · **Proposed, not binding.** BRD §7, the ADRs in `docs/adr/` and
`docs/OPEN_QUESTIONS.md` win on any conflict. Nothing here is built before MVP launch, the BRD revision (W0, report
§12.1) and the owner's approval of an iteration plan (CLAUDE.md §14). **No vendor tables, roles, enums or flags in I8.**

Sources: [01 report](../01-consolidated-report.md) revision 2 (§3 posture P1–P4 and G1–G8, §5 ladder, §6 themes,
§11 map, §12 roadmap); [R2 architecture](../reviews/R2-architecture.md) §3–§7; [R3](../reviews/R3-security-delivery-qa.md)
§3–§6; tracks A–G. It extends the earlier study's map
([../../vertical-expansion/artifacts/context-map.md](../../vertical-expansion/artifacts/context-map.md), below "VX map")
and does not repeat it: everything the VX map says about leasing, allocation, routes, schedules, payer and consent
still applies unless §8 changes it.

Companion artifacts: [schema-deltas.md](schema-deltas.md), [event-and-api-catalogue.md](event-and-api-catalogue.md).

---

## 0. Repository facts this map relies on (verified 2026-12-13)

| Fact | Evidence |
|---|---|
| Event type names are `<context>.<aggregate>.<event>.v<n>` with **kebab-case** segments; underscores are rejected | `packages/contracts/src/events/envelope.ts:8` (`EVENT_TYPE_RE`) |
| Envelope carries `tenantId`, nullable `propertyId`, `aggregateId`, `payload`, `traceparent` | `packages/contracts/src/events/envelope.ts:10-19` |
| Eight module codes today; `ModuleDependencies` has two entries (`parking → structure`, `booking → amenities`) | `packages/domain/tenancy/src/modules.ts:6-15`, `:22-25` |
| `property_module.module_code` has **no CHECK**, so new codes need no migration | `infra/db/migrations/0004_tenancy.sql:98` |
| Staff roles drive staff audiences and seat counts; there is no external-role class | `packages/domain/shared-kernel/src/access/roles.ts:17-23` |
| `role_assignment.role` is a closed CHECK; `TENANT_ADMIN ⇔ property_id IS NULL`; no `expires_at`, no org scope | `infra/db/migrations/0005_identity.sql:104`, `:111` |
| A billable account is exactly one of unit or member | `0030_receivables_ledger.sql:26`, unique per party `:30-33` |
| One live gateway credential per collecting entity | `0046_receivables_gateway_credential.sql:42-43` |
| Collecting entity has no relationship code; one live entity per property | `0029_receivables_foundation.sql:20-46` (`collecting_entity_no_overlap` `:43-45`) |
| `payment.purpose ∈ {invoices, booking}` | `0066_receivables_payment_online_fix.sql:11` |
| Booking exclusion covers `held`, `pending_approval`, `confirmed`, `checked_in` | `0026_bookings_checked_in_blocks.sql:7-9` |
| Booking requires a member (`member_id NOT NULL`) | `0022_bookings.sql:134` |
| Receivables already emits `receivables.invoice.settlement-changed.v1` (cause `credit_reversal` only) | `packages/application/receivables/src/events.ts:30-39` |
| Receivables' `public.ts` exports query and command surfaces side by side (`AccountStandingQuery`, `AdvanceCreditQuery`, `BookingSettlement`, …) | `packages/application/receivables/src/public.ts:3-41` |
| Monthly partitions are created by a `SECURITY DEFINER` function granted only to `ps_system` | `0003_audit.sql:123-146` |

---

## 1. Diagram

Solid arrows are synchronous calls to a published **query** (`public.ts`, read-only, may be stale). Dashed arrows
are **outbox events** (at-least-once, unordered, consumer inbox). New contexts are shaded. No arrow from a vendor-side
context points at Receivables commands (guard G1–G3).

```mermaid
flowchart LR
  classDef new fill:#e8f1ff,stroke:#3a6fd8,stroke-width:2px;
  classDef later fill:#f3f3f3,stroke:#999,stroke-dasharray:4 3;
  classDef ext fill:#fff7e6,stroke:#d88a00;

  subgraph Existing["Existing contexts (MVP)"]
    TEN[tenancy]
    IDN[identity]
    REG[property-registry]
    RES[residency]
    BKG[bookings]
    RCV[receivables]
    COM[communications]
    RPT[reporting]
    AUD[(audit module)]
  end

  subgraph New["New contexts (post-launch, BRD revision required)"]
    VEN["vendors<br/>(+ procurement module)"]:::new
    EOP["estate-ops<br/>(permits, work orders,<br/>statutory register)"]:::new
    VIS["visitors<br/>(pass holders, passes,<br/>gate events, mailroom)"]:::new
    INT["integrations<br/>(partner connections,<br/>ext.* contract)"]:::new
    LSE["leasing (later)"]:::later
  end

  PART["Partners<br/>(aggregators, AMR/EV,<br/>lockers, Tally/Zoho)"]:::ext

  %% synchronous published queries (read-only)
  EOP -->|AccountStandingQuery<br/>query-only public.ts| RCV
  EOP -->|ResidencyQueries.ownerOf / occupantsOfUnit| RES
  EOP -->|VendorQueries.approvalOf| VEN
  VIS -->|occupantsOfUnit| RES
  VIS -->|VendorQueries.approvalOf| VEN
  VEN -->|EstateOpsQueries.workOrdersCompleted| EOP
  VEN -->|VisitorQueries.attendanceCounts| VIS
  BKG -->|AccountStanding existing| RCV
  ALL1[[every context]] -->|isModuleEnabled / settings| TEN
  ALL2[[every context]] -->|resolveActor / permissionsFor| IDN

  %% outbox events
  EOP -. permit.requested / approved / cancelled .-> BKG
  BKG -. booking.created / rejected / cancelled (originRef) .-> EOP
  EOP -. permit.approved / deposit-decided .-> RCV
  RCV -. invoice.settled / reopened, deposit.held / released .-> EOP
  EOP -. permit.activated / suspended / closed .-> VIS
  VEN -. vendor.suspended, property-approval.revoked .-> VIS
  VEN -. bill.recharge-requested .-> RCV
  EOP -. ticket.recharge-requested .-> RCV
  VEN -. notification.requested .-> COM
  EOP -. notification.requested .-> COM
  VIS -. notification.requested / parcel.received .-> COM
  IDN -. role-assignment.expired .-> VEN
  INT -. pass-request.received .-> VIS
  INT -. partner-event.received (readings) .-> RCV
  VEN -. vendor.* / contract.* .-> INT
  VIS -. pass.issued / revoked (ids) .-> INT
  LSE -. agreement.activated / escalation-due .-> RCV
  PART <-->|signed webhooks / ext.* deliveries| INT

  %% reporting
  VEN -. rpt_* views .-> RPT
  EOP -. rpt_* views .-> RPT
  VIS -. rpt_* views aggregate only .-> RPT
```

---

## 2. Contexts after the change (12 now, 13 with `leasing`)

| # | Context | PG schema | Package suffix | Status | Owns (summary) |
|---|---|---|---|---|---|
| 1 | tenancy | `tenancy` | `tenancy` | extend | Module codes `permits`, `vendors`, `gate`, `mailroom`, `vendor_income`, `metering`, `procurement`, `integrations`; sub-feature flags; retention-class platform seeds as settings |
| 2 | identity | `identity` | `identity` | extend | `ExternalRoles` (`VENDOR_ADMIN`, `VENDOR_SUPERVISOR`), `GATE_DEVICE` credential kind, `role_assignment.subject_org_id`, `expires_at`, MFA for users with grants in 2+ tenants, `user.suspended_at` (platform) |
| 3 | property-registry | `property_registry` | `property-registry` | unchanged by this study | Units of kind `other` remain the space inventory for kiosks, rack rooms, bays (VX R1 lookups are a prerequisite for flags) |
| 4 | residency | `residency` | `residency` | unchanged by this study | Member, occupancy, consent ledger (VX S4 is a prerequisite for promotional consent and children's controls) |
| 5 | bookings | `bookings` | `bookings` | extend | Booker kinds incl. `vendor`, `approval_source`, origin keys, vendor caps, stalls/bays |
| 6 | receivables | `receivables` | `receivables` | extend | Vendor party accounts, relationship code on entities, recipient snapshot, line shape (quantity/rate/tax treatment), deposit liability (VX-10a), credit notes, TDS settlements, meters/readings/tariffs, origin keys, settled/reopened events |
| 7 | communications | `communications` | `communications` | extend | `promotional` category and consent purpose, organisation recipients, interest lists |
| 8 | reporting | `reporting` | `reporting` | extend | Reads new `vendors.rpt_*`, `estate_ops.rpt_*`, `visitors.rpt_*` (aggregate, cohort-suppressed) |
| 9 | **vendors** | `vendors` | `vendors` | **new** | Vendor organisation (tenant), property approval, categories/document types (NULL-tenant platform rows + tenant overrides), organisation documents, related-party flag (P4), suspension with due process, display-only payment handle, ratings (later); **procurement module**: contracts/AMC, request → quote → award, PO, vendor-bill register, three-way match, TDS/RCM flags, principal-employer checklist, capex project, export batches |
| 10 | **estate-ops** | `estate_ops` | `estate-ops` | **new** | Permit process manager (move, renovation, interior, tenant move-in, facade, EV charger, CCTV, technician, shoots, camps), permit rules, approvals, inspections/evidence, tickets, work orders, assets, PPM, statutory register, waste/BMW logs, transport compliance, connectivity evidence |
| 11 | **visitors** | `visitors` | `visitors` | **new** (BRD R2) | `pass_holder` (the only worker person record), household links, passes, gate devices, gate events (partitioned), attendance (incl. own-staff shifts), delivery pre-approval, mailroom/parcels, restrictions, owner-delegate viewing passes |
| 12 | **integrations** | `integrations` | `integrations` | **new** (VX-16) | Tenant-scoped partner connections (secret per connection), inbound projections, `ext.*` contract, outbound subscriptions, deliveries, DLQ, deep-link directory |
| 13 | leasing | `leasing` | `leasing` | later (VX-12) | Licence and concession agreements, escalation calendars; publishes schedules, never posts |
| — | audit (shared) | `audit` | `platform` | unchanged | Every write in the new contexts calls `AuditRecorder` in the same transaction |

Note on naming: the context, the package suffix and the event context segment are `estate-ops` (kebab-case,
allowed by `EVENT_TYPE_RE`); the PostgreSQL schema is `estate_ops` (an identifier). The same split already exists for
`property-registry` / `property_registry`.

---

## 3. Relationships

U = upstream (supplier of the fact), D = downstream. "Q" = synchronous published query; "E" = outbox event;
"C" = published command (idempotent, callee's own transaction). Every new query is batch-shaped (id lists, no N+1).

| # | Upstream (U) | Downstream (D) | Kind | Contract | Purpose | Failure behaviour of D |
|---|---|---|---|---|---|---|
| 1 | receivables | estate-ops | Q | `AccountStandingQuery.standingOf(parties[])` from the **query-only** `public.ts` (G2) | Dues check before move-out NOC / permit approval (snapshot stored on the permit) | Permit stays `requested`; staff may record an override reason (pattern of `0107`) |
| 2 | residency | estate-ops | Q | `ResidencyQueries.occupantsOfUnit`, new `ownersOfUnits(unitIds)` | Owner consent for a tenant move-in; requester is an occupant | 422 `NOT_UNIT_OCCUPANT` |
| 3 | vendors | estate-ops | Q | new `VendorQueries.approvalOf(vendorIds, propertyId, on)` | Contractor on a permit / work order is approved and in validity | Permit records the contractor as free text; badge withheld |
| 4 | estate-ops | bookings | E | `estate-ops.permit.requested.v1`, `.approved.v1`, `.cancelled.v1` | Create / approve / cancel the permit-linked lift or bay booking (`approval_source = permit`, origin key) | Bookings replies `bookings.booking.rejected.v1` (slot taken) |
| 5 | bookings | estate-ops | E | existing `bookings.booking.{created,pending-approval,approved,rejected,cancelled}.v1` with additive `originContext`/`originRef` | Permit step `booking` advances or goes `needs_reschedule` | Permit re-reads state (ADR-0006 handler rule) |
| 6 | estate-ops | receivables | E | `estate-ops.permit.approved.v1` (fee + deposit demand), `estate-ops.permit.deposit-decided.v1`, `estate-ops.ticket.recharge-requested.v1` | Receivables **drafts** (or auto-posts per its own stored setting) invoices under origin keys `(estate-ops, permitId, fee|deposit)` | Receivables owns the decision; G4 effect class `draft_or_autopost_by_receivables_rule` |
| 7 | receivables | estate-ops | E | new `receivables.invoice.settled.v1`, `receivables.invoice.reopened.v1`, `receivables.deposit.held.v1`, `.released.v1` | Permit activation waits for the deposit invoice to settle; a bounce suspends the permit | Liveness sweeper alerts on SLA breach |
| 8 | estate-ops | visitors | E | `estate-ops.permit.{activated,suspended,completed,closed,cancelled}.v1` (with `permitVersion`) | Issue / revoke crew and goods passes keyed `(origin_ref = permitId, kind)` | Visitors ignores versions ≤ last applied |
| 9 | vendors | visitors | E | `vendors.vendor.suspended.v1`, `vendors.property-approval.revoked.v1`, `.granted.v1` | Revoke or re-allow passes of the vendor's pass holders | Pass remains; guard sees "vendor not approved" at check |
| 10 | residency | visitors | Q | `occupantsOfUnit`, `memberIdForUser` | Household link authority, pre-approvals | 403 |
| 11 | vendors | visitors | Q | `VendorQueries.approvalOf` | Supervisor pass request for an approved vendor only | 422 `VENDOR_NOT_APPROVED` |
| 12 | visitors | vendors | Q | new `VisitorQueries.attendanceCounts(vendorId, propertyId, period)` (counts only) | Three-way match of contract-staff bills | Bill stays `captured`, match `pending` |
| 13 | estate-ops | vendors | Q | new `EstateOpsQueries.workOrdersCompleted(ids)` | Three-way match for per-visit bills | as above |
| 14 | vendors | receivables | E | `vendors.bill.recharge-requested.v1` | Recharge a vendor cost to residents: Receivables drafts an ad-hoc invoice or levy run | G4 class `draft_or_autopost_by_receivables_rule` |
| 15 | vendors | receivables | E | `vendors.vendor.registered.v1` (vendor_income only) | Receivables may open a vendor-party account on first billable use (assignment only) | G4 class `assignment_only` |
| 16 | leasing (later) | receivables | E | `leasing.agreement.{activated,escalation-due,ended}.v1` | Effective-dated plan assignments on vendor accounts | VX map "Lease to billing" |
| 17 | identity | vendors, visitors | E | `identity.role-assignment.{granted,revoked,expired}.v1`, `identity.user.suspended.v1` | Vendor-supervisor access to vendor workspace ends with the grant | Reads 404 after expiry |
| 18 | integrations | visitors | E | `integrations.pass-request.received.v1` (ids + opaque partner request id; PII goes straight to `visitors` command, never to the integrations raw store) | Aggregator delivery pre-approval requests | Household confirmation required |
| 19 | integrations | receivables | E | `integrations.partner-event.received.v1` of kind `meter-reading` (`*Qty`, `*Units` only) | AMR reading import | Readings `flagged` on anomaly |
| 20 | vendors, estate-ops, visitors | communications | E | `<ctx>.notification.requested.v1` (existing pattern, ADR-0018); handover codes via `SecretMessageCommand` (C) | Notices, document-expiry reminders, parcel arrival | Communications applies consent and preferences at dispatch |
| 21 | vendors, visitors, estate-ops | integrations | E | selected internal events mapped to `ext.*` (ids only, allowlist) | Outbound partner subscriptions | DLQ + replay |
| 22 | tenancy | all | Q | `isModuleEnabled`, `getFlags`, settings | 403 `MODULE_DISABLED` on every new endpoint | — |
| 23 | new contexts | reporting | view | `vendors.rpt_*`, `estate_ops.rpt_*`, `visitors.rpt_*` (versioned, aggregate) | Scorecards, gate analytics with cohort suppression | — |

**Not a relationship (forbidden):** vendors / visitors / integrations → any Receivables command; estate-ops →
`public-commands.ts`; any vendor-side context → `PaymentGateway.createOrder` (G5); receivables → vendors writes.

---

## 4. Ownership rules (who decides what)

| Question | Owner (single arbiter) | Never |
|---|---|---|
| Who a worker is (name, trade, verification status) | `visitors.pass_holder` | `vendors` (no `vendor_worker` table, R2-F04) |
| Who a vendor organisation is, and whether it is approved at a property | `vendors.vendor` + `vendors.property_approval` | identity, visitors |
| Whether a person may enter now | visitors (pass validity, restrictions, permit version) | Account standing (essential-access rule; no rule kind can reference standing, T-V19) |
| Whether a household's dues block a permit | estate-ops, using Receivables' `AccountStanding` snapshot at approval | The gate |
| Whether a lift slot is taken | bookings exclusion constraint (`0026:7-9`) | estate-ops |
| Whether a permit fee or deposit exists and what it costs | receivables (drafted from the permit event, priced by charge head / plan) | estate-ops (sends only ids and rule codes) |
| Whether the deposit is paid | receivables (`invoice.settled`; cheques: `realisation = final` unless the owner setting allows "subject to realisation") | estate-ops' own reading of payments |
| What a vendor bill says and whether it is matched | vendors procurement module (`recorded_*_minor`) | receivables |
| Whether a vendor bill was paid | **A human, recording an external reference** (`recorded_paid_at`, `external_ref`) | PropSquare; no gateway, payout or bank API |
| What a resident is billed for a utility | receivables (meter readings snapshotted by the run, tariffs as data) | integrations (delivers readings only) |
| Who may act for a vendor | identity grant with `subject_org_id` and `expires_at` | vendors (holds no credentials) |
| What partners receive | integrations (`ext.*` allowlist, ids only) | Internal `<context>.*` types |
| Who may approve | the context that persists the approval, using the pure `shared-kernel/approval` policy (maker-checker, quorum, thresholds as data) | A shared approval context (R2-F18) |

---

## 5. What each context never does

| Context | Never |
|---|---|
| vendors | Stores worker person records; creates gateway orders; writes Receivables; takes a `number_series` row; stores amounts other than `recorded_*_minor`; returns bank details (write-only, export only); ranks for pay; lets a vendor broadcast to residents |
| estate-ops | Posts money; issues passes; edits bookings directly (only events); reads balances (only a standing flag snapshot); stores worker PII (crew count and contractor org only) |
| visitors | Shows health reasons or sensitive trades to guards (`sensitive` category → "personal visitor"); stores links below building level for sensitive visits; keys any rule on account standing; holds balances or amounts; stores Aadhaar numbers or face templates; places child names on passes |
| integrations | Stores PII outside the allowlist (allowlist gains `*Qty`, `*Units`); exposes internal event types; holds a `ps_system` pool on the webhook path; pushes names or photos to partners (interop is consented pull-by-id with a DPA) |
| receivables | Accepts consumer→vendor money; makes a vendor a collecting entity; widens `payment.purpose`; posts from another context's command |
| bookings | Lets a non-permit actor approve a permit-linked booking |
| identity | Counts `ExternalRoles` as staff (audiences, `countActiveStaff`, plan seats) |
| communications | Sends vendor-authored broadcasts; sends promotional messages without the separate consent purpose |
| leasing | Posts invoices |
| reporting | Reads base tables; shows category-level analytics for sensitive categories; returns cohorts below threshold |

---

## 6. Module codes and `ModuleDependencies`

Proposed append to `packages/domain/tenancy/src/modules.ts:6-15` and `:22-25`. No migration
(`0004_tenancy.sql:98`). All off by default per property. **A flag may turn a feature off, never a control.**

```ts
export const ModuleCodes = [
  'structure', 'parking', 'members', 'amenities', 'booking', 'billing', 'communications', 'reports',
  // service-vendor ecosystem (post-launch, BRD revision)
  'permits',        // estate-ops permits (PMT)
  'vendors',        // vendor and compliance register (VND)
  'procurement',    // vendors procurement module (PRC)
  'gate',           // visitors passes, gate events, attendance (VIS)
  'mailroom',       // visitors parcels (MLR)
  'vendor_income',  // receivables vendor-party billing (VND/BIL)
  'metering',       // receivables meters, readings, tariffs (MTR)
  'integrations',   // partner connections (VX-16)
] as const;

export const ModuleDependencies = {
  parking: ['structure'],
  booking: ['amenities'],
  permits: ['structure', 'members', 'booking', 'billing'],   // lift slot + fee/deposit (R2-F20)
  procurement: ['vendors'],
  gate: ['structure', 'members'],
  mailroom: ['structure', 'members'],                         // see note
  vendor_income: ['vendors', 'billing'],
  metering: ['structure', 'billing'],
  // integrations: none (sub-features gate on the target module)
};
```

| Sub-feature flag (off by default) | Requires module | Enabling precondition |
|---|---|---|
| `gate.offline_queue` | gate | V9 ruling + ADR (signed tokens) |
| `gate.worker_photo` | gate | Consent notice in the worker's language; EXIF stripping live |
| `gate.aggregator_requests` | gate, integrations | Partner connection active |
| `vendors.ratings` | vendors | V8 ruling, moderation SOP |
| `vendors.individual_documents` | vendors | Counsel; AV scan pipeline |
| `vendors.cross_tenant_copy` | vendors | ADR for the `ps_system` copy-on-consent path |
| `metering.adapters` | metering, integrations | Adapter contract tested |
| `bil.vendor_party` (receivables) | vendor_income | Every pod runs the release that added `vendor_id` (schema-deltas RV-01) |
| `permits.subject_to_realisation` (setting, not flag) | permits | Owner setting; default false |

**Disabling rules (new).** `moduleDependencyIssues` checks only dependencies. Add a use-case check: disabling
`permits`, `billing` or `booking` while a permit is `approved`/`active` or a deposit is held answers 409
`MODULE_IN_USE` (R2-F20). Disabling `gate` revokes nothing silently: passes stay recorded and the API answers 403
`MODULE_DISABLED`.

Note (deviation from R2-F20): R2 says "mailroom requires visitors". Visitors is the *context*; its *module* is `gate`.
Many properties run a front-desk mailroom without gate passes, so this map makes `mailroom` depend on `members` and
`structure`, not on `gate`. Owner to confirm.

---

## 7. `ps_system` paths (each enumerates tenants and fans out only)

Rule (CLAUDE.md §6, R2-F19): the `ps_system` part lists tenants (and properties) and enqueues one job per tenant with
`tenantId`/`propertyId`; the per-tenant work runs as `ps_app` inside a transaction that first sets
`app.tenant_id`/`app.property_id`. Each path gets an isolation test (R3 §6.2) and is named in the worker composition.

| # | Path | Schedule | Fan-out job (runs as `ps_app`) | Notes |
|---|---|---|---|---|
| S1 | Vendor document expiry | daily | `vendors.document-expiry` per tenant → `vendors.document.expiring.v1` / `.expired.v1` | Lead times as settings |
| S2 | Contract renewal due | daily | `vendors.contract-renewal` per tenant | procurement only |
| S3 | Grant expiry | hourly | `identity.grant-expiry` per tenant → `identity.role-assignment.expired.v1` | `expires_at` required for `ExternalRoles` |
| S4 | Pass expiry and revocation sweep | every 15 min | `visitors.pass-expiry` per property | Revocation-delta feed for gate devices is per property |
| S5 | Permit liveness / SLA | hourly | `estate-ops.permit-liveness` per tenant | Alerts on permits stuck in a waiting step |
| S6 | Register-item expiry (statutory register) | daily | `estate-ops.register-expiry` per tenant | |
| S7 | Retention sweeper for the new classes (R3 §4) | daily | `<ctx>.retention` per tenant: shred keys, delete objects, hard-delete non-financial rows | Never touches financial rows (NN 6) |
| S8 | Gate-event partitions | monthly | — (DDL) | `visitors.ensure_partitions()` / `drop_expired_partitions()` as `SECURITY DEFINER`, executable by `ps_system` only — the `audit.ensure_partitions` pattern (`0003_audit.sql:123-146`) |
| S9 | Unmatched partner callbacks re-match | every 15 min | per tenant re-match on `ps_app`, then alert on what is still unmatched | Same shape as the I7 messaging fix (commit `25af4d6a`); only for platform-level partners echoing our opaque reference |
| S10 | Cross-tenant vendor copy-on-consent (`vendors.cross_tenant_copy`) | on request | reads tenant A's consented public facts, writes tenant B | **The only path that moves data across tenants.** ADR required; two-tenant isolation test plus a negative test without consent (R3 §6.2) |
| S11 | Outbox relay (existing) | continuous | — | New schemas join automatically; relay is already `ps_system` |
| S12 | Nightly reconciliation (existing, extended) | nightly | per tenant | Extended to the deposit cache and TDS settlements (schema-deltas §R) |

**Not `ps_system`:** partner webhooks (`/webhooks/partners/{provider}/{tenantId}/{connectionId}` resolve the tenant
from the path and run as `ps_app`, ADR-0016 shape); meter-import processing; gate-event batch ingest; Tally/Zoho
export generation.

---

## 8. Changes to the earlier study's map (VX map)

| VX map item | Change here | Why |
|---|---|---|
| VX-15 `maintenance` (with vendor directory), `compliance` | Merged into **`estate-ops`**; vendor directory moves to **`vendors`** | R2-F03: over-split; register subjects are assets |
| VX-15 `visitors` ("never below building", authorised pickups) | Kept and extended: pass holders, household links, mailroom, attendance, gate devices. "Never below building level" now applies to **sensitive-category** passes; household passes need the unit | Track B; R2-F04 |
| VX map module codes `compliance`, `maintenance`, `visitors` | Replaced by `permits`, `gate`, `mailroom` (+ `vendors`, `procurement`, `vendor_income`, `metering`) | One flag per sellable offer |
| VX-05 organisation payer as residency member of kind `organisation` | **Vendor is its own party kind** in Receivables (`billable_account.vendor_id`) | R2-F07 (audiences, limits, licensee turnover) |
| VX-06 collection routes | Add `collecting_entity.relationship_code`; vendor never a collecting entity; FEL-G13 "caterer as second collecting entity" moves to L7 (counsel-gated) | R2-F02 |
| VX-10 money-out | Carve out **VX-10a** (deposit liability only: `charge_head.nature`, `deposit_balance_minor`, ledger types). Refunds stay in VX-10 | R2-F13 |
| VX-04 consent | Add consent purpose `promotional` | SVC-14 |
| VX-16 integrations | Tenant-scoped connections (`/webhooks/partners/{provider}/{tenantId}/{connectionId}`); allowlist adds `*Qty`, `*Units` | R2-F17 |
| VX-17 identity | Adds `subject_org_id`, `ExternalRoles`, platform suspend | R2-F05, R2-F06 |
| Event names in VX map with underscores (`identity.role_assignment.granted.v1`, `receivables.credit_note.posted.v1`, `maintenance.ticket.recharge_requested.v1`, `property_registry.unit.inventory_mode_changed.v1`, `tenancy.property.settings_changed.v1`, `residency.member.majority_reached.v1`, `integrations.delivery.dead_lettered.v1`, …) | All become kebab-case (`identity.role-assignment.granted.v1`, `receivables.credit-note.posted.v1`, `estate-ops.ticket.recharge-requested.v1`, `property-registry.unit.inventory-mode-changed.v1`, …) | `EVENT_TYPE_RE` (`envelope.ts:8`), R2-F11 |
| VX map "Rechargeable damage" flow | Producer becomes `estate-ops.ticket.recharge-requested.v1`; vendors adds `vendors.bill.recharge-requested.v1` | Merge |
| Shared approval engine | Pure policy module `packages/domain/shared-kernel/src/approval`; each context persists its own approvals | R2-F18 |
| ADR-0006 "one cross-context flow" premise | Second named flow: the **permit process manager** (orchestrated inside estate-ops, §9) | R2-F10 |

**Prerequisites carried from the VX map** (must land first for the offers that need them): VX-06/VX-05 key (routes,
billing profile) and VX-11 subset for `vendor_income`; VX-07 schedule re-key for `metering`; VX-04 consent ledger for
promotional messages and children's controls; VX-17 roles-as-data for external roles; VX-02 unit-kind lookups for
space inventory flags. See [schema-deltas.md §0](schema-deltas.md#0-prerequisites-from-the-earlier-study).

---

## 9. Named flow added: permit process manager

Orchestrated **inside** estate-ops (the permit holds each step's state in `permit_step`); every cross-context effect
leaves by outbox; every reply arrives by inbox. Full step list: R2 §4. Summary:

| Step | Permit state | Emits | Waits for | Compensation |
|---|---|---|---|---|
| Request | `requested` | `estate-ops.permit.requested.v1` | `bookings.booking.pending-approval.v1` (originRef) or `.rejected.v1` | rejected slot → `needs_reschedule` |
| Approve (maker-checker; standing snapshot on move-out) | `approved` | `estate-ops.permit.approved.v1` | `receivables.invoice.posted.v1` (fee, deposit; originRef) then `receivables.invoice.settled.v1` (deposit) | — |
| Activate | `active` | `estate-ops.permit.activated.v1` | `visitors.pass.issued.v1` (crew, goods) | bounce `receivables.invoice.reopened.v1` → `suspended` → passes revoked |
| Complete / inspect | `completed` → `inspected` | `estate-ops.permit.deposit-decided.v1` | `receivables.deposit.released.v1` | Deductions are ad-hoc invoices settled by credit |
| Close | `closed` | `estate-ops.permit.closed.v1` | — | — |

Ordering: each permit event carries `permitVersion`; consumers store the last applied version per permit and ignore
older ones; handlers re-read current state. Liveness: S5 sweeper. Idempotency: business keys
`(origin_context, origin_ref, origin_purpose)` in bookings, receivables and visitors (R2-F15), not only the inbox event
id, so a v1/v2 dual-publish or re-emission never creates twice.

---

## 10. Inconsistencies found while preparing this map

| # | Where | Issue | Suggested resolution |
|---|---|---|---|
| X1 | R2-F08, R2 §5.4 | Cite `0031_receivables_invoices.sql:96-137` for `invoice_guard`; the live definition is the `CREATE OR REPLACE` in `0095_receivables_booking_invoice.sql:26-…` (also touched by `0037`, `0041`). The finding still holds: the posted-invoice branch lists columns one by one (`0095` `IF OLD.number IS NOT NULL AND (…)`) | Cite `0095:26` as the current guard |
| X2 | R2 §6, report §11 | Propose new `receivables.invoice.settled.v1` and `.reopened.v1`, but `receivables.invoice.settlement-changed.v1` already exists with `state ∈ {posted, partially_paid, paid}` and `cause = credit_reversal` (`events.ts:30-39`) | Either (a) add `settled`/`reopened` as specific, versioned events (this catalogue's choice: clearer consumer contract, ordered by `settlementVersion`), or (b) widen `cause` additively. Decide in the Receivables ADR; do not ship both semantics for one transition |
| X3 | Track D §4.1 | Uses `permits.move.approved.v1` (context `permits`) | Context is `estate-ops`: `estate-ops.permit.approved.v1` with `kindCode = move_in` |
| X4 | Track E §4.2 mess shape M2 | "Caterer is a second collecting entity on the same property" | Contradicts revision 2 P2 / R2-F02. M2 is L7, counsel-gated, not built |
| X5 | R2 §5.4 "Deposit (VX-10a)" | Names ledger type `security_deposit_released`; VX map V6 names `deposit_held`, `refund_*` and advance origin `security_deposit_release`; `0109`/`0111` already use `deposit_released` / origin `deposit_release` for **booking** deposits | Use distinct names that cannot collide with BKG-12: ledger `security_deposit_held`, `security_deposit_released`; advance origin `security_deposit_release` (schema-deltas RV-06) |
| X6 | R2-F20 vs this map | "mailroom requires visitors" | See §6 note |
| X7 | R2 §3 "Calls synchronously" for `vendors` | `estate-ops.workOrdersCompleted` and `visitors.attendanceCounts` create a vendors ⇄ estate-ops ⇄ visitors query triangle (estate-ops and visitors also query vendors) | Acceptable (read-only, one hop, no cycle in transactions) but the dependency-cruiser rule must allow only `public.ts` imports both ways; no event loops |
