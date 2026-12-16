# Security and privacy model — vertical expansion

2026-12-13 · research artifact · **descriptive, non-binding**

> This artifact creates no requirement, ruling or decision. It turns the accepted review findings
> ([03-cross-functional-review.md](../03-cross-functional-review.md) C5, C6; [R3](../reviews/R3-security-delivery-qa.md)
> F01–F20) into a dev-ready security and privacy model that a BRD revision can adopt or reject. Every legal
> statement is review-level recall and **must be confirmed by counsel (LG-04) or a CA (LG-05)**. Retention
> periods are left to the owner and counsel; any figure shown is marked *suggestion*.
>
> ADR drafts are referenced as **VX-01..VX-18** (folder `artifacts/adr-drafts/`): 01 settings copy, 02 vocabularies,
> 03 relationships, 04 consent, 05 payer, 06 collection routes, 07 billing schedules, 08 numbering FY,
> 09 grouped orders, 10 money-out, 11 tax documents, 12 leasing, 13 allocation, 14 booking time models,
> 15 estate-operations context map, 16 integrations, 17 roles, 18 scale. NN = CLAUDE.md non-negotiable.

---

## 1. Data-protection roles per offer

The default posture is unchanged from the MVP: **the customer (tenant) is the data fiduciary; PropSquare is
its processor.** PropSquare originates no marketing to residents, guardians, students or staff, and never
uses customer data for its own purposes (analytics across tenants, model training, lead generation).

| Offer | Data fiduciary | PropSquare | Principals newly in scope | Notes for counsel (LG-04) |
|---|---|---|---|---|
| Residential MVP (existing) | RWA or management company | Processor | **Minors already held as `family` members** (doc 04 G4) | Not an expansion problem: fold into LG-04 now (OQC-05) |
| 1a Adult housing (PG, co-living 18+, worker dormitories, working-women hostels) | Operator, or employer for dormitories | Processor | Adult residents; optional guardian/emergency contact as an adult person | Operator is **not** an educational institution; no Fourth Schedule relief. Aadhaar: masked reference only (VB-09) |
| 1b Minors' hostels (after CAP-03 and counsel sign-off) | Operator | Processor | Children, guardians | Verifiable parental consent through the operator; no educational exemption for third-party PG operators (R1 V6) |
| 2 Institutional housing (medical-college and nursing hostels, staff quarters, guest houses) | Institution or hospital trust | Processor | Students (possibly under 18 in first year), staff families, guests | Whether the institution's Fourth Schedule exemption reaches hostel billing is for counsel |
| MOB configuration pack (R1 Commercial) | Building operator | Processor | Doctor-tenants (professional data only) | No patient data; "today board" speciality opt-in per doctor (VB-11) |
| 3 Hospital campus estate (design partner only) | Hospital or trust | Processor | Staff, lessees, attendants **only via opaque HIS pass tokens** | Patient data never enters (VB-01). Attendant bookings carry no admission reference (VB-06) |
| 4 School fee office | School or trust | Processor | Children, guardians, sponsors (RTE) | Fourth Schedule scope for fee billing to be confirmed. Discovery or shadow only until CAP-02..05 (no live-money pilot on student-as-unit) |
| 5 University estate and hostels (ERP partner) | University | Processor; ERP vendor is a separate processor of the university | Students, guardians, sponsors | Integration payloads ids-only (§5) |
| Estate operations (W5, partner-led) | Customer | Processor; IFM partner is a separate processor of the customer, not our sub-processor | Vendor technicians (multi-tenant users) | Technician identity is a global user (identity context). Counsel to confirm PropSquare's role for **platform account data** of multi-tenant users, which no single tenant controls |
| Sub-processors (all offers) | — | PropSquare engages them | — | Email (SES), WhatsApp (Touchbaze), SMS, object storage, Sentry: India residency confirmations (LG-02, OQ-17). The payment gateway is the customer's own merchant relationship (Q-04), not our sub-processor |

**Consent manager.** Registration as a DPDP consent manager (reported as possible from Nov 2026) is **out of
scope** unless counsel says otherwise. The consent ledger (VX-04) is the fiduciary's record, kept by us as
processor.

**Contract terms to add to the customer agreement** (counsel to draft): processor obligations, sub-processor
list and change notice, breach notice to the fiduciary (§11), data return and deletion on exit, audit rights,
prohibition of PropSquare-originated marketing.

---

## 2. Threat model T01–T23 (expansion delta, refined)

Refined from R3 §3. Adds: the wedge in which each threat first becomes live (per C1 order), the ADR draft that
must carry the control, and the test that proves it ([test-strategy.md](test-strategy.md)). STRIDE and
LINDDUN categories as R3.

