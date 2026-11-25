-- 0045_receivables_payment_settings: the payment settings of a property (PAY-02, BR-PAY-05, BR-PAY-06, BR-PAY-07, OQ-05,
-- OQ-08, OQ-103; I5 slice 1). Runs as ps_migrator. Touches only the receivables schema, and only the property_billing row:
-- the settings are columns of that row, so they share its `version` (one optimistic version per property's billing row).
-- Every default is the stored setting a property has until it changes one (CLAUDE.md section 1.12). Amounts are bigint paise.
-- The existing RLS policies of property_billing (0029) cover the new columns; no grant changes.

ALTER TABLE receivables.property_billing
  ADD COLUMN partial_payments_enabled  boolean     NOT NULL DEFAULT false,
  ADD COLUMN partial_minimum_minor     bigint      CHECK (partial_minimum_minor IS NULL OR partial_minimum_minor BETWEEN 1 AND 9007199254740991),
  ADD COLUMN credit_on_receipt         boolean     NOT NULL DEFAULT false,
  ADD COLUMN front_desk_cash_limit_minor bigint    NOT NULL DEFAULT 2000000
                                         CHECK (front_desk_cash_limit_minor BETWEEN 0 AND 9007199254740991),
  ADD COLUMN backdate_limit_days       smallint    NOT NULL DEFAULT 30 CHECK (backdate_limit_days BETWEEN 0 AND 365),
  ADD COLUMN bounce_charge_head_id     uuid,
  ADD COLUMN bounce_charge_minor       bigint      CHECK (bounce_charge_minor IS NULL OR bounce_charge_minor BETWEEN 1 AND 9007199254740991),
  -- OQ-103: a bounce charge needs its charge head and its amount, or neither.
  ADD CONSTRAINT property_billing_bounce_charge_pair
    CHECK ((bounce_charge_head_id IS NULL) = (bounce_charge_minor IS NULL));
