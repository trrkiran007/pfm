# Release runbook notes: I5 Payments & Gapless Receipts

These notes apply when v0.1.0-i5 is rolled out through CI. Nothing here is run from a Claude Code session.

## Payment reversal requests (PAY-07, OQ-156)

The previous release lists every pending `payment_approval` row, and does not know the `reversal` kind added by
migration 0070. During a rolling deploy, a pod on the previous release could therefore show a reversal request in the
pending-approvals queue.

- Do not raise reversal requests until every API and worker pod runs v0.1.0-i5.
- Confirm the rollout has finished (all pods on the new image) before telling staff the reversal feature is available.
- No feature flag is used (owner ruling OQ-156).

## Four-eyes approval (OQ-07, OQ-158)

A reversal needs an approver other than the requester: a property manager or a second tenant admin. A tenant with a
single tenant admin and no property manager cannot reverse a payment; onboarding should say so.
