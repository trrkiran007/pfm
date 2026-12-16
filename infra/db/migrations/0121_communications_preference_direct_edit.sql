-- 0121_communications_preference_direct_edit: a directly saved preference set is authoritative (owner ruling R16, OQ-361,
-- 2026-12-11). I7 slice 2 fix pass. Runs as ps_migrator. Touches only the `communications` schema. Forward only; additive
-- (a nullable column, backward compatible with the previous release).
--
-- direct_edited_at: when the recipient last saved the set through PUT /me/notification-preferences (every row of the set
-- carries it); null while only the member.created seed, the backfill or the I2 mirror wrote it. Once set, later I2 mirrors
-- (residency.member.notification-prefs-changed.v1) leave that recipient's set as it is.

ALTER TABLE communications.notification_preference ADD COLUMN direct_edited_at timestamptz;
