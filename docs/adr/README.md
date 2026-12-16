# Architecture decision records

Decisions are binding. `CLAUDE.md` summarises them; where they differ, the ADR wins. Process and
template are in ADR-0000. Unresolved items live in `../OPEN_QUESTIONS.md`.

| ADR | Title | Status | Date |
|---|---|---|---|
| [0000](0000-record-architecture-decisions.md) | Record architecture decisions | Accepted | 2026-11-21 |
| [0001](0001-modular-monolith-with-clean-architecture.md) | Modular monolith with Clean Architecture per bounded context | Accepted | 2026-11-21 |
| [0002](0002-bounded-contexts-and-schema-per-context.md) | Bounded contexts and one PostgreSQL schema per context | Accepted | 2026-11-21 |
| [0003](0003-typescript-monorepo-stack.md) | TypeScript monorepo stack | Accepted | 2026-11-21 |
| [0004](0004-postgresql-rls-and-drizzle.md) | PostgreSQL 16 with row-level security, Drizzle and hand-written migrations | Accepted | 2026-11-21 |
| [0005](0005-inter-context-communication.md) | Inter-context and client communication | Accepted (addendum A) | 2026-11-21 |
| [0006](0006-transactional-outbox-and-bullmq.md) | Transactional outbox, BullMQ and the paid-booking saga | Accepted | 2026-11-21 |
| [0007](0007-data-consistency-and-financial-integrity.md) | Data consistency and financial integrity | Accepted | 2026-11-21 |
| [0008](0008-sequential-numbers-vs-public-identifiers.md) | Sequential document numbers are never identifiers | Accepted (addenda A, B and C) | 2026-11-21 |
| [0009](0009-hosting-akamai-lke-mumbai.md) | Hosting on Akamai Cloud (Linode) Mumbai with LKE | Accepted (conditional on staging gate; addendum A) | 2026-11-21 |
| [0010](0010-observability-and-security-baseline.md) | Observability and security baseline | Accepted | 2026-11-21 |
| [0011](0011-payment-and-invoice-state-machine-rulings.md) | Payment and invoice state machine rulings | Accepted (addenda A to D) | 2026-11-21 |
| [0012](0012-platform-scope-and-access-policy.md) | Platform scope in RLS and the access policy | Accepted (addenda A and B) | 2026-11-22 |
| [0013](0013-authentication-sessions-and-tokens.md) | Authentication, sessions and tokens | Accepted | 2026-11-22 |
| [0014](0014-audit-log-with-crypto-shredding.md) | Audit log with crypto-shredding of personal data | Accepted | 2026-11-22 |
| [0015](0015-receivables-ledger-credit-and-posting-gate.md) | Receivables ledger, advance credit and posting gate | Accepted (addenda A to E) | 2026-11-22 |
| [0016](0016-payment-webhook-ingestion-and-tenant-resolution.md) | Payment webhook ingestion and tenant resolution | Accepted (OQ-141 to OQ-148) | 2026-11-27 |
| [0017](0017-receipt-documents-template-and-verification.md) | Receipt documents, the document template and public verification | Accepted | 2026-11-28 |
| [0018](0018-communications-pipeline.md) | The communications pipeline, providers and messaging webhooks | Accepted (corrected in the slice 0 fix pass, OQ-341 to OQ-343) | 2026-12-10 |

## Reading order for a new session

1. 0001, 0002: structure and ownership.
2. 0004, 0007, 0008: tenancy, money and identifier rules.
3. 0005, 0006: how contexts talk.
4. 0011: state machines that differ from the BRD.
5. 0003, 0009, 0010: stack, hosting, baseline.

## Adding an ADR

- Next free number, file `NNNN-kebab-case-title.md`, template from ADR-0000.
- Add a row to the table above in the same change.
- To change a decision, write a new ADR and set the old one to "Superseded by ADR-NNNN".
