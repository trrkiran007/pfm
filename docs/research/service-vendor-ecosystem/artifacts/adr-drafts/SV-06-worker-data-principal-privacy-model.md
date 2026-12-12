# SV-06: Privacy model for workers who are not users (pass holders)

- Status: **Proposed — research draft, not accepted.** Not in `docs/adr/`. Needs counsel (LG-04 extended: lawful basis,
  fiduciary split household vs property, photos, Aadhaar copies, breach notice to non-users, state domestic-worker
  boards) before acceptance. Extends ADR-0014.
- Date: 2026-12-13
- Origin: R3-F03, R3-F05, R3-F06, R3-F11, R3-F12, R3-F13, R3-F14, R3-F15, R3-F16, R3-F28; R2-F04; 01 §3 "Data", §13;
  threats T-V13..T-V16, T-V18, T-V20..T-V22, T-V26
- Themes: SVC-16, SVC-03
- Wave / lane: cross-cutting, ≈ 1–1.5 TI for the retention sweeper and worker subject (plus the document pipeline
  0.5–1 TI, counted once). Must land **with** the first `visitors` slice; never behind a flag.
- Depends on: SV-03 (`visitors` owns `pass_holder`), ADR-0014. Depended on by: SV-05, SV-10, SV-11.
- **Amends earlier drafts:** VX-15 (visitor PII retention "days" becomes the class table below); ADR-0014 addendum A
  (subject derivation) gains a non-user subject that is **not** HMAC(mobile).

## Context

- Pass-only workers (maids, drivers, riders, technicians, tutors) have no login, often no email, sometimes a shared
  phone. A 1,000-unit society has 1,500–3,000 daily-help links.
- ADR-0014 addendum A derives a subject from a user id or HMAC(pepper, identifier). HMAC(mobile) would **link one
  worker across tenants**, which Track B §9 and T-V13 forbid.
- Photos are near-biometric (EXIF home location, face matching). Aadhaar copies will be uploaded however a form is
  labelled (R3-F05). Vendor category can reveal a resident's health condition (R3-F13).
- The platform signed-upload path allows only `image/jpeg` ≤ 5 MB with no scanning
  (`packages/infrastructure/platform/src/s3/s3-upload-signer.ts`).

## Decision

1. **Fiduciary model.** PropSquare is a **processor**. The **property** (tenant) is the fiduciary for gate access and
   safety; the **household** decides its own employee's schedule (household link). Counsel confirms the split; the
   design does not depend on the answer because every right is exercised through the property.
2. **Subject per tenant.** `visitors.pass_holder.id` (UUID v7) is the ADR-0014 crypto-shredding subject. No mobile,
   name or document number is used to derive it, and **no identifier links a worker across tenants**. The same person
   working in two tenants is two pass holders. Within a tenant, deduplication is a staff action with the worker present,
   never automatic matching.
3. **Minimal record.** `pass_holder`: `display_name_sealed` (sealed under the subject key), optional
   `mobile_sealed` (used only for `SecretMessageCommand`), `trade_code`, `vendor_id NULL`, `photo_key NULL`,
   `verification_code` (`not_checked`, `police_verified`, `bgv_verified`, `employer_attested`), `verification_date`,
   `issuer_code`, `language_code`, `notice_version`, `notice_given_at`. **No Aadhaar number, no ID document number, no
   address, no date of birth.**
4. **Verification is status only.** Status, date and issuer code; the certificate itself is not stored by default.
   Individual identity uploads are **off by default** (`vendors.individual_documents`). If a property enables them: a
   masked-Aadhaar attestation is required; any 12-digit Aadhaar-shaped value in any text field or file name is
   refused (VB-09 rule); objects are C4, encrypted, retained *verification recorded + 30 days*, every view audited.
5. **Document pipeline** (platform, all contexts): document **types** as data with MIME allowlist, size cap and
   sensitivity class; uploads to a quarantine prefix; AV scan in the worker releases or `rejected` (AV engine = a new
   approved download); magic-byte check; no SVG, HTML or macro-enabled Office; EXIF stripped from every image;
   downloads only via short-lived signed URLs with `Content-Disposition: attachment`. EPF/ESI evidence is an aggregate
   challan only, never a per-worker UAN list.
6. **Photos off by default** (`gate.worker_photo`). When on: EXIF stripped server-side; **no face recognition or
   matching** in any release without counsel and a BRD rule; guard devices get a thumbnail only inside the shift cache
   (SV-05); deleted with the pass holder.
7. **Notice in the worker's language.** At enrolment the property gives a printable or SMS notice (template per
   `language_code`, versioned) stating purpose (entry and safety), retention, and the property's grievance contact.
   `notice_version` and `notice_given_at` are recorded as an attestation by the enrolling staff user.
8. **Rights via the property.** Access, correction and erasure requests are logged by the property's staff
   (`visitors.principal_request`): the worker receives an export of their own attendance and record; erasure shreds the
   subject key (ADR-0014), gate events keep ids only, audit rows are untouched (OQ-16 pattern). PropSquare refers any
   direct request to the property.
9. **Sensitive categories shown as "visitor".** The category vocabulary has a `sensitive` flag (data, NN 12; e.g.
   nurse, physiotherapist, counsellor, de-addiction, elder care). Guard devices, front-desk lists, reports and exports
   show "personal visitor"; such passes carry no reason, have shorter retention, and are excluded from attendance and
   category analytics. Residential passes may reference the unit; hospital and institutional campus passes never link
   below building level (VB-02 restated).