| # | Threat | First live in | Category | Controls | NN / § | ADR draft | Proving test |
|---|---|---|---|---|---|---|---|
| T01 | Adult claims to be a child's guardian (self-service join, forged relationship) | 1b, 4 | Spoofing | Guardian links created **only** by staff or by an ERP roster through a service account. Residency join requests refuse any dependent or relationship. The verification basis (document sighted, ERP roster id, admission KYC) is recorded as a code in the consent ledger | NN3, §11 BR-ACC-01 | VX-03, VX-04 | CAP-02 integration: join request naming a dependent → 422; consumer API has no relationship-create route |
| T02 | Separated parent sees the other's contact, address, payments, receipts or concessions | 1b, 4 | Disclosure, linkability | Relationship flags `views_financials`, `receives_notices`, `custody_restricted`. Receipt reads scoped to the payer. Split-payer documents show only that payer's share. Restricted records → **404** | NN3, §11 | VX-03, VX-05 | E2E-V07; CAP-02/04 isolation rows |
| T03 | Custody order applied late | 1b, 4 | Disclosure | Staff action "restrict guardian": revokes the link, revokes that guardian's sessions, audited, effective on the next request (ADR-0013 session check) | IAM-09, ADM-01 | VX-03, VX-17 | E2E-V07: next request after restriction → 404 and 401 on refresh |
| T04 | Child turns 18 and the guardian keeps access | 1b, 2, 4, 5 | Disclosure, non-compliance | Majority-transition job at 00:00 property time on the 18th birthday (`birth_date_sealed`, `is_minor` derived on write). Guardian visibility ends unless the new adult consents; consent re-captured from the student | §13 injected clock | VX-03, VX-04 | CAP-02 simulated-clock test; E2E-V08 |
| T05 | Child tracked or profiled (open/click, engagement analytics, booking behaviour) | 1b, 4 | Detectability, non-compliance | Children are never recipients of non-transactional messages. **SES open/click tracking off for any child recipient** regardless of tenant setting (OQ-376 made it configurable; this pins it off for minors). Child-level features excluded from reports, forecasting and exports below aggregate | §10, BR-COM-05 | VX-04 | CAP-03 contract test: message to a minor carries no tracking configuration set |
| T06 | Health inference through attendant passes, ward labels or free-text tickets | 3, MOB | Disclosure, identifiability | Passes never linked below building level. Codes only from the HIS; no free text in HIS-sourced tickets. Speciality on the today board is a per-doctor opt-in | §3 boundary, §10 | VX-15, VX-16, VX-14 | PII allowlist (§5); CAP-16 schema test: pass has no `structureNodeId` below building kind |
| T07 | PII in integration or outbound webhook payloads | 4, 5, 3 | Disclosure | **Allowlist** PII guard (OQ-341 pattern) on every integration and event schema, in CI and at runtime in the integrations relay | §10, NN14 | VX-16 | §5 contract test; alert "PII-guard rejections" must stay 0 |
| T08 | Payee bank account changed before a refund | 1a | Tampering, fraud | Write-only envelope-encrypted payee details; cooling-off; notice to the **previous** contact; fresh approval; name match via the customer's own provider | NN6, NN9, §11 | VX-10 | CAP-08 simulated-clock test; E2E-V02 |
| T09 | Insider raises and approves own refund or write-off | 1a | Elevation, fraud | Separation-of-duties matrix (§4.1), amount bands, per-day and per-payee limits, daily payout report to tenant admin | PAY-07 pattern, ADM-01 | VX-10, VX-17 | CAP-08 permission tests, one per forbidden combination |
| T10 | Batch file altered before upload; duplicate payout on retry | 2, 4 | Tampering | Hash at generation, checked on bank return; idempotent payout per refund; final only on confirmation | NN6, NN9 (D13) | VX-10 | CAP-08 concurrency: double-approve and retry → one payout |
| T11 | Payer identity spoofed on a "received on behalf of" receipt | 4, 5 | Spoofing, repudiation | Payer label **verified** (staff-recorded offline, or sponsor service account) or **declared** ("paid online by payer-declared name") | NN6, RCT | VX-05, VX-09 | CAP-04 unit test on label derivation; receipt PDF snapshot test |
| T12 | Sponsor sees other sponsors' beneficiaries | 4, 5 | Disclosure | Earmark-scoped reads; isolation tests | NN3 | VX-05 | E2E-V15; CAP-04 isolation row |
| T13 | Public verification widened to show names; sensitive property names exposed | all | Disclosure | **Frozen payload** (VB-05); neutral verification display name per property | NN8, ADR-0008, ADR-0017 | VX-11 (documents must not widen it) | Contract test pins the response schema; oasdiff "no new property" rule on that path |
| T14 | Tenant-A IdP signs a user into tenant B; unverified-email account linking | 3, 5 | Spoofing, elevation | SSO session scoped to the asserting tenant; re-authentication on context switch; link on verified email only | NN3, ADR-0013 | VX-17 | E2E-V11 |
| T15 | Leaked SCIM or API token; deprovisioning lag | 3, 4, 5 | Spoofing, elevation | Hashed, scoped, rotatable tokens; never returned after creation; audit; rate limits; deprovision SLO | §11, ADR-0010 | VX-16, VX-17 | CAP-14/15 contract and concurrency tests |
| T16 | SSRF through a customer webhook URL | 4, 5 | Elevation | HTTPS only; resolved-IP denylist; egress proxy; no redirects; re-resolve per delivery | §11 | VX-16 | CAP-15 SSRF suite (§9.4) |
| T17 | Vendor technician device stolen | W5 | Spoofing | MFA (IAM-08) mandatory for users with grants in 2+ tenants; grant expiry; platform-level suspend | NN3, IAM-08 | VX-17, VX-15 | E2E-V12 |
| T18 | Sensitive eligibility attributes (caste category, income, disability, medical) exposed | 2, 4, 5 | Disclosure, non-compliance | Coded flags asserted by the institution, never documents or reasons; aggregate-only reporting (minimum cell size); audit side-car PII | §10, ADR-0014 | VX-13, VX-05 (concessions) | CAP-13 schema test: no free-text reason field; reporting view suppresses cells below threshold |
| T19 | Erasure of a dependent impossible, or shreds the wrong person | 1b, 4 | Non-compliance | Member-id subject for dependents; per-person keys per name field (§8) | ADR-0014, OQ-78 | VX-03 | E2E-V08; CAP-02 unit tests on subject resolution |
| T20 | Data kept beyond purpose | all | Non-compliance | Retention policy as data; `ps_system` sweeper (§7) | §6 roles, NN3 | VX-04 (consent), VX-15 (passes) | Sweeper isolation and simulated-clock tests |
| T21 | Breach not notified in time (DPDP, CERT-In, fiduciary contract) | **MVP already** | Non-compliance | Breach runbook (§11), contact register, log retention configuration | NFR-10, §10 | — (operational; LG-04) | Tabletop exercise before launch and yearly |
| T22 | Third-party funds collected (doctor fees, outlet sales) | MOB, 3 | Regulatory (PA) | Never collect for an entity that is not a collecting entity with its own credential (each route = one entity, one credential) | NN9, Q-13 | VX-06 | CAP-10 integration: plan line whose head routes elsewhere → 422 |
| T23 | Bulk export of student or guardian lists | 2, 4, 5 | Disclosure | Export permission; audit (ADM-01); async export with signed URL (API-07), short expiry, watermark with requester and time; row cap for synchronous exports | ADM-01, API-07 | VX-17 | Export permission and audit tests |

