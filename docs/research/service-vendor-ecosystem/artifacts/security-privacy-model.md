# Security and privacy model — service-vendor ecosystem

2026-12-13 · research artifact · **descriptive, non-binding**

> This artifact creates no requirement, ruling or decision. It turns the accepted review findings
> ([03-cross-functional-review.md](../03-cross-functional-review.md): R3-F01..F18, F24, F27, F28; R2-F04, F05, F06,
> F12, F16, F17, F19; R1-F05, F10, F22) into a developer-ready security and privacy model that a BRD revision can
> adopt or reject. It follows the revised report ([01](../01-consolidated-report.md), **Revision 2**: posture P1–P4,
> essential-access rule, guards G1–G8, R2's context map) wherever the reviews and the report differ.
>
> Every legal statement (DPDP Act 2023 and Rules 2025, Aadhaar Act, IT Rules 2021, POCSO, CERT-In directions) is
> review-level recall and **must be confirmed by counsel (LG-04 bundle)**. Retention figures in *italics* are
> **suggestions** for the owner and counsel (Q-08, Q-09). BRD §7, ADRs and `docs/OPEN_QUESTIONS.md` win on any
> conflict.
>
> **Relation to the earlier study.** This is a *delta* on
> [vertical-expansion/artifacts/security-privacy-model.md](../../vertical-expansion/artifacts/security-privacy-model.md)
> (threats T01–T23, controls CH-01..13 and VB-01..10, retention mechanism §7, crypto-shredding subject model §8,
> multi-tenant vendor users §9.5, breach outline §11). Those sections are referenced, not repeated. IDs here are
> new and do not collide: threats **T-V01..T-V30** (from R3 §3), rules **PT-**, **GD-**, **WK-**, **DOC-**,
> **DP-** (this file), counsel questions **CQ-SV01..**.

**Context names (Revision 2, R2 §2).** New: `vendors` (with the procurement module), `estate-ops` (permits,
inspections, tickets, work orders, assets/PPM, statutory register), `visitors` (pass holders, household links,
passes, gate events, mailroom), `integrations` (partner connections). Later: `leasing`. Extended: receivables,
bookings, identity, communications. R3's threat table used the pre-merge names `maintenance`, `compliance` and
`procurement`; they are mapped to the revised names below.

**ADR drafts referenced** (being written in `artifacts/adr-drafts/`): SV-02 guard rules G1–G8, SV-04 permit
process manager, SV-05 pass tokens and gate offline, SV-06 worker data principal. NN = CLAUDE.md non-negotiable.

---

## 1. Actors and trust boundaries

### 1.1 Actors

| Actor | Identity today / proposed | Trust level | Reaches | Notes |
|---|---|---|---|---|
| Resident / household member (`CONSUMER`) | `identity.user` + `residency.member` | Authenticated, property-scoped | Own unit's passes, links, parcels, meter reads, permits | Approves passes for own help and deliveries |
| Property staff (`PROPERTY_MANAGER`, `FRONT_DESK`, `ACCOUNTANT`, `AUDITOR`) | `identity.user`, staff roles | Authenticated, property-scoped | Permits, vendor register, mailroom intake, gate admin | `FRONT_DESK` records gate events in permit v0 and gate-lite |
| Tenant admin (`TENANT_ADMIN`) | Tenant-wide | High | Everything in the tenant | Tenant-wide suspension extension needs a second approver (§12) |
| Committee member (association roles, R1 RWA-02..06) | Future association roles | Authenticated | Approvals (procurement, permits, suspensions) under SoD | Related-party declarations (P4) |
| **Guard on a shared gate device** | **Proposed:** property-scoped gate-device credential + per-guard shift PIN (§6) | Low; device may be unmanaged | Check-in/out, parcel intake/handover, pass lookup by token only | Not an `identity.user` with a password; guard is a roster entry |
| **Pass-only worker** (maid, cook, driver, rider, technician, tutor) | **Not a user.** `visitors.pass_holder`, per-tenant id | None (bearer of a pass) | Nothing in the system | Data principal without an account (§7) |
| **Vendor supervisor / admin** | `identity.user` with `ExternalRoles` grant, `subject_org_id`, `expires_at`; MFA at 2+ tenants (R2-F05, F06) | Authenticated, org-scoped, external | Own vendor's documents, own workers' pass *requests*, own work orders | Global user, single-tenant token (ADR-0013) |
| **Aggregator / partner system** (quick-commerce, instant-help, AMR, EV) | Tenant-scoped connection, write-only secret (ADR-0016 shape, R2-F17) | Untrusted input, authenticated by HMAC | `POST /webhooks/partners/{provider}/{tenantId}/{connectionId}` only | Can only create *pending* requests |
| Messaging / AV / storage providers | Sub-processors | Trusted processor | Outbound only | AV engine is a new approved download |
| Platform admin (`PLATFORM_ADMIN`) | Platform scope (ADR-0012) | High | Tenant data only via ADM-06 support session | Platform suspend of a vendor user |
| Law enforcement, courts, regulators | External, no account | — | Nothing directly; through the property (§17) | Lawful-request runbook O-03 |

### 1.2 Trust-boundary diagram

```mermaid
flowchart LR
  subgraph Internet["Untrusted network"]
    R[Resident PWA]
    VS[Vendor supervisor PWA]
    GD["Gate device<br/>(shared, low-end, may be offline)"]
    AG[Aggregator / partner system]
    W(("Pass-only worker<br/>(no account, carries QR or code)"))
  end

  subgraph Edge["TB1: API edge (TLS, rate limits, X-Client-Version)"]
    API["/api/v1<br/>Bearer tokens, single-tenant"]
    WH["/webhooks/partners/{provider}/{tenantId}/{connectionId}<br/>HMAC + timestamp + nonce"]
  end

  subgraph App["TB2: application layer (authorisation, permission checks)"]
    VIS[visitors]
    VND["vendors (+ procurement module)"]
    EO[estate-ops]
    INT[integrations]
    REC[receivables]
    BKG[bookings]
    COM[communications]
  end

  subgraph Data["TB3: PostgreSQL, one schema per context, RLS FORCE"]
    DB[(ps_app under app.tenant_id / app.property_id)]
    SYS[(ps_system: enumerate and fan out only)]
  end

  subgraph Worker["TB4: worker (BullMQ), jobs carry tenantId + propertyId"]
    AV[AV scan + EXIF strip]
    SWP[retention sweeper]
    RMD[expiry reminders]
  end

  OBJ[("Object store<br/>quarantine/ and released/ prefixes, UUID keys")]

  W -. shows QR / code .-> GD
  R --> API
  VS --> API
  GD -->|"gate-device credential + guard PIN"| API
  AG --> WH
  WH --> INT
  INT -->|"outbox: integrations.pass-request.received.v1 (ids only)"| VIS
  API --> VIS & VND & EO & BKG
  EO -->|"published query: AccountStanding only (G3)"| REC
  EO -->|"outbox: permit fee / deposit"| REC
  VIS & VND & EO -->|"notification.requested (SecretMessageCommand for codes)"| COM
  App --> DB
  Worker --> DB
  SYS --> Worker
  VND -->|"signed upload URL"| OBJ
  AV --> OBJ
  REC x--x|"G1: no import from vendors, visitors, integrations"| VND
```

**Boundaries that the vendor layer adds or stresses:**

| ID | Boundary | What crosses it | Primary control |
|---|---|---|---|
| TB-A | Worker ↔ gate device | A bearer credential (QR, keypad code, handover code) | PT rules (§5): random, hashed, bound, rate-limited, short-lived |
| TB-B | Gate device ↔ API | Check-ins, offline batches, lookups | GD rules (§6): property-scoped device credential, guard PIN, signed events |
| TB-C | Partner ↔ webhook | Pass requests, meter reads | ADR-0016 shape, HMAC with timestamp and nonce (OQ-378), replay window, quotas |
| TB-D | Vendor user (external) ↔ tenant data | Vendor documents, pass requests | `ExternalRoles`, `subject_org_id` + `own_vendor` qualifier, grant expiry, MFA |
| TB-E | Upload ↔ object store ↔ staff device | Licences, certificates, photos | Document pipeline (§11): quarantine, AV, allowlist, EXIF strip |
| TB-F | Vendor contexts ↔ Receivables | Fees, deposits, standing queries | Posture P1–P4; guards G1–G8 (SV-02) |
| TB-G | Tenant A ↔ tenant B (same vendor, same human worker) | Presence, ratings, suspensions | Per-tenant records only; no global profile; copy-on-consent only by an ADR'd `ps_system` job |

---

## 2. Assets

| Asset | Owner context | Class (§13) | Why it matters |
|---|---|---|---|
| Pass tokens, keypad codes, handover codes, device keys, per-shift cache keys | `visitors` | C4 secret | Bearer credentials for a physical door |
| Pass-holder (worker) records and photos | `visitors` | C3 / C4 | Non-user principals; near-biometric photos |
| Household links and schedules | `visitors` | C3 | Reveal routines and who is home |
| Gate events and attendance | `visitors` | C3 | Movement history; volume makes them a bulk-PII target |
| Parcels and handover events | `visitors` (mailroom) | C3 | Dispute evidence; theft target |
| Vendor organisation, documents, approvals, suspensions | `vendors` | C2 / C4 | Compliance evidence; livelihood impact |
| Incident narratives | `vendors` / `visitors` | C4 | Allegations against named people |
| Permits, inspections, evidence photos | `estate-ops` | C3 | Disputes, deposits |
| Procurement records (contracts, quotes, bills, exports) | `vendors` (procurement) | C2 | Fraud and kickback target (SoD) |
| Meter readings and tariffs | receivables | C3 (behavioural) | Billing integrity; occupancy inference |
| Partner connection secrets | `integrations` | C4 secret | Spoofed passes if leaked |
| Receivables ledger and number series | receivables | C2 / financial | Posture P2; NN 6, 7, 9 |
| Audit rows | audit | C3 (ids) + sealed side-car | Accountability, 8 years |

---

## 3. Data-protection roles per flow

The MVP default is unchanged: **the customer (tenant, or the property's association through it) is the data
fiduciary; PropSquare is the processor** (earlier model §1). The vendor layer adds flows where the fiduciary is
less obvious. All rows are counsel questions (CQ-SV02).

| Flow | Proposed fiduciary | PropSquare | Notes |
|---|---|---|---|
| Gate access of a worker (pass holder, events) | Property (association or management company) | Processor | Purpose: entry and safety only |
| A household's own employee (schedule, attendance view) | Household for its own employee's schedule; property for gate events | Processor for both | Split is contested (Track B §6) |
| Vendor organisation and its contact people | Property / tenant | Processor | Sole proprietors are personal data |
| Vendor supervisor account (global user) | PropSquare for the platform account; tenant for grants | Fiduciary for the account only | Earlier §9.5 open question |
| Aggregator pass request (rider token) | Property | Processor | Partner is an independent fiduciary for its own rider data |
| Ratings and incident reports | Property | Processor | Reviewer and subject are both principals |
| Meter readings | Property / collecting entity | Processor | Billing purpose |
| **Platform-wide vendor profile (V13)** | **PropSquare** | **Fiduciary** | Not built; needs ADR-0012 amendment and counsel (R3-F27, R2-F16) |

---

## 4. Threat model T-V01..T-V30 (STRIDE plus privacy)

Categories: STRIDE (S, T, R, I, D, E) plus privacy (Lk linkability, Id identifiability, NC non-compliance, Ab
abuse). "Pack" uses §12.3 of the report: P = permit v0 / developer handover, R = register, G = gate, daily help and
mailroom, C = club / vendor bookings, I = property income, U = utilities, E = institution / estate ops (procurement).
Tests are proposals; final names cite BRD IDs (`VND`, `VIS`, `MLR`, `PMT`, `PRC`, `MTR`) with the T-V id in the
title (test-strategy §2).

| # | Threat | Actor → asset | Cat. | Control | Owner context | Verifying test | Pack |
|---|---|---|---|---|---|---|---|
| T-V01 | Static pass QR photographed or forwarded; someone else enters | Outsider → unit access | S | PT-01..04: opaque ≥ 128-bit token stored as hash, bound to property, window and link; optional thumbnail check (flag); check-in without check-out alerts | visitors | Pass outside its window → refused; second concurrent check-in → flagged (`@concurrency`) | G |
| T-V02 | Keypad or pass-code enumeration | Guard, outsider → passes | S, I | PT-05: ≥ 6 digits, property-scoped, non-sequential; per-device and per-pass rate limits; lockout + alert | visitors | Brute force → 429 then lockout at the configured count; entropy and non-sequence test on generator | G |
| T-V03 | Offline check-ins replayed, forged or back-dated | Compromised device → attendance | T, R | PT-08..10 (if V9 allows offline): device-signed events, monotonic counter, `client_event_id` UNIQUE, maximum offline age, server re-evaluates and stamps `offline_revoked_late` | visitors | Re-posted batch changes nothing; counter gap flagged; revoked-before-event stamped | G |
| T-V04 | Lost or stolen guard device with a cached roster | Thief → bulk PII | I | GD-05..07: minimal cache, per-shift key, TTL ≤ shift, remote revoke, property-scoped credential | visitors, identity | Revoked device → 401; shift key not reissued; cache schema has no phone or full name | G |
| T-V05 | Shared guard login; no one accountable | Guard → audit | R | GD-02: device credential + per-guard shift PIN; audit actor = guard + device | visitors, audit | Every gate audit row carries `guardId` and `deviceId` | G |
| T-V06 | Guard browses residents, phones or household composition | Insider → resident data | I | GD-03: unit code and first name only; no name search; no phones; lookups rate-limited and audited | visitors | Gate credential on resident search → 403; lookup-volume alert fires on the simulated burst | G |
| T-V07 | Parcel handover code guessed, intercepted or reused | Outsider, neighbour → parcel | S | PT-06: 6 digits, hashed, one parcel, 5 attempts then lock, expiry, single use, sent only via `SecretMessageCommand` | visitors (mailroom), communications | Ten parallel wrong codes lock at exactly 5; double handover → one wins; code absent from tables, logs and outbox | G |
| T-V08 | Disputed parcel or entry | Resident, vendor → records | R | Append-only intake/handover/gate events with actor, device, UTC time from injected clock; no UPDATE/DELETE grant | visitors | `ps_app` UPDATE/DELETE on event tables → privilege denied | G |
| T-V09 | Aggregator webhook spoofed or replayed | Attacker → unit access | S, T | HMAC over timestamp + nonce (OQ-378), replay window, idempotent on partner request id, tenant from route + connection (never payload), household confirmation always | integrations, visitors | Bad signature → 401 + alert; replay → no new pass; payload `tenantId` mismatch ignored | G |
| T-V10 | Aggregator floods pass requests | Partner → gate service | D | Per-connection and per-property quotas (429), async inbox | integrations | Burst above quota → 429; other properties' latency unchanged | G |
| T-V11 | Vendor supervisor issues passes for unvetted people | Vendor user → access | E | Supervisor can only *request*; household or property approves; per-vendor caps; audit | visitors, identity | Supervisor POST of an active pass → 403; request over cap → 422 | R, G |
| T-V12 | Multi-tenant vendor user's device stolen (earlier T17) | Thief → many tenants | S | MFA at 2+ tenants (IAM-08), `expires_at` on external grants, platform suspend, no cross-tenant inbox or search | identity | Grant expiry on simulated clock ends access; platform suspend revokes all sessions | R |
| T-V13 | Worker or vendor presence leaks across tenants | Tenant B staff → tenant A facts | Lk, I | Per-tenant records; no global worker profile; subject id per tenant; copy-on-consent only by ADR'd `ps_system` job | visitors, vendors | `pg_namespace` isolation suite covers new schemas; two-tenant twin-record tests per endpoint, job and `ps_system` path | R, G |
| T-V14 | Malicious upload (malware, polyglot PDF, SVG script) | Vendor → staff devices | T, E | DOC-01..08: quarantine, AV, MIME allowlist + magic bytes, no SVG/HTML/macros, `attachment` disposition, size caps | platform, vendors, estate-ops | EICAR test file → `rejected`; SVG and macro-enabled Office refused; download carries `Content-Disposition: attachment` | R, P, E |
| T-V15 | Aadhaar copy or police certificate stored | Staff → worker identity | NC | `vendors.individual_documents` off; masked-Aadhaar attestation when on; Aadhaar-shaped values refused in every text field (VB-09) | visitors, vendors | 12-digit Aadhaar-shaped value → 422 in each free-text field; refused type → 422 | R, G |
| T-V16 | Worker photo reused (face matching, EXIF home location) | Insider, partner → worker | Id | `gate.worker_photo` off by default; EXIF stripped; thumbnail only on devices; no face recognition | visitors | Stored image has no EXIF/GPS; flag off → upload refused | G |
| T-V17 | Fake, extortionate or retaliatory ratings | Resident, vendor → reputation | R, I, Ab | `vendors.ratings` off; visit-linked, one per visit, reviewer hidden from vendor, codes before text, moderation, right of reply | vendors | Rating without a visit → 422; vendor read omits reviewer | R (deferred) |
| T-V18 | Wrongful suspension or blacklist | Committee → worker | NC, R | Reason code, review date, appeal, second approver for tenant-wide, audit, never cross-tenant | vendors, visitors | Suspension without review date → 422; tenant B cannot see it; tenant-wide by one approver → 409 | R, G |
| T-V19 | Gate access used to coerce payment | Committee → household, worker | Ab, NC | Essential-access rule: rule kinds are a closed set with no standing predicate | visitors (domain) | Domain test: no rule kind can reference standing; `visitors` does not bind `AccountStandingQuery` (G3 binding test) | G |
| T-V20 | Health inferred from vendor category or recurring visit | Guard, committee → resident | I, Id | `sensitive` category flag → neutral label, short retention, no analytics | visitors, vendors | Guard view shows "personal visitor"; reports exclude sensitive categories | G |
| T-V21 | Child named on a pass; roster to vendor; child gate events tracked | Vendor, guard → minor | NC | No child names on passes; guardian-only enrolment; no roster read for vendors; CAP-03 controls | visitors, bookings | No vendor-facing or gate read returns a minor's member id or name | G, C |
| T-V22 | Household routine inferred from deliveries or meter reads | Insider, report reader → household | Lk | Minimal fields, 30-day delivery logs, aggregated interval reads, minimum cohort in reports | visitors, receivables, reporting | Report below cohort threshold → suppressed | G, U |
| T-V23 | Consumer→vendor money creeps in | Product change → posture | T (reg.) | P1–P4; guards G1–G8 (SV-02) | all | G1–G8 contract tests (test-strategy §6) | all |
| T-V24 | Codes, tokens or worker PII in logs, events, Sentry, messages | Ops staff, processors → secrets | I | `SecretMessageCommand`; allowlist (OQ-341/345); redaction tests; Sentry scrubbing | all new contexts | Redaction test per context (§14) | R, G |
| T-V25 | Gate outage or morning-peak overload; unsafe paper fallback | Load, outage → safety | D | 99.9% measured for a quarter, capacity tests, degraded-mode runbook, no maintenance 05:00–23:00 | visitors, SRE | k6 morning-peak profile; game-day drill | G |
| T-V26 | Bulk export of worker or gate data | Insider → worker PII | I | Export permission, purpose code, audit, async signed URL, row caps; lawful-request runbook | visitors, vendors | Export without permission → 403; audit row carries purpose code | R, G |
| T-V27 | Masked-relay mapping leaks real numbers; calls recorded | Processor → contacts | I | Deferred (R3-F24); interim: never show a resident's phone to vendor or guard | — | Contract test: no `phone`/`mobile` field in guard or vendor-facing responses | deferred |
| T-V28 | Turnover declaration under-stated or edited after invoicing | Vendor, staff → property income | T | Declarations immutable and versioned; maker-checker; evidence; invoice snapshot | `leasing` / receivables | Edit of a used declaration → 409 `INVALID_STATE` | I |
| T-V29 | Meter-reading import altered, duplicated or rolled back | Staff, vendor → utility bills | T | Batch hash; idempotent on (meter, period); monotonic check; anomaly threshold; maker-checker; readings in run snapshot (R2-F09) | receivables | Concurrent duplicate import → one batch; negative consumption → held; late reading → `PREVIEW_STALE` | U |
| T-V30 | Procurement kickback: one person raises, approves and passes a bill | Committee, staff → funds | E, T | SoD matrix (requester ≠ approver ≠ bill passer), interest declarations, three quotes as data | vendors (procurement) | SoD test per transition; undeclared related party blocks award | E |

**Earlier threats still in force:** T17 (carried as T-V12), T19 (guardian/child shredding), T21 (breach). See the
earlier model §2.

---

## 5. Pass, token and handover-code design rules

These rules feed ADR draft SV-05. They treat every code as a **bearer credential for a physical door** (R3-F02).

**Reconciling R2 and R3.** R3 asks for opaque random tokens stored hashed; R2-F12 designs signed short-lived
tokens for offline verification. Both are kept: the **opaque token is the default**; the **signed token exists only
if V9 allows offline** and carries no PII.

| ID | Rule |
|---|---|
| PT-01 | **Online pass token:** ≥ 128 bits from a CSPRNG, base64url, opaque. Stored only as a hash (HMAC with a per-environment pepper so a DB read cannot replay). Never sequential, never derived from a phone number, unit or name. The pass row id is a UUID v7 and is never the token. |
| PT-02 | **Binding:** a token resolves to exactly one pass, bound to `property_id`, a validity `tstzrange` in UTC computed from the property timezone, and (for daily help) the household link and schedule. The server decides every online check-in (API-04). |
| PT-03 | **Rotation and revocation:** revoking a pass or a link invalidates its token immediately for online checks. Re-issue creates a new token; old hashes are deleted. Recurring daily-help passes rotate at a configurable interval (*suggestion: 90 days*) and on any de-link. |
| PT-04 | **Anomaly:** a second check-in without a check-out, or a check-in at two gates within a configurable interval, raises an in-app alert to the guard and an event for the manager. It never blocks automatically (essential access). |
| PT-05 | **Keypad fallback:** ≥ 6 digits, unique among the property's live passes, random. Rate limits per device and per pass (*suggestion: 5 failures / 10 min per device; 10 / hour per pass*), then lockout and a `pass-brute-force` alert. Keypad codes are never shown on guard screens after entry. |
| PT-06 | **Handover code (mailroom):** 6 digits, CSPRNG, hashed, bound to one parcel, **single use**, 5 wrong attempts lock the parcel (unlock by staff with audit), expiry at collection or return. Sent **only** through `SecretMessageCommand` (ADR-0005 addendum A1: the secret is never stored in communications). |
| PT-07 | **Delivery pre-approval:** a time-boxed pass (*suggestion: ≤ 2 hours*), platform code only, no item description, no rider phone. Aggregator-originated requests are `pending` until the household confirms (no auto-approval at first, R3-F09). |
| PT-08 | **Offline signed token (only if V9 = yes):** Ed25519 per property with `kid`, payload = pass UUID, property id, validity (≤ one shift or one day), nonce; **no name, unit label or photo**. Keys rotate; old `kid` accepted only until its tokens expire. |
| PT-09 | **Revocation freshness:** devices pull revocation deltas (ids only) at a configurable interval (*suggestion: ≤ 5 min online*); maximum offline age (*suggestion: ≤ shift length*), after which the device refuses offline checks. Target: revocation effective at the next online check-in; offline within the maximum age (O-06). |
| PT-10 | **Offline events:** queued with a client UUID v7, device counter (monotonic) and device signature; posted to `POST /properties/{propertyId}/gate-events:batch` with `Idempotency-Key`; `client_event_id` UNIQUE; server re-evaluates every event and stamps `online`, `offline_verified` or `offline_revoked_late`; counter gaps flagged. Logic stays on the server. |
| PT-11 | **Printed permit QR (permit v0):** carries the permit UUID and a random verification token (NN 8 pattern, as RCT-08); `FRONT_DESK` resolves it in `estate-ops`; it is not a pass and opens nothing by itself. |
| PT-12 | **Secrets hygiene:** tokens and codes never appear in logs, traces, Sentry, outbox payloads, URLs (except the QR/link itself delivered via `SecretMessageCommand`), audit before/after values, exports or reports. |

---

## 6. Guard device model

Owner ruling V9 (offline) and V12 (build or interoperate) come first. The rules hold for gate-lite (online PWA on
any phone) and full gate.

| ID | Rule |
|---|---|
| GD-01 | **Device enrolment:** a property manager enrols a device and receives a one-time enrolment code; the device gets a **property-scoped gate-device credential** (no tenant-wide grant, no access outside the gate API). Revocable per device; listed with last-seen time. |
| GD-02 | **Attribution:** each guard unlocks the device for a shift with a **per-guard PIN** (≥ 6 digits, rate-limited, lockout). Audit actor = guard roster id + device id (ADM-01). Shift handover forces re-entry. |
| GD-03 | **Least privilege:** guard sees unit code and first name only for a scanned pass; no resident name search, no phone numbers, no household composition, no balances or standing. Approvals go to the household as an in-app push; the guard sees only approved / declined / waiting. |
| GD-04 | **Lookup control:** lookups by unit are rate-limited and audited; a volume anomaly alerts (T-V06). |
| GD-05 | **Cache (only if V9 = offline):** minimal roster for that property: pass id, validity, unit code, first name, optional thumbnail (only if `gate.worker_photo` is on). Encrypted at rest with a per-shift key issued by the server. |
| GD-06 | **Cache lifetime:** TTL ≤ shift length; wiped on shift end, on revoke and on credential expiry. The shift key is never reissued to a revoked device. |
| GD-07 | **Loss:** "device lost" in the console revokes the credential, rotates the property's offline signing key if the device held offline capability, and opens an incident (runbook O-01). |
| GD-08 | **Session model:** the device credential is a separate token kind from ADR-0013 user sessions (no refresh-token family shared with people). It needs an ADR-0013 addendum. |
| GD-09 | **Language and literacy:** UI strings externalised; icon-first; regional language packs (COM-14 is R2, so gate UI i18n is a pack dependency). |
| GD-10 | **Paper fallback:** a printed register template; later digitisation with `source = manual_backfill` and the entering staff member as actor (runbook O-01, R3-F22). |

---

## 7. Worker (non-user) data-principal model

Feeds ADR draft SV-06. Applies to pass-only workers, riders, technicians, tutors and the property's own staff who
have no login.

| ID | Rule |
|---|---|
| WK-01 | **One owner of the person:** `visitors.pass_holder` owns the worker record (R2-F04). `vendors` owns the organisation; the pass holder carries an optional `vendor_id` UUID (no FK). No second copy in `vendors`. |
| WK-02 | **Subject id = per-tenant `pass_holder.id`.** Never HMAC(mobile) for workers: that would link one human across tenants (R3-F03). The same human in two tenants is two records with two keys. |
| WK-03 | **Minimal fields:** display name (sealed under the subject key), trade code, optional photo reference (flag), verification **status, date and issuer code** only, optional `vendor_id`. No Aadhaar number, no ID copy by default, no date of birth, no address. Mobile only if the worker wants SMS notices, sealed. |
| WK-04 | **Notice:** at enrolment, a printable or SMS notice in the worker's language (property's template, data) stating purpose (entry and safety), retention, and the property's grievance contact. The enrolling household or staff records an **attestation** that notice was given (who, when, language). |
| WK-05 | **Lawful basis:** counsel to decide between consent and legitimate use; consent as a condition of work is contested (CQ-SV03). The design supports both: the attestation row can carry `basis_code`. |
| WK-06 | **Rights path:** access, correction, erasure and grievance go **through the property** (fiduciary): staff raise a data-principal request on the worker's behalf (§15). |
| WK-07 | **Erasure:** shred the subject key; gate events keep ids only; audit rows unchanged (OQ-16 pattern); photo objects deleted; passes revoked. |
| WK-08 | **Retention:** per class (§13); de-link + *90 days* → shred unless another active link exists in the same tenant. |
| WK-09 | **Cross-tenant:** no global worker profile, no shared blacklist, no "also works at". Copy-on-consent (`vendors.cross_tenant_copy`, Track F) only after an ADR: consent recorded in the target tenant, copy by a `ps_system` job naming both tenants, two-tenant isolation test plus a negative test without consent. |
| WK-10 | **Purpose lock:** worker data is never used for marketing, analytics beyond aggregate attendance counts, or any vendor-facing profile. No marketing messages to workers. |
| WK-11 | **Own staff:** the property's own employees without logins follow the same model (shift attendance in `visitors`); payroll stays out (F4). |
| WK-12 | **Supervisor-visible data:** a vendor supervisor sees only its own workers' pass *requests* and their status, never gate events of other vendors or household schedules. |

---

## 8. Children

Earlier CH-01..CH-13 (consent ledger, dependents without contact, guardian-only notices, open/click off for minors,
OQ-376) are a **prerequisite**: any child-facing vendor feature waits for CAP-03 (W2) and counsel.

| ID | Rule |
|---|---|
| CHV-01 | No child name, age or photo on any pass (tutor, coach, nanny, driver). Passes are unit-level. |
| CHV-02 | Enrolment in vendor-run classes or camps only by a guardian (CH rules); the vendor sees a **count**, never a roster, and never member ids of minors. Rosters are not exportable to vendors. |
| CHV-03 | No tracking of minors at the gate: a child leaving with a nanny is not recorded as a child event; no attendance analytics on minors. |
| CHV-04 | No vendor marketing to minors; promotional content to guardians only, with marketing consent (TCCCPR, DPDP s.9). |
| CHV-05 | POCSO-style police-verification attestations for vendors working with children are **status records** ("sighted on date X by staff Y"), with renewal reminders; PropSquare does not verify. |
| CHV-06 | Test: no vendor-facing or gate-facing read returns a minor's member id, name or age (T-V21). |

---

## 9. Health-adjacent visits

| ID | Rule |
|---|---|
| HV-01 | Category vocabulary gains a `sensitive` flag (data, NN 12): home nurse, physiotherapist, dialysis technician, counsellor, de-addiction, palliative care, and any category the property marks. |
| HV-02 | Sensitive categories are shown on guard devices, in exports and in reports as a neutral **"personal visitor"**; the trade code is visible only to the linking household and `PROPERTY_MANAGER`. |
| HV-03 | Shorter retention (*30 days after expiry*), no attendance analytics, no category counts per unit. |
| HV-04 | **VB-02 restated** (R3-F13): "no link below building level" applies to hospital and institutional campuses. Residential passes may reference the unit but never a health category or reason. |
| HV-05 | No clinical data anywhere; home-health vendors are F4 (outside the platform). |

The report and the R3-F13 disposition say "visitor"; R3 says "personal visitor". This model uses "personal visitor"
so that it differs from the ordinary visitor pass label (to confirm in UX).

---

## 10. Consumption and delivery data

| ID | Rule |
|---|---|
| CD-01 | Billing keeps per-period quantities on invoice lines (financial retention, NN 6). |
| CD-02 | Raw interval reads (AMR) kept *13 months*, then aggregated to the billing period. |
| CD-03 | Delivery logs hold platform code, window and timestamps only, *30 days*; never item descriptions or order values. |
| CD-04 | Reports aggregate with a minimum cohort (*suggestion: ≥ 5 units*); smaller cells are suppressed. No per-household analytics for staff. |
| CD-05 | Meter reads are visible to that unit's members and billing roles only; not to guards, committee members (except in aggregate) or vendors. |
| CD-06 | Partner payloads: the allowlist gains `*Qty` and `*Units` (integers, R2-F17); no names or phones in `integrations` raw storage. |

---

## 11. Documents pipeline

Today `packages/infrastructure/platform/src/s3/s3-upload-signer.ts` signs `image/jpeg` ≤ 5 MB for logos and
signatures, with no scanning (R3 context). The vendor layer needs a platform capability (about 0.5–1 TI, counted
once) and one approved download (AV engine; candidate to be chosen by the owner).

| ID | Rule |
|---|---|
| DOC-01 | **Document types are data** (NULL-tenant platform rows + tenant overrides, ADR-0004 addendum pattern): allowed MIME list, size cap, sensitivity class, retention class, validity required. |
| DOC-02 | **Quarantine:** uploads go to `quarantine/{uuid}` via a signed POST policy with `content-length-range` and `Content-Type` fixed; the object is unreadable to clients until released. |
| DOC-03 | **Verification in the worker:** magic-byte check against the declared type; AV scan; PDF checks (no JavaScript, no embedded files, no launch actions); Office only without macros (or refused: *suggestion: refuse Office, accept PDF/JPEG/PNG*). Pass → copy to `released/{uuid}`; fail → `rejected` with a reason code; the quarantine object is deleted. |
| DOC-04 | **Refused outright:** SVG, HTML, XML, archives, executables, macro-enabled formats. |
| DOC-05 | **EXIF strip** on all images (server-side re-encode); thumbnails generated server-side. |
| DOC-06 | **Downloads** only through short-lived signed URLs with `Content-Disposition: attachment` and `X-Content-Type-Options: nosniff` (API-07); storage keys are UUIDs (NN 8). |
| DOC-07 | **No individual identity documents by default** (`vendors.individual_documents` off). Verification is status, date and issuer code. If a property enables uploads: masked-Aadhaar attestation required, full Aadhaar refused (OCR is not assumed; the attestation is the control), object encrypted, retention *verification recorded + 30 days*, every view audited. |
| DOC-08 | **EPF/ESI evidence** is an aggregate challan only; per-worker UAN lists are refused by the type definition and by an upload attestation. |
| DOC-09 | **Backlog and failure:** AV backlog and failures alert (O-05); a document stuck in quarantine past a stored SLA alerts; nothing is auto-released on scanner failure (fail closed). |
| DOC-10 | **Never behind a flag:** scanning, allowlist and EXIF strip apply to every upload path, including inspection photos and permit evidence. |

---

## 12. Ratings, incidents and suspensions: due process

| ID | Rule |
|---|---|
| DP-01 | **Ratings deferred** (`vendors.ratings` off). V8: private feedback to the property by default; public (property-internal) ratings only for business vendors, after the moderation SOP. Never for individual domestic workers. |
| DP-02 | When built: one rating per recorded visit; structured codes before optional text; reviewer identity hidden from the vendor; no incentives; moderation SLA; right of reply; takedown runbook (IT Rules timelines per counsel); ratings **never** trigger suspension automatically; neutral sort, no paid ranking (P3). |
| DP-03 | **Incidents:** reason codes plus a restricted narrative (C4) visible to named roles only; narrative sealed under the reporter's and subject's keys (shredding either removes it); never in integration payloads or exports by default. |
| DP-04 | **Suspension:** reason code, mandatory review date, notice to the vendor or (through the household or property) the worker, right of reply, appeal, audit. Expiry on the review date unless renewed by a person. |
| DP-05 | **Scope:** property by default. Tenant-wide extension needs a second approver (TENANT_ADMIN or committee) and its own reason. **Never cross-tenant.** The R3-F11 disposition's "never shared across properties without decision V13" is read as "across tenants"; across properties of one tenant the second-approver rule applies (to confirm with the owner). |
| DP-06 | **Related parties (P4):** a vendor related to the tenant, developer, an affiliate or a committee member is disclosed; no approval badge unless the association approves; the related member cannot approve, rate or suspend that vendor. |
| DP-07 | **Wording:** "verified" means "the property recorded that it checked X on date Y" (Track G §7.2); PropSquare never claims to verify. |
| DP-08 | **Essential access:** suspension of a vendor never blocks a household's own help or a medical visit by rule; the guard sees the restriction and the household is notified. |

---

## 13. Data classification and retention

**Classes:** C1 public · C2 internal business · C3 personal · C4 sensitive personal or secret (restricted roles,
encrypted or sealed, every read audited). Financial records follow NN 6: never deleted; personal names shredded on
erasure (OQ-78). Lawful-basis entries are **assumptions for counsel** (CQ-SV02, CQ-SV03). Retention in *italics* is a
suggestion. Roles in "Who can see" use today's names plus the proposed `GATE_DEVICE` credential and `ExternalRoles`
(`VENDOR_SUPERVISOR`); PLATFORM_ADMIN sees tenant data only through an ADM-06 support session.

| Data class | Examples | Class | Owner context | Lawful basis (assumption) | Retention | Deletion method | Who can see |
|---|---|---|---|---|---|---|---|
| Vendor business master | Legal or trade name, GSTIN, company PAN (sealed), categories, status, payment handle (display) | C2 (C3 for sole proprietors) | vendors | Contract / legitimate use | *Relationship end + 3 years*; 8 years where on a financial document | Delete row; financial documents keep a snapshot; proprietor name shredded | Property staff; vendor's own supervisors; residents see directory fields only |
| Vendor business documents | PSARA, FSSAI, insurance, trade licence, AMC contract | C2 | vendors | Legal obligation of the property / contract | *Superseded or expired + 3 years* (longer where a regulation says so) | Delete object; keep register row (type, validity, status) | PROPERTY_MANAGER, AUDITOR, own vendor supervisors |
| Vendor contact person | Name, mobile, email of owner or supervisor | C3 | vendors (identity if a login) | Contract | *Relationship end + 1 year* | Shred (user id or per-tenant contact id) | Property staff; residents see a masked or relay contact only |
| Pass-holder (worker) record | Sealed name, trade code, verification status/date/issuer, optional vendor id | C3 | visitors | Consent or legitimate use for security (CQ-SV03) | *Last link ended + 90 days* | Shred per-tenant subject key; keep ids | Linking household; PROPERTY_MANAGER, FRONT_DESK; guard sees first name only on scan; own vendor supervisor sees request status |
| Worker photo | Thumbnail, original | C4 | visitors | Consent (flag on) | *With the pass-holder record*; device cache ≤ shift | Delete objects; cache wiped | Linking household; FRONT_DESK; guard thumbnail on scan |
| Worker identity or police documents (only if enabled) | Masked-Aadhaar copy, police certificate | C4 | visitors | Legal obligation where a police order applies; else consent | *Verification recorded + 30 days* | Delete object; keep status | PROPERTY_MANAGER only; every view audited |
| Notice attestations | Who gave notice, when, language, basis code | C3 | visitors | Proof of compliance | *Pass-holder retention + 3 years* (limitation, counsel) | Delete row | PROPERTY_MANAGER, AUDITOR |
| Household links and schedules | Worker ↔ unit, days, hours | C3 | visitors | Contract of the household / legitimate use | *Link end + 90 days* | Delete | Linking household; FRONT_DESK; guard sees "expected today" only |
| Gate events and attendance | Pass id, direction, gate, device, guard, times, verification code | C3 | visitors | Legitimate use (security) | *90 days default, configurable to 1 year* | Monthly partition drop | FRONT_DESK, PROPERTY_MANAGER; household for its own links; no vendor access except own-worker counts |
| Delivery pre-approvals and logs | Platform code, window, unit | C3 | visitors | Legitimate use | *30 days* | Hard delete | Household; FRONT_DESK |
| Aggregator raw payloads and projections | Signed requests, rider opaque token | C3 | integrations | Legitimate use | *30 days* | Delete | Nobody in the UI; SRE through support session |
| Mailroom parcels | Carrier, size, shelf, unit, intake and handover events | C3 | visitors (mailroom) | Legitimate use | *Collected or returned + 90 days* | Hard delete | Household; FRONT_DESK |
| Pass tokens, handover codes, device keys, shift keys | Hashes or ciphertext only | C4 secret | visitors, identity | — | *Until expiry or use + 1 day* | Delete hash; rotate key | Nobody (verify-only) |
| Partner connection secrets | Write-only per connection | C4 secret | integrations | — | Until rotated or connection closed | Destroy ciphertext | Nobody (write-only API) |
| Permits | Unit, dates, crew count, contractor org, approvals, rule version, standing snapshot (flags only) | C3 | estate-ops | Contract (property rules) | *Closed + 3 years*; fees and deposits follow the ledger | Delete non-financial parts; shred requester name | Requesting household; PROPERTY_MANAGER, FRONT_DESK (today's list) |
| Inspection and snag photos | Permit completion, defect evidence | C3 | estate-ops | Contract | *Permit closed + 3 years*; defect logs *RERA defect-liability end + 1 year* | Delete object | Household; PROPERTY_MANAGER; association |
| Ratings and feedback | Visit id, codes, optional text | C3 | vendors | Consent | *2 years, or vendor delisted + 1 year* | Delete | PROPERTY_MANAGER; vendor sees aggregate and text without reviewer |
| Incident and suspension records | Reason codes, sealed narrative, review dates, appeals | C4 | vendors / visitors | Legitimate use; legal claims | *Closed + 3 years* (limitation, counsel) | Shred narrative; keep codes | Named roles only (PROPERTY_MANAGER, TENANT_ADMIN for tenant-wide); subject via appeal |
| Children in vendor activities | Guardian-made enrolments and bookings | C4 | bookings | Verifiable guardian consent | *1 year* (earlier table) | Anonymise member link | Guardian; PROPERTY_MANAGER; vendor sees counts only |
| Sensitive-category passes | Home nurse, physiotherapist, counsellor | C4 | visitors | Consent of household | *30 days after expiry* | Hard delete | Household; PROPERTY_MANAGER; guard sees "personal visitor" |
| Meter readings | Per-period quantity, interval reads, meter attributes | C3 (behavioural) | receivables | Contract (billing) | Period quantities *as invoice lines (8 years)*; interval reads *13 months, then aggregate* | Aggregate | Unit members; ACCOUNTANT, PROPERTY_MANAGER |
| Licence and concession agreements, turnover declarations | Terms, escalation, declarations | C2 | leasing / receivables | Contract; tax law | *8 years from FY end* | Never deleted (financial) | ACCOUNTANT, PROPERTY_MANAGER, AUDITOR; vendor sees own |
| Procurement records | Requests, quotes, POs, bills, three-way match, export files, interest declarations | C2 | vendors (procurement) | Legal obligation (association accounts) | Bills *8 years from FY end*; unchosen quotes *3 years*; export files *7 days* | Delete or object lifecycle | Committee and staff per SoD; AUDITOR |
| Vendor bank details (export only) | Sealed, write-only | C4 | vendors (procurement) | Contract | *Relationship end + 90 days* | Destroy ciphertext | Nobody (export path only) |
| Principal-employer evidence | Aggregate EPF/ESI challans, contractor codes | C2 (C3 if per-worker: refused) | vendors | Legal obligation | *8 years* | Delete object | PROPERTY_MANAGER, AUDITOR |
| Masked-relay mapping (if built) | Number pool ↔ party | C3 | communications | Legitimate use | *Mapping expiry + 30 days*; no recordings | Delete | Nobody in the UI |
| Data-principal requests from non-users | Access, correction, erasure, grievance records | C3 | identity / audit | Legal obligation | *3 years* | Delete | PROPERTY_MANAGER, DPO (support session) |
| Exports of worker or gate data | Generated files | C3 | owning context | As the source class | Signed URL minutes; object *7 days* | Object lifecycle | The requester only; audited with purpose code |
| Audit rows for all of the above | `audit.audit_log` ids + sealed side-car | C3 | audit | Legal obligation | 8 years (ADR-0014) | Partition drop; side-car shredded earlier | AUDITOR; PLATFORM_ADMIN via support session |

**Mechanism (earlier model §7, unchanged):** retention policy as data per tenant and class with these platform
seeds (NN 12); a `ps_system` sweeper only enumerates tenants and fans out; each per-tenant job runs as `ps_app` under
RLS; finance classes are shredded instead of deleted; legal hold per tenant or subject suspends sweeping; a summary
audit per run; an alert on failure or skip. `visitors.gate_event` uses monthly partitions so retention is a partition
drop (as audit).

---

## 14. Logging, redaction and event-payload additions

Extends CLAUDE.md §10, the OQ-341/OQ-345 allowlist and the earlier model §5 and §8.3.

| Item | Rule | Test |
|---|---|---|
| New redaction keys (pino, OpenTelemetry attributes, Sentry scrubbing) | `passToken`, `token`, `handoverCode`, `keypadCode`, `pin`, `deviceKey`, `shiftKey`, `signature`, worker `displayName`, `photoKey` URLs, partner `secret`, `riderRef`, incident `narrative`, document file names | Log-redaction test per new context: emit a log line with each key and assert the sink holds `[REDACTED]` (pattern of `packages/infrastructure/receivables/test/error-redaction.int.test.ts`) |
| Event payloads | `visitors.*`, `vendors.*`, `estate-ops.*`, `integrations.*` events carry `*Id`, codes, `*At`, `*Qty`, `*Units`, `recorded*Minor` only | Allowlist test per event schema (pattern of `packages/contracts/src/events/communications-allowlist.test.ts`) |
| Secrets in messages | Handover codes and pass links only through `SecretMessageCommand`; the message row stores no secret | Test: communications tables and outbox hold no 6-digit code or token after a handover |
| Metrics | Labelled by property id and outcome only; never by unit, pass holder or category for sensitive categories | Metric label lint |
| Audit before/after | Worker names, phones and narratives in the sealed side-car (ADR-0014), never plain | Audit PII test (pattern of `apps/api/test/residency-audit-pii.int.test.ts`) |
| Error envelopes | No token, code or name echoed in `message` or `details` | Contract negative tests |
| URLs | No token in query strings except the QR deep link; deep link lands on a page that posts the token and strips it from history | E2E check of history and logs |

---

## 15. DPDP rights handling for non-users

| Step | Rule |
|---|---|
| Intake | The worker contacts the property's grievance contact (named on the notice, WK-04) in person, by phone or by SMS. Staff open a **data-principal request** on the worker's behalf: kind (access, correction, erasure, grievance, nomination), channel, identity check performed (codes only: "known to staff", "pass shown", "vendor confirmed"). |
| Identity check | Proportionate and recorded as a code; no ID copy taken for the request. |
| Access | Export of the worker's own record and own attendance (gate events of their passes only), rendered in a printable format in the worker's language where available; audited with purpose code `dpr_access`; delivered in person or by SMS link (short-lived, `SecretMessageCommand`). Never includes household details beyond unit codes the worker already serves. |
| Correction | Staff edit with version check; audit. |
| Erasure | Revoke passes, de-link, shred subject key (WK-07). Blocked only by a recorded legal hold or an open incident (reason shown to staff). |
| Timelines | As DPDP Rules require (counsel, CQ-SV07); a stored SLA per tenant with reminders on the injected clock. |
| Records | The request record itself is kept *3 years* (§13). |
| PropSquare's role | Processor: supplies the tooling; never responds to the worker directly; refers any direct contact to the property. |

---

## 16. Breach notification: delta to the earlier outline

The earlier model §11 applies unchanged (detect → triage → contain → assess → CERT-In → notify tenant-fiduciary →
support fiduciary notices → evidence pack → review). Additions for the vendor layer (R3-F28, accepted as an adviser
question):

1. **Assess** adds: affected pass holders per property; whether gate tokens, handover codes, device keys or partner
   secrets were exposed (treat as credential exposure: mass revoke and re-issue); whether children's or
   sensitive-category records were involved.
2. **Contain** adds: revoke all gate-device credentials of affected properties, rotate offline signing keys,
   rotate partner secrets, invalidate outstanding handover codes (re-issue through `SecretMessageCommand`).
3. **Notify non-user principals:** PropSquare supplies the fiduciary an affected-record list **by property**
   (ids and sealed names decrypted only in the property's export, audited); the property notifies workers by SMS
   where a number exists or by a printed notice at the gate in the workers' languages. PropSquare drafts templates.
4. **Partners:** notify affected partner systems under the DPA if their request data was involved.
5. **Physical risk:** if gate credentials were exposed, the runbook tells the property to switch to guard-verified
   entry (paper fallback) until re-issue completes.

---

## 17. Law-enforcement and legal requests

PropSquare is the processor; requests go to the fiduciary (runbook O-03).

1. A request reaching PropSquare is logged, acknowledged and referred to the property's designated contact; counsel
   is informed. No disclosure without the property's instruction and counsel's review, except where law compels
   PropSquare directly (counsel to define, CQ-SV09).
2. The property produces the export itself: permission-gated, purpose code `lawful_request` with a reference,
   row-capped, scoped to the named pass holder or period, audited.
3. Gate data under a legal hold is excluded from the sweeper until the hold is lifted.
4. Incident narratives are disclosed only by the property, and only the part requested.

---

## 18. Mapping to CLAUDE.md non-negotiables

| NN | Vendor-layer stress | Control here |
|---|---|---|
| 3 Tenant isolation | Multi-tenant vendors and the same human in many tenants | WK-02, WK-09, T-V13; `pg_namespace` suite; organisation-scoped grants |
| 4 Boundaries | Vendor contexts near Receivables | G1–G8 (SV-02) |
| 6 Ledger-first | Deposits, licence income, meter lines | Ledger only in Receivables; `recorded_*_minor` elsewhere (G7) |
| 8 Numbers are not ids | Permit QR, vendor bill numbers | PT-11; vendor bill number is display only |
| 9 Payment truth | Display-only vendor handle; no vendor collecting entity | P2; G6, G8 |
| 11 No dual writes | Permit saga, pass requests | Outbox events; process manager (SV-04) |
| 12 Configuration is data | Categories, document types, permit and access rules, sensitive flag, retention | DOC-01, HV-01, §13 mechanism |
| 14 No real PII | Workers and vendors in seeds | Test-strategy §9 synthetic seed |

---

## 19. Counsel questions (for the LG-04 bundle)

| ID | Question |
|---|---|
| CQ-SV01 | Does a property-curated directory with no ordering or payment make PropSquare an e-commerce entity, operator, intermediary or aggregator (P1, P2)? |
| CQ-SV02 | Fiduciary split for worker data: property for gate access, household for its own employee's schedule? Is PropSquare ever a joint fiduciary? |
| CQ-SV03 | Lawful basis for pass-holder data: consent (and whether consent as a condition of work is valid) or legitimate use for security? |
| CQ-SV04 | Worker photos: are they biometric or sensitive in practice; is "off by default, no face matching" sufficient? |
| CQ-SV05 | Aadhaar: is a masked-Aadhaar copy permissible for a property; is refusing all copies the safer default? Police-verification certificates as documents? |
| CQ-SV06 | POCSO reach: does a clubhouse offering classes to children become an institution under the POCSO Rules 2020? Duties for one-to-one home tutors? |
| CQ-SV07 | Rights-request timelines and notice language duties for non-user principals; is SMS or a printed notice adequate? |
| CQ-SV08 | Breach notification to non-user principals through the property: who notifies, by what means, and within what time (R3-F28)? |
| CQ-SV09 | Law-enforcement requests: when can PropSquare (processor) be compelled directly; what must it refer? |
| CQ-SV10 | Ratings and suspensions: defamation and livelihood exposure; IT Rules 2021 grievance officer and takedown timelines if ratings exist. |
| CQ-SV11 | Retention periods per class (§13), limitation periods for incidents, and the CERT-In log-retention period. |
| CQ-SV12 | State domestic-worker welfare boards (Karnataka draft 2025, Tamil Nadu, Maharashtra): any reporting duty for RWAs or platforms (R1-F21)? |
| CQ-SV13 | Essential-access rule: is blocking domestic help or deliveries for dues lawful anywhere; does the rule need jurisdictional exceptions? |
| CQ-SV14 | Copy-on-consent of vendor documents between tenants: is the vendor's consent sufficient, and who is fiduciary for the copy? |

---

## 20. Issues found while compiling this model

1. **Token design tension (R3-F02 vs R2-F12):** resolved here as opaque default + signed offline token only under
   V9 (§5). SV-05 should state both.
2. **Photo cache wording:** R3-F06 says "inside the shift cache"; its disposition says "never cached beyond the
   token's validity". GD-06 uses the stricter of the two (shift ≤ token validity), to confirm in SV-05.
3. **Suspension scope:** the R3-F11 disposition says "across properties without V13"; R3 itself says tenant-wide
   with a second approver and never cross-tenant. DP-05 follows R3; owner to confirm.
4. **Sensitive label:** "visitor" (report, disposition) vs "personal visitor" (R3). HV-02 uses the latter.
5. **R3's threat table uses pre-merge context names** (`maintenance`, `compliance`, `procurement`); mapped here to
   `estate-ops` and `vendors` (procurement module).
6. **`docs/runbooks/` now exists** (`release-i5.md`); R3's context line says it does not. The runbooks in the ops
   checklist are still unwritten.
