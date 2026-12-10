import { unitConfig } from '@propsquare/config/vitest.unit.mjs';

// Pure helpers (money, error mapping, idempotency keys, zoned time) run in node. I6 slice 10 fix (F14): a few component tests
// render to static markup in node (react-dom/server, no DOM), so components compile with React's automatic JSX runtime here
// (Next.js does the same for the app build).
const base = unitConfig();
export default { ...base, esbuild: { jsx: 'automatic' } };
