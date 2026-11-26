-- 0059_receivables_bounce_charge_outcomes: the bounce-charge outcomes of a cheque's history widen (PAY-05, OQ-103, OQ-127,
-- OQ-131, OQ-133; I5 slice 3 fix pass). Runs as ps_migrator. Touches only the receivables schema. Forward only: 0057 is not
-- edited; its inline outcome check is replaced.
-- A bounce always commits (OQ-127): a charge that cannot be posted is `charge_not_postable`; a waived one `waived` (OQ-131);
-- a party that is not billable is skipped under its own label (OQ-133): `unit_not_billable`, `member_archived`,
-- `party_mismatch`. Only `charged` names an invoice (the 0057 bounce-shape check still holds).

ALTER TABLE receivables.payment_status_change DROP CONSTRAINT payment_status_change_bounce_charge_outcome_check;
ALTER TABLE receivables.payment_status_change ADD CONSTRAINT payment_status_change_bounce_charge_outcome_check CHECK (
  bounce_charge_outcome IS NULL OR bounce_charge_outcome IN (
    'none', 'charged', 'charge_head_inactive', 'unit_not_billable', 'member_archived', 'party_mismatch',
    'charge_not_postable', 'waived'));
