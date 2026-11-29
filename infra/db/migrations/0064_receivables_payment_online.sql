-- 0064_receivables_payment_online: the gateway side of an online payment (PAY-01, PAY-03, PAY-08, BR-PAY-01, BR-PAY-02,
-- BR-PAY-09, OQ-102, OQ-107, OQ-115; I5 slice 4). Runs as ps_migrator. Touches only the receivables schema.
-- An online payment names the gateway credential that created its order (a replaced credential keeps its orders, OQ-115), the
-- gateway order id, the invoices the order was created for (one billable account, OQ-102) and, once the gateway reports it,
-- the gateway payment id. BR-PAY-02: the gateway payment id is unique per credential, so a repeated report applies once. Only
-- gateway ids are stored, never instrument data (BR-PAY-09). Offline payments carry none of these columns.

ALTER TABLE receivables.payment
  ADD COLUMN gateway_credential_id uuid,
  ADD COLUMN gateway_order_id      text CHECK (gateway_order_id IS NULL OR gateway_order_id ~ '^[A-Za-z]{2,10}_[A-Za-z0-9]{6,40}$'),
  ADD COLUMN gateway_payment_id    text CHECK (gateway_payment_id IS NULL OR gateway_payment_id ~ '^[A-Za-z]{2,10}_[A-Za-z0-9]{6,40}$'),
  -- The invoice ids the order was created for, as a JSON array of UUID strings (1 to 50, OQ-102).
  ADD COLUMN order_invoice_ids     jsonb CHECK (
    order_invoice_ids IS NULL
    OR (jsonb_typeof(order_invoice_ids) = 'array' AND jsonb_array_length(order_invoice_ids) BETWEEN 1 AND 50)),
  -- An online payment always names its credential, order and invoices; an offline payment none of the gateway columns.
  ADD CONSTRAINT payment_online_gateway_shape CHECK (
    (channel = 'online' AND gateway_credential_id IS NOT NULL AND gateway_order_id IS NOT NULL AND order_invoice_ids IS NOT NULL)
    OR (channel = 'offline' AND gateway_credential_id IS NULL AND gateway_order_id IS NULL AND gateway_payment_id IS NULL
        AND order_invoice_ids IS NULL)),
  -- PAY-03: an online payment is success (or later reversed) only with the gateway payment the gateway reported.
  ADD CONSTRAINT payment_online_success_has_gateway_payment CHECK (
    channel <> 'online' OR state NOT IN ('success', 'reversed') OR gateway_payment_id IS NOT NULL);

-- The credential belongs to the payment's tenant and property. Checked by a trigger rather than a foreign key so that this
-- migration applies on a stream that replays the migrations without 0046 (the I5 slice 1 forward-apply test); the function
-- body resolves the table only when it runs. A credential is never deleted (0046), so the reference cannot dangle.
CREATE FUNCTION receivables.gateway_credential_reference_check() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.gateway_credential_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM receivables.gateway_credential c
     WHERE c.tenant_id = NEW.tenant_id AND c.property_id = NEW.property_id AND c.id = NEW.gateway_credential_id)
  THEN
    RAISE EXCEPTION 'receivables.%: the gateway credential is not one of this property', TG_TABLE_NAME
      USING ERRCODE = 'foreign_key_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER payment_gateway_credential_reference BEFORE INSERT ON receivables.payment
  FOR EACH ROW EXECUTE FUNCTION receivables.gateway_credential_reference_check();

-- One payment per gateway order of a credential, and BR-PAY-02: one per gateway payment of a credential.
CREATE UNIQUE INDEX payment_gateway_order_once ON receivables.payment (gateway_credential_id, gateway_order_id)
  WHERE gateway_order_id IS NOT NULL;
CREATE UNIQUE INDEX payment_gateway_payment_once ON receivables.payment (gateway_credential_id, gateway_payment_id)
  WHERE gateway_payment_id IS NOT NULL;
-- The webhook finds the payment of an order in its property.
CREATE INDEX payment_gateway_order_idx ON receivables.payment (tenant_id, property_id, gateway_order_id)
  WHERE gateway_order_id IS NOT NULL;

-- BR-MNY-03: the credential, the order and its invoices are fixed when the payment is written; the gateway payment id is set
-- once (when the gateway reports the capture) and is then fixed. Refused for every role (check_violation).
CREATE FUNCTION receivables.payment_gateway_guard() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.gateway_credential_id IS DISTINCT FROM OLD.gateway_credential_id
    OR NEW.gateway_order_id IS DISTINCT FROM OLD.gateway_order_id
    OR NEW.order_invoice_ids IS DISTINCT FROM OLD.order_invoice_ids
  THEN
    RAISE EXCEPTION 'receivables.payment: the gateway order of a payment is fixed (BR-MNY-03)' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.gateway_payment_id IS NOT NULL AND NEW.gateway_payment_id IS DISTINCT FROM OLD.gateway_payment_id THEN
    RAISE EXCEPTION 'receivables.payment: the gateway payment id is fixed once set (BR-PAY-02)' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$$;

CREATE TRIGGER payment_gateway_guard BEFORE UPDATE ON receivables.payment
  FOR EACH ROW EXECUTE FUNCTION receivables.payment_gateway_guard();

-- ---------- Grants ----------
-- The runtime role writes the gateway payment id once (column-level, as 0054); the other gateway columns only at insert.
GRANT UPDATE (gateway_payment_id) ON receivables.payment TO ps_app;
