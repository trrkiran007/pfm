import { unitConfig } from '@propsquare/config/vitest.unit.mjs';

// NFR-17: at least 80% line coverage on domain packages.
export default unitConfig({ coverageThreshold: 80 });
