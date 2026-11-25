-- 0029_receivables_foundation: collecting entity (RWA-01, OQ-04, OQ-67), property billing settings and the posting
-- gate (ADM-04, BIL-04, ADR-0015), outbox, inbox and idempotency (ADR-0006, ADR-0007).
-- Runs as ps_migrator. Touches only the `receivables` schema. btree_gist is installed by 0001.
-- Cross-context references (unit, member, structure node, property) are UUIDs without foreign keys (CLAUDE.md section 5).
-- Intra-context references are composite keys (tenant, property, id) (BR-ACC-01).

CREATE SCHEMA receivables;
GRANT USAGE ON SCHEMA receivables TO ps_app, ps_system;
-- Reporting reads published rpt_* views only (CLAUDE.md section 5); no direct table access until I8.
-- A default privilege of one schema cannot take away the database-wide default of 0001 (SELECT for ps_readonly), so
-- the next line alone does not protect a new table: every receivables migration revokes from each table it creates.
ALTER DEFAULT PRIVILEGES FOR ROLE ps_migrator IN SCHEMA receivables REVOKE ALL ON TABLES FROM ps_readonly;

-- ---------- Collecting entity (RWA-01, OQ-04, OQ-67, OQ-70) ----------
-- One row per legal entity that collects for a property, effective from a date. A change is a new row whose start
-- is the predecessor's end; `effective_to` is null for the entity in force last. The exclusion constraint makes two
-- live entities of one property with overlapping periods impossible (OQ-67). Bank details are envelope-encrypted
-- (ADR-0014 pattern): a data key per entity, wrapped by the receivables key-encryption key from the environment. Only
-- the last four digits of the account number are stored in clear, for masked display.
CREATE TABLE receivables.collecting_entity (
  id                uuid        PRIMARY KEY,
  tenant_id         uuid        NOT NULL,
  property_id       uuid        NOT NULL,
  legal_name        text        NOT NULL CHECK (char_length(legal_name) BETWEEN 1 AND 200),
  tax_registration  text        CHECK (tax_registration IS NULL OR char_length(tax_registration) = 15),
  effective_from    date        NOT NULL,
  effective_to      date,
  cancelled_at      timestamptz,
  account_last4     text        NOT NULL CHECK (account_last4 ~ '^[0-9]{4}$'),
  -- The version of the key-encryption key that wrapped wrapped_dek (rotation re-wraps, ADR-0014).
  kek_version       integer     NOT NULL DEFAULT 1 CHECK (kek_version >= 1),
  wrapped_dek       bytea       NOT NULL,
  bank_sealed       bytea       NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  created_by        uuid,
  updated_by        uuid,
  deleted_at        timestamptz,
  version           integer     NOT NULL DEFAULT 1,
  CHECK (effective_to IS NULL OR effective_to > effective_from),
  UNIQUE (tenant_id, property_id, id),
  -- OQ-67: live entities of one property never overlap in time. Open periods run to infinity (NULL upper bound).
  CONSTRAINT collecting_entity_no_overlap
    EXCLUDE USING gist (tenant_id WITH =, property_id WITH =, daterange(effective_from, effective_to, '[)') WITH &&)
    WHERE (cancelled_at IS NULL AND deleted_at IS NULL)
);
CREATE INDEX collecting_entity_property_idx ON receivables.collecting_entity (property_id, effective_from);

-- ---------- Property billing settings and posting gate (ADM-04, BIL-04, BIL-06, ADR-0015) ----------
-- One row per property. Posting and cancellation take it FOR SHARE; a collecting-entity change takes it FOR UPDATE
-- (OQ-67). The row exists once the property has a collecting entity; reads before that answer the BRD defaults.
CREATE TABLE receivables.property_billing (
  id                          uuid        PRIMARY KEY,
  tenant_id                   uuid        NOT NULL,
  property_id                 uuid        NOT NULL,
  cycle                       text        NOT NULL DEFAULT 'monthly'
                                CHECK (cycle IN ('monthly', 'quarterly', 'half_yearly', 'yearly')),
  invoice_day                 smallint    NOT NULL DEFAULT 1 CHECK (invoice_day BETWEEN 1 AND 28),
  due_offset_days             smallint    NOT NULL DEFAULT 15 CHECK (due_offset_days BETWEEN 0 AND 90),
  skip_vacant_units           boolean     NOT NULL DEFAULT false,
  round_off_enabled           boolean     NOT NULL DEFAULT false,
  run_mode                    text        NOT NULL DEFAULT 'wait_for_approval'
                                CHECK (run_mode IN ('wait_for_approval', 'auto_post')),
  batch_size                  integer     NOT NULL DEFAULT 100 CHECK (batch_size BETWEEN 1 AND 1000),
  pro_rata_enabled            boolean     NOT NULL DEFAULT false,
  parking_included            boolean     NOT NULL DEFAULT true,
  financial_year_start_month  smallint    NOT NULL DEFAULT 4 CHECK (financial_year_start_month BETWEEN 1 AND 12),
  created_at                  timestamptz NOT NULL DEFAULT now(),
  updated_at                  timestamptz NOT NULL DEFAULT now(),
  created_by                  uuid,
  updated_by                  uuid,
  deleted_at                  timestamptz,
  version                     integer     NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, property_id),
  UNIQUE (tenant_id, property_id, id)
);

-- ---------- Outbox / inbox / idempotency (ADR-0006, ADR-0007) ----------
CREATE TABLE receivables.outbox_event (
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
CREATE INDEX outbox_event_unpublished_idx ON receivables.outbox_event (id) WHERE published_at IS NULL;
GRANT SELECT, UPDATE ON receivables.outbox_event TO ps_system;

CREATE TABLE receivables.inbox_event (
  consumer      text        NOT NULL,
  event_id      uuid        NOT NULL,
  tenant_id     uuid        NOT NULL,
  processed_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (consumer, event_id)
);

CREATE TABLE receivables.idempotency_key (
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
  property_scoped text[] := ARRAY['collecting_entity', 'property_billing'];
  tenant_only text[] := ARRAY['outbox_event', 'inbox_event', 'idempotency_key'];
BEGIN
  FOREACH t IN ARRAY property_scoped || tenant_only LOOP
    EXECUTE format('ALTER TABLE receivables.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE receivables.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON receivables.%I USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id())', t);
  END LOOP;
  FOREACH t IN ARRAY property_scoped LOOP
    EXECUTE format(
      'CREATE POLICY property_scope ON receivables.%I AS RESTRICTIVE USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id()) WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())', t);
  END LOOP;
END
$$;

-- Records with history are never deleted by the runtime role (CLAUDE.md section 6, BR-ACC-04).
REVOKE DELETE ON receivables.collecting_entity, receivables.property_billing FROM ps_app;

-- Reporting has no access to this context until the rpt_* views exist (I8).
REVOKE ALL ON receivables.collecting_entity, receivables.property_billing, receivables.outbox_event,
  receivables.inbox_event, receivables.idempotency_key
  FROM ps_readonly;
