-- LOCAL / TEST ONLY. Bootstraps the four database roles of ADR-0004 on a fresh container.
-- On managed PostgreSQL these roles are created by the platform admin (staging gate PI-05).
-- Passwords are development-only placeholders.

CREATE ROLE ps_migrator LOGIN PASSWORD 'ps_migrator_local' NOSUPERUSER NOCREATEROLE;
CREATE ROLE ps_app      LOGIN PASSWORD 'ps_app_local'      NOSUPERUSER NOCREATEROLE NOBYPASSRLS;
CREATE ROLE ps_system   LOGIN PASSWORD 'ps_system_local'   NOSUPERUSER NOCREATEROLE BYPASSRLS;
CREATE ROLE ps_readonly LOGIN PASSWORD 'ps_readonly_local' NOSUPERUSER NOCREATEROLE NOBYPASSRLS;

-- ps_migrator owns the application objects; it does not own the database.
GRANT CONNECT, CREATE ON DATABASE propsquare TO ps_migrator;
GRANT CONNECT ON DATABASE propsquare TO ps_app, ps_system, ps_readonly;

-- Only ps_migrator may create objects in public; runtime roles get nothing there.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
