-- 0145_communications_quiet_hours_invitation_bypass: the staff-initiated invitation is sent during quiet hours (R53, OQ-448;
-- COM-09, BR-COM-05; I7 slice 8 fix pass, ADR-0018 Amendment G1). Runs as ps_migrator. Touches only the `communications` schema.
-- Forward only; additive (one platform row; 0143 is never edited).
--
-- The invitation, like the OTP, goes through the secret-message command and never reaches the policy, so it is sent at once by
-- construction; the stored list names it so the data says what the code does (the domain DEFAULT_QUIET_HOURS_BYPASS mirrors it).

-- Same approach as 0143: the owner lifts FORCE RLS for this transaction only, then restores it (a platform row).
ALTER TABLE communications.quiet_hours_bypass NO FORCE ROW LEVEL SECURITY;
INSERT INTO communications.quiet_hours_bypass (id, tenant_id, property_id, notification_type, template_key)
VALUES ('01936f00-0145-7000-8001-000000000001', NULL, NULL, NULL, 'identity.invitation')
ON CONFLICT DO NOTHING;
ALTER TABLE communications.quiet_hours_bypass FORCE ROW LEVEL SECURITY;
