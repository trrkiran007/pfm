-- 0096_receivables_booking_credit: OQ-212 / OQ-213 / BR-BKG-03 / BR-BIL-05 (I6 slice 4, ADR-0006 steps 3 and 5).
-- `advance_reservation`: append-only rows that reserve (part of) an advance lot for one booking until Bookings decides. A booking
-- payment's own lot is reserved at its posting (`payment_id` names the payment, OQ-212); pay from credit reserves usable lots
-- (`payment_id` null, OQ-213). A reservation is released by one `release` row naming it (once, with a reason code): at the
-- booking invoice's settlement, or when the payment confirmed nothing, the booking was rejected, cancelled or (for credit) expired.
-- Every live reservation (a `reserve` row no `release` row names) is subtracted from the lot's usable remainder in the same SQL
-- that runs, postings and usable credit read, so BR-BIL-05 auto-application never takes reserved money. A reservation names a lot
-- of its own account (composite foreign key). The lot origins `booking_refund` and `deposit_release` and the ledger types of the
-- plan's 0096 row belong to slices 5 and 8 and are not added here.
-- Runs as ps_migrator. Touches only the `receivables` schema. Forward only, additive. Append-only for every role (trigger) and
-- without UPDATE or DELETE for ps_app; RLS enabled and forced, tenant and restrictive property policies.

CREATE TABLE receivables.advance_reservation (
  id              uuid        PRIMARY KEY,
  tenant_id       uuid        NOT NULL,
  property_id     uuid        NOT NULL,
  account_id      uuid        NOT NULL,
  lot_id          uuid        NOT NULL,
  booking_id      uuid        NOT NULL,
  payment_id      uuid,
  kind            text        NOT NULL CHECK (kind IN ('reserve', 'release')),
  amount_minor    bigint      NOT NULL CHECK (amount_minor > 0),
  releases_id     uuid,
  release_reason  text        CHECK (release_reason IS NULL OR release_reason IN (
                                'settled', 'unplaced', 'rejected', 'cancelled', 'expired', 'refused')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  created_by      uuid,
  updated_by      uuid,
  deleted_at      timestamptz CHECK (deleted_at IS NULL),
  version         integer     NOT NULL DEFAULT 1,
  UNIQUE (tenant_id, property_id, id),
  CONSTRAINT advance_reservation_release_shape CHECK (
    (kind = 'reserve') = (releases_id IS NULL) AND (kind = 'release') = (release_reason IS NOT NULL)),
  -- OQ-212: a reservation is released once.
  CONSTRAINT advance_reservation_release_once UNIQUE (releases_id),
  CONSTRAINT advance_reservation_lot_same_account
    FOREIGN KEY (tenant_id, property_id, account_id, lot_id)
    REFERENCES receivables.advance_credit (tenant_id, property_id, account_id, id),
  CONSTRAINT advance_reservation_releases_own
    FOREIGN KEY (tenant_id, property_id, releases_id)
    REFERENCES receivables.advance_reservation (tenant_id, property_id, id)
);

CREATE INDEX advance_reservation_lot_idx ON receivables.advance_reservation (tenant_id, lot_id);
CREATE INDEX advance_reservation_booking_idx ON receivables.advance_reservation (tenant_id, property_id, booking_id);

CREATE TRIGGER advance_reservation_append_only BEFORE UPDATE OR DELETE ON receivables.advance_reservation
  FOR EACH ROW EXECUTE FUNCTION receivables.forbid_mutation();
CREATE TRIGGER advance_reservation_no_truncate BEFORE TRUNCATE ON receivables.advance_reservation
  FOR EACH STATEMENT EXECUTE FUNCTION receivables.forbid_mutation();

ALTER TABLE receivables.advance_reservation ENABLE ROW LEVEL SECURITY;
ALTER TABLE receivables.advance_reservation FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON receivables.advance_reservation
  USING (tenant_id = platform.current_tenant_id()) WITH CHECK (tenant_id = platform.current_tenant_id());
CREATE POLICY property_scope ON receivables.advance_reservation AS RESTRICTIVE
  USING (platform.current_property_id() IS NULL OR property_id = platform.current_property_id())
  WITH CHECK (platform.current_property_id() IS NULL OR property_id = platform.current_property_id());

REVOKE UPDATE, DELETE ON receivables.advance_reservation FROM ps_app;
REVOKE ALL ON receivables.advance_reservation FROM ps_system;
REVOKE ALL ON receivables.advance_reservation FROM ps_readonly;
