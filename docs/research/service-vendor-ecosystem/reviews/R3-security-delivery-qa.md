# Review R3 — Security, privacy, delivery, QA and operations

**2026-12-13** · reviewer seats: Security and privacy (CISO / DPO), Delivery (engineering manager), QA lead,
Operations and support (SRE, support lead) · **non-binding**

> **Correction notice (2026-12-13).** Some recommendations here were checked against the code later and
> corrected. Where this file and the [corrections table](../artifacts/README.md#corrections-found-while-writing-the-artifacts) disagree, the corrections table wins:
>
> - **Context names:** read `maintenance` and `compliance` as **`estate-ops`**, and `procurement` as a module of **`vendors`** (03, R2-F03). Effort figures are per offer and stand.
> - **C10:** pass tokens are random and stored hashed by default; signed offline tokens only if V9 allows offline.

> This review comments on research. It creates no requirement, ruling or decision. Legal statements (DPDP Act and
> Rules, Aadhaar Act, IT Rules, POCSO, CERT-In) are review-level recall and **must be confirmed by counsel**, bundled
> with LG-01 and LG-04 as the report already proposes. Retention periods below are suggestions for the owner and
> counsel (Q-08, Q-09). Nothing here may be cited as a requirement. BRD section 7, ADRs and `docs/OPEN_QUESTIONS.md`
> win on any conflict.

**Reviewed:** `01-consolidated-report.md`, `02-capability-gap-matrix.md`, `tracks/A`–`G` (closest reading of A §3–4,
B §5 and §9, E §6.3 and §9, G §6–7 and §11).
**Context read:** CLAUDE.md §1, §3–§16; ADR-0005 addendum A (`SecretMessageCommand`), ADR-0008, ADR-0012, ADR-0013,
ADR-0014, ADR-0016, ADR-0018; `docs/OPEN_QUESTIONS.md` (LG-01..05, PI-01..16, OQ-341, OQ-345, OQ-376, OQ-378, OQ-381);
`docs/iterations/I0.md`–`I7.md`; `CHANGELOG.md`; BRD v0.0.2 lines 188, 209–211, 1253, 2097–2136; the earlier study's
`artifacts/security-privacy-model.md`, `artifacts/test-strategy.md`, `artifacts/risk-register.md`,
`reviews/R3-security-delivery-qa.md` and its consolidated report §effort and §waves.

**Current state used for this review** (from git, 2026-12-13): `v0.1.0-i0` 2026-11-21; i1–i3 2026-11-22; i4
2026-11-25; i5 2026-11-29; i6 and i6.1 2026-12-10. I7 started 2026-12-10 and is in the slice 4 fix pass (slices 5–9
open). I8 has not started. Staging is not provisioned (PI-01..16 Open). LG-01..05 are open. `docs/runbooks/` does not
exist. The platform's signed upload path (`packages/infrastructure/platform/src/s3/s3-upload-signer.ts`) is used only
for logo and signature images: `image/jpeg`, ≤ 5 MB, with no content scanning.

---

## 1. Summary verdict

**Accept the posture. Return the report for changes before it goes to the business. Build nothing before MVP
launch.**

- **The posture is the strongest security control in the study.** "Directory and facilitation, never merchant of
  record" (§3), together with no order-taking and the REG-G18 guard, removes most of the payment-aggregator,
  e-commerce-operator and money-out attack surface by design. Keep it, and make it a BRD §7 rule (V1).
- **The report adds a large population of people who are not users,** such as domestic workers, riders, technicians
  and tutors, and a **physical security control** (the gate). It does not threat-model either:
  - No STRIDE or privacy analysis for passes, QR codes, handover codes, guard devices, aggregator webhooks or document
    uploads. "Replay", "brute force", "rate limit", "malware", "breach", "erasure" and "runbook" do not appear in the
    report.
  - Worker data has a boundary rule ("one purpose: entry and safety"). It has no lawful basis, notice, rights path or
    crypto-shredding subject for people who never sign in.
  - Retention per class is named as a need, but no class has a period.
- **Delivery is unsized.** §12 says sizes "get refined in the review" and gives none. The order also hides the fact
  that offers 1 (full), 4, 5 and 7 depend on the earlier study's Receivables foundation (W1–W3a, the serial critical
  path of about 11–16 TI). "Highest fit with built code" is true only for a **minimal** permit slice. I size it below.
- **QA and operations are absent.** The report has no test strategy, no E2E journeys, no gate SLO, no runbooks and no
  alerts. A gate is a 24x7 operational dependency. NFR-04 promises 99.5% with planned maintenance windows. The gate
  must not be sold until R2's 99.9% is **measured**.

**Count:** 28 findings: **4 Critical, 19 Major, 5 Minor**. 30 threats (T-V01..T-V30). 15 proposed E2E journeys
(E2E-SV01..SV15).

**Top changes, in priority order:**

1. Add a vendor threat model (§3 below) and a pass and code design: random tokens, single-use or bound handover codes,
   attempt limits, signed offline events, revocation freshness.
2. Add a worker-data model for people who are not users: who is fiduciary, the lawful basis (counsel), a notice in the
   worker's language, a rights path through the property, subject id = per-tenant worker record id (never a
   cross-tenant mobile HMAC), and retention per class (§4 below).
3. Replace the unsized §12 with the TI table in §5: a **minimal permit slice of about 2–3 TI** first, and offers 4 and 5
   placed on the Receivables critical path.
4. Document uploads: AV quarantine, type allowlist, EXIF strip, no individual identity documents by default, Aadhaar
   copies refused (VB-09).
5. Gate readiness gates: guard-device ruling (V9), 99.9% measured, degraded-mode runbook, and a k6 morning-peak profile
   before any gate pilot.

---

## 2. Findings

Severity: **Critical** = change before the report goes to the business. **Major** = change before any BRD revision.
**Minor** = editorial or follow-up.

