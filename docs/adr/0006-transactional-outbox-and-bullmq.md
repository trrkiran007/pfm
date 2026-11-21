# ADR-0006: Transactional outbox, BullMQ and the paid-booking saga

- Status: Accepted
- Date: 2026-11-21

## Context

Notifications, receipts, booking confirmation after payment and report read models are driven by
events (section 10). A state change and its event must not be separable by a crash. Redis is
self-run on Akamai (no managed Redis), so it cannot be the system of record.

## Decision

Outbox

- Each context schema has an `outbox_event` table. The event row is inserted in the same
  transaction as the state change. Envelope: `id` (UUID v7), `type`
  (`<context>.<aggregate>.<event>.v<n>`), `occurredAt`, `tenantId`, `propertyId`, `aggregateId`,
  `payload`, `traceparent`.
- The relay in `apps/worker` claims unpublished rows with `FOR UPDATE SKIP LOCKED`, enqueues to
  BullMQ with `jobId = event id`, then marks them published. PostgreSQL is the source of truth; if
  Redis is lost, unpublished and recently published events are re-relayed.
- No Kafka or NATS in MVP.

Consumers

- Delivery is at-least-once and unordered. Each consuming context has an `inbox_event` table keyed
  by `(consumer, event_id)`; the inbox insert and the consumer's effect commit together.
- Handlers must be correct under duplicates and reordering, and must re-check current state rather
  than trust the event (for example reminders check at send time, BR-COM-03).
- Every job carries `tenantId`/`propertyId`; the processor sets RLS context before any query.

Retry and dead letters

- Default: 5 attempts with exponential backoff and jitter. Notification sends: 3 retries then
  `failed` in the delivery log (BR-COM-04).
- Exhausted jobs are recorded as dead letters with the last error and raise an alert. Replay is an
  explicit, audited operator action. Outbox lag and dead-letter count are alerting metrics.

Other queue uses: invoice runs (resumable in batches), PDF rendering, imports/exports, scheduled
reminders, hold-expiry sweep, reconciliation.

Paid-booking saga (choreographed, no orchestrator)

1. Bookings creates a `held` booking (exclusion constraint or capacity check) with
   `hold_expires_at`, in one transaction.
2. Receivables creates a gateway order for the booking's payable through its published command,
   using the gateway credential of the collecting entity effective now (BR-RWA-03). If this fails,
   the hold simply expires.
3. The gateway webhook arrives at `/webhooks/payments/razorpay/{credentialId}`, is verified with
   that credential and processed idempotently on gateway payment id (BR-PAY-01, BR-PAY-02).
   Receivables records the payment, ledger entries and receipt in one transaction and emits
   `PaymentSucceeded`. Money is always safely recorded before Bookings is involved.
4. Bookings consumes `PaymentSucceeded`: if the hold is live, or expired but the slot is still
   free, the booking is confirmed and `BookingConfirmed` is emitted. Otherwise it emits
   `BookingPaymentUnplaced`.
5. Receivables consumes the outcome: on confirmation it settles the booking charge from the
   payment; on `BookingPaymentUnplaced` the amount remains advance credit (BR-BKG-03).
   Communications notifies the consumer in both cases.

Compensations are forward-only: there is no step that deletes money records.

## Consequences

- Positive: no lost events; Redis is disposable; consumers can be added without touching producers;
  the saga cannot lose a payment.
- Negative: eventual consistency between payment and booking confirmation (normally sub-second);
  the client polls or is notified. Receipt generation within 60 s (RCT-01) depends on relay and
  worker health, so outbox lag is an SLO.
- Negative: no ordering guarantee; aggregates needing order carry a sequence or re-read state.
- Negative: outbox and inbox tables need pruning jobs.

## Alternatives considered

- Publish to Redis directly after commit: rejected; dual write.
- Kafka/NATS: rejected for MVP; cost and operations with no need at this volume.
- LISTEN/NOTIFY or logical-replication CDC: rejected; managed-service constraints and PgBouncer
  transaction mode.
- Orchestrated saga with a coordinator: rejected; one cross-context flow does not justify it.
- Holds in Redis: rejected; the database constraint must see holds (BR-BKG-01).

## Related requirements

Section 10 (transactional outbox); BKG-04, BR-BKG-01, BR-BKG-03, BR-PAY-01, BR-PAY-02, BR-PAY-03,
BR-RWA-03, BR-COM-02, BR-COM-03, BR-COM-04, RCT-01, NFR-02, NFR-13.
