-- 0062_receivables_payment_instrument_key_issued: a payment's instrument photo key is one the upload route issued in the same
-- tenant and property (PAY-04, API-07, OQ-119, ADR-0008; architect m5; I5 slice 3 fix pass). Runs as ps_migrator. Touches
-- only the receivables schema. Forward only: 0050, 0056 and 0058 are not edited.
-- The application checks the issued key and the stored object; the foreign key makes an unissued key impossible to store.

ALTER TABLE receivables.payment ADD CONSTRAINT payment_instrument_key_issued
  FOREIGN KEY (tenant_id, property_id, instrument_upload_key)
  REFERENCES receivables.payment_instrument_upload (tenant_id, property_id, object_key);
