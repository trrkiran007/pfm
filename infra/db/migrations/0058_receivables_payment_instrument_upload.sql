-- 0058_receivables_payment_instrument_upload: the instrument photo keys the upload route issued (PAY-04, API-07, OQ-119; I5
-- slice 3). Runs as ps_migrator. Touches only the receivables schema.
-- The server makes the key (receivables/<tenant>/<property>/instruments/<uuid>, UUIDs only, ADR-0008) and records it here, so a
-- payment accepts only a key issued for its own tenant and property (RLS) and not used by another payment (0056 index).

CREATE TABLE receivables.payment_instrument_upload (
  id            uuid        PRIMARY KEY,
  tenant_id     uuid        NOT NULL,
  property_id   uuid        NOT NULL,
  object_key    text        NOT NULL CHECK (object_key ~ '^receivables/[0-9a-f-]{36}/[0-9a-f-]{36}/instruments/[0-9a-f-]{36}$'),
  content_type  text        NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg', 'application/pdf')),
  -- API-07: the signed upload link expires then (the key stays valid for a payment).
  expires_at    timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  updated_by    uuid,
  deleted_at    timestamptz CHECK (deleted_at IS NULL),
  version       integer     NOT NULL DEFAULT 1,
  -- The key names this row's tenant, property and id.
  CONSTRAINT payment_instrument_upload_key_is_own CHECK (
    object_key = 'receivables/' || tenant_id::text || '/' || property_id::text || '/instruments/' || id::text),
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT payment_instrument_upload_key_once UNIQUE (tenant_id, property_id, object_key)
);

CREATE TRIGGER payment_instrument_upload_append_only BEFORE UPDATE OR DELETE ON receivables.payment_instrument_upload
  FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER payment_instrument_upload_no_truncate BEFORE TRUNCATE ON receivables.payment_instrument_upload
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

-- ---------- Row-level security (ADR-0004) ----------
ALTER TABLE receivables.payment_instrument_upload ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.payment_instrument_upload FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receivables.payment_instrument_upload
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.payment_instrument_upload AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- ---------- Grants ----------
REVOKE UPDATE, DELETE ON receivables.payment_instrument_upload FROM ps_app;
REVOKE ALL ON receivables.payment_instrument_upload FROM ps_system;
REVOKE ALL ON receivables.payment_instrument_upload FROM ps_readonly;
