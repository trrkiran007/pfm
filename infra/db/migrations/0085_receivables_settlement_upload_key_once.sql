-- 0085_receivables_settlement_upload_key_once: an upload key serves one settlement import (PAY-11, coordinator default C3,
-- 2026-11-29; I5 slice 9 fix). Runs as ps_migrator. Touches only the receivables schema. Forward only; expand (no 0081 row can
-- break it: the application never wrote two imports under one key from 0081 on, a second import of a key being the first by
-- content). The same bytes under another key still answer the first import (the content constraint of 0081).

ALTER TABLE receivables.settlement_import
  ADD CONSTRAINT settlement_import_upload_key_once UNIQUE (tenant_id, property_id, upload_key);
