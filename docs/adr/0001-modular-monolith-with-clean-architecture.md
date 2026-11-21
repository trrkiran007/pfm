# ADR-0001: Modular monolith with Clean Architecture per bounded context

- Status: Accepted
- Date: 2026-11-21

## Context

MVP targets 200 properties, 100,000 units and 5,000 concurrent users (section 9) on a budget of
about USD 300/month for the first ten properties (NFR-20), built by a small team. The BRD's
architecture principles call for a modular monolith with strict module boundaries. The hardest
requirements are consistency requirements (gapless numbering, ledger equality, no double booking),
which are cheap inside one database transaction and expensive across services.

## Decision

- One codebase, three deployables: `apps/api` (NestJS REST), `apps/worker` (BullMQ jobs, outbox
  relay, scheduler, PDF rendering), `apps/web` (Next.js PWA). `apps/mobile` (R1) and `apps/desktop`
  (R2) are additional clients, not additional backends.
- The backend is a modular monolith of eight bounded contexts plus a shared audit module (ADR-0002).
- Each context follows Clean Architecture with four layers:
  domain → application → infrastructure → presentation.
  - Domain: pure TypeScript, zero framework, database or I/O dependencies; deterministic (time, ids
    and randomness are injected).
  - Application: use cases, ports, authorisation, the context's published interface.
  - Infrastructure: Drizzle repositories, provider adapters, outbox/inbox persistence.
  - Presentation: NestJS controllers in `apps/api`, job processors in `apps/worker`.
- Dependencies point inward only. Ports are bound to adapters only in each app's composition root.
- Zod is excluded from domain and application; it belongs to contracts, presentation and
  infrastructure parsing.
- Boundaries are enforced in CI by dependency-cruiser (package and path rules) and ESLint boundary
  rules. A boundary violation fails the build; exceptions require an ADR.
- Layers are separate workspace packages (`packages/domain/<ctx>`, `packages/application/<ctx>`,
  `packages/infrastructure/<ctx>`) so that both `apps/api` and `apps/worker` consume the same use
  cases without importing each other.

## Consequences

- Positive: single-transaction integrity where the BRD demands it; one deployment pipeline; low
  cost; domain logic testable without containers; a context can be extracted later because its
  coupling is already limited to a published interface and events.
- Negative: boundary discipline depends on tooling, so the CI rules are load-bearing and must exist
  from I0. More packages and mapping code than a layered NestJS app. All contexts share one release
  cadence and one database failure domain.
- Risk: a "distributed monolith in one process" if contexts call each other chattily. Mitigated by
  the rules in ADR-0005.

## Alternatives considered

- Microservices from day one: rejected; distributed transactions for receivables and bookings,
  higher cost and operational load, no team-size pressure.
- Conventional NestJS layered monolith (modules sharing one ORM model): rejected; boundaries erode
  and the cross-table access makes later extraction and RLS reasoning hard.
- Serverless functions: rejected; headless Chromium, long invoice runs and connection pooling fit
  poorly.

## Related requirements

Section 10 architecture principles; NFR-03, NFR-17, NFR-18, NFR-20; API-01, API-04; BRD working
rule 3; section 11 "GraphQL readiness".