### 2.1 Integrity checks the expansion re-opens (not new threats)

These are existing MVP guarantees that a new design touches. Each needs its existing test suite re-run and
extended, not a new control.

| # | Guarantee | Touched by | What must stay true |
|---|---|---|---|
| I-01 | Template copy-not-link (ORG-03) | VX-01 | A template change never alters a live property; `hasUnits` edits guarded (OQC-01) |
| I-02 | Gapless numbering under row lock (NN7, BR-MNY-05) | VX-06, VX-08, VX-09, VX-10 | Per-entity and per-FY series stay gapless; new series kinds (`refund`, `credit_note`) follow the same lock order (§7 of CLAUDE.md, series last) |
| I-03 | One recurring invoice per account, plan, period (BR-BIL-01) | VX-07 | Kept literally; the no-overlap rule (OQ-72) re-keyed per schedule |
| I-04 | Payment truth from gateway only (NN9, BR-PAY-02) | VX-09, VX-10 | Group-level idempotency on gateway payment id; refunds final only on verified confirmation (D13) |
| I-05 | Only Receivables posts (§3) | VX-12, VX-15 | Leasing and maintenance emit events; Receivables drafts and posts |
| I-06 | No double booking in the database (NN10) | VX-14 | Single inventory mode per space; night model inside the same exclusion |

---

## 3. Children's-data controls

Applies to every offer that may hold a person under 18: residential MVP (already), 1b, 2, 4, 5. **Wedge 1a
onboards no minors**: the 1a template refuses a member whose sealed birth date makes them a minor, and the
operator attests adult-only residency.

