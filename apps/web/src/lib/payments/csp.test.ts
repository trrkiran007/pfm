import { describe, expect, it } from 'vitest';

/**
 * I5 slice 8 fix (owner ruling Q1, architect M1; PAY-01, OQ-101): the Content-Security-Policy names Razorpay's Standard Checkout
 * origins only on the page that opens checkout; every other page keeps the strict policy unchanged.
 */
interface Rule {
  source: string;
  headers: { key: string; value: string }[];
}
const config = (await import(new URL('../../../next.config.mjs', import.meta.url).href)) as {
  default: { headers(): Promise<Rule[]> };
};
const rules = await config.default.headers();
const csp = (rule: Rule) => rule.headers.find((h) => h.key === 'Content-Security-Policy')?.value ?? '';
const directive = (policy: string, name: string) =>
  (
    policy
      .split(';')
      .map((d) => d.trim())
      .find((d) => d.startsWith(`${name} `)) ?? ''
  )
    .split(/\s+/)
    .slice(1);
const RAZORPAY = /razorpay/i;

describe('OQ-101 the Razorpay checkout CSP', () => {
  it('OQ-101: the policy for every page names no Razorpay origin', () => {
    const all = rules.find((r) => r.source === '/:path*')!;
    expect(all).toBeDefined();
    expect(csp(all)).not.toMatch(RAZORPAY);
    expect(directive(csp(all), 'frame-src')).toEqual([]);
  });

  it('OQ-101: only the checkout page adds exactly the script, frame and connect origins Razorpay documents, after the default rule', () => {
    const razor = rules.filter((r) => RAZORPAY.test(csp(r)));
    expect(razor.map((r) => r.source)).toEqual(['/app/my-billing/payments/:paymentId/checkout']);
    const index = rules.indexOf(razor[0]!);
    expect(index).toBeGreaterThan(rules.findIndex((r) => r.source === '/:path*'));
    const policy = csp(razor[0]!);
    const extra = (name: string) => directive(policy, name).filter((v) => RAZORPAY.test(v));
    expect(extra('script-src')).toEqual(['https://checkout.razorpay.com']);
    expect(extra('frame-src')).toEqual(['https://api.razorpay.com']);
    expect(extra('connect-src').sort()).toEqual(['https://api.razorpay.com', 'https://lumberjack.razorpay.com']);
    for (const name of [
      'default-src',
      'img-src',
      'style-src',
      'form-action',
      'base-uri',
      'object-src',
      'frame-ancestors',
    ])
      expect(extra(name), name).toEqual([]);
    expect(directive(policy, 'frame-ancestors')).toEqual(["'none'"]);
  });
});
