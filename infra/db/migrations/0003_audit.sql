-- 0003_audit: append-only, monthly-partitioned audit log with a crypto-shredding PII side-car
-- (ADM-01, ADM-02, OQ-16, ADR-0014). Runs as ps_migrator. Touches only the `audit` schema.

CREATE SCHEMA audit;
GRANT USAGE ON SCHEMA audit TO ps_app, ps_system, ps_readonly;

CREATE TABLE audit.audit_log (
  id              uuid        NOT NULL,
  tenant_id       uuid,                              -- NULL = platform-level event
  property_id     uuid,
  actor_user_id   uuid,
  actor_kind      text        NOT NULL CHECK (actor_kind IN ('user', 'system', 'platform_admin', 'anonymous')),
  action          text        NOT NULL CHECK (action ~ '^[a-z][a-z0-9_-]*(\.[a-z][a-z0-9_-]*)+$'),
  entity_type     text        NOT NULL,
  entity_id       uuid,
  request_id      text,
  ip              inet,
  user_agent      text,
  before          jsonb,
  after           jsonb,
  pii_subject_id  uuid,
  occurred_at     timestamptz NOT NULL,
  PRIMARY KEY (id, occurred_at)
) PARTITION BY RANGE (occurred_at);

CREATE TABLE audit.audit_log_default PARTITION OF audit.audit_log DEFAULT;

CREATE INDEX audit_log_tenant_time_idx ON audit.audit_log (tenant_id, occurred_at DESC);
CREATE INDEX audit_log_entity_idx      ON audit.audit_log (tenant_id, entity_type, entity_id, occurred_at DESC);
CREATE INDEX audit_log_actor_idx       ON audit.audit_log (tenant_id, actor_user_id, occurred_at DESC);
CREATE INDEX audit_log_action_idx      ON audit.audit_log (tenant_id, action, occurred_at DESC);

-- Personal-data values, encrypted under the data subject's key (AES-256-GCM: iv | tag | ciphertext).
CREATE TABLE audit.audit_pii (
  audit_id     uuid        NOT NULL,
  occurred_at  timestamptz NOT NULL,
  idx          integer     NOT NULL,
  tenant_id    uuid,
  subject_id   uuid        NOT NULL,
  ciphertext   bytea       NOT NULL,
  PRIMARY KEY (audit_id, idx)
);
CREATE INDEX audit_pii_subject_idx ON audit.audit_pii (subject_id);

-- One data key per (tenant scope, subject), stored only wrapped by the KEK. Erasure sets wrapped_dek
-- to NULL in every scope of the subject. tenant_scope is the audit row's tenant, or the all-zero
-- sentinel for platform-level rows (global users before a context is chosen).
CREATE TABLE audit.pii_subject_key (
  tenant_scope  uuid        NOT NULL,
  subject_id    uuid        NOT NULL,
  wrapped_dek   bytea,
  kek_version   integer     NOT NULL DEFAULT 1,
  created_at    timestamptz NOT NULL DEFAULT now(),
  shredded_at   timestamptz,
  PRIMARY KEY (tenant_scope, subject_id),
  CHECK ((wrapped_dek IS NULL) = (shredded_at IS NOT NULL))
);
CREATE INDEX pii_subject_key_subject_idx ON audit.pii_subject_key (subject_id);

-- Append-only, for every role including the owner. Retention drops whole partitions (DDL).
CREATE FUNCTION audit.reject_mutation() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit records are append-only (% on %)', TG_OP, TG_TABLE_NAME
    USING ERRCODE = 'insufficient_privilege';
END $$;

CREATE TRIGGER audit_log_append_only BEFORE UPDATE OR DELETE ON audit.audit_log
  FOR EACH ROW EXECUTE FUNCTION audit.reject_mutation();
CREATE TRIGGER audit_pii_append_only BEFORE UPDATE OR DELETE ON audit.audit_pii
  FOR EACH ROW EXECUTE FUNCTION audit.reject_mutation();

