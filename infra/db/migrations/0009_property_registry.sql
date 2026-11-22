-- 0009_property_registry: property registry and parking context (PRP-01..14, PRK-01..08; ADR-0002, ADR-0004).
-- Runs as ps_migrator. Touches only the `property_registry` schema. Areas are integer hundredths.

CREATE SCHEMA property_registry;
GRANT USAGE ON SCHEMA property_registry TO ps_app, ps_system;
-- Reporting reads published rpt_* views only (CLAUDE.md section 5); no direct table access.
ALTER DEFAULT PRIVILEGES FOR ROLE ps_migrator IN SCHEMA property_registry REVOKE ALL ON TABLES FROM ps_readonly;

-- Custom attributes: at most ten keys per unit (PRP-02). A CHECK cannot hold a subquery, so a function.
CREATE FUNCTION property_registry.custom_attributes_ok(v jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  AS $$ SELECT jsonb_typeof(v) = 'object' AND (SELECT count(*) FROM jsonb_object_keys(v)) <= 10 $$;

-- ---------- Structure (PRP-01, PRP-09..13) ----------
CREATE TABLE property_registry.structure_level (
  id           uuid        PRIMARY KEY,
  tenant_id    uuid        NOT NULL,
  property_id  uuid        NOT NULL,
  level        smallint    NOT NULL CHECK (level BETWEEN 1 AND 6),
  name         text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_by   uuid,
  version      integer     NOT NULL DEFAULT 1,
  UNIQUE (property_id, level)
);

CREATE TABLE property_registry.structure_node (
  id            uuid        PRIMARY KEY,
  tenant_id     uuid        NOT NULL,
  property_id   uuid        NOT NULL,
  parent_id     uuid        REFERENCES property_registry.structure_node (id),
  level         smallint    NOT NULL CHECK (level BETWEEN 1 AND 6),
  name          text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  sort_index    integer,
  display_label text,
  kind          text        NOT NULL CHECK (kind IN ('basement', 'podium', 'residential_floor', 'amenity_floor', 'refuge_floor', 'terrace', 'other')),
  path          text        NOT NULL,
  area_x100     bigint      CHECK (area_x100 IS NULL OR area_x100 >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  created_by    uuid,
  updated_by    uuid,
  deleted_at    timestamptz,
  version       integer     NOT NULL DEFAULT 1,
  CHECK ((sort_index IS NULL) = (display_label IS NULL)),
  CHECK ((parent_id IS NULL) = (level = 1))
);
CREATE INDEX structure_node_property_path_idx ON property_registry.structure_node (property_id, path);

-- ---------- Unit types and units (PRP-02, PRP-03, PRP-05, PRP-14) ----------
CREATE TABLE property_registry.unit_type (
  id                    uuid        PRIMARY KEY,
  tenant_id             uuid        NOT NULL,
  property_id           uuid        NOT NULL,
  name                  text        NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  kind                  text        NOT NULL CHECK (kind IN ('flat', 'parking', 'other')),
  default_fee_plan_id   uuid,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),
  created_by            uuid,
  updated_by            uuid,
  deleted_at            timestamptz,
  version               integer     NOT NULL DEFAULT 1
);
CREATE UNIQUE INDEX unit_type_name_per_property ON property_registry.unit_type (property_id, lower(name));

CREATE TABLE property_registry.unit (
  id                uuid        PRIMARY KEY,
  tenant_id         uuid        NOT NULL,
  property_id       uuid        NOT NULL,
  code              text        NOT NULL CHECK (char_length(code) BETWEEN 1 AND 40),
  unit_type_id      uuid        NOT NULL REFERENCES property_registry.unit_type (id),
  structure_node_id uuid        REFERENCES property_registry.structure_node (id),
  area_x100         bigint      CHECK (area_x100 IS NULL OR area_x100 >= 0),
  area_uom          text        CHECK (area_uom IN ('sqft', 'sqm')),
  bedrooms          smallint    CHECK (bedrooms IS NULL OR bedrooms BETWEEN 0 AND 10),
  status            text        NOT NULL CHECK (status IN ('occupied', 'vacant', 'blocked')),
  custom_attributes jsonb       NOT NULL DEFAULT '{}'::jsonb CHECK (property_registry.custom_attributes_ok(custom_attributes)),
  parent_unit_id    uuid        REFERENCES property_registry.unit (id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  version           integer     NOT NULL DEFAULT 1,
  CHECK ((area_x100 IS NULL) = (area_uom IS NULL)),
  CHECK (parent_unit_id IS NULL OR parent_unit_id <> id)
);
-- PRP-05: unit codes are unique within a property, case-insensitively.
CREATE UNIQUE INDEX unit_code_per_property ON property_registry.unit (property_id, lower(code));
CREATE INDEX unit_structure_idx ON property_registry.unit (property_id, structure_node_id);

-- ---------- Parking (PRK-01..04) ----------
CREATE TABLE property_registry.parking_space (
  unit_id           uuid        PRIMARY KEY REFERENCES property_registry.unit (id),
  tenant_id         uuid        NOT NULL,
  property_id       uuid        NOT NULL,
  location_node_id  uuid        NOT NULL REFERENCES property_registry.structure_node (id),
  covered           boolean     NOT NULL DEFAULT true,
  vehicle           text        NOT NULL CHECK (vehicle IN ('car', 'two_wheeler')),
  size_label        text        CHECK (size_label IS NULL OR char_length(size_label) <= 40),
  ev                boolean     NOT NULL DEFAULT false,
  accessible        boolean     NOT NULL DEFAULT false,
  tandem            boolean     NOT NULL DEFAULT false,
  status            text        NOT NULL CHECK (status IN ('assignable', 'locked', 'allotted')),
  lock_reason       text        CHECK (lock_reason IN ('reserved', 'sold_separately', 'visitor', 'management_held')),
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  version           integer     NOT NULL DEFAULT 1,
  CHECK ((status = 'locked') = (lock_reason IS NOT NULL))
);

CREATE TABLE property_registry.parking_serving_tag (
  space_unit_id  uuid        NOT NULL REFERENCES property_registry.parking_space (unit_id),
  tower_node_id  uuid        NOT NULL REFERENCES property_registry.structure_node (id),
  tenant_id      uuid        NOT NULL,
  property_id    uuid        NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (space_unit_id, tower_node_id)
);
CREATE INDEX parking_serving_tag_tower_idx ON property_registry.parking_serving_tag (tower_node_id);

CREATE TABLE property_registry.parking_entitlement (
  tenant_id            uuid        NOT NULL,
  property_id          uuid        NOT NULL,
  scope                text        NOT NULL CHECK (scope IN ('unit_type', 'unit')),
  scope_id             uuid        NOT NULL,
  spaces               smallint    NOT NULL CHECK (spaces BETWEEN 0 AND 10),
  requires_accessible  boolean     NOT NULL DEFAULT false,
  requires_ev          boolean     NOT NULL DEFAULT false,
  updated_at           timestamptz NOT NULL DEFAULT now(),
  updated_by           uuid,
  PRIMARY KEY (property_id, scope, scope_id)
);

-- BR-PRK-06/07: a draw is stored with its seed, rules, snapshot and result. Once confirmed it is immutable.
CREATE TABLE property_registry.parking_allotment_run (
  id                 uuid        PRIMARY KEY,
  tenant_id          uuid        NOT NULL,
  property_id        uuid        NOT NULL,
  status             text        NOT NULL CHECK (status IN ('previewed', 'confirmed')),
  algorithm          text        NOT NULL,
  seed               bigint      NOT NULL CHECK (seed BETWEEN 0 AND 4294967295),
  rules              jsonb       NOT NULL,
  snapshot           jsonb       NOT NULL,
  result             jsonb       NOT NULL,
  excluded_unit_ids  jsonb       NOT NULL DEFAULT '[]'::jsonb,
  created_at         timestamptz NOT NULL DEFAULT now(),
  created_by         uuid,
  confirmed_at       timestamptz,
  confirmed_by       uuid,
  version            integer     NOT NULL DEFAULT 1,
  CHECK ((status = 'confirmed') = (confirmed_at IS NOT NULL))
);

CREATE TABLE property_registry.parking_allotment (
  id              uuid        PRIMARY KEY,
  tenant_id       uuid        NOT NULL,
  property_id     uuid        NOT NULL,
  space_unit_id   uuid        NOT NULL REFERENCES property_registry.parking_space (unit_id),
  unit_id         uuid        NOT NULL REFERENCES property_registry.unit (id),
  draw_run_id     uuid        REFERENCES property_registry.parking_allotment_run (id),
  source          text        NOT NULL CHECK (source IN ('manual', 'draw', 'import', 'swap', 'transfer')),
  reason          text        CHECK (reason IS NULL OR char_length(reason) <= 300),
  allotted_at     timestamptz NOT NULL,
  released_at     timestamptz,
  release_reason  text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  version         integer     NOT NULL DEFAULT 1,
  CHECK (released_at IS NULL OR release_reason IS NOT NULL)
);
-- BR-PRK-01: one flat per space at a time, enforced by the database.
CREATE UNIQUE INDEX parking_allotment_one_active_space ON property_registry.parking_allotment (space_unit_id) WHERE released_at IS NULL;
CREATE INDEX parking_allotment_active_unit_idx ON property_registry.parking_allotment (unit_id) WHERE released_at IS NULL;

-- ---------- Outbox / inbox / idempotency (ADR-0006) ----------
CREATE TABLE property_registry.outbox_event (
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
CREATE INDEX outbox_event_unpublished_idx ON property_registry.outbox_event (id) WHERE published_at IS NULL;
GRANT SELECT, UPDATE ON property_registry.outbox_event TO ps_system;

CREATE TABLE property_registry.inbox_event (
  consumer      text        NOT NULL,
  event_id      uuid        NOT NULL,
  tenant_id     uuid        NOT NULL,
  processed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

CREATE TABLE property_registry.idempotency_key (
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
    'structure_level', 'structure_node', 'unit_type', 'unit', 'parking_space', 'parking_serving_tag',
    'parking_entitlement', 'parking_allotment_run', 'parking_allotment'];
  tenant_only text[] := ARRAY['outbox_event', 'inbox_event', 'idempotency_key'];
BEGIN
  FOREACH t IN ARRAY property_scoped || tenant_only LOOP
    EXECUTE format('ALTER TABLE property_registry.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE property_registry.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON property_registry.%I USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t);
  END LOOP;
  FOREACH t IN ARRAY property_scoped LOOP
    EXECUTE format(
      'CREATE POLICY property_scope ON property_registry.%I AS RESTRICTIVE USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id()) WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())', t);
  END LOOP;
END
$$;

-- ---------- Records with history are never deleted by the runtime role (CLAUDE.md section 6, BR-ACC-04) ----------
-- Level names, serving tags and entitlements are configuration that is replaced as a set, so they keep DELETE.
REVOKE DELETE ON property_registry.structure_node, property_registry.unit, property_registry.unit_type,
  property_registry.parking_space, property_registry.parking_allotment, property_registry.parking_allotment_run
  FROM ps_app;

-- A confirmed draw run is immutable (BR-PRK-07): no update and no delete once confirmed.
CREATE FUNCTION property_registry.guard_confirmed_run() RETURNS trigger
  LANGUAGE plpgsql
  AS $$
BEGIN
  IF OLD.status = 'confirmed' THEN
    RAISE EXCEPTION 'a confirmed parking draw is immutable (BR-PRK-07)' USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER parking_allotment_run_immutable
  BEFORE UPDATE OR DELETE ON property_registry.parking_allotment_run
  FOR EACH ROW EXECUTE FUNCTION property_registry.guard_confirmed_run();

-- Reporting has no access to this context in I2 (its published queries go through the application layer).
REVOKE ALL ON ALL TABLES IN SCHEMA property_registry FROM ps_readonly;
