# VX-12: Leasing boundary

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 12, §3 "Leasing"; 01 §11 row "Splitting Receivables"; decision D4; 03 C3 (W3a)
- Themes: CAP-11 (lease and licence agreements). Its pricing depends on CAP-06 (rating bases)
- Wave: **W3a**: hospital campus estate, plus the BRD's own R1 Commercial Building and Mall templates
- Requires: **D4, a BRD scope amendment.** BRD §3 lists "leasing CRM, rent agreements" as out of scope. Lease
  **billing schedules** come in scope; leasing CRM (prospects, brokers, negotiation) stays out. There is no BRD §7
  conflict, because Receivables keeps every posting.
- Depends on: VX-07 (effective-dated plan assignment on a schedule), VX-10 (deposits), VX-11 (TDS-deducting lessees),
  VX-05 (organisation as payer), VX-14 (a leased unit is `occupiable`). Depended on by: E2E-V04.
- ADR gap noted: rating bases (CAP-06: revenue share, minimum guarantee, turnover declarations, metered lines) have no
  ADR of their own in R2's list. They are carried here as "pricing stays in Receivables" and in delta V9. A dedicated ADR
  is recommended at the BRD revision.

> **Correction notice (2026-12-13).** Some recommendations here were checked against the code later and
> corrected. Where this file and the [corrections table](../../../service-vendor-ecosystem/artifacts/README.md#corrections-found-while-writing-the-artifacts) disagree, the corrections table wins:
>
> - **C5:** event names fixed to kebab-case in place (the event-name regex rejects underscores).

## Context

- An outlet lease is a lessee organisation on a unit, with term, lock-in, notice, renewal, an escalation calendar
  (for example +5% every 3 years), a security deposit, and often revenue share with a minimum guarantee (HOSL-G03, G05;
  HED-G26).
- CLAUDE.md §3: Receivables is one context and must not be split. BR-MNY-04/05, BR-PAY-08 and PAY-05 need single
  transactions across invoice, payment, allocation, ledger, number series and receipt.
- Today `lessee` is an occupancy type (`infra/db/migrations/0011_residency.sql:43`). Fee-plan assignment is "one live
  per target" (`0033_receivables_plans.sql:124-126`) with no effective dating.

## Decision drivers

- CLAUDE.md §3 and non-negotiable 6: only Receivables posts invoices, deposits and ledger entries.
- Non-negotiable 11: "because the lease started, billing changes" is an outbox event, not a dual write.
- §5: no synchronous chain longer than one hop. Leasing references units, members and plans by UUID only.

## Options considered

| Option | Pros | Cons |
|---|---|---|
| A. Leasing inside Receivables | One transaction for everything | Bloats the critical-path context with a non-money lifecycle (alerts, renewals, documents). Every leasing change reopens the BR-MNY suite |
| **B. A new `leasing` context for the agreement lifecycle; Receivables consumes its events** | The agreement evolves independently. Receivables stays the only poster. Fits §3 | Eventual consistency between agreement and billing, so reconciliation is needed |
| C. Leasing as residency occupancy attributes | No new context | Residency grows money-adjacent terms (escalation, deposits). Wrong owner |

## Proposed decision

Option B.

1. **`leasing.agreement`**: lessee member id (person or organisation, VX-03), unit ids, start, end, lock-in end,
   notice period, renewal terms, escalation calendar (dated steps as a percentage in bp or a new amount in paise),
   deposit amount, revenue-share terms reference, TDS-deducting flag. States
   `draft → active → notice_given → ended`, `active → terminated`, `active → renewed` (a renewal creates a successor
   agreement). Each state is a pure domain function with one test per legal and illegal transition (CLAUDE.md §12).
2. **Leasing never posts.** It emits:
   - `leasing.agreement.activated.v1`
   - `leasing.agreement.escalation-due.v1`
   - `leasing.agreement.renewed.v1`
   - `leasing.agreement.notice-given.v1`
   - `leasing.agreement.ended.v1`
   - `leasing.agreement.terminated.v1`

   Payloads carry ids, dates, codes and `*Minor` amounts only.
3. **Receivables consumes them** (idempotent inbox). It owns:
   - the effective-dated plan assignment for the lessee's account on the lease schedule;
   - the deposit demand and liability (VX-10);
   - escalation as an effective-dated plan-line change;
   - revenue share and minimum guarantee as plan-line rating bases with turnover declarations (CAP-06, delta V9);
   - every posting.
4. **Residency consumes** `activated` / `ended` / `terminated` to open and close the `lessee` occupancy, idempotent
   on agreement id.
5. **Alerts** (expiry, lock-in end, escalation, renewal) go through outbox events to communications.
6. **Reconciliation**: a nightly job compares active agreements with Receivables' active assignments through a
   published query. It alerts on mismatch and never auto-corrects (pattern R-01).

## Consequences

- Positive: R1 Commercial and Mall get leases without touching the money core's invariants.
- Negative: the agreement and billing are eventually consistent, typically within seconds. A failed consumer shows up as
  a reconciliation alert.
- Risk: lease terms that change pricing must exist in **both** places (agreement intent, plan reality). Receivables is
  authoritative for money.

## Migration and transition plan

New schema `leasing` (delta LS1): tables with common columns, RLS ENABLE + FORCE, `outbox_event`, `inbox_event`,
`idempotency_key`. Module code `leasing` appended to `ModuleCodes` (`packages/domain/tenancy/src/modules.ts:6-15`;
`property_module.module_code` has no CHECK, `0004_tenancy.sql:98`). Receivables needs effective-dated assignments
(an `effective` daterange on `fee_plan_assignment`) in its own migration file. No contract step.

## Test obligations

Placeholder ids `CAP-11.n`.

- `CAP-11.1: every agreement transition legal/illegal (409 INVALID_STATE)` (unit).
- `CAP-11.2: leasing publishes; only Receivables posts (architecture test: leasing has no receivables import)`.
- `CAP-11.3: a duplicate activated event creates one assignment and one occupancy (inbox)`.
- `CAP-11.4 (simulated clock): escalation and expiry alerts fire on the configured offsets in property time`.
- `CAP-11.5: reconciliation flags an agreement without a matching assignment`.
- Contract: the event schemas are additive only. Isolation: leasing endpoints and consumers per tenant; another tenant's
  agreement id gives 404.

## Open questions and rulings needed

- D4: the owner approves lease billing schedules in scope and keeps leasing CRM out.
- Does turnover declaration belong to leasing or Receivables? Proposed: Receivables (it prices). Leasing only reminds.
- Is the Model Tenancy Act deposit cap a per-state configuration (R1-F14)? Counsel decides.

## Links

- R2 §3: [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- Binding: [ADR-0002](../../../../adr/0002-bounded-contexts-and-schema-per-context.md), [ADR-0006](../../../../adr/0006-transactional-outbox-and-bullmq.md)
- Context map: [../context-map.md](../context-map.md)
