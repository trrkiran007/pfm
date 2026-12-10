-- 0115_communications_templates: notification templates (COM-05) and WhatsApp template mappings (COM-15, OQ-334). I7 slice 1.
-- Runs as ps_migrator. Touches only the `communications` schema. Forward only.
--
-- Platform rows (tenant_id NULL) follow the precedent of tenancy.feature_flag (0004) and audit.audit_log (0003): a NULL tenant
-- means "platform default", readable by every tenant through a dedicated policy, writable only in platform scope. RLS still
-- fails closed: a transaction without a tenant (and not in platform scope) reads no row at all, defaults included (ADR-0004).
-- A tenant's own rows keep the usual tenant policy, narrowed to the property in context by a restrictive policy.

-- ---------- WhatsApp template mappings (COM-15, OQ-334) ----------
-- A catalogue key mapped to the provider's (Touchbaze Engage) template name and language, with its ordered variables (each a
-- merge field of the key) and its approval status, synchronised from the provider. Managed centrally in MVP: tenant_id is NULL
-- on every row; the column exists for the per-tenant sender of R3 (OQ-334) and is CHECKed NULL until then.
CREATE TABLE communications.whatsapp_template (
  id                      uuid        PRIMARY KEY,
  tenant_id               uuid        CHECK (tenant_id IS NULL),
  template_key            text        NOT NULL CHECK (char_length(template_key) <= 100 AND template_key ~ '^[a-z][a-z0-9_]*(\.[a-z0-9][a-z0-9_-]*)+$'),
  provider                text        NOT NULL DEFAULT 'touchbaze' CHECK (provider IN ('touchbaze')),
  provider_template_name  text        NOT NULL CHECK (char_length(provider_template_name) <= 512 AND provider_template_name ~ '^[a-z0-9_]+$'),
  language                text        NOT NULL DEFAULT 'en' CHECK (language ~ '^[a-z]{2}(_[A-Z]{2})?$'),
  variables               text[]      NOT NULL DEFAULT '{}' CHECK (cardinality(variables) <= 20),
  body_preview            text        NOT NULL CHECK (char_length(body_preview) BETWEEN 1 AND 1024),
  approval_status         text        NOT NULL DEFAULT 'pending'
                            CHECK (approval_status IN ('pending', 'approved', 'rejected', 'paused')),
  status_synced_at        timestamptz,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  created_by              uuid,
  updated_by              uuid,
  deleted_at              timestamptz,
  version                 integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT whatsapp_template_provider_name UNIQUE NULLS NOT DISTINCT (tenant_id, provider, provider_template_name, language)
);
CREATE INDEX whatsapp_template_key_idx ON communications.whatsapp_template (template_key) WHERE deleted_at IS NULL;

-- ---------- Notification templates (COM-05) ----------
-- Platform defaults (tenant and property NULL) and per-property overrides, per catalogue key, channel and language (`en` in
-- MVP; COM-14 is R2). Email and in-app rows carry subject (the in-app title) and body; a WhatsApp row names its approved
-- mapping instead (OQ-334: no free WhatsApp text). A reset override is soft deleted (BR-ACC-04) and leaves the default in force.
-- DLT columns: nullable SMS shape only (OQ-319, R1).
CREATE TABLE communications.notification_template (
  id                    uuid        PRIMARY KEY,
  tenant_id             uuid,
  property_id           uuid,
  template_key          text        NOT NULL CHECK (char_length(template_key) <= 100 AND template_key ~ '^[a-z][a-z0-9_]*(\.[a-z0-9][a-z0-9_-]*)+$'),
  channel               text        NOT NULL CHECK (channel IN ('in_app', 'email', 'whatsapp', 'sms', 'push')),
  language              text        NOT NULL DEFAULT 'en' CHECK (language ~ '^[a-z]{2}(_[A-Z]{2})?$'),
  subject               text        CHECK (subject IS NULL OR (char_length(subject) BETWEEN 1 AND 200 AND subject !~ '[\r\n]')),
  body                  text        CHECK (body IS NULL OR char_length(body) BETWEEN 1 AND 5000),
  whatsapp_template_id  uuid        REFERENCES communications.whatsapp_template (id),
  dlt_template_id       text,
  dlt_status            text        CHECK (dlt_status IS NULL OR dlt_status IN ('pending', 'approved', 'rejected')),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz,
  version               integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  -- A platform default has neither tenant nor property; an override has both.
  CONSTRAINT notification_template_scope CHECK ((tenant_id IS NULL) = (property_id IS NULL)),
  CONSTRAINT notification_template_content CHECK (
    CASE channel
      WHEN 'whatsapp' THEN whatsapp_template_id IS NOT NULL AND subject IS NULL AND body IS NULL
      WHEN 'email' THEN whatsapp_template_id IS NULL AND subject IS NOT NULL AND body IS NOT NULL
      WHEN 'in_app' THEN whatsapp_template_id IS NULL AND subject IS NOT NULL AND body IS NOT NULL
                         AND char_length(body) <= 1000
      ELSE whatsapp_template_id IS NULL AND body IS NOT NULL
    END)
);
-- One live row per scope, key, channel and language (defaults: NULL tenant and property compare equal).
CREATE UNIQUE INDEX notification_template_scope_key
  ON communications.notification_template (tenant_id, property_id, template_key, channel, language) NULLS NOT DISTINCT
  WHERE deleted_at IS NULL;
