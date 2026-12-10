# ADR-0005: Inter-context and client communication

- Status: Accepted (addendum A)
- Date: 2026-11-21

## Context

Contexts in a modular monolith can call each other for free, which is how a monolith becomes a
tangle and how a later extraction becomes a rewrite. We need few, explicit communication styles,
each with clear consistency semantics.

## Decision

Between contexts, exactly two mechanisms:

1. **Synchronous, in-process, through the published interface.** Each context exports
   `packages/application/<ctx>/src/public.ts`: interfaces and plain DTOs, nothing else. Callers
   depend on that file only.
   - Published queries are read-only. Results may be stale; callers must not assume transactional
     consistency with their own writes. Queries accept id lists to avoid N+1.
   - Published commands run in the callee's own transaction, are idempotent, and may fail
     independently; the caller must have a defined outcome for failure.
   - A database transaction never writes to two contexts' schemas (audit and the context's own
     outbox/inbox/idempotency tables excepted).
2. **Asynchronous, through outbox events** (ADR-0006), for every reaction of the form "when X
   happens in A, B does Y". Events carry facts, in past tense, with versioned schemas in
   `packages/contracts/events`.

Selection rule: use a query when the caller needs an answer to decide now (defaulter block via
Receivables `AccountStanding`, BR-BKG-06; invoice-run snapshots of unit area, structure ancestry,
primary occupant, parking allotments). Use an event for everything else. Never call Communications
synchronously. Never make a synchronous call chain longer than one hop.

Schema versioning:

- Published DTOs and event payloads change additively only. A breaking change introduces a new
  version (`.v2`) published alongside the old one for at least one release.
- Consumers ignore unknown fields. Producers never repurpose a field.

For clients:

- REST under `/api/v1` is the only client protocol in MVP, used by web, the generated client and
  later mobile and desktop (API-01).
- A GraphQL read layer arrives in R1 (API-09) over the same application services. Commands
  (payments, invoicing, bookings) stay REST with idempotency keys.
- gRPC is introduced only if a context is extracted into its own service; the published interface
  becomes the service contract.

## Consequences

- Positive: coupling is visible in one file per context and in the event catalogue; dependency
  tooling can enforce it; extraction replaces an in-process adapter with a remote one.
- Negative: no joins across contexts; some flows become eventually consistent and need explicit
  user-facing states (for example a booking that stays `held` until the payment event arrives).
- Negative: snapshotting (invoice run) duplicates data deliberately; this is required anyway by
  BR-BIL-03.
- Risk: published queries used inside tight loops; mitigated by batch-shaped interfaces and review.

## Alternatives considered

- Shared database access between contexts: rejected; defeats schema ownership.
- Events only, no synchronous queries: rejected; defaulter block and run preview need an immediate
  answer and would otherwise require replicated read models in every consumer.
- In-process event emitter without outbox: rejected; loses events on crash (dual write).
- Internal HTTP between modules: rejected; cost without benefit inside one process.

## Related requirements

Section 10 architecture principles; section 11 "GraphQL readiness"; API-01, API-04, API-08, API-09;
BR-BKG-06, BR-BIL-03, NFR-02, NFR-03.

## Addendum A (2026-12-10, owner ruling OQ-343)

Recorded as an addendum at the owner's request; the decision above is unchanged except for this one exception to "Never call
Communications synchronously".

**A1. One synchronous command into Communications: `SecretMessageCommand`.** OTPs and invitation links carry a secret that must
never be written to an outbox, a job, a table or a log, so they cannot travel as an outbox event. Identity may call exactly one
synchronous command of Communications, `SecretMessageCommand` (published in `packages/application/communications/src/public.ts`,
design in ADR-0018). No other synchronous command into Communications is allowed; every notice still goes through the
producer's outbox.

- **One hop.** Communications never calls back into identity while serving the command.
- **After commit.** The caller calls it after its own transaction commits, never inside it; a failure leaves the caller's state
  as committed, and the caller may retry or resend.
- **Destination as a keyed HMAC.** The destination address or number is stored only as a keyed HMAC (for idempotency) and a
  masked form for the delivery log, never in clear; the secret itself is never stored.
- **Unique per issuance.** `sourceId` names one issuance of the OTP or invitation link; a resend is a new issuance with a new id.
  The command is idempotent on (`sourceId`, destination HMAC, channel).
- **Tenantless OTP.** A request without a tenant (a sign-in OTP before a tenant is chosen) leaves no message row; it is counted in
  metrics only.
