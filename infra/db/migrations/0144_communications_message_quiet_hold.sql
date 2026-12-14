-- 0144_communications_message_quiet_hold: the mark of a queued message held for quiet hours (COM-09, BR-COM-05; I7 slice 8,
-- ADR-0018 Addendum G, OQ-451, OQ-452). Runs as ps_migrator. Touches only the `communications` schema. Forward only; additive
-- (expand): a NULL mark is every message as before.
--
-- A held message is queued with not_before at the end of the window (intake, the announcement fan-out, or the send-time re-check
-- at dispatch) and held_for = 'quiet_hours'. The sweep releases the marked messages (not_before = now, mark cleared) when the flag
-- is off for the tenant or the property's quiet hours are not enabled; a change of the window releases that property's. Dispatch
-- re-checks every claim, so a released message inside a window still open is held again, never sent early and never dropped.

ALTER TABLE communications.message
  ADD COLUMN held_for text CHECK (held_for IN ('quiet_hours')),
  ADD CONSTRAINT message_held_has_not_before CHECK (held_for IS NULL OR not_before IS NOT NULL);

CREATE INDEX message_quiet_hold_idx
  ON communications.message (tenant_id, property_id, not_before) WHERE held_for = 'quiet_hours' AND status = 'queued';
