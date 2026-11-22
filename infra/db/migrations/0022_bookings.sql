-- 0022_bookings: amenities catalogue and bookings (AMN-01..09, BKG-01..11, BR-BKG-01/02; ADR-0002, ADR-0007).
-- Runs as ps_migrator. Touches only the `bookings` schema. btree_gist is installed by 0001.
-- Cross-context references (unit, member, account, structure node) are plain UUIDs without foreign keys
-- (CLAUDE.md section 5). Intra-context references are composite keys (tenant, property, id) (BR-ACC-01).

CREATE SCHEMA bookings;
GRANT USAGE ON SCHEMA bookings TO ps_app, ps_system;
-- Reporting reads published rpt_* views only (CLAUDE.md section 5); no direct table access.
ALTER DEFAULT PRIVILEGES FOR ROLE ps_migrator IN SCHEMA bookings REVOKE ALL ON TABLES FROM ps_readonly;

-- ---------- Amenities catalogue (AMN-01, AMN-02, AMN-05..07, AMN-13) ----------
CREATE TABLE bookings.amenity (
  id                  uuid        PRIMARY KEY,
  tenant_id           uuid        NOT NULL,
  property_id         uuid        NOT NULL,
  name                text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  category            text        NOT NULL CHECK (char_length(category) BETWEEN 1 AND 60),
  description         text        CHECK (description IS NULL OR char_length(description) <= 2000),
  location_text       text        CHECK (location_text IS NULL OR char_length(location_text) <= 200),
  capacity            integer     NOT NULL CHECK (capacity BETWEEN 1 AND 500),
  rules_text          text        CHECK (rules_text IS NULL OR char_length(rules_text) <= 4000),
  status              text        NOT NULL CHECK (status IN ('active', 'under_maintenance', 'hidden')),
  mode                text        NOT NULL CHECK (mode IN ('exclusive', 'shared')),
  approval_mode       text        NOT NULL CHECK (approval_mode IN ('auto_confirm', 'staff_approval')),
  slot_minutes        integer     NOT NULL CHECK (slot_minutes BETWEEN 15 AND 1440 AND slot_minutes % 5 = 0),
  buffer_minutes      integer     NOT NULL DEFAULT 0 CHECK (buffer_minutes BETWEEN 0 AND 240 AND buffer_minutes % 5 = 0),
  -- AMN-13: a node of the property-registry context. Validated by the application through its published query.
  structure_node_id   uuid,
  photos              jsonb       NOT NULL DEFAULT '[]'::jsonb
                        CHECK (jsonb_typeof(photos) = 'array' AND jsonb_array_length(photos) <= 10),
  eligibility         jsonb       NOT NULL,
  limits              jsonb       NOT NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  created_by          uuid,
  updated_by          uuid,
  deleted_at          timestamptz,
  version             integer     NOT NULL DEFAULT 1,
  CHECK (mode = 'shared' OR capacity = 1),
  UNIQUE (tenant_id, property_id, id)
);
CREATE UNIQUE INDEX amenity_name_per_property ON bookings.amenity (property_id, lower(name)) WHERE deleted_at IS NULL;
CREATE INDEX amenity_property_status_idx ON bookings.amenity (property_id, status);

-- AMN-03: weekly opening windows. Windows of one weekday never overlap (half-open ranges, so touching is fine).
CREATE TABLE bookings.amenity_schedule (
  id            uuid        PRIMARY KEY,
  tenant_id     uuid        NOT NULL,
  property_id   uuid        NOT NULL,
  amenity_id    uuid        NOT NULL,
  weekday       smallint    NOT NULL CHECK (weekday BETWEEN 1 AND 7),
  open_minute   smallint    NOT NULL CHECK (open_minute BETWEEN 0 AND 1439),
  close_minute  smallint    NOT NULL CHECK (close_minute BETWEEN 1 AND 1440),
  created_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  CHECK (open_minute < close_minute),
  CONSTRAINT amenity_schedule_amenity_same_property
    FOREIGN KEY (tenant_id, property_id, amenity_id) REFERENCES bookings.amenity (tenant_id, property_id, id),
  CONSTRAINT amenity_schedule_no_overlap
    EXCLUDE USING gist (tenant_id WITH =, amenity_id WITH =, weekday WITH =, int4range(open_minute, close_minute) WITH &&)
);