| # | Control | Enforcement point | Proof |
|---|---|---|---|
| CH-01 | **Guardian links are created only by the institution**: staff (with the verification basis recorded) or an ERP roster through a service account. No self-service. | Residency use case `LinkGuardian` requires a staff role or a service-account scope; the consumer join flow refuses dependents and relationships | Permission test per role; join-request refusal test |
| CH-02 | **Dependent without contact** (`contact_mode = via_guardian`); a dependent never has a login until counsel's age rule allows it (Track D Q12) | Residency domain; identity refuses invitation of a dependent below the configured age | Unit test; `/me` payload test (no contact fields for dependents) |
| CH-03 | **Relationship flags** per link: `is_payer`, `views_financials`, `receives_notices`, `consent_giver`, `custody_restricted`, dated | Residency `person_relationship` (VX-03); read through the published `RelationshipsOf(memberIds)` query (batched) | Unit tests of the visibility function, one per flag combination |
| CH-04 | **Custody restriction → 404**, never 403, on the child, invoices, receipts, bookings and notices; sessions of the restricted guardian revoked at once | Application use cases in every context that serves child-linked records (residency, receivables, bookings, communications) | Isolation-style test matrix: restricted guardian × every child-linked read endpoint → 404 |
| CH-05 | **No cross-guardian disclosure.** Payer name on a receipt is visible only to that payer and staff. A split payer sees only their share | Receivables read model (VX-05) | CAP-04 tests; E2E-V07 |
| CH-06 | **Majority transition** at 00:00 property time on the 18th birthday: `is_minor` flips; guardian `views_financials` and `receives_notices` end unless the new adult consents; consent re-captured from the student; a guardian who pays may keep seeing **their own** payments and receipts only | Residency scheduled job (`ps_system` enumerates tenants, runs per tenant as `ps_app`); outbox event `residency.member.majority-reached.v1` | Simulated-clock test; isolation test of the job; E2E-V08 |
| CH-07 | **Consent ledger** per purpose and version, append-only, owned by residency; communications enforces at send time in the BR-COM-01 order; withdrawal cancels queued non-transactional messages (`queued → cancelled`, OQ-335) | VX-04 | Concurrency test: withdrawal racing a fan-out; grant test (no UPDATE or DELETE on the ledger) |
| CH-08 | **No tracking of children**: SES open/click tracking off for child recipients (OQ-376 setting overridden per recipient); no engagement metrics per child; children excluded from forecasting and from any report below aggregate | Communications send path; reporting views | Contract test on the provider request; reporting view test |
| CH-09 | **Children are never recipients of non-transactional content** (announcements, promotions). Transactional notices about a child go to the guardian with `receives_notices` | Communications audience resolution | CAP-03 integration test |
| CH-10 | **Minimal child fields**: name, sealed birth date, opaque external reference, coded eligibility flags. No Aadhaar number, no photo unless counsel allows, no address separate from the guardian's | Residency schema; PII allowlist on integrations | Schema review checklist; allowlist test |
| CH-11 | **Support sessions** (ADM-06) need a stated purpose code before showing any record linked to a minor; the purpose is audited; default sessions see child records masked | Platform support-session guard | Test: support session without purpose → child records masked; with purpose → audit row carries it |
| CH-12 | **Exports** of child or guardian lists need an explicit export permission, run async, are watermarked and audited (T23) | Reporting/export use case | Permission and audit tests |
| CH-13 | **1b gate**: a property using a template that allows minors cannot be activated until the tenant records counsel-approved consent text and the consent module is enabled | Tenancy activation use case (configuration, not a code branch per type, NN12) | Integration test |

---

## 4. Money-out controls

**Posture (C6, D13):** PropSquare **never moves money**. It records refunds that the customer executes from its
own bank, or it requests a gateway refund through the collecting entity's own credential **within the gateway's
refund window**. No payout rails, no platform float, no stored card data. A refund aggregate reserves funds at
approval and becomes `paid` only on verified confirmation (VX-10).

State machine (proposal for VX-10): `requested → approved → initiated → paid | failed`; `requested → rejected`;
`approved → cancelled` (before initiation). `paid` only from a signature-verified gateway refund webhook or a
matched bank-return line confirmed under separation of duties. A failure releases the `refund_reserved` ledger
entry. Every transition writes ledger and audit in the same transaction.

### 4.1 Separation-of-duties matrix

✓ = may perform · ✗ = forbidden · "≠" = must be a different person from the named actor on the same refund.

| Action | Fee/front-desk staff | Accountant (requester) | Approver (finance admin) | Payee-detail editor | Tenant admin |
|---|---|---|---|---|---|
| Create or change payee bank details | ✗ | ✗ | ✗ | ✓ (≠ requester, ≠ approver of any refund to that payee within the cooling-off) | ✓ (same rule) |
| Raise refund request | ✓ (up to band A) | ✓ | ✗ for own request | ✗ | ✓ |
| Approve refund | ✗ | ✗ | ✓ (≠ requester, ≠ payee-detail editor; within amount band) | ✗ | ✓ above band B (second approval) |
| Generate bank batch file | ✗ | ✓ | ✗ | ✗ | ✓ |
| Record bank-return / confirm paid | ✗ | ✗ (≠ batch generator) | ✓ | ✗ | ✓ |
| Change limits, bands, cooling-off | ✗ | ✗ | ✗ | ✗ | ✓ (audited; takes effect next property-local day) |
| Write-off or waiver (CAP-07) | ✗ | request | approve (≠ requester) | ✗ | above band |

Bands A and B, per-day and per-payee limits are **settings with a default** (NN12), defaults to be set by the
owner. Self-approval is refused as today (PAY-07). A refused self-approval increments the "SoD bypass attempts"
metric.

