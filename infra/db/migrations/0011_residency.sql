-- 0011_residency: residency context (MEM-01..09, BR-ACC-04, IAM-04/OQ-23, MEM-07; ADR-0002, ADR-0004, ADR-0006).
-- Runs as ps_migrator. Touches only the `residency` schema (plus btree_gist from 0001).
-- Members and occupancies reference units by id only: unit existence is checked through the registry port.

CREATE SCHEMA residency;
GRANT USAGE ON SCHEMA residency TO ps_app, ps_system;
ALTER DEFAULT PRIVILEGES FOR ROLE ps_migrator IN SCHEMA residency REVOKE ALL ON TABLES FROM ps_readonly;

-- ---------- Members (MEM-01, MEM-04, MEM-09) ----------
CREATE TABLE residency.member (
  id                 uuid        PRIMARY KEY,
  tenant_id          uuid        NOT NULL,
  property_id        uuid        NOT NULL,
  name               text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  mobile             text        CHECK (mobile IS NULL OR mobile ~ '^\+[1-9][0-9]{7,14}$'),
  email              text        CHECK (email IS NULL OR char_length(email) <= 254),
  preferred_language text        NOT NULL DEFAULT 'en',
  notification_prefs jsonb       NOT NULL DEFAULT '{"email": true, "sms": false, "push": true}'::jsonb
                                 CHECK (jsonb_typeof(notification_prefs) = 'object'),
  member_no          text        CHECK (member_no IS NULL OR char_length(member_no) BETWEEN 1 AND 20),
  status             text        NOT NULL CHECK (status IN ('invited', 'active', 'suspended', 'archived')),
  user_id            uuid,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  updated_by         uuid,
  version            integer     NOT NULL DEFAULT 1,
  CHECK (mobile IS NOT NULL OR email IS NOT NULL)
);
-- MEM-04: member numbers unique per property. MEM-01/MEM-05: a mobile or email belongs to one member per property.
CREATE UNIQUE INDEX member_no_per_property ON residency.member (property_id, member_no) WHERE member_no IS NOT NULL;
CREATE UNIQUE INDEX member_mobile_per_property ON residency.member (property_id, mobile) WHERE mobile IS NOT NULL;
CREATE UNIQUE INDEX member_email_per_property ON residency.member (property_id, lower(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX member_user_per_property ON residency.member (property_id, user_id) WHERE user_id IS NOT NULL;

-- ---------- Occupancy (MEM-02, MEM-03, MEM-06) ----------
CREATE TABLE residency.occupancy (
  id           uuid        PRIMARY KEY,
  tenant_id    uuid        NOT NULL,
  property_id  uuid        NOT NULL,
  unit_id      uuid        NOT NULL,
  member_id    uuid        NOT NULL REFERENCES residency.member (id),
  type         text        NOT NULL CHECK (type IN ('owner', 'tenant_occupant', 'family', 'lessee')),
  start_date   date        NOT NULL,
  end_date     date,
  is_primary   boolean     NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_by   uuid,
  version      integer     NOT NULL DEFAULT 1,
  CHECK (end_date IS NULL OR end_date > start_date),
  CHECK (NOT (is_primary AND type = 'family'))
);
-- MEM-03: at most one primary billing contact per unit at any date. Periods are half-open [start, end).
ALTER TABLE residency.occupancy ADD CONSTRAINT occupancy_one_primary_per_unit EXCLUDE USING gist (
  unit_id WITH =,
  daterange(start_date, end_date, '[)') WITH &&
) WHERE (is_primary);
CREATE INDEX occupancy_member_idx ON residency.occupancy (member_id);
CREATE INDEX occupancy_unit_idx ON residency.occupancy (property_id, unit_id);

-- ---------- Property-scoped residency settings (MEM-07 approval default) ----------
CREATE TABLE residency.property_setting (
  tenant_id    uuid        NOT NULL,
  property_id  uuid        NOT NULL,
  key          text        NOT NULL CHECK (key IN ('family_invites_require_approval')),
  value        jsonb       NOT NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  updated_by   uuid,
  PRIMARY KEY (property_id, key)
);

-- ---------- Join codes and requests (IAM-04, OQ-23) ----------
CREATE TABLE residency.join_code (
  id           uuid        PRIMARY KEY,
  tenant_id    uuid        NOT NULL,
  property_id  uuid        NOT NULL,
  code         text        NOT NULL CHECK (code ~ '^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{10,32}$'),
  status       text        NOT NULL CHECK (status IN ('active', 'disabled')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  version      integer     NOT NULL DEFAULT 1
);
-- One active code per property; a rotated-out code is removed from the lookup below.
CREATE UNIQUE INDEX join_code_active_per_property ON residency.join_code (property_id) WHERE status = 'active';

-- Narrow global lookup for a signed-in user submitting a join request before any tenant is chosen
-- (ADR-0004): code → tenant and property, nothing else. Only the trigger below writes it, as the owner.
CREATE TABLE residency.join_code_lookup (
  code         text  PRIMARY KEY,
  join_code_id uuid  NOT NULL UNIQUE,
  tenant_id    uuid  NOT NULL,
  property_id  uuid  NOT NULL
);
GRANT SELECT ON residency.join_code_lookup TO ps_app;

CREATE FUNCTION residency.sync_join_code_lookup() RETURNS trigger
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = residency, pg_temp
  AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.code <> NEW.code OR NEW.status <> 'active' THEN
    DELETE FROM residency.join_code_lookup WHERE join_code_id = OLD.id;
  END IF;
  IF TG_OP <> 'DELETE' AND NEW.status = 'active' THEN
    INSERT INTO residency.join_code_lookup (code, join_code_id, tenant_id, property_id)
    VALUES (NEW.code, NEW.id, NEW.tenant_id, NEW.property_id)
    ON CONFLICT (join_code_id) DO UPDATE SET code = EXCLUDED.code;
  END IF;
  RETURN NULL;
END
$$;
CREATE TRIGGER join_code_lookup_sync AFTER INSERT OR UPDATE OR DELETE ON residency.join_code
  FOR EACH ROW EXECUTE FUNCTION residency.sync_join_code_lookup();

CREATE TABLE residency.join_request (
  id                uuid        PRIMARY KEY,
  tenant_id         uuid        NOT NULL,
  property_id       uuid        NOT NULL,
  user_id           uuid        NOT NULL,
  join_code_id      uuid        NOT NULL REFERENCES residency.join_code (id),
  unit_code         text        NOT NULL CHECK (char_length(unit_code) BETWEEN 1 AND 40),
  name              text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  mobile            text,
  email             text,
  status            text        NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  rejection_reason  text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  decided_by        uuid,
  version           integer     NOT NULL DEFAULT 1,
  CHECK ((status = 'rejected') = (rejection_reason IS NOT NULL)),
  CHECK (mobile IS NOT NULL OR email IS NOT NULL)
);
-- A user has at most one pending request per property (rate limit and duplicate guard).
CREATE UNIQUE INDEX join_request_pending_per_user ON residency.join_request (property_id, user_id) WHERE status = 'pending';

-- ---------- Family invitations (MEM-07, flag mem.family_invites) ----------
CREATE TABLE residency.family_invitation (
  id                   uuid        PRIMARY KEY,
  tenant_id            uuid        NOT NULL,
  property_id          uuid        NOT NULL,
  unit_id              uuid        NOT NULL,
  invited_by_member_id uuid        NOT NULL REFERENCES residency.member (id),
  invitee_name         text        NOT NULL CHECK (char_length(invitee_name) BETWEEN 1 AND 120),
  invitee_mobile       text,
  invitee_email        text,
  status               text        NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at           timestamptz NOT NULL DEFAULT now(),
  updated_at           timestamptz NOT NULL DEFAULT now(),
  decided_by           uuid,
  version              integer     NOT NULL DEFAULT 1,
  CHECK (invitee_mobile IS NOT NULL OR invitee_email IS NOT NULL)
);

-- ---------- Outbox / inbox / idempotency (ADR-0006) ----------
CREATE TABLE residency.outbox_event (
  id            uuid        PRIMARY KEY,
  tenant_id     uuid        NOT NULL,
  property_id   uuid,
  type          text        NOT NULL,
  aggregate_id  uuid        NOT NULL,
  payload       jsonb       NOT NULL,
  traceparent   text,
  occurred_at   timestamptz NOT NULL,
  published_at  timestamptz,
  attempts      integer     NOT NULL DEFAULT 0,
  last_error    text
);
CREATE INDEX outbox_event_unpublished_idx ON residency.outbox_event (id) WHERE published_at IS NULL;
GRANT SELECT, UPDATE ON residency.outbox_event TO ps_system;

CREATE TABLE residency.inbox_event (
  consumer      text        NOT NULL,
  event_id      uuid        NOT NULL,
  tenant_id     uuid        NOT NULL,
  processed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

CREATE TABLE residency.idempotency_key (
  tenant_id     uuid        NOT NULL,
  key           text        NOT NULL,
  request_hash  text        NOT NULL,
  status_code   integer,
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

-- ---------- Row-level security (ADR-0004) ----------
DO $$
DECLARE
  t text;
  property_scoped text[] := ARRAY['member', 'occupancy', 'property_setting', 'join_code', 'join_request', 'family_invitation'];
  tenant_only text[] := ARRAY['outbox_event', 'inbox_event', 'idempotency_key'];
BEGIN
  FOREACH t IN ARRAY property_scoped || tenant_only LOOP
    EXECUTE format('ALTER TABLE residency.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE residency.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON residency.%I USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t);
  END LOOP;
  FOREACH t IN ARRAY property_scoped LOOP
    EXECUTE format(
      'CREATE POLICY property_scope ON residency.%I AS RESTRICTIVE USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id()) WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())', t);
  END LOOP;
END
$$;

-- BR-ACC-04: members, occupancies and requests with history are never deleted by the runtime role.
REVOKE DELETE ON residency.member, residency.occupancy, residency.join_request, residency.family_invitation FROM ps_app;

-- Reporting has no access to this context (published queries go through the application layer).
REVOKE ALL ON ALL TABLES IN SCHEMA residency FROM ps_readonly;
