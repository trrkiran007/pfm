# ADR-0018: The communications pipeline, providers and messaging webhooks

- Status: Accepted (I7 plan approved by the owner 2026-12-10; owner rulings OQ-315 to OQ-338; corrected in the slice 0 fix pass
  by owner rulings OQ-341 to OQ-343 and the slice 0 architect review)
- Date: 2026-12-10
- Origin: I7 plan (`docs/iterations/I7.md`, Design, slice 0) and its slice 0 review (architect M4 to M6, m9 to m13; contract-tester);
  OQ-12, OQ-36, OQ-51, OQ-59 (architect m3 of I3), OQ-91, OQ-108, OQ-144, OQ-261, OQ-317, OQ-318, OQ-325, OQ-331, OQ-333,
  OQ-335, OQ-341, OQ-342, OQ-343; ADR-0005 (addendum A), ADR-0006, ADR-0008, ADR-0010, ADR-0014, ADR-0016, ADR-0017

## Context

Since I1 the contexts notify people through a thin notification port bound to a fake adapter (OQ-12). The I3 to I6 notifiers
call it inside their inbox transaction (OQ-59 m3), so a real provider call would run with a database transaction open and a
rollback could not take back a message already sent. I7 brings the Communications context proper (COM-01 to COM-09, COM-15):
templates, channel policy (BR-COM-01), idempotent delivery (BR-COM-02), reminders checked at send time (BR-COM-03), retries
(BR-COM-04), quiet hours and opt-out (BR-COM-05), metering (BR-COM-06), real email and WhatsApp providers and a delivery log fed
by provider callbacks. ADR-0005 forbids synchronous calls into Communications for notices; ADR-0006 requires every cross-context
side effect to leave through the outbox. Contact details belong to residency and identity, and no name, address, number, OTP or
token may be stored in `communications` or logged (CLAUDE.md sections 10 and 11).

## Decision

Request: a per-context transaction writer, never a provider call (OQ-342)

- A producing context keeps its own rules about who is told. Its notifier requests a notice through its own unit of work:
  `tx.notifications.request({ templateKey, sourceKey, recipient, channel, unitId, data })`, inside the same transaction as its
  inbox row or state change. The writer is backed by that context's own `outbox.append` and writes one
  `<context>.notification.requested.v1` event (`bookings.notification.requested.v1`, `receivables.notification.requested.v1`,
  `identity.notification.requested.v1`). Nothing leaves the process inside a database transaction (closes OQ-59 m3).
- The I3 to I6 notifiers move to this writer in slice 3 and stop using the kernel notification port; the port is then retired
  from the notifiers (it stays only for the fakes of the tests that still assert deliveries until slice 3 rebinds them). Their
  code changes in slice 3; slice 0 adds the contracts and widens the port additively (the `whatsapp` channel, a staff audience)
  only so that the shapes agree.
- The payload has one shared schema in `packages/contracts/events`:
  - the template key (lower-case dotted segments, at most 100 characters);
  - the BR-COM-02 source key: the causing event id, or that id with a suffix where a notifier sends more than one notice for
    one event (`<eventId>:billing-contact`, `<eventId>:opener`, `<eventId>:<channel>`); in Communications it is stored in
    `message.source_event_id`, a `text` column, never a `uuid`;
  - the recipient: a `member`, a `user`, or a `staff` audience named by a permission in the envelope's property (OQ-332; the
    envelope must then carry a property);
  - the channel (below), an optional `unitId` (PRP-07) and the template data.
- Template data is an allowlist by key suffix (OQ-341): `*Id` a UUID, `*Minor` a canonical digit string of paise, `*At` an ISO
  datetime, `*Date` a `YYYY-MM-DD` date, `*Hours`, `*Count` and `*Version` non-negative integers, any other key a lower-case code;
  `null` is an absent fact. There is no key denylist: a name, contact point, document number, OTP or free text cannot take any
  of these shapes. Producers parse strictly.
- Channel (architect M4): a non-null `channel` restricts the request to that one channel, and the BR-COM-01 policy still applies
  to it; `null` means every channel the policy allows. In slice 3 the producers stop filtering channels by the plan themselves
  (the receivables notifier does today); the policy in Communications is the only place that decides.
- Versioning (architect m10): the intake consumer parses leniently (OQ-128): unknown keys are ignored. A recipient kind or
  channel it does not know is not a dead letter: intake records the notification with the skip reason
  `unsupported_recipient` or `unsupported_channel` and moves on. A new recipient kind or channel is therefore a new `v<n>` of the
  request type, published alongside the old one for one release.

Intake: policy and BR-COM-02 in Communications

- A worker consumer `communications.intake` takes each request event, records its inbox row and its effect in one transaction,
  resolves the notification type of the template key, and runs the pure BR-COM-01 policy per channel in this order: channel
  enabled for the property, channel in the tenant's plan, type offered by the property's template (COM-08), recipient opted in
  (COM-06; WhatsApp also needs a recorded consent, OQ-330), contact present, then quiet hours (COM-09, behind `com.quiet_hours`,
  OQ-325). The first failing check is stored as the skip reason.
- A staff audience is checked against the shared-kernel permission list first; an unknown permission is the skip reason
  `unknown_permission` (architect m11). A known one is expanded to the users holding it in the property through identity's
  published query; each user is then a recipient of its own.
- It writes one `notification` row (the decision per channel, skips included), one `message` row per allowed external channel
  in `queued`, an in-app item when in-app is allowed, and `communications.message.queued.v1` per external message. A quiet-hours
  hold sets `not_before`.
- BR-COM-02 is a database guarantee: `message` is unique on `(tenant_id, source_event_id, recipient_key, channel)`. The
  recipient key always names one person (`member:<id>` or `user:<id>`); a staff audience key (`staff:<permission>`) is never a
  BR-COM-02 key (the domain types make that a compile error, architect m12). A redelivered or reordered request inserts nothing
  new.

Dispatch: a lease, and no transaction open around a provider call (architect M5)

- Transaction 1 claims the message `FOR UPDATE SKIP LOCKED`, re-checks the send-time conditions (preference, BR-COM-03 for dues
  reminders through Receivables' published query, property not archived), records the attempt and writes an in-flight lease
  `claimed_until` (now plus the provider timeout and a margin), then commits.
- The provider call then runs with no transaction open, using our message id as the provider's client reference.
- Transaction 2 records `sent` with the provider message id, or the attempt's failure, and clears the lease.
- Claims, retries and the stranded-message sweep skip every message whose lease has not expired, so a slow provider call is
  never sent twice by a second dispatcher. Only a lease that expired (the dispatcher crashed or hung) makes the message
  claimable again.
- A crash between the provider's acceptance and transaction 2 can therefore send once more after the lease expires. Delivery
  is at least once per message, and the client reference makes such a duplicate visible in the delivery log. This is accepted.
- Retries (BR-COM-04, OQ-335): transient failures (timeouts, 5xx, rate limits) back off exponentially with jitter, 3 retries (4
  attempts in all); a permanent rejection (invalid address, unapproved template, recipient blocked) fails at once with its
  reason code. A message that ends `failed` is a handled outcome: it is shown in the log and counted for the notification
  failure-rate alert (NFR-13). A job that throws unexpectedly goes to `platform.dead_letter` with the existing alert.
- Message states follow CLAUDE.md section 12: `queued` → `sent` → `delivered` | `failed`; `delivered` → `read`; `queued` →
  `failed` | `cancelled`. Every transition writes an append-only `message_event` row.

Providers (OQ-317, OQ-318, OQ-333)

- One provider-agnostic port per channel kind; callers never name a provider (COM-01). `EmailChannel` has two adapters, Amazon
  SES in the India region and SMTP, selected by configuration. `WhatsAppChannel` has one adapter, Touchbaze Engage (COM-15); no
  Meta or other BSP adapter in MVP. In-app is internal to Communications.
- Every port has a fake adapter used in every automated test and in local development. As for the payment gateway (ADR-0016),
  a fake refuses to start outside development and test.
- Sender identities and credentials are platform-level in MVP (one email domain, one WhatsApp number, one webhook secret per
  provider), read from the vault, never stored in a tenant table and never returned by any API. A sender per tenant is R3.
- Adapters live in `packages/infrastructure/communications`. A per-provider concurrency limiter runs in the worker.

Webhooks (OQ-333, ADR-0016 pattern; architect M6)

- Provider status callbacks arrive at `POST /api/v1/webhooks/messaging/{provider}` (`touchbaze`, `ses`). The body is read raw
  and the signature is verified first: the Touchbaze shared-secret HMAC as the provider documents it, compared in constant time;
  SES through SNS with the signing-certificate host pinned to the region's SNS domain. A bad or missing signature answers 401,
  writes no row, is counted and alerted, and is rate limited per source.
- A verified callback is stored as a projection (OQ-144 pattern): our message id where the provider echoes it, the provider
  message id, status, error code, timestamp and a hash of the body. Never an address, number or message text. The answer is 2xx
  once it is stored; processing is asynchronous.
- Matching: the callback is resolved by our message id, sent as the provider's client reference and echoed back wherever the
  provider returns it. Where it does not, it is resolved by the provider message id that transaction 2 recorded. A callback that
  arrives before transaction 2 has recorded that id (the provider can answer faster than we commit) is kept as unmatched for a
  grace period (default 15 minutes); transaction 2 re-matches the unmatched callbacks of its provider message id when it records
  it. Only a callback still unmatched after the grace period is alerted.
- Tenant resolution: a `SECURITY DEFINER` function looks our message id (or the provider message id) up and returns only the
  tenant and property; processing then runs as `ps_app` under that tenant's RLS. No tenant scan and no `ps_system` read of
  message rows.
- Status moves only forward by rank: `queued` < `sent` < `delivered` < `read`, and `failed` is reachable only from `queued` or
  `sent`. A callback whose status is not above the current rank changes nothing (late or repeated). A callback that skips a
  step is not applied as an illegal transition: a `delivered` that arrives while the message is still `queued` (before
  transaction 2 recorded `sent`) is kept and applied right after `sent` is recorded, as `sent` → `delivered`, never as
  `queued` → `delivered`. SMTP reports `sent` only.

Secrets: `SecretMessageCommand` (OQ-331, OQ-343, ADR-0005 addendum A)

- OTPs and invitation links are not notifications: they carry a secret. Identity calls Communications' published command
  `SecretMessageCommand.send({ tenantId, propertyId, sourceId, purpose, channel, to, secret, expiresAt })`. It is the only
  synchronous command into Communications (ADR-0005 addendum A).
- The caller calls it after its own transaction commits, never inside it. It is one hop: Communications never calls back into
  identity while serving it. It runs in Communications' own transaction, may fail on its own (identity keeps its challenge or
  invitation and may retry or resend), and is idempotent on (`sourceId`, destination HMAC, channel).
