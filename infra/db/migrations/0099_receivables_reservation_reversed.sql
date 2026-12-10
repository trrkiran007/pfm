-- 0099_receivables_reservation_reversed: OQ-217 / OQ-212 / ADR-0006 step 6 (I6 slice 4 fix pass F4, architect m2).
-- A booking payment's reversal releases that payment's live reservations in the reversal transaction, with the release reason
-- `reversed` (so a reversal delivered before its success leaves nothing reserved). The release-reason check of 0096 gains the
-- one value; every existing value and row stays valid (added NOT VALID, then validated).
-- Runs as ps_migrator. Touches only the `receivables` schema. Forward only, backward compatible (a widened check).

ALTER TABLE receivables.advance_reservation DROP CONSTRAINT advance_reservation_release_reason_check;
ALTER TABLE receivables.advance_reservation ADD CONSTRAINT advance_reservation_release_reason_check
  CHECK (release_reason IS NULL OR release_reason IN (
    'settled', 'unplaced', 'rejected', 'cancelled', 'expired', 'refused', 'reversed')) NOT VALID;
ALTER TABLE receivables.advance_reservation VALIDATE CONSTRAINT advance_reservation_release_reason_check;
