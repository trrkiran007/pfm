# Event and API catalogue: service-vendor ecosystem

2026-12-13 · research artifact · **Proposed, not binding.** BRD §7, ADRs and `docs/OPEN_QUESTIONS.md` win. Requirement
prefixes `VND`, `VIS`, `MLR`, `PMT`, `PRC`, `MTR` are the BRD amendment's proposals (report §12.1); none exist yet.
Sources: [R2 §4, §6, §7](../reviews/R2-architecture.md), [R3 §3, §6](../reviews/R3-security-delivery-qa.md), tracks B–F.
Ownership: [context-map.md](context-map.md). Tables: [schema-deltas.md](schema-deltas.md).

---

## 0. Conventions

### 0.1 Events (CLAUDE.md §9, ADR-0006)

- **Name:** `<context>.<aggregate>.<event>.v<n>`, every segment kebab-case, matching
  `/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*\.v[1-9]\d*$/` (`packages/contracts/src/events/envelope.ts:8`).
  Context segment is `estate-ops`, not `estate_ops` or `permits`.
- **Envelope** (`envelope.ts:10-19`): `id` (UUID v7), `type`, `occurredAt`, `tenantId`, `propertyId`, `aggregateId`,
  `payload`, `traceparent`. Written in the same transaction as the state change.
- **Payload:** ids, codes, dates and flags only. **No names, mobiles, emails, codes, tokens, free text or amounts** in
  events of the new contexts. Receivables events keep their existing amount fields as decimal strings of minor units
  (`events.ts:41-56`); new Receivables events add none unless listed.
- **Ordering:** where order matters the payload carries an aggregate version (`permitVersion`, `passVersion`,
  `approvalVersion`, `settlementVersion`). Consumers store the last applied version per aggregate and ignore older or
  equal ones; handlers re-read current state (ADR-0006).
- **Idempotency:** every consumer records `(consumer, event_id)` in its inbox in the same transaction as its effect,
  **and** creates downstream rows under a business key (origin keys, R2-F15) so a re-emission or a v1/v2 dual-publish
  never creates twice.
- **Receivables consumer classes (G4):** `draft_or_autopost_by_receivables_rule`, `assignment_only`,
  `saga_settlement`. No `vendors.*`, `visitors.*` or `integrations.*` event may map to a Receivables effect — except
  the two listed explicitly below (`vendors.bill.recharge-requested.v1`, `vendors.vendor.registered.v1`), which need the
  G4 table updated by ADR.

### 0.2 REST (CLAUDE.md §8)

- Base `/api/v1`, JSON camelCase, `Authorization: Bearer`, tenant from the token, property in the path.
- **Writes that create money or bookings require `Idempotency-Key`** (marked **IK**). This catalogue also requires it on
  batch and partner-originated writes and on every create in the new contexts (marked IK\*), since a retried gate or
  mailroom write is a physical-security event.
- **Updates send `version`**; stale → 409 `VERSION_CONFLICT`. Transitions are `POST …/{id}:<verb>` with `version`;
  illegal transition → 409 `INVALID_STATE`.
- Module off → 403 `MODULE_DISABLED`. Other tenants' or other properties' records (and other vendors' records for
  vendor roles) → **404**, attempt logged and audited (BR-ACC-01).
- Lists: cursor pagination (`limit`, `cursor`), `sort`, field-named filters, `fields`, `include`. No offset.
- Error envelope `{ "error": { "code", "message", "details": [], "requestId" } }`.
- **G8 lint:** no operation tagged `vendors`, `visitors`, `estate-ops` or `integrations` has `checkout`, `order`,
  `pay`, `payout` or `settle` semantics; no response contains a credential, token, code or bank detail.

### 0.3 Roles

| Code | Role | Notes |
|---|---|---|
| TA | `TENANT_ADMIN` | tenant-wide |
| PM | `PROPERTY_MANAGER` | per property |
| AC | `ACCOUNTANT` | per property |
| FD | `FRONT_DESK` | per property; **guard** = FD signed in on a registered gate device with a shift PIN (ID-03) |
| AU | `AUDITOR` | read-only |
| CO | `CONSUMER` | `/me` only; household authority over its own unit's help and pre-approvals |
| VA | `VENDOR_ADMIN` (`ExternalRoles`) | scoped by `subject_org_id` (own vendor), `expires_at` required |
| VS | `VENDOR_SUPERVISOR` (`ExternalRoles`) | own vendor; **requests** passes, never issues them (T-V11) |
| SYS | worker / `ps_system` fan-out | no HTTP |

Committee approvals are modelled as PM/TA votes under a stored approval policy (shared-kernel `approval`), not as a
new role.

---

## 1. Event catalogue

### 1.1 vendors

