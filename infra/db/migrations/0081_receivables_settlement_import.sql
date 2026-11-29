-- 0081_receivables_settlement_import: gateway settlement report imports and their matched outcomes (PAY-11, OQ-99, NFR-13,
-- ADR-0004, ADR-0008, BR-MNY-01; I5 slice 9, P1 behind pay.settlement_import). Runs as ps_migrator. Touches only the receivables
-- schema. Forward only.
--
-- One import per report file of a property (the SHA-256 of its bytes is unique per property: the same content twice is one
-- import). The file itself stays in the object store under its UUID key (ADR-0008: receivables/<tenant>/<property>/settlements/
-- <uuid>, never a file name). Each outcome of the import is a line: a line of the file (matched, amount_mismatch, unknown,
-- duplicate_line, ignored) or one of our payments that the file did not name (missing, no file line). Imports and lines are
-- records of what the report said: append-only for every role, never deleted. Nothing here changes a payment.

CREATE TABLE receivables.settlement_import (
  id                    uuid        PRIMARY KEY,
  tenant_id             uuid        NOT NULL,
  property_id           uuid        NOT NULL,
  collecting_entity_id  uuid        NOT NULL,
  upload_key            text        NOT NULL CHECK (upload_key ~ '^receivables/[0-9a-f-]{36}/[0-9a-f-]{36}/settlements/[0-9a-f-]{36}$'),
  file_sha256           text        NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
  period_from           date        NOT NULL,
  period_to             date        NOT NULL,
  line_count            integer     NOT NULL CHECK (line_count BETWEEN 0 AND 10000),
  -- The count of each outcome (outcome -> count), as the API shows it.
  counts                jsonb       NOT NULL CHECK (jsonb_typeof(counts) = 'object'),
  flagged               integer     NOT NULL CHECK (flagged >= 0),
  imported_by           uuid        NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz CHECK (deleted_at IS NULL),
  version               integer     NOT NULL DEFAULT 1 CHECK (version = 1),
  CONSTRAINT settlement_import_period CHECK (period_to >= period_from AND period_to - period_from < 31),
  -- ADR-0008: the key names this row's own tenant and property.
  CONSTRAINT settlement_import_key_is_own CHECK (
    starts_with(upload_key, 'receivables/' || tenant_id::text || '/' || property_id::text || '/settlements/')),
  -- PAY-11: one import per file content in a property.
  CONSTRAINT settlement_import_file_once UNIQUE (tenant_id, property_id, file_sha256),
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT settlement_import_entity_same_property
    FOREIGN KEY (tenant_id, property_id, collecting_entity_id)
    REFERENCES receivables.collecting_entity (tenant_id, property_id, id)
);
CREATE INDEX settlement_import_newest ON receivables.settlement_import (tenant_id, property_id, created_at DESC, id DESC);

CREATE TABLE receivables.settlement_line (
  id                  uuid        PRIMARY KEY,
  tenant_id           uuid        NOT NULL,
  property_id         uuid        NOT NULL,
  import_id           uuid        NOT NULL,
  position            integer     NOT NULL CHECK (position >= 1),
  line_no             integer     CHECK (line_no IS NULL OR line_no >= 1),
  entry_type          text        CHECK (entry_type IS NULL OR entry_type ~ '^[a-z_]{1,32}$'),
  gateway_payment_id  text        CHECK (gateway_payment_id IS NULL OR gateway_payment_id ~ '^[A-Za-z0-9_]{1,64}$'),
  payment_id          uuid,
  outcome             text        NOT NULL CHECK (outcome IN ('matched', 'amount_mismatch', 'unknown', 'missing', 'duplicate_line', 'ignored')),
  reported_minor      bigint      CHECK (reported_minor IS NULL OR abs(reported_minor) <= 9007199254740991),
  expected_minor      bigint      CHECK (expected_minor IS NULL OR (expected_minor > 0 AND expected_minor <= 9007199254740991)),
  fee_minor           bigint      CHECK (fee_minor IS NULL OR abs(fee_minor) <= 9007199254740991),
  tax_minor           bigint      CHECK (tax_minor IS NULL OR abs(tax_minor) <= 9007199254740991),
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid,
  updated_by          uuid,
  deleted_at          timestamptz CHECK (deleted_at IS NULL),
  version             integer     NOT NULL DEFAULT 1 CHECK (version = 1),
  -- A missing payment has no file line; every other outcome is a line of the file.
  CONSTRAINT settlement_line_shape CHECK ((outcome = 'missing') = (line_no IS NULL)),
  -- A matched, mismatched or missing outcome names our payment; an unknown one never does.
  CONSTRAINT settlement_line_payment CHECK (
    (outcome IN ('matched', 'amount_mismatch', 'missing') AND payment_id IS NOT NULL AND expected_minor IS NOT NULL)
    OR (outcome = 'unknown' AND payment_id IS NULL)
    OR outcome IN ('duplicate_line', 'ignored')),
  CONSTRAINT settlement_line_order UNIQUE (import_id, position),
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT settlement_line_import_same_property
    FOREIGN KEY (tenant_id, property_id, import_id) REFERENCES receivables.settlement_import (tenant_id, property_id, id),
  CONSTRAINT settlement_line_payment_same_property
    FOREIGN KEY (tenant_id, property_id, payment_id) REFERENCES receivables.payment (tenant_id, property_id, id)
);
CREATE INDEX settlement_line_outcome ON receivables.settlement_line (import_id, outcome, position);

-- Append-only for every role: an import records what a report said (BR-MNY-03 style).
CREATE FUNCTION receivables.settlement_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'receivables.%: rows are append-only (PAY-11)', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END
$$;
CREATE TRIGGER settlement_import_append_only BEFORE UPDATE OR DELETE ON receivables.settlement_import
  FOR EACH ROW EXECUTE FUNCTION receivables.settlement_append_only();
CREATE TRIGGER settlement_import_no_truncate BEFORE TRUNCATE ON receivables.settlement_import
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER settlement_line_append_only BEFORE UPDATE OR DELETE ON receivables.settlement_line
  FOR EACH ROW EXECUTE FUNCTION receivables.settlement_append_only();
CREATE TRIGGER settlement_line_no_truncate BEFORE TRUNCATE ON receivables.settlement_line
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

-- ---------- Row-level security (ADR-0004) ----------
ALTER TABLE receivables.settlement_import ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.settlement_import FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receivables.settlement_import
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.settlement_import AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

ALTER TABLE receivables.settlement_line ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.settlement_line FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receivables.settlement_line
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.settlement_line AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- ---------- Grants ----------
-- The runtime role reads and appends; nothing is updated or deleted. The system and reporting roles get nothing.
REVOKE ALL ON receivables.settlement_import FROM ps_app;
GRANT SELECT, INSERT ON receivables.settlement_import TO ps_app;
REVOKE ALL ON receivables.settlement_import FROM ps_system;
REVOKE ALL ON receivables.settlement_import FROM ps_readonly;
REVOKE ALL ON receivables.settlement_line FROM ps_app;
GRANT SELECT, INSERT ON receivables.settlement_line TO ps_app;
REVOKE ALL ON receivables.settlement_line FROM ps_system;
REVOKE ALL ON receivables.settlement_line FROM ps_readonly;