-- AMN-03 / AMN-09: blackout periods. `closure` marks maintenance closures (slice 4); they are never deleted.
CREATE TABLE bookings.amenity_blackout (
  id           uuid        PRIMARY KEY,
  tenant_id    uuid        NOT NULL,
  property_id  uuid        NOT NULL,
  amenity_id   uuid        NOT NULL,
  period       tstzrange   NOT NULL CHECK (NOT isempty(period) AND lower_inc(period) AND NOT upper_inc(period)),
  reason       text        NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 300),
  closure      boolean     NOT NULL DEFAULT false,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_by   uuid,
  version      integer     NOT NULL DEFAULT 1,
  CONSTRAINT amenity_blackout_amenity_same_property
    FOREIGN KEY (tenant_id, property_id, amenity_id) REFERENCES bookings.amenity (tenant_id, property_id, id)
);
CREATE INDEX amenity_blackout_period_idx ON bookings.amenity_blackout USING gist (amenity_id, period);

-- AMN-04: price rules. One standard rate per amenity, optional peak and weekend rates, and the deposit on the
-- standard row. Amounts are integer paise (BR-MNY-01).
CREATE TABLE bookings.amenity_price_rule (
  id            uuid        PRIMARY KEY,
  tenant_id     uuid        NOT NULL,
  property_id   uuid        NOT NULL,
  amenity_id    uuid        NOT NULL,
  kind          text        NOT NULL CHECK (kind IN ('standard', 'peak', 'weekend')),
  basis         text        NOT NULL CHECK (basis IN ('free', 'per_slot', 'per_hour', 'per_head')),
  amount_minor  bigint      NOT NULL CHECK (amount_minor BETWEEN 0 AND 1000000000),
  deposit_minor bigint      NOT NULL DEFAULT 0 CHECK (deposit_minor BETWEEN 0 AND 1000000000),
  weekdays      smallint[],
  from_minute   smallint    CHECK (from_minute IS NULL OR from_minute BETWEEN 0 AND 1439),
  to_minute     smallint    CHECK (to_minute IS NULL OR to_minute BETWEEN 1 AND 1440),
  currency      char(3)     NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  updated_by    uuid,
  version       integer     NOT NULL DEFAULT 1,
  CHECK ((kind = 'peak') = (weekdays IS NOT NULL AND from_minute IS NOT NULL AND to_minute IS NOT NULL)),
  CHECK (kind <> 'peak' OR from_minute < to_minute),
  CHECK (kind = 'standard' OR deposit_minor = 0),
  CHECK (basis <> 'free' OR amount_minor = 0),
  UNIQUE (amenity_id, kind),
  CONSTRAINT amenity_price_rule_amenity_same_property
    FOREIGN KEY (tenant_id, property_id, amenity_id) REFERENCES bookings.amenity (tenant_id, property_id, id)
);

-- AMN-08: refund tiers, validated by the domain (ordered, non-increasing refunds).
CREATE TABLE bookings.cancellation_policy (
  id           uuid        PRIMARY KEY,
  tenant_id    uuid        NOT NULL,
  property_id  uuid        NOT NULL,
  amenity_id   uuid        NOT NULL UNIQUE,
  tiers        jsonb       NOT NULL CHECK (jsonb_typeof(tiers) = 'array' AND jsonb_array_length(tiers) BETWEEN 1 AND 10),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_by   uuid,
  version      integer     NOT NULL DEFAULT 1,
  CONSTRAINT cancellation_policy_amenity_same_property
    FOREIGN KEY (tenant_id, property_id, amenity_id) REFERENCES bookings.amenity (tenant_id, property_id, id)
);

