# VX-03: Person relationships and dependents

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 3, §3 context map; R2 §1 claims H4 and bed-as-unit; R2-F03, F09; R3-F01, F06, F09, F19; 03 C4, C5
- Themes: CAP-02 (person model), and the children's-data part of CAP-03
- Wave: **W2.** A "CAP-02-lite" subset (guardian link, dependent without contact, member attributes) is on the wedge 1a
  path. Wedge **1b, minors' hostels, needs CAP-03 (VX-04) and counsel sign-off first** (03 C1).
- Requires:
  - **BR-ACC-02 amendment** (OQC-08). Today a consumer sees a unit's financials "only while holding an active
    occupancy" (BRD line ~1421). The amendment adds "or a payer or guardian relationship with financial visibility".
  - Counsel (LG-04 extended): children's data, verifiable parental consent, custody, age of majority (OQC-05).
- Depends on: VX-02 (relationship and occupancy kinds as lookups). Depended on by: VX-04, VX-05 (payer), VX-09,
  VX-13.

## Context

- A member must have their own mobile or email: `CHECK (mobile IS NOT NULL OR email IS NOT NULL)`
  (`infra/db/migrations/0011_residency.sql:28`). Mobile, email, `member_no` and `user_id` are each unique per property
  (`:31-34`). So a child cannot be a member, two siblings cannot share a guardian's mobile, and one user is at most one
  member per property (`:34`).
- No relationship entity exists in identity, residency or receivables. The only relationship-like construct is
  `family_invitation`, which keeps no lasting relationship type (Track A §4).
- The occupancy exclusion covers **primary** occupancies only (`0011:56-59`), and `is_primary` also means "primary
  billing contact" (MEM-03). So the bed occupant and the bill-to are the same flag, which collides with guardian as payer
  (R2 §1, R2-F09).
- The residential MVP already holds minors as `family` members (R3-F19). Children's-data duties are not only an
  expansion problem.

## Decision drivers

- Non-negotiable 3: a restricted relationship must give **404**, not 403 (CLAUDE.md §8).
- Non-negotiable 14 and §10: no PII in logs. ADR-0014 crypto-shredding must cover people who have no user or contact.
- §5: identity stays global and unchanged. Property-scoped people live in residency.
- Threats T01 to T04, T19 (R3 §3): guardian impersonation, separated parents, slow custody orders, a child turning 18,
  and erasure shredding the wrong person.

## Options considered

| Option | Pros | Cons |
|---|---|---|
| A. Relationships in identity (global users) | One place for people | Dependents have no login. Relationships are property-scoped facts. It would put tenant data in a global schema |
| **B. Residency `person_relationship`, plus dependents as members without contact** | Property-scoped and RLS-protected. A guardian logs in as their **own** member. Fits `0011:34` | Residency grows. BR-ACC-02 amendment needed |
| C. A new `party` context | A clean party model | A new context for an existing aggregate. Members would split across two schemas. Chatty |

## Proposed decision

Option B.

1. **Member kinds and contact modes.** `member.kind ∈ {person, organisation}` (default `person`) and
   `member.contact_mode ∈ {own, via_guardian}` (default `own`). The new CHECK
   `mobile IS NOT NULL OR email IS NOT NULL OR contact_mode = 'via_guardian'` replaces `0011:28`. A `via_guardian`
   member must have at least one active guardian relationship with `receives_notices`. This is enforced in the use case
   and by a deferred constraint trigger.
2. **`person_relationship`**: from member, to member, `kind_code` (FK to `relationship_kind`: `guardian_of`,
   `sponsor_of`, `employer_of`, `emergency_contact_of`), `valid` daterange, and flags `is_payer`, `views_financials`,
   `receives_notices`, `consent_giver`, `custody_restricted`. An exclusion constraint forbids duplicate overlapping
   (from, to, kind). Rows are append-only in substance; ending a relationship closes `valid`.
3. **Who may create a guardian link.** Only staff, or an ERP roster sync through a service account (VX-16, VX-17).
   **Join requests refuse dependents.** The verification basis is recorded in the consent ledger (VX-04).
4. **Visibility.**
   - A use-case function `canSee(viewer, subject, purpose)` reads the relationship flags.
   - A `custody_restricted` relationship gives the restricted guardian **404** on the child, the child's invoices and
     the child's receipts.
   - A payer sees only their own receipts and share. A receipt shows the payer's name only to that payer and to staff.