| Event | Trigger | Consumers | Payload (ids only) | Order field | Consumer idempotency key |
|---|---|---|---|---|---|
| `vendors.vendor.registered.v1` | vendor `draft → active` | receivables (`assignment_only`, only with `vendor_income`), integrations | `vendorId`, `constitutionCode`, `categoryCodes[]` | `vendorVersion` | inbox + `(vendorId)` account open-if-absent |
| `vendors.vendor.suspended.v1` | tenant-wide suspension active | visitors (revoke passes of linked holders), estate-ops (flag open work orders), communications | `vendorId`, `suspensionId`, `reasonCode`, `reviewOn` | `vendorVersion` | inbox; pass revocation keyed `(passId, suspensionId)` |
| `vendors.vendor.reinstated.v1` | suspension lifted | visitors, estate-ops | `vendorId`, `suspensionId` | `vendorVersion` | inbox |
| `vendors.property-approval.granted.v1` | approval `pending → approved` | visitors, estate-ops, integrations | `approvalId`, `vendorId`, `propertyId`, `validFrom`, `validTo`, `categoryCodes[]` | `approvalVersion` | inbox |
| `vendors.property-approval.suspended.v1` | approval suspended | visitors | `approvalId`, `vendorId`, `reasonCode`, `reviewOn` | `approvalVersion` | inbox |
| `vendors.property-approval.revoked.v1` | revoked or expired | visitors, estate-ops | `approvalId`, `vendorId`, `cause` (`revoked`/`expired`) | `approvalVersion` | inbox |
| `vendors.document.expiring.v1` | S1 sweep, lead days reached | communications (via `notification.requested`), estate-ops (register mirror) | `documentId`, `vendorId`, `typeCode`, `validTo` | — | `(documentId, validTo)` |
| `vendors.document.expired.v1` | S1 sweep | visitors (optional rule), communications | `documentId`, `vendorId`, `typeCode` | — | `(documentId, validTo)` |
| `vendors.contract.renewal-due.v1` | S2 sweep | communications | `contractId`, `vendorId`, `periodEnd` | — | `(contractId, periodEnd)` |
| `vendors.bill.approved.v1` | bill `matched → approved` | integrations (export subscriptions), reporting | `billId`, `vendorId`, `propertyId` | `billVersion` | inbox |
| `vendors.bill.recharge-requested.v1` | staff marks an approved bill as rechargeable | **receivables** (`draft_or_autopost_by_receivables_rule`, ADR) | `billId`, `rechargeId`, `targetKind` (`units`/`accounts`/`levy`), `targetIds[]`, `chargeHeadId`, `allocationRuleCode` | — | origin key `(vendors, rechargeId, recharge)` |
| `vendors.notification.requested.v1` | any vendor notice | communications | ADR-0018 request shape (template code, recipient ids incl. `organisation`) | — | communications' existing key |

### 1.2 estate-ops

| Event | Trigger | Consumers | Payload | Order field | Consumer idempotency key |
|---|---|---|---|---|---|
| `estate-ops.permit.requested.v1` | permit created | bookings (create `pending_approval` booking, `approval_source = permit`), communications | `permitId`, `kindCode`, `unitId`, `amenityId?`, `slotStart`, `slotEnd`, `ruleVersion` | `permitVersion` | bookings origin key `(estate-ops, permitId, slot)` |
| `estate-ops.permit.approved.v1` | final approval | bookings (approve linked booking), receivables (draft fee + deposit), communications | `permitId`, `bookingId?`, `feeChargeHeadId?`, `depositChargeHeadId?`, `depositTierCode?`, `accountPartyKind`, `unitId`, `memberId` | `permitVersion` | receivables origin keys `(estate-ops, permitId, fee)` and `(…, deposit)` |
| `estate-ops.permit.rejected.v1` | rejected | bookings (cancel linked), communications | `permitId`, `reasonCode` | `permitVersion` | inbox |
| `estate-ops.permit.rescheduled.v1` | `needs_reschedule → requested` with a new slot | bookings | `permitId`, `slotStart`, `slotEnd` | `permitVersion` | origin key includes `permitVersion` |
| `estate-ops.permit.activated.v1` | deposit settled (or not required) | visitors (issue crew/goods passes), communications | `permitId`, `unitId`, `windowStart`, `windowEnd`, `passKinds[]`, `crewCount` | `permitVersion` | visitors `(estate-ops, permitId, kind)` |
| `estate-ops.permit.suspended.v1` | bounce / violation | visitors (revoke), communications | `permitId`, `cause` (`invoice_reopened`/`violation`/`manual`) | `permitVersion` | inbox + version |
| `estate-ops.permit.reinstated.v1` | suspension cleared | visitors (re-issue) | `permitId` | `permitVersion` | visitors origin key + version |
| `estate-ops.permit.completed.v1` | work/move done | visitors (expire passes), communications | `permitId` | `permitVersion` | inbox |
| `estate-ops.permit.deposit-decided.v1` | inspection outcome recorded (one decision, never changed) | receivables (release to advance lot; deductions drafted as ad-hoc invoices settled by credit) | `permitId`, `depositInvoiceId`, `decisionCode` (`release`,`partial`,`forfeit`), `deductionChargeHeadId?`, `deductionReasonCode?` | `permitVersion` | origin key `(estate-ops, permitId, deposit_decision)` |
| `estate-ops.permit.closed.v1` | closed | reporting, integrations | `permitId` | `permitVersion` | inbox |
| `estate-ops.permit.cancelled.v1` | cancelled before activation | bookings (cancel), receivables (cancel draft fee or credit-note; release deposit to advance), visitors | `permitId`, `stage` | `permitVersion` | origin keys |
| `estate-ops.ticket.recharge-requested.v1` | rechargeable damage | receivables (draft ad-hoc invoice) | `ticketId`, `accountPartyKind`, `unitId?`, `memberId?`, `chargeHeadId` | — | origin key `(estate-ops, ticketId, recharge)` |
| `estate-ops.work-order.assigned.v1` | assigned to vendor | communications, integrations | `workOrderId`, `vendorId`, `assetId?`, `dueAt` | `workOrderVersion` | inbox |
| `estate-ops.work-order.completed.v1` | verified complete | vendors (bill match), reporting | `workOrderId`, `vendorId`, `completedAt` | `workOrderVersion` | inbox |
| `estate-ops.register-item.expiring.v1` / `.expired.v1` / `.renewed.v1` | S6 sweep / renewal | communications, reporting | `registerItemId`, `itemCode`, `subjectKind`, `subjectId`, `validTo` | — | `(registerItemId, validTo)` |
| `estate-ops.notification.requested.v1` | notices | communications | ADR-0018 shape | — | existing |

