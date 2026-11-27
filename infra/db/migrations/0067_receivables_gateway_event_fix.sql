-- 0067_receivables_gateway_event_fix: gateway events after the slice 4 review (OQ-141, OQ-142, OQ-143, NFR-13; architect m3, m4,
-- m13; I5 slice 4 fix pass, ADR-0016 as reworked). Runs as ps_migrator. Touches only the receivables schema.
-- Only verified deliveries are stored now (m4: a bad signature is counted and alerted, never written); the 0065 shape checks
-- stay. A verified delivery is stored once per credential and payload hash as well as per gateway event id (m3), so the same
-- body under another event id, or a delivery without one (kept under a synthetic `sha256-` id), is not stored twice. The outcomes
-- gain `attempt_failed` (OQ-141: an attempt never fails the order) and `currency_mismatch` (OQ-142: money in another currency is
-- flagged, never posted as paise); `failed`, `foreign_order` and `captured_after_failure` are no longer written. The backstop and
-- the age alert find unprocessed events by tenant and age.

CREATE UNIQUE INDEX gateway_event_payload_once ON receivables.gateway_event (gateway_credential_id, payload_hash)
  WHERE signature_valid;
CREATE INDEX gateway_event_unprocessed_idx ON receivables.gateway_event (tenant_id, received_at)
  WHERE processed_at IS NULL AND signature_valid;

ALTER TABLE receivables.gateway_event DROP CONSTRAINT gateway_event_outcome_check;
ALTER TABLE receivables.gateway_event ADD CONSTRAINT gateway_event_outcome_check CHECK (outcome IS NULL OR outcome IN (
  'applied', 'attempt_failed', 'duplicate', 'ignored', 'unknown_order', 'amount_mismatch', 'second_capture',
  'currency_mismatch', 'refused', 'failed', 'foreign_order', 'captured_after_failure'));