-- ---------- Bookings (BKG-01..11, BR-BKG-01) ----------
CREATE TABLE bookings.booking (
  id                uuid        PRIMARY KEY,
  tenant_id         uuid        NOT NULL,
  property_id       uuid        NOT NULL,
  amenity_id        uuid        NOT NULL,
  unit_id           uuid,                     -- property-registry reference (no foreign key)
  member_id         uuid        NOT NULL,     -- residency reference (no foreign key)
  account_id        uuid,                     -- receivables reference, filled from I4/I6 (no foreign key)
  starts_at         timestamptz NOT NULL,
  ends_at           timestamptz NOT NULL,
  -- Start to end plus the buffer snapshot (BR-BKG-01 "buffers included", BR-BKG-08 snapshot).
  blocked_during    tstzrange   NOT NULL,
  head_count        integer     NOT NULL CHECK (head_count >= 1),
  exclusive         boolean     NOT NULL,     -- mode snapshot: a partial constraint cannot read the amenity
  status            text        NOT NULL CHECK (status IN (
                      'held', 'pending_approval', 'confirmed', 'checked_in', 'completed', 'no_show',
                      'cancelled', 'rejected', 'expired')),
  fee_minor         bigint      NOT NULL DEFAULT 0 CHECK (fee_minor >= 0),
  tax_minor         bigint      NOT NULL DEFAULT 0 CHECK (tax_minor >= 0),
  deposit_minor     bigint      NOT NULL DEFAULT 0 CHECK (deposit_minor >= 0),
  refund_minor      bigint      NOT NULL DEFAULT 0 CHECK (refund_minor >= 0),
  currency          char(3)     NOT NULL DEFAULT 'INR' CHECK (currency = 'INR'),
  terms_snapshot    jsonb,
  hold_expires_at   timestamptz,
  created_by_kind   text        NOT NULL CHECK (created_by_kind IN ('consumer', 'staff')),
  decided_at        timestamptz,
  decided_by        uuid,
  decision_reason   text        CHECK (decision_reason IS NULL OR char_length(decision_reason) <= 300),
  cancelled_at      timestamptz,
  cancelled_by      uuid,
  cancel_initiator  text        CHECK (cancel_initiator IS NULL OR cancel_initiator IN ('consumer', 'staff', 'property', 'maintenance')),
  cancel_reason     text        CHECK (cancel_reason IS NULL OR char_length(cancel_reason) <= 300),
  checked_in_at     timestamptz,
  completed_at      timestamptz,
  no_show_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  version           integer     NOT NULL DEFAULT 1,
  CHECK (ends_at > starts_at),
  CHECK (lower(blocked_during) = starts_at AND upper(blocked_during) >= ends_at),
  CHECK (NOT exclusive OR head_count = 1),
  CHECK (status <> 'held' OR hold_expires_at IS NOT NULL),
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT booking_amenity_same_property
    FOREIGN KEY (tenant_id, property_id, amenity_id) REFERENCES bookings.amenity (tenant_id, property_id, id),
  -- BR-BKG-01: no two exclusive held, pending or confirmed bookings of one amenity overlap, buffers included.
  CONSTRAINT booking_exclusive_no_overlap
    EXCLUDE USING gist (tenant_id WITH =, amenity_id WITH =, blocked_during WITH &&)
    WHERE (exclusive AND status IN ('held', 'pending_approval', 'confirmed'))
);
CREATE INDEX booking_amenity_start_idx ON bookings.booking (amenity_id, starts_at);
CREATE INDEX booking_property_start_idx ON bookings.booking (property_id, starts_at);
CREATE INDEX booking_status_idx ON bookings.booking (property_id, status);

