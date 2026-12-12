# VX-05: Payer model, billable-account key and billing profile

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 5, §3 "Payer model"; R2 §1 claim H5; R2-F03, F05, F06; R3-F06, F10; 03 C3, C4
- Themes: CAP-04 (payer model). The account key and billing profile are part of the W1 **Receivables foundation
  programme** that CAP-09 and CAP-10 need.
- Wave: **split.**
  - **W1**: account key (party, route) and billing profile, co-designed with VX-06 and VX-07.
  - **W2**: payer ≠ beneficiary, organisation and sponsor payers, earmarked allocation.
- Requires:
  - **BR-ACC-02 amendment** for payer and guardian visibility (OQC-08).
  - BR-MNY-04 is kept: balance is still per billable account. The meaning of "account" changes from "party" to
    "(party, route)", which the BRD revision should state.
  - OQ-78 extended to beneficiary and payer names (R3-F06).
- Depends on: VX-06 (route), VX-03 (W2 part). Depended on by: VX-09, VX-10, VX-11 (recipient GSTIN), VX-12.

> **Correction notice (2026-12-13).** Some recommendations here were checked against the code later and
> corrected. Where this file and the [corrections table](../../../service-vendor-ecosystem/artifacts/README.md#corrections-found-while-writing-the-artifacts) disagree, the corrections table wins:
>
> - **R2-F07:** a vendor is a `billable_account` party kind of its own (`vendor_id`, `num_nonnulls(...) = 1`), **not** an organisation member (SV-07).

## Context

- `billable_account` is exactly one unit **xor** one member: `CHECK ((unit_id IS NULL) <> (member_id IS NULL))`
  (`infra/db/migrations/0030_receivables_ledger.sql:26`). There is one account per party per property (`:30-33`).
- Every financial table carries `account_id` in composite FKs: ledger (`0030:65-66`), payment (`0050:53-55`), allocation
  (`0050:147-152`) and receipt (`0051:43-45`). Allocation forces invoice account = payment account.
- The bill-to on a unit invoice is the primary occupant at issue, sealed under that member's key (OQ-78).
  `is_primary` therefore doubles as bill-to (R2 §1).
- CAP-09's recipient GSTIN and place of supply presumed a party model from W2. R2-F06 removes that dependency with a
  Receivables-owned billing profile.

## Decision drivers

- Non-negotiable 6 (ledger-first) and BR-MNY-04 (stored balance = ledger recomputation per account).
- CLAUDE.md §3: Receivables stays one context; the payer is a **billing fact** it owns.
- §5: visibility comes from residency relationships through a published query at request time, never a cross-schema
  join.
- T10/T11 (payer spoofing) and T12 (sponsor sees others).

## Options considered

| Option | Pros | Cons |
|---|---|---|
| A. Keep one account per party; tag payer on the invoice | No re-key | Entity-unsafe: an advance from the trust could settle the transport company's invoice (R2-F05). Split routes are impossible |
| **B. Account per (party, route), plus a billing profile; payer as an account attribute** | Balances, advance lots, allocation and credit are entity-safe with **no new invariant**. Account ids and every composite FK stay unchanged; only the natural-key uniqueness changes | More accounts per party, so statements need a consolidated view |
| C. A parent "family account" over sibling accounts | One balance per family | Breaks the per-account meaning of BR-MNY-04. Cross-account allocation |

## Proposed decision

Option B.

**W1: key and billing profile**

1. `billable_account.route_id` is NOT NULL after backfill. The natural keys become
   (tenant, property, unit_id, route_id) and (tenant, property, member_id, route_id). The existing account `id` remains
   the key of every FK, so ledger, payment, allocation and receipt tables are **not** touched.
2. **Billing profile** columns on `billable_account`: `recipient_name_sealed` (ADR-0014 key of the payer subject),
   `recipient_gstin` (15 chars, validated), `place_of_supply_state` (2-digit state code), `recipient_address_sealed`.
   They are edited by staff with `account:update` and audited. The posted invoice snapshots them (VX-11).

**W2: payer ≠ beneficiary**

3. **Beneficiary** stays the account's party (unit or member). **Payer** is an effective-dated attribute:
   `account_payer` (account, payer member id of kind `person` or `organisation`, `valid` daterange, `verification ∈
   {staff_verified, service_account, declared}`). At most one payer at a time per account, enforced by an exclusion.
   Without a payer row, the bill-to is the primary occupant (today's behaviour).
4. **Invoice and receipt names**: bill-to (payer) and beneficiary are sealed under their **own** subject keys. A receipt
   prints "received from {payer} on behalf of {beneficiary}" **only** when verification is not `declared`. Otherwise it
   prints "paid online by payer-declared name" (R3-F10).
5. **Sponsors** (RTE, scholarship body, bank, NBFC, employer) are organisation members. Their reads are scoped to the
   accounts they are payer of, with isolation tests (T12). They pay through grouped orders (VX-09) or an offline bulk
   payment that is split into per-account payments.
6. **Visibility**: a consumer sees an account's financials if they hold an active occupancy (BR-ACC-02 today) **or**
   are its payer **or** hold a `views_financials` relationship to the beneficiary (VX-03). This is checked in the use
   case through `ResidencyQueries.relationshipsOf`.
7. **Split payer by head** (separated parents) is **not** decided here. See the open questions.

## Consequences

- Positive: CAP-10 entity safety comes "for free". CAP-09 GSTIN does not wait for W2. Guardian or sponsor as payer
  needs no shared logins.
- Negative: a member with three routes has three accounts, so statements, `/me` and reminders need an account-grouping
  view. `AccountStanding` (BR-BKG-06) must aggregate across a party's routes; the default is the worst standing.
- Risk: the backfill touches every account once. It runs in batches under the posting gate, `FOR SHARE` per property.

## Migration and transition plan

Receivables schema, one file per change (deltas V2 then V8).

| Release | Step |
|---|---|
| N (expand) | Add `route_id` (nullable) and billing-profile columns. Create the new partial unique indexes `CONCURRENTLY` alongside `0030:30-33` |
| N (migrate) | Backfill `route_id` = the property's default route (VX-06) in batches. Then set `NOT NULL` through `CHECK (route_id IS NOT NULL) NOT VALID` → `VALIDATE` → `SET NOT NULL` |
| N+1 (contract) | Drop `billable_account_per_unit` / `_per_member` (`0030:30-33`). Only now can a second route create a second account for the same party (VX-06 transition rule) |
| W2 (expand) | `account_payer` with exclusion, RLS FORCE and common columns. Flag `bil.payer_model` |

## Test obligations

Placeholder ids `CAP-04.n` and `CAP-10.n`.

- `CAP-10.1: an advance of route A never settles an invoice of route B` (integration).
- `CAP-10.2: account backfill is idempotent and resumable; balances unchanged (BR-MNY-04 recomputation equal)`.
- `CAP-04.1: receipt shows a verified payer label only when verification is staff_verified or service_account`.
- `CAP-04.2: a sponsor reads only the accounts it pays for; others 404` (isolation, T12).
- `CAP-04.3: erasing the payer shreds the payer name and leaves the beneficiary name` (T19).
- `CAP-04.4: a guardian with views_financials sees the child's account; a restricted one gets 404`.
- `BR-MNY-04: stored balance equals ledger recomputation per (party, route) account after a mixed-route run`.

## Open questions and rulings needed

- OQC-08: BR-ACC-02 amendment text.
- **Split payer by charge head.** The options are (a) one payer per account, with a sponsor contributing through earmarked
  credit; or (b) the payer becomes part of the account key. (b) multiplies accounts. A school-wedge discovery item.
- AccountStanding across routes: worst, or per route? Owner rules at the BRD revision.

## Links

- R2 §3, §4 (c), R2-F05, F06: [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- R3-F06, F10, T10 to T12: [../../reviews/R3-security-delivery-qa.md](../../reviews/R3-security-delivery-qa.md)
- Binding: [ADR-0015](../../../../adr/0015-receivables-ledger-credit-and-posting-gate.md), [ADR-0007](../../../../adr/0007-data-consistency-and-financial-integrity.md)