### 4.2 Payee bank details

- Collected only when a gateway refund to source is impossible (window passed or instrument gone, R1-F15).
- Envelope-encrypted like `RECEIVABLES_KEK` data, **write-only** through the API; displayed masked (last 4 digits
  and bank name).
- Never in logs, traces, Sentry, audit `after` values (side-car only), events or integration payloads.
- **Change controls:** a change starts a cooling-off period (*suggestion: 72 hours*, setting), sends a notice to
  the **previous** verified contact, puts pending refunds to that payee back to `requested`, and needs a fresh
  approval.
- **Name match or penny-drop** is run by the customer through its own bank or gateway; PropSquare records the
  result code only.

### 4.3 Batch files and idempotency

- Batch generation is idempotent per (batch id); generating twice returns the same file.
- SHA-256 hash of the exact bytes recorded at generation; checked on bank return. A mismatch freezes the batch
  and opens a security incident (runbook "Batch file hash mismatch").
- One payout per refund aggregate: the refund id is the idempotency key for the gateway refund call and for the
  batch line. A unique constraint on gateway refund id (BR-PAY-02 pattern).
- Retry after timeout re-reads gateway status before any new call.

### 4.4 Reporting and alerts

Daily payout report to the tenant admin. Alerts: payout failure rate, confirmation lag, bank-detail change
anomalies (more than N per tenant per day), SoD bypass attempts (test-strategy §8).

---

## 5. PII allowlist contract test (OQ-341 pattern)

**Goal.** Replace the report's original denylist ("rejects any payload with a name, UHID or diagnosis field")
with the allowlist OQ-341 adopted after a denylist leaked `invoiceNo`, `phone` and `pan`.

**Scope.** Every schema under `packages/contracts/integrations/**` (VX-16: integration event contract,
outbound webhook bodies, service-account roster sync request bodies) and, as a warning-only report at first,
`packages/contracts/events/**` (internal events, which stay private).

**Rules** (OQ-341 as refined by OQ-345, plus integration additions marked ＋):

| Key pattern | Allowed value |
|---|---|
| `*Id` | UUID (v7 for our ids); ＋ `externalRef` is the only non-UUID id key: opaque string `^[A-Za-z0-9._:-]{1,64}$`, issued by the partner, no embedded PII (contract with partner) |
| `*Minor` | Canonical paise digit string, up to 19 digits, no leading zeros |
| `*At` | ISO 8601 UTC timestamp |
| `*Date` | `YYYY-MM-DD` |
| `*Hours`, `*Count`, `*Version` | Non-negative integer |
| `*Code`, `kind`, `status`, `type` and any other key | Lower-case code `^[a-z0-9_.-]{1,64}$` from a published registry |
| Any key | `null` |
| ＋ Structural | Every object `additionalProperties: false`; every string has `format`, `pattern` or `enum`; at most 50 fields per object; keys camelCase up to 64 characters |
| ＋ Banned outright | Booleans that encode sensitive status (use a code); free text of any kind (`description`, `note`, `comment`, `remarks`, `message`, `reason`); any `number`/`receiptNo`/`invoiceNo` (NN8) |

**Implementation.**

1. CI lint (`pnpm contracts:pii-check`, intended name) walks the generated OpenAPI components and the JSON schemas
   of integration events, recursively through `allOf`/`oneOf`/arrays, and fails on any violating key or
   unconstrained string. Runs in the same CI job as oasdiff.
2. Runtime guard in the integrations relay (defence in depth): a payload that fails the allowlist is not sent,
   goes to the dead-letter record and raises "PII-guard rejection" (target 0).
3. No exceptions file. A key outside the allowlist needs an owner ruling recorded in `docs/OPEN_QUESTIONS.md`.

**Test cases** (named `VX-CAP-15: …` until requirement IDs exist):

- passes: `memberId` UUID, `amountMinor` "150000", `dueDate`, `occupancyKindCode` "student_resident", `externalRef` "ERP-STU-000123";
- fails: `name`, `studentName`, `guardianMobile`, `email`, `uhid`, `admissionNo`, `enrolmentNo`, `apaarId`, `pan`, `aadhaar`,
  `invoiceNo`, `receiptNo`, `diagnosisCode` (no clinical codes even as codes: VB-01), `wardName`, `remarks`, an unconstrained
  `string`, `amountMinor` as a JSON number, an object without `additionalProperties: false`, an `isDisabled` boolean.

---

## 6. Boundary rules (proposed as BRD business rules, R1 board recommendation)

Recording them as business rules stops a deal from trading them away.

