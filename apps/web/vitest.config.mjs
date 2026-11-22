import { unitConfig } from '@propsquare/config/vitest.unit.mjs';

// Pure helpers (money, error mapping, idempotency keys, zoned time) run in node; no DOM tests in this slice.
export default unitConfig();
