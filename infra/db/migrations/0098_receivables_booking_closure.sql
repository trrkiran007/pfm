-- 0098_receivables_booking_closure: OQ-262 / OQ-212 / OQ-213 / ADR-0006 (I6 slice 4 fix pass F3, architect M3).
-- The closed marker of a booking that closed before confirmation (expired, cancelled while held or pending approval, rejected),
-- written by Receivables' consumer of those Bookings events even when nothing is reserved for the booking yet. Pay from credit
-- checks it under the booking lock (a transaction-scoped advisory lock both writers take first) and refuses 409 HOLD_EXPIRED,
-- so a reservation can never commit after the event that would have released it was consumed. Once per booking (the first
-- reason stands), append-only for every role (trigger), no DELETE for ps_app; RLS enabled and forced with the tenant and
-- restrictive property policies; no access for ps_system or reporting.
-- Runs as ps_migrator. Touches only the `receivables` schema. Forward only, additive (a new table).

CREATE TABLE receivables.booking_closure (
  id           uuid        PRIMARY KEY,
  tenant_id    uuid        NOT NULL,
  property_id  uuid        NOT NULL,
  booking_id   uuid        NOT NULL,
  reason       text        NOT NULL CHECK (reason IN ('expired', 'cancelled', 'rejected')),
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now(),
  created_by   uuid,
  updated_by   uuid,
  deleted_at   timestamptz CHECK (deleted_at IS NULL),
  version      integer     NOT NULL DEFAULT 1,
  CONSTRAINT booking_closure_once UNIQUE (tenant_id, property_id, booking_id)
);

CREATE TRIGGER booking_closure_append_only BEFORE UPDATE OR DELETE ON receivables.booking_closure
  FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER booking_closure_no_truncate BEFORE TRUNCATE ON receivables.booking_closure
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

ALTER TABLE receivables.booking_closure ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.booking_closure FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receivables.booking_closure
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.booking_closure AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

REVOKE UPDATE, DELETE, TRUNCATE ON receivables.booking_closure FROM ps_app;
REVOKE ALL ON receivables.booking_closure FROM ps_system;
REVOKE ALL ON receivables.booking_closure FROM ps_readonly;