- `sourceId` is unique per issuance: a resend is a new issuance with a new id, so it is a new message.
- The destination is stored only as a keyed HMAC (the idempotency key) and a masked form for the delivery log; never in clear.
- The secret is passed to the provider adapter in memory only. It is never written to any table, outbox payload, job payload,
  log, trace, metric or Sentry event.
- A tenantless request (a sign-in OTP before a tenant is chosen) leaves no message row at all: it is sent and counted in
  metrics only, and its outcome carries no message id.
- Email OTP and email invitations use it in I7; mobile OTP stays on the SMS fake until LG-03; invitations by WhatsApp wait for
  the consent ruling (Q-08).

Binding published interfaces without application-to-application dependencies (architect m9)

- Both directions use structural ports. The consuming application declares the port it needs in its own package (for example
  communications' `PlanChannelsQuery`, `StaffRecipientQuery`, `DuesReminderQuery`; identity's `SecretMessageSender`), shaped
  like the provider's published interface in `public.ts`. No application package depends on another application package.
- The composition roots (`apps/api/src/composition`, `apps/worker/src/composition`) are the only places that import both: they
  bind the provider's published implementation to the consumer's port, and the assignment itself is the compile-time proof
  that the two shapes agree. A change to a published interface that breaks a consumer fails the build there.

Storage and privacy

- The `communications` schema owns its tables. Its `outbox_event`, `inbox_event` and `idempotency_key` follow the context-tables
  template (ADR-0006) like every other context's; every business table of later slices carries the common columns of CLAUDE.md
  section 6. All tables have RLS enabled and forced with the tenant policy, plus a restrictive property policy on
  property-scoped tables (ADR-0004). `ps_app` has no DELETE on `notification`, `message`, `message_event` and
  `channel_consent`. Reporting gets no access until a published `rpt_*` view exists.
- Communications stores ids, template keys and versions, template data within the allowlist, and a masked destination per
  message. Contacts are fetched at send time through residency's and identity's published queries and never stored. In-app
  items are rendered on read from the stored template version and data.
- No link, merge field or storage key carries an invoice or receipt number (ADR-0008); a receipt notice links to
  `/me/receipts/{receiptId}` and the verification token stays the renderer's (ADR-0017, OQ-322).

## Consequences

- Positive: a rollback in a producer can no longer leave a message sent; every notice has one durable request and one
  idempotent decision; providers can be replaced behind a port; the webhook path never reads across tenants; secrets never
  reach storage; a slow provider call cannot be duplicated by a second dispatcher.
- Positive: the intake decision per channel, skips included, explains every message that was not sent.
- Negative: notices become eventually consistent (outbox relay plus intake plus dispatch); outbox lag and dispatch lag are
  alerting metrics (NFR-13). The worker's `OUTBOX_SCHEMAS` gains `communications` in slice 3.
- Negative: at-least-once delivery means a rare duplicate after a crash between acceptance and the second transaction; it is
  visible in the log through the provider client reference.
- Negative: the worker holds the platform provider credentials and the webhook secrets.

## Alternatives considered

- Producers call Communications synchronously (a published command per notice): rejected; ADR-0005 forbids synchronous calls for
  notices, and a provider call would still sit inside the producer's transaction.
- Keep the kernel notification port as the producers' interface and bind it to an outbox adapter: rejected (OQ-342); the port
  is not part of the unit of work, so nothing guarantees the request is written in the producer's transaction.
- Send from the intake transaction: rejected; a provider call with a transaction open is the OQ-59 m3 defect.
- One outbox event type per notice: rejected; the template key is data, one request schema per producing context is enough.
- A key denylist for template data: rejected (OQ-341); it misses names it does not list.
- A second WhatsApp provider or a Meta BSP adapter: rejected for MVP (OQ-318); the port keeps it possible.
- Find the webhook's tenant by scanning tenants as `ps_system`: rejected, as in ADR-0016.

## Related requirements

COM-01 to COM-09, COM-15, BR-COM-01 to BR-COM-06, IAM-01, IAM-03, IAM-04, RCT-05, BIL-06, PRP-07, NFR-08, NFR-10, NFR-13, NFR-15;
OQ-12, OQ-36, OQ-59, OQ-144, OQ-315 to OQ-338, OQ-341 to OQ-343; ADR-0004, 0005, 0006, 0008, 0010, 0014, 0016, 0017.

## Addendum A (2026-12-11, owner ruling R17 / OQ-362): metering

Metering (BR-COM-06, OQ-336) is decided in Communications' own transaction and never blocks a message.

- **Where it runs.** Slice 3 meters an external message as the last statement of the transaction that moves the message to
  `sent` (the provider accepted it), through `meterAcceptedSend(tx, send, limit, alertId)`. The `queued -> sent` transition happens
  once per message (CLAUDE.md section 12), so each accepted message is counted exactly once: a retried job that finds the message
  already `sent` neither transitions nor meters it again. No message id dedupe table is needed.
- **What is counted.** External channels only (email, WhatsApp; SMS and push when they exist), per tenant, Asia/Kolkata calendar
  month and channel. In-app is never counted.
- **The alert.** A send whose month total, read after its own increment, is at or above the plan's limit tries to insert the
  month's marker with `INSERT ... ON CONFLICT (tenant_id, usage_month) DO NOTHING`. That unique key is the only once-guard: no
  advisory lock (it was a per-tenant hot spot). Only the transaction whose insert happened writes
  `communications.usage.plan-limit-reached.v1` to the outbox, and the ops alert (`notification_plan_limit_reached`, NFR-13) is raised
  only after that transaction commits. "At or above" (not "crossed by this send") means a plan downgraded mid-month below the
  month's total alerts on the next send, once.
- **Concurrency.** Without a lock, two concurrent sends on different channels may both read a total below the limit; the alert
  then comes with the next send (the total stays at or above the limit). The marker records the total its send saw, which may be
  above the limit. The 20-send concurrency tests (plain and after a downgrade) prove one marker, one event and one ops alert.
