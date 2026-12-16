-- 0139_communications_announcement_fix: the announcement fix pass (I7 slice 7; owner rulings R47 and R50, COM-04; OQ-422,
-- OQ-434, OQ-435). Runs as ps_migrator in CI like every migration. Touches only the `communications` schema. Forward only,
-- additive: every new column is nullable or has a default, so the previous release keeps writing.
--
-- - cancel_reason (R47): why the system cancelled a scheduled announcement at fire time. Exactly the domain's
--   AnnouncementCancelReasons; NULL for a cancel by a person; never on a row that is not cancelled.
-- - resume_count (R50 M3): how often the scheduler resumed a stale fan-out. Past the cap (5) the row is no longer resumed and
--   the alert announcement_fanout_stuck is raised once; an unreadable stored audience jumps it past the cap.
-- - announcement_attachment.expired_at (R50 M1): a pending upload not confirmed within 24 hours is expired by the purge (its
--   pending and final objects removed); an expired upload is never confirmed, and a confirmed one never expires.

ALTER TABLE communications.announcement
  ADD COLUMN cancel_reason text,
  ADD COLUMN resume_count integer NOT NULL DEFAULT 0;

ALTER TABLE communications.announcement
  ADD CONSTRAINT announcement_cancel_reason
    CHECK (cancel_reason IS NULL OR (status = 'cancelled'
      AND cancel_reason IN ('plan_limit_reached', 'audience_empty', 'too_late'))),
  ADD CONSTRAINT announcement_resume_count CHECK (resume_count >= 0);

ALTER TABLE communications.announcement_attachment
  ADD COLUMN expired_at timestamptz;

ALTER TABLE communications.announcement_attachment
  ADD CONSTRAINT announcement_attachment_expired CHECK (confirmed_at IS NULL OR expired_at IS NULL);

-- The purge's read and the pending cap's count: uploads neither confirmed nor expired, oldest first.
CREATE INDEX announcement_attachment_pending_idx
  ON communications.announcement_attachment (tenant_id, property_id, created_at)
  WHERE confirmed_at IS NULL AND expired_at IS NULL;
