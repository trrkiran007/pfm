-- 0024_tenancy_system_tenant_directory: lets the worker scheduler enumerate active tenants for per-tenant
-- fan-out (ADR-0006, CLAUDE.md section 9: cross-tenant scheduler jobs only enumerate and fan out).
-- Runs as ps_migrator. Touches only the `tenancy` schema. Column-level: ps_system sees tenant ids and
-- status only, never names, plans or settings.
GRANT SELECT (id, status) ON tenancy.tenant TO ps_system;
