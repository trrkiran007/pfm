-- 0002_platform_hardening (I1, carry-overs H-1 and H-3; ADR-0012). Runs as ps_migrator.
-- Touches only the `platform` schema and role privileges.

-- H-1: ps_system no longer receives DML on every new table. Each context grants it exactly what
-- the relay and schedulers need (SELECT, UPDATE on its outbox_event).
ALTER DEFAULT PRIVILEGES FOR ROLE ps_migrator
  REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLES FROM ps_system;
ALTER DEFAULT PRIVILEGES FOR ROLE ps_migrator
  REVOKE USAGE, SELECT ON SEQUENCES FROM ps_system;

-- Request scope (ADR-0012). 'platform' is set by the server only for verified platform admins.
CREATE FUNCTION platform.current_scope() RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT COALESCE(NULLIF(current_setting('app.scope', true), ''), 'tenant') $$;

CREATE FUNCTION platform.is_platform_scope() RETURNS boolean
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT platform.current_scope() = 'platform' $$;

-- Signed-in user, for policies that let a user read their own grants across tenants.
CREATE FUNCTION platform.current_user_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.user_id', true), '')::uuid $$;

GRANT EXECUTE ON FUNCTION platform.current_scope(), platform.is_platform_scope(), platform.current_user_id()
  TO ps_app, ps_system, ps_readonly;

-- H-3: dead letters for jobs that exhausted their retries (ADR-0006). Operations data: no ps_app
-- access at all; the worker writes as ps_system; replay is an audited operator action.
CREATE TABLE platform.dead_letter (
  id            uuid        PRIMARY KEY,
  queue         text        NOT NULL,
  job_id        text        NOT NULL,
  job_name      text        NOT NULL,
  tenant_id     uuid,
  payload       jsonb       NOT NULL,
  error         text        NOT NULL,
  attempts      integer     NOT NULL,
  failed_at     timestamptz NOT NULL DEFAULT now(),
  replayed_at   timestamptz,
  UNIQUE (queue, job_id)
);
REVOKE ALL ON platform.dead_letter FROM ps_app, ps_readonly;
GRANT SELECT, INSERT, UPDATE ON platform.dead_letter TO ps_system;