### 1.3 visitors

| Event | Trigger | Consumers | Payload | Order field | Consumer idempotency key |
|---|---|---|---|---|---|
| `visitors.pass.issued.v1` | pass issued | estate-ops (step `passes`), integrations (`ext.pass.issued`) | `passId`, `kindCode`, `unitId?`, `originContext?`, `originRef?`, `validFrom`, `validTo` | `passVersion` | estate-ops `(permitId, step=passes)` |
| `visitors.pass.revoked.v1` | revoked | estate-ops, integrations | `passId`, `reasonCode`, `originRef?` | `passVersion` | inbox |
| `visitors.pass.expired.v1` | S4 sweep | integrations | `passId` | `passVersion` | inbox |
| `visitors.visit.completed.v1` | check-out recorded | vendors (feedback eligibility, later), reporting | `visitId` (= pass id + check-in event id), `passId`, `vendorId?` | — | `(visitId)` |
| `visitors.parcel.received.v1` | intake | communications (notify; handover code via `SecretMessageCommand`, not in the event) | `parcelId`, `unitId`, `carrierCode` | `parcelVersion` | `(parcelId)` |
| `visitors.parcel.collected.v1` | handover | reporting | `parcelId`, `collectedByKind` | `parcelVersion` | inbox |
| `visitors.pass-holder.restricted.v1` | restriction active | estate-ops (open work orders naming the holder's vendor, informational) | `passHolderId`, `restrictionId`, `propertyId`, `reviewOn` | — | inbox |
| `visitors.pass-request.received.v1` | supervisor or partner request awaiting household/staff decision | communications (ask the household) | `passRequestId`, `unitId`, `requesterKind` | — | `(passRequestId)` |
| `visitors.notification.requested.v1` | notices | communications | ADR-0018 shape | — | existing |

### 1.4 receivables (new or extended)

| Event | Trigger | Consumers | Payload | Order field | Consumer idempotency key |
|---|---|---|---|---|---|
| `receivables.invoice.posted.v1` (existing, **additive** fields) | post | estate-ops (step `fee`/`deposit`) | existing (`events.ts:41-56`) + `originContext?`, `originRef?`, `originPurpose?` | — | estate-ops `(permitId, step)` |
| `receivables.invoice.settled.v1` | invoice reaches `paid` (cheque: only on `cleared` unless the property setting allows "subject to realisation") | estate-ops (activate) | `invoiceId`, `accountId`, `originContext?`, `originRef?`, `originPurpose?`, `realisation` (`final`/`subject_to_realisation`) | `settlementVersion` | `(invoiceId, settlementVersion)` |
| `receivables.invoice.reopened.v1` | `paid → partially_paid|posted` (bounce, reversal, credit reversal) | estate-ops (suspend) | `invoiceId`, `accountId`, `cause` (`cheque_bounced`,`payment_reversed`,`credit_reversal`), origin fields | `settlementVersion` | as above |
| `receivables.deposit.held.v1` | `security_deposit_held` posted | estate-ops | `accountId`, `invoiceId`, `originRef` | — | `(invoiceId)` |
| `receivables.deposit.released.v1` | release lot created | estate-ops (close step), communications | `accountId`, `advanceLotId`, `originRef` | — | `(advanceLotId)` |
| `receivables.credit-note.posted.v1` | credit note posted | communications, reporting | `creditNoteId`, `invoiceId`, `accountId` | — | `(creditNoteId)` |
| `receivables.tds-settlement.recorded.v1` | TDS receivable recorded | reporting | `tdsSettlementId`, `invoiceId`, `accountId`, `sectionCode` | — | `(tdsSettlementId)` |
| `receivables.reading-import.completed.v1` | batch accepted | communications (staff notice), reporting | `batchId`, `propertyId`, `acceptedCount`, `flaggedCount` | — | `(batchId)` |

Note (context-map X2): `receivables.invoice.settlement-changed.v1` already exists (`events.ts:30-39`, cause
`credit_reversal`). The Receivables ADR must pick one model; this catalogue assumes `settled`/`reopened` and keeps
`settlement-changed` for its current consumer until retired by a version bump.

### 1.5 bookings (extended)

| Event | Change | Consumers |
|---|---|---|
| `bookings.booking.created.v1`, `.pending-approval.v1`, `.approved.v1`, `.rejected.v1`, `.cancelled.v1` (existing, `packages/application/bookings/src/events.ts:24-35`) | **Additive** `originContext?`, `originRef?`, `originPurpose?`, `approvalSource` | estate-ops (permit step `booking`) |

### 1.6 identity, integrations, communications

| Event | Producer | Consumers | Payload | Idempotency |
|---|---|---|---|---|
| `identity.role-assignment.granted.v1` / `.revoked.v1` / `.expired.v1` | identity (S3 for expiry) | vendors (portal membership), communications (audience refresh) | `roleAssignmentId`, `userId`, `role`, `propertyId?`, `subjectOrgId?`, `expiresAt?` | `(roleAssignmentId, event)` |
| `identity.user.suspended.v1` | identity (platform) | all contexts holding sessions or grants | `userId`, `reasonCode` | `(userId, suspendedAt)` |
| `integrations.partner-event.received.v1` | integrations | receivables (`kind = meter-reading`: `assignment_only`-like import, ADR), visitors | `inboundEventId`, `connectionId`, `kind`, `projectionRef` (ids, `*Qty`, `*Units`) | `(inboundEventId)` |
| `integrations.pass-request.received.v1` | integrations | visitors (creates `pass_request`; PII handed to visitors through its own command, not the event) | `inboundEventId`, `connectionId`, `partnerRequestId`, `unitId` | `(connectionId, partnerRequestId)` |
| `integrations.subscription.disabled.v1` | integrations | communications (staff notice) | `subscriptionId`, `reasonCode` | inbox |
| `integrations.delivery.dead-lettered.v1` | integrations | ops alerting | `deliveryId`, `subscriptionId` | inbox |
| `ext.pass.issued.v1`, `ext.parcel.received.v1`, `ext.permit.approved.v1`, `ext.work-order.assigned.v1`, `ext.vendor-bill.approved.v1` | integrations (partner side, allowlisted) | partners | ids, codes, timestamps only | partner dedups on `id` |

---

## 2. REST endpoints

All paths under `/api/v1`. "Roles" lists who may call; the use case enforces it (BR-ACC-01). Codes column lists the
endpoint-specific errors on top of the conventions in §0.2 (every endpoint can return 400, 401, 403
`MODULE_DISABLED`, 404, 409 `VERSION_CONFLICT`, 429).

### 2.1 Vendors register (module `vendors`)

| Method | Path | Roles | IK | Notes / codes |
|---|---|---|---|---|
| GET | `/vendor-categories` | staff, VA | — | Platform rows + tenant overrides |
| PUT | `/vendor-categories/{categoryId}` | TA | — | Tenant override only; platform rows → 403 |
| GET | `/vendors` | TA, PM, AC, AU | — | Tenant-wide list; filters `status`, `categoryCode`, `relatedPartyCode`, `gstin` |
| POST | `/vendors` | TA, PM | IK\* | 422 `GSTIN_INVALID`, 409 `VENDOR_DUPLICATE_GSTIN`; `paymentHandleDisplay` rejected if it carries an amount (422 `PAYMENT_HANDLE_INVALID`) |
| GET | `/vendors/{vendorId}` | TA, PM, AC, AU; VA/VS own only | — | Never returns `panSealed`, bank details |
| PATCH | `/vendors/{vendorId}` | TA, PM; VA own (limited fields) | — | `version` |
| POST | `/vendors/{vendorId}:activate` / `:archive` | TA, PM | — | 409 `INVALID_STATE` |
| POST | `/vendors/{vendorId}/contacts` | TA, PM, VA own | IK\* | PII sealed |
| POST | `/vendors/{vendorId}/documents` | TA, PM, VA own | IK\* | Returns signed upload link (API-07); 422 `DOCUMENT_TYPE_REFUSED` (identity docs off) |
| POST | `/vendors/{vendorId}/documents/{documentId}:verify` / `:reject` | PM | — | 409 `INVALID_STATE` unless `scanState = clean` |
| POST | `/vendors/{vendorId}/suspensions` | TA, PM | IK\* | 422 `REVIEW_DATE_REQUIRED`; tenant scope needs second approver |
| POST | `/vendors/{vendorId}/suspensions/{suspensionId}:approve` / `:lift` / `:appeal` | TA (approve, second person), PM, VA (appeal) | — | 422 `SAME_APPROVER` |
| GET | `/properties/{propertyId}/vendor-approvals` | PM, FD (names and status only), AC, AU | — | |
| POST | `/properties/{propertyId}/vendor-approvals` | PM | IK\* | 409 `APPROVAL_OVERLAP`; related-party vendors get no badge without association approval |
| POST | `/properties/{propertyId}/vendor-approvals/{approvalId}:approve` / `:suspend` / `:reinstate` / `:revoke` | PM (TA) | — | 409 `INVALID_STATE` |
| GET | `/properties/{propertyId}/vendor-directory` | CO (read via `/me` alias), staff | — | Approved vendors: category, business contact, display-only payment handle, `relatedParty` disclosure, `sponsored` label; **no ranking by payment** |
| GET | `/me/properties/{propertyId}/vendor-directory` | CO | — | Same; emergency directory always included (V20) |
| POST | `/me/feedback` (later, `vendors.ratings`) | CO | IK\* | 422 `VISIT_REQUIRED`, 409 `FEEDBACK_EXISTS` |

### 2.2 Procurement (module `procurement`)

| Method | Path | Roles | IK | Notes / codes |
|---|---|---|---|---|
| PUT | `/vendors/{vendorId}/bank-detail` | TA, AC | — | **Write-only**; GET does not exist; response `{ last4 }` |
| GET/POST | `/properties/{propertyId}/contracts` | PM, AC (read), AU | IK\* | |
| POST | `/properties/{propertyId}/contracts/{contractId}:activate` / `:terminate` | PM | — | 409 `INVALID_STATE` |
| GET/POST | `/properties/{propertyId}/purchase-requests` | PM, AC | IK\* | |
| POST | `/properties/{propertyId}/purchase-requests/{requestId}/quotes` | PM, AC | IK\* | 409 `QUOTE_EXISTS` per vendor |
| POST | `/properties/{propertyId}/purchase-requests/{requestId}:submit-for-approval` | PM | — | 422 `MIN_QUOTES_NOT_MET` |
| POST | `/properties/{propertyId}/approvals/{approvalId}/votes` | PM, TA (committee members by policy) | IK\* | 422 `SAME_APPROVER` (SoD), 422 `CONFLICT_DECLARED` blocks vote |
| POST | `/properties/{propertyId}/purchase-requests/{requestId}:award` | PM | IK\* | Requires approved approval |
| GET/POST | `/properties/{propertyId}/vendor-bills` | AC, PM; VA own (submit) | IK\* | 409 `VENDOR_BILL_DUPLICATE` |
| POST | `/properties/{propertyId}/vendor-bills/{billId}:match` | AC | — | Runs three-way match (attendance counts, work orders) |
| POST | `/properties/{propertyId}/vendor-bills/{billId}:approve` | PM (≠ capturer) | — | 422 `SAME_APPROVER`; 409 `INVALID_STATE` |
| POST | `/properties/{propertyId}/vendor-bills/{billId}:record-paid` | AC | — | Body `{ recordedPaidAt, externalRef, version }`; **records** an external payment; never initiates one |
| POST | `/properties/{propertyId}/vendor-bills/{billId}:request-recharge` | PM | IK | Emits `vendors.bill.recharge-requested.v1`; Receivables drafts |
| POST | `/properties/{propertyId}/vendor-bills/{billId}:dispute` / `:void` | AC, PM | — | |
| GET/PUT | `/properties/{propertyId}/contracts/{contractId}/compliance-checks/{period}` | PM, AC, VA own (upload evidence) | — | Aggregate evidence only; 422 `PER_WORKER_EVIDENCE_REFUSED` |
| POST | `/properties/{propertyId}/exports/accounting` | AC | IK | Body `{ kind: tally|zoho, period }`; 202 + export id; idempotent on content hash |
| GET | `/properties/{propertyId}/exports/accounting/{exportId}` | AC | — | Signed download URL (7-day object) |

### 2.3 Permits (module `permits`, estate-ops)

| Method | Path | Roles | IK | Notes / codes |
|---|---|---|---|---|
| GET/PUT | `/properties/{propertyId}/permit-rules/{kindCode}` | PM, TA | — | New `ruleVersion` on change |
| GET | `/properties/{propertyId}/permits` | PM, FD (today's, read-only), AC, AU | — | Filters `state`, `kindCode`, `on` (date) |
| POST | `/properties/{propertyId}/permits` | PM, FD (on behalf) | **IK** | Creates a booking via event; 422 `PERMIT_RULE_VIOLATION` (hours, notice, blackout), 409 `PERMIT_OVERLAP` |
| GET | `/properties/{propertyId}/permits/{permitId}` | staff, AU | — | Includes steps; standing snapshot as flags only |
| POST | `/properties/{propertyId}/permits/{permitId}:approve` | PM, TA (by policy) | IK\* | 422 `SAME_APPROVER`, 422 `DUES_OUTSTANDING` (move-out, unless `overrideReasonCode`), 409 `INVALID_STATE` |
| POST | `…/{permitId}:reject` / `:cancel` / `:reschedule` / `:suspend` / `:reinstate` / `:complete` / `:close` | PM (cancel also CO own) | — | `reasonCode` required for reject/cancel/suspend |
| POST | `…/{permitId}/inspections` | PM, FD | IK\* | Evidence via signed upload |
| POST | `…/{permitId}/violations` | PM, FD | IK\* | Append-only |
| POST | `…/{permitId}:decide-deposit` | PM | IK | One decision, never changed; 409 `DEPOSIT_ALREADY_DECIDED` |
| GET | `…/{permitId}/document` | staff, CO own | — | Signed URL to the permit PDF with QR carrying the permit UUID only |
| GET | `/me/permits` | CO | — | Own units only |
| POST | `/me/properties/{propertyId}/permits` | CO | **IK** | Requester must occupy the unit (422 `NOT_UNIT_OCCUPANT`); tenant move-in needs owner consent step |
| POST | `/me/permits/{permitId}:cancel` | CO | — | Before activation only |

### 2.4 Gate, passes, attendance (module `gate`, visitors)

| Method | Path | Roles | IK | Notes / codes |
|---|---|---|---|---|
| GET | `/me/households/{unitId}/help` | CO | — | "My daily help": links, schedule, verification status (code, date, issuer only) |
| POST | `/me/households/{unitId}/help` | CO | IK\* | Creates or links a pass holder; name sealed; 422 `ID_NUMBER_REFUSED` (12-digit values) |
| PATCH | `/me/households/{unitId}/help/{linkId}` | CO | — | Schedule, pause; `version` |
| POST | `/me/households/{unitId}/help/{linkId}:end` | CO | — | Starts the 90-day retention clock |
| GET | `/me/households/{unitId}/attendance` | CO | — | Own help only; 90 days |
| GET/POST | `/me/households/{unitId}/pre-approvals` | CO | IK\* | Visitor or delivery pre-approval; returns a pass with a one-time code shown once |
| POST | `/me/households/{unitId}/pre-approvals/{passId}:revoke` | CO | — | |
| GET | `/me/pass-requests` / POST `/me/pass-requests/{requestId}:approve` / `:decline` | CO | — | Supervisor and partner requests |
| GET | `/properties/{propertyId}/passes` | PM, FD, AU | — | FD sees unit code + first name only; sensitive kinds shown as "personal visitor" |
| POST | `/properties/{propertyId}/passes` | PM, FD | IK\* | Staff-issued visitor/technician passes |
| POST | `/properties/{propertyId}/passes/{passId}:revoke` | PM, FD | — | `reasonCode` |
| POST | `/properties/{propertyId}/passes:verify` | FD on gate device | — | Body `{ token | code }`; rate-limited per device and pass (T-V02); 423 `CODE_LOCKED` after 5 attempts |
| POST | `/properties/{propertyId}/gate-events:batch` | FD on gate device | **IK** | Up to 500 events, each with `clientEventId` (UUID v7), `deviceCounter`, `observedAt`, `signature`; server re-evaluates; response per event `accepted`/`duplicate`/`offline_revoked_late`/`rejected`; 422 `COUNTER_GAP` flagged, not fatal |
| GET | `/properties/{propertyId}/gate-devices/{deviceId}/revocations?cursor=` | gate device | — | Revocation delta (ids only) |
| GET | `/properties/{propertyId}/gate-devices/{deviceId}/signing-keys` | gate device | — | Public keys and `kid`s |
| POST | `/properties/{propertyId}/gate-devices` / `…/{deviceId}:revoke` | PM | IK\* | Device credential returned once |
| GET | `/properties/{propertyId}/attendance` | PM, AC, AU | — | Counts by vendor and day; holder names to PM only |
| GET/POST | `/properties/{propertyId}/restrictions` | PM (create), TA (second approver) | IK\* | Property-scoped only; 422 `REVIEW_DATE_REQUIRED` |
| POST | `/properties/{propertyId}/restrictions/{restrictionId}:lift` / `:appeal` | PM / CO or VA | — | |

**No endpoint** accepts an account-standing parameter, and no gate response carries balances (T-V19).

### 2.5 Vendor supervisor workspace (`ExternalRoles`, own vendor only)

| Method | Path | Roles | IK | Notes / codes |
|---|---|---|---|---|
| GET | `/vendor-workspace/vendors/{vendorId}` | VA, VS | — | 404 for any other vendor (audited) |
| GET | `/vendor-workspace/vendors/{vendorId}/properties` | VA, VS | — | Approvals in this tenant only (token is single-tenant, ADR-0013) |
| GET/POST | `/vendor-workspace/properties/{propertyId}/pass-requests` | VS | IK\* | **Request only**; property or household approves; 403 on any pass-issue route (T-V11); per-vendor cap 422 `VENDOR_PASS_CAP` |
| GET | `/vendor-workspace/properties/{propertyId}/work-orders` | VA, VS | — | Assigned to own vendor |
| POST | `/vendor-workspace/properties/{propertyId}/work-orders/{workOrderId}:accept` / `:start` / `:complete` | VS | — | 409 `INVALID_STATE` |
| POST | `/vendor-workspace/properties/{propertyId}/vendor-bills` | VA | IK\* | Submit a bill for capture |
| GET | `/vendor-workspace/properties/{propertyId}/attendance` | VA | — | Own staff counts only; never residents |
| POST | `/vendor-workspace/vendors/{vendorId}/documents` | VA | IK\* | Signed upload |

### 2.6 Mailroom (module `mailroom`)

| Method | Path | Roles | IK | Notes / codes |
|---|---|---|---|---|
| POST | `/properties/{propertyId}/parcels` | FD | IK\* | Intake; handover code generated and sent via `SecretMessageCommand`; never in the response |
| GET | `/properties/{propertyId}/parcels` | FD, PM | — | Filters `state`, `unitId` |
| POST | `/properties/{propertyId}/parcels/{parcelId}:handover` | FD | IK\* | Body `{ code, collectedByKind, proxyHolderId? }`; 422 `HANDOVER_CODE_INVALID`, 423 `CODE_LOCKED`, 409 `INVALID_STATE` (concurrent second handover) |
| POST | `…/{parcelId}:return` / `:dispose` / `:resend-code` | FD | — | resend rate-limited |
| GET | `/me/parcels` | CO | — | Own units; no code shown after first display |
| POST | `/me/parcels/{parcelId}:authorise-proxy` | CO | IK\* | Names a pass holder or member as proxy |

### 2.7 Vendor income and metering (receivables; modules `vendor_income`, `metering`)

| Method | Path | Roles | IK | Notes / codes |
|---|---|---|---|---|
| POST | `/properties/{propertyId}/accounts` (body `partyKind: vendor`, `vendorId`) | AC | IK | 409 `ACCOUNT_EXISTS`; 403 `MODULE_DISABLED` if `bil.vendor_party` off |
| POST | `/properties/{propertyId}/turnover-declarations` | AC, VA own | IK | 409 `INVALID_STATE` if referenced by a run (T-V28) |
| GET/POST | `/properties/{propertyId}/meters` | PM, AC | IK\* | |
| POST | `/properties/{propertyId}/meter-reading-imports` | AC, PM | **IK** | CSV via signed upload; 409 `IMPORT_DUPLICATE` (content hash) |
| POST | `/properties/{propertyId}/meter-reading-imports/{batchId}:accept` | AC (≠ maker) | — | 422 `SAME_APPROVER` |
| POST | `/properties/{propertyId}/meter-readings/{readingId}:supersede` | AC | IK\* | Correction by new row with `reasonCode` |
| GET/PUT | `/properties/{propertyId}/tariffs/{tariffId}` | AC, PM | — | Rates in milli-paise per unit; `version` |
| GET | `/properties/{propertyId}/reports/utility-cost-statement?period=` | AC, PM, AU | — | No-profit-no-loss report |

### 2.8 Partner webhooks and integrations (module `integrations`)

| Method | Path | Auth | Notes |
|---|---|---|---|
| POST | `/webhooks/partners/{provider}/{tenantId}/{connectionId}` | HMAC over timestamp + nonce + raw body with the connection's secret (OQ-378 shape) | Persist raw (sealed, 30 d) + projection + outbox in one transaction as `ps_app` with `app.tenant_id` from the path; 200 fast; replay window; per-connection quota → 429; bad signature → 401 + alert |
| GET/POST | `/integrations/connections` | TA | Secret returned **once** on create/rotate; never readable |
| POST | `/integrations/connections/{connectionId}:rotate-secret` / `:suspend` | TA | Previous secret valid for a stored window |
| GET/POST | `/integrations/subscriptions` | TA | `ext.*` types only; https targets; SSRF guard |
| POST | `/integrations/deliveries/{deliveryId}:replay` | TA | IK |
| GET | `/properties/{propertyId}/deep-links` / `/me/properties/{propertyId}/deep-links` | staff / CO | Aggregator and ISP portal links; `sponsored` labelled; emergency entries free in every tier |

### 2.9 Exports (async, audited, purpose-coded; T-V26)

| Method | Path | Roles | Notes |
|---|---|---|---|
| POST | `/properties/{propertyId}/exports` body `{ kind, period, purposeCode }` | PM, AC, AU (by kind) | Kinds: `vendor-register`, `vendor-documents-expiry`, `gate-events-aggregate`, `attendance-summary`, `permits`, `parcels-aggregate`, `principal-employer-checklist`. 403 without the export permission; row caps; 202 + export id |
| GET | `/properties/{propertyId}/exports/{exportId}` | requester | Signed URL, short-lived |
| POST | `/properties/{propertyId}/exports/lawful-request` | TA | Police / authority request under runbook; second approver; full audit |

### 2.10 Error codes introduced

`MODULE_IN_USE` (409), `PERMIT_RULE_VIOLATION` (422), `PERMIT_OVERLAP` (409), `DUES_OUTSTANDING` (422),
`NOT_UNIT_OCCUPANT` (422), `DEPOSIT_ALREADY_DECIDED` (409), `SAME_APPROVER` (422), `CONFLICT_DECLARED` (422),
`MIN_QUOTES_NOT_MET` (422), `QUOTE_EXISTS` (409), `VENDOR_BILL_DUPLICATE` (409), `PER_WORKER_EVIDENCE_REFUSED` (422),
`GSTIN_INVALID` (422), `VENDOR_DUPLICATE_GSTIN` (409), `PAYMENT_HANDLE_INVALID` (422), `DOCUMENT_TYPE_REFUSED` (422),
`ID_NUMBER_REFUSED` (422), `REVIEW_DATE_REQUIRED` (422), `APPROVAL_OVERLAP` (409), `VENDOR_NOT_APPROVED` (422),
`VENDOR_PASS_CAP` (422), `VISIT_REQUIRED` (422), `FEEDBACK_EXISTS` (409), `HANDOVER_CODE_INVALID` (422),
`CODE_LOCKED` (423), `COUNTER_GAP` (per-event result), `IMPORT_DUPLICATE` (409), `ACCOUNT_EXISTS` (409); existing
`INVALID_STATE`, `VERSION_CONFLICT`, `MODULE_DISABLED`, `BOOKING_SLOT_TAKEN`, `PLAN_LIMIT_REACHED`.

---

## 3. State machines

Only listed transitions are legal; anything else → 409 `INVALID_STATE`. Each is a pure domain function with one test
per legal and illegal transition (CLAUDE.md §12).

### 3.1 Permit (`estate_ops.permit`)

| From | To | By | Guard |
|---|---|---|---|
| — | `requested` | CO / PM / FD | Rules as data pass; no overlapping exclusive permit on the unit |
| `requested` | `needs_reschedule` | bookings reply `rejected` / `cancelled` | — |
| `needs_reschedule` | `requested` | requester / PM (`:reschedule`) | New slot |
| `requested` | `approved` | approval policy complete | Booking step `pending` held; standing snapshot (move-out) clear or override reason |
| `requested`, `needs_reschedule` | `rejected` | PM | reason |
| `requested`, `needs_reschedule`, `approved` | `cancelled` | requester / PM | Before activation; compensations emitted |
| `approved` | `active` | `receivables.invoice.settled.v1` on deposit (or no deposit required) | Cheque: `realisation = final` unless setting allows |
| `active` | `suspended` | `invoice.reopened`, violation threshold, PM | — |
| `suspended` | `active` | PM after cause cleared | — |
| `suspended` | `cancelled` | PM | reason; deposit decision follows |
| `active` | `completed` | PM / FD | Window ended or work done |
| `completed` | `inspected` | PM / FD inspection recorded | — |
| `inspected` | `closed` | `deposit-decided` processed (`receivables.deposit.released.v1` or deductions drafted) | — |

Terminal: `rejected`, `cancelled`, `closed`.

### 3.2 Pass (`visitors.pass`)

| From | To | By | Guard |
|---|---|---|---|
| — | `issued` | household, staff, permit activation, approved request | Holder not restricted at the property; vendor approval live (vendor passes) |
| `issued` | `checked_in` | gate event `in` | Within `valid`; not revoked (offline: signature + revocation delta) |
| `checked_in` | `checked_out` | gate event `out` | — |
| `checked_out` | `checked_in` | next entry of a multi-use pass (daily help, crew) | Within `valid` |
| `issued`, `checked_out` | `expired` | S4 sweep | `valid` ended |
| `checked_in` | `expired` | S4 sweep (alert "no check-out") | — |
| `issued`, `checked_in`, `checked_out` | `revoked` | household, staff, permit suspended, vendor suspended, restriction | reason |

Terminal: `expired`, `revoked`. Offline events that arrive after revocation are stored with `offline_revoked_late`
and never change a terminal state.

### 3.3 Parcel (`visitors.parcel`)

| From | To | By | Guard |
|---|---|---|---|
| — | `received` | FD intake | — |
| `received` | `notified` | notification queued | Code generated and sent |
| `notified` | `collected` | FD handover | Correct code (≤ 5 attempts) or authorised proxy; single winner |
| `notified` | `locked` | 5 wrong codes | — |
| `locked` | `notified` | `:resend-code` by FD after resident contact | New code |
| `received`, `notified`, `locked` | `returned` | FD | Carrier pickup |
| `received`, `notified`, `locked` | `disposed` | PM after the stored holding period | reason |

Terminal: `collected`, `returned`, `disposed`.

### 3.4 Vendor and property approval (`vendors.vendor`, `vendors.property_approval`)

Vendor: `draft → active`; `active → suspended` (tenant-wide suspension, second approver); `suspended → active`
(lifted or appeal upheld); `draft | active | suspended → archived`.

| From | To | By | Guard |
|---|---|---|---|
| — | `pending` | PM | Vendor `active`; no overlapping live approval |
| `pending` | `approved` | approval policy | Required documents for the categories `verified` and in validity; related party → association approval recorded |
| `pending` | `revoked` | PM | reason |
| `approved` | `suspended` | PM | `reasonCode` + `reviewOn` |
| `suspended` | `approved` | PM (review / appeal) | — |
| `approved`, `suspended` | `revoked` | PM | reason |
| `approved` | `expired` | S1 sweep | `valid` ended |

Terminal: `revoked`, `expired` (a new approval row starts a new period).

### 3.5 Vendor bill (`vendors.vendor_bill`)

| From | To | By | Guard |
|---|---|---|---|
| — | `captured` | AC / VA submit | Not a duplicate |
| `captured` | `matched` | `:match` | Three-way match within tolerance, or `overridden` with reason |
| `captured`, `matched` | `disputed` | AC / PM | reason |
| `disputed` | `captured` | AC | Revised bill data (new version) |
| `matched` | `approved` | PM ≠ capturer | Approval policy (thresholds as data) |
| `approved` | `recorded_paid` | AC `:record-paid` | `externalRef` + `recordedPaidAt`; **a record, never a payment** |
| `captured`, `matched`, `disputed` | `void` | AC / PM | reason; never after `approved` |

Terminal: `recorded_paid`, `void`. Amounts are frozen from `approved`.

### 3.6 Vendor document (`vendors.vendor_document`)

| From | To | By | Guard |
|---|---|---|---|
| — | `unverified` (scan `quarantined`) | upload | MIME allowlist, size cap |
| `unverified` | `rejected` | AV scan fails (`scan_state = rejected`) or PM | — |
| `unverified` | `verified` | PM `:verify` | `scan_state = clean`; method recorded |
| `verified` | `expired` | S1 sweep | `upper(valid)` passed |
| `verified`, `expired` | `superseded` | newer document of the same type verified | — |

Terminal: `rejected`, `superseded`; `expired` documents are kept as register rows (object deleted at end of
retention).

---

## 4. Test hooks (names cite BRD IDs once the amendment creates them)

- One isolation test per endpoint above (other tenant, other property, **other vendor** for VA/VS → 404 with an audited
  denial), per worker job and per `ps_system` path S1–S12 (context-map §7).
- Concurrency: two approvers on one permit (one transition); two handovers of one parcel (one wins); duplicate
  `gate-events:batch` (no new rows); duplicate meter import (one batch); permit lift slot under the E2E-07 harness.
- Contract: every event type above matches `EVENT_TYPE_RE`; payload schemas in `packages/contracts/src/events/`
  reject unknown PII fields (allowlist test pattern `communications-allowlist.test.ts`); G4 consumer map test; G8
  OpenAPI lint.
