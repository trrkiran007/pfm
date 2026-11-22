-- 0025_bookings_hold_expiry: index for the BKG-04 stale-hold sweep, which finds lapsed holds across a tenant's
-- properties (migration 0022 indexes by property and status only). Runs as ps_migrator. Touches only `bookings`.
CREATE INDEX booking_hold_expiry_idx ON bookings.booking (hold_expires_at) WHERE status = 'held';