- **Never blocks.** A transactional message is sent whatever the count; only announcements (slice 7) read the published
  `isAnnouncementQuotaExhausted` query and refuse at 100%.

## Addendum B (2026-12-12, owner rulings R24 and R25): providers, deadlines and deferral

- **Touchbaze in production (R24 / OQ-367).** The Touchbaze adapter is built and tested against a fake HTTP server only. It is
  not enabled in production (`MESSAGING_WHATSAPP_PROVIDER=touchbaze`) until two conditions hold: a contract test passes against
  the Touchbaze staging sandbox, and Touchbaze confirms that the `clientReference` we send is echoed on its delivery callbacks
  (the callback matcher depends on it). Until then production runs WhatsApp as `none` (fail closed).
- **Explicit providers (R25 m5).** Outside development and test the worker refuses to start unless `MESSAGING_EMAIL_PROVIDER`
  and `MESSAGING_WHATSAPP_PROVIDER` are each set; `none` is a valid choice (every send fails `not_configured`). Nothing defaults.
- **Limiter deadline (R25 M2).** Dispatch passes each provider call a deadline: the lease minus the provider timeout. A call still
  waiting for the in-process concurrency limiter at that instant leaves the queue and answers `transient('limiter_timeout')`
  without calling the provider, so a sweep that took the message over after the lease expired is the only one to send it.
- **A 2xx without an id (R25 M3).** A provider that accepts a send (2xx) but returns no usable message id has still accepted it:
  the message is recorded `sent` with a null provider id and the alert `provider_response_unparsed` is raised. It is never
  retried, because a retry would send the message twice.
- **Guarded status moves (R25 m4).** Every message status move is checked by the message state machine and written with
  `AND status = <from>`; a move that matches no row is reported as superseded and changes nothing.
- **Deferral on the backfill marker (R25 M4).** Intake reads only the tenant's preference-backfill marker (R15). When it is absent
  and the notice has member recipients, intake enqueues the tenant's backfill job (job id
  `communications.preferences-backfill#<tenantId>`: BullMQ refuses a custom id with a single colon) and throws a deferral. The
  worker moves the job to the delayed set (1 s, doubled per deferral, at most 60 s) without counting a failed attempt; a deferral
  never reaches a consumer's retry budget and is never dead-lettered. Staff-only notices need no marker.
- **Tenant-wide notices (R25 m6).** A notice with no property (`propertyId` null) comes from internal producers only (today the
  plan-limit notice to the tenant admins). Intake runs the property step against the platform default channel set (there is no
  property whose notification types or channels apply) and expands a staff audience to the holders of tenant-wide grants only.
  Its delivery-log rows carry a null property, so no property's log lists them; the in-app centre shows them to their recipients.

## Addendum C (2026-12-12, I7 slice 4, rulings R26 and R27; amended 2026-12-13 by rulings R28 to R30): provider status webhooks

- **Endpoint.** `POST /api/v1/webhooks/messaging/{provider}` (`ses`, `touchbaze`; any other value, or a provider not configured,
  is 404). The raw body is read, the signature is verified before anything is parsed or stored, and a bad signature is 401
  `MESSAGING_WEBHOOK_SIGNATURE_INVALID`, counted (`messaging_webhook_verification_failed`, provider and reason) and rate limited
  per source. The per-source limit is looked at (without counting) before anything else, so a source past it gets 429 before any
  certificate fetch (R28 M4). A verified delivery is rate limited per provider, stored, and acknowledged at once; processing is
  asynchronous. An unreadable verified delivery is 400 and counted (`messaging_callback_unreadable`, per provider, R29 m2).
- **SES through SNS.** Signature v2 (RSA-SHA256), and v1 (RSA-SHA1) only where `SES_SNS_ACCEPT_SIGNATURE_V1` allows it: unset, v1
  is accepted in development and test and refused elsewhere (R30 / OQ-377). The region must have an AWS region shape. The signing
  certificate is fetched only from `https://sns.<region>.amazonaws.com/` (no redirects, timeout, size cap), cached (bounded), a
  failed fetch remembered per URL for 5 minutes (R28 M4), and must be within its validity, not
  a CA, with CN `sns.amazonaws.com`, and chain to the configured trust anchors when anchors are set. The topic must be the
  configured topic, and a message older than the configured maximum age (default 1 hour) or more than 5 minutes in the future is
  refused. A subscription confirmation is confirmed through the same pinned host.
- **Touchbaze.** HMAC of the raw body with the configured secret, or with `TOUCHBAZE_WEBHOOK_SECRET_PREVIOUS` during a rotation,
  each compared in constant time (R29 m6, R30 / OQ-378). The header name and algorithm are settings until Touchbaze confirms its
  scheme (R24 conditions still hold); when it does, a signed timestamp or nonce with a replay window is required before launch
  (OQ-378). At most 100 events per delivery (more is unreadable, R29 m7). A batch item without a provider event id is keyed by the
  body hash and its index, so every item is stored (R28 M3). The failure code comes only from `errorCode`, kept as
  `touchbaze_<token>` when it is a short token (`[A-Za-z0-9_.-]{1,40}`, no run of 4 or more digits), else `touchbaze_failed`; the
  free-text `reason` is never read (R28 M2).
- **Configuration fails closed.** Outside development and test, a chosen provider without its webhook secret, region or topic
  stops the API at start; so do an unset or `fake` provider (`none` is a valid choice, R29 m5), a Touchbaze secret or previous
  secret under 32 bytes (R29 m6) and `NODE_TLS_REJECT_UNAUTHORIZED=0` (R30 / OQ-377). A region of the wrong shape stops it in every
  environment.
- **No PII stored.** A callback row keeps the provider, the event key (provider event id, else the body hash), the message id it
  matched, the normalised status, a provider error code and the provider instant. Addresses, bodies and raw payloads are not kept.
- **Tenant lookup.** The webhook has no tenant. A `SECURITY DEFINER` function owned by `ps_migrator` resolves the message from the
  echoed reference (our message id) or a unique provider message id through `communications.message_ref`, a lookup table kept by
  a trigger on `message` (on insert, and on update only when the provider id changes, R29 m9). The precedent is migration 0014's
  join-code lookup (R30 / OQ-382). `message_ref` has an owner policy only: `ps_app` reads no row of it with or without a tenant
  (covered by the isolation suite) and only executes the functions. `message` itself gains no new policy. The function answers the
  tenant, property and message id: the message id is needed to store the matched callback, so it is returned (R29 m1, the
  alternative of returning tenant and property only was not taken).
- **Unmatched callbacks** are stored with a null tenant, re-matched in dispatch transaction 2 when the provider id is recorded, and
  alerted once (`webhook_unmatched`) after the grace period by the platform job `communications.webhook-unmatched-check` every
  5 minutes. R28 M1: the webhook's lookup and unmatched record are one tenantless transaction under
  `pg_advisory_xact_lock(hashtext(provider || ':' || provider_message_id))`, and transaction 2 takes the same lock before its
  re-match, so whichever comes second sees what the first committed. The platform job first re-matches what slipped through
  (`rematch_candidates`: unmatched callbacks whose provider id now names exactly one message), each tenant in its own transaction
  with the `provider-callback.received.v1` event, and alerts only what is still unmatched.
- **Untracked sends (R28 M5).** A send without a message (a template test) carries the reference prefix `untracked-` (both
  channels) and, on SES, the tag `ps_kind=untracked`. Its callbacks are skipped and counted (`messaging_callback_untracked`), never
  stored and never alerted as unmatched.
- **Open and click (R30 / OQ-376).** SES Open and Click count as `read` only when `SES_OPEN_CLICK_TRACKING` is true; the launch
  default is off and those events are ignored.
- **Failed is terminal (R30 / OQ-379).** When dispatch moves a message `queued → failed`, callbacks waiting for it are closed as
  `unchanged` in the same transaction; if any of them reported sent, delivered or read, `message_failed_but_reported_delivered` is
  alerted (ids and channel only). A refused move is recorded `unchanged` (R29 m8). SES complaints are counted per tenant
  (`email_complaint`, R30 / OQ-375).
