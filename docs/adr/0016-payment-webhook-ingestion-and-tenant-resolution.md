# ADR-0016: Payment webhook ingestion and tenant resolution

- Status: Accepted (owner rulings OQ-141 to OQ-148, 2026-11-27; reworked in the I5 slice 4 fix pass)
- Date: 2026-11-27
- Origin: I5 slice 4 brief (webhook, server verification, idempotency); OQ-107, OQ-115; the slice 4 review (architect M1 to M5,
  m1 to m14; contract-tester D1 to D5) and the owner rulings OQ-141 to OQ-148

## Context

Razorpay calls our webhook without any of our tokens. Every receivables row lives behind tenant and property RLS (ADR-0004), and
ps_system is narrowed to the outbox and the scheduler's tenant directory (H-1). The handler must verify the signature with the
credential that owned the order (ADR-0010, OQ-115), answer fast, never lose captured money, apply each payment once (BR-PAY-02),
keep no card, bank or contact data (BR-PAY-09), and tolerate one merchant account serving several properties (OQ-146). The first
version found the tenant by scanning every tenant, applied inline only, failed the whole order on one failed attempt and refused
several real captures; the owner overruled those points (OQ-141 to OQ-144).

## Decision

Route and body (OQ-143)

- The route is `POST /api/v1/webhooks/payments/razorpay/{tenantId}/{credentialId}`; the credential view publishes it
  (`razorpayWebhookPath(tenantId, credentialId)`). The body is read raw (a parser for this route only, 256 KB) so the signature
  covers the exact bytes. Headers `X-Razorpay-Signature` and `X-Razorpay-Event-Id` are documented. The route is exempt from the
  client-version check (no 426) and documents no 409.

Resolution: one lookup under the named tenant

- The credential is read once in a transaction whose RLS context names the path's tenant (property unset), whatever the
  credential's status (a replaced credential keeps verifying its own orders, OQ-115) and whatever the tenant's status. No
  ps_system read and no tenant scan; the API holds no ps_system pool for the webhook.
- An id that is not a UUID, an unknown tenant or an unknown credential is 404, counted (`receivables_webhook_unknown_credential`)
  and limited per source address (60 a minute, then 429).

Verification and storage

- The signature is HMAC-SHA256 (hex) of the raw body under the credential's webhook secret, compared in constant time; the
  secret is opened from its envelope inside the adapter call only.
- A bad or missing signature is 400 `WEBHOOK_SIGNATURE_INVALID`, writes no row (m4), is counted
  (`receivables_webhook_verification_failed`) and alerted (`receivables_webhook_signature_invalid`), and is limited per source.
  Only a correctly signed delivery counts against the credential's limit (600 a minute), so forged traffic cannot exhaust it.
- A verified delivery is stored as a projection (OQ-144): the event type, account and creation time; the payment's and order's
  ids, amounts, currencies and statuses; the method, error code and reason, fee and tax, the captured flag and our own order
  reference (the payment id and property we wrote in the order notes, UUIDs only). Never a contact, email, VPA, card, bank
  account, name or free text. The payload hash covers the whole body.
- It is stored once per credential and event id and once per credential and payload hash (m3); a signed delivery without an
  event id is kept under `sha256-` and the first 57 hex of its payload hash.
- Transaction 1 stores the projection and the outbox event `receivables.gateway-event.received.v1` (event row id and credential
  id; kebab case as every event type) together. Once it commits the answer is 200.

Application: inline fast path, worker backstop

- After the commit the API applies the event inline, best effort: any failure is counted
  (`receivables_gateway_event_apply_failed`) and answered 200 `stored`. The worker's consumer of
  `receivables.gateway-event.received.v1` is the backstop: the same application, retried with backoff and dead-lettered with an
  alert (ADR-0006). The sweep alerts signed events left unprocessed for 15 minutes (`receivables_gateway_event_unprocessed`,
  NFR-13).
- Each application locks the event row FOR UPDATE and re-reads its processed time (m12), resolves the property timezone before
  its transaction (m5), and writes the outcome, the review flag and the inbox row `(receivables.gateway-webhook, event row id)`
  with its effect.
- Capture (`payment.captured`, `order.paid`): a gateway payment already recorded on any payment of the credential is a
  duplicate. The order is found by credential and order id (m11). An order whose notes are not ours, or ours through another
  credential, is `ignored` (OQ-146); our notes with no payment are `unknown_order` (review). The capture posts under the
  collecting entity and receipt series the order was opened with, whatever entity is in force and whatever the tenant's status
  (OQ-142), from `initiated` or from `failed` (ADR-0011 addendum C), through the ADR-0015 lock order. A capture of another amount
  or a second capture is posted as its own online payment straight to advance credit (`amount_mismatch`, `second_capture`,
  review). Money in another currency is flagged `currency_mismatch` and not posted (the ledger is INR paise).
- `payment.failed` is one attempt (OQ-141): recorded `attempt_failed` and counted for the failure rate; the order stays open.
- Transient refusals (a lock wait, a version race, a unique collision, an entity change pending) roll back and leave the event
  unprocessed for a retry; only a deterministic refusal is `refused` (review).
- Server verification (`POST .../payments/{id}/verify` and `/me/payments/{id}/verify`) fetches the payment from the gateway and,
  when it is captured, runs the same application and flagging for any state of the payment.

Orders that are never paid (OQ-141)

- A stored setting `online_order_validity_minutes` (default 1440, 15 to 10,080) per property. A worker sweep per tenant asks the
  gateway (the order and its payments, outside any transaction) about each `initiated` order past its window: a capture not yet
  posted is applied as above; an authorized payment waits; otherwise the order moves to `failed` with `payment.failed.v1`. A
  failed order no longer blocks an entity change; a later capture still posts.

Adapter selection (m14)

- `PAYMENT_GATEWAY` is `fake` or `razorpay`. Unset means the fake in development and test and `razorpay` elsewhere; `fake` refuses
  to start outside development and test (API and worker).

## Consequences

- Positive: no cross-tenant read on the unauthenticated path; forged traffic cannot consume the genuine limit; every verified
  delivery is stored before the answer and applied by one of two paths; captured money always reaches the ledger or a review
  queue; no payer data is stored.
- Negative: the worker opens gateway secrets (sweep) and posts captures (backstop), so it holds the receivables key; currency
  mismatches need an operator; the validity window is not yet editable through the settings API (recorded for the coordinator).

## Related requirements

PAY-01, PAY-03, PAY-08, BR-PAY-01, BR-PAY-02, BR-PAY-03, BR-PAY-09, NFR-07, NFR-08, NFR-13, E2E-03; OQ-107, OQ-115, OQ-141 to
OQ-148; ADR-0004, 0006, 0007, 0010, 0011, 0015.