| # | Rule | Enforcement | Test |
|---|---|---|---|
| VB-01 | **No patient entity** in any context. No UHID, ABHA, diagnosis, procedure, clinical code or admission record is stored, even opaque | No such table or field; PII allowlist bans clinical keys; schema-review checklist | Allowlist test; a repository lint that greps migrations for banned column names |
| VB-02 | **Passes never below building.** Attendant and visitor passes reference at most a building-kind structure node, never ward, room, bed or admission token | Visitors context schema (VX-15); domain refuses node kinds below building | CAP-16 unit and integration test |
| VB-03 | **Codes only from the HIS.** HIS-sourced events (bed vacated, cleaning request) carry location id and a code; no free text | Integration contract (VX-16) | Allowlist test on the inbound schema |
| VB-04 | **Sensitive eligibility attributes as coded flags** asserted by the institution (`pool_code`, `concession_code`, `priority_granted`); never the document, income figure, caste certificate or medical reason; aggregate-only reporting | Allocation (VX-13) and receivables concessions (VX-05) schemas | Schema test (no reason field); reporting minimum cell size |
| VB-05 | **Frozen public verification payload**: number, date, amount, property **verification display name**, validity status. Beneficiary, payer, child or patient names are never added | ADR-0008 addendum, ADR-0017; contract pinned | Contract snapshot test on the public endpoint; QR receipt for a minor shows no child name |
| VB-06 | **Attendant bookings carry no admission reference.** A guest-house booking by a relative is an ordinary booking by a person or department; an HIS token, if any, stays opaque and is not stored on the booking | Bookings schema (VX-14) | Schema test |
| VB-07 | **No academic records**: timetable, attendance, marks, credits stay in the ERP; PropSquare keeps an opaque external reference | Residency schema | Schema review |
| VB-08 | **Opaque external references only**: never names or national ids as join keys with partners | VX-16 | Allowlist test |
| VB-09 | **No Aadhaar number at rest.** At most a masked reference (last 4) and a verification-status code; uploads of Aadhaar copies are not accepted by any PropSquare document type | Residency and documents (MEM-12 R2) | Validation test rejecting 12-digit Aadhaar-shaped values in free fields; upload-kind allowlist |
| VB-10 | **No PropSquare-originated marketing** to residents, guardians, students or staff | Communications: platform cannot author tenant messages | Permission test |
| VB-11 | **Doctor speciality on any public board is a per-doctor opt-in** | MOB pack configuration | Unit test |
| VB-12 | **Never collect third-party funds**: money is collected only for a collecting entity with its own gateway credential | VX-06 | CAP-10 tests |

---

## 7. Retention per data class

Periods are for the owner and counsel (Q-08, Q-09, LG-04). Figures in *italics* are **suggestions only**.

| Data class | Examples | Driver to confirm | Suggested default | End-of-life action |
|---|---|---|---|---|
| Financial documents and ledger | Invoices, receipts, credit notes, refunds, ledger entries, number series | GST and Income-tax record keeping (Q-09) | *8 years from FY end* (NFR-12 default) | Never deleted (NN6); personal names shredded on erasure (§8) |
| Audit log | `audit.audit_log` | ADR-0014 | 8 years, partition drop | Partition drop; PII side-car shredded on erasure earlier |
| Adult member profile | Resident, staff, lessee contact | DPDP purpose limitation | *Exit + 2 years* | Shred subject key; soft-deleted row keeps ids only |
| Child profile | Dependent member | DPDP children's rules | *Exit + 1 year* | Shred member-id key |
| Guardian relationship | `person_relationship` rows | Purpose | *End of relationship + 1 year* | Delete row (no financial meaning); audit retains ids |
| Consent records | Ledger rows, evidence keys | Proof of consent; limitation period | *Life of consent + 3 years* (counsel to confirm limitation period) | Shred evidence object; keep coded row |
| Payee bank details | Refund payee accounts | Purpose | *Refund final + 90 days* | Destroy ciphertext; ledger keeps masked reference |
| Attendant and visitor passes | Pass holder name, mobile, validity | Purpose | *30 days after expiry* | Hard delete (not financial) |
| Child booking history | Bookings by or for a minor | Purpose | *1 year* | Anonymise member link |
| Anti-ragging undertakings, police-verification flags | Per resident per session | UGC regulations; state rules | *Session + 1 year* | Delete evidence; keep status code |
| Bio-medical waste and compliance-register evidence | BMW log, NOCs, licences | BMW Rules 2016 (5 years cited in Track B); per regulation | Per regulation (*BMW 5 years*) | Delete object; keep register row |
| Allotment rounds | Applications, preferences, seeds, results | Auditability of the draw | *Seed and result: life of property; preferences: round + 1 year* | Delete preferences; keep seed and outcome ids |
| Eligibility flags | Pool, concession, priority codes | Purpose | *While the allotment or concession is active + 1 year* | Delete flag |
| Masked identity references | Masked Aadhaar ref, verification code | Purpose | *Exit + 1 year* | Delete |
| Application logs | API and worker logs | CERT-In directions (recall: 180 days, in India) | *180 days* (counsel to confirm) | Log-store lifecycle |
| Traces and metrics | OpenTelemetry | Ops | *30 days traces; 13 months metrics* | Store lifecycle |
| Sentry events | Errors (scrubbed) | Ops; OQ-17 residency | *90 days* | Provider retention |
| Messaging callbacks and delivery logs | Provider callbacks, delivery records | OQ-381 purge | As OQ-381; delivery log *1 year* | Purge function |
| Inbound integration raw payloads | Roster sync, HIS events | Replay and dispute | *90 days* | Delete |
| Exports | Generated files | API-07 | Signed URL minutes; object *7 days* | Object lifecycle |
| Data-principal requests | Access, correction, erasure records | Proof of compliance | *3 years* | Delete |

