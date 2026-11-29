import { describe, expect, it } from 'vitest';
import { trustProxyFor } from './trust-proxy';

/**
 * I5 slice 6 fix (architect m6; NFR-07, RCT-08, BR-ACC-01): the per-source limits and the audit IP read the client address the
 * ingress forwards. Production and staging sit behind exactly one proxy hop (LKE ingress), so they trust one hop and no more;
 * local and test trust none (a client could otherwise choose its own source address).
 */
describe('m6 the production trust-proxy setting', () => {
  it('m6: production and staging trust exactly one proxy hop; development and test trust none', () => {
    expect(trustProxyFor('production')).toBe(1);
    expect(trustProxyFor('staging')).toBe(1);
    expect(trustProxyFor('development')).toBe(false);
    expect(trustProxyFor('test')).toBe(false);
  });
});
