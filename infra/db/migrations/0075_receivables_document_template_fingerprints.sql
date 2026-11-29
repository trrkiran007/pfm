-- 0075_receivables_document_template_fingerprints: template images are frozen once named (RCT-04, OQ-100; I5 slice 6 fix m2).
-- Runs as ps_migrator. Touches only the receivables schema. Forward only: 0072 is not edited.
--
-- A template version records the SHA-256 and the size of each image it names, read from the store when the version is written;
-- a render embeds an image only while its stored bytes still match (an overwritten upload prints no image, never other bytes).
-- The rows stay append-only (the 0072 guard); ps_app keeps its table-level SELECT and INSERT, which cover the new columns.

ALTER TABLE receivables.document_template
  ADD COLUMN logo_sha256 text CHECK (logo_sha256 IS NULL OR logo_sha256 ~ '^[0-9a-f]{64}$'),
  ADD COLUMN logo_size_bytes integer CHECK (logo_size_bytes IS NULL OR logo_size_bytes BETWEEN 1 AND 524288),
  ADD COLUMN signature_sha256 text CHECK (signature_sha256 IS NULL OR signature_sha256 ~ '^[0-9a-f]{64}$'),
  ADD COLUMN signature_size_bytes integer CHECK (signature_size_bytes IS NULL OR signature_size_bytes BETWEEN 1 AND 524288),
  ADD CONSTRAINT document_template_logo_fingerprint CHECK (
    (logo_sha256 IS NULL) = (logo_size_bytes IS NULL) AND (logo_sha256 IS NULL OR logo_image_id IS NOT NULL)),
  ADD CONSTRAINT document_template_signature_fingerprint CHECK (
    (signature_sha256 IS NULL) = (signature_size_bytes IS NULL) AND (signature_sha256 IS NULL OR signature_image_id IS NOT NULL));