CREATE INDEX notification_template_property_idx
  ON communications.notification_template (tenant_id, property_id) WHERE deleted_at IS NULL;

-- ---------- Row-level security (ADR-0004) ----------
ALTER TABLE communications.notification_template ENABLE ROW LEVEL SECURITY;
ALTER TABLE communications.notification_template FORCE ROW LEVEL SECURITY;
ALTER TABLE communications.whatsapp_template ENABLE ROW LEVEL SECURITY;
ALTER TABLE communications.whatsapp_template FORCE ROW LEVEL SECURITY;

-- Reads: the tenant's own rows; the platform defaults for any transaction with a tenant, or in platform scope. No context: none.
CREATE POLICY tenant_read ON communications.notification_template FOR SELECT
  USING (
    tenant_id = platform.current_tenant_id()
    OR (tenant_id IS NULL AND (platform.current_tenant_id() IS NOT NULL OR platform.is_platform_scope()))
  );
-- Writes: own tenant rows; platform defaults only in platform scope (a tenant never writes a default).
CREATE POLICY tenant_insert ON communications.notification_template FOR INSERT
  WITH CHECK (tenant_id = platform.current_tenant_id() OR (tenant_id IS NULL AND platform.is_platform_scope()));
CREATE POLICY tenant_update ON communications.notification_template FOR UPDATE
  USING (tenant_id = platform.current_tenant_id() OR (tenant_id IS NULL AND platform.is_platform_scope()))
  WITH CHECK (tenant_id = platform.current_tenant_id() OR (tenant_id IS NULL AND platform.is_platform_scope()));
-- Property narrowing (ADR-0004): with a property in context, another property's overrides are invisible and unwritable.
CREATE POLICY property_scope ON communications.notification_template AS RESTRICTIVE
  USING (property_id IS NULL OR platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (property_id IS NULL OR platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

CREATE POLICY tenant_read ON communications.whatsapp_template FOR SELECT
  USING (
    tenant_id = platform.current_tenant_id()
    OR (tenant_id IS NULL AND (platform.current_tenant_id() IS NOT NULL OR platform.is_platform_scope()))
  );
CREATE POLICY platform_insert ON communications.whatsapp_template FOR INSERT
  WITH CHECK (tenant_id IS NULL AND platform.is_platform_scope());
CREATE POLICY platform_update ON communications.whatsapp_template FOR UPDATE
  USING (tenant_id IS NULL AND platform.is_platform_scope())
  WITH CHECK (tenant_id IS NULL AND platform.is_platform_scope());

-- Rows are soft deleted (overrides) or kept (mappings): no DELETE for the runtime role. Reporting has no access (0113 note).
REVOKE DELETE ON communications.notification_template, communications.whatsapp_template FROM ps_app;
REVOKE ALL ON communications.notification_template, communications.whatsapp_template FROM ps_readonly;
