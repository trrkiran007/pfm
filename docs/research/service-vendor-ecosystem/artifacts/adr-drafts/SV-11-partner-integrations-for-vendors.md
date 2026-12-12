# SV-11: Partner integrations for vendors (tenant-scoped inbound connections, aggregator pass requests, AMR and locker events, deep links)

- Status: **Proposed — research draft, not accepted.** Not in `docs/adr/`. Extends ADR-0016 (inbound webhook shape) and
  the earlier VX-16 draft. Needs D8 as amended (earlier study), V12 (gate interop) and a DPA template per partner.
- Date: 2026-12-13
- Origin: R2-F12, R2-F17, R2 §5.5; R3-F09, R3-F24, T-V09, T-V10, T-V22, T-V24; 01 §3 (P1), §10 (incumbents); Track B
  DLS-G06/G07, Track C (AMR, prepaid, EV), VBL-G17/G18
- Themes: SVC-15, SVC-04 (lockers), SVC-08 (AMR)
- Wave / lane: with the first adapter, 3–4 TI for `integrations` plus about 1 TI per adapter. Aggregator pass requests
  +2–3 TI and flag `gate.aggregator_requests`; AMR/prepaid/EV behind `metering.adapters`.
- Depends on: SV-03 (`integrations`), SV-05 (passes), SV-06 (rider data), SV-08 (readings), VX-16. Depended on by: none.
- **Amends earlier drafts:** VX-16 (adds tenant-scoped **inbound partner connections**; allowlist gains `*Qty` and
  `*Units`; interop with gate incumbents is pull-by-id, never PII push).

## Context

- ADR-0016's payment webhooks resolve the tenant from the route (`POST /api/v1/webhooks/payments/razorpay/{tenantId}/{credentialId}`),
  verify with the credential that owns the order, persist raw, acknowledge fast, process idempotently. The ADR-0018
  tenantless SECURITY DEFINER lookup exists only because messaging providers are platform-level.
- Aggregator pass requests (quick-commerce, instant-help) carry rider names and phones and trigger physical access
  (R3-F09). AMR readings are quantities; the OQ-341/OQ-345 allowlist has `*Id`, `*Minor`, `*At`, `*Date`, `*Hours`,
  `*Count`, `*Version` and codes, but no quantity suffix.
- Incumbent gate apps (MyGate, ADDA) would need names and photos outbound to interoperate, contradicting VX-16's
  ids-only `ext.*` contract (R2-F12).

## Decision

1. **Connections.** `integrations.connection`: `provider_code`, tenant, `property_id NULL` (or a property list),
   `secret_sealed` (envelope-encrypted, **write-only**; previous-secret window for rotation as OQ-378), `status`
   (`pending → active ⇄ suspended → revoked`), per-connection quotas, `capabilities[]` (data: `pass_request`,
   `parcel_event`, `meter_reading`, `locker_event`).
2. **Inbound route** (ADR-0016 shape): `POST /api/v1/webhooks/partners/{provider}/{tenantId}/{connectionId}`.
   - Verify HMAC-SHA256 over `timestamp + nonce + raw body` with the connection's secret (OQ-378 pattern), replay window
     (default 5 min), nonce cache; tenant and property come **only** from the connection, never from the payload.
   - Persist the raw body hash and a **projection** (`integrations.inbound_event`: connection, partner request id,
     capability, ids/codes/quantities) plus an outbox event in one transaction; answer 200; apply inline with the
     worker as backstop. Idempotent on (`connection_id`, partner request id).
   - Bad signature → 401 + alert counter (NFR-13 webhook verification failures); quota exceeded → 429.
   - No `ps_system` pool on the webhook path (ADR-0016). Platform-level partners (one endpoint for all tenants) must
     echo an opaque `connectionRef` we issued; resolution uses it, never a payload tenant id.
