-- 0138_communications_announcements: announcements, their attachments and their recipients (COM-04, BR-COM-02, BR-COM-05,
-- OQ-326, OQ-327, OQ-335, OQ-336; I7 slice 7, I7.md "Announcements (COM-04)"). Runs as ps_migrator. Touches only the
-- `communications` schema. Forward only.
--
-- An announcement is the property's own text (title, body) with one audience spec (ids and codes only, never a person) and its
-- channels. Its state follows the OQ-335 machine (draft -> scheduled | sending | cancelled; scheduled -> sending | cancelled;
-- sending -> sent); it is never deleted. Its recipients are resolved when sending starts and written once each
-- (announcement, member); `notified_at` is the fan-out's resume point. Member, structure node and unit type ids of other
-- contexts are UUIDs without FK (CLAUDE.md section 5). Attachment storage keys are UUIDs only (CLAUDE.md section 7).

-- ---------- COM-04: the announcement ----------
CREATE TABLE communications.announcement (
  id                      uuid        PRIMARY KEY,
  tenant_id               uuid        NOT NULL,
  property_id             uuid        NOT NULL,
  title                   text        NOT NULL CHECK (char_length(title) BETWEEN 1 AND 150 AND title !~ '[\r\n]'),
  body                    text        NOT NULL CHECK (char_length(body) BETWEEN 1 AND 5000),
  -- OQ-327: exactly one kind; the lists are bounded and validated by the domain (parseAudienceSpec).
  audience                jsonb       NOT NULL CHECK (
    jsonb_typeof(audience) = 'object'
    AND audience ->> 'kind' IN ('property', 'structure_nodes', 'unit_types', 'occupancy_types', 'defaulters', 'members')
    AND pg_column_size(audience) <= 65536
  ),
  channels                text[]      NOT NULL CHECK (
    cardinality(channels) BETWEEN 1 AND 3 AND channels <@ ARRAY['in_app', 'email', 'whatsapp']::text[]
  ),
  status                  text        NOT NULL DEFAULT 'draft'
    CHECK (status IN ('draft', 'scheduled', 'sending', 'sent', 'cancelled')),
  scheduled_at            timestamptz,
  send_started_at         timestamptz,
  sent_at                 timestamptz,
  cancelled_at            timestamptz,
  recipients_resolved_at  timestamptz,
  recipient_count         integer     CHECK (recipient_count >= 0),
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  created_by              uuid,
  updated_by              uuid,
  deleted_at              timestamptz CHECK (deleted_at IS NULL),
  version                 integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT announcement_scheduled_at CHECK (status <> 'scheduled' OR scheduled_at IS NOT NULL),
  CONSTRAINT announcement_started_at CHECK (status NOT IN ('sending', 'sent') OR send_started_at IS NOT NULL),
  CONSTRAINT announcement_sent_at CHECK (status <> 'sent' OR (sent_at IS NOT NULL AND recipients_resolved_at IS NOT NULL)),
  CONSTRAINT announcement_cancelled_at CHECK (status <> 'cancelled' OR cancelled_at IS NOT NULL),
  CONSTRAINT announcement_resolved_count CHECK ((recipients_resolved_at IS NULL) = (recipient_count IS NULL))
);
-- API-08: the staff list, newest first (UUID v7 ids are time-ordered).
CREATE INDEX announcement_list_idx ON communications.announcement (tenant_id, property_id, id DESC);
-- The tenant job's reads: due scheduled ones, and sending ones without progress.
CREATE INDEX announcement_due_idx ON communications.announcement (tenant_id, property_id, scheduled_at)
  WHERE status = 'scheduled';
CREATE INDEX announcement_sending_idx ON communications.announcement (tenant_id, property_id, updated_at)
  WHERE status = 'sending';

-- ---------- OQ-326: at most 3 files (PDF, PNG, JPEG, 5 MB each), counted once confirmed ----------
CREATE TABLE communications.announcement_attachment (
  id               uuid        PRIMARY KEY,
  tenant_id        uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  announcement_id  uuid        NOT NULL REFERENCES communications.announcement (id),
  storage_key      text        NOT NULL UNIQUE CHECK (
    storage_key ~ '^announcements/[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}/[0-9a-f-]{36}$'
  ),
  file_name        text        NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 120 AND file_name !~ '[/\\\r\n]'),
  content_type     text        NOT NULL CHECK (content_type IN ('application/pdf', 'image/png', 'image/jpeg')),
  size_bytes       integer     NOT NULL CHECK (size_bytes BETWEEN 1 AND 5242880),
  confirmed_at     timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  deleted_at       timestamptz CHECK (deleted_at IS NULL),
  version          integer     NOT NULL DEFAULT 1 CHECK (version >= 1)
);
CREATE INDEX announcement_attachment_announcement_idx
  ON communications.announcement_attachment (tenant_id, announcement_id, created_at, id);

-- ---------- BR-COM-02: one recipient per (announcement, member); notified_at is the fan-out's resume point ----------
CREATE TABLE communications.announcement_recipient (
  id               uuid        PRIMARY KEY,
  tenant_id        uuid        NOT NULL,
  property_id      uuid        NOT NULL,
  announcement_id  uuid        NOT NULL REFERENCES communications.announcement (id),
  member_id        uuid        NOT NULL,
  notified_at      timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  updated_by       uuid,
  deleted_at       timestamptz CHECK (deleted_at IS NULL),
  version          integer     NOT NULL DEFAULT 1 CHECK (version >= 1),
  CONSTRAINT announcement_recipient_once UNIQUE (tenant_id, announcement_id, member_id)
);
-- The fan-out's chunks: the pending recipients of one announcement, ascending by member.
CREATE INDEX announcement_recipient_pending_idx
  ON communications.announcement_recipient (tenant_id, announcement_id, member_id) WHERE notified_at IS NULL;
-- COM-04 /me: the announcements of a member, newest first.
CREATE INDEX announcement_recipient_member_idx
  ON communications.announcement_recipient (tenant_id, member_id, announcement_id DESC);

-- ---------- Row-level security (ADR-0004): fail closed when app.tenant_id is unset ----------
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['announcement', 'announcement_attachment', 'announcement_recipient'] LOOP
    EXECUTE format('ALTER TABLE communications.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE communications.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON communications.%I USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t);
    EXECUTE format(
      'CREATE POLICY property_scope ON communications.%I AS RESTRICTIVE USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id()) WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())', t);
  END LOOP;
END
$$;

-- The runtime role never deletes (an announcement is cancelled, never removed). No access for reporting or the system role
-- (0113): the tenant job's parent only enumerates tenants (ADR-0006); every write runs on ps_app under the tenant's RLS.
REVOKE DELETE ON communications.announcement, communications.announcement_attachment,
  communications.announcement_recipient FROM ps_app;
REVOKE ALL ON communications.announcement, communications.announcement_attachment,
  communications.announcement_recipient FROM ps_readonly;
REVOKE ALL ON communications.announcement, communications.announcement_attachment,
  communications.announcement_recipient FROM ps_system;