10. **Children.** Tutor, coach and nanny passes never name or reference a child; no roster is ever readable by a vendor
    or shown on a guard device; gate events of a minor leaving with a worker are not recorded as the minor's events.
    Child-facing vendor features are blocked on CAP-03 (earlier study) and counsel.
11. **Retention per class** (suggestions for owner and counsel; enforced by the retention sweeper: `ps_system`
    enumerates tenants, per-tenant `ps_app` job deletes or shreds, legal hold respected, summary audit per run, alert on
    failure or skip):

    | Class | Retention (suggested) | End of life |
    |---|---|---|
    | Pass-holder record | last link ended + 90 days | shred key, keep ids |
    | Worker photo | with the record; device cache ≤ shift | delete object |
    | Identity/police documents (if enabled) | verification recorded + 30 days | delete object, keep status |
    | Household links and schedules | link end + 90 days | delete |
    | Gate events and attendance | 90 days (configurable to 1 year) | partition drop |
    | Delivery pre-approvals and logs | 30 days | delete |
    | Aggregator raw payloads | 30 days | delete |
    | Mailroom parcels | collected/returned + 90 days | delete |
    | Token, code and device-key hashes | until expiry or use + 1 day | delete |
    | Sensitive-category passes | expiry + 30 days | delete |
    | Incident and suspension records (C4) | closed + 3 years | shred narrative, keep codes |
    | Worker principal requests | 3 years | delete |

12. **Suspensions and incidents** carry reason **codes**, a restricted narrative visible to named roles only, a
    mandatory review date, a right of reply and an appeal; a tenant-wide extension needs a second approver; **never
    shared across tenants**.
13. **Exports and lawful requests.** Exports of worker or gate data need a permission, a purpose code, an audit row and
    an async signed URL with row caps. Law-enforcement requests go to the property (fiduciary) under a documented
    runbook.
14. **Logs and events.** Worker names, mobiles, photos, pass tokens and handover codes are on the redaction list; events
    follow the OQ-341/OQ-345 allowlist (ids, codes, `*At`); metrics are by property only.
15. **Breach notice via the property.** The breach runbook gains: PropSquare supplies the affected-record list per
    property; the property notifies workers by SMS (`SecretMessageCommand` not needed) or printed notice in their
    language.

## Consequences

- Positive: one person record per tenant, one shredding subject, one retention clock; no cross-tenant profiling.
- Negative: a worker in two societies of two tenants is enrolled twice; no "verified once" portability (that would be
  `vendors.cross_tenant_copy`, an ADR'd `ps_system` path, deferred).
- Negative: AV scanning needs an approved download and a worker queue.
- Risk: counsel may require consent rather than legitimate use for some flows; the notice/attestation design leaves
  room for a consent row (VX-04 ledger shape) without schema change to `pass_holder`.

## Alternatives considered

| Option | Why not |
|---|---|
| Workers as `identity.user` | Most never sign in; creates global identities and cross-tenant linkage |
| Workers as residency members | Pollutes audiences, plan limits and BR-ACC rules (Track A) |
| Subject = HMAC(mobile) | Links one worker across tenants (T-V13) |
| Store police certificate copies by default | C4 data for a status that a date and issuer code capture |
| Face matching at the gate | Biometric processing; no lawful basis established; counsel and BRD rule required |

## Requirement and finding references

- Candidate `BR-VIS-05` (subject per tenant), `BR-VIS-06` (no Aadhaar), `BR-VIS-07` (sensitive categories),
  `BR-VIS-08` (retention), `VIS-xx` (notice, rights, export), `VND-xx` (document pipeline).
- Themes SVC-16, SVC-03. Gaps DLS-G15, FEL-G15, REG-G03, REG-G05, REG-G06, REG-G09. Findings R3-F03, F05, F06, F11, F12,
  F13, F14, F15, F16, F28; R2-F04. Threats T-V13..T-V16, T-V18, T-V20..T-V22, T-V26.

## Tests that prove it

- `BR-VIS-05 (T-V13): the same mobile enrolled in tenants A and B yields two pass holders with no shared column value
  other than trade code`.
- `BR-VIS-05: erasing a pass holder shreds its key; gate events keep ids; audit rows are unchanged`.
- `BR-VIS-06 (T-V15): a 12-digit Aadhaar-shaped value in any visitors or vendors text field → 422`.
- `VND-xx (T-V14): a file with an AV test signature ends rejected; an SVG upload is refused`.
- `VND-xx (T-V16): a stored image has no EXIF; with gate.worker_photo off, photo upload → 403 MODULE_DISABLED`.
- `BR-VIS-07 (T-V20): the guard view and the front-desk list show "personal visitor" for a sensitive category`.
- `BR-VIS-07: no report or export groups by a sensitive category`.
- `VIS-xx (T-V21): no vendor-facing or guard-facing read returns a minor's member id`.
- `BR-VIS-08: the sweeper deletes or shreds each class at its period on a simulated clock and respects legal hold`.
- `VIS-xx (T-V18): a suspension without a review date → 422; tenant B cannot see tenant A's suspension`.
- `VIS-xx (T-V26): an export without permission → 403; an export writes an audit row with a purpose code`.
- `NFR-08: the retention sweeper's ps_system fan-out names one tenant per job`.

## Open questions

- Counsel (LG-04 extended): lawful basis for worker data (legitimate use vs consent); fiduciary split; photos; breach
  notice to non-users; welfare-board data duties (R1-F21).
- Owner/counsel: retention periods in the table (Q-08, Q-09).
- Owner: is `vendors.cross_tenant_copy` (verified once, copied on consent) ever wanted? It needs its own ADR.
