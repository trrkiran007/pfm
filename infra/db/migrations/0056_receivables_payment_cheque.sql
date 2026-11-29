-- 0056_receivables_payment_cheque: a cheque's number and date and the "credit on receipt" setting it was received under (PAY-04,
-- PAY-05, BR-PAY-05, BR-MNY-03, OQ-05, OQ-119; ADR-0011 ruling 3; I5 slice 3). Runs as ps_migrator. Touches only the
-- receivables schema. Forward only: 0050 and 0054 are not edited.
-- The columns are nullable: only a cheque has them (the application requires the number and the date of every cheque it
-- records). `credit_on_receipt` is fixed when the cheque is received (at record, or at the confirmation that releases it) and
-- decides when its money takes effect: at received when on, at cleared when off (OQ-05).

ALTER TABLE receivables.payment
  ADD COLUMN cheque_number     text    CHECK (cheque_number IS NULL OR cheque_number ~ '^[A-Za-z0-9-]{1,20}$'),
  ADD COLUMN cheque_date       date,
  ADD COLUMN credit_on_receipt boolean,
  ADD CONSTRAINT payment_cheque_fields CHECK (
    mode = 'cheque' OR (cheque_number IS NULL AND cheque_date IS NULL AND credit_on_receipt IS NULL));

-- OQ-119 / API-07: 0050's key check used the bound {0,299}, beyond PostgreSQL's regular-expression limit of 255, so any
-- non-null key failed with 2201B instead of being checked. Replaced forward with the same rule: 1 to 300 characters, lower-case
-- letters, digits, slash, dot, underscore and hyphen, starting with a letter or digit.
ALTER TABLE receivables.payment DROP CONSTRAINT payment_instrument_upload_key_check;
ALTER TABLE receivables.payment ADD CONSTRAINT payment_instrument_upload_key_check CHECK (
  instrument_upload_key IS NULL
  OR (char_length(instrument_upload_key) BETWEEN 1 AND 300 AND instrument_upload_key ~ '^[a-z0-9][a-z0-9/._-]*$'));

-- OQ-119: an instrument photo belongs to one payment.
CREATE UNIQUE INDEX payment_instrument_once ON receivables.payment (tenant_id, property_id, instrument_upload_key)
  WHERE instrument_upload_key IS NOT NULL;
-- PAY-05: the cheque register lists by mode and state.
CREATE INDEX payment_property_mode_idx ON receivables.payment (tenant_id, property_id, mode, state);

-- BR-MNY-03 / ADR-0011: the 0050 guard, replaced forward: the cheque number and date are substance, fixed when written; the
-- credit-on-receipt snapshot is fixed once set. Refused for every role (check_violation).
CREATE OR REPLACE FUNCTION receivables.payment_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
DECLARE
  legal boolean;
BEGIN
  IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
    OR NEW.property_id IS DISTINCT FROM OLD.property_id
    OR NEW.account_id IS DISTINCT FROM OLD.account_id
    OR NEW.collecting_entity_id IS DISTINCT FROM OLD.collecting_entity_id
    OR NEW.channel IS DISTINCT FROM OLD.channel
    OR NEW.mode IS DISTINCT FROM OLD.mode
    OR NEW.amount_minor IS DISTINCT FROM OLD.amount_minor
    OR NEW.payment_date IS DISTINCT FROM OLD.payment_date
    OR NEW.reference IS DISTINCT FROM OLD.reference
    OR NEW.bank_name IS DISTINCT FROM OLD.bank_name
    OR NEW.instrument_upload_key IS DISTINCT FROM OLD.instrument_upload_key
    OR NEW.recorded_by IS DISTINCT FROM OLD.recorded_by
    OR NEW.cash_limit_minor IS DISTINCT FROM OLD.cash_limit_minor
    OR NEW.backdate_limit_days IS DISTINCT FROM OLD.backdate_limit_days
    OR NEW.manual_allocation IS DISTINCT FROM OLD.manual_allocation
    OR NEW.cheque_number IS DISTINCT FROM OLD.cheque_number
    OR NEW.cheque_date IS DISTINCT FROM OLD.cheque_date
    OR NEW.created_at IS DISTINCT FROM OLD.created_at
    OR NEW.created_by IS DISTINCT FROM OLD.created_by
  THEN
    RAISE EXCEPTION 'receivables.payment: the substance of a payment is fixed (BR-MNY-03); post a reversal instead'
      USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.posted_at IS NOT NULL AND NEW.posted_at IS DISTINCT FROM OLD.posted_at THEN
    RAISE EXCEPTION 'receivables.payment: the posting instant is fixed once set (BR-MNY-03)' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.credit_on_receipt IS NOT NULL AND NEW.credit_on_receipt IS DISTINCT FROM OLD.credit_on_receipt THEN
    RAISE EXCEPTION 'receivables.payment: the credit-on-receipt setting of a cheque is fixed once set (OQ-05)'
      USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF OLD.channel = 'online' THEN
      legal := (OLD.state, NEW.state) IN (('initiated', 'success'), ('initiated', 'failed'), ('success', 'reversed'));
    ELSIF OLD.mode = 'cheque' THEN
      legal := (OLD.state, NEW.state) IN (
        ('pending_confirmation', 'received'), ('pending_confirmation', 'rejected'), ('received', 'deposited'),
        ('deposited', 'cleared'), ('deposited', 'bounced'), ('cleared', 'reversed'));
    ELSE
      legal := (OLD.state, NEW.state) IN (
        ('pending_confirmation', 'success'), ('pending_confirmation', 'rejected'), ('success', 'reversed'));
    END IF;
    IF NOT legal THEN
      RAISE EXCEPTION 'receivables.payment: % to % is not a transition of this payment (ADR-0011)', OLD.state, NEW.state
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END
$$;

-- Architect m10 (0054): the runtime role also sets the credit-on-receipt snapshot when a waiting cheque is released.
GRANT UPDATE (credit_on_receipt) ON receivables.payment TO ps_app;
