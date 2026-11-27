-- 0066_receivables_payment_online_fix: the online payment after the slice 4 review (OQ-141, OQ-142, OQ-145, OQ-147; ADR-0011
-- addendum C; I5 slice 4 fix pass). Runs as ps_migrator. Touches only the receivables schema.
-- OQ-147: an online payment may carry no invoice (an I6 booking payment) and names an optional purpose (`invoices`, `booking`)
-- and booking reference (a cross-context UUID, no foreign key). OQ-145: who opened the order (`staff` or `consumer`) decides who
-- hears of a paid-meanwhile advance. OQ-142: a second capture or a capture of another amount is posted as its own online payment
-- straight to advance credit, under the same credential and gateway order, marked with the reason it needs review; only the
-- order's own payment is unique per credential and order. ADR-0011 addendum C: a verified capture moves a failed order to
-- success. Every new column is fixed when the payment is written (BR-MNY-03); ps_app gets no UPDATE on any of them.

ALTER TABLE receivables.payment
  ADD COLUMN purpose           text CHECK (purpose IS NULL OR purpose IN ('invoices', 'booking')),
  ADD COLUMN booking_reference uuid,
  ADD COLUMN opened_by         text CHECK (opened_by IS NULL OR opened_by IN ('staff', 'consumer')),
  ADD COLUMN capture_review    text CHECK (capture_review IS NULL OR capture_review IN ('amount_mismatch', 'second_capture')),
  -- A booking reference belongs to a booking payment only.
  ADD CONSTRAINT payment_booking_reference_purpose CHECK (booking_reference IS NULL OR purpose = 'booking'),
  -- A capture posted as its own payment is posted at once (success) and names its gateway payment.
  ADD CONSTRAINT payment_capture_review_shape CHECK (
    capture_review IS NULL OR (channel = 'online' AND state IN ('success', 'reversed') AND gateway_payment_id IS NOT NULL));

-- OQ-147: an online payment always names its credential and order; its invoices are optional. An offline payment carries none of
-- the gateway or online columns.
ALTER TABLE receivables.payment DROP CONSTRAINT payment_online_gateway_shape;
ALTER TABLE receivables.payment ADD CONSTRAINT payment_online_gateway_shape CHECK (
  (channel = 'online' AND gateway_credential_id IS NOT NULL AND gateway_order_id IS NOT NULL)
  OR (channel = 'offline' AND gateway_credential_id IS NULL AND gateway_order_id IS NULL AND gateway_payment_id IS NULL
      AND order_invoice_ids IS NULL AND purpose IS NULL AND booking_reference IS NULL AND opened_by IS NULL
      AND capture_review IS NULL));

-- OQ-142: one order payment per gateway order of a credential; the captures posted as their own payments share the order.
DROP INDEX receivables.payment_gateway_order_once;
CREATE UNIQUE INDEX payment_gateway_order_once ON receivables.payment (gateway_credential_id, gateway_order_id)
  WHERE gateway_order_id IS NOT NULL AND capture_review IS NULL;
-- OQ-141: the sweep finds the tenant's initiated online orders by age.
CREATE INDEX payment_online_initiated_idx ON receivables.payment (tenant_id, created_at)
  WHERE channel = 'online' AND state = 'initiated';

-- BR-MNY-03: the new columns are fixed with the gateway order (0064's guard, extended).
CREATE OR REPLACE FUNCTION receivables.payment_gateway_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.gateway_credential_id IS DISTINCT FROM OLD.gateway_credential_id
    OR NEW.gateway_order_id IS DISTINCT FROM OLD.gateway_order_id
    OR NEW.order_invoice_ids IS DISTINCT FROM OLD.order_invoice_ids
    OR NEW.purpose IS DISTINCT FROM OLD.purpose
    OR NEW.booking_reference IS DISTINCT FROM OLD.booking_reference
    OR NEW.opened_by IS DISTINCT FROM OLD.opened_by
    OR NEW.capture_review IS DISTINCT FROM OLD.capture_review
  THEN
    RAISE EXCEPTION 'receivables.payment: the gateway order of a payment is fixed (BR-MNY-03)' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.gateway_payment_id IS NOT NULL AND NEW.gateway_payment_id IS DISTINCT FROM OLD.gateway_payment_id THEN
    RAISE EXCEPTION 'receivables.payment: the gateway payment id is fixed once set (BR-PAY-02)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

-- ADR-0011 addendum C: the payment guard of 0056 with the online machine's failed -> success (a verified capture only; the
-- application decides when).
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
      -- ADR-0011 addendum C (OQ-141): a verified capture also moves a failed order to success.
      legal := (OLD.state, NEW.state) IN (
        ('initiated', 'success'), ('initiated', 'failed'), ('failed', 'success'), ('success', 'reversed'));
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
