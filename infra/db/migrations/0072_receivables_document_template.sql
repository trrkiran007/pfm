-- 0072_receivables_document_template: the per-property document template of receipts and invoices and its image uploads (RCT-04,
-- OQ-100, API-07, ADR-0008; I5 slice 6). Runs as ps_migrator. Touches only the receivables schema.
-- The template is a billing document setting printed on receipts and invoices alike, so it lives beside them in receivables.
-- Each change is a new row with the next template_version (append-only); a document prints the version in force when it was
-- issued and records it, so a later change never alters a document already issued. Images are named by their UUID; the object
-- key is receivables/<tenant>/<property>/templates/<uuid> (UUIDs only) and is issued and recorded by the upload route.

-- ---------- Template image uploads (RCT-04, API-07) ----------
CREATE TABLE receivables.document_template_image (
  id            uuid        PRIMARY KEY,
  tenant_id     uuid        NOT NULL,
  property_id   uuid        NOT NULL,
  purpose       text        NOT NULL CHECK (purpose IN ('logo', 'signature')),
  object_key    text        NOT NULL CHECK (object_key ~ '^receivables/[0-9a-f-]{36}/[0-9a-f-]{36}/templates/[0-9a-f-]{36}$'),
  -- Raster only (no SVG, which could carry script or external references); the size bound is checked in the store.
  content_type  text        NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg')),
  -- API-07: the signed upload link expires then (the key stays valid for the template).
  expires_at    timestamptz NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  updated_by    uuid,
  deleted_at    timestamptz CHECK (deleted_at IS NULL),
  version       integer     NOT NULL DEFAULT 1 CHECK (version = 1),
  -- ADR-0008: the key names this row's own tenant, property and id.
  CONSTRAINT document_template_image_key_is_own CHECK (
    object_key = 'receivables/' || tenant_id::text || '/' || property_id::text || '/templates/' || id::text),
  UNIQUE (tenant_id, property_id, id)
);

-- ---------- Template versions (RCT-04, OQ-100) ----------
CREATE TABLE receivables.document_template (
  id                  uuid        PRIMARY KEY,
  tenant_id           uuid        NOT NULL,
  property_id         uuid        NOT NULL,
  -- OQ-100: 1 for the first change, then one more per change; the highest is in force.
  template_version    integer     NOT NULL CHECK (template_version BETWEEN 1 AND 1000000),
  footer_text         text        CHECK (footer_text IS NULL OR (char_length(footer_text) BETWEEN 1 AND 500)),
  logo_image_id       uuid,
  signature_image_id  uuid,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid,
  updated_by          uuid,
  deleted_at          timestamptz CHECK (deleted_at IS NULL),
  version             integer     NOT NULL DEFAULT 1 CHECK (version = 1),
  -- Two writers of the same version: exactly one row is stored (the other is a version conflict).
  CONSTRAINT document_template_version_once UNIQUE (tenant_id, property_id, template_version),
  UNIQUE (tenant_id, property_id, id),
  -- An image named is an upload of this property.
  CONSTRAINT document_template_logo_same_property
    FOREIGN KEY (tenant_id, property_id, logo_image_id) REFERENCES receivables.document_template_image (tenant_id, property_id, id),
  CONSTRAINT document_template_signature_same_property
    FOREIGN KEY (tenant_id, property_id, signature_image_id)
    REFERENCES receivables.document_template_image (tenant_id, property_id, id)
);
CREATE INDEX document_template_in_force ON receivables.document_template (tenant_id, property_id, template_version DESC);

-- Both tables are append-only for every role (BR-MNY-03 style: a printed document's template is a record).
CREATE FUNCTION receivables.document_template_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'receivables.%: rows are append-only (RCT-04, OQ-100)', TG_TABLE_NAME USING ERRCODE = 'check_violation';
END
$$;
CREATE TRIGGER document_template_append_only BEFORE UPDATE OR DELETE ON receivables.document_template
  FOR EACH ROW EXECUTE FUNCTION receivables.document_template_append_only();
CREATE TRIGGER document_template_no_truncate BEFORE TRUNCATE ON receivables.document_template
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER document_template_image_append_only BEFORE UPDATE OR DELETE ON receivables.document_template_image
  FOR EACH ROW EXECUTE FUNCTION receivables.document_template_append_only();
CREATE TRIGGER document_template_image_no_truncate BEFORE TRUNCATE ON receivables.document_template_image
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

-- ---------- Row-level security (ADR-0004) ----------
ALTER TABLE receivables.document_template_image ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.document_template_image FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receivables.document_template_image
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.document_template_image AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

ALTER TABLE receivables.document_template ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.document_template FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receivables.document_template
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.document_template AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- ---------- Grants ----------
-- The runtime role reads and appends; nothing is updated or deleted. The system and reporting roles get nothing.
REVOKE ALL ON receivables.document_template_image FROM ps_app;
GRANT SELECT, INSERT ON receivables.document_template_image TO ps_app;
REVOKE ALL ON receivables.document_template_image FROM ps_system;
REVOKE ALL ON receivables.document_template_image FROM ps_readonly;
REVOKE ALL ON receivables.document_template FROM ps_app;
GRANT SELECT, INSERT ON receivables.document_template TO ps_app;
REVOKE ALL ON receivables.document_template FROM ps_system;
REVOKE ALL ON receivables.document_template FROM ps_readonly;
