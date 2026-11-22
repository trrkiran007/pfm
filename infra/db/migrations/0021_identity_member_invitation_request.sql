-- 0021_identity_member_invitation_request: consumer invitations requested by residency travel through the outbox (M6,
-- IAM-04, MEM-05, MEM-07, ADR-0006). One invitation per request event, and a delivery marker for retries.
-- Runs as ps_migrator. Touches only the `identity` schema. The event id is a plain UUID without a foreign key
-- (cross-context references are ids only, CLAUDE.md section 5).

ALTER TABLE identity.invitation ADD COLUMN source_event_id uuid;
ALTER TABLE identity.invitation ADD COLUMN sent_at timestamptz;
CREATE UNIQUE INDEX invitation_source_event_uidx ON identity.invitation (source_event_id) WHERE source_event_id IS NOT NULL;