-- BKG-10 / BR-BKG-10: reminders due 24 h and 2 h before start (offsets configurable per property). The worker
-- re-checks the booking status at send time, so a cancelled booking gets none.
CREATE TABLE bookings.booking_reminder (
  id            uuid        PRIMARY KEY,
  tenant_id     uuid        NOT NULL,
  property_id   uuid        NOT NULL,
  booking_id    uuid        NOT NULL,
  offset_hours  smallint    NOT NULL CHECK (offset_hours BETWEEN 1 AND 168),
  due_at        timestamptz NOT NULL,
  sent_at       timestamptz,
  cancelled_at  timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (booking_id, offset_hours),
  CONSTRAINT booking_reminder_booking_same_property
    FOREIGN KEY (tenant_id, property_id, booking_id) REFERENCES bookings.booking (tenant_id, property_id, id)
);
CREATE INDEX booking_reminder_due_idx ON bookings.booking_reminder (due_at) WHERE sent_at IS NULL AND cancelled_at IS NULL;

-- Booking settings per property (BKG-10, BKG-11, BR-BKG-03): stored, with the BRD defaults.
CREATE TABLE bookings.property_setting (
  id                        uuid        PRIMARY KEY,
  tenant_id                 uuid        NOT NULL,
  property_id               uuid        NOT NULL,
  reminder_offsets_hours    smallint[]  NOT NULL DEFAULT '{24,2}',
  grace_minutes             integer     NOT NULL DEFAULT 30 CHECK (grace_minutes BETWEEN 0 AND 1440),
  hold_minutes              integer     NOT NULL DEFAULT 10 CHECK (hold_minutes BETWEEN 1 AND 60),
  created_at                timestamptz NOT NULL DEFAULT now(),
  updated_at                timestamptz NOT NULL DEFAULT now(),
  created_by                uuid,
  updated_by                uuid,
  version                   integer     NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, property_id)
);

-- ---------- Outbox / inbox / idempotency (ADR-0006, ADR-0007) ----------
CREATE TABLE bookings.outbox_event (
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
CREATE INDEX outbox_event_unpublished_idx ON bookings.outbox_event (id) WHERE published_at IS NULL;
GRANT SELECT, UPDATE ON bookings.outbox_event TO ps_system;

CREATE TABLE bookings.inbox_event (
  consumer      text        NOT NULL,
  event_id      uuid        NOT NULL,
  tenant_id     uuid        NOT NULL,
  processed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

CREATE TABLE bookings.idempotency_key (
  tenant_id     uuid        NOT NULL,
  key           text        NOT NULL,
  request_hash  text        NOT NULL,
  status_code   integer,
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

-- ---------- Row-level security (ADR-0004) ----------
-- Every table: tenant isolation plus a RESTRICTIVE property scope where a property_id exists.
DO $$
DECLARE
  t text;
  property_scoped text[] := ARRAY[
    'amenity', 'amenity_schedule', 'amenity_blackout', 'amenity_price_rule', 'cancellation_policy',
    'booking', 'booking_reminder', 'property_setting'];
  tenant_only text[] := ARRAY['outbox_event', 'inbox_event', 'idempotency_key'];
BEGIN
  FOREACH t IN ARRAY property_scoped || tenant_only LOOP
    EXECUTE format('ALTER TABLE bookings.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE bookings.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON bookings.%I USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t);
  END LOOP;
  FOREACH t IN ARRAY property_scoped LOOP
    EXECUTE format(
      'CREATE POLICY property_scope ON bookings.%I AS RESTRICTIVE USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id()) WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())', t);
  END LOOP;
END
$$;

-- Records with history are never deleted by the runtime role (CLAUDE.md section 6, BR-ACC-04). Schedules,
-- price rules, blackouts and reminders are configuration or derived data and keep DELETE.
REVOKE DELETE ON bookings.amenity, bookings.booking, bookings.cancellation_policy FROM ps_app;

-- Reporting has no access to this context in I3 (its published queries go through the application layer).
REVOKE ALL ON ALL TABLES IN SCHEMA bookings FROM ps_readonly;