3. **PII stays out of `integrations`.** The raw store keeps hash + projection only, 30-day retention. Rider or worker
   name/phone, where a partner sends it, is **not** carried in any event (events are ids-only, so
   `integrations.pass-request.received.v1` holds ids and codes). Instead the inline apply step calls the
   `visitors` published command `RecordPassRequest` (idempotent, in `visitors`' own transaction) with the minimal
   fields. Until applied, those fields are held sealed on the inbound row (envelope-encrypted, never logged) so the
   worker backstop can retry; they are deleted on successful apply and in any case within 24 hours (the request is then
   dead-lettered and alerted). A rider identifier is stored in `visitors` only as an opaque token,
   deleted with the pass (SV-06).
4. **Aggregator pass requests** become **pending pre-approvals**: `visitors` creates a `delivery` or `worker` pass in
   `pending_approval`, bound to the unit and a window; the **household confirms** in-app (no auto-approval at first;
   later an auto-approval rule per household as data). Per-partner and per-property quotas; flag
   `gate.aggregator_requests` off by default.
5. **Locker and parcel events** (`parcel_event`, `locker_event`) map to `visitors.parcel` intake/handover by carrier
   code and unit id; handover codes are ours (SV-05), never the partner's.
6. **AMR, prepaid and EV events** (`meter_reading`) map to `receivables.meter_reading` rows with
   `source_code = amr` through an import batch (SV-08), quantities as integers. Allowlist gains **`*Qty`** and
   **`*Units`** (non-negative integers, same rules as `*Count`).
7. **Outbound to incumbents.** No push of names, photos or phones to gate-app incumbents. Interop, if ever, is a
   consented **pull-by-id partner API** (service account per VX-17, scoped to one property, DPA signed, audited) that
   returns pass validity for an opaque pass id — never a roster. `ext.*` events stay ids-only (VX-16).
8. **Deep-link directory.** `integrations.deep_link` (platform rows + tenant overrides): category code → partner name,
   HTTPS URL (validated; no query parameters carrying resident data), display order set by the property (no paid
   ranking, SV-01 P3), `sponsored` always false. No click tracking. Covers ISP/DTH portals, CGD and DISCOM
   (BBPS/Bharat Connect billers: deep link only), home-services partners, and the emergency/civic directory (free in
   every tier, V20).
9. **Events:** `integrations.partner-event.received.v1`, `integrations.pass-request.received.v1`,
   `integrations.connection.suspended.v1`, `integrations.delivery.dead-lettered.v1` — ids, codes, `*At` only.

## Consequences

- Positive: partners can create work for the gate without gaining physical access or leaving PII in a raw store.
- Negative: each partner needs a contract, a DPA, a connection and quotas; partner management becomes an ops function.
- Risk: partners may not support HMAC with timestamp and nonce; a weaker scheme needs its own ADR.

## Alternatives considered

| Option | Why not |
|---|---|
| Tenantless platform endpoint with payload tenant id | Spoofable tenant; ADR-0018 lookup is for platform providers only |
| Auto-approved aggregator passes | Third party triggers physical access (T-V09) |
| Store raw payloads with PII for debugging | DPDP purpose limitation; log/PII leak (T-V24) |
| Push our gate data to MyGate/ADDA | PII push; contradicts ids-only contract (R2-F12) |
| Masked contact relay now | Cost and a telephony processor; deferred (R3-F24) |

## Requirement and finding references

- Candidate `VIS-1x` (aggregator requests), `MLR-xx` (locker events), `MTR-xx` (AMR import), `INT-xx` / earlier
  `ADM-09` (connections, deep links), `BR-VIS-02` (no auto-approval initially).
- Themes SVC-15, SVC-04, SVC-08. Gaps VBL-G17, VBL-G18, DLS-G06, DLS-G07, REG-G07, REG-G16. Findings R2-F12, F17;
  R3-F09, F24. Threats T-V09, T-V10, T-V22, T-V24.

## Tests that prove it

- `INT-xx (T-V09): a bad signature → 401 and an alert counter; a replay inside the window creates no new pass`.
- `INT-xx: tenant and property are taken from the connection; a payload tenant id is ignored`.
- `INT-xx (T-V10): a burst beyond the per-partner quota gets 429; other properties are unaffected` (k6).
- `VIS-xx: an aggregator request creates a pending_approval pass only; the household confirms`.
- `VIS-xx (T-V24): integrations tables and logs contain no rider name or phone after apply`.
- `INT-xx: the allowlist lint accepts *Qty and *Units integers and rejects free text in every ext.* and partner schema`.
- `MTR-xx: an AMR event redelivered produces one reading row`.
- `INT-xx: a deep link with query parameters carrying member, unit or phone data is refused`.
- `NFR-08: the webhook path, the apply step and the worker backstop are tenant- and property-isolated`.

## Open questions

- Owner (V12): pursue any incumbent interop at all?
- Legal: DPA template for aggregator partners; who is fiduciary for rider data at a gate.
- Partners: which support HMAC + timestamp + nonce, and which only static tokens?
- Note for review: decision 3 replaces R2's "PII to `visitors` via event" with a published `visitors` command to keep
  events ids-only; the architect should confirm this is acceptable as a second synchronous command into a context
  (ADR-0005 addendum A precedent).
