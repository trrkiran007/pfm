-- 0137_communications_reminder_run_outcome: what a dues reminder run row records, and the send time on its 5-minute grid (COM-03,
-- OQ-403, OQ-405; I7 slice 6 fix, owner rulings R40 and R43). Runs as ps_migrator. Touches only the `communications` schema.
-- Forward only; expand only: the previous release writes runs without the column and gets the default.
--
-- R40 / OQ-405: the scheduler runs today once its send time is reached and catches up yesterday; a date older than yesterday
-- that never ran is recorded `missed` (alerted once, never sent). R43 / OQ-403: a date skipped because the rule or the
-- communications module was disabled is recorded `disabled` or `module_disabled`; a later enable that day turns it into a run.
-- A missed or skipped date is finished with no occurrence.
ALTER TABLE communications.reminder_run
  ADD COLUMN outcome text NOT NULL DEFAULT 'run'
    CONSTRAINT reminder_run_outcome CHECK (outcome IN ('run', 'missed', 'disabled', 'module_disabled'));
ALTER TABLE communications.reminder_run
  ADD CONSTRAINT reminder_run_skip_finished CHECK (outcome = 'run' OR (occurrences IS NOT NULL AND occurrences = 0));

-- R40 / OQ-405: the scheduler ticks every 5 minutes, so a send time is on that grid (00:00..23:55); the stored default (600) is.
ALTER TABLE communications.notification_rule
  ADD CONSTRAINT notification_rule_send_time_grid CHECK (send_time_minutes % 5 = 0);