5. **Revocation.** Revoking or restricting a link calls the identity published command `RevokeSessionsFor(userId,
   reason)` in the same request. Access ends on the next request (ADR-0013 session check).
6. **Member attributes.**
   - `external_ref`: opaque, never a name, UHID or Aadhaar.
   - `birth_date_sealed`: under the member's ADR-0014 subject key.
   - `is_minor`: derived on write.
   - Coded eligibility flags (gender pool, year, category, `priority_granted`) are institution-asserted booleans or codes
     with no document or reason (R3-F09). They are covered by the audit side-car PII.
7. **Majority transition.** A scheduled job runs at 00:00 property time on the 18th birthday. It is idempotent, uses an
   injected clock, and enumerates tenants as `ps_system` but runs as `ps_app` per tenant. It ends guardian visibility
   unless the student consents, and re-captures the student's consent (VX-04).
8. **Crypto-shredding subjects.**
   - A dependent's subject id is its **member id**.
   - Bill-to, beneficiary and payer names on financial documents each name their own subject (OQ-78 extended).
   - Erasing a guardian never shreds the child's key, and the reverse.
9. **Published query.** `ResidencyQueries.relationshipsOf(memberIds)` is batched and read-only.
10. **Occupancy decoupling.** Bill-to moves to Receivables (VX-05), so `is_primary` means only "primary occupant".
    `occupancy_kind.exclusive_per_unit` adds a second exclusion for bed-style kinds (VX-02, delta S3).

## Consequences

- Positive: guardians, sponsors and employers are expressible with no shared logins. The residential MVP's minors gain
  the same controls.
- Negative: every consumer read of financial data now consults relationships, which adds one batched query per request.
  BR-ACC-02 changes.
- Risk: custody handling is a legal process. PropSquare applies a tenant's instruction; it never judges custody
  (runbook "Custody restriction", R3 §7.1).

## Migration and transition plan

Residency schema only (deltas S1, S2, S3, S5).

| Release | Step |
|---|---|
| N (expand) | Add `member.kind`, `contact_mode`, `external_ref`, `birth_date_sealed`, `is_minor`. Add the new contact CHECK `NOT VALID`. Create `relationship_kind` and `person_relationship` with RLS FORCE and common columns. Flag `mem.dependents` (tenant) off |
| N (migrate) | `VALIDATE` the new CHECK (all rows have `contact_mode = 'own'`) |
| N+1 (contract) | Drop `0011:28`. The flag can be turned on only after the contract migration has applied, and a test proves it |

## Test obligations

Placeholder ids `CAP-02.n`.

- `CAP-02.1: a dependent member without mobile or email is accepted only with an active guardian`.
- `CAP-02.2: a join request for a dependent is refused`.
- `CAP-02.3: a custody-restricted guardian gets 404 on the child, the child's invoices and the child's receipts; their
  sessions end` (E2E-V07).
- `CAP-02.4: a cross-guardian receipt read is 404`.
- `CAP-02.5 (concurrency): two staff linking the same guardian concurrently produce one relationship`.
- `CAP-02.6 (simulated clock): majority transition at 00:00 property time on the 18th birthday ends guardian
  visibility` (E2E-V08).
- `CAP-02.7: erasing the guardian leaves the child's key intact, and the reverse` (T19).
- `CAP-02.8: /me payloads for a dependent carry no mobile or email fields`.
- Isolation: `person_relationship` across tenants. The majority-transition `ps_system` path names an explicit tenant.

## Open questions and rulings needed

- OQC-08: wording of the BR-ACC-02 amendment.
- OQC-05 / LG-04: verifiable parental consent method; majority-transition rule; fiduciary or processor role per offer
  (R3-F18).
- Is the age of majority 18 everywhere, or configurable per property with the BRD default? Counsel decides.

## Links

- R2 §3, §7 residency: [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- R3-F01, F06, F09, T01 to T04, T19: [../../reviews/R3-security-delivery-qa.md](../../reviews/R3-security-delivery-qa.md)
- Security model: [../security-privacy-model.md](../security-privacy-model.md)
- Binding: [ADR-0013](../../../../adr/0013-authentication-sessions-and-tokens.md), [ADR-0014](../../../../adr/0014-audit-log-with-crypto-shredding.md)
