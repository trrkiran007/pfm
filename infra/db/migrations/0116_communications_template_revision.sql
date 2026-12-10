-- 0116_communications_template_revision: append-only revisions of the notification templates (COM-05; owner ruling R7 / OQ-349,
-- 2026-12-10). I7 slice 1 fix pass. Runs as ps_migrator. Touches only the `communications` schema. Forward only.
--
-- Every create, edit and reset of a template, and every platform default a migration loads, writes one revision in the same
-- transaction. A message (slice 3) names the revision it was rendered from, so an in-app item renders on read from the exact
-- text it was sent with (ADR-0018, I7.md "Templates and rendering"). Rows are never updated or deleted by the runtime role.
--
-- Platform revisions (tenant and property NULL) follow the NULL-tenant platform-row pattern of the ADR-0004 addendum (I7):
-- both NULL or both set; SELECT needs a tenant or platform scope (no context reads none); platform rows are written only in
-- platform scope (in practice by a data migration); no DELETE; never referenced across schemas; covered by the isolation suite.

CREATE TABLE communications.notification_template_revision (
  id                    uuid        PRIMARY KEY,
  tenant_id             uuid,
  property_id           uuid,
  template_id           uuid        NOT NULL REFERENCES communications.notification_template (id),
  template_version      integer     NOT NULL CHECK (template_version >= 1),
  template_key          text        NOT NULL CHECK (char_length(template_key) <= 100 AND template_key ~ '^[a-z][a-z0-9_]*(\.[a-z0-9][a-z0-9_-]*)+$'),
  channel               text        NOT NULL CHECK (channel IN ('in_app', 'email', 'whatsapp', 'sms', 'push')),
  language              text        NOT NULL CHECK (language ~ '^[a-z]{2}(_[A-Z]{2})?$'),
  subject               text,
  body                  text,
  whatsapp_template_id  uuid        REFERENCES communications.whatsapp_template (id),
  change                text        NOT NULL CHECK (change IN ('loaded', 'created', 'edited', 'reset')),
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz CHECK (deleted_at IS NULL),
  version               integer     NOT NULL DEFAULT 1 CHECK (version = 1),
  CONSTRAINT notification_template_revision_scope CHECK ((tenant_id IS NULL) = (property_id IS NULL)),
  CONSTRAINT notification_template_revision_once UNIQUE (template_id, template_version)
);
CREATE INDEX notification_template_revision_property_idx
  ON communications.notification_template_revision (tenant_id, property_id);

-- ---------- Row-level security (ADR-0004 and its I7 addendum) ----------
ALTER TABLE communications.notification_template_revision ENABLE ROW LEVEL SECURITY;
ALTER TABLE communications.notification_template_revision FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_read ON communications.notification_template_revision FOR SELECT
  USING (
    tenant_id = platform.current_tenant_id()
    OR (tenant_id IS NULL AND (platform.current_tenant_id() IS NOT NULL OR platform.is_platform_scope()))
  );
CREATE POLICY tenant_insert ON communications.notification_template_revision FOR INSERT
  WITH CHECK (tenant_id = platform.current_tenant_id() OR (tenant_id IS NULL AND platform.is_platform_scope()));
CREATE POLICY property_scope ON communications.notification_template_revision AS RESTRICTIVE
  USING (property_id IS NULL OR platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (property_id IS NULL OR platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

-- Append-only for the runtime role; no access for reporting or the system role (0113, 0115).
REVOKE UPDATE, DELETE ON communications.notification_template_revision FROM ps_app;
REVOKE ALL ON communications.notification_template_revision FROM ps_readonly;
REVOKE ALL ON communications.notification_template_revision FROM ps_system;
