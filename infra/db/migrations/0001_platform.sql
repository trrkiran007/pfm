-- 0001_platform: shared platform objects (ADR-0004). Runs as ps_migrator.
-- Forward-only. Touches only the `platform` schema (plus the trusted btree_gist extension).

-- Exclusion constraints for exclusive bookings (BR-BKG-01). btree_gist is a trusted extension,
-- so a database-level CREATE privilege is enough (no superuser).
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE SCHEMA platform;
GRANT USAGE ON SCHEMA platform TO ps_app, ps_system, ps_readonly;

-- Tenant / property context for RLS. Fail closed: an unset or empty setting returns NULL,
-- and `tenant_id = NULL` is never true, so no rows are visible or writable.
CREATE FUNCTION platform.current_tenant_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;

CREATE FUNCTION platform.current_property_id() RETURNS uuid
  LANGUAGE sql STABLE PARALLEL SAFE
  AS $$ SELECT NULLIF(current_setting('app.property_id', true), '')::uuid $$;

GRANT EXECUTE ON FUNCTION platform.current_tenant_id(), platform.current_property_id()
  TO ps_app, ps_system, ps_readonly;

-- Every table ps_migrator creates from now on is usable by the runtime roles without per-table
-- grants. Schema USAGE is still granted explicitly by each context migration.
ALTER DEFAULT PRIVILEGES FOR ROLE ps_migrator
  GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ps_app, ps_system;
ALTER DEFAULT PRIVILEGES FOR ROLE ps_migrator
  GRANT SELECT ON TABLES TO ps_readonly;
ALTER DEFAULT PRIVILEGES FOR ROLE ps_migrator
  GRANT USAGE, SELECT ON SEQUENCES TO ps_app, ps_system;
