# VX-18: Scale envelope for a 30,000-person property

- Status: **Proposed. Research draft, not binding.** Not in `docs/adr/`. It gets an ADR number only after the BRD
  revision and owner approval.
- Date: 2026-12-13
- Origin: R2 §6 row 18, §4 design (h); R3 §5 (k6 and scale), §7.3 SLOs; Track A §3.3
- Themes: CAP-18 (non-functional envelope), with CAP-17 (portfolio and communications scale-out) alongside
- Wave: **W6.** It needs staging and production metrics, so it waits for MVP launch (R3 §4.3). A k6 profile at 30k is
  required **before any university sale**. It is non-gating for the build until a BRD NFR exists.
- Requires: new BRD NFRs. Today NFR-02 says 5,000 units < 10 min; NFR-01 p95 < 400/800 ms; NFR-04 99.5%. 99.9% is the
  R2 target. The figures below are **proposals** for the BRD revision.
- Depends on: VX-06 (per-route series parallelise numbering), VX-07 (per-schedule runs). Depended on by: the university
  wedge, E2E-V14.

## Context

- A 30,000-student university is 6× the NFR-02 tested size per run. Linear extrapolation gives about 60 min at the
  limit, unproven (Track A §3.3).
- Invoice runs serialise on the `number_series` row per entity and series (ADR-0007 consequence, `FOR UPDATE` last in
  the lock order). That means 300 batches of 100, each holding the series lock to commit.
- Published queries page at 500 ids: `tx.properties.list({ ids: propertyIds }, { limit: 500 })`
  (`packages/application/tenancy/src/queries.ts:18,46`). Run snapshots must page beyond that.
- RLS policies use STABLE functions `platform.current_tenant_id()` / `current_property_id()`
  (`infra/db/migrations/0001_platform.sql:13-19`). The restrictive policy
  `current_property_id() IS NULL OR property_id = …` can defeat index use at scale.
- Notifications: about 0.5 M messages per cycle (invoice + reminders + receipt × channels). Announcement fan-out is
  tested at 5,000 (I7 slice 7).

## Decision drivers

- NFR-01..04, NFR-08 (isolation must hold at scale).
- Non-negotiable 7: never trade gaplessness for throughput.
- Measure before optimising (R2 §4 (h)).

## Options considered

| Option | Pros | Cons |
|---|---|---|
| A. Optimise up front (series sharding, partitioning) | Headroom | Speculative. Risks numbering invariants |
| **B. A measured k6 envelope; targeted mechanisms that already fit the design** | Evidence-led. No invariant risk | Needs a large synthetic seed and staging capacity |

## Proposed decision

Option B.

1. **Targets** (proposals, R3 §5):

   | Workload | Target |
   |---|---|
   | Invoice or instalment run, 30,000 accounts | < 45 min, resumable, no duplicates |
   | Announcement fan-out, 30,000 recipients | Resumes after a crash with no duplicates |
   | Allotment round, 10,000 applicants | < 5 min |
   | Term-start fee rush | 2,000 concurrent payers for 30 min at NFR-01 p95 |
   | RLS query plans | Captured at this size |

2. **Mechanisms**:
   - **Per-route series** (VX-06) spread series-lock contention naturally. No change to the lock order.
   - **Snapshot paging** beyond 500 ids. Run snapshots are already per-item rows (`invoice_run_item.snapshot`,
     `infra/db/migrations/0034_receivables_runs.sql:96,110`). What remains is paging the published-query fan-out and,
     if measurement shows a need, capping per-item snapshot size.
   - **Explicit `property_id` predicates** in every repository query, in addition to RLS. Plans are verified with
     `EXPLAIN (ANALYZE, BUFFERS)` at 30k × N properties, and the plans are kept as test artefacts.
   - Outbox relay and BullMQ throughput are load-tested at 0.5 M per cycle. Relay batch size and worker concurrency are
     settings.
   - Plan-limit kinds for beds and students (Q-02) and billable-unit counting (VX-02).
3. **Seed** "Meadows University": 30,000 members, 12,000 beds and 4 entities, all synthetic (identifiers from a
   reserved test pattern), under the seed tenant, plus a second tenant for isolation.
4. **Availability**: 99.9% with no fixed window is a precondition for FM (VX-15) and is measured for one quarter.
   RPO/RTO unchanged for estate and money.

## Consequences

- Positive: evidence before sale. No invariant is weakened.
- Negative: staging cost (NFR-20, < USD 300 / 10 properties, does not cover this). A FinOps model is needed (PI-13).
- Risk: the series lock may still be the bottleneck for single-route universities. Measure first, then revisit (for
  example a per-schedule series, which needs a CA check).

## Migration and transition plan

Mostly infrastructure and tests. Code changes: published-query paging and explicit predicates. Schema: possibly an
optional size CHECK on `invoice_run_item.snapshot`, added `NOT VALID` → `VALIDATE` (delta V11), only if measured. No
public contract change.

## Test obligations

Placeholder ids `CAP-18.n`.

- `CAP-18.1 (k6): 30,000-account run < 45 min, resumable, no duplicates (BR-BIL-01)` (E2E-V14).
- `CAP-18.2 (k6): 30,000-recipient fan-out resumes after a crash with no duplicates`.
- `CAP-18.3 (k6): 2,000 concurrent payers at NFR-01 p95; webhook burst idempotent (BR-PAY-02)`.
- `CAP-18.4: snapshot paging over 500 ids returns every account exactly once`.
- `NFR-08: isolation suite passes on the 30k seed`.

## Open questions and rulings needed

- BRD: adopt the targets as NFRs. Q-02: plan meters.
- PI-13: a FinOps model for large tenants.

## Links

- R2 §4 (h): [../../reviews/R2-architecture.md](../../reviews/R2-architecture.md)
- R3 §5, §7.3: [../../reviews/R3-security-delivery-qa.md](../../reviews/R3-security-delivery-qa.md)
- Binding: [ADR-0007](../../../../adr/0007-data-consistency-and-financial-integrity.md), [ADR-0004](../../../../adr/0004-postgresql-rls-and-drizzle.md), [ADR-0009](../../../../adr/0009-hosting-akamai-lke-mumbai.md)