- **Platform functions and roles (R29 nit).** `alert_unmatched_callbacks`, `rematch_candidates` and `purge_provider_callbacks` are
  executable by `ps_system` only (the worker's cross-tenant role, which only enumerates and fans out), definer with a pinned
  `search_path`; `ps_app` keeps `callback_scope`, `record_unmatched_callback`, `match_unmatched_callbacks` and `ops_thresholds`.
- **Retention (R30 / OQ-381).** The daily platform job `communications.callback-purge` deletes unmatched callbacks 30 days after
  their alert and matched ones 90 days after processing (or matching, if never processed), through a definer function with owner
  policies for SELECT and DELETE only.
- **Alerting by rate (R29 m3).** A 401 is counted, never alerted per request. The alerts `messaging_webhook_verification_failed`,
  `messaging_callback_unreadable` and `email_complaint` are rate rules on those counters in the monitoring system; their thresholds
  are monitoring configuration, and there is no thresholds API in MVP (R30 / OQ-380). The backfill-wait alert is raised once per
  tenant per threshold window by each worker process (R29 m4); since the slice 5 fix pass, once across all workers (OQ-384, below).
- **Migrations on existing data (R29 M22).** Tests can migrate through a given migration, write data as it was then, and apply the
  rest (`runMigrations({ through })`, `startDbAt`); 0124's `message_ref` backfill is tested that way. Migration 0125 holds the
  fixes above; 0124 is not edited.
- **Stored operations thresholds.** The unmatched grace (default 15 minutes) and the backfill-wait alert (default 30 minutes, R26)
  are rows of the platform singleton `communications.ops_setting`, read through a definer function; they are not constants.
- **Processing.** The webhook writes `communications.provider-callback.received.v1` (ids only) in the transaction that stores a
  matched callback. The worker applies it under the event's tenant: inbox, then the message locked before the callback, forward
  only by the status rank, each callback applied once. A callback for a message still `queued` waits and is applied right after
  transaction 2 records `sent`; transaction 2 remains the only writer of `queued → sent`, and metering is unchanged.
- **Backfill recovery (R26).** A deferred intake asks the queue to replace a failed backfill job of the tenant (the failed job is
  removed, then the job is added again), so a dead-lettered backfill no longer blocks the tenant. When a deferred notice has waited
  past the stored threshold (measured from the event's `occurredAt`), `notification_backfill_wait` is alerted. Deferred notices
  are still never dead-lettered.
- **Batched member read (R27).** The WhatsApp consent check reads the members of all asked users in one residency query
  (`memberIdsForUsers`), with the same answer per user as `memberIdForUser`.
- **Amendment (2026-12-13, owner ruling R35; OQ-384, OQ-385, OQ-386).**
  - *Backfill-wait alert across workers (OQ-384).* Each worker still keeps its per-process window, and an alert is raised only by
    the worker that claims the shared window: one `communications.alert_window` row per (tenant, kind), inserted or moved forward
    only once the previous window has passed (migration 0130). A failed claim does not suppress the alert (it fails open).
  - *Thresholds (OQ-385).* Monitoring configuration, not an API: webhook verification failures above 20 per 5 minutes alert;
    unreadable (signed, not a status) callbacks above 10 per 5 minutes alert; provider complaints above 0.1% of the day's sends
    alert.
  - *Rate limiter (OQ-386).* Accepted as built: the webhook source and provider limits fail open when Redis is unavailable (the
    signature check still applies, and verification failures still count and alert).

## Addendum D (2026-12-13, I7 slice 5; OQ-91, OQ-261, OQ-296, OQ-322, OQ-331, OQ-332, OQ-343, OQ-370): the rest of the catalogue and SecretMessageCommand

- **Catalogue producers.** Each producer writes `<ctx>.notification.requested.v1` in its own unit of work. The receivables
  catalogue notifier handles payment failed (to the user who opened the payment), cheque bounced and payment reversed (to the
  bill-to member), the three invoice-run events (staff holding `invoice:create`), and two new additive events:
  `receivables.payment.confirmation-requested.v1` (staff holding `payment:update`) and
  `receivables.payment.reversal-requested.v1` (staff holding the reversal permissions). The bookings staff notifier handles
  pending approval (`booking:update`) and `bookings.booking.payment-reversed.v1`. Staff audiences are expanded at intake in the
  notice's property; a tenant-level notice (no property) reaches tenant-wide holders only. The worker registers both consumers
  when the composition sets `catalogueNotices` (production always does).
- **Receipt attachment (OQ-322).** An email of a receipt notice attaches `receipt.pdf`, read through Receivables'
  `ReceiptAttachmentQuery` by the UUID object key of the rendered version (or of the duplicate copy). While the current version is
  not rendered, dispatch records the transient `attachment_unavailable` and retries (superseded by OQ-394 in the amendment below:
  link-only on the last attempt).
  Attachment file names are plain names only. WhatsApp carries the link only. The link is `/me/receipts/{id}`; the verification
  token never appears in a notice.
- **Deposit released wording (OQ-296 / OQ-370).** The platform default says what was kept, what was credited and how much of the
  credit went against the booking invoice (`{{deposit.applied}}`). Migration 0127 rewrites the defaults as a new version where
  the body lacks the field; tenant overrides are untouched.
- **SecretMessageCommand (OQ-331, OQ-343).** Identity's email OTP and email invitations are sent through Communications'
  `SecretMessageService` after commit, in one hop, untracked (`untracked-<id>` reference; SES tag `ps_kind=untracked`). The row
  in `communications.secret_message` holds the source id (unique per issuance), the purpose, the channel, the destination as an
  HMAC-SHA-256 (hex), a masked destination, the template key and version, and the send status with a leased claim. The secret is
  never stored, logged, or put in an event or another row. A tenantless OTP leaves no row. The HMAC key is derived from the OTP
  pepper as `HMAC-SHA-256(pepper, "propsquare/communications/secret-destination/v1")` in both the API and the worker. Mobile OTP
  stays on the SMS sender; a mobile invitation is shared in person, never by WhatsApp (Q-08). The fake senders are no longer the
  production binding. In the worker, a failed invitation send throws so the job retries with the same invitation.
- **Lazy provider email in the API.** The API builds its provider email channel on first secret send, and only when
  `MESSAGING_EMAIL_PROVIDER` is `ses` or `smtp`; a configuration error falls back to the not-configured channel. Startup
  behaviour of the webhook configuration is unchanged (R29, OQ-333); whether the API should refuse to start instead is proposed
  as OQ-389.
- **Wording.** The stored failure code of a send through an unconfigured channel is `channel_not_configured` (the channel answers
  `not_configured`; the message and the secret_message row record `channel_not_configured`).

### Amendment D1 (2026-12-13, I7 slice 5 fix pass; owner rulings R32 to R35)

- **Busy claims (OQ-391, R32 M1).** Only a `sent` secret_message row answers `duplicate`. A row another attempt holds inside its
  lease (or a crashed attempt left) answers `SecretMessageFailed('in_progress')`: the caller keeps its issuance and retries after
  the lease; the worker's member invitation job is retried and the invitation is marked sent only after a send succeeds.
- **Email OTP after the response (R32 M2).** The API submits the email OTP send to a bounded in-process executor (8 concurrent,
  500 waiting) after the challenge commits; the response never waits on the provider, and a known and an unknown address do the
  same awaited work. A full queue or a failed send is counted, never surfaced.
- **One staff notice per person (OQ-392, R32 m1).** A staff recipient names one permission and up to four further ones
  (`alsoPermissions`, any of them), optionally the roles whose grants count (`roles`) and up to five excluded users
  (`exceptUserIds`). Intake resolves each permission through identity's published query (with the roles filter), takes the
  union, removes duplicates and the excluded users. The reversal request is one notice request with both decision permissions.
- **Confirmation audience (OQ-393, R35).** A payment awaiting confirmation is announced to the roles that may give the approval
  it needs (`APPROVER_ROLES`: back-dated to the property manager and tenant administrator, cash limit to the accountant, both to
  each), never to the user who recorded it.
- **Receipt attachment (OQ-394, R35; R32 m3).** The email attaches the PDF of the receipt version the notice names
  (`receiptVersion`). If the receipt has moved to a later version, or the file is not a PDF (`%PDF`, at most 5 MB), the email is
  sent link-only. While the named version is not rendered the send is retried; on the last attempt it is sent link-only. Each
  link-only send is counted (`receipt_attachment_link_only`, by reason).
- **Ad-hoc runs (R32 M3).** A run without a period is labelled `ad hoc, <issue date>` in its staff notices.
- **Texts (OQ-387, OQ-388).** The staff confirmation and approval texts name `{{account.label}}` (migration 0131). The plan-limit
  email, a tenant-level notice, signs off with `{{tenant.name}}`. The receipt notices gain `_v2` WhatsApp mappings carrying the
  receipt link as a URL button (the variable is the receipt id, never a number); they are loaded `pending` (migration 0132), and
  dispatch keeps using the `_v1` mapping the template names until an approved `_v<n+1>` of the same key and language exists.
- **Destination HMAC key (R32 m7).** Outside development and test the API and the worker require the dedicated
  `COMMUNICATIONS_DESTINATION_HMAC_KEY` (base64, at least 32 bytes) and its `COMMUNICATIONS_DESTINATION_HMAC_KEY_VERSION`.
  Development and test derive version 1 from the OTP pepper under the label `propsquare/communications/secret-destination/v1`
  (defined once, in infrastructure-communications). Each row stores `hmac_key_version` (migration 0129).
- **Retention and erasure (R32 m8).** secret_message rows are kept 90 days: a daily worker job deletes older rows through
  `communications.purge_secret_messages` on ps_system (ps_app still never deletes). Erasing a person (ADM-08) clears the
  destination HMAC and masked address of their rows in the tenant (`SecretMessageErasure`, found by the HMAC of the address) and
  stamps `erased_at`; the row stays without naming anyone.
- **Invitation link (R32 m9).** The link is `/invite#token=...`: the fragment is not sent to the web server. The invite page
  still accepts `?token=` and removes the query from the address.
- **Start-up (OQ-389).** Outside development and test, `MESSAGING_EMAIL_PROVIDER=none` refuses to start unless
  `MESSAGING_EMAIL_OTP_DISABLED=true`, and `ses` or `smtp` is built at start-up (a missing setting refuses to start). The lazy
  build stays for development and test only.
- **Tenant name (R32 nit).** Identity passes the tenant name it read; Communications reads tenancy only when none is given.
- **Mobile-only invitations (R34, M5; ADR-0005).** A member with an email is invited by email. Otherwise nothing is sent: the
  invitation is marked `awaiting_in_person` (never `sent`) and the create response says so with its version. Staff holding
  `staff:update` in its scope share it through `POST /tenant/invitations/{invitationId}/share` with that version: a fresh token
  is returned once, replaces the stored token hash (ps_app holds UPDATE of `identity.invitation_token.token_hash` only, migration
  0128) so the previous token stops working, the invitation becomes `shared_in_person`, and the share is audited
  (`identity.invitation.shared`, never the token). A stale version is 409 and issues nothing.


## Addendum E (2026-12-14, I7 slice 6; COM-03, BR-COM-02, BR-COM-03, OQ-323, OQ-337, OQ-400, OQ-403 to OQ-409): dues reminders

- **Schedule as data (CLAUDE.md 1.12).** `communications.notification_rule` (migration 0135) holds the BRD schedule as one platform
  default row (tenant and property NULL, id `01936f00-0135-7000-8001-000000000001`): offsets -3, 0, 3, 7 and 15 days, 10:00 in the
  property timezone, channels in_app, email and whatsapp, enabled. A property's own row overrides it. A tenant reads the default
  and its property's own row; it writes its own rows only (the default changes only by migration). The send time is on the
  scheduler's 5-minute grid, 00:00 to 23:55 (R40 / OQ-405): the domain, the request schema and a check constraint (migration
  0137) refuse any other minute, since no tick would reach it.
- **Endpoints (R42 / OQ-400, R43 / OQ-408).** The resource is `notification_rule` (read, update), held by the tenant admin, the
  property manager and the accountant (code only, as every role grant). `GET /properties/{propertyId}/notification-rules` answers
  the effective rule of each kind and `defaultId`, cursor-paged with `fields`. `GET` and `PUT .../notification-rules/{ruleId}`
  read and change one rule. A `PUT` on the default stores the property's own rule at version 1 (as a template override, OQ-348).
  Once the property has its own rule, a `PUT` on the default is 409 `NOTIFICATION_RULE_OVERRIDDEN` with `details: [{ ruleId }]`
  naming the override. `POST .../notification-rules/{ruleId}/reset` soft-deletes the own rule at its version (audited) and answers
  the default, which applies again; the default itself is 409 INVALID_STATE. No outbox event (nothing outside Communications
  reacts to a rule change) and no Idempotency-Key (not a money or booking write).
- **Scheduler (ADR-0006).** A tenant job every 5 minutes with no scheduler transaction: the parent enumerates active tenants on
  ps_system and fans out. The tenant child reads the tenant's properties through Tenancy's published `getProperties` on ps_app
  under that tenant (not on ps_system), and runs each property in its own RLS scope. Per property:
  - Skipped: an archived property; an invalid IANA timezone (OQ-409: counted `invalid_timezone`, the other properties still run);
    a property whose communications module is disabled (R43 / OQ-403: Tenancy's published gate, read with no transaction open;
    the due date is recorded `module_disabled` and counted once). Event-driven intake stays ungated by the module, as for every
    other notice: the gate decides only what the scheduler starts.
  - One read transaction: the effective rule, the run rows of yesterday and today, and the latest earlier row. A disabled rule
    records the due date `disabled` (counted once). A recorded skip does not block the date: enabled again the same day, it runs.
  - R40 / OQ-405, catch-up: the dates to run are today once its local send time is reached, and yesterday when it has no row (a
    tick after midnight runs the date whose last tick was missed, for example 23:55 with the worker down at that minute). A
    property that never ran starts with today, so a deployment sends no backlog. Every date after the latest row and before
    yesterday (at most 30 days back) never ran: it is recorded `missed`, counted and alerted once per property and date
    (`dues_reminder_run_missed`) and never sent, because a reminder days late misstates the offset.
  - Per date, with no transaction open: Receivables' `openInvoicesDueOn` for the date minus each offset (one batched read). Then
    the `reminder_run` of (property, local date) (`ON CONFLICT`: a second replica or tick writes nothing; a recorded skip becomes
    a run under the row lock). Then the occurrences with their events in transactions of at most 500 (R43 m6), one
    `reminder_occurrence` per (invoice, offset) (unique). Then a last transaction counts the run's occurrences. A crash between
    chunks leaves the run unfinished; the first tick at least 5 minutes after it opened resumes it (a younger unfinished run is
    being written by another replica: already run), and the occurrence key keeps every write once.
  - A failure of one property never stops the others; the job then throws (retried).
  - Known limit (R40 m5, OQ-405): an invoice posted after the day's run is not reminded at that day's offsets that are already
    past (for example posted at 15:00 with an offset-0 reminder at 10:00); its later offsets still apply. No catch-up per invoice.
- **Request event.** The scheduler writes `communications.dues-reminder.due.v1` (ids, the due date, the offset, a channel code)
  with each occurrence, and Communications' own intake (consumer `communications.dues-reminder`) turns it into the
  `receivables.dues.reminder` notice to the bill-to member, as the plan-limit event does (Addendum A). It never writes a
  `communications.notification.requested.v1`: requests come from producing contexts, and that type stays refused. When the rule
  names every MVP channel there is one event with channel null, keyed `dues-reminder:<invoice id>:<offset>`. Otherwise there is
  one event per named channel, keyed `<key>:<channel>`. The occurrence id (the event's aggregate) is a random UUID v7; the source
  key is the deterministic part: it is unique per tenant on the occurrence and becomes the message's `source_event_id`
  (BR-COM-02). Receivables publishes ids and the due date only (no account id, no amount; R44 m4).
- **BR-COM-03 at intake (R41 / OQ-406).** Intake reads Receivables' `InvoiceReminderStatus.forInvoices` before its transaction.
  Paid or cancelled: no channel is reminded, in-app included; the notification records `invoice_settled` and the inbox closes.
  No answer or a failing read: the intake fails retryably (counted `invoice_status_unavailable`, stage intake), writing nothing.
- **Send-time re-checks.** Dispatch reads `forInvoices` after the claim, with no transaction open. Paid or cancelled: the
  message moves `queued -> cancelled` (`invoice_settled`) with no provider call. Posted or partially paid: it is sent. No answer
  or a failing read: transient failure `invoice_unavailable` (counted, stage dispatch; retried, then failed under BR-COM-04),
  never sent unchecked; the status query is a required dependency (R44 m3). In the claim transaction, under the message's own
  property scope, dispatch also re-reads the effective rule (R43 / OQ-407): a disabled rule, or one that no longer names the
  message's offset, cancels the queued or held message (`rule_disabled`). An in-app item already written stays (it is never
  withdrawn). No escalation (OQ-323).
- **Receivables index.** Migration 0134 adds the partial index on open invoices by tenant, property and due date. Opening
  invoices are included (OQ-337). Migration 0136 re-creates it with `number IS NOT NULL` added to the predicate. 0134's
  predicate equalled 0106's, so the planner could answer the BR-BKG-06 account standing read from it. Every open invoice has
  its number (0031 `invoice_number_iff_posted`, asserted by a test), so no invoice is left out; the reminder read names the
  predicate. This is a presence test, never a lookup by number (ADR-0008). The planner tests of both reads require no Seq Scan
  after ANALYZE rather than a named index (OQ-404).

## Addendum F (2026-12-14, I7 slice 7; COM-04, BR-COM-02, BR-COM-05, OQ-326, OQ-327, OQ-335, OQ-336, OQ-338): announcements

- **Data (migration 0138).** `communications.announcement` holds the title (one line, at most 150), the body (at most 5,000), the
  audience (JSON, exactly one kind), the channels, the state and its instants, and the resolved recipient count.
  `announcement_attachment` holds a UUID storage key, the file name, the type, the size and the confirmation.
  `announcement_recipient` holds one row per announcement and member (unique), with the time it was notified. RLS is enabled
  and forced on all three, with the tenant policy and a RESTRICTIVE property policy (the slice 6 M04 lesson). `ps_app` has no
  DELETE; `ps_readonly` and `ps_system` have no access. Check constraints repeat the domain's limits and tie each state to its
  instant (scheduled has `scheduled_at`, sending and sent have `send_started_at`, sent has `sent_at` and the count).
- **Machine (OQ-335, CLAUDE.md section 12).** `draft -> scheduled | sending | cancelled`, `scheduled -> sending | cancelled`,
  `sending -> sent`. Once sending started an announcement cannot be cancelled. So dispatch has no announcement re-check at send
  time: no queued announcement message can belong to an announcement that is no longer `sending` or `sent`. Dispatch keeps its
  general re-checks.
- **Permissions (OQ-338).** The resource is `announcement`. Tenant admin and property manager: create, read, update and delete.
  Accountant and front desk: create and read. Auditor: read. Consumer: read, which means `/me/announcements` only. The staff
  routes need a staff grant (a consumer-only grant is 403 even with read). Compose, preview, send, upload and confirm need
  create (the I7.md table: the preview is announcement C). Edit needs update. Cancel needs delete. Another tenant's or another
  property's announcement is 404, and the denial is logged.
- **Endpoints (appended last, R12).** Create, list (cursor, `status`, `fields`), get (with signed downloads), PATCH (`version`),
  `audience-preview` (counts per channel only), `send` (Idempotency-Key; now, or `scheduledAt` at most 90 days ahead), `cancel`
  (`version`), `attachments/upload-url` and `attachments/{attachmentId}/confirm`. Also `GET /me/announcements` and
  `GET /me/announcements/{announcementId}`: only announcements the caller's member is a recipient of, once sending started; any
  other is 404, logged.
- **Send (OQ-336, ADR-0007).** The row is read in a first transaction. The audience is resolved, and the quota read (Usage's
  published `isAnnouncementQuotaExhausted`), with no transaction open. Then, under the row lock inside `idempotentWrite`, the
  refusals are checked in this order: an illegal transition (409 INVALID_STATE), a stale version (409 VERSION_CONFLICT), the
  plan at or above 100% (422 PLAN_LIMIT_REACHED), an empty audience (422 AUDIENCE_EMPTY). Send now moves `draft -> sending` and
  writes `communications.announcement.send-requested.v1` (the announcement id only) in the same transaction. Scheduling moves
  `draft -> scheduled` and writes no event. The same key replays the first answer. A parallel second send waits on the row
  lock, then is a replay (same key) or 409 INVALID_STATE (another key). The plan is checked at the request only, not when a
  scheduled announcement fires.
- **Audience (OQ-327, CLAUDE.md section 5).** Resolved when sending starts, as of `send_started_at`, through published queries
  read between Communications' transactions:
  - Property-registry's `getUnitFacts` gives unit types and structure ancestry, so a structure node includes its descendants.
  - Residency's `ResidencyAudienceQueries` gives, keyset-paged:
    - the property's non-archived members;
    - the occupants of units on the property day;
    - the occupants of the chosen occupancy types;
    - the subset of a member list that belongs to the property and is not archived.
  - Receivables' `DefaulterAudienceQuery` gives the distinct bill-to members of the property's open, numbered invoices due on
    or before the property day minus the minimum days (default 1, BR-BIL-06). This is one unlocked statement on the open-invoice
    index of 0136. The result is then filtered to the property's non-archived members.
  - Suspended and invited members are included; archived members are excluded.
- **Fan-out (BR-COM-02, BR-COM-05).** The trigger's consumer `communications.announcement-fanout` runs these stages, each
  resumable:
  1. The preference backfill gate defers the fan-out as it defers intake (Addendum B).
  2. Recipients are written in chunks of 500 (`ON CONFLICT DO NOTHING`), then the resolved mark and the count are set once. A
     crash before the mark resolves the audience again: rows already written stay, and members who joined meanwhile are added.
  3. Chunk by chunk:
     - The pending recipients are peeked, and their contacts are read through Residency with no transaction open.
     - In one transaction, the pending recipients are locked with `FOR UPDATE SKIP LOCKED`.
     - Each channel is decided as intake decides it: preferences (an opt-out is skipped and recorded), WhatsApp consent,
       contacts and quiet hours.
     - The notice is written as intake writes it, keyed (announcement, member, channel) with the template
       `communications.announcement` and the type `announcement`. Each member gets one notification, an in-app item, and a
       queued message with its `message.queued.v1` for each allowed external channel.
     - The recipients are marked notified.

     A second worker skips locked rows; a crashed chunk rolls back whole.
  4. With nobody pending, `sending -> sent`, audited as the system, and the trigger is recorded in the inbox.

  On an archived property, every notice is recorded skipped (`property_archived`). In-app shows the announcement with signed
  attachment downloads. Email and WhatsApp carry the deep link `me/announcements/<announcement UUID>`, never the file
  (OQ-326). The WhatsApp mapping has no link variable.
- **Scheduler (ADR-0006, Addendum E pattern).** `communications.announcements` is a tenant job every 5 minutes with no scheduler
  transaction. The parent enumerates tenants on ps_system. The child reads its properties through Tenancy on ps_app and runs
  each property in its own RLS scope.
  - Skipped: archived properties, and properties whose communications module is off (Tenancy's gate, read with no transaction
    open).
  - Every `scheduled` announcement whose time has come fires at the first tick at or after it. Catch-up has no age limit: a
    late announcement is still news, unlike a dues reminder whose offset would be misstated. Firing moves it
    `scheduled -> sending` with the trigger and a system audit.
  - An announcement still `sending` with no progress for 5 minutes has its trigger re-emitted (a worker died, or its event was
    lost).
  - A failure of one property never stops the others; the job then throws (retried).
- **Attachments (OQ-326, API-07).**
  - Upload: a presigned POST valid 600 s under `announcements/<tenant>/<property>/<announcement>/<attachment>` (UUIDs only),
    for a draft only.
  - Confirm: the stored object's type and size are read (HEAD), and only its first 8 bytes are fetched (a ranged GET). The
    domain checks the magic bytes: PDF, PNG or JPEG, at most 5 MB. A missing object is 404, unlogged: the attachment is the
    caller's own. A mismatch is 400 VALIDATION_FAILED, field `file`. Confirming twice answers the same file.
  - At most three confirmed files per announcement. Unconfirmed requests do not count.
  - Downloads are signed for 300 s, on single reads only.
  - The platform signer gains `readPrefix`. The API refuses to start with a signer that cannot inspect stored objects.

### Amendment F1 (2026-12-14, I7 slice 7 fix pass; owner rulings R46 to R50)

This amendment changes Addendum F where it says otherwise.

- **Migrations.** 0139 adds `announcement.cancel_reason`, `announcement.resume_count` and `announcement_attachment.expired_at`,
  with their checks and the pending-upload index. 0140 adds `UNIQUE (tenant_id, property_id, id)` on `announcement` and composite
  foreign keys from `announcement_attachment` and `announcement_recipient` to it (added NOT VALID, then validated; the 0138 keys
  stay), so a file or a recipient always names an announcement of its own tenant and property. 0141 loads the WhatsApp mapping
  `ps_communications_announcement_v2`, pending. 0142 loads the platform templates of `communications.announcement.auto_cancelled`.
- **WhatsApp (R46, OQ-421, OQ-433).** The `_v2` mapping adds the variable `announcement.link` as a URL button (the announcement
  id, the last path segment), loaded `pending` like 0132's receipt mappings. Until an approved mapping of
  `communications.announcement` carries the link, the fan-out skips WhatsApp as `template_not_approved`: no message, no alert;
  the preview counts 0 for WhatsApp. The v1 without the link is never used for an announcement. Generic intake and dispatch keep
  their OQ-334 behaviour.
- **Scheduled announcements at fire time (R47, OQ-417, OQ-434, OQ-435).** When the tenant job finds a due scheduled
  announcement it decides on the row as it is:
  - More than 24 hours after its time: cancelled `too_late` and the alert `announcement_schedule_missed` raised; it is never
    sent. Exactly 24 hours late still fires.
  - Otherwise the plan is checked again for the month the announcement fires in, and the audience resolved again: the plan used
    up cancels it `plan_limit_reached`, an empty audience `audience_empty`.
  - A system cancel moves `scheduled -> cancelled` at the version read (a row changed since waits for the next tick), stores the
    reason in `cancel_reason`, is audited as the system (`communications.announcement.auto_cancelled`) and writes
    `communications.announcement.auto-cancelled.v1` (the id, the reason and the author's user id, or null) in the same
    transaction.
  - Its consumer `communications.announcement-auto-cancelled` turns the event into the staff notice
    `communications.announcement.auto_cancelled` to the author, in-app only (the property's holders of `announcement:update` when
    there is no author). Like every staff notice it is offered where the property template's notification types carry
    `staff_operational`. The send-time 422s are unchanged.
  - The scheduler runs every 5 minutes, so a scheduled announcement goes out up to 5 minutes after its time (documented on the
    send route). This replaces Addendum F's "catch-up has no age limit" and "the plan is checked at the request only".
- **Defaulters (R48).** A defaulter is a billable account with an open (posted or partially paid), numbered, live invoice due on
  or before the property day minus the minimum days. Receivables publishes only those accounts with their party
  (`defaulterAccounts`: one unlocked statement, keyset on the account id); the bill-to snapshot read is gone. The recipient is the
  account's current bill-to member: a member account's member, or a unit account's primary occupant on the day, read through
  Residency's `getPrimaryOccupants` in batches. An account with no bill-to member is counted
  (`announcement_defaulter_no_bill_to`) and skipped. Archived members are excluded.
- **Send now on a scheduled announcement (R49, OQ-432).** Allowed: the plan and the audience are checked again, then
  `scheduled -> sending` from the row's actual state. VERSION_CONFLICT is answered only when the version is really stale.
- **Composing someone else's announcement (R49, OQ-423).** Upload, confirm and PATCH on another person's announcement need
  `announcement:update`. A holder of `announcement:create` (accountant, front desk) may do them on an announcement they created;
  otherwise 403 FORBIDDEN.
- **Editing a scheduled announcement (R49, OQ-437).** PATCH is allowed on a draft or a scheduled announcement at its version. A
  scheduled one may also take a new `scheduledAt` (re-validated: future, at most 90 days); a time on a draft is 400. On a
  scheduled one the checks run again: an invalid property time zone, the plan when the time changes, the audience when it or the
  time changes. The status stays `scheduled`.
- **`/me/announcements` (R49).** It keeps listing every announcement addressed to the member (sending or sent), whatever the
  member's preferences: the list is what was addressed to them, not what was delivered.
- **Uploads (R50 M1, OQ-422).** The upload goes to a pending key `announcements-pending/<tenant>/<property>/<announcement>/<attachment>`.
  The confirm checks the pending object, copies it server side (CopyObject) to the final key `announcements/...` (the row's
  `storage_key`), checks the copy, confirms the row and moves the announcement's version by one (m5), then removes the pending
  object (best effort). A later post under the still-valid upload policy changes only the pending key, so the checked file
  never changes. At most 3 uploads may wait for their confirm (400 VALIDATION_FAILED). An upload not confirmed within 24 hours
  cannot be confirmed (409 INVALID_STATE); the hourly tenant job `communications.announcement-upload-purge` expires such rows
  first (`expired_at`), then deletes their pending and final objects; a failed delete is counted, never retried by row. The
  platform signer gains `copyObject` and `deleteObject`; the API refuses to start without them; the worker binds the platform
  S3 signer on the API's upload bucket (none locally without S3).
- **Stopped fan-outs (R50 M3).** The scheduler resumes a stopped fan-out at most 5 times (`resume_count`); at the sixth it raises
  `announcement_fanout_stuck` once and stops. Operator action: find the cause in the logs by announcement id, fix it, then reset
  `resume_count` to 0 through a reviewed data fix (the next tick resumes it). A stored audience that no longer parses stops the
  row at once (`resume_count` past the cap) with the alert `announcement_audience_unreadable`; it is never skipped silently.
- **Time zones (R50 M3).** A property whose stored time zone is not a valid zone is 422 PROPERTY_TIMEZONE_INVALID at send,
  preview and the PATCH of a scheduled announcement; the scheduler counts it (`announcement_scheduler_skipped`, reason
  `invalid_timezone`) and skips the property.
- **Locks and reads (R50 m1, m3).** Each recipient chunk of the resolve stage locks the announcement row, so a cancel or a second
  worker cannot interleave. Residency's audience read is one SQL keyset read of member ids per page (`id > $after ORDER BY id
  LIMIT`), no PII column read (OQ-429).

## Addendum G (2026-12-15, I7 slice 8; COM-09, BR-COM-05, BR-COM-06, OQ-325, proposals OQ-447 to OQ-453): quiet hours

P1, behind the Tenancy flag `com.quiet_hours` (default off, migration 0114). With the flag off for a tenant nothing below
applies and every answer and message is as before the slice (Q-12).

- **Setting (migration 0143).** The property's quiet hours are three columns of its channel setting (COM-08):
  `quiet_hours_enabled` (default false), `quiet_hours_start` (default `22:00`), `quiet_hours_end` (default `07:00`). The BRD
  default is stored data, never a constant (CLAUDE.md 1.12). One row, one `version` for channels and quiet hours, the same
  precedent as the convenience fees on the property's billing row. Times are the property's wall clock, `HH:MM` from 00:00 to
  23:59. The start is inclusive and the end exclusive. An end earlier than the start crosses midnight. Start equal to end is
  refused. The domain validates (`validateQuietHours`, 400 VALIDATION_FAILED); the database repeats the format and start <> end
  as checks. There is no minute grid and no length bound (OQ-449).
- **Bypass list (OQ-325, migration 0143).** `communications.quiet_hours_bypass` holds one notification type or one template key
  per row. The platform rows (tenant NULL) are `payment_received` (every receipt and the paid-meanwhile notice) and
  `identity.otp`, equal to the domain's `DEFAULT_QUIET_HOURS_BYPASS` (a parity test). RLS is enabled and forced: a read policy
  (the tenant's own rows, and the platform rows for any transaction with a tenant or in platform scope) and the RESTRICTIVE
  property policy. `ps_app` may only read it; `ps_readonly` and `ps_system` have no access. No endpoint edits it (OQ-450).
- **The window (domain, `quietWindowEnd`).** Given the instant, the window and the property's IANA zone, it answers the instant
  the window ends, or null outside it. A wall time that does not exist (the spring gap) ends when the clock passes it. A wall
  time that occurs twice (the autumn overlap) is taken at its next occurrence after now. Pinned on `America/New_York`.
- **The policy's last step (BR-COM-01 order unchanged).** After every skip check, an external channel (email, WhatsApp) inside
  the window is `held` with `heldUntil` the window end, unless its type or template key is on the bypass list. In-app is never
  held (OQ-447): the in-app item is written at once, as I7.md's intake already said. A hold is not a skip.
- **Who reads the flag.** Intake, the announcement fan-out and dispatch read Tenancy's published flag query before any
  transaction opens, through the optional port `quietHoursFlag`. The input to the policy exists only when the flag is on, the
  property's quiet hours are enabled, the property's zone is valid and the bypass reader is bound. A notice with no property
  (tenant-wide) is never held and never reads the flag. A composition that binds none of the new ports behaves as before.
- **Hold (migration 0144).** A held message is queued with `not_before` set to the window end and `held_for = 'quiet_hours'`. The
  database requires `not_before` whenever `held_for` is set. `communications.message.queued.v1` carries the same `notBefore`.
  Dispatch claims only due messages, so nothing is sent before the end. A held message is metered only when it is sent
  (BR-COM-06). Dues reminders and scheduled announcements are held like every other notice.
- **Send-time re-check (OQ-451).** Under the message's own property scope, after the cancel checks and before an attempt is
  recorded, dispatch reads the property's quiet hours again. Inside the window it moves `not_before` to the window end, sets
  `held_for`, clears the lease and spends no attempt. The outcome is `held` and the metric `quiet_hours_held` (tenant, channel)
  is counted. This covers a retry falling due inside the window, a message queued just before it, and a message a release freed
  while the window still applies. A held message is never dropped. A retry backoff clears `held_for`, so a release never cuts a
  backoff short.
- **Release (OQ-452).** The one-minute tenant delivery sweep first releases held messages (`not_before` = now, mark cleared),
  then dispatches what is due. With the flag off it releases all the tenant's holds. With the flag on it releases the holds of
  properties whose quiet hours are not enabled (a join inside the communications schema). A PUT that changes a property's quiet
  hours releases that property's holds in the same transaction. Dispatch then holds again whatever the new window covers. No
  new scheduled job. The metric `quiet_hours_released` (tenant, reason) is counted.
- **Invalid zone (OQ-453).** At intake, fan-out or dispatch a property zone that is not valid holds nothing; it is counted as
  `quiet_hours_timezone_invalid` (tenant, stage), and the notice goes on as without quiet hours. It is never lost and never a
  500. Enabling quiet hours on such a property is 422 PROPERTY_TIMEZONE_INVALID; switching them off is allowed.
- **API.** `GET /properties/{propertyId}/communication-settings` adds `quietHours` (`enabled`, `start`, `end`) only while the flag
  is on. With the flag off the field is omitted, so earlier answers are unchanged. `PUT` accepts an optional strict `quietHours`
  with all three fields, stored at the shared `version`. Omitted, the stored window is kept. With the flag off a body carrying it
  is 404 FEATURE_DISABLED (after the permission, 404, module and archived checks). The audit before and after includes
  `quietHours` with the flag on only. Tenant admin and property manager (`property:update`). The contract change is additive.
- **Secrets (OQ-448).** SecretMessageCommand (OTP and invitation) never calls the policy, so it is never held. The OTP is on the
  bypass list. The invitation's catalogue entry says held, but its token is never stored (R4), so a held invitation could not be
  sent later; it is sent at once.

### Amendment G1 (2026-12-15, I7 slice 8 fix pass; owner rulings R53 to R58)

This amendment changes Addendum G where it says otherwise. OQ-447, OQ-449, OQ-450, OQ-451, OQ-452 (as changed below) and OQ-453
are accepted as built (R58). With the flag off every behaviour is still as before the slice (Q-12).

- **The invitation (R53, OQ-448).** The staff-initiated invitation is sent during quiet hours. Migration 0145 adds the platform
  bypass row `identity.invitation` (NO FORCE, insert, FORCE, as 0143), so the stored data says what the code does. The domain
  default lists the stored rows in the order the reader returns them: `payment_received`; `identity.invitation`, `identity.otp`.
- **The OTP and invitation rows are structural (R56, arch m2).** Both go through SecretMessageCommand and never reach the policy,
  so neither is ever held, whatever the list says. The rows are kept as data that documents this; removing one changes nothing.
- **Fixed floor (R56, arch m1).** `payment_received` and `identity.otp` are a fixed floor in the domain
  (`QUIET_HOURS_BYPASS_FLOOR`, BR-COM-05 names them). The stored list only adds to it: an empty or unreadable list still sends a
  receipt at once.
- **Fail-safe reads (R56, arch m1 and m5, CT O4).** A failed flag read in intake, the fan-out, dispatch or the zone consumer is
  counted `quiet_hours_flag_unavailable` (tenant, stage) and treated as off: nothing is held. In the sweep it skips only that
  tick's release; the due read and the dispatches run. A failed bypass read is counted `quiet_hours_bypass_unavailable` and holds
  nothing. The bypass reader runs under a savepoint, so its failure leaves the caller's transaction usable. A property without
  Tenancy facts is counted `quiet_hours_property_missing`, apart from `quiet_hours_timezone_invalid` (CT O2). The settings API
  still answers 500 on a failed flag read.
- **Timed release (R54, arch M1).** Every hold has its own dispatch at its end. A hold at intake or in the fan-out is scheduled by
  its `communications.message.queued.v1`, whose `notBefore` names the end. A re-hold at dispatch, a window PUT, a release by the
  sweep and a zone change write `communications.message.rescheduled.v1` (messageId, channel, notBefore; additive, a new type) in
  the transaction that changed `not_before`. The relay's BullMQ publisher delays these jobs until `notBefore` and keys them
  `<messageId>@<notBefore epoch ms>`, so the same timed dispatch is queued once. The ruling's `:` separator is not used: BullMQ 5
  refuses a custom job id with a single `:` (proposal OQ-457). The job makes one dispatch attempt; a message sent meanwhile or
  held later is skipped, so a duplicate job sends nothing. Postgres stays the source of truth: a lost job is recovered by the
  minute sweep, which stays the safety net. A large night backlog (more than `SWEEP_BATCH`) therefore goes out at the window end,
  not at 100 a minute behind the P0 retries.
- **Window PUT (R54, OQ-452 as changed).** A PUT that changes the window computes the new end once,
  `quietWindowEnd(now, newWindow)` in the property zone, and moves the property's held messages to it in one UPDATE, or frees
  them (due now) when the window is off or no longer covers now. Only rows whose `not_before` changes are written, and each gets
  its rescheduled event, in the PUT's transaction: a failure rolls the move back with it. There is no release-then-re-hold cycle.
  A sweep release frees through the same UPDATE and schedules each freed message.
- **Race with a PUT (R56.2, arch m4).** With quiet hours on, intake and each fan-out chunk read the setting `FOR SHARE`. A window
  PUT (`FOR UPDATE`) waits until a hold made against the old window has committed, then moves it; a hold that starts after the
  PUT reads the new window.
- **The zone follows the property (R57, arch n5).** Communications consumes Tenancy's existing `tenancy.property.updated.v1`
  (written by every property update; no new Tenancy event). The consumer `communications.quiet-hours-zone` reads the property's
  current zone through Tenancy's published facts, computes the window end there and moves the property's holds to it, or frees
  them when the window no longer covers now: east, a hold comes forward; west, it goes back. It is deduplicated on its inbox and
  does nothing with the flag off (the sweep frees flag-off holds). The consumer runs on every property update; a hold whose end
  does not change is not written.
- **Delivery log (O5).** A re-hold at dispatch writes the message event `queued -> queued` with code `quiet_hours`, so the COM-07
  log shows it. A sent message has `held_for` cleared by its attempt (n1).
- **The notification's decision (n2).** `heldUntil` in the stored decision is the first decision only. A later re-hold, move or
  release is in the message row and its events, not in the decision.
- **The announcement (n4).** An announcement is `sent` when its fan-out has written every recipient's notices. Its email and
  WhatsApp messages may still be held until the window ends.
- **The domain window (n3).** `quietWindowEnd` keeps a memo of one formatter per zone. It holds no time and no outcome, so every
  answer is a pure function of the instant, the window and the zone. An invalid zone throws a RangeError rather than a Result:
  every caller validates the zone first, so the throw marks a caller defect, not a business outcome.
- **Migration 0144 (R56.2, arch m6).** 0144 is not edited. Its `ADD CONSTRAINT` and plain `CREATE INDEX` scan
  `communications.message` under a lock. That table is created in this iteration (0122) and no release tag contains it, so on the
  first deployment it is empty and the scan is trivial. This pass adds no constraint on an existing table (0145 inserts one row).
  A later constraint on `message` uses `NOT VALID` then `VALIDATE` and `CREATE INDEX CONCURRENTLY`.
- **Not built.** A per-tenant cache of the flag (CT O3) is not added: a cache delays a flag switch by its lifetime, and the read is
  one indexed query; proposal OQ-456.
- **Without a property (R55, OQ-454).** A notice with no property (tenant-wide) is never held.
