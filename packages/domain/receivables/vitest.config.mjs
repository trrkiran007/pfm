import { unitConfig } from '@propsquare/config/vitest.unit.mjs';

// Exhaustive money and period tables (BR-MNY-02, BIL-04) exceed 5 s per test on a CI runner with coverage on.
export default unitConfig({ coverageThreshold: 80, testTimeout: 60_000 });
