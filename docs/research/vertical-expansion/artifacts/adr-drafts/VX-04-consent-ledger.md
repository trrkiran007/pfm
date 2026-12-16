# VX-04: Consent ledger

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 4; R2-F13; R3-F01, F05, F07, F18, F20; 03 C5
- Themes: CAP-03 (consent and children's data)
- Wave: **W2.** It is a prerequisite of wedge 1b (minors' hostels) and of the school wedge.
- Requires: counsel (LG-04 extended, OQC-05) on verifiable parental consent, purposes, retention and the
  fiduciary/processor role. The DPDP timeline must be checked in the Gazette (03 §4). No BRD §7 amendment is
  identified, but the BRD revision must add the requirement ids.
- Depends on: VX-03 (subject and giver are members). Depended on by: the school and hostel templates, and
  communications send rules.

> **Correction notice (2026-12-13).** Some recommendations here were checked against the code later and
> corrected. Where this file and the [corrections table](../../../service-vendor-ecosystem/artifacts/README.md#corrections-found-while-writing-the-artifacts) disagree, the corrections table wins:
>
> - **SV-12:** add a separate `promotional` consent purpose for third-party/vendor promotions.

## Context

- There is no consent table anywhere (doc 04 G3; Track A §1.7). Identity holds only platform-account facts.
- CAP-03 as first drafted spread consent across identity, residency, communications and audit (R2-F13).
- Communications already has a per-recipient send pipeline with preferences, quiet hours and a `queued → cancelled`
  transition for "opted out meanwhile" (CLAUDE.md §12, OQ-335). SES open/click tracking is configurable (OQ-376) and must
  be off for child recipients (R3-F20).

## Decision drivers

- Non-negotiable 6 by analogy: consent evidence is append-only, and a correction is a withdrawal plus a new grant.
- Non-negotiable 11: the withdrawal's effect on queued messages leaves through the outbox.
- §10: no PII in logs. Evidence files are stored under UUID keys with signed URLs (API-07).
- T05 (child profiled or tracked) and T20 (data kept beyond purpose).

## Options considered

| Option | Pros | Cons |
|---|---|---|
| A. Identity owns consent | Close to the user | Dependents are not users. Consent is property- and purpose-scoped tenant data |
| **B. Residency owns an append-only ledger; communications enforces at send** | Subject and giver are members. One owner. Enforcement sits where the send happens | Communications needs a published query on every dispatch |
| C. A shared consent module (like audit) | Reusable | A second shared module with write access from many contexts weakens the boundary rules |

## Proposed decision

Option B.

1. **`residency.consent_record`**, append-only. Columns: subject member, giver member (equal to the subject for an
   adult), purpose code, notice version, method code, evidence key (UUID, signed upload), `given_at`, and `withdraws_id`
   (a withdrawal row names the grant it withdraws). `ps_app` has INSERT and SELECT only; a grant test proves no UPDATE or
   DELETE.
2. **Purposes are a platform lookup** (`consent_purpose`, VX-02 pattern). Each purpose has a flag
   `transactional_exempt`: transactional notices such as invoice, receipt and OTP need no consent. Examples:
   `announcements`, `whatsapp_channel`, `photo_on_profile`.
3. **Published query** `ResidencyQueries.consentFor(memberIds, purpose)` returns the current state per subject (latest
   non-withdrawn grant). Communications calls it **at dispatch time** as well as at fan-out, so a withdrawal committed
   between queueing and sending stops the send.
4. **Withdrawal.** The `residency.consent.withdrawn.v1` outbox event lets communications move that subject's queued
   non-transactional messages to `cancelled`.
5. **Children.**
   - A minor is never a recipient of non-transactional or promotional content.
   - Open/click tracking is off for any message to a minor (or sent about a minor to a guardian, if counsel requires it).
   - Child-level features are excluded from reports below aggregate level.
6. **Guardian verification basis** (VX-03): the record that created a guardian link also writes a consent-ledger row
   with method `institution_verified` or `erp_roster`.
7. **Majority transition** (VX-03): it re-captures the student's own consent. Guardian-given grants for that student
   become `superseded` by a system withdrawal row.
8. **Retention**: life of consent plus the limitation period that counsel confirms, enforced by the retention sweeper.
   Identity keeps only platform terms acceptance. Audit records every consent write (ADM-01).

## Consequences

- Positive: one owner and one append-only source of truth. Communications enforcement is testable at one point.
- Negative: one more published query on every dispatch. It must be batched per fan-out page.
- Neutral: the residential MVP gains the same ledger when the BRD adopts it.

## Migration and transition plan

Additive only (delta S4): new tables, a lookup and grants. Flag `com.consent_enforced` per tenant. Until it is on,
communications behaves as today. The flag cannot be enabled before the residency migration has applied (test).
Backfill is not possible, because consent cannot be inferred. Tenants collect it.

## Test obligations

Placeholder ids `CAP-03.n`.

- `CAP-03.1: consent ledger is append-only (no UPDATE or DELETE grant for ps_app)`.
- `CAP-03.2: no announcement or WhatsApp message without consent; transactional notices unaffected`.
- `CAP-03.3 (concurrency): a withdrawal racing a fan-out means no send after the withdrawal commit`.
- `CAP-03.4: withdrawal cancels queued non-transactional messages (queued → cancelled)`.
- `CAP-03.5: a minor is never a promotional recipient; open/click tracking off for child recipients (OQ-376)`.
- `CAP-03.6 (simulated clock): consent expiry and re-consent reminders`.
- Isolation: `consentFor` with another tenant's member ids returns nothing. The communications dispatch worker job
  opens its RLS context first.

## Open questions and rulings needed

- OQC-05 / LG-04: the verifiable parental consent method, the purpose list, and retention periods per class (R3-F07).
- The processor-to-fiduciary breach notification duty is an **MVP** item routed through LG-04 (R3-F05), not this ADR.
- Consent-manager registration is out of scope unless counsel says otherwise (R3-F18).

## Links

- R2-F13: [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- R3-F01, F05, F07, F20; T05, T20: [../../reviews/R3-security-delivery-qa.md](../../reviews/R3-security-delivery-qa.md)
- Binding: [ADR-0018](../../../../adr/0018-communications-pipeline.md), [ADR-0014](../../../../adr/0014-audit-log-with-crypto-shredding.md)