**Mechanism (proposal).** Retention policy as data per tenant and data class with the defaults above as
platform seeds (NN12). A `ps_system` sweeper only enumerates tenants and fans out jobs; each job runs as
`ps_app` with the tenant's RLS context (CLAUDE.md §9). Where finance retention applies the sweeper **shreds
instead of deleting**. A legal-hold flag per tenant or subject suspends sweeping. Every run writes a summary
audit event. Tests: isolation of the sweeper, simulated-clock expiry per class, legal-hold respected, and the
"retention sweeper failures or skips" alert.

---

## 8. Crypto-shredding subject model (extends ADR-0014 addendum A and OQ-78)

**Today.** Subject id = user id, or HMAC(pepper, email or mobile) for people known only by an identifier.
OQ-78 seals the invoice **bill-to name** under the subject key; erasure (ADM-08, R1) shreds it and removes
rendered PDFs.

**Gap.** A dependent child has no user, email or mobile. The expansion adds beneficiary and payer names on
documents, admission and enrolment numbers, APAAR references, PAN (TDS lessees, donors) and recipient legal
names of individuals with a GSTIN.

### 8.1 Subject resolution

| Person | Subject id |
|---|---|
| Person with a login | User id (unchanged) |
| Person known by an identifier only (invitee) | HMAC(pepper, identifier) (unchanged) |
| **Dependent member without contact** | **Member id** |
| Member who later gets a login (student at majority) | Member id stays a subject; the user id is added. Erasure shreds both |
| Organisation (sponsor, lessee company) | No subject: not personal data. Its **contact person** is a subject by the rules above |
| Payee of a refund | The member's subject; if the payee is not a member, HMAC of the payee's verified contact |

### 8.2 Name fields on financial documents

Each name is sealed **under its own person's key**. Erasing one person never shreds another's name.

| Field | Where | Subject | On erasure |
|---|---|---|---|
| Bill-to name | Invoice, receipt (OQ-78) | Bill-to person | Shown as "name erased"; number, amount, date unchanged |
| Beneficiary name | Invoice line or receipt (student, resident) | Beneficiary (child: member id) | Same |
| Payer name ("received from X on behalf of Y") | Receipt | Payer | Same |
| Recipient legal name (individual with GSTIN) | Tax invoice (VX-11) | That individual | Same; GSTIN kept as tax record (CA to confirm) |
| Sponsor contact name | Sponsor statement | Contact person | Same |
| Payee name and bank details | Refund | Payee | Ciphertext destroyed |

Rendered PDFs that contain a shredded name are deleted and re-rendered on demand with the erasure marker
(OQ-78 behaviour). The public verification page is unaffected because it shows no names (VB-05).

### 8.3 PII classification additions

Add to the classification used by logs (pino redaction), Sentry scrubbing, the audit side-car and the
OQ-341/allowlist guard: admission number, enrolment number, APAAR reference, PAN, masked Aadhaar reference,
date of birth, gender, eligibility flags, guardian relationship, payee bank details, payer and beneficiary names,
recipient legal name.

### 8.4 Tests

- Erasing a guardian does not shred the child's key; erasing the child does not shred the guardian's (T19).
- A receipt naming payer X for beneficiary Y: erase X → payer shows "erased", Y intact; erase Y → the reverse.
- Majority transition keeps the member-id key; adding a login adds the user id as an extra subject.
- Shredded names never return after re-render.

---

## 9. Identity extensions: SSO, SCIM, service accounts, outbound webhooks

### 9.1 SSO (CAP-14, only with a signed wedge-3 partner, D8)

- An SSO session is scoped to the tenant whose IdP asserted it. Switching to another tenant (ADR-0013
  `POST /auth/context`) needs that tenant's own authentication.
- Account linking only on an email the IdP marks verified **and** that matches an existing verified email; no
  linking by unverified email (pre-account takeover).
- IdP metadata and certificates per tenant, stored encrypted, rotated with overlap; alert on certificate expiry.
- Break-glass local tenant admin with MFA; its use is audited and alerted.

### 9.2 SCIM and API tokens

- Stored as hashes only; shown once at creation; scoped to tenant (and property and permission set); expiry and
  rotation; last-used timestamp; audited creation, use and revocation; rate-limited.
- Deprovisioning revokes all sessions of the user in that tenant within the SLO (*suggestion: 5 minutes from the
  IdP event*), through the IAM-09 path.

