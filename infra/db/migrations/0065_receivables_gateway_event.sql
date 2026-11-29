-- 0065_receivables_gateway_event: the raw gateway events received on the webhook (PAY-03, BR-PAY-02, OQ-107, NFR-13; I5 slice
-- 4, ADR-0016). Runs as ps_migrator. Touches only the receivables schema.
-- Every delivery to /api/v1/webhooks/payments/razorpay/{credentialId} is recorded in the credential's tenant and property before
-- the gateway is answered. A verified event keeps its parsed body (gateway ids, amounts and statuses; no card or bank data ever
-- reaches us, BR-PAY-09) and is unique per credential and gateway event id, so a repeated delivery is stored once. A delivery
-- whose signature does not verify keeps only the SHA-256 of its body: no event id, no type, no body. An event is processed once:
-- its outcome, whether it needs review (OQ-107) and when are then fixed. Rows are never deleted.

CREATE TABLE receivables.gateway_event (
  id                    uuid        PRIMARY KEY,
  tenant_id             uuid        NOT NULL,
  property_id           uuid        NOT NULL,
  gateway_credential_id uuid        NOT NULL,
  provider              text        NOT NULL DEFAULT 'razorpay' CHECK (provider = 'razorpay'),
  -- Razorpay's X-Razorpay-Event-Id of a verified delivery.
  gateway_event_id      text        CHECK (gateway_event_id IS NULL OR gateway_event_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  event_type            text        CHECK (event_type IS NULL OR char_length(event_type) BETWEEN 1 AND 100),
  signature_valid       boolean     NOT NULL,
  payload_hash          text        NOT NULL CHECK (payload_hash ~ '^[0-9a-f]{64}$'),
  payload               jsonb,
  received_at           timestamptz NOT NULL,
  processed_at          timestamptz,
  outcome               text        CHECK (outcome IS NULL OR outcome IN (
                          'applied', 'failed', 'duplicate', 'ignored', 'unknown_order', 'foreign_order', 'amount_mismatch',
                          'second_capture', 'captured_after_failure', 'refused')),
  needs_review          boolean     NOT NULL DEFAULT false,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz CHECK (deleted_at IS NULL),
  version               integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  -- NFR-13: a bad signature keeps its hash only; a verified event always names its gateway event id.
  CONSTRAINT gateway_event_unverified_hash_only CHECK (
    signature_valid OR (gateway_event_id IS NULL AND event_type IS NULL AND payload IS NULL AND processed_at IS NULL)),
  CONSTRAINT gateway_event_verified_has_id CHECK (NOT signature_valid OR gateway_event_id IS NOT NULL),
  CONSTRAINT gateway_event_processed_shape CHECK ((processed_at IS NULL) = (outcome IS NULL)),
  UNIQUE (tenant_id, property_id, id)
);
-- The credential belongs to the event's tenant and property (the 0064 check, a trigger for the reason given there).
CREATE TRIGGER gateway_event_credential_reference BEFORE INSERT ON receivables.gateway_event
  FOR EACH ROW EXECUTE FUNCTION receivables.gateway_credential_reference_check();
-- BR-PAY-02: one row per verified gateway event of a credential (each credential is one merchant account, PAY-08).
CREATE UNIQUE INDEX gateway_event_once ON receivables.gateway_event (gateway_credential_id, gateway_event_id)
  WHERE gateway_event_id IS NOT NULL;
CREATE INDEX gateway_event_review_idx ON receivables.gateway_event (tenant_id, property_id, received_at)
  WHERE needs_review;

-- What was received never changes; processing is recorded once and is then fixed.
CREATE FUNCTION receivables.gateway_event_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.property_id IS DISTINCT FROM OLD.property_id
    OR NEW.gateway_credential_id IS DISTINCT FROM OLD.gateway_credential_id
    OR NEW.gateway_event_id IS DISTINCT FROM OLD.gateway_event_id
    OR NEW.event_type IS DISTINCT FROM OLD.event_type
    OR NEW.signature_valid IS DISTINCT FROM OLD.signature_valid
    OR NEW.payload_hash IS DISTINCT FROM OLD.payload_hash
    OR NEW.payload IS DISTINCT FROM OLD.payload
    OR NEW.received_at IS DISTINCT FROM OLD.received_at
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
  THEN
    RAISE EXCEPTION 'receivables.gateway_event: a received event is fixed' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.processed_at IS NOT NULL AND NEW IS DISTINCT FROM OLD THEN
    RAISE EXCEPTION 'receivables.gateway_event: a processed event is fixed' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER gateway_event_guard BEFORE UPDATE ON receivables.gateway_event
  FOR EACH ROW EXECUTE FUNCTION receivables.gateway_event_guard();
CREATE TRIGGER gateway_event_no_delete BEFORE DELETE ON receivables.gateway_event
  FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER gateway_event_no_truncate BEFORE TRUNCATE ON receivables.gateway_event
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

-- ---------- Row-level security (ADR-0004) ----------
ALTER TABLE receivables.gateway_event ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.gateway_event FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receivables.gateway_event
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.gateway_event AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- ---------- Grants ----------
-- The runtime role reads, inserts and records the processing (column-level); it never deletes. The system and reporting roles
-- get nothing (the webhook resolves its scope from the credential, 0066).
REVOKE ALL ON receivables.gateway_event FROM ps_app;
GRANT SELECT, INSERT ON receivables.gateway_event TO ps_app;
GRANT UPDATE (processed_at, outcome, needs_review, version, updated_at, updated_by) ON receivables.gateway_event TO ps_app;
REVOKE ALL ON receivables.gateway_event FROM ps_system;
REVOKE ALL ON receivables.gateway_event FROM ps_readonly;