| ID | Sev | Area | Finding | Evidence | Recommendation |
|---|---|---|---|---|---|
| R3-F01 | **Critical** | Security | **No threat model for vendor actors.** §13 lists risks against the non-negotiables but does not analyse new actors (vendor users in many tenants, pass-only workers, guards on shared devices, aggregator systems, vendor supervisors) or new assets (pass tokens, handover codes, offline rosters, uploaded documents, ratings, incident records). | Report §13 and §3. Keyword check: "replay", "brute", "rate limit", "malware", "breach", "erasure", "runbook", "STRIDE" have 0 hits in the report. "isolation test" has 1 hit. | Add a security section built on §3 of this review (T-V01..T-V30). Map each threat to a control, an owning context and a named test. Carry the T-V rows into the BRD amendment as acceptance criteria. |
| R3-F02 | **Critical** | Security (physical) | **Pass and handover codes are bearer credentials for a physical door, and nothing designs them.** QR passes, keypad codes and parcel handover codes decide who reaches a unit. Pass-only workers carry a static card, which can be photographed or forwarded. A guard can enumerate short numeric codes. Mailroom codes can be guessed or intercepted. Offline check-ins can be replayed or forged. | Report §5 L3, §6 SVC-03/04. Track B DLS-G03 ("pass code / QR / guard lookup", "offline-tolerant") and DLS-G05 ("OTP/code handover") give no parameters. NN 8 already forbids guessable identifiers for documents; nothing equivalent exists for passes. | **Pass token:** ≥ 128-bit CSPRNG, opaque, stored hashed, never sequential, never derived from a phone number. Bound to the property, the schedule window and the household link. Online check-in is decided by the server. **Keypad fallback:** ≥ 6 digits scoped to the property, rate-limited per device and per pass, lockout plus alert. **Handover code:** 6 digits, hashed, bound to one parcel, 5 attempts then locked, expires, sent only through `SecretMessageCommand` (ADR-0005 A1). **Offline (if V9 allows it):** events signed by the device with a monotonic counter, idempotent on event id, revocation list with a maximum age, and the server reconciles and flags conflicts. **Anomaly:** two check-ins without a check-out alert the guard. |
| R3-F03 | **Critical** | Privacy (DPDP) | **Worker data for people who are not users is undefined.** Pass-only workers have no login, no app, often no email and sometimes a shared phone. The report states the purpose but not who is fiduciary (property or household), the lawful basis (consent as a condition of work is contested, per Track B §6), the notice (language, medium), how a worker exercises access, correction or erasure, or the crypto-shredding subject. ADR-0014 addendum A derives the subject from a user id or HMAC(mobile). A mobile HMAC would **link one worker across tenants**, contrary to Track B §9. | Report §3 "Data", §13 row 4. Track A C7. Track B DLS-G15. Track G §6.1. Earlier security model §8.1 has no row for non-member workers. | Add a worker-data model to §3 or §11: (a) fiduciary per flow (property for gate access; the household for its own employee's schedule, counsel to confirm); (b) lawful basis question in the LG-04 brief; (c) a printable or SMS notice in the worker's language, given at enrolment and recorded as an attestation; (d) rights requests through the property's grievance contact, with an export of the worker's own attendance; (e) **subject id = the per-tenant `vendor_worker` / pass-holder id**, with no cross-tenant identifier; (f) erasure shreds the subject key, gate events keep ids only, audit rows are untouched (OQ-16 pattern). |
| R3-F04 | **Critical** | Delivery | **No effort sizing, and the sequence hides dependencies on the critical path.** §12 promises sizes and gives none. Offer 1 "depends on earlier W1 deposits/refunds", which sits inside W1 (7–9.5 TI). Offers 4 and 5 need W1 + W2 CAP-04 + W3a. Offer 7 needs W1 CAP-12. The business cannot rule on V3 (order) without sizes. | Report §12 ("Sizes are indicative and get refined in the review"). Earlier report §waves: W1 7–9.5, W2 4–5.5, W3a 2.5–3.5 TI; Receivables stream about 11–16 TI serial. | Adopt §5 of this review: a TI range per offer, a **minimal permit slice (about 2–3 TI) that needs no W1 work**, and offers 4 and 5 marked as riders on the Receivables stream. Reconcile with W5 (offers 2, 3 and 6 supersede the earlier 10–12 TI). |
| R3-F05 | Major | Security | **Document uploads are a new attack and compliance surface.** Vendor licences, insurance, EPF/ESI challans, police-verification certificates and inspection photos would be uploaded. Today the signer allows only JPEG ≤ 5 MB for logos, with no scanning. PDFs and Office files can carry malware or polyglot payloads. Workers' ID copies (often Aadhaar) will be uploaded however the form is labelled. EPF challans can list workers' UANs. | `s3-upload-signer.ts` and its test (`image/jpeg`, `content-length-range` 1–5,242,880). Earlier VB-09 ("uploads of Aadhaar copies are not accepted"). Track F VRT-G13 ("upload documents once"). Track D HRS-G11 (inspection photos). | Document **types** as data, each with an allowed MIME list, a size cap and a sensitivity class. Uploads go to a **quarantine** prefix. An AV scan in the worker (provider choice is a new approved download) releases them; a failed scan → `rejected`. Magic-byte check; no SVG, HTML or Office macros; downloads only through signed URLs with `Content-Disposition: attachment`. **Individual identity documents are off by default.** Verification is status, date and issuer code. If a property enables uploads, a masked-Aadhaar attestation is required and full Aadhaar is refused, the object is encrypted with short retention, and every view is audited. EPF/ESI evidence is an aggregate challan only, never a per-worker UAN list. Strip EXIF from all images. |
| R3-F06 | Major | Privacy | **Worker photos** are nearly biometric data. They invite face matching, carry EXIF location (often the worker's home), and end up cached on guard devices. | Report §3 ("no biometrics by default"). Track B §9 ("photo optional, property-configurable"). | Photo off by default per property (flag). No face recognition or matching in any release without counsel and a BRD rule. EXIF stripped server-side. Guard devices get only a thumbnail, inside the shift cache (F07). Deleted with the pass (§4). |
| R3-F07 | Major | Security | **The guard-device model is not designed.** Shared device, shared login, low-end Android, poor network and several languages break: (a) per-person attribution for audit (ADM-01), since a shared login cannot be repudiated against; (b) the ADR-0013 session and device model, which assumes one user per device; (c) bulk PII on an unmanaged device if a roster is cached for offline use; (d) least privilege, if guards can search residents or see phone numbers. | Track B DLS-G22 and §9. BRD line 211 ("MVP requires connectivity"). Report V9. | A **property-scoped gate-device credential** (enrolled by a manager, revocable, no tenant-wide grant), plus a **per-guard shift PIN** for attribution: audit actor = guard + device. Guard role: no resident-name search, no phone numbers, unit code and first name only, approvals as an in-app push to the household. Rate-limit and audit lookups. If offline is allowed: the cache holds a minimal roster for the property only, encrypted at rest with a per-shift key from the server, TTL ≤ shift length, wiped on revoke. Owner ruling V9 before design. |
| R3-F08 | Major | Security / tenancy | **Multi-tenant vendor users go further than in the earlier study.** Vendor supervisors would manage their own workers' passes (privilege: issuing physical access). Track F proposes documents "uploaded once" and **copied per tenant on consent**: a cross-tenant data path, which means a `ps_system` path. V13 global vendor profiles would widen the ADR-0012 platform scope. | Track F §9 row 1. Track A §4.1 option (a). Earlier T17 and security model §9.5. Report V13. | Supervisors can only **request** passes; the household or property approves; per-vendor caps. Keep T17 controls (expiring grants, MFA at 2+ tenants, platform suspend, no cross-tenant inbox or search). Copy-on-consent requires an ADR: consent recorded in the target tenant, copy done by a `ps_system` job that names both tenants, isolation test on that path. V13 stays out until an ADR-0012 amendment. |
| R3-F09 | Major | Security / integrations | **Aggregator pass requests** (quick-commerce, instant-help platforms) let a third party trigger physical access. Risks: spoofed or replayed requests; floods; rider PII (name, phone) entering PropSquare; tenant resolution for a partner that serves every tenant. | Track B DLS-G07. Report SVC-15. ADR-0016 (tenant resolution for inbound webhooks). OQ-378 (signed timestamp and nonce). | Per-partner credential with HMAC over a timestamp and nonce (OQ-378 pattern), a replay window, and idempotency on the partner request id. Tenant and property resolved only through a property-registered partner mapping, never from the payload. **A household confirmation is always required**, with no auto-approval at first. Per-partner and per-property quotas (429). Payload on the OQ-341/OQ-345 allowlist: partner code, window, unit id; a rider identifier only as an opaque token, deleted with the pass. |
| R3-F10 | Major | Privacy / legal | **Ratings** bring defamation, livelihood harm, resident extortion ("pay or I rate you low"), vendor retaliation against identified reviewers, and intermediary duties. The report's V8 controls are right but incomplete. | Report V8 and SVC-16. Track G §7.1 ("ratings integrity"). Track D ("no public ratings"). | Defer ratings beyond the register MVP. When built: property-internal; one rating per recorded visit; structured codes before any free text; reviewer identity hidden from the vendor; moderation SLA, right of reply, takedown runbook (IT Rules timelines per counsel); ratings never trigger suspension automatically. Flag `vendors.ratings`, off by default. |
| R3-F11 | Major | Privacy / legal | **Suspension and incident records need due process.** Incident narratives contain allegations, sometimes of crimes, against named individuals. A "tenant may extend to its properties" ban multiplies the harm. | Track G §7.1 ("Incident handling"). Track B DLS-G16. Report V8 and SVC-16. | Reason **codes** plus a restricted narrative visible to named roles only. Review date mandatory. Appeal path. Audit. No cross-tenant sharing, ever. A tenant-wide extension needs a second approver. Incident records are classed C4 (§4). Law-enforcement requests are handled through the property (the fiduciary) under a documented process (F23). |
| R3-F12 | Major | Privacy (children) | **Children in vendor activities: gaps remain.** The report has guardian-only enrolment and no tracking. It misses that (a) tutor, coach and nanny passes must not name a child; (b) a class roster must never be exported or shown to the vendor (Track E §6.3 says so, the report does not); (c) gate events of minors (a child leaving with a nanny) are tracking; (d) the earlier study's CAP-03 controls (CH-01..13, open/click off, OQ-376) are a prerequisite. | Report §3 "Children". Track E §6.3 and R-04. Earlier R3-F01 and CH-01..13. | Add the four points to §3. Gate any child-facing vendor feature (classes, camps, crèche passes) on CAP-03 (W2) and counsel. Test: no vendor-facing read returns member ids of minors. |
| R3-F13 | Major | Privacy (health) | **Health inference survives "no reason".** A vendor **category** ("physiotherapist", "dialysis nurse", "de-addiction counsellor") on a recurring pass to a unit reveals a condition to guards, committee members and reports. Also, §11 says `visitors` "never links passes below the building for health-adjacent visits". In residential use, a home-nurse pass must name the unit, so the rule as written is unworkable outside hospital campuses (the earlier VB-02 was written for hospitals). | Report §3 "Health" and §11 `visitors` row. Earlier VB-02. | Category vocabulary gains a `sensitive` flag (data, NN 12). Sensitive categories show as a neutral "personal visitor" on guard devices and in reports, with shorter retention and no attendance analytics. Restate VB-02: "below building" applies to hospital and institutional campuses; residential passes may reference the unit but never a health category. |
| R3-F14 | Major | Privacy | **Consumption and delivery data reveal behaviour.** Interval meter readings and delivery logs show occupancy ("the flat is empty"), routines and spending. That is a burglary and profiling risk. | Report SVC-08 and SVC-17. Track B §9 ("never item descriptions"). | Billing keeps per-period quantities on invoice lines (financial retention). Raw interval reads are aggregated after 13 months. Delivery logs hold the platform code and timestamps only, kept 30 days. Reports aggregate with a minimum cohort (for example ≥ 5 units). No per-household analytics. Meter reads visible to that unit and billing roles only. |
| R3-F15 | Major | Security / observability | **Codes and worker PII will leak into logs and messages** unless named as secrets. Pass tokens and handover codes are secrets like OTPs. Gate volume is high, so debug logging will carry names. | CLAUDE.md §10. ADR-0005 A1 (`SecretMessageCommand`: the secret is never stored). OQ-341/OQ-345 allowlist. | Handover codes and any pass link go only through `SecretMessageCommand`. Pass tokens are never logged. Visitors, vendors and procurement events follow the allowlist (`*Id`, codes, `*At`). Add a log-redaction test per context: worker name, mobile, token, code. Sentry scrubbing rules extended. |
| R3-F16 | Major | Privacy | **No retention per data class.** The report says "retention per class" (§13) and stops there. The study adds at least 20 classes with different clocks. | Report §13 row 4. Earlier security model §7 (mechanism proposed, vendor classes missing). | Adopt §4 of this review as the starting table for owner and counsel. Reuse the earlier proposal: retention as data, a `ps_system` sweeper that only enumerates tenants, per-tenant jobs on `ps_app`, legal hold, a summary audit per run, and an alert on failure or skip. |
| R3-F17 | Major | Security (architecture) | **REG-G18, the architecture guard, is underspecified.** "Fails if any vendor flow writes to receivables" is already impossible at schema level (NN 3, CLAUDE.md §5). The real risks are: a vendor context calling Receivables' **published commands** to create orders; a "display-only" payment handle that carries an amount (an intent link with `am=` is order-taking); procurement bills drifting into `receivables`. | Report §3 last bullet and SVC-18. Track G REG-G07 and REG-G18. | Three guards: (1) dependency-cruiser: `@propsquare/application-{vendors,visitors,maintenance,procurement}` may import from `application-receivables/public.ts` only an explicit allowlist (vendor-as-payer and permit-fee commands), and no gateway SDK outside `infrastructure-receivables`; (2) contract test: vendor payment handle = VPA or URL only, no amount or reference fields; no `*AmountMinor` in vendors or visitors schemas; (3) DB test: no procurement table in `receivables`; `receivables.payment` has no vendor-payee column. Name the tests `BR-VND-xx` after the BRD amendment. |
| R3-F18 | Major | Abuse / rights | **Access used as coercion.** Societies ask to block maids or deliveries for defaulting households (Track E R-07: legally contested, essential services). The report leaves this out. "Access rules as data" (DLS-G08) would make it configurable. | Track E R-07. BR-BKG-06 covers amenity bookings only. | Add a boundary rule: no gate or pass rule may reference account standing, dues or invoice state. Enforce it in the domain (rule kinds are a closed set without a standing predicate) and test it. |
| R3-F19 | Major | Delivery | **Staffing and skills are not named.** The offers need skills the MVP did not use: field UX for low-end Android guard devices in several languages; offline PWA engineering; partner integrations; a device lab; field onboarding. Communications (I7) is the only i18n-adjacent work so far; COM-14 multi-language is R2. | Track B DLS-G22. BRD line 211. `docs/iterations/I7.md` slices. | Add a staffing table (§5.5). A gate offer needs a guard-UX designer doing field research in 3–5 societies **before** design, an offline/PWA engineer, an integrations engineer, a QA device lab, and a support and onboarding lead. Without them, cap the scope at permits and register. |
| R3-F20 | Major | Delivery | **No minimal first slice, no flags, no W0 list.** The report says "all after MVP launch" but lists none of the no-code work that must happen first. There is a risk of vendor items reaching I8 (NN 1). | Report §12 and §14. Earlier R3-F03 (the same I8-creep risk). | (a) W0 = counsel, CA, owner rulings, BRD amendment and discovery only (§5.4). (b) Minimal slice = permit v0 (§5.3). (c) Every offer is a module code (`property_module`, NN 12), with sub-feature flags off by default; security controls are never behind a flag (§5.6). |
| R3-F21 | Major | QA | **No test strategy, isolation plan, concurrency harness, simulated-clock tests or E2E journeys** for any vendor theme. | Report §1–§15 (no "E2E" hit). Earlier `artifacts/test-strategy.md` covers CAP-16 only lightly. | Adopt §6 and §7 of this review. Each BRD requirement added for vendors names its isolation, concurrency and simulated-clock tests. Tests are named after BRD IDs (proposed prefixes `VND`, `VIS`, `MLR`, `PMT`, `PRC`, `MTR`), never research IDs (SVC, DLS, REG). |
| R3-F22 | Major | Ops / availability | **Gate availability does not meet the SLO.** A gate runs 24x7 and peaks at 06:30–09:30. NFR-04 is 99.5% for MVP with planned maintenance. If the gate fails, guards fall back to paper, and that fallback is unsafe and unaudited. | BRD NFR-04 (line 2105). Track B §9 ("Guard device outages"). Earlier R3-F17. | Do not sell or pilot gate (offer 3) until the 99.9% R2 target is **measured** for a quarter (earlier W6), on-call exists, and a degraded-mode runbook (paper register template plus later digitisation with a `source = manual_backfill` flag) is tested. No planned maintenance 05:00–23:00 property time for gate endpoints. |
| R3-F23 | Major | Ops / support | **No operational model.** Missing: onboarding at scale (a 1,000-unit society has 1,500–3,000 daily-help links and 200+ guards and staff), daily support load (gate disputes, "my maid was turned away"), vendor misconduct incidents, police and court requests for gate logs, device loss, partner outages. | Report §1–§15 ("runbook", "alert" 0 hits). `docs/runbooks/` absent. | Adopt the checklist in §8. Name the support model (L1 by the property's facility manager, L2 by PropSquare). Write the runbooks before any pilot. A lawful-request runbook: PropSquare as processor refers requests to the property; exports are audited and purpose-coded. |
| R3-F24 | Minor | Privacy | **Masked contact relay** (REG-G16) is effort L and brings in a telephony processor (number-pool mapping, call metadata). It is not needed for any first offer. | Report SVC-15. Track G REG-G16. | Defer. Interim rule: PropSquare never shows a resident's phone number to a vendor or guard. The resident initiates contact. If relay is built: no call recording, mapping expiry, provider data residency (LG-02 pattern). |
| R3-F25 | Minor | QA | **E2E ID collision.** The earlier study already uses `E2E-V01..V15`. | Earlier `test-strategy.md` §4. | Use `E2E-SV01..` (§7), renumbered at BRD revision. |
| R3-F26 | Minor | Docs | **Broken links.** §11 links `artifacts/context-map.md`, §15 links `README.md` and `03-cross-functional-review.md`; the `artifacts/` folder is empty. | `ls` of the study folder. | Create them or mark them "after review" (the same fix as earlier R3-F22). |
| R3-F27 | Minor | Security | **V13 platform-wide vendor profiles** would be the first tenant-independent business directory. That changes ADR-0012's platform-scope list and the DPDP role (PropSquare becomes a fiduciary, Track A §4.1). | Report V13. Track A §4.1. | Note in V13: needs an ADR-0012 amendment and counsel; public business facts only; no worker data, ratings or engagement counts. |
| R3-F28 | Minor | Privacy | **Breach notification** must now cover workers who are not users and cannot be reached in the app. | Earlier T21 and security model §11. | Extend the breach runbook: the property (fiduciary) notifies workers via SMS or a printed notice; PropSquare supplies the affected-record list by property. |

---

## 3. Threat table (vendor delta)

STRIDE for security, plus privacy categories (linkability, identifiability, non-compliance). This extends the
earlier T01–T23; T17 (stolen multi-tenant vendor device) is carried here as T-V12. "Offer" uses §12 numbering.

| # | Threat | Actor → asset | Category | Control | Test (proposed) | Offer |
|---|---|---|---|---|---|---|
| T-V01 | Static pass QR photographed or forwarded; someone else enters | Outsider → unit access | Spoofing | Opaque ≥ 128-bit token, stored hashed; schedule window; optional thumbnail check by the guard; check-in without check-out alerts | Pass outside window refused; second concurrent check-in flagged | 3 |
| T-V02 | Keypad or pass-code enumeration at the gate | Guard or outsider → passes | Spoofing / information disclosure | ≥ 6 digits per property; per-device and per-pass rate limits; lockout plus alert; codes not sequential | Brute-force test hits 429 and lockout; code entropy test | 3 |
| T-V03 | Offline check-in events replayed, forged or back-dated | Compromised device → attendance | Tampering / repudiation | Device-signed events, monotonic counter, idempotent event id, maximum offline age, server flags conflicts | Replay of a synced batch changes nothing; counter gap flagged | 3 |
| T-V04 | Guard device lost or stolen with a cached roster | Thief → bulk worker and resident PII | Information disclosure | Minimal cache, encrypted with a per-shift key, TTL ≤ shift, remote revoke, property-scoped credential | Revoked device gets 401; cache key not reissued | 3 |
| T-V05 | Shared guard login; nobody accountable for an entry | Guard → audit | Repudiation | Gate-device credential plus per-guard shift PIN; audit actor = guard + device | Audit row carries both ids | 3 |
| T-V06 | Guard browses residents, phones or household composition | Insider → resident data | Information disclosure | Guard role: unit code and first name only; no name search; no phones; lookups rate-limited and audited | Guard token on resident-search endpoint → 403; lookup-volume alert | 3 |
| T-V07 | Parcel handover code guessed, intercepted or reused | Outsider or neighbour → parcel | Spoofing | 6 digits, hashed, bound to one parcel, 5 attempts then lock, expiry, sent via `SecretMessageCommand` | Concurrent double handover: one wins; code absent from tables and logs | 3 |
| T-V08 | Disputed parcel or entry ("never delivered", "never came") | Resident, vendor → records | Repudiation | Append-only intake and handover events with actor, device and time (UTC, injected clock) | Events immutable (no update or delete grant) | 3 |
| T-V09 | Aggregator webhook spoofed or replayed to create passes | Attacker → unit access | Spoofing / tampering | HMAC over timestamp and nonce (OQ-378), replay window, idempotent partner request id, property-registered mapping, household confirmation | Bad signature → 401 and alert; replay → no new pass | 3 |
| T-V10 | Aggregator floods pass requests | Partner → gate service | Denial of service | Per-partner and per-property quotas, 429, async inbox | k6 burst stays within quota; other properties unaffected | 3 |
| T-V11 | Vendor supervisor issues passes for unvetted people | Vendor user → access | Elevation of privilege | Supervisor can only request; property or household approves; per-vendor caps; audit | Supervisor POST of an active pass → 403 | 2, 3 |
| T-V12 | Multi-tenant vendor user's device stolen (earlier T17) | Thief → many tenants | Spoofing | MFA at 2+ tenants (IAM-08), expiring grants, platform suspend, no cross-tenant inbox or search | Grant expiry on simulated clock; tenant B context sees nothing of A | 2 |
| T-V13 | Worker or vendor presence leaks across tenants ("also works at…", shared blacklist) | Tenant B staff → tenant A facts | Linkability / disclosure | Per-tenant records; no global worker profile; subject id per tenant; copy-on-consent only by ADR'd `ps_system` job | Isolation suite on every vendors and visitors endpoint, job and `ps_system` path | 2, 3 |
| T-V14 | Malicious upload (malware, polyglot PDF, SVG script) | Vendor → staff devices, platform | Tampering / elevation | Quarantine, AV scan, MIME allowlist plus magic bytes, no SVG or HTML, `attachment` disposition, size caps | Test file with an AV signature → `rejected`; SVG refused | 2, 6 |
| T-V15 | Aadhaar copy or police certificate stored | Staff → worker identity | Non-compliance | Individual identity uploads off by default; masked-Aadhaar attestation; 12-digit Aadhaar-shaped values refused in text fields (VB-09) | Validation test; upload of a refused type → 422 | 2, 3 |
| T-V16 | Worker photo reused (face matching, EXIF home location) | Insider or partner → worker | Identifiability | Photo off by default; EXIF stripped; thumbnails only on devices; no face recognition; retention | Stored image has no EXIF; flag off → upload refused | 3 |
| T-V17 | Fake, extortionate or retaliatory ratings | Resident or vendor → reputation | Repudiation / disclosure | Visit-linked, one per visit, reviewer hidden from the vendor, structured codes, moderation, right of reply | Rating without a visit → 422; vendor read omits reviewer | 2 (deferred) |
| T-V18 | Wrongful suspension or blacklist; livelihood harm | Committee → worker | Non-compliance / repudiation | Reason code, review date, appeal, second approver for tenant-wide, audit, never cross-tenant | Suspension without review date → 422; tenant B cannot see it | 2, 3 |
| T-V19 | Gate access used to coerce payment (block maid or deliveries for defaulters) | Committee → household, worker | Abuse / non-compliance | Rule kinds exclude any standing predicate (boundary rule) | Domain test: no rule kind can reference standing | 3 |
| T-V20 | Health inferred from a vendor category or a recurring visit | Guard, committee → resident | Disclosure / identifiability | `sensitive` category flag → neutral label, short retention, no analytics | Guard view shows "personal visitor" for sensitive categories | 3 |
| T-V21 | Child named on a tutor or nanny pass; roster exported to a vendor; child gate events tracked | Vendor, guard → minor | Non-compliance (DPDP children) | No child names on passes; guardian-only enrolment; no roster read for vendors; CAP-03 controls | Vendor-facing reads never return minor member ids | 3, 7 |
| T-V22 | Household routine inferred from deliveries or meter reads (unit empty) | Insider, report reader → household | Linkability | Minimal fields, 30-day delivery logs, aggregated interval reads, minimum cohort in reports | Report query below the cohort threshold → suppressed | 3, 5 |
| T-V23 | Consumer→vendor money creeps in (amount on handle, "pay vendor" order) | Product change → posture, NN 9 | Tampering (regulatory) | REG-G18 three-part guard (F17) | dependency-cruiser rule; contract lint; DB test | all |
| T-V24 | Codes, tokens or worker PII in logs, events, Sentry, messages | Ops staff, processors → secrets | Information disclosure | `SecretMessageCommand`; allowlist (OQ-341/345); log-redaction tests; Sentry scrubbing | Redaction test per context | 2, 3 |
| T-V25 | Gate outage or morning-peak overload; unsafe paper fallback | Load, outage → safety | Denial of service | 99.9% measured, capacity tests, degraded-mode runbook, no maintenance windows | k6 profile (§6.6); game-day drill | 3 |
| T-V26 | Bulk export of worker or gate data (committee, police request, curiosity) | Insider → worker PII | Information disclosure | Export permission, purpose code, audit, async signed URL, row caps; lawful-request runbook | Export without permission → 403; audit row with purpose | 2, 3 |
| T-V27 | Masked-relay mapping leaks real numbers; calls recorded | Processor → contacts | Disclosure | Defer; if built, no recording, mapping expiry, residency | — | deferred |
| T-V28 | Turnover declaration under-stated or edited after invoicing (revenue share) | Vendor, staff → property income | Tampering | Declarations immutable and versioned; maker-checker; evidence attachment; invoice snapshot | Edit of a used declaration → 409 `INVALID_STATE` | 4 |
| T-V29 | Meter-reading import altered, duplicated or rolled back | Staff, vendor → utility bills | Tampering | Batch hash; idempotent on (meter, period); monotonic check; anomaly threshold; maker-checker before billing | Duplicate concurrent import → one batch; negative consumption → held | 5 |
| T-V30 | Procurement kickback: one person raises, approves and passes a bill | Committee member, staff → association funds | Elevation / fraud | Separation-of-duties matrix (requester ≠ approver ≠ bill passer), interest declarations, three quotes as data | SoD test per transition | 6 |

---

## 4. Data classification and retention

**Classes:** C1 public · C2 internal business · C3 personal · C4 sensitive personal or secret (restricted roles,
encrypted, every read audited). Periods in *italics* are suggestions for the owner and counsel (Q-08, Q-09, LG-04).
Financial records follow NN 6: never deleted; personal names shredded on erasure (OQ-78).

| Data class | Examples | Class | Fiduciary (PropSquare = processor) | Crypto-shred subject | Suggested retention | End of life |
|---|---|---|---|---|---|---|
| Vendor business master | Legal or trade name, GSTIN, company PAN, categories, status | C2 (C3 for sole proprietors) | Property / tenant | Proprietor: per-tenant vendor contact id | *Relationship end + 3 years*; 8 years where it appears on a financial document | Delete row; financial documents keep a snapshot |
| Vendor business documents | PSARA, FSSAI, insurance, trade licences, AMC contracts | C2 | Property | — | *Superseded or expired + 3 years* (regulation-specific where longer) | Delete object; keep register row (type, expiry, status) |
| Vendor contact person | Name, mobile, email of an owner or supervisor | C3 | Property | User id if login; else per-tenant contact id | *Relationship end + 1 year* | Shred |
| Pass-holder (worker) record | Name, trade code, masked ID reference, verification status, date and issuer code | C3 | Property (household for its own employee: counsel) | **Per-tenant worker id** | *Last link ended + 90 days* | Shred key; keep ids |
| Worker photo | Thumbnail and original | C4 | Property | Worker id | *With the pass record*; device cache ≤ shift | Delete object |
| Worker identity or police documents (only if a property enables them) | Masked-Aadhaar copy, police-verification certificate | C4 | Property | Worker id | *Verification recorded + 30 days* | Delete object; keep status |
| Household links and schedules | Worker ↔ unit, days, hours | C3 | Household / property | Worker id | *Link end + 90 days* | Delete |
| Gate events and attendance | Pass id, in/out, gate, device, guard | C3 | Property | Ids only | *90 days default, configurable to 1 year* | Hard delete (not financial) |
| Delivery pre-approvals and logs | Platform code, window, unit | C3 | Property | Ids only | *30 days* | Hard delete |
| Aggregator raw payloads | Signed requests | C3 | Property | — | *30 days* | Delete |
| Mailroom parcels | Carrier, size, shelf, unit, intake and handover events | C3 | Property | Ids only | *Collected or returned + 90 days* | Hard delete |
| Pass tokens, handover codes, device keys | Hashes only | C4 secret | — | — | *Until expiry or use* (+ 1 day for dispute) | Delete hash |
| Permits | Unit, dates, crew count, contractor org, approvals, rule version | C3 | Property | Requester's subject | *Closed + 3 years*; fees and deposits follow the ledger | Delete non-financial parts |
| Inspection and snag photos | Permit completion, defect evidence | C3 | Property / association | — | *Permit closed + 3 years*; defect logs: *RERA defect-liability end + 1 year* | Delete object |
| Ratings and reviews | Visit id, codes, optional text | C3 | Property | Reviewer subject | *2 years, or vendor delisted + 1 year* | Delete |
| Incident and suspension records | Reason codes, restricted narrative, review dates, appeals | C4 | Property | Worker id and reporter subject | *Closed + 3 years* (limitation, counsel) | Shred narrative; keep codes |
| Children in vendor activities | Guardian-made enrolments and bookings | C4 | Property | Member id (earlier §8.1) | *1 year* (earlier table) | Anonymise member link |
| Sensitive-category passes | Home nurse, physiotherapist, counsellor | C4 | Property | Worker or visitor id | *30 days after expiry* | Hard delete |
| Meter readings | Per-period quantity, interval reads, meter attributes | C3 (behavioural) | Property | Unit's billing subject | Period quantities: *as invoice lines (8 years)*; interval reads: *13 months, then aggregate* | Aggregate |
| Licence and concession agreements, turnover declarations | Terms, escalation, declarations | C2 | Property | Contact person | *8 years from FY end* (financial) | Never deleted |
| Procurement records | Requests, quotes, POs, bills, three-way match, export files | C2 | Property | Contact person | Bills: *8 years from FY end*; quotes not chosen: *3 years*; export files: *7 days* | Delete or object lifecycle |
| Principal-employer evidence | Aggregate EPF/ESI challans, contractor codes | C2 (C3 if per-worker) | Property | — | *8 years*; refuse per-worker UAN lists | Delete object |
| Masked-relay mapping (if built) | Number pool ↔ party | C3 | Property | — | *Mapping expiry + 30 days*; no recordings | Delete |
| Data-principal requests from workers | Access, correction, erasure records | C3 | Property | Worker id | *3 years* | Delete |
| Audit rows for all of the above | `audit.audit_log` | C3 (ids) + sealed side-car | — | As per row | 8 years (ADR-0014) | Partition drop; side-car shredded earlier |

**Mechanism:** the earlier security model §7 sweeper, with these classes added as platform seeds. Gate events are the
largest volume: use monthly partitions on `visitors.gate_event` so retention is a partition drop, as for audit.

---

## 5. Delivery

### 5.1 Velocity calibration

From git tags and commits: I0–I3 were tagged over 2026-11-21/22 (largely scaffolding and seeded plans), I4 in about
3 days, I5 in about 4, and **I6 (paid-booking saga, a cross-context money flow) in about 11**. I7 started on
2026-12-10 and is in the slice 4 fix pass of 10 after 4 days. Commit volume fell from 190–256 a day (2026-11-22 to
11-24) to 14–70 a day in December: review and fix rounds now dominate. **1 TI ≈ 1–2.5 calendar weeks** at today's
pace, as in the earlier R3. I6 is the right yardstick for any offer that crosses contexts with money (permits,
vendor-as-payer).

Remaining MVP work, for comparison (unchanged from the earlier R3): I7 slices 5–9, I8, the staging gate PI-01..16 and
LG-01..05. That is about **4–6 TI** plus adviser lead time.

### 5.2 Effort per offer

TI ranges are ±30%. They are counted **after MVP launch**, exclude adviser lead time, and assume the same gated
workflow (architect, security, tenancy and contract-tester reviews per slice). "Incremental" assumes the named
earlier waves are already done. "If not" gives what the offer costs if it must carry that foundation work itself.

| # | Offer | Minimal sellable slice | Full offer (incremental) | Hard dependencies (earlier waves) | If not | New contexts | Main assumptions and risks |
|---|---|---|---|---|---|---|---|
| 1 | Move-in/out and renovation permits | **2–3 TI** (permit v0, §5.3) | 4–6 TI | v0: none (BKG-12, AccountStanding, ad-hoc invoice, ADR-0018 exist). Full: W1 CAP-08 (long-lived deposit, refunds, SoD), CAP-12 (non-member booker), offer 3 minimal pass | Full +3–4 TI (deposit and refund money-out is the earlier R3-F02 risk) | `maintenance` (skeleton, permits only) | New context costs about 0.5–1 TI (three packages, migrations, RLS, arch rules, isolation suite). The shared approval engine is built once here and reused by offer 6 |
| 2 | Vendor and compliance register | 3–4 TI (vendor, per-property approval, categories and required documents as data, expiry reminders, suspension) | 4–6 TI (+ vendor roles, grant expiry, platform suspend, document pipeline with AV) | W1 CAP-01 vocabularies; CAP-14 roles (VX-17); IAM-08 MFA (P1 MVP, I8) | +1–1.5 TI (vocabulary registry, role catalogue) | `vendors`, `compliance` (subset) | Ratings deferred (F10). Document pipeline is a platform capability (about 0.5–1 TI) and needs one approved download (AV engine) |
| 3 | Gate, daily help and mailroom | 6–8 TI (pass-holder registry, household links, online check-in/out, delivery pre-approval, mailroom with codes, worker notice and retention) | 8–11 TI (+ offline queue if V9 allows, attendance views, restrictions with due process); aggregator requests +2–3 TI | W2 CAP-03 (consent ledger); W4 CAP-15 (aggregator requests); **W6 99.9% measured** before selling | +2–3 TI (consent basics) | `visitors` | Biggest UX risk (guard devices, languages). Biggest ops risk (24x7). Discovery and V9/V12 rulings first. Highest load (§6.6) |
| 4 | Property income from vendors | 1.5–2.5 TI (vendor payer on licence invoices, stall bookings) | 2–3 TI (+ revenue share and minimum guarantee, TDS receivable) | W1 foundation (routes, billing profile, recipient GSTIN, CAP-09 tax docs), W2 CAP-04 payer, W3a CAP-06/11 | +6–9 TI (it is the Receivables critical path) | `leasing` (from W3a) | **Rides the Receivables stream; cannot run in parallel with it** (one context, one lock order) |
| 5 | Metered utilities and pass-through | 2.5–3.5 TI (meters, CSV import, `metered` line, slab tariffs as data, cost statement) | 3–4.5 TI (+ common-cost allocation, no-profit-no-loss report); AMR, prepaid, EV adapters +1.5–2.5 TI | W1 CAP-09 per-line tax (pure agent), CAP-10 entities; W3a CAP-06 metered lines; W4 for adapters | +3–4 TI | — (receivables, integrations) | CA ruling on pure agent (LG-05 bundle). Import concurrency and anomaly checks (T-V29) |
| 6 | Procurement, contracts, payables register | 3–4 TI (contracts and AMCs, bill register, approvals, Tally/Zoho export) | 4–6 TI (+ quotes, three-way match, TDS/RCM flags, principal-employer checklist); work orders and PPM +3–4 TI | Approval engine (offer 1); W4 export (CAP-15); W5 overlap | +1 TI (approval engine) | `procurement`, `maintenance` (work orders) | Never pays (V6), so payout truth (D13) is **not** needed. SoD matrix (T-V30) |
| 7 | Vendor bookings and concession pack | 1–1.5 TI (vendor booker, vendor rate group, prime-time caps) | 1.5–2.5 TI (+ event-vendor panels, interest lists) | W1 CAP-12 (recurring, multi-resource, non-member bookers); W2 CAP-03 for any child-facing class | +2–3 TI | — (bookings, communications) | Child-facing classes are blocked on CAP-03 and counsel |
| x | Cross-cutting | — | 3–5 TI: retention sweeper and worker subject (1–1.5), document pipeline (0.5–1, counted once), REG-G18 guards (0.25), log-redaction and allowlist extensions (0.25–0.5), ratings when ruled (1.5–2) | Earlier security model §7–§8 | — | — | Partly shared with W2 CAP-03 |

**Roll-up.**
- Vendor-specific work at full scope is **about 28–44 TI**.
- Offers 2, 3 and 6, with work orders, are about 18–26 TI. They **supersede** the earlier W5 estimate of 10–12 TI,
  which was sized for facility vendors only.
- **Net addition to the earlier programme: about 21–36 TI.** That is on top of the earlier 33–44 TI for W0–W6.
- The Receivables critical path does not get longer, but offers 4 and 5 cannot start until W1–W3a land.
- **Parallel lanes** (each stays in its own contexts, CLAUDE.md §5):
  - Lane A (Receivables): W1 → W2 CAP-04 → W3a → offer 4 → offer 5.
  - Lane B (operations): permit v0 → register → gate (after V9/V12 and W6) → procurement.
  - Lane C (bookings and identity): CAP-12, VX-17, offer 7.
  - Calendar time at 1–2.5 weeks per TI with three lanes: roughly 9–18 months after launch for the full vendor layer.

### 5.3 Minimal first slice: permit v0 (≈ 2–3 TI)

A resident requests a move-in, move-out or renovation permit, and the property approves it under its own rules. The
slice reuses built code only.

| Step | Context | Reuse |
|---|---|---|
| Permit rules as data: required fields, allowed hours, notice days, fee head, deposit amenity | `maintenance` | NN 12 settings pattern |
| Request with dates, crew count, contractor org name (business, not personal), no worker PII | `maintenance` | — |
| Dues check before an NOC or move-out | Receivables `AccountStanding` published query | BKG-06 path |
| Single-step maker-checker approval (requester ≠ approver), audited | `maintenance` | ADM-01 audit |
| Lift or loading-bay slot with approval and day deposit | Bookings | AMN approval, BKG-12 deposit |
| Move or NOC fee: event → Receivables drafts an ad-hoc invoice; staff posts it | Outbox → Receivables | NN 11, ad-hoc invoice |
| Notices (approved, rejected, reminder the day before) | Communications | ADR-0018 request |
| Front-desk "today's permits" list, read-only | `maintenance` | Front-desk role |
| Permit PDF with UUID id (no sequential number) | Worker | NN 8, signed URL |

**Out of v0:**
- long-lived deposit and refunds (W1 CAP-08);
- crew passes (offer 3);
- inspections with photos (document pipeline);
- multi-step committee approvals.

**Tests:**
- BRD-ID-named tests for each rule;
- isolation on every endpoint and on the fee-event consumer;
- concurrency: two approvers at once leaves one transition; lift slot under the E2E-07 harness;
- simulated clock: permit window across midnight in the property timezone;
- E2E-SV01.

**Flag:** module `permits`, off by default.

### 5.4 W0 (no code) before any build

| Item | Owner | Notes |
|---|---|---|
| BRD amendment: V1 posture as a BRD §7 rule; tag vendor requirements into R1/R2/R3 (not a separate wave plan, as in earlier R3-F15); keep "marketplace" out of scope | Owner, BA | New requirement prefixes proposed: `VND`, `VIS`, `MLR`, `PMT`, `PRC`, `MTR` |
| Counsel brief (bundled with LG-01 and LG-04): directory-only ECO/intermediary/aggregator status; worker-data lawful basis and fiduciary split (household vs property); Aadhaar copies; photos; POCSO reach for clubhouse classes; ratings and suspensions (defamation, livelihood); IT Rules grievance officer and takedown timelines; breach duties to non-user principals; law-enforcement requests | Owner, counsel | No engineering |
| CA brief (bundled with LG-05): pure agent for electricity; s.9(5), s.52, s.393(1); TDS receivable; RCM on security services | Owner, CA | — |
| Owner rulings: V1–V13, especially **V9 offline guard**, **V12 build or interoperate at the gate**, V8 ratings, and the F18 boundary rule (no standing-based gate rules) | Owner | Record in `docs/OPEN_QUESTIONS.md` as OQ candidates only after launch |
| Discovery: guard-device field study (devices, network, languages, shift patterns) in 3–5 societies; willingness to pay against free ad-funded incumbents; 2–3 design partners per offer | Product | Feeds the §5.5 staffing |
| A DPIA-style assessment for the gate (voluntary; the DPDP significant-data-fiduciary status is the property's question) | DPO | Template only |
| **Nothing in I8.** No vendor tables, roles, enums or flags in MVP iterations (NN 1) | Delivery | Same as earlier R3-F03 |

### 5.5 Staffing and skills

| Skill | Needed for | Today | Gap |
|---|---|---|---|
| Field UX research and low-literacy, multilingual UI design | Offer 3 guard and worker flows | None (staff console and consumer PWA only) | Hire or contract before offer 3 design |
| Offline PWA engineering (service worker, IndexedDB, signed event queue) | Offer 3 if V9 = offline | Not used (BRD line 211) | One engineer; R1 native app (Expo) is the alternative |
| Integrations engineering (partner APIs, HMAC, quotas, sandbox contracts) | Offers 3 (aggregators), 5 (AMR, EV), 6 (Tally/Zoho) | Razorpay and messaging adapters exist (ADR-0016, ADR-0018) | Reuse the patterns; partner management is new |
| QA device lab (low-end Android, 2–3 GB RAM, throttled 3G) and k6 | Offer 3 | Playwright Chromium only | Real-device or cloud device farm (an approved download) |
| Support and onboarding (field) | Offers 2, 3 | None | L1 at the property, L2 PropSquare (§8) |
| DPO and counsel time | All | LG-04 pending | Bundle |

### 5.6 Feature flags

- **Module codes** (`property_module`, extend `packages/domain/tenancy/src/modules.ts`, NN 12): `permits`, `vendors`,
  `gate`, `mailroom`, `vendor_income`, `metering`, `procurement`. All are off by default per property.
- **Sub-feature flags, off by default:**
  - `gate.offline_queue`
  - `gate.worker_photo`
  - `gate.aggregator_requests`
  - `vendors.ratings`
  - `vendors.individual_documents`
  - `vendors.cross_tenant_copy`
  - `metering.adapters`
- **Never behind a flag:** RLS and isolation, retention sweeping, redaction, rate limits, AV scanning, REG-G18 guards,
  SoD. A flag may turn a feature off. It may never turn a control off.
- **P1 discipline (Q-12 pattern):** every sub-feature is its own slice and never blocks the offer's minimal slice.

---

## 6. QA strategy additions

### 6.1 Naming

- Test names cite the BRD IDs created by the amendment. Examples:
  - `it('BR-VIS-03: a handover code locks after 5 wrong attempts', …)`
  - `describe('PMT-02 move-out permit dues check', …)`
- Research IDs (SVC-, DLS-, REG-, T-V) appear only in comments.
- Threat rows become acceptance criteria. Each test names both IDs. Example:
  `BR-VIS-05 (T-V09): replayed partner request creates no pass`.

### 6.2 Isolation (NFR-08, release blocker)

- **Endpoints:** every `vendors`, `visitors`, `maintenance`, `procurement` and `compliance` endpoint gets cross-tenant
  and cross-property tests. Other tenants' records return 404.
- **Multi-tenant vendor user:** a vendor user with grants in A and B sees nothing of A while in B context. This covers
  the API, the notification centre, search and exports (earlier T17).
- **Gate devices:** a gate-device credential for property P1 cannot read P2 in the same tenant (the property RLS
  policy is set from the device).
- **Worker jobs:**
  - document-expiry reminders;
  - grant-expiry sweeps;
  - the retention sweeper;
  - the aggregator inbox consumer;
  - the offline-sync ingest;
  - the meter-import processor.
  Each opens its transaction with the payload's tenant and property.
- **`ps_system` paths:**
  - scheduler fan-out for reminders and retention, which only enumerates tenants and fans out;
  - aggregator webhook tenant resolution (ADR-0016 pattern);
  - copy-on-consent between tenants (F08). This needs an explicit two-tenant isolation test and a negative test
    without consent.
- **Global suite:** new schemas join the `pg_namespace`-derived isolation suite (OQ-344) automatically.

### 6.3 Concurrency (k6 or Testcontainers harness)

| Case | Expectation |
|---|---|
| The same pass checked in at two gates at once | One check-in event; the second is flagged |
| The same parcel handed over twice at once | One handover; the second gets 409 `INVALID_STATE` |
| Wrong handover codes from 10 parallel clients | Lock at exactly 5 attempts |
| Lift or loading-bay slot for permits, 50 clients (E2E-07 pattern) | One winner |
| Permit approval by two approvers at once | One transition; version conflict for the other |
| Long-lived deposit release or deduction (full offer 1) | One money-out; SoD enforced |
| Licence invoice run with vendor accounts, run twice and resumed after a crash (BR-BIL-01) | No duplicates; gapless numbers |
| Meter-reading import of the same file concurrently | One batch; the other is idempotent |
| Aggregator duplicate requests (same partner request id) | One pass |
| Offline batch re-sent while the device is online | No duplicate events |

### 6.4 Architecture guard and contract tests

- REG-G18 three-part guard (F17): a dependency-cruiser rule, a contract lint (no amount on the vendor payment handle;
  no `*AmountMinor` in vendors or visitors) and DB schema tests.
- The PII allowlist (OQ-341/OQ-345) extends to the `visitors`, `vendors`, `procurement` and `integrations` event and
  webhook schemas.
- A log-redaction test per new context (worker name, mobile, pass token, handover code).
- oasdiff: new vocabularies (categories, document types, rule kinds) are **data**, never `z.enum` in published
  contracts. This avoids the earlier R3-F03 problem.

### 6.5 Simulated-clock tests (injected clock)

All of these run in the property timezone, including windows that cross midnight:

- pass schedule windows and expiry;
- handover-code expiry and parcel ageing escalation;
- document-expiry reminders at the configured offsets, and lapse warnings;
- grant expiry ending a vendor user's access;
- suspension review dates;
- the retention sweep per class (§4), with legal hold respected;
- permit validity, the reminder the day before, and deposit-refund due dates;
- the meter-period close;
- worker de-link + 90 days → shred.

### 6.6 Performance (k6 profiles, NFR-01 extended)

| Profile | Load | Target (proposal) |
|---|---|---|
| Morning gate peak, one large society | 2,000 entries an hour (06:30–09:30), bursts of 5 a second at shift change | Check-in API p95 < 300 ms server-side; scan to result < 1.5 s on a throttled-3G low-end profile |
| Platform peak | 300 large societies at once: about 170 check-ins a second sustained, 500 a second burst | Error rate < 0.1%; no outbox lag growth (gate events are domain rows, not outbox, per Track B §9) |
| Revocation propagation | Revoke during peak | Effective at the next online check-in; offline devices within the maximum cache age |
| Mailroom festive peak | 500 intakes an hour per society | Notification queued < 5 s; delivered per the COM targets |
| Guard UI cold start | Low-end device | < 3 s to a usable scan screen |
| Meter import | 5,000 units | < 2 min, idempotent |
| Licence and metered invoice run | 5,000 units including vendor accounts | Within NFR-02 (< 10 min) |

---

## 7. Proposed E2E journeys (E2E-SV01..SV15)

The IDs are proposals, renumbered at BRD revision. All start from the seed ("Demo Estates", "Green Meadows",
"Meadows Club"), extended with synthetic vendors and workers (no real names or numbers). All run in Chromium at 360
and 1280 px, with axe and keyboard checks.

| ID | Journey | Proves | Offer |
|---|---|---|---|
| E2E-SV01 | **Move-in permit:** resident requests → dues check passes → manager approves (requester ≠ approver) → lift slot with BKG-12 deposit → fee event → Receivables drafts and staff posts the invoice → resident pays → receipt → front desk sees the permit → deposit released → notices sent | Reuse only; NN 11 (no direct Receivables write); isolation | 1 v0 |
| E2E-SV02 | **Renovation permit with long-lived deposit:** permit with a 60-day window → inspection with a photo (AV-scanned, EXIF stripped) → damage deduction by a second approver → refund to source → ledger recomputation equals the stored balance | CAP-08, SoD, BR-MNY-04 | 1 full |
| E2E-SV03 | **Daily-help onboarding and gate entry:** household adds a worker → notice attestation in the worker's language → verification status only (an Aadhaar-shaped value is refused) → linked to two units with schedules → property approves → printed QR → guard check-in at 07:00 on the low-end profile → household sees attendance → one link revoked → de-linked → simulated clock + 90 days → record shredded, events keep ids | F02, F03, VB-09, retention | 3 |
| E2E-SV04 | **Offline gate (only if V9 = yes):** network drops → check-ins queued and signed → a pass is revoked meanwhile → reconnect → server flags the revoked entry → resent batch adds nothing | T-V03, T-V04 | 3 |
| E2E-SV05 | **Delivery pre-approval and aggregator request:** signed partner request → household confirms → time-boxed pass → check-in → expiry; a replayed request is refused; an unconfirmed request expires; a bad signature alerts | T-V09, T-V10 | 3 |
| E2E-SV06 | **Parcel handover:** intake → code via `SecretMessageCommand` → 5 wrong codes lock → a designated household member collects with the right code → ageing escalation on the simulated clock; the code is absent from every table and log | T-V07, F15 | 3 |
| E2E-SV07 | **Vendor register and document expiry:** vendor created → PSARA licence uploaded and released by the scan; an AV test file is rejected → reminders at the configured offsets → lapse warning → suspension with reason and review date → appeal → reinstated | F05, F11 | 2 |
| E2E-SV08 | **Multi-tenant vendor user:** security-agency supervisor with grants in two tenants → MFA required → requests a worker pass (cannot issue it) → nothing of tenant A is visible in B → the grant expires on the simulated clock → access ends; platform suspend ends all sessions | T-V11, T-V12, T-V13 | 2 |
| E2E-SV09 | **Kiosk licence invoice:** vendor as payer with GSTIN → licence agreement publishes a schedule → monthly run includes the vendor account (correct place-of-supply tax) → vendor pays online on the property's gateway → receipt → TDS receivable recorded | SVC-06/07/09, NN 9 | 4 |
| E2E-SV10 | **Revenue-share concession:** turnover declaration → maker-checker → invoice for the higher of the share and the minimum guarantee → declaration locked after use | T-V28 | 4 |
| E2E-SV11 | **Metered electricity bill:** CSV readings import (the duplicate import is idempotent; a rolled-back reading is held) → slab tariff as data → invoice lines with quantity and rate, pure-agent treatment → no-profit-no-loss statement reconciles to the bulk bill | T-V29, SVC-08 | 5 |
| E2E-SV12 | **AMC bill register and export:** contract → bill captured → three-way match → committee approval (SoD) → Tally/Zoho export file; no `receivables` row, no `payment` row; the export is audited | T-V30, F17 | 6 |
| E2E-SV13 | **Trainer recurring batch:** vendor books a weekly room series with a prime-time cap → room-rental invoice to the vendor → a guardian enrols a child; the trainer sees a count only, never a roster | F12, SVC-10 | 7 |
| E2E-SV14 | **Cross-tenant vendor isolation, worker side:** the same agency serves tenants A and B; reminders, retention sweeps, the aggregator inbox and exports never cross; the copy-on-consent job copies only after consent | NN 3, `ps_system` | 2, 3 |
| E2E-SV15 | **Worker data-principal request:** a worker asks the property for access → the property exports the worker's own attendance (audited, purpose-coded) → erasure → key shredded, gate events keep ids, audit unchanged | F03, OQ-16 | 3 |

---

## 8. Operational readiness checklist

Gate means the offer may not start a pilot (P) or general availability (GA) until the item is done.

| # | Item | Gate | Offer |
|---|---|---|---|
| O-01 | Runbooks: gate outage and paper fallback with later backfill; guard-device loss and revoke; aggregator partner outage; AV-scanner backlog; retention-sweeper failure; meter-import anomaly; permit dispute; parcel dispute | P | 1–6 |
| O-02 | **Vendor-misconduct incident runbook:** intake → restrict pass (reason code, review date) → notify the property's committee → police referral is the property's or the resident's act → appeal → closure; evidence handling (C4) | P | 2, 3 |
| O-03 | **Lawful-request runbook:** police, court or regulator asks for gate logs or worker data → PropSquare refers to the property (fiduciary) → audited, purpose-coded export → no direct disclosure without the property and counsel | P | 2, 3 |
| O-04 | Breach runbook extended to non-user workers (F28): affected-record list per property; notice by SMS or printed notice | P | 3 |
| O-05 | Alerts (added to NFR-13 routing): gate check-in error rate and p95 at peak; device last-seen gap during a shift; offline-queue backlog; handover-code lockout spike; pass brute-force pattern; aggregator signature failures and quota hits; revocation propagation lag; guard lookup volume anomaly; AV quarantine backlog and failures; document-reminder job failures; retention sweep failure or skip; export volume anomaly; meter-import anomalies; outbox lag (existing) | P | all |
| O-06 | SLOs: gate check-in 99.9% monthly, no maintenance 05:00–23:00 property time, p95 < 300 ms; mailroom notification queued < 5 s; revocation effective at the next online check-in | GA (measured for one quarter, earlier W6) | 3 |
| O-07 | On-call rotation covering the 06:00–10:00 gate peak; alert routing decided (doc 04 G7) | GA | 3 |
| O-08 | Onboarding at scale: bulk worker import (CSV with notice attestation, validation, Aadhaar-shaped values refused); QR card printing; guard training kit in regional languages; a society go-live checklist; a migration path from an incumbent gate app (export → import, with consent) | P | 2, 3 |
| O-09 | Support model: L1 = property facility manager (gate disputes, "my help was turned away"); L2 = PropSquare (defects, data requests); support sessions only via ADM-06; macros for common gate issues; expected tickets per 1,000 units measured in the pilot | P | 3 |
| O-10 | Vendor onboarding: self-service document upload by vendor users (after F08 controls); a property-side verification checklist per category; a "verified means recorded by the property" wording check (Track G §7.2) | P | 2 |
| O-11 | Directory terms, privacy notice, grievance officer contact and takedown SOP published (counsel) | GA | 2 |
| O-12 | Capacity: the k6 profiles in §6.6 pass on staging; partitioning of `visitors.gate_event` in place | P | 3 |
| O-13 | Game day: gate outage drill at a pilot society (paper fallback, then backfill); device-loss drill | GA | 3 |
| O-14 | Retention configured per class (§4) and the sweeper verified on the simulated clock and in staging | P | 2, 3 |
| O-15 | Feature-flag rollout plan per property; kill switch per sub-feature; rollback tested | P | all |
| O-16 | Staging gate PI-01..16 closed and LG-01..05 closed (precondition for anything post-MVP) | P | all |

---

## 9. Changes the report must make (summary)

1. Add a security and privacy section built on §3 and §4 of this review (F01, F02, F03, F16).
2. Add the worker-data model for people who are not users, with subject id = the per-tenant worker id (F03).
3. Replace §12 with TI-sized offers, permit v0 first, and offers 4 and 5 on the Receivables lane (F04, §5).
4. Add the document-upload, photo and guard-device controls (F05, F06, F07).
5. Add boundary rules:
   - no standing-based gate rules (F18);
   - no child names on passes and no rosters to vendors (F12);
   - sensitive vendor categories (F13), and restate VB-02 for residential use.
6. Specify REG-G18 as three guards (F17).
7. Add W0, staffing, flags, test strategy, E2E-SV journeys and the operational checklist (F19–F23).
8. Fix links and the E2E ID collision (F25, F26).