### 9.3 Service accounts (CAP-15)

- Belong to one tenant; non-human; no interactive login; permission set from the catalogue (VX-17), never
  exceeding the creator's level (`below_own_level`).
- Sponsor service accounts read only earmarked accounts (T12).
- Every call carries the tenant from the token, never from the body; isolation tests on each endpoint.

### 9.4 Outbound webhooks (SSRF controls)

- HTTPS only; port allowlist (443 and an optional customer-declared port).
- DNS resolved at delivery time; the resolved IP is checked against a denylist (RFC 1918, loopback, link-local
  `169.254.0.0/16` including the cloud metadata address, `100.64.0.0/10`, IPv6 ULA and link-local, multicast).
  Connect to the checked IP (no second resolution).
- No redirects followed. Egress through a dedicated proxy with its own network policy.
- HMAC-signed body with timestamp and replay window; ids-only payload (§5).
- Auto-disable after repeated failures; tenant notified; replay from the integration outbox by event id.

### 9.5 Multi-tenant vendor users (T17)

Grants with expiry for vendor staff; MFA mandatory with grants in 2+ tenants; no cross-tenant inbox, search or
notification aggregation; each tenant revokes independently; a platform-level "suspend user" for vendor
offboarding; isolation test that a user with grants in A and B sees nothing of A while in B context (API, worker
notifications, in-app centre).

---

## 10. Mapping to CLAUDE.md non-negotiables

| NN | How the expansion keeps it |
|---|---|
| 1 BRD-driven | Nothing here is built before a BRD revision with IDs; pre-launch work is OQs and advisers only (C3) |
| 2 Requirement IDs | Tests named `VX-CAP-nn:` until IDs exist, then renamed |
| 3 Tenant isolation | Every new endpoint, worker job and `ps_system` path in the isolation suite; custody and sponsor restrictions return 404 |
| 4 Boundaries | New contexts (VX-12, 13, 15, 16) with their own schemas; Bookings treats occupancy kinds as opaque codes (VX-02) |
| 5 Integer paise | Refunds, deposits, TDS settlement, instalment shares in basis points all integer |
| 6 Ledger-first | Refund reservation, deposit liability, credit notes as ledger entries; nothing edited |
| 7 Gapless numbering | New series kinds under the same row lock, series last |
| 8 Numbers never ids | Payment links, sponsor statements and verification never carry numbers |
| 9 Payment truth | Refund `paid` only from verified confirmation (D13) |
| 10 No double booking | Night model inside the existing exclusion; single inventory mode per space |
| 11 No dual writes | Majority transition, consent withdrawal, leasing schedules, allocation offers through the outbox |
| 12 Configuration is data | Bands, cooling-off, retention, consent purposes, eligibility codes are settings or registries |
| 13 API first | Guardian, sponsor and service-account access through the public API only |
| 14 No real secrets or PII | Synthetic seed with reserved identifier patterns (test-strategy §2) |

---

## 11. Breach-notification procedure (outline)

**This is an MVP need** (doc 04 §3b "Breach notification `[TBD / PENDING]`"; T21), routed through LG-04
(OQC-05). Timings below are review-level recall: **counsel to confirm DPDP Rules and CERT-In directions.**

1. **Detect.** Sources: alerts (test-strategy §8), cross-tenant access attempts, PII-guard rejections,
   provider notices, customer reports, security researcher reports (a published security contact).
2. **Triage (within 1 hour, suggestion).** Incident commander assigned; severity by data class (children,
   financial, credentials, contact data), number of tenants and principals, ongoing or contained.
3. **Contain and preserve.** Revoke tokens and sessions, rotate keys (KEKs, peppers) if exposure is possible,
   freeze affected batches, snapshot logs. Do not alter audit rows.
4. **Assess.** Which tenants (fiduciaries) and which principals; whether children's data is involved; which
   sub-processors.
5. **Report to CERT-In** where the incident is a reportable type (recall: **within 6 hours** of noticing).
   PropSquare reports as the service provider.
6. **Notify each affected tenant-fiduciary** without undue delay (contract term; *suggestion: within 24 hours of
   confirmation, preliminary notice earlier*), with the facts they need for their own notices.
7. **Support fiduciary notices** to the Data Protection Board and to affected principals (recall: intimation
   without delay, detailed report **within 72 hours**). PropSquare drafts, the fiduciary sends; PropSquare
   never contacts principals directly unless the fiduciary instructs.
8. **Evidence pack.** Timeline, affected record ids (no PII in the pack itself), actions, root cause.
9. **Post-incident review** within 10 working days; actions tracked to closure.

**Preparation (all before launch):** contact register (counsel, CERT-In point of contact, each tenant's
designated privacy contact), log retention configured to the confirmed period with India residency,
customer-agreement processor terms, yearly tabletop exercise, and an incident severity matrix shared with the
payment-incident playbook (doc 04 §3).
