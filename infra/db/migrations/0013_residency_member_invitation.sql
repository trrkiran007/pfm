-- 0013_residency_member_invitation: links a member to the consumer invitation that created it (IAM-04, MEM-05).
-- Runs as ps_migrator. Touches only the `residency` schema. The column is a plain UUID without a foreign key
-- (cross-context references are ids only, CLAUDE.md section 5).

ALTER TABLE residency.member ADD COLUMN invitation_id uuid;
CREATE INDEX member_invitation_idx ON residency.member (invitation_id) WHERE invitation_id IS NOT NULL;
