-- 0046_receivables_gateway_credential: the Razorpay merchant credential of one collecting entity (PAY-08, BR-PAY-09, OQ-97;
-- I5 slice 1). Runs as ps_migrator. Touches only the receivables schema.
-- One merchant account per collecting entity (PAY-08). A credential is write-only: the key secret and the webhook secret are
-- envelope-encrypted under a data key per credential, wrapped by the receivables key-encryption key of `kek_version`
-- (ADR-0014 pattern, as collecting_entity). The key id is an identifier, not a secret, and is stored as given; the API shows it
-- masked. A replaced credential keeps its row (status `replaced`, `replaced_by` names the new one) and is never deleted.
-- Cross-context references: none. Intra-context references are composite keys (tenant, property, id) (BR-ACC-01).

CREATE TABLE receivables.gateway_credential (
  id                    uuid        PRIMARY KEY,
  tenant_id             uuid        NOT NULL,
  property_id           uuid        NOT NULL,
  collecting_entity_id  uuid        NOT NULL,
  provider              text        NOT NULL DEFAULT 'razorpay' CHECK (provider = 'razorpay'),
  key_id                text        NOT NULL CHECK (char_length(key_id) BETWEEN 1 AND 100),
  -- The version of the key-encryption key that wrapped wrapped_dek (rotation re-wraps, ADR-0014).
  kek_version           integer     NOT NULL CHECK (kek_version >= 1),
  wrapped_dek           bytea       NOT NULL,
  key_secret_sealed     bytea       NOT NULL,
  webhook_secret_sealed bytea       NOT NULL,
  status                text        NOT NULL DEFAULT 'live' CHECK (status IN ('live', 'replaced')),
  replaced_by           uuid,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz CHECK (deleted_at IS NULL),
  version               integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT gateway_credential_entity_fk
    FOREIGN KEY (tenant_id, property_id, collecting_entity_id)
    REFERENCES receivables.collecting_entity (tenant_id, property_id, id),
  -- Deferred: a replacement marks the old row (naming the new id) and inserts the new row in one transaction, and the
  -- live-only unique index allows the new row only after the old one has left the live state.
  CONSTRAINT gateway_credential_replaced_by_fk
    FOREIGN KEY (tenant_id, property_id, replaced_by)
    REFERENCES receivables.gateway_credential (tenant_id, property_id, id)
    DEFERRABLE INITIALLY DEFERRED,
  -- One live merchant account per collecting entity (PAY-08).
  CONSTRAINT gateway_credential_replaced_shape CHECK ((status = 'replaced') = (replaced_by IS NOT NULL))
);
CREATE UNIQUE INDEX gateway_credential_one_live
  ON receivables.gateway_credential (tenant_id, collecting_entity_id) WHERE status = 'live';
CREATE INDEX gateway_credential_entity_idx ON receivables.gateway_credential (tenant_id, collecting_entity_id);

-- ---------- Row-level security (ADR-0004) ----------
ALTER TABLE receivables.gateway_credential ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.gateway_credential FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON receivables.gateway_credential
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.gateway_credential AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- ---------- Grants ----------
-- The runtime role reads, inserts and updates (to mark a replacement); it never deletes a credential (BR-ACC-04). The system,
-- scheduler and read-only roles get nothing on the table.
REVOKE ALL ON receivables.gateway_credential FROM ps_app;
GRANT SELECT, INSERT, UPDATE ON receivables.gateway_credential TO ps_app;
REVOKE ALL ON receivables.gateway_credential FROM ps_system;
REVOKE ALL ON receivables.gateway_credential FROM ps_readonly;
