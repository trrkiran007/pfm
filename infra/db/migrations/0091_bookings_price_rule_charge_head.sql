-- 0091_bookings_price_rule_charge_head: AMN-04 / OQ-208 (I6 slice 1). A price rule names the receivables charge head its fee
-- is taxed under, so the fee carries the head's tax through Receivables' published BookingChargeQuery (one definition of
-- BR-MNY-02). The head is a cross-context UUID with no foreign key (CLAUDE.md section 5) and lives on the standard row, as
-- the deposit does. Nullable: a free rule has none, and rows written before I6 stay valid; the domain decides when a paid
-- rule needs one. Runs as ps_migrator. Touches only the `bookings` schema. Forward only, additive. The I6 plan names this
-- 0093; migrations take the next free number in commit order.

ALTER TABLE bookings.amenity_price_rule ADD COLUMN charge_head_id uuid;

ALTER TABLE bookings.amenity_price_rule
  ADD CONSTRAINT amenity_price_rule_charge_head_on_standard CHECK (kind = 'standard' OR charge_head_id IS NULL);

COMMENT ON COLUMN bookings.amenity_price_rule.charge_head_id IS
  'AMN-04 / OQ-208: receivables charge head of the fee (cross-context UUID, no foreign key); standard row only';
