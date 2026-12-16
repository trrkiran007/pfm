-- 0128_identity_invitation_in_person: an invitation nobody could send waits for staff to share it in person (owner ruling R34,
-- I7 slice 5 fix pass, M5; IAM-04, MEM-05, Q-08). Runs as ps_migrator. Touches only the `identity` schema. Forward only.
--
-- delivery_status: NULL for a sent invitation (or one recorded before this migration); `awaiting_in_person` when the invitee has
-- only a mobile (no WhatsApp before Q-08 / LG-03), so nothing was sent and sent_at stays NULL; `shared_in_person` once staff
-- issued a fresh token through the share action. The share replaces the invitation's token hash (the previous link stops
-- resolving): ps_app gains UPDATE of the token_hash column only (ADR-0018 addendum D, R34); DELETE stays revoked and the row's
-- invitation and tenant never change. invitation_token has no RLS (the unauthenticated accept lookup, ADR-0004); the repository
-- updates it only for an invitation visible under the caller's tenant RLS.

ALTER TABLE identity.invitation ADD COLUMN delivery_status text
  CHECK (delivery_status IS NULL OR delivery_status IN ('awaiting_in_person', 'shared_in_person'));
ALTER TABLE identity.invitation ADD CONSTRAINT invitation_in_person_not_sent
  CHECK (delivery_status IS NULL OR sent_at IS NULL);

GRANT UPDATE (token_hash) ON identity.invitation_token TO ps_app;