-- Keys may only move from present to shredded, never back, and are never deleted.
CREATE FUNCTION audit.guard_subject_key() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'pii subject keys are never deleted' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF OLD.wrapped_dek IS NULL OR NEW.subject_id <> OLD.subject_id OR NEW.tenant_scope <> OLD.tenant_scope
     OR NEW.wrapped_dek IS NOT NULL THEN
    RAISE EXCEPTION 'pii subject keys can only be shredded once' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER pii_subject_key_guard BEFORE UPDATE OR DELETE ON audit.pii_subject_key
  FOR EACH ROW EXECUTE FUNCTION audit.guard_subject_key();

-- Privileges: insert and read only on the parent (default privileges granted DML; take it back).
-- Partitions get NO privileges: querying a partition directly would bypass the parent's RLS.
REVOKE UPDATE, DELETE ON audit.audit_log, audit.audit_pii FROM ps_app;
REVOKE ALL ON audit.audit_log_default FROM ps_app, ps_readonly;
REVOKE DELETE ON audit.pii_subject_key FROM ps_app;
GRANT SELECT ON audit.audit_log, audit.audit_pii TO ps_readonly;
-- Cross-tenant erasure of one subject (ADM-08, R1) runs as ps_system.
GRANT SELECT, UPDATE ON audit.pii_subject_key TO ps_system;

-- RLS: tenant rows by tenant context; platform-level rows (tenant_id IS NULL) only in platform scope.
ALTER TABLE audit.audit_log       ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit.audit_log       FORCE ROW LEVEL SECURITY;
ALTER TABLE audit.audit_pii       ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit.audit_pii       FORCE ROW LEVEL SECURITY;
ALTER TABLE audit.pii_subject_key ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit.pii_subject_key FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_read ON audit.audit_log FOR SELECT
  USING (tenant_id = platform.current_tenant_id() OR (tenant_id IS NULL AND platform.is_platform_scope()));
-- Inserts: own tenant, or a tenant-less row (logins before a context is chosen, platform actions).
CREATE POLICY tenant_insert ON audit.audit_log FOR INSERT
  WITH CHECK (tenant_id = platform.current_tenant_id() OR tenant_id IS NULL);

CREATE POLICY tenant_read ON audit.audit_pii FOR SELECT
  USING (tenant_id = platform.current_tenant_id() OR (tenant_id IS NULL AND platform.is_platform_scope()));
CREATE POLICY tenant_insert ON audit.audit_pii FOR INSERT
  WITH CHECK (tenant_id = platform.current_tenant_id() OR tenant_id IS NULL);

-- Wrapped keys are useless without the KEK, which only the application holds; the sentinel scope
-- must be usable from any context because platform-level rows are written before a tenant is chosen.
CREATE POLICY tenant_all ON audit.pii_subject_key
  USING (tenant_scope = platform.current_tenant_id() OR tenant_scope = '00000000-0000-0000-0000-000000000000'::uuid)
  WITH CHECK (tenant_scope = platform.current_tenant_id() OR tenant_scope = '00000000-0000-0000-0000-000000000000'::uuid);

-- Monthly partitions. SECURITY DEFINER so the worker (ps_system) can run it without DDL rights.
CREATE FUNCTION audit.ensure_partitions(months_ahead integer DEFAULT 3) RETURNS integer
  LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, audit AS $$
DECLARE
  m date := date_trunc('month', now() AT TIME ZONE 'UTC')::date;
  created integer := 0;
  part text;
BEGIN
  FOR i IN 0..months_ahead LOOP
    part := format('audit_log_%s', to_char(m, 'YYYY_MM'));
    IF to_regclass(format('audit.%I', part)) IS NULL THEN
      EXECUTE format(
        'CREATE TABLE audit.%I PARTITION OF audit.audit_log FOR VALUES FROM (%L) TO (%L)',
        part, m::timestamptz, (m + interval '1 month')::timestamptz);
      -- The row trigger is inherited from the parent. No direct privileges on partitions (RLS bypass).
      EXECUTE format('REVOKE ALL ON audit.%I FROM ps_app, ps_readonly', part);
      created := created + 1;
    END IF;
    m := (m + interval '1 month')::date;
  END LOOP;
  RETURN created;
END $$;
REVOKE ALL ON FUNCTION audit.ensure_partitions(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION audit.ensure_partitions(integer) TO ps_system;

SELECT audit.ensure_partitions(3);
